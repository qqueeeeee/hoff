package com.hoff.mobile

import android.util.Log

/**
 * Logcat under the `hoff` tag (`adb logcat -s hoff`). Never log payloads, keys or file contents —
 * only ids, kinds, sizes, peers and errors.
 */
object HoffLog {
  const val TAG = "hoff"

  fun i(area: String, msg: String) {
    Log.i(TAG, "[$area] $msg")
  }

  fun w(area: String, msg: String, e: Throwable? = null) {
    Log.w(TAG, "[$area] $msg" + (e?.let { ": ${it.javaClass.simpleName}: ${it.message}" } ?: ""))
  }
}
