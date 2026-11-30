package com.hoff.mobile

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
