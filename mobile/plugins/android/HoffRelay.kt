package com.hoff.mobile

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** All ntfy I/O for the phone: sealed sends, attachment download + decrypt, feed polling. */
object HoffRelay {
  private const val USER_AGENT = "hoff-android/0.3.0"

  class RelayException(message: String) : IOException(message)

  private fun open(url: String, method: String, connectMs: Int, readMs: Int): HttpURLConnection =
    (URL(url).openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = connectMs
      readTimeout = readMs
      setRequestProperty("User-Agent", USER_AGENT)
    }

  private fun postSealed(pairing: HoffPairing, sealed: String) {
    val body = sealed.toByteArray(Charsets.UTF_8)
    val conn = open(pairing.endpoint, "POST", 10000, 15000)
    try {
      conn.doOutput = true
      conn.setFixedLengthStreamingMode(body.size)
      // No X-Click / X-Title / Title headers: those would leak plaintext to the relay.
      conn.setRequestProperty("Content-Type", "text/plain")
      conn.outputStream.use { it.write(body) }
      if (conn.responseCode !in 200..299) throw RelayException("relay returned ${conn.responseCode}")
    } finally {
      conn.disconnect()
    }
  }

  private fun putAttachment(pairing: HoffPairing, env: HoffCrypto.Envelope, bytes: ByteArray) {
    val sealed = HoffCrypto.seal(pairing.key, HoffCrypto.fileAad(pairing.topic, env.id), bytes)
    val message = HoffCrypto.sealEnvelope(pairing.key, pairing.topic, env)
    val conn = open(pairing.endpoint, "PUT", 15000, 90000)
    try {
      conn.doOutput = true
      conn.setFixedLengthStreamingMode(sealed.size)
      conn.setRequestProperty("Filename", "hoff.bin")
      conn.setRequestProperty("Message", message)
      conn.outputStream.use { it.write(sealed) }
      if (conn.responseCode !in 200..299) throw RelayException("upload returned ${conn.responseCode}")
    } finally {
      conn.disconnect()
    }
  }

  /** Classifies, seals and sends text. Returns (kind, payload). Long text rides as a sealed attachment. */
  fun sendText(context: Context, pairing: HoffPairing, raw: String): Pair<String, String> {
    val text = HoffCrypto.sanitizeText(raw, HoffCrypto.MAX_TEXT_BYTES)
    if (text.isEmpty()) throw RelayException("Nothing to send")
    val bytes = text.toByteArray(Charsets.UTF_8)
    if (bytes.size > HoffCrypto.MAX_TEXT_BYTES) throw RelayException("Text too long — send it as a file")

    val from = HoffDeviceId.resolve(context)
    val kind = HoffCrypto.classifyText(text)
    val env = HoffCrypto.newEnvelope(from, kind, text)
    val sealed = HoffCrypto.sealEnvelope(pairing.key, pairing.topic, env)
    if (sealed.length <= HoffCrypto.MAX_INLINE_ENVELOPE_BYTES) {
      postSealed(pairing, sealed)
    } else {
      val longEnv = HoffCrypto.newEnvelope(
        from, "text_handoff", "",
        HoffCrypto.FileMeta("text.txt", "text/plain", bytes.size.toLong(), "attachment")
      )
      putAttachment(pairing, longEnv, bytes)
    }
    return kind to text
  }

  /** Seals and uploads a local file (≤ 14 MB). Returns the display summary. */
  fun sendFile(context: Context, pairing: HoffPairing, file: File, displayName: String, mime: String): String {
    val size = file.length()
    if (size > HoffCrypto.MAX_FILE_BYTES) throw RelayException("File too large (max 14 MB)")
    val bytes = file.readBytes()
    val name = HoffCrypto.sanitizeFileName(displayName)
    val isImage = mime.startsWith("image/")
    val summary = "$name (${HoffCrypto.formatSize(bytes.size.toLong())})"
    val env = HoffCrypto.newEnvelope(
      HoffDeviceId.resolve(context),
      if (isImage) "image_handoff" else "file_handoff",
      summary,
      HoffCrypto.FileMeta(name, mime.ifEmpty { "application/octet-stream" }, bytes.size.toLong(), "attachment")
    )
    putAttachment(pairing, env, bytes)
    return summary
  }

  /** Downloads a sealed ntfy attachment and decrypts it with the envelope's file AAD. */
  fun fetchAttachment(pairing: HoffPairing, env: HoffCrypto.Envelope, url: String, maxPlainBytes: Long): ByteArray {
    if (!HoffCrypto.isSafeHttpUrl(url)) throw RelayException("Blocked unsafe URL")
    val maxSealed = maxPlainBytes + HoffCrypto.NONCE_LEN + HoffCrypto.TAG_BITS / 8
    val conn = open(url, "GET", 15000, 90000)
    try {
      if (conn.responseCode !in 200..299) throw RelayException("download returned ${conn.responseCode}")
      if (conn.contentLengthLong > maxSealed) throw RelayException("attachment larger than announced")
      val out = ByteArrayOutputStream()
      conn.inputStream.use { input ->
        val buf = ByteArray(16 * 1024)
        while (true) {
          val n = input.read(buf)
          if (n <= 0) break
          out.write(buf, 0, n)
          if (out.size() > maxSealed) throw RelayException("attachment larger than announced")
        }
      }
      return HoffCrypto.open(pairing.key, HoffCrypto.fileAad(pairing.topic, env.id), out.toByteArray())
        ?: throw RelayException("attachment failed to decrypt")
    } finally {
      conn.disconnect()
    }
  }

  /** Saves into the public Downloads/hoff folder and returns a content:// URI that can be opened. */
  fun saveToDownloads(context: Context, name: String, mime: String, bytes: ByteArray): Uri {
    val safeName = HoffCrypto.sanitizeFileName(name)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val resolver = context.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
        put(MediaStore.Downloads.MIME_TYPE, mime)
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/hoff")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw RelayException("could not create download")
      resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw RelayException("could not write download")
      values.clear()
      values.put(MediaStore.Downloads.IS_PENDING, 0)
      resolver.update(uri, values, null, null)
      return uri
    }
    // Android 9 and older: app-specific external dir (no storage permission needed).
    val dir = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "hoff").apply { mkdirs() }
    val target = File(dir, safeName)
    target.writeBytes(bytes)
    return Uri.fromFile(target)
  }

  fun viewIntent(uri: Uri, mime: String): Intent = Intent(Intent.ACTION_VIEW).apply {
    setDataAndType(uri, mime.ifEmpty { "*/*" })
    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
  }

  /** One ntfy NDJSON / SSE event → validated envelope + attachment URL, or null. */
  fun parseEvent(pairing: HoffPairing, rawJson: String): Triple<HoffCrypto.Envelope, String?, Long>? = try {
    val outer = JSONObject(rawJson)
    if (outer.optString("event") != "message") {
      null
    } else {
      val env = HoffCrypto.openEnvelope(pairing.key, pairing.topic, outer.optString("message", ""))
      val attachmentUrl = outer.optJSONObject("attachment")?.optString("url", "")?.ifEmpty { null }
      env?.let { HoffCrypto.validateInbound(it, attachmentUrl) }
        ?.let { (clean, url) -> Triple(clean, url, outer.optLong("time", 0L)) }
    }
  } catch (_: Exception) {
    null
  }

  /** Polls recent history for the in-app feed. Long text attachments are resolved inline. */
  fun fetchFeed(context: Context, pairing: HoffPairing, since: String): JSONArray {
    val ownId = HoffDeviceId.resolve(context)
    val conn = open("${pairing.endpoint}/json?poll=1&since=${Uri.encode(since)}", "GET", 10000, 20000)
    val text = try {
      if (conn.responseCode !in 200..299) throw RelayException("feed returned ${conn.responseCode}")
      conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
    } finally {
      conn.disconnect()
    }

    val items = JSONArray()
    val seen = HashSet<String>()
    for (line in text.lineSequence()) {
      if (line.isBlank()) continue
      val (env, attachmentUrl, _) = parseEvent(pairing, line) ?: continue
      if (!seen.add(env.id)) continue
      var payload = env.payload
      if (env.kind == "text_handoff" && env.file != null && attachmentUrl != null) {
        payload = try {
          HoffCrypto.sanitizeText(
            String(fetchAttachment(pairing, env, attachmentUrl, HoffCrypto.MAX_TEXT_BYTES.toLong()), Charsets.UTF_8),
            HoffCrypto.MAX_TEXT_BYTES
          )
        } catch (_: Exception) {
          continue
        }
      }
      items.put(JSONObject().apply {
        put("id", env.id)
        put("kind", env.kind)
        put("payload", payload)
        put("timestampSec", env.ts)
        put("sender", env.from)
        put("fromSelf", env.from == ownId)
        env.file?.takeIf { env.kind != "text_handoff" }?.let { f ->
          put("fileName", f.name)
          put("fileMime", f.mime)
          put("fileSize", f.size)
          put("fileVia", f.via)
          f.url?.let { put("lanUrl", it) }
        }
        attachmentUrl?.takeIf { env.kind != "text_handoff" }?.let { put("attachmentUrl", it) }
        // Everything needed to re-open this item later via downloadAndOpen().
        put("envelope", env.toJson().toString())
      })
    }
    return items
  }
}
