package com.hoff.mobile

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
import java.io.File
import java.io.FileOutputStream
import java.util.Locale

/** Android share-sheet target: seals whatever was shared and sends it to the paired PC. */
class HoffShareActivity : Activity() {

  data class StagedFile(val file: File, val displayName: String, val mime: String, val sizeBytes: Long)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val appCtx = applicationContext
    val pairing = HoffPairing.load(appCtx)

    if (pairing == null) {
      showToast(appCtx, "Pair hoff with your PC first")
      packageManager.getLaunchIntentForPackage(packageName)?.let {
        it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(it)
      }
      finish()
      return
    }

    when (intent?.action) {
      Intent.ACTION_SEND -> handleSingleSend(appCtx, pairing, intent)
      Intent.ACTION_SEND_MULTIPLE -> handleMultipleSend(appCtx, pairing, intent)
    }
    finish()
  }

  private fun handleSingleSend(appCtx: Context, pairing: HoffPairing, shareIntent: Intent) {
    val mime = shareIntent.type?.lowercase(Locale.ROOT) ?: ""

    @Suppress("DEPRECATION")
    val streamUri = shareIntent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
    if (streamUri != null) {
      // Copy before finish() so FLAG_GRANT_READ_URI_PERMISSION isn't revoked mid-upload.
      val staged = stageUriToCache(appCtx, this, streamUri, mime) ?: return
      showToast(appCtx, "Sending to PC via hoff...")
      Thread { uploadStagedFiles(appCtx, pairing, listOf(staged)) }.start()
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
    Thread { sendTextHandoff(appCtx, pairing, payload) }.start()
  }

  private fun handleMultipleSend(appCtx: Context, pairing: HoffPairing, shareIntent: Intent) {
    val mime = shareIntent.type?.lowercase(Locale.ROOT) ?: ""

    @Suppress("DEPRECATION")
    val uris = shareIntent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
    if (uris.isNullOrEmpty()) {
      val payload = resolveTextPayload(shareIntent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString(), null)
      if (payload.isNotEmpty()) {
        showToast(appCtx, "Sending to PC via hoff...")
        Thread { sendTextHandoff(appCtx, pairing, payload) }.start()
      }
      return
    }

    val stagedList = uris.take(5).mapNotNull { stageUriToCache(appCtx, this, it, mime) }
    if (stagedList.isEmpty()) return
    showToast(appCtx, "Sending to PC via hoff...")
    Thread { uploadStagedFiles(appCtx, pairing, stagedList) }.start()
  }

  private fun resolveTextPayload(rawText: String?, subject: String?): String {
    val cleaned = HoffCrypto.sanitizeText(rawText ?: "", HoffCrypto.MAX_TEXT_BYTES)
    if (cleaned.isEmpty()) return ""
    if (HoffCrypto.isSafeHttpUrl(cleaned)) return cleaned

    // Many Android browsers share "<Page Title>\n<https://url>". Extract the pure URL when matched.
    val lines = cleaned.lines().map { it.trim() }.filter { it.isNotEmpty() }
    if (lines.size == 2 && HoffCrypto.isSafeHttpUrl(lines[1])) {
      val cleanSubject = HoffCrypto.sanitizeText(subject ?: "")
      if (cleanSubject.isEmpty() || lines[0].equals(cleanSubject, ignoreCase = true)) return lines[1]
    }
    return cleaned
  }

  private fun sendTextHandoff(appCtx: Context, pairing: HoffPairing, payload: String) {
    try {
      val (kind, _) = HoffRelay.sendText(appCtx, pairing, payload)
      showToast(
        appCtx,
        when (kind) {
          "youtube_handoff" -> "YouTube link sent to PC via hoff"
          "url_handoff" -> "Link sent to PC via hoff"
          else -> "Text sent to PC via hoff"
        }
      )
    } catch (e: HoffRelay.RelayException) {
      showToast(appCtx, e.message ?: "Failed to send via hoff")
    } catch (_: Exception) {
      showToast(appCtx, "Offline — could not send via hoff")
    }
  }

  private fun uploadStagedFiles(appCtx: Context, pairing: HoffPairing, files: List<StagedFile>) {
    var sentCount = 0
    var lastError: String? = null
    for (item in files) {
      try {
        HoffRelay.sendFile(appCtx, pairing, item.file, item.displayName, item.mime)
        sentCount++
      } catch (e: Exception) {
        lastError = e.message
      } finally {
        item.file.delete()
      }
    }

    val msg = when {
      sentCount == files.size && files.size == 1 ->
        if (files[0].mime.startsWith("image/")) "Image sent to PC via hoff" else "Sent ${files[0].displayName} via hoff"
      sentCount == files.size -> "Sent $sentCount items to PC via hoff"
      sentCount > 0 -> "Sent $sentCount of ${files.size} items via hoff"
      else -> lastError ?: "Failed to send via hoff"
    }
    showToast(appCtx, msg)
  }

  private fun showToast(appCtx: Context, message: String) {
    Handler(Looper.getMainLooper()).post { Toast.makeText(appCtx, message, Toast.LENGTH_SHORT).show() }
  }

  companion object {
    /** Files are staged in cache before sending; the LAN path takes up to this, ntfy up to 14 MB. */
    const val MAX_STAGED_BYTES = 2L shl 30

    /** Copies a content:// URI into cacheDir (≤ [MAX_STAGED_BYTES]). Shared with HoffSyncModule. */
    fun stageUriToCache(appCtx: Context, resolverCtx: Context, uri: Uri, fallbackMime: String): StagedFile? {
      val resolver = resolverCtx.contentResolver
      var displayName = queryDisplayName(resolverCtx, uri)
      val resolvedMime = (resolver.getType(uri) ?: fallbackMime).lowercase(Locale.ROOT).ifEmpty { "application/octet-stream" }

      if (displayName.isNullOrBlank()) {
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(resolvedMime)
        val fallbackExt = if (resolvedMime.startsWith("image/")) "jpg" else "bin"
        displayName = "hoff_share_${System.currentTimeMillis()}.${ext ?: fallbackExt}"
      }

      val safeFileName = HoffCrypto.sanitizeFileName(displayName)
      val tempFile = File(appCtx.cacheDir, "share_${System.nanoTime()}.tmp")

      return try {
        var total = 0L
        val opened = resolver.openInputStream(uri)?.use { input ->
          FileOutputStream(tempFile).use { output ->
            val buffer = ByteArray(16 * 1024)
            while (true) {
              val read = input.read(buffer)
              if (read <= 0) break
              total += read
              if (total > MAX_STAGED_BYTES) throw IllegalArgumentException("File too large (max 2 GB)")
              output.write(buffer, 0, read)
            }
          }
          true
        } ?: false
        if (!opened) {
          tempFile.delete()
          null
        } else {
          StagedFile(tempFile, safeFileName, resolvedMime, total)
        }
      } catch (e: Exception) {
        tempFile.delete()
        Handler(Looper.getMainLooper()).post {
          Toast.makeText(appCtx, e.message ?: "Could not read shared item", Toast.LENGTH_SHORT).show()
        }
        null
      }
    }

    private fun queryDisplayName(ctx: Context, uri: Uri): String? {
      return try {
        ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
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
  }
}
