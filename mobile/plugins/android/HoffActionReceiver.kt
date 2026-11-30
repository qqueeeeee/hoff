package com.hoff.mobile

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast

class HoffActionReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_COPY = "com.hoff.mobile.ACTION_COPY_HANDOFF"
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
