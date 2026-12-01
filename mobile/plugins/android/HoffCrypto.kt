package com.hoff.mobile

import android.net.Uri
import android.util.Base64
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * hoff1 wire protocol (see protocol/PROTOCOL.md): AES-256-GCM envelopes bound to the topic.
 * Must stay byte-compatible with src-tauri/src/crypto.rs (checked by protocol/vectors.json).
 */
object HoffCrypto {
  const val ENVELOPE_PREFIX = "hoff1."
  const val NONCE_LEN = 12
  const val TAG_BITS = 128
  const val MAX_INLINE_ENVELOPE_BYTES = 3800
  const val MAX_PAST_SECS = 24L * 60L * 60L
  const val MAX_FUTURE_SECS = 60L * 60L
  const val MAX_PAYLOAD_CHARS = 8192
  const val MAX_TEXT_BYTES = 64 * 1024

  val KINDS = setOf("youtube_handoff", "url_handoff", "text_handoff", "image_handoff", "file_handoff", "hello")

  private val rng = SecureRandom()
  private const val B64_FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

  fun b64uEncode(bytes: ByteArray): String = Base64.encodeToString(bytes, B64_FLAGS)

  fun b64uDecode(raw: String): ByteArray? = try {
    Base64.decode(raw.trim().trimEnd('='), B64_FLAGS)
  } catch (_: IllegalArgumentException) {
    null
  }

  fun randomBytes(n: Int): ByteArray = ByteArray(n).also { rng.nextBytes(it) }

  fun randomId(): String = randomBytes(8).joinToString("") { "%02x".format(it) }

  fun envelopeAad(topic: String): ByteArray = "hoff1:$topic".toByteArray(Charsets.UTF_8)

  fun fileAad(topic: String, id: String): ByteArray = "hoff1:file:$topic:$id".toByteArray(Charsets.UTF_8)

  fun sealWithNonce(key: ByteArray, nonce: ByteArray, aad: ByteArray, pt: ByteArray): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, nonce))
    cipher.updateAAD(aad)
    return nonce + cipher.doFinal(pt)
  }

  fun seal(key: ByteArray, aad: ByteArray, pt: ByteArray): ByteArray =
    sealWithNonce(key, randomBytes(NONCE_LEN), aad, pt)

  fun open(key: ByteArray, aad: ByteArray, sealed: ByteArray): ByteArray? {
    if (sealed.size < NONCE_LEN + TAG_BITS / 8) return null
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(
        Cipher.DECRYPT_MODE,
        SecretKeySpec(key, "AES"),
        GCMParameterSpec(TAG_BITS, sealed, 0, NONCE_LEN)
      )
      cipher.updateAAD(aad)
      cipher.doFinal(sealed, NONCE_LEN, sealed.size - NONCE_LEN)
    } catch (_: Exception) {
      null
    }
  }

  data class FileMeta(
    val name: String,
    val mime: String,
    val size: Long,
    val via: String,
    val url: String? = null
  )

  data class Envelope(
    val id: String,
    val from: String,
    val ts: Long,
    val kind: String,
    val payload: String,
    val file: FileMeta? = null
  ) {
    fun toJson(): JSONObject = JSONObject().apply {
      put("v", 1)
      put("id", id)
      put("from", from)
      put("ts", ts)
      put("type", kind)
      put("payload", payload)
      file?.let { f ->
        put("file", JSONObject().apply {
          put("name", f.name)
          put("mime", f.mime)
          put("size", f.size)
          put("via", f.via)
          f.url?.let { put("url", it) }
        })
      }
    }

    companion object {
      fun fromJson(json: JSONObject): Envelope? {
        if (json.optInt("v", 0) != 1) return null
        val id = json.optString("id", "")
        val kind = json.optString("type", "")
        if (id.isEmpty() || kind !in KINDS) return null
        val fileJson = json.optJSONObject("file")
        val file = fileJson?.let {
          FileMeta(
            name = it.optString("name", ""),
            mime = it.optString("mime", "application/octet-stream"),
            size = it.optLong("size", 0L),
            via = it.optString("via", ""),
            url = it.optString("url", "").ifEmpty { null }
          )
        }
        return Envelope(
          id = id,
          from = json.optString("from", ""),
          ts = json.optLong("ts", 0L),
          kind = kind,
          payload = json.optString("payload", ""),
          file = file
        )
      }
    }
  }

  fun newEnvelope(from: String, kind: String, payload: String, file: FileMeta? = null) = Envelope(
    id = randomId(),
    from = from,
    ts = System.currentTimeMillis() / 1000L,
    kind = kind,
    payload = payload,
    file = file
  )

  fun sealEnvelope(key: ByteArray, topic: String, env: Envelope): String {
    val json = env.toJson().toString().toByteArray(Charsets.UTF_8)
    return ENVELOPE_PREFIX + b64uEncode(seal(key, envelopeAad(topic), json))
  }

  /** Decrypts + structurally validates. Freshness / echo / dedupe are checked by [validateInbound]. */
  fun openEnvelope(key: ByteArray, topic: String, body: String): Envelope? {
    val trimmed = body.trim()
    if (!trimmed.startsWith(ENVELOPE_PREFIX)) return null
    val sealed = b64uDecode(trimmed.removePrefix(ENVELOPE_PREFIX)) ?: return null
    val json = open(key, envelopeAad(topic), sealed) ?: return null
    return try {
      Envelope.fromJson(JSONObject(String(json, Charsets.UTF_8)))
    } catch (_: Exception) {
      null
    }
  }

  fun isFresh(ts: Long, nowSec: Long = System.currentTimeMillis() / 1000L): Boolean =
    ts + MAX_PAST_SECS >= nowSec && ts <= nowSec + MAX_FUTURE_SECS

  /**
   * Applies PROTOCOL.md §3 rules 5–7 and the transport rules. Returns a sanitized envelope plus the
   * ntfy attachment URL (if any), or null to drop. Echo (`from == own id`) is left to the caller so the
   * in-app feed can still show the phone's own sent items.
   */
  fun validateInbound(env: Envelope, attachmentUrl: String?): Pair<Envelope, String?>? {
    if (!isFresh(env.ts)) return null
    val clean = env.copy(
      payload = sanitizeText(env.payload, MAX_PAYLOAD_CHARS),
      file = env.file?.let { it.copy(name = sanitizeFileName(it.name)) }
    )
    val file = clean.file
    return when {
      file == null -> {
        if (clean.payload.isEmpty() || clean.kind == "image_handoff" || clean.kind == "file_handoff") null
        else if ((clean.kind == "youtube_handoff" || clean.kind == "url_handoff") && !isSafeHttpUrl(clean.payload)) null
        else clean to null
      }
      file.via == "attachment" -> {
        val url = attachmentUrl?.trim()
        val max = if (clean.kind == "text_handoff") MAX_TEXT_BYTES.toLong() else HoffLan.MAX_STREAM_FILE_BYTES
        if (url.isNullOrEmpty() || !isSafeHttpUrl(url) || file.size > max) null else clean to url
      }
      file.via == "lan" -> {
        val url = file.url
        val okKind = clean.kind == "file_handoff" || clean.kind == "image_handoff"
        if (!okKind || url == null || !isSafeHttpUrl(url)) null else clean to null
      }
      else -> null
    }
  }

  // ---- shared helpers (previously duplicated across Share/Sync) ----

  fun sanitizeText(raw: String, maxChars: Int = MAX_PAYLOAD_CHARS): String {
    val sb = StringBuilder()
    for (ch in raw) {
      if (sb.length >= maxChars) break
      val code = ch.code
      val allowedCtrl = code == 9 || code == 10 || code == 13
      if ((code >= 32 && code != 127) || allowedCtrl) sb.append(ch)
    }
    return sb.toString().trim()
  }

  fun sanitizeFileName(raw: String): String {
    val cleaned = raw.filter { it.code >= 32 && it.code != 127 }
      .map { if (it in "<>:\"/\\|?*") '_' else it }
      .joinToString("")
      .take(120)
      .trim()
      .trim('.')
      .trim()
    return cleaned.ifEmpty { "hoff_file" }
  }

  fun isSafeHttpUrl(raw: String): Boolean {
    if (raw.isEmpty() || raw.any { it.isWhitespace() }) return false
    return try {
      val uri = Uri.parse(raw.trim())
      val scheme = uri.scheme?.lowercase(Locale.ROOT)
      (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
    } catch (_: Exception) {
      false
    }
  }

  private val YT_HOSTS = setOf(
    "youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com",
    "music.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"
  )

  fun classifyText(trimmed: String): String {
    if (!isSafeHttpUrl(trimmed)) return "text_handoff"
    val uri = Uri.parse(trimmed)
    val host = uri.host?.lowercase(Locale.ROOT) ?: ""
    val path = uri.path ?: ""
    val isYtPath = when {
      host == "youtu.be" -> path.trim('/').isNotEmpty()
      path == "/watch" -> !uri.getQueryParameter("v").isNullOrBlank()
      else -> listOf("/shorts/", "/live/", "/embed/", "/v/").any { prefix ->
        path.startsWith(prefix) && path.removePrefix(prefix).trim('/').isNotEmpty()
      }
    }
    return if (host in YT_HOSTS && isYtPath) "youtube_handoff" else "url_handoff"
  }

  fun formatSize(bytes: Long): String = if (bytes >= 1024L * 1024L) {
    String.format(Locale.US, "%.1f MB", bytes.toDouble() / (1024.0 * 1024.0))
  } else {
    "${(bytes / 1024L).coerceAtLeast(1L)} KB"
  }
}
