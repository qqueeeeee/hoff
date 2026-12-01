package com.hoff.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/**
 * Test control for the end-to-end harness (scripts/e2e.mjs). The manifest protects it with
 * `android.permission.DUMP`, which only the adb shell (and the system) holds, so other apps can't
 * reach it.
 *
 *   adb shell am broadcast -a com.hoff.mobile.debug.<ACTION> -n com.hoff.mobile/.HoffDebugReceiver --es tag t1 ...
 *
 * Every action logs exactly one `RESULT <tag> ok|fail <details>` line to logcat (tag `hoff`).
 * Actions: PAIR (uri), SET_PEER (host, port), SEND_TEXT (text), SEND_FILE (size, name, optional mime;
 * random bytes, prints their sha256), FEED, SAVE (id; prints sha256 of the decrypted file),
 * STATUS, START_SYNC.
 */
class HoffDebugReceiver : BroadcastReceiver() {
  companion object {
    private const val PREFIX = "com.hoff.mobile.debug."
  }

  override fun onReceive(context: Context, intent: Intent) {
    val action = intent.action?.removePrefix(PREFIX) ?: return
    val tag = intent.getStringExtra("tag") ?: "-"
    val app = context.applicationContext
    val pending = goAsync()
    Thread {
      try {
        val details = run(app, action, intent)
        HoffLog.i("debug", "RESULT $tag ok $details")
      } catch (e: Throwable) {
        HoffLog.i("debug", "RESULT $tag fail ${e.javaClass.simpleName}: ${e.message}")
      } finally {
        pending.finish()
      }
    }.apply { name = "hoff-debug" }.start()
  }

  private fun pairing(ctx: Context) =
    HoffPairing.load(ctx) ?: throw HoffRelay.RelayException("not paired")

  private fun run(ctx: Context, action: String, intent: Intent): String = when (action) {
    "PAIR" -> {
      val p = HoffPairing.parseUri(intent.getStringExtra("uri").orEmpty())
        ?: throw HoffRelay.RelayException("invalid pairing uri")
      if (!p.sameSecret(HoffPairing.load(ctx))) HoffRelay.clearSent(ctx)
      HoffPairing.save(ctx, p)
      ContextCompat.startForegroundService(
        ctx, Intent(ctx, HoffSyncService::class.java).apply { this.action = HoffSyncService.ACTION_RELOAD_PAIRING }
      )
      HoffRelay.sendHello(ctx, p)
      "paired topic_len=${p.topic.length}"
    }
    "SET_LAN" -> {
      HoffLan.setEnabled(ctx, intent.getStringExtra("on") == "1")
      "lan=${HoffLan.isEnabled(ctx)}"
    }
    "SET_PEER" -> {
      val host = intent.getStringExtra("host").orEmpty()
      val port = intent.getIntExtra("port", 0)
      if (host.isEmpty() || port !in 1..65535) throw HoffRelay.RelayException("host/port required")
      HoffLan.debugSetPeer(ctx, pairing(ctx), host, port)
      "peer=$host:$port"
    }
    "SEND_TEXT" -> {
      val (kind, _) = HoffRelay.sendText(ctx, pairing(ctx), intent.getStringExtra("text").orEmpty())
      "kind=$kind"
    }
    "SEND_FILE" -> {
      // Generates `size` random bytes in the cache (adb-pushed files aren't readable by the app),
      // sends them, and reports their sha256 so the harness can compare what the PC saved.
      val size = intent.getIntExtra("size", -1)
      if (size < 0) throw HoffRelay.RelayException("size required")
      val name = intent.getStringExtra("name") ?: "e2e.bin"
      val mime = intent.getStringExtra("mime") ?: "application/octet-stream"
      val dir = File(ctx.cacheDir, "e2e").apply { mkdirs() }
      val file = File(dir, name.filter { it.isLetterOrDigit() || it in "._-" })
      val digest = MessageDigest.getInstance("SHA-256")
      val rnd = java.security.SecureRandom()
      file.outputStream().buffered(256 * 1024).use { out ->
        val buf = ByteArray(64 * 1024)
        var left = size.toLong()
        while (left > 0) {
          val n = minOf(left, buf.size.toLong()).toInt()
          rnd.nextBytes(buf)
          digest.update(buf, 0, n)
          out.write(buf, 0, n)
          left -= n
        }
      }
      try {
        val res = HoffRelay.sendFile(ctx, pairing(ctx), file, name, mime)
        "$res sha256=${digest.digest().joinToString("") { "%02x".format(it) }}"
      } finally {
        file.delete()
      }
    }
    "FEED" -> {
      val items = HoffRelay.fetchFeed(ctx, pairing(ctx), intent.getStringExtra("since") ?: "local")
      val summary = (0 until items.length()).joinToString(";") { i ->
        val o = items.getJSONObject(i)
        listOf(
          o.optString("id"), o.optString("kind"), if (o.optBoolean("fromSelf")) "self" else "peer",
          o.optString("fileVia", "-"), o.optLong("fileSize", -1).toString(), o.optString("payload").length.toString()
        ).joinToString(",")
      }
      "count=${items.length()} items=$summary"
    }
    "SAVE" -> {
      val id = intent.getStringExtra("id").orEmpty()
      val p = pairing(ctx)
      val items = HoffRelay.fetchFeed(ctx, p, intent.getStringExtra("since") ?: "local")
      val item = (0 until items.length()).map { items.getJSONObject(it) }.firstOrNull { it.optString("id") == id }
        ?: throw HoffRelay.RelayException("id not in feed")
      val env = HoffCrypto.Envelope.fromJson(JSONObject(item.getString("envelope")))
        ?: throw HoffRelay.RelayException("bad envelope")
      val uri = HoffRelay.saveFile(ctx, p, env, item.optString("attachmentUrl").ifEmpty { null })
      val digest = MessageDigest.getInstance("SHA-256")
      var total = 0L
      ctx.contentResolver.openInputStream(uri)?.use { input ->
        val buf = ByteArray(256 * 1024)
        while (true) {
          val n = input.read(buf)
          if (n <= 0) break
          digest.update(buf, 0, n)
          total += n
        }
      } ?: throw HoffRelay.RelayException("saved file unreadable")
      val hex = digest.digest().joinToString("") { "%02x".format(it) }
      "uri=$uri size=$total sha256=$hex"
    }
    "STATUS" -> {
      val status = File(ctx.filesDir, HoffSyncService.STATUS_FILE_NAME).takeIf { it.exists() }?.readText()
      val link = HoffRelay.loadLink(ctx)
      "paired=${HoffPairing.load(ctx) != null} device=${HoffDeviceId.resolve(ctx)} link=${link?.first ?: "-"}@${link?.second ?: 0} status=${status ?: "-"}"
    }
    "START_SYNC" -> {
      ContextCompat.startForegroundService(
        ctx, Intent(ctx, HoffSyncService::class.java).apply { this.action = HoffSyncService.ACTION_START_SYNC }
      )
      "started"
    }
    else -> throw HoffRelay.RelayException("unknown action $action")
  }
}
