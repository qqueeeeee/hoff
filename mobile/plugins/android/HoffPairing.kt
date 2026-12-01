package com.hoff.mobile

import android.content.Context
import android.net.Uri
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection

/**
 * Pairing secret (topic + AES key) plus the relay server, imported from the desktop QR code
 * (PROTOCOL.md §1). Stored as a private file instead of SharedPreferences because it is read from
 * both the UI process and the `:sync` process, and SharedPreferences caches per process.
 */
data class HoffPairing(
  val topic: String,
  val key: ByteArray,
  val deviceName: String,
  /** ntfy-compatible relay base URL, no trailing slash. */
  val server: String = DEFAULT_SERVER,
  /** Access token for a private relay. */
  val token: String? = null
) {

  val endpoint: String get() = "$server/$topic"

  val isDefaultServer: Boolean get() = server == DEFAULT_SERVER

  /** "ntfy.sh", "hoff.example.com". */
  val host: String get() = try {
    Uri.parse(server).host ?: server
  } catch (_: Exception) {
    server
  }

  /** Same topic + key (history stays valid even if the relay server changed). */
  fun sameSecret(other: HoffPairing?): Boolean = other != null && topic == other.topic && key.contentEquals(other.key)

  /** Adds the relay access token. Only call on connections to [server]. */
  fun authorize(conn: HttpURLConnection) {
    token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
  }

  /**
   * Where to download an attachment from. The relay announces a URL built from its own configured
   * base URL, which may be unreachable from here or point anywhere, so only the `/file/<name>` part
   * is kept and fetched from our own server.
   */
  fun attachmentUrl(announced: String?): String? {
    val path = try {
      Uri.parse(announced?.trim() ?: return null).path ?: return null
    } catch (_: Exception) {
      return null
    }
    val idx = path.lastIndexOf("/file/")
    if (idx < 0) return null
    val name = path.substring(idx + "/file/".length)
    return if (FILE_NAME_RE.matches(name) && !name.startsWith(".")) "$server/file/$name" else null
  }

  companion object {
    const val DEFAULT_SERVER = "https://ntfy.sh"
    private const val FILE_NAME = "hoff_pairing.json"
    private val TOPIC_RE = Regex("^hoff_[a-z2-7]{26}$")
    private val TOKEN_RE = Regex("^[A-Za-z0-9._-]{1,128}$")
    private val FILE_NAME_RE = Regex("^[A-Za-z0-9._-]{1,128}$")

    fun isValidTopic(topic: String) = TOPIC_RE.matches(topic)

    /** Same rules as the desktop's `normalize_server`: http(s) + host, no query/fragment/userinfo. */
    fun normalizeServer(raw: String?): String? {
      val trimmed = raw?.trim().orEmpty()
      if (trimmed.isEmpty()) return null
      return try {
        val uri = Uri.parse(trimmed)
        val ok = (uri.scheme == "https" || uri.scheme == "http") && !uri.host.isNullOrEmpty() &&
          uri.query == null && uri.fragment == null && uri.userInfo == null
        if (ok) trimmed.trimEnd('/') else null
      } catch (_: Exception) {
        null
      }
    }

    /**
     * Parses `hoff://pair?v=1&t=<topic>&k=<b64url key>&n=<name>[&s=<server>][&a=<token>]`; returns
     * null if anything is off. A present but invalid `s` or `a` rejects the code (no silent fallback
     * to the public relay).
     */
    fun parseUri(raw: String): HoffPairing? = try {
      val uri = Uri.parse(raw.trim())
      if (uri.scheme != "hoff" || uri.host != "pair" || uri.getQueryParameter("v") != "1") {
        null
      } else {
        val topic = uri.getQueryParameter("t").orEmpty()
        val key = HoffCrypto.b64uDecode(uri.getQueryParameter("k").orEmpty())
        val name = HoffCrypto.sanitizeText(uri.getQueryParameter("n").orEmpty(), 64).ifEmpty { "PC" }
        val rawServer = uri.getQueryParameter("s")
        val server = if (rawServer == null) DEFAULT_SERVER else normalizeServer(rawServer)
        val token = uri.getQueryParameter("a")
        val tokenOk = token == null || TOKEN_RE.matches(token)
        if (isValidTopic(topic) && key != null && key.size == 32 && server != null && tokenOk) {
          HoffPairing(topic, key, name, server, token)
        } else {
          null
        }
      }
    } catch (_: Exception) {
      null
    }

    fun load(context: Context): HoffPairing? = try {
      val f = File(context.filesDir, FILE_NAME)
      if (!f.exists()) {
        null
      } else {
        val json = JSONObject(f.readText(Charsets.UTF_8))
        val topic = json.optString("topic")
        val key = HoffCrypto.b64uDecode(json.optString("key"))
        val server = normalizeServer(json.optString("server", "")) ?: DEFAULT_SERVER
        val token = json.optString("token", "").takeIf { TOKEN_RE.matches(it) }
        if (json.optInt("v") == 1 && isValidTopic(topic) && key != null && key.size == 32) {
          HoffPairing(topic, key, json.optString("name", "PC"), server, token)
        } else {
          null
        }
      }
    } catch (_: Exception) {
      null
    }

    fun save(context: Context, pairing: HoffPairing) {
      val json = JSONObject().apply {
        put("v", 1)
        put("topic", pairing.topic)
        put("key", HoffCrypto.b64uEncode(pairing.key))
        put("name", pairing.deviceName)
        put("server", pairing.server)
        pairing.token?.let { put("token", it) }
      }.toString()
      val tmp = File(context.filesDir, "$FILE_NAME.tmp")
      val dst = File(context.filesDir, FILE_NAME)
      tmp.writeText(json, Charsets.UTF_8)
      if (!tmp.renameTo(dst)) {
        dst.writeText(json, Charsets.UTF_8)
        tmp.delete()
      }
    }

    fun clear(context: Context) {
      File(context.filesDir, FILE_NAME).delete()
    }
  }

  // Server + token are part of identity: re-scanning a code for a new server must restart the listener.
  override fun equals(other: Any?): Boolean =
    other is HoffPairing && topic == other.topic && key.contentEquals(other.key) &&
      server == other.server && token == other.token

  override fun hashCode(): Int = (topic.hashCode() * 31 + key.contentHashCode()) * 31 + server.hashCode()
}
