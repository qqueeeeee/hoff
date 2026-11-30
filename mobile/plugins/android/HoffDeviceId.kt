package com.hoff.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import java.security.MessageDigest

object HoffDeviceId {
  @SuppressLint("HardwareIds")
  fun resolve(context: Context): String {
    val androidId = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
    val seed = if (!androidId.isNullOrBlank()) {
      "$androidId:${context.packageName}"
    } else {
      context.packageName
    }
    val digest = MessageDigest.getInstance("SHA-256").digest(seed.toByteArray(Charsets.UTF_8))
    val hex = digest.take(8).joinToString("") { "%02x".format(it) }
    return "mob_$hex"
  }
}
