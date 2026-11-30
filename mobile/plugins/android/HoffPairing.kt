package com.hoff.mobile

import android.content.Context
import android.net.Uri
import org.json.JSONObject
import java.io.File

/**
 * Pairing secret (topic + AES key) imported from the desktop QR code (PROTOCOL.md §1).
 * Stored as a private file instead of SharedPreferences because it is read from both the UI
 * process and the `:sync` process, and SharedPreferences caches per process.
 */
data class HoffPairing(val topic: String, val key: ByteArray, val deviceName: String) {

  val endpoint: String get() = "https://ntfy.sh/$topic"

  companion object {
    private const val FILE_NAME = "hoff_pairing.json"
    private val TOPIC_RE = Regex("^hoff_[a-z2-7]{26}$")

    fun isValidTopic(topic: String) = TOPIC_RE.matches(topic)

    /** Parses `hoff://pair?v=1&t=<topic>&k=<b64url key>&n=<name>`; returns null if anything is off. */
    fun parseUri(raw: String): HoffPairing? = try {
      val uri = Uri.parse(raw.trim())
      if (uri.scheme != "hoff" || uri.host != "pair" || uri.getQueryParameter("v") != "1") {
        null
      } else {
        val topic = uri.getQueryParameter("t").orEmpty()
        val key = HoffCrypto.b64uDecode(uri.getQueryParameter("k").orEmpty())
        val name = HoffCrypto.sanitizeText(uri.getQueryParameter("n").orEmpty(), 64).ifEmpty { "PC" }
        if (isValidTopic(topic) && key != null && key.size == 32) HoffPairing(topic, key, name) else null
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
        if (json.optInt("v") == 1 && isValidTopic(topic) && key != null && key.size == 32) {
          HoffPairing(topic, key, json.optString("name", "PC"))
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

  override fun equals(other: Any?): Boolean =
    other is HoffPairing && topic == other.topic && key.contentEquals(other.key)

  override fun hashCode(): Int = topic.hashCode() * 31 + key.contentHashCode()
}
