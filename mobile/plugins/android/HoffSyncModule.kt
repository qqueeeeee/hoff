package com.hoff.mobile

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * JS bridge. All crypto and relay I/O happens natively (the pairing key never crosses into JS);
 * JS only orchestrates UI. Network calls run on [io] so they never block the module thread.
 */
class HoffSyncModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  private val io = Executors.newCachedThreadPool()

  override fun getName(): String = "HoffSyncBridge"

  private fun async(promise: Promise, code: String, block: () -> Any?) {
    io.execute {
      try {
        promise.resolve(block())
      } catch (e: HoffRelay.RelayException) {
        HoffLog.w("bridge", code, e)
        promise.reject(code, e.message, e)
      } catch (e: Exception) {
        HoffLog.w("bridge", code, e)
        promise.reject(code, e.message ?: "Network error", e)
      }
    }
  }

  private fun requirePairing(): HoffPairing =
    HoffPairing.load(reactContext) ?: throw HoffRelay.RelayException("Not paired with a PC yet")

  private fun sendServiceIntent(action: String) {
    val intent = Intent(reactContext, HoffSyncService::class.java).apply { this.action = action }
    ContextCompat.startForegroundService(reactContext, intent)
  }

  // ---- pairing ----

  @ReactMethod
  fun getPairing(promise: Promise) {
    val p = HoffPairing.load(reactContext)
    promise.resolve(Arguments.createMap().apply {
      putBoolean("paired", p != null)
      putString("deviceName", p?.deviceName)
      // Host only (no token): shown as "via <server>" in settings.
      putString("server", p?.let { android.net.Uri.parse(it.server).host })
      putBoolean("customServer", p?.isDefaultServer == false)
      putBoolean("lanEnabled", HoffLan.isEnabled(reactContext))
    })
  }

  /** Relay host, mode and the server's own limits (cached; [refresh] asks the server again). */
  @ReactMethod
  fun getRelayInfo(refresh: Boolean, promise: Promise) = async(promise, "RELAY_INFO_ERROR") {
    val pairing = requirePairing()
    val info = HoffRelay.relayInfo(reactContext, pairing, refresh)
    Arguments.createMap().apply {
      putString("host", pairing.host)
      putBoolean("customServer", !pairing.isDefaultServer)
      putBoolean("hasToken", pairing.token != null)
      putDouble("fileLimit", (info.fileLimit ?: 0L).toDouble())
      putDouble("retentionSecs", (info.retentionSecs ?: 0L).toDouble())
      putBoolean("lanEnabled", HoffLan.isEnabled(reactContext))
    }
  }

  /** The "Wi-Fi direct" setting: try the PC on the local network before the relay. */
  @ReactMethod
  fun setLanEnabled(enabled: Boolean, promise: Promise) {
    HoffLan.setEnabled(reactContext, enabled)
    promise.resolve(enabled)
  }

  /** Validates and stores a `hoff://pair?...` URI from the QR code / pasted code. */
  @ReactMethod
  fun pairWithUri(uri: String, promise: Promise) {
    val p = HoffPairing.parseUri(uri)
    if (p == null) {
      promise.reject("PAIR_INVALID", "That isn't a valid hoff pairing code")
      return
    }
    try {
      if (!p.sameSecret(HoffPairing.load(reactContext))) HoffRelay.clearSent(reactContext)
      HoffPairing.save(reactContext, p)
      if (isServiceRunning()) sendServiceIntent(HoffSyncService.ACTION_RELOAD_PAIRING)
      sayHello(p)
      promise.resolve(Arguments.createMap().apply { putString("deviceName", p.deviceName) })
    } catch (e: Exception) {
      promise.reject("PAIR_SAVE_ERROR", e.message, e)
    }
  }

  /** Sends the link-check hello in the background, retrying briefly while the network settles. */
  private fun sayHello(p: HoffPairing) {
    io.execute {
      for (attempt in 0 until 3) {
        try {
          HoffRelay.sendHello(reactContext, p)
          return@execute
        } catch (e: Exception) {
          HoffLog.w("send", "hello attempt ${attempt + 1} failed", e)
          Thread.sleep(2000L * (attempt + 1))
        }
      }
    }
  }

  /** Re-sends the hello (pull-to-refresh / "Check link"); resolves once it was sent. */
  @ReactMethod
  fun checkLink(promise: Promise) = async(promise, "LINK_ERROR") {
    HoffRelay.sendHello(reactContext, requirePairing())
    true
  }

  @ReactMethod
  fun unpair(promise: Promise) {
    HoffPairing.clear(reactContext)
    HoffRelay.clearSent(reactContext)
    if (isServiceRunning()) sendServiceIntent(HoffSyncService.ACTION_RELOAD_PAIRING)
    promise.resolve(true)
  }

  // ---- sending / feed ----

  @ReactMethod
  fun sendText(text: String, promise: Promise) = async(promise, "SEND_ERROR") {
    val (kind, payload) = HoffRelay.sendText(reactContext, requirePairing(), text)
    Arguments.createMap().apply {
      putString("kind", kind)
      putString("payload", payload)
    }
  }

  /** Sends a file or image picked in JS (content:// or file:// URI). */
  @ReactMethod
  fun sendFile(uri: String, fileName: String?, mime: String?, promise: Promise) = async(promise, "SEND_FILE_ERROR") {
    val pairing = requirePairing()
    val staged = HoffShareActivity.stageUriToCache(reactContext, reactContext, Uri.parse(uri), mime ?: "")
      ?: throw HoffRelay.RelayException("Could not read that file")
    try {
      val name = fileName?.takeIf { it.isNotBlank() } ?: staged.displayName
      HoffRelay.sendFile(reactContext, pairing, staged.file, name, mime?.takeIf { it.isNotBlank() } ?: staged.mime)
    } finally {
      staged.file.delete()
    }
  }

  /** Returns a JSON string array of decrypted feed items (see HoffRelay.fetchFeed). */
  @ReactMethod
  fun fetchFeed(since: String, promise: Promise) = async(promise, "FEED_ERROR") {
    HoffRelay.fetchFeed(reactContext, requirePairing(), since).toString()
  }

  /**
   * Downloads + decrypts a feed item's file (ntfy attachment, or the PC's LAN server for large files)
   * into Downloads/hoff and opens it. [attachmentUrl] is ignored for LAN items.
   */
  @ReactMethod
  fun downloadAndOpen(envelopeJson: String, attachmentUrl: String, promise: Promise) =
    async(promise, "DOWNLOAD_ERROR") {
      val pairing = requirePairing()
      val env = HoffCrypto.Envelope.fromJson(JSONObject(envelopeJson))
        ?: throw HoffRelay.RelayException("Invalid item")
      val file = env.file ?: throw HoffRelay.RelayException("Item has no file")
      val saved = HoffRelay.saveFile(reactContext, pairing, env, attachmentUrl.ifEmpty { null })
      try {
        reactContext.startActivity(HoffRelay.viewIntent(saved, HoffRelay.effectiveMime(file.name, file.mime)))
      } catch (_: Exception) {
        // No app can open this type; it's still saved in Downloads/hoff.
      }
      saved.toString()
    }

  /**
   * Decrypts an image attachment into app-private cache for in-app previews and returns a file:// URI.
   * Cached per envelope id, so repeated renders don't re-download.
   */
  @ReactMethod
  fun decryptToCache(envelopeJson: String, attachmentUrl: String, promise: Promise) =
    async(promise, "DECRYPT_ERROR") {
      val pairing = requirePairing()
      val env = HoffCrypto.Envelope.fromJson(JSONObject(envelopeJson))
        ?: throw HoffRelay.RelayException("Invalid item")
      val file = env.file ?: throw HoffRelay.RelayException("Item has no file")
      val dir = File(reactContext.cacheDir, "hoff_previews").apply { mkdirs() }
      val ext = file.name.substringAfterLast('.', "bin").filter { it.isLetterOrDigit() }.take(8).ifEmpty { "bin" }
      val target = File(dir, "${env.id.filter { it.isLetterOrDigit() }}.$ext")
      if (!target.exists() || target.length() == 0L) {
        val tmp = File(dir, "${target.name}.tmp")
        try {
          tmp.outputStream().buffered(256 * 1024).use {
            HoffRelay.fetchFileTo(pairing, env, attachmentUrl.ifEmpty { null }, it)
          }
        } catch (e: Exception) {
          tmp.delete()
          throw e
        }
        if (!tmp.renameTo(target)) {
          tmp.delete()
          throw HoffRelay.RelayException("Could not cache preview")
        }
      }
      Uri.fromFile(target).toString()
    }

  @ReactMethod
  fun getDeviceId(promise: Promise) {
    try {
      promise.resolve(HoffDeviceId.resolve(reactContext))
    } catch (e: Exception) {
      promise.reject("DEVICE_ID_ERROR", e.message, e)
    }
  }

  // ---- background service ----

  @ReactMethod
  fun startSync(promise: Promise) {
    try {
      sendServiceIntent(HoffSyncService.ACTION_START_SYNC)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("START_SYNC_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun stopSync(promise: Promise) {
    try {
      reactContext.startService(Intent(reactContext, HoffSyncService::class.java).apply {
        action = HoffSyncService.ACTION_STOP_SYNC
      })
      promise.resolve(true)
    } catch (e: Exception) {
      try {
        reactContext.stopService(Intent(reactContext, HoffSyncService::class.java))
        promise.resolve(true)
      } catch (_: Exception) {
        promise.reject("STOP_SYNC_ERROR", e.message, e)
      }
    }
  }

  @ReactMethod
  fun setAppForeground(inForeground: Boolean) {
    // Handled natively in :sync via ActivityManager & PowerManager; kept for API compatibility.
  }

  @ReactMethod
  fun isSyncRunning(promise: Promise) {
    promise.resolve(isServiceRunning())
  }

  @ReactMethod
  fun getSyncStatus(promise: Promise) {
    try {
      val running = isServiceRunning()
      var sseConnected = false
      val statusFile = File(reactContext.filesDir, HoffSyncService.STATUS_FILE_NAME)
      if (statusFile.exists()) {
        sseConnected = JSONObject(statusFile.readText(Charsets.UTF_8)).optBoolean("connected", false) && running
      }
      val pairing = HoffPairing.load(reactContext)
      promise.resolve(Arguments.createMap().apply {
        putBoolean("bridgeAvailable", true)
        putBoolean("serviceRunning", running)
        putBoolean("notificationsEnabled", NotificationManagerCompat.from(reactContext).areNotificationsEnabled())
        putBoolean("batteryUnrestricted", isIgnoringBatteryOptimizations())
        putBoolean("sseConnected", sseConnected)
        putBoolean("paired", pairing != null)
        putString("pairedDeviceName", pairing?.deviceName)
        val link = HoffRelay.loadLink(reactContext)
        putString("linkedName", link?.first)
        putDouble("linkSeenMs", (link?.second ?: 0L).toDouble())
      })
    } catch (e: Exception) {
      promise.reject("SYNC_STATUS_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun requestIgnoreBatteryOptimizations(promise: Promise) {
    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || isIgnoringBatteryOptimizations()) {
        promise.resolve(true)
        return
      }
      val direct = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:" + reactContext.packageName)
      ).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
      try {
        reactContext.startActivity(direct)
      } catch (_: Exception) {
        reactContext.startActivity(
          Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
        )
      }
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("BATTERY_OPT_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun openNotificationSettings(promise: Promise) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
          putExtra(Settings.EXTRA_APP_PACKAGE, reactContext.packageName)
        }
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
          data = Uri.parse("package:" + reactContext.packageName)
        }
      }.apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("OPEN_NOTIF_SETTINGS_ERROR", e.message, e)
    }
  }

  @Suppress("DEPRECATION")
  private fun isServiceRunning(): Boolean {
    return try {
      val am = reactContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return false
      val target = HoffSyncService::class.java.name
      am.getRunningServices(Int.MAX_VALUE).any { it.service.className == target }
    } catch (_: Exception) {
      false
    }
  }

  private fun isIgnoringBatteryOptimizations(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
    val pm = reactContext.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    return pm.isIgnoringBatteryOptimizations(reactContext.packageName)
  }
}
