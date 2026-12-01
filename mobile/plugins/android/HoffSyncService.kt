package com.hoff.mobile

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

/**
 * Runs in the `:sync` process. Holds an SSE stream to the paired ntfy topic, decrypts hoff1 envelopes
 * and posts actionable notifications. Replaced by FCM wake-ups in step 3 of the roadmap.
 */
class HoffSyncService : Service() {

  companion object {
    const val PREFS_NAME = "hoff_sync_prefs"
    const val KEY_ENABLED = "enabled"
    const val STATUS_FILE_NAME = "hoff_sync_status.json"
    const val SEEN_STATE_FILE_NAME = "hoff_seen_state.json"

    const val ACTION_START_SYNC = "com.hoff.mobile.ACTION_START_SYNC"
    const val ACTION_STOP_SYNC = "com.hoff.mobile.ACTION_STOP_SYNC"
    /** Re-read the pairing file (after pair / unpair) and reconnect. */
    const val ACTION_RELOAD_PAIRING = "com.hoff.mobile.ACTION_RELOAD_PAIRING"
    const val ACTION_DOWNLOAD = "com.hoff.mobile.ACTION_DOWNLOAD"
    const val EXTRA_ENVELOPE = "extra_envelope"
    const val EXTRA_ATTACHMENT_URL = "extra_attachment_url"
    const val EXTRA_NOTIF_ID = "extra_notif_id"

    const val CHANNEL_STATUS = "hoff_service_status"
    const val CHANNEL_HANDOFFS = "hoff_handoffs"
    const val STATUS_NOTIF_ID = 4100
  }

  @Volatile
  private var workerRunning = false
  private var workerThread: Thread? = null
  private val seenIds = LinkedHashSet<String>()
  private var nextNotifId = 4200
  private var pairing: HoffPairing? = null
  private var lastEventTimeSec: Long = 0L

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    createChannels()
    loadSeenState()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP_SYNC) {
      getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, false).apply()
      workerRunning = false
      workerThread?.interrupt()
      writeStatusFile(false)
      stopSelf()
      return START_NOT_STICKY
    }

    startAsForeground()

    if (intent?.action == ACTION_DOWNLOAD) {
      handleDownload(intent)
      if (!getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)) {
        return START_NOT_STICKY
      }
    } else {
      getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, true).apply()
    }

    val latest = HoffPairing.load(this)
    HoffLog.i("sync", "onStartCommand action=${intent?.action} paired=${latest != null}")
    if (latest == null) {
      // Not paired yet: nothing to listen to.
      workerRunning = false
      workerThread?.interrupt()
      pairing = null
      writeStatusFile(false)
      return START_STICKY
    }

    val pairingChanged = latest != pairing
    pairing = latest
    if (!pairingChanged && workerRunning && workerThread?.isAlive == true) {
      return START_STICKY
    }
    if (pairingChanged) {
      lastEventTimeSec = 0L
      synchronized(seenIds) { seenIds.clear() }
      saveSeenState()
    }

    writeStatusFile(false)
    restartWorker(latest)
    return START_STICKY
  }

  private fun startAsForeground() {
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
      startForeground(STATUS_NOTIF_ID, statusNotification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
    } else {
      startForeground(STATUS_NOTIF_ID, statusNotification)
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Runs in dedicated :sync process with stopWithTask="false" so UI task dismissal keeps sync alive.
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    workerRunning = false
    workerThread?.interrupt()
    workerThread = null
    writeStatusFile(false)
    super.onDestroy()
  }

  private fun loadSeenState() {
    try {
      val f = File(filesDir, SEEN_STATE_FILE_NAME)
      if (!f.exists()) return
      val json = JSONObject(f.readText(Charsets.UTF_8))
      lastEventTimeSec = json.optLong("lastEventTimeSec", 0L).coerceAtLeast(0L)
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
      synchronized(seenIds) { for (id in seenIds) arr.put(id) }
      val json = JSONObject().apply {
        put("lastEventTimeSec", lastEventTimeSec)
        put("seenIds", arr)
      }
      writeAtomically(SEEN_STATE_FILE_NAME, json.toString())
    } catch (_: Exception) {
    }
  }

  private fun writeStatusFile(connected: Boolean) {
    try {
      val json = JSONObject().apply {
        put("paired", pairing != null)
        put("connected", connected)
        put("updatedMs", System.currentTimeMillis())
      }
      writeAtomically(STATUS_FILE_NAME, json.toString())
    } catch (_: Exception) {
    }
  }

  private fun writeAtomically(name: String, contents: String) {
    val tmp = File(filesDir, "$name.tmp")
    val dst = File(filesDir, name)
    tmp.writeText(contents, Charsets.UTF_8)
    if (!tmp.renameTo(dst)) {
      dst.writeText(contents, Charsets.UTF_8)
      tmp.delete()
    }
  }

  private fun restartWorker(active: HoffPairing) {
    workerRunning = false
    workerThread?.interrupt()

    workerRunning = true
    workerThread = Thread {
      var backoffMs = 2000L
      while (workerRunning && !Thread.currentThread().isInterrupted && pairing == active) {
        var conn: HttpURLConnection? = null
        try {
          // ntfy rejects `since=now` with 400, so always send a unix timestamp. First connect looks
          // back 60 s (seenIds dedupes) so a handoff sent while the service was starting isn't lost.
          val sinceParam = if (lastEventTimeSec > 0L) {
            (lastEventTimeSec - 2L).coerceAtLeast(0L).toString()
          } else {
            (System.currentTimeMillis() / 1000L - 60L).toString()
          }
          conn = (URL("${active.endpoint}/sse?since=$sinceParam").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 12000
            readTimeout = 120000
            setRequestProperty("Accept", "text/event-stream")
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "hoff-android/0.3.0")
            active.authorize(this)
          }

          val code = conn.responseCode
          HoffLog.i("sync", "SSE connect since=$sinceParam -> $code")
          if (code in 200..299) {
            backoffMs = 2000L
            writeStatusFile(true)
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
              while (workerRunning && !Thread.currentThread().isInterrupted && pairing == active) {
                val line = reader.readLine() ?: break
                if (line.startsWith("data:")) {
                  val jsonStr = line.removePrefix("data:").trim()
                  if (jsonStr.isNotEmpty()) handleSsePayload(active, jsonStr)
                }
              }
            }
          }
        } catch (_: InterruptedException) {
          break
        } catch (e: Exception) {
          HoffLog.w("sync", "SSE dropped, retry in ${backoffMs}ms", e)
        } finally {
          writeStatusFile(false)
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
      if (pm != null && !pm.isInteractive) return false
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

  private fun withWakeLock(tag: String, timeoutMs: Long, block: () -> Unit) {
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    val wakeLock = try {
      pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag)?.apply {
        setReferenceCounted(false)
        acquire(timeoutMs)
      }
    } catch (_: Exception) {
      null
    }
    try {
      block()
    } finally {
      try {
        if (wakeLock?.isHeld == true) wakeLock.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun handleSsePayload(active: HoffPairing, rawJson: String) = withWakeLock("hoff:sseDispatch", 20000L) {
    try {
      val outer = JSONObject(rawJson)
      val eventTime = outer.optLong("time", 0L)
      if (eventTime > lastEventTimeSec) {
        lastEventTimeSec = eventTime
        if (outer.optString("event") != "message") saveSeenState()
      }
      if (outer.optString("event") != "message") {
        if (outer.optString("event") == "keepalive" || outer.optString("event") == "open") writeStatusFile(true)
        return@withWakeLock
      }

      // Anything that doesn't decrypt with our pairing key is dropped here.
      val parsed = HoffRelay.parseEvent(active, rawJson)
      if (parsed == null) {
        HoffLog.w("sync", "drop: message not valid for this pairing")
        return@withWakeLock
      }
      val (env, attachmentUrl, _) = parsed
      if (env.from == HoffDeviceId.resolve(this)) return@withWakeLock

      synchronized(seenIds) {
        if (!seenIds.add(env.id)) {
          HoffLog.i("sync", "dup id=${env.id}")
          return@withWakeLock
        }
        while (seenIds.size > 200) {
          val iter = seenIds.iterator()
          iter.next()
          iter.remove()
        }
      }
      saveSeenState()

      if (env.kind == "hello") {
        HoffLog.i("sync", "hello from PC id=${env.id}")
        HoffRelay.recordLink(this, env.payload)
        return@withWakeLock
      }
      HoffRelay.recordLink(this, null)

      var body = env.payload
      val longText = env.kind == "text_handoff" && env.file != null && attachmentUrl != null
      if (longText) {
        // Long text: small (≤ 64 KB), fetch now so the feed and Copy have the real text.
        body = HoffCrypto.sanitizeText(
          String(HoffRelay.fetchAttachment(active, env, attachmentUrl!!, HoffCrypto.MAX_TEXT_BYTES.toLong()), Charsets.UTF_8),
          HoffCrypto.MAX_TEXT_BYTES
        )
        if (body.isEmpty()) return@withWakeLock
      }
      HoffRelay.recordInbox(this, listOf(HoffRelay.feedItem(env, attachmentUrl, body, HoffDeviceId.resolve(this))))

      val uiActive = isUiCurrentlyActive()
      HoffLog.i("sync", "recv id=${env.id} kind=${env.kind} via=${env.file?.via ?: "-"} uiActive=$uiActive")
      if (uiActive) return@withWakeLock

      if (longText) {
        postHandoffNotification(env.kind, body, null, null, null)
        return@withWakeLock
      }

      val file = env.file
      when {
        env.kind == "youtube_handoff" || env.kind == "url_handoff" ->
          postHandoffNotification(env.kind, body, body, null, null)
        file != null && file.via == "attachment" && attachmentUrl != null ->
          postHandoffNotification(env.kind, body.ifEmpty { file.name }, null, env, attachmentUrl)
        file != null && file.via == "lan" && file.url != null ->
          // Large PC file on the LAN: "Save" pulls and decrypts it (same Wi-Fi only).
          postHandoffNotification(env.kind, body.ifEmpty { file.name }, null, env, file.url)
        else -> postHandoffNotification(env.kind, body, null, null, null)
      }
    } catch (e: Exception) {
      HoffLog.w("sync", "handle payload failed", e)
    }
  }

  /** Notification "Save" tap: download + decrypt into Downloads/hoff, then offer to open it. */
  private fun handleDownload(intent: Intent) {
    val envJson = intent.getStringExtra(EXTRA_ENVELOPE) ?: return
    val url = intent.getStringExtra(EXTRA_ATTACHMENT_URL) ?: return
    val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
    val active = HoffPairing.load(this) ?: return
    val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (notifId != -1) mgr.cancel(notifId)

    Thread {
      withWakeLock("hoff:download", 30L * 60L * 1000L) {
        try {
          val env = HoffCrypto.Envelope.fromJson(JSONObject(envJson)) ?: return@withWakeLock
          val file = env.file ?: return@withWakeLock
          val saved = HoffRelay.saveFile(this, active, env, url)
          HoffLog.i("sync", "saved id=${env.id} size=${file.size}")
          postSavedNotification(file.name, HoffRelay.effectiveMime(file.name, file.mime), saved)
        } catch (e: Exception) {
          HoffLog.w("sync", "download failed", e)
          postSimpleNotification("hoff download failed", e.message ?: "Could not save file")
        }
      }
      // Started only for this download (sync disabled): don't linger as a foreground service.
      if (!getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)) {
        stopSelf()
      }
    }.apply { name = "hoff-download" }.start()
  }

  private fun nextId(): Int {
    val id = nextNotifId++
    if (nextNotifId > 4999) nextNotifId = 4200
    return id
  }

  private fun postSavedNotification(name: String, mime: String, uri: Uri) {
    val notifId = nextId()
    val openPending = PendingIntent.getActivity(
      this, notifId * 10 + 3, HoffRelay.viewIntent(uri, mime),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val n = NotificationCompat.Builder(this, CHANNEL_HANDOFFS)
      .setSmallIcon(resolveSmallIcon())
      .setContentTitle("Saved to Downloads/hoff")
      .setContentText(name)
      .setAutoCancel(true)
      .setContentIntent(openPending)
      .addAction(0, "Open", openPending)
      .build()
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(notifId, n)
  }

  private fun postSimpleNotification(title: String, body: String) {
    val n = NotificationCompat.Builder(this, CHANNEL_HANDOFFS)
      .setSmallIcon(resolveSmallIcon())
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .build()
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(nextId(), n)
  }

  private fun postHandoffNotification(
    kind: String,
    body: String,
    openUrl: String?,
    attachmentEnv: HoffCrypto.Envelope?,
    attachmentUrl: String?
  ) {
    val notifId = nextId()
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

    if (attachmentEnv == null && kind != "image_handoff") {
      val copyIntent = Intent(this, HoffActionReceiver::class.java).apply {
        action = HoffActionReceiver.ACTION_COPY
        putExtra(HoffActionReceiver.EXTRA_TEXT, openUrl ?: body)
        putExtra(HoffActionReceiver.EXTRA_NOTIF_ID, notifId)
      }
      val copyPending = PendingIntent.getBroadcast(
        this, notifId * 10 + 1, copyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      builder.addAction(0, if (openUrl != null) "Copy Link" else "Copy", copyPending)
    }

    if (attachmentEnv != null && attachmentUrl != null) {
      val dl = Intent(this, HoffSyncService::class.java).apply {
        action = ACTION_DOWNLOAD
        putExtra(EXTRA_ENVELOPE, attachmentEnv.toJson().toString())
        putExtra(EXTRA_ATTACHMENT_URL, attachmentUrl)
        putExtra(EXTRA_NOTIF_ID, notifId)
      }
      val dlPending = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        PendingIntent.getForegroundService(
          this, notifId * 10 + 2, dl, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
      } else {
        PendingIntent.getService(
          this, notifId * 10 + 2, dl, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
      }
      builder.addAction(0, "Save", dlPending)
    } else if (openUrl != null && HoffCrypto.isSafeHttpUrl(openUrl)) {
      val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(openUrl)).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
      val openPending = PendingIntent.getActivity(
        this, notifId * 10 + 2, viewIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      val btnTitle = when (kind) {
        "youtube_handoff" -> "Open YouTube"
        "file_handoff" -> "Download"
        else -> "Open"
      }
      builder.addAction(0, btnTitle, openPending)
    }

    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(notifId, builder.build())
    HoffLog.i("sync", "notified kind=$kind save=${attachmentEnv != null}")
  }

  private fun createLaunchAppIntent(): PendingIntent {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
      ?: Intent(this, MainActivity::class.java)
    launchIntent.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    return PendingIntent.getActivity(
      this, 0, launchIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun resolveSmallIcon(): Int {
    val custom = resources.getIdentifier("notification_icon", "drawable", packageName)
    return if (custom != 0) custom else applicationInfo.icon
  }

  private fun createChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    val statusChannel = NotificationChannel(
      CHANNEL_STATUS, "hoff Background Listener", NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Keeps hoff connected for instant cross-device handoffs"
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
    }
    val handoffChannel = NotificationChannel(
      CHANNEL_HANDOFFS, "hoff Handoffs", NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Instant alerts when links, text, or files arrive"
      enableVibration(true)
    }
    mgr.createNotificationChannel(statusChannel)
    mgr.createNotificationChannel(handoffChannel)
  }
}
