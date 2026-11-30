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
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Sending and receiving for the phone. Sends go straight to the PC over the LAN when it is
 * reachable (HoffLan) and fall back to ntfy otherwise; the feed comes from ntfy history merged with
 * a local log of what this phone sent.
 */
object HoffRelay {
  private const val USER_AGENT = "hoff-android/0.4.0"
  private const val SENT_LOG_FILE = "hoff_sent.json"
  private const val MAX_SENT_LOG = 50
  private val sentLogLock = Any()

  class RelayException(message: String) : IOException(message)

  private fun open(url: String, method: String, connectMs: Int, readMs: Int): HttpURLConnection =
    (URL(url).openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = connectMs
      readTimeout = readMs
      setRequestProperty("User-Agent", USER_AGENT)
    }

  /**
   * Runs one relay request, retrying while ntfy rate-limits us (429). ntfy.sh limits per IP, and the
   * phone and PC usually share one home IP, so short bursts can trip it.
   */
  private fun <T> withRateLimitRetry(what: String, request: () -> Pair<Int, T>): T {
    val delaysMs = longArrayOf(1500, 4000, 8000)
    var attempt = 0
    while (true) {
      val (code, value) = request()
      if (code in 200..299) return value
      if (code == 429 && attempt < delaysMs.size) {
        HoffLog.w("relay", "$what rate-limited (429), retry in ${delaysMs[attempt]}ms")
        Thread.sleep(delaysMs[attempt++])
        continue
      }
      throw RelayException(if (code == 429) "The relay is busy right now. Try again in a minute." else "$what returned $code")
    }
  }

  private fun postSealed(pairing: HoffPairing, sealed: String) {
    val body = sealed.toByteArray(Charsets.UTF_8)
    withRateLimitRetry("relay") {
      val conn = open(pairing.endpoint, "POST", 10000, 15000)
      try {
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(body.size)
        // No X-Click / X-Title / Title headers: those would leak plaintext to the relay.
        conn.setRequestProperty("Content-Type", "text/plain")
        conn.outputStream.use { it.write(body) }
        conn.responseCode to Unit
      } finally {
        conn.disconnect()
      }
    }
  }

  private fun putAttachment(pairing: HoffPairing, env: HoffCrypto.Envelope, bytes: ByteArray) {
    val sealed = HoffCrypto.seal(pairing.key, HoffCrypto.fileAad(pairing.topic, env.id), bytes)
    val message = HoffCrypto.sealEnvelope(pairing.key, pairing.topic, env)
    withRateLimitRetry("upload") {
      val conn = open(pairing.endpoint, "PUT", 15000, 90000)
      try {
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(sealed.size)
        conn.setRequestProperty("Filename", "hoff.bin")
        conn.setRequestProperty("Message", message)
        conn.outputStream.use { it.write(sealed) }
        conn.responseCode to Unit
      } finally {
        conn.disconnect()
      }
    }
  }

  /**
   * Classifies, seals and sends text. Returns (kind, payload). Tries the LAN first; long text rides as
   * a sealed stream (LAN) or attachment (ntfy).
   */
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
      if (HoffLan.sendMessage(context, pairing, sealed, env.id)) {
        HoffLog.i("send", "text id=${env.id} kind=$kind via=lan")
      } else {
        try {
          postSealed(pairing, sealed)
        } catch (e: Exception) {
          HoffLog.w("send", "text id=${env.id} via=ntfy failed", e)
          throw e
        }
        HoffLog.i("send", "text id=${env.id} kind=$kind via=ntfy")
      }
      recordSent(context, env)
      return kind to text
    }

    val size = bytes.size.toLong()
    val lanEnv = HoffCrypto.newEnvelope(from, "text_handoff", "", HoffCrypto.FileMeta("text.txt", "text/plain", size, "stream"))
    if (HoffLan.sendStream(context, pairing, lanEnv, size) { ByteArrayInputStream(bytes) }) {
      recordSent(context, lanEnv.copy(payload = text, file = null))
    } else {
      val longEnv = HoffCrypto.newEnvelope(
        from, "text_handoff", "",
        HoffCrypto.FileMeta("text.txt", "text/plain", size, "attachment")
      )
      putAttachment(pairing, longEnv, bytes)
      recordSent(context, longEnv.copy(payload = text, file = null))
    }
    return kind to text
  }

  /**
   * Sends a local file: directly over the LAN when the PC is reachable (any size up to
   * [HoffLan.MAX_STREAM_FILE_BYTES]), otherwise as a sealed ntfy attachment (≤ 14 MB). Returns the
   * display summary.
   */
  fun sendFile(context: Context, pairing: HoffPairing, file: File, displayName: String, mime: String): String {
    val size = file.length()
    val name = HoffCrypto.sanitizeFileName(displayName)
    val cleanMime = mime.ifEmpty { "application/octet-stream" }
    val kind = if (cleanMime.startsWith("image/")) "image_handoff" else "file_handoff"
    val summary = "$name (${HoffCrypto.formatSize(size)})"
    val from = HoffDeviceId.resolve(context)

    val lanEnv = HoffCrypto.newEnvelope(from, kind, summary, HoffCrypto.FileMeta(name, cleanMime, size, "stream"))
    if (HoffLan.sendStream(context, pairing, lanEnv, size) { FileInputStream(file) }) {
      HoffLog.i("send", "file id=${lanEnv.id} size=$size via=lan")
      recordSent(context, lanEnv)
      return "$summary · Wi-Fi"
    }

    if (size > HoffCrypto.MAX_FILE_BYTES) {
      throw RelayException("PC not reachable on this Wi-Fi. Files over 14 MB need the same network as your PC.")
    }
    val bytes = file.readBytes()
    val env = HoffCrypto.newEnvelope(from, kind, summary, HoffCrypto.FileMeta(name, cleanMime, size, "attachment"))
    try {
      putAttachment(pairing, env, bytes)
    } catch (e: Exception) {
      HoffLog.w("send", "file id=${env.id} via=ntfy failed", e)
      throw e
    }
    HoffLog.i("send", "file id=${env.id} size=$size via=ntfy")
    recordSent(context, env)
    return summary
  }

  // ---- link check (PROTOCOL.md §3 "hello") ----

  private const val LINK_FILE = "hoff_link.json"

  /** Tells the PC this phone is paired; the PC answers with its own hello (see [recordLink]). */
  fun sendHello(context: Context, pairing: HoffPairing) {
    val name = HoffCrypto.sanitizeText("${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}", 64)
    val env = HoffCrypto.newEnvelope(HoffDeviceId.resolve(context), "hello", name.ifEmpty { "Phone" })
    val sealed = HoffCrypto.sealEnvelope(pairing.key, pairing.topic, env)
    if (HoffLan.sendMessage(context, pairing, sealed, env.id)) {
      HoffLog.i("send", "hello id=${env.id} via=lan")
    } else {
      postSealed(pairing, sealed)
      HoffLog.i("send", "hello id=${env.id} via=ntfy")
    }
  }

  /** The PC was heard from (its hello or any handoff). [name] is set only by a hello. */
  fun recordLink(context: Context, name: String?) {
    try {
      val file = File(context.filesDir, LINK_FILE)
      val old = if (file.exists()) JSONObject(file.readText(Charsets.UTF_8)) else JSONObject()
      val json = JSONObject()
        .put("name", name ?: old.optString("name", ""))
        .put("lastSeenMs", System.currentTimeMillis())
      val tmp = File(context.filesDir, "$LINK_FILE.tmp")
      tmp.writeText(json.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(file)) {
        file.delete()
        tmp.renameTo(file)
      }
    } catch (_: Exception) {
    }
  }

  /** (pcName, lastSeenMs) or null if the PC hasn't answered on this pairing yet. */
  fun loadLink(context: Context): Pair<String, Long>? = try {
    val json = JSONObject(File(context.filesDir, LINK_FILE).readText(Charsets.UTF_8))
    json.optString("name", "") to json.optLong("lastSeenMs", 0L)
  } catch (_: Exception) {
    null
  }

  // ---- local sent log (so LAN-only sends still show up in this phone's feed) ----

  private fun recordSent(context: Context, env: HoffCrypto.Envelope) {
    synchronized(sentLogLock) {
      try {
        val file = File(context.filesDir, SENT_LOG_FILE)
        val old = if (file.exists()) JSONArray(file.readText(Charsets.UTF_8)) else JSONArray()
        val next = JSONArray().put(env.toJson())
        for (i in 0 until minOf(old.length(), MAX_SENT_LOG - 1)) next.put(old.get(i))
        val tmp = File(context.filesDir, "$SENT_LOG_FILE.tmp")
        tmp.writeText(next.toString(), Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
          file.delete()
          tmp.renameTo(file)
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun loadSent(context: Context): List<HoffCrypto.Envelope> = synchronized(sentLogLock) {
    try {
      val file = File(context.filesDir, SENT_LOG_FILE)
      if (!file.exists()) return emptyList()
      val arr = JSONArray(file.readText(Charsets.UTF_8))
      (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let { HoffCrypto.Envelope.fromJson(it) } }
    } catch (_: Exception) {
      emptyList()
    }
  }

  /** Clears local history (on re-pair / unpair). */
  fun clearSent(context: Context) {
    synchronized(sentLogLock) { File(context.filesDir, SENT_LOG_FILE).delete() }
    File(context.filesDir, LINK_FILE).delete()
    synchronized(inboxLock) { File(context.filesDir, INBOX_FILE).delete() }
  }

  // ---- local inbox: everything the background listener received (the feed reads this) ----

  private const val INBOX_FILE = "hoff_inbox.json"
  private const val MAX_INBOX = 100
  private val inboxLock = Any()

  /** Feed item JSON for a received envelope (shape documented in mobile/src/protocol.ts). */
  fun feedItem(env: HoffCrypto.Envelope, attachmentUrl: String?, payload: String, ownId: String): JSONObject =
    JSONObject().apply {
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
    }

  /** Adds received items to the inbox (newest first, deduped by id, capped). */
  fun recordInbox(context: Context, items: List<JSONObject>) {
    if (items.isEmpty()) return
    synchronized(inboxLock) {
      try {
        val file = File(context.filesDir, INBOX_FILE)
        val old = if (file.exists()) JSONArray(file.readText(Charsets.UTF_8)) else JSONArray()
        val merged = LinkedHashMap<String, JSONObject>()
        for (item in items + (0 until old.length()).mapNotNull { old.optJSONObject(it) }) {
          merged.putIfAbsent(item.optString("id"), item)
        }
        val next = JSONArray()
        merged.values.sortedByDescending { it.optLong("timestampSec") }.take(MAX_INBOX).forEach { next.put(it) }
        val tmp = File(context.filesDir, "$INBOX_FILE.tmp")
        tmp.writeText(next.toString(), Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
          file.delete()
          tmp.renameTo(file)
        }
      } catch (e: Exception) {
        HoffLog.w("inbox", "write failed", e)
      }
    }
  }

  private fun loadInbox(context: Context): List<JSONObject> = synchronized(inboxLock) {
    try {
      val file = File(context.filesDir, INBOX_FILE)
      if (!file.exists()) return emptyList()
      val arr = JSONArray(file.readText(Charsets.UTF_8))
      (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
    } catch (_: Exception) {
      emptyList()
    }
  }

  /** Downloads a sealed ntfy attachment and decrypts it with the envelope's file AAD. */
  fun fetchAttachment(pairing: HoffPairing, env: HoffCrypto.Envelope, url: String, maxPlainBytes: Long): ByteArray {
    if (!HoffCrypto.isSafeHttpUrl(url)) throw RelayException("Blocked unsafe URL")
    val maxSealed = maxPlainBytes + HoffCrypto.NONCE_LEN + HoffCrypto.TAG_BITS / 8
    // Connect, retrying while ntfy rate-limits (429); the body is read below on the open connection.
    val conn = withRateLimitRetry("download") {
      val c = open(url, "GET", 15000, 90000)
      val code = c.responseCode
      if (code !in 200..299) c.disconnect()
      code to c
    }
    try {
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
  fun saveToDownloads(context: Context, name: String, mime: String, bytes: ByteArray): Uri =
    saveStreamToDownloads(context, name, mime) { it.write(bytes) }

  /** Streams into Downloads/hoff; the partial entry is removed if [write] throws. */
  fun saveStreamToDownloads(context: Context, name: String, mime: String, write: (OutputStream) -> Unit): Uri {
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
      try {
        // Closing the buffered wrapper flushes it before IS_PENDING is cleared.
        resolver.openOutputStream(uri)?.buffered(256 * 1024)?.use { write(it) } ?: throw RelayException("could not write download")
      } catch (e: Exception) {
        try {
          resolver.delete(uri, null, null)
        } catch (_: Exception) {
        }
        throw e
      }
      values.clear()
      values.put(MediaStore.Downloads.IS_PENDING, 0)
      resolver.update(uri, values, null, null)
      return uri
    }
    // Android 9 and older: app-specific external dir (no storage permission needed).
    val dir = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "hoff").apply { mkdirs() }
    val target = File(dir, safeName)
    try {
      target.outputStream().buffered(256 * 1024).use { write(it) }
    } catch (e: Exception) {
      target.delete()
      throw e
    }
    return Uri.fromFile(target)
  }

  /**
   * Decrypts an item's file into [out], from ntfy (`via = "attachment"`, needs [attachmentUrl]) or
   * from the PC's LAN server (`via = "lan"`).
   */
  fun fetchFileTo(pairing: HoffPairing, env: HoffCrypto.Envelope, attachmentUrl: String?, out: OutputStream) {
    val file = env.file ?: throw RelayException("Item has no file")
    when (file.via) {
      "lan" -> HoffLan.fetchBlob(pairing, env, out)
      "attachment" -> {
        val url = attachmentUrl ?: throw RelayException("Nothing to download")
        out.write(fetchAttachment(pairing, env, url, file.size))
        out.flush()
      }
      else -> throw RelayException("This item was sent from this phone")
    }
  }

  /** Decrypts an item's file into Downloads/hoff and returns its URI. */
  fun saveFile(context: Context, pairing: HoffPairing, env: HoffCrypto.Envelope, attachmentUrl: String?): Uri {
    val file = env.file ?: throw RelayException("Item has no file")
    return saveStreamToDownloads(context, file.name, file.mime) { fetchFileTo(pairing, env, attachmentUrl, it) }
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

  /**
   * The in-app feed: the local inbox (filled by the background listener) plus this phone's sent log.
   * `since = "local"` never touches the network; the UI polls that. Any other value (e.g. "12h")
   * first backfills the inbox from ntfy history, for things that arrived while the listener was down;
   * a failed backfill (offline, rate-limited) still returns the local feed.
   */
  fun fetchFeed(context: Context, pairing: HoffPairing, since: String): JSONArray {
    if (since != "local") {
      try {
        recordInbox(context, pollRemote(context, pairing, since))
      } catch (e: Exception) {
        HoffLog.w("feed", "backfill failed", e)
      }
    }
    val items = JSONArray()
    val seen = HashSet<String>()
    for (item in loadInbox(context)) {
      if (seen.add(item.optString("id"))) items.put(item)
    }
    // Items this phone sent (LAN sends never touch ntfy).
    for (env in loadSent(context)) {
      if (!seen.add(env.id)) continue
      items.put(JSONObject().apply {
        put("id", env.id)
        put("kind", env.kind)
        put("payload", env.payload)
        put("timestampSec", env.ts)
        put("sender", env.from)
        put("fromSelf", true)
        env.file?.let { f ->
          put("fileName", f.name)
          put("fileMime", f.mime)
          put("fileSize", f.size)
          put("fileVia", f.via)
        }
      })
    }
    return items
  }

  /** One poll of ntfy history -> feed items for messages from the PC. Long texts are resolved inline. */
  private fun pollRemote(context: Context, pairing: HoffPairing, since: String): List<JSONObject> {
    val ownId = HoffDeviceId.resolve(context)
    val text = withRateLimitRetry("feed") {
      val conn = open("${pairing.endpoint}/json?poll=1&since=${Uri.encode(since)}", "GET", 10000, 20000)
      try {
        val code = conn.responseCode
        code to (if (code in 200..299) conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() } else "")
      } finally {
        conn.disconnect()
      }
    }
    val out = ArrayList<JSONObject>()
    for (line in text.lineSequence()) {
      if (line.isBlank()) continue
      val (env, attachmentUrl, _) = parseEvent(pairing, line) ?: continue
      if (env.kind == "hello" || env.from == ownId) continue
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
      out.add(feedItem(env, attachmentUrl, payload, ownId))
    }
    return out
  }
}
