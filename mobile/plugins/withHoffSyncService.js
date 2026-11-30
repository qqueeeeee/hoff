const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
} = require("expo/config-plugins");

const PACKAGE_NAME = "com.hoff.mobile";

const HOFF_SYNC_SERVICE_KT = `package ${PACKAGE_NAME}

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class HoffSyncService : Service() {

  companion object {
    const val PREFS_NAME = "hoff_sync_prefs"
    const val KEY_TOPIC = "topic"
    const val KEY_ENABLED = "enabled"
    const val DEFAULT_TOPIC = "hoff_dev_sandbox_99"
    const val STATUS_FILE_NAME = "hoff_sync_status.json"
    const val SEEN_STATE_FILE_NAME = "hoff_seen_state.json"

    const val ACTION_START_SYNC = "${PACKAGE_NAME}.ACTION_START_SYNC"
    const val ACTION_STOP_SYNC = "${PACKAGE_NAME}.ACTION_STOP_SYNC"
    const val EXTRA_TOPIC = "extra_topic"

    const val CHANNEL_STATUS = "hoff_service_status"
    const val CHANNEL_HANDOFFS = "hoff_handoffs"
    const val STATUS_NOTIF_ID = 4100
  }

  @Volatile
  private var workerRunning = false
  private var workerThread: Thread? = null
  private val seenIds = LinkedHashSet<String>()
  private var nextNotifId = 4200
  private var currentTopic = DEFAULT_TOPIC
  private var lastEventTimeSec: Long = 0L

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    createChannels()
    loadSeenState()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP_SYNC) {
      getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(KEY_ENABLED, false)
        .apply()
      writeStatusFile(currentTopic, false)
      stopSelf()
      return START_NOT_STICKY
    }

    val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val intentTopic = intent?.getStringExtra(EXTRA_TOPIC)?.trim()
    val topic = if (!intentTopic.isNullOrEmpty()) {
      prefs.edit()
        .putString(KEY_TOPIC, intentTopic)
        .putBoolean(KEY_ENABLED, true)
        .apply()
      intentTopic
    } else {
      prefs.getString(KEY_TOPIC, DEFAULT_TOPIC)?.trim().orEmpty().ifEmpty { DEFAULT_TOPIC }
    }

    val topicChanged = topic != currentTopic
    currentTopic = topic

    val statusNotification = NotificationCompat.Builder(this, CHANNEL_STATUS)
      .setSmallIcon(resolveSmallIcon())
      .setContentTitle("hoff background sync")
      .setContentText("Listening for instant handoffs")
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setContentIntent(createLaunchAppIntent())
      .build()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(
        STATUS_NOTIF_ID,
        statusNotification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      )
    } else {
      startForeground(STATUS_NOTIF_ID, statusNotification)
    }

    if (!topicChanged && workerRunning && workerThread?.isAlive == true) {
      return START_STICKY
    }

    if (topicChanged) {
      lastEventTimeSec = 0L
      saveSeenState()
    }

    writeStatusFile(topic, false)
    restartWorker(topic)
    return START_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Runs in dedicated :sync process with stopWithTask="false" so UI task dismissal keeps sync alive.
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    workerRunning = false
    workerThread?.interrupt()
    workerThread = null
    writeStatusFile(currentTopic, false)
    super.onDestroy()
  }

  private fun loadSeenState() {
    try {
      val f = File(filesDir, SEEN_STATE_FILE_NAME)
      if (!f.exists()) return
      val json = JSONObject(f.readText(Charsets.UTF_8))
      val savedTime = json.optLong("lastEventTimeSec", 0L)
      if (savedTime > 0L) {
        lastEventTimeSec = savedTime
      }
      val arr = json.optJSONArray("seenIds") ?: return
      synchronized(seenIds) {
        seenIds.clear()
        for (i in 0 until arr.length()) {
          val id = arr.optString(i, "")
          if (id.isNotEmpty()) seenIds.add(id)
        }
      }
    } catch (_: Exception) {
    }
  }

  private fun saveSeenState() {
    try {
      val arr = org.json.JSONArray()
      synchronized(seenIds) {
        for (id in seenIds) {
          arr.put(id)
        }
      }
      val json = JSONObject().apply {
        put("lastEventTimeSec", lastEventTimeSec)
        put("seenIds", arr)
      }
      val tmp = File(filesDir, "$SEEN_STATE_FILE_NAME.tmp")
      val dst = File(filesDir, SEEN_STATE_FILE_NAME)
      tmp.writeText(json.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(dst)) {
        dst.writeText(json.toString(), Charsets.UTF_8)
        tmp.delete()
      }
    } catch (_: Exception) {
    }
  }

  private fun writeStatusFile(topic: String, connected: Boolean) {
    try {
      val json = JSONObject().apply {
        put("topic", topic)
        put("connected", connected)
        put("updatedMs", System.currentTimeMillis())
      }
      val tmp = File(filesDir, "$STATUS_FILE_NAME.tmp")
      val dst = File(filesDir, STATUS_FILE_NAME)
      tmp.writeText(json.toString(), Charsets.UTF_8)
      if (!tmp.renameTo(dst)) {
        dst.writeText(json.toString(), Charsets.UTF_8)
        tmp.delete()
      }
    } catch (_: Exception) {
    }
  }

  private fun restartWorker(topic: String) {
    workerRunning = false
    workerThread?.interrupt()

    workerRunning = true
    workerThread = Thread {
      var backoffMs = 2000L
      while (workerRunning && !Thread.currentThread().isInterrupted) {
        var conn: HttpURLConnection? = null
        try {
          val encodedTopic = URLEncoder.encode(topic, "UTF-8")
          val sinceParam = if (lastEventTimeSec > 0L) {
            (lastEventTimeSec - 2L).coerceAtLeast(0L).toString()
          } else {
            "now"
          }
          val url = URL("https://ntfy.sh/$encodedTopic/sse?since=$sinceParam")
          conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 12000
            readTimeout = 120000
            setRequestProperty("Accept", "text/event-stream")
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "hoff-android/0.2.0")
          }

          if (conn.responseCode in 200..299) {
            backoffMs = 2000L
            writeStatusFile(topic, true)
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
              while (workerRunning && !Thread.currentThread().isInterrupted) {
                val line = reader.readLine() ?: break
                if (line.startsWith("data:")) {
                  val jsonStr = line.removePrefix("data:").trim()
                  if (jsonStr.isNotEmpty()) {
                    handleSsePayload(jsonStr)
                  }
                }
              }
            }
          }
        } catch (_: InterruptedException) {
          break
        } catch (_: Exception) {
          // Reconnect after backoff
        } finally {
          writeStatusFile(topic, false)
          try {
            conn?.disconnect()
          } catch (_: Exception) {
          }
        }

        if (!workerRunning || Thread.currentThread().isInterrupted) break
        try {
          Thread.sleep(backoffMs)
          backoffMs = (backoffMs * 2).coerceAtMost(20000L)
        } catch (_: InterruptedException) {
          break
        }
      }
    }.apply {
      name = "hoff-sse-sync"
      isDaemon = true
      start()
    }
  }

  private fun isUiCurrentlyActive(): Boolean {
    return try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (pm != null && !pm.isInteractive) {
        return false
      }
      val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return false
      val procs = am.runningAppProcesses ?: return false
      procs.any {
        it.processName == packageName &&
          it.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun handleSsePayload(rawJson: String) {
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wakeLock = try {
      pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hoff:sseDispatch")?.apply {
        setReferenceCounted(false)
        acquire(5000L)
      }
    } catch (_: Exception) {
      null
    }

    try {
      val outer = JSONObject(rawJson)
      val eventTime = outer.optLong("time", 0L)
      var stateChanged = false
      if (eventTime > lastEventTimeSec) {
        lastEventTimeSec = eventTime
        stateChanged = true
      }
      if (outer.optString("event") != "message") {
        if (outer.optString("event") == "keepalive" || outer.optString("event") == "open") {
          writeStatusFile(currentTopic, true)
          if (stateChanged) saveSeenState()
        }
        return
      }

      val id = outer.optString("id")
      if (id.isEmpty()) return

      synchronized(seenIds) {
        if (seenIds.contains(id)) return
        seenIds.add(id)
        if (seenIds.size > 200) {
          val iter = seenIds.iterator()
          if (iter.hasNext()) {
            iter.next()
            iter.remove()
          }
        }
      }
      saveSeenState()

      if (isUiCurrentlyActive()) return

      val rawMessage = outer.optString("message", "")
      val titleHeader = outer.optString("title", "")
      val attachment = outer.optJSONObject("attachment")
      val attachmentUrl = attachment?.optString("url", "")?.takeIf { isSafeHttpUrl(it) }
      val attachmentType = attachment?.optString("type", "") ?: ""

      var kind = "text_handoff"
      var payload = rawMessage.trim()
      var senderId = ""

      try {
        val inner = JSONObject(rawMessage)
        senderId = inner.optString("sender", "").trim()
        if (senderId.isNotEmpty() && senderId == HoffDeviceId.resolve(this)) {
          return
        }
        val innerKind = inner.optString("type")
        val innerPayload = inner.optString("payload")
        if (innerPayload.isNotEmpty() && innerKind in setOf(
            "youtube_handoff",
            "url_handoff",
            "text_handoff",
            "image_handoff",
            "file_handoff"
          )
        ) {
          kind = innerKind
          payload = innerPayload.trim()
        }
      } catch (_: Exception) {
        if (attachmentUrl != null) {
          kind = if (attachmentType.startsWith("image/")) "image_handoff" else "file_handoff"
          payload = attachment?.optString("name", "Handoff attachment") ?: "Handoff attachment"
        } else if (isSafeHttpUrl(payload)) {
          val lower = payload.lowercase()
          kind = if (lower.contains("youtube.com/") || lower.contains("youtu.be/")) {
            "youtube_handoff"
          } else {
            "url_handoff"
          }
        }
      }

      if (payload.isEmpty()) return
      if ((kind == "youtube_handoff" || kind == "url_handoff") && !isSafeHttpUrl(payload)) {
        return
      }

      val openUrl = when {
        kind == "youtube_handoff" || kind == "url_handoff" -> payload
        attachmentUrl != null -> attachmentUrl
        kind == "file_handoff" && isSafeHttpUrl(payload) -> payload
        else -> null
      }

      val displayBody = if (kind == "file_handoff" && titleHeader.isNotEmpty()) {
        titleHeader.removePrefix("File Handoff · ")
      } else {
        payload
      }

      postHandoffNotification(kind, displayBody, openUrl)
    } catch (_: Exception) {
    } finally {
      try {
        if (wakeLock?.isHeld == true) {
          wakeLock.release()
        }
      } catch (_: Exception) {
      }
    }
  }

  private fun postHandoffNotification(kind: String, body: String, openUrl: String?) {
    val notifId = nextNotifId++
    if (nextNotifId > 4999) nextNotifId = 4200

    val title = when (kind) {
      "youtube_handoff" -> "YouTube Handoff"
      "url_handoff" -> "Link Handoff"
      "image_handoff" -> "Screenshot Handoff"
      "file_handoff" -> "File Handoff"
      else -> "Text Handoff"
    }

    val builder = NotificationCompat.Builder(this, CHANNEL_HANDOFFS)
      .setSmallIcon(resolveSmallIcon())
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setDefaults(NotificationCompat.DEFAULT_ALL)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setAutoCancel(true)
      .setContentIntent(createLaunchAppIntent())

    if (kind != "image_handoff") {
      val copyIntent = Intent(this, HoffActionReceiver::class.java).apply {
        action = HoffActionReceiver.ACTION_COPY
        putExtra(HoffActionReceiver.EXTRA_TEXT, openUrl ?: body)
        putExtra(HoffActionReceiver.EXTRA_NOTIF_ID, notifId)
      }
      val copyPending = PendingIntent.getBroadcast(
        this,
        notifId * 10 + 1,
        copyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      builder.addAction(0, if (openUrl != null) "Copy Link" else "Copy", copyPending)
    }

    if (openUrl != null && isSafeHttpUrl(openUrl)) {
      val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(openUrl)).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }
      val openPending = PendingIntent.getActivity(
        this,
        notifId * 10 + 2,
        viewIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      val btnTitle = when (kind) {
        "youtube_handoff" -> "Open YouTube"
        "file_handoff" -> "Download"
        else -> "Open"
      }
      builder.addAction(0, btnTitle, openPending)
    }

    val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    mgr.notify(notifId, builder.build())
  }

  private fun createLaunchAppIntent(): PendingIntent {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
      ?: Intent(this, MainActivity::class.java)
    launchIntent.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    return PendingIntent.getActivity(
      this,
      0,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun resolveSmallIcon(): Int {
    val custom = resources.getIdentifier("notification_icon", "drawable", packageName)
    return if (custom != 0) custom else applicationInfo.icon
  }

  private fun isSafeHttpUrl(raw: String): Boolean {
    return try {
      val scheme = Uri.parse(raw.trim()).scheme?.lowercase()
      scheme == "http" || scheme == "https"
    } catch (_: Exception) {
      false
    }
  }

  private fun createChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    val statusChannel = NotificationChannel(
      CHANNEL_STATUS,
      "hoff Background Listener",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Keeps hoff connected for instant cross-device handoffs"
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
    }

    val handoffChannel = NotificationChannel(
      CHANNEL_HANDOFFS,
      "hoff Handoffs",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Instant alerts when links, text, or files arrive"
      enableVibration(true)
    }

    mgr.createNotificationChannel(statusChannel)
    mgr.createNotificationChannel(handoffChannel)
  }
}
`;

const HOFF_ACTION_RECEIVER_KT = `package ${PACKAGE_NAME}

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast

class HoffActionReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_COPY = "${PACKAGE_NAME}.ACTION_COPY_HANDOFF"
    const val EXTRA_TEXT = "extra_text"
    const val EXTRA_NOTIF_ID = "extra_notif_id"
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_COPY) return
    val text = intent.getStringExtra(EXTRA_TEXT) ?: return
    val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)

    try {
      val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      clipboard?.setPrimaryClip(ClipData.newPlainText("hoff", text))
    } catch (_: Exception) {
    }

    if (notifId != -1) {
      val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      mgr?.cancel(notifId)
    }

    Toast.makeText(context, "Copied via hoff", Toast.LENGTH_SHORT).show()
  }
}
`;

const HOFF_BOOT_RECEIVER_KT = `package ${PACKAGE_NAME}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

class HoffBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
    val prefs = context.getSharedPreferences(HoffSyncService.PREFS_NAME, Context.MODE_PRIVATE)
    val enabled = prefs.getBoolean(HoffSyncService.KEY_ENABLED, false)
    if (!enabled) return

    try {
      val serviceIntent = Intent(context, HoffSyncService::class.java).apply {
        action = HoffSyncService.ACTION_START_SYNC
      }
      ContextCompat.startForegroundService(context, serviceIntent)
    } catch (_: Exception) {
      // Android 15+ may disallow BOOT_COMPLETED startForegroundService while battery-restricted
    }
  }
}
`;

const HOFF_SYNC_MODULE_KT = `package ${PACKAGE_NAME}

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

class HoffSyncModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "HoffSyncBridge"

  @ReactMethod
  fun startSync(topic: String, promise: Promise) {
    try {
      val cleanTopic = topic.trim().ifEmpty { HoffSyncService.DEFAULT_TOPIC }
      reactContext
        .getSharedPreferences(HoffShareActivity.UI_PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString(HoffShareActivity.KEY_TOPIC, cleanTopic)
        .apply()

      val intent = Intent(reactContext, HoffSyncService::class.java).apply {
        action = HoffSyncService.ACTION_START_SYNC
        putExtra(HoffSyncService.EXTRA_TOPIC, cleanTopic)
      }
      ContextCompat.startForegroundService(reactContext, intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("START_SYNC_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun saveTopic(topic: String) {
    val cleanTopic = topic.trim().ifEmpty { HoffSyncService.DEFAULT_TOPIC }
    reactContext
      .getSharedPreferences(HoffShareActivity.UI_PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(HoffShareActivity.KEY_TOPIC, cleanTopic)
      .apply()
  }

  @ReactMethod
  fun getDeviceId(promise: Promise) {
    try {
      promise.resolve(HoffDeviceId.resolve(reactContext))
    } catch (e: Exception) {
      promise.reject("DEVICE_ID_ERROR", e.message, e)
    }
  }

  @ReactMethod
  fun stopSync(promise: Promise) {
    try {
      val intent = Intent(reactContext, HoffSyncService::class.java).apply {
        action = HoffSyncService.ACTION_STOP_SYNC
      }
      reactContext.startService(intent)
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
      val notifEnabled = NotificationManagerCompat.from(reactContext).areNotificationsEnabled()
      val batteryUnrestricted = isIgnoringBatteryOptimizations()
      var sseConnected = false
      var topic = HoffSyncService.DEFAULT_TOPIC

      val statusFile = File(reactContext.filesDir, HoffSyncService.STATUS_FILE_NAME)
      if (statusFile.exists()) {
        val json = JSONObject(statusFile.readText(Charsets.UTF_8))
        sseConnected = json.optBoolean("connected", false) && running
        val savedTopic = json.optString("topic", "").trim()
        if (savedTopic.isNotEmpty()) topic = savedTopic
      }

      val map = Arguments.createMap().apply {
        putBoolean("bridgeAvailable", true)
        putBoolean("serviceRunning", running)
        putBoolean("notificationsEnabled", notifEnabled)
        putBoolean("batteryUnrestricted", batteryUnrestricted)
        putBoolean("sseConnected", sseConnected)
        putString("topic", topic)
      }
      promise.resolve(map)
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
      ).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }
      try {
        reactContext.startActivity(direct)
        promise.resolve(true)
      } catch (_: Exception) {
        val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
          flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
        reactContext.startActivity(fallback)
        promise.resolve(true)
      }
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
      }.apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }
      reactContext.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("OPEN_NOTIF_SETTINGS_ERROR", e.message, e)
    }
  }

  @Suppress("DEPRECATION")
  private fun isServiceRunning(): Boolean {
    return try {
      val am = reactContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        ?: return false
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
`;

const HOFF_SHARE_ACTIVITY_KT = `package ${PACKAGE_NAME}

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.Locale

class HoffShareActivity : Activity() {

  companion object {
    const val UI_PREFS_NAME = "hoff_ui_prefs"
    const val KEY_TOPIC = "topic"
    const val DEFAULT_TOPIC = "hoff_dev_sandbox_99"
    private const val MAX_FILE_BYTES = 14L * 1024L * 1024L
    private const val MAX_TEXT_CHARS = 8192
  }

  private data class StagedFile(
    val file: File,
    val displayName: String,
    val isImage: Boolean,
    val sizeBytes: Long
  )

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val appCtx = applicationContext
    val topic = appCtx.getSharedPreferences(UI_PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_TOPIC, DEFAULT_TOPIC)
      ?.trim()
      ?.ifEmpty { DEFAULT_TOPIC }
      ?: DEFAULT_TOPIC

    val action = intent?.action
    if (action == Intent.ACTION_SEND) {
      handleSingleSend(appCtx, topic, intent)
    } else if (action == Intent.ACTION_SEND_MULTIPLE) {
      handleMultipleSend(appCtx, topic, intent)
    }

    finish()
  }

  private fun handleSingleSend(appCtx: Context, topic: String, shareIntent: Intent) {
    val mime = shareIntent.type?.lowercase(Locale.ROOT) ?: ""

    @Suppress("DEPRECATION")
    val streamUri = shareIntent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
    if (streamUri != null) {
      val staged = stageUriToCache(appCtx, streamUri, mime) ?: return
      showToast(appCtx, "Sending to PC via hoff...")
      Thread {
        uploadStagedFiles(appCtx, topic, listOf(staged))
      }.start()
      return
    }

    val rawText = shareIntent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
      ?: shareIntent.getStringExtra(Intent.EXTRA_HTML_TEXT)
    val subject = shareIntent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
    val payload = resolveTextPayload(rawText, subject)
    if (payload.isEmpty()) {
      showToast(appCtx, "Nothing to share with hoff")
      return
    }

    showToast(appCtx, "Sending to PC via hoff...")
    Thread {
      sendTextHandoff(appCtx, topic, payload)
    }.start()
  }

  private fun handleMultipleSend(appCtx: Context, topic: String, shareIntent: Intent) {
    val mime = shareIntent.type?.lowercase(Locale.ROOT) ?: ""

    @Suppress("DEPRECATION")
    val uris = shareIntent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
    if (uris.isNullOrEmpty()) {
      val rawText = shareIntent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
      val payload = resolveTextPayload(rawText, null)
      if (payload.isNotEmpty()) {
        showToast(appCtx, "Sending to PC via hoff...")
        Thread {
          sendTextHandoff(appCtx, topic, payload)
        }.start()
      }
      return
    }

    val stagedList = mutableListOf<StagedFile>()
    for (uri in uris.take(5)) {
      val staged = stageUriToCache(appCtx, uri, mime)
      if (staged != null) {
        stagedList.add(staged)
      }
    }
    if (stagedList.isEmpty()) return

    showToast(appCtx, "Sending to PC via hoff...")
    Thread {
      uploadStagedFiles(appCtx, topic, stagedList)
    }.start()
  }

  private fun resolveTextPayload(rawText: String?, subject: String?): String {
    val cleaned = sanitizeText(rawText ?: "")
    if (cleaned.isEmpty()) return ""
    if (isSingleHttpUrl(cleaned)) return cleaned

    // Many Android browsers share "<Page Title>\\n<https://url>". Extract the pure URL when matched.
    val lines = cleaned.lines().map { it.trim() }.filter { it.isNotEmpty() }
    if (lines.size == 2 && isSingleHttpUrl(lines[1])) {
      val cleanSubject = sanitizeText(subject ?: "")
      if (cleanSubject.isEmpty() || lines[0].equals(cleanSubject, ignoreCase = true)) {
        return lines[1]
      }
    }
    return cleaned
  }

  private fun stageUriToCache(appCtx: Context, uri: Uri, fallbackMime: String): StagedFile? {
    var displayName = queryDisplayName(uri)
    val resolvedMime = (contentResolver.getType(uri) ?: fallbackMime).lowercase(Locale.ROOT)
    val isImage = resolvedMime.startsWith("image/")

    if (displayName.isNullOrBlank()) {
      val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(resolvedMime)
      displayName = if (isImage) {
        "hoff_share_\${System.currentTimeMillis()}.\${ext ?: "jpg"}"
      } else {
        "hoff_share_\${System.currentTimeMillis()}.\${ext ?: "bin"}"
      }
    }

    val safeFileName = displayName.replace(Regex("[^\\\\w.\\\\-() ]+"), "_")
    val tempFile = File(cacheDir, "share_\${System.nanoTime()}_$safeFileName")

    return try {
      var total = 0L
      contentResolver.openInputStream(uri)?.use { input ->
        FileOutputStream(tempFile).use { output ->
          val buffer = ByteArray(16 * 1024)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            total += read
            if (total > MAX_FILE_BYTES) {
              throw IllegalArgumentException("File too large (max 14 MB)")
            }
            output.write(buffer, 0, read)
          }
        }
      } ?: run {
        showToast(appCtx, "Could not read shared item")
        return null
      }

      StagedFile(tempFile, safeFileName, isImage, total)
    } catch (e: IllegalArgumentException) {
      tempFile.delete()
      showToast(appCtx, e.message ?: "File too large (max 14 MB)")
      null
    } catch (_: Exception) {
      tempFile.delete()
      showToast(appCtx, "Could not read shared item")
      null
    }
  }

  private fun queryDisplayName(uri: Uri): String? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (idx >= 0) cursor.getString(idx) else null
        } else {
          null
        }
      }
    } catch (_: Exception) {
      null
    } ?: uri.lastPathSegment
  }

  private fun sendTextHandoff(appCtx: Context, topic: String, payload: String) {
    val kind = classifyTextKind(payload)
    var conn: HttpURLConnection? = null
    try {
      val encodedTopic = URLEncoder.encode(topic, "UTF-8")
      val url = URL("https://ntfy.sh/$encodedTopic")
      val body = JSONObject().apply {
        put("type", kind)
        put("payload", payload)
        put("sender", HoffDeviceId.resolve(appCtx))
      }.toString().toByteArray(Charsets.UTF_8)

      conn = (url.openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        doOutput = true
        connectTimeout = 10000
        readTimeout = 15000
        setRequestProperty("Content-Type", "application/json")
        setRequestProperty("User-Agent", "hoff-android/0.2.0")
        if (kind == "youtube_handoff" || kind == "url_handoff") {
          setRequestProperty("X-Click", payload)
        }
      }
      conn.outputStream.use { it.write(body) }

      if (conn.responseCode in 200..299) {
        val label = when (kind) {
          "youtube_handoff" -> "YouTube link sent to PC via hoff"
          "url_handoff" -> "Link sent to PC via hoff"
          else -> "Text sent to PC via hoff"
        }
        showToast(appCtx, label)
      } else {
        showToast(appCtx, "Failed to send via hoff")
      }
    } catch (_: Exception) {
      showToast(appCtx, "Offline — could not send via hoff")
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Exception) {
      }
    }
  }

  private fun uploadStagedFiles(appCtx: Context, topic: String, files: List<StagedFile>) {
    var sentCount = 0
    for (item in files) {
      var conn: HttpURLConnection? = null
      try {
        val encodedTopic = URLEncoder.encode(topic, "UTF-8")
        val url = URL("https://ntfy.sh/$encodedTopic")
        val headerName = item.displayName.replace(Regex("[\\\\r\\\\n]"), "_")
        val summary = if (item.isImage) {
          val kb = (item.sizeBytes / 1024L).coerceAtLeast(1L)
          "Shared image ($kb KB)"
        } else {
          "$headerName (\${formatSize(item.sizeBytes)})"
        }
        val messageJson = JSONObject().apply {
          put("type", if (item.isImage) "image_handoff" else "file_handoff")
          put("payload", summary)
          put("sender", HoffDeviceId.resolve(appCtx))
        }.toString()

        conn = (url.openConnection() as HttpURLConnection).apply {
          requestMethod = "PUT"
          doOutput = true
          connectTimeout = 15000
          readTimeout = 60000
          setFixedLengthStreamingMode(item.sizeBytes)
          setRequestProperty("Filename", headerName)
          setRequestProperty("Title", if (item.isImage) "Image Handoff" else "File Handoff")
          setRequestProperty("Message", messageJson)
          setRequestProperty("User-Agent", "hoff-android/0.2.0")
        }

        FileInputStream(item.file).use { input ->
          conn.outputStream.use { output ->
            val buf = ByteArray(16 * 1024)
            while (true) {
              val n = input.read(buf)
              if (n <= 0) break
              output.write(buf, 0, n)
            }
          }
        }

        if (conn.responseCode in 200..299) {
          sentCount++
        }
      } catch (_: Exception) {
      } finally {
        try {
          conn?.disconnect()
        } catch (_: Exception) {
        }
        item.file.delete()
      }
    }

    if (sentCount == files.size) {
      val msg = if (files.size == 1) {
        if (files[0].isImage) "Image sent to PC via hoff" else "Sent \${files[0].displayName} via hoff"
      } else {
        "Sent $sentCount items to PC via hoff"
      }
      showToast(appCtx, msg)
    } else if (sentCount > 0) {
      showToast(appCtx, "Sent $sentCount of \${files.size} items via hoff")
    } else {
      showToast(appCtx, "Failed to send via hoff")
    }
  }

  private fun classifyTextKind(trimmed: String): String {
    if (!trimmed.any { it.isWhitespace() } && isSingleHttpUrl(trimmed)) {
      val uri = Uri.parse(trimmed)
      val host = uri.host?.lowercase(Locale.ROOT) ?: ""
      val path = uri.path ?: ""
      val isYtHost = host in setOf(
        "youtu.be",
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtube-nocookie.com",
        "www.youtube-nocookie.com"
      )
      val isYtPath = if (host == "youtu.be") {
        path.trim('/').isNotEmpty()
      } else if (path == "/watch") {
        !uri.getQueryParameter("v").isNullOrBlank()
      } else {
        listOf("/shorts/", "/live/", "/embed/", "/v/").any { prefix ->
          path.startsWith(prefix) && path.removePrefix(prefix).trim('/').isNotEmpty()
        }
      }
      return if (isYtHost && isYtPath) "youtube_handoff" else "url_handoff"
    }
    return "text_handoff"
  }

  private fun isSingleHttpUrl(raw: String): Boolean {
    if (raw.isEmpty() || raw.any { it.isWhitespace() }) return false
    return try {
      val uri = Uri.parse(raw)
      val scheme = uri.scheme?.lowercase(Locale.ROOT)
      (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
    } catch (_: Exception) {
      false
    }
  }

  private fun sanitizeText(raw: String): String {
    val sb = StringBuilder()
    for (ch in raw) {
      if (sb.length >= MAX_TEXT_CHARS) break
      val code = ch.code
      val allowedCtrl = code == 9 || code == 10 || code == 13
      if ((code >= 32 && code != 127) || allowedCtrl) {
        sb.append(ch)
      }
    }
    return sb.toString().trim()
  }

  private fun formatSize(bytes: Long): String {
    return if (bytes >= 1024L * 1024L) {
      String.format(Locale.US, "%.1f MB", bytes.toDouble() / (1024.0 * 1024.0))
    } else {
      "\${(bytes / 1024L).coerceAtLeast(1L)} KB"
    }
  }

  private fun showToast(appCtx: Context, message: String) {
    Handler(Looper.getMainLooper()).post {
      Toast.makeText(appCtx, message, Toast.LENGTH_SHORT).show()
    }
  }
}
`;

const HOFF_DEVICE_ID_KT = `package ${PACKAGE_NAME}

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import java.security.MessageDigest

object HoffDeviceId {
  @SuppressLint("HardwareIds")
  fun resolve(context: Context): String {
    val androidId = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
    val seed = if (!androidId.isNullOrBlank()) {
      "$androidId:\${context.packageName}"
    } else {
      context.packageName
    }
    val digest = MessageDigest.getInstance("SHA-256").digest(seed.toByteArray(Charsets.UTF_8))
    val hex = digest.take(8).joinToString("") { "%02x".format(it) }
    return "mob_$hex"
  }
}
`;

const HOFF_SYNC_PACKAGE_KT = `package ${PACKAGE_NAME}

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class HoffSyncPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
    return if (name == "HoffSyncBridge") HoffSyncModule(reactContext) else null
  }

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider {
    return object : ReactModuleInfoProvider {
      override fun getReactModuleInfos(): Map<String, ReactModuleInfo> = mapOf(
        "HoffSyncBridge" to ReactModuleInfo(
          "HoffSyncBridge",
          HoffSyncModule::class.java.name,
          false,
          false,
          false,
          false
        )
      )
    }
  }
}
`;

function ensurePermission(manifest, name) {
  manifest["uses-permission"] = manifest["uses-permission"] || [];
  const exists = manifest["uses-permission"].some(
    (p) => p.$ && p.$["android:name"] === name,
  );
  if (!exists) {
    manifest["uses-permission"].push({ $: { "android:name": name } });
  }
}

module.exports = function withHoffSyncService(config) {
  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    ensurePermission(manifest, "android.permission.FOREGROUND_SERVICE");
    ensurePermission(manifest, "android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING");
    ensurePermission(manifest, "android.permission.RECEIVE_BOOT_COMPLETED");
    ensurePermission(manifest, "android.permission.POST_NOTIFICATIONS");
    ensurePermission(manifest, "android.permission.WAKE_LOCK");
    ensurePermission(manifest, "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS");

    const app = manifest.application?.[0];
    if (app) {
      app.service = (app.service || []).filter(
        (s) => s.$?.["android:name"] !== ".HoffSyncService",
      );
      app.service.push({
        $: {
          "android:name": ".HoffSyncService",
          "android:enabled": "true",
          "android:exported": "false",
          "android:stopWithTask": "false",
          "android:process": ":sync",
          "android:foregroundServiceType": "remoteMessaging",
        },
      });

      app.activity = (app.activity || []).filter(
        (a) => a.$?.["android:name"] !== ".HoffShareActivity",
      );
      app.activity.push({
        $: {
          "android:name": ".HoffShareActivity",
          "android:label": "hoff",
          "android:exported": "true",
          "android:excludeFromRecents": "true",
          "android:noHistory": "true",
          "android:theme": "@android:style/Theme.Translucent.NoTitleBar",
        },
        "intent-filter": [
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "text/plain" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "image/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "*/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND_MULTIPLE" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "image/*" } }],
          },
          {
            action: [{ $: { "android:name": "android.intent.action.SEND_MULTIPLE" } }],
            category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
            data: [{ $: { "android:mimeType": "*/*" } }],
          },
        ],
      });

      app.receiver = (app.receiver || []).filter(
        (r) =>
          r.$?.["android:name"] !== ".HoffActionReceiver" &&
          r.$?.["android:name"] !== ".HoffBootReceiver",
      );
      app.receiver.push({
        $: {
          "android:name": ".HoffActionReceiver",
          "android:enabled": "true",
          "android:exported": "false",
        },
      });
      app.receiver.push({
        $: {
          "android:name": ".HoffBootReceiver",
          "android:enabled": "true",
          "android:exported": "false",
          "android:process": ":sync",
        },
        "intent-filter": [
          {
            action: [{ $: { "android:name": "android.intent.action.BOOT_COMPLETED" } }],
          },
        ],
      });
    }
    return cfg;
  });

  config = withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes("add(HoffSyncPackage())")) {
      src = src.replace(
        "// add(MyReactNativePackage())",
        "// add(MyReactNativePackage())\n          add(HoffSyncPackage())",
      );
    }
    cfg.modResults.contents = src;
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const targetDir = path.join(
        cfg.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "java",
        ...PACKAGE_NAME.split("."),
      );
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, "HoffDeviceId.kt"), HOFF_DEVICE_ID_KT);
      fs.writeFileSync(path.join(targetDir, "HoffSyncService.kt"), HOFF_SYNC_SERVICE_KT);
      fs.writeFileSync(path.join(targetDir, "HoffActionReceiver.kt"), HOFF_ACTION_RECEIVER_KT);
      fs.writeFileSync(path.join(targetDir, "HoffBootReceiver.kt"), HOFF_BOOT_RECEIVER_KT);
      fs.writeFileSync(path.join(targetDir, "HoffShareActivity.kt"), HOFF_SHARE_ACTIVITY_KT);
      fs.writeFileSync(path.join(targetDir, "HoffSyncModule.kt"), HOFF_SYNC_MODULE_KT);
      fs.writeFileSync(path.join(targetDir, "HoffSyncPackage.kt"), HOFF_SYNC_PACKAGE_KT);
      return cfg;
    },
  ]);

  return config;
};
