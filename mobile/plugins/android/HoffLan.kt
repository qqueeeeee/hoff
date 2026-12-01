package com.hoff.mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.SystemClock
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Direct LAN transport to the paired PC (protocol/PROTOCOL.md §5). Plain HTTP, but every payload
 * is sealed with the pairing key and every delivery is confirmed by a sealed ack, so a host that
 * isn't our PC can't read or fake anything. Callers fall back to ntfy when this returns false.
 */
object HoffLan {
  private const val SERVICE_TYPE = "_hoff._tcp."
  const val CHUNK_BYTES = 1 shl 20
  private const val SEAL_OVERHEAD = HoffCrypto.NONCE_LEN + HoffCrypto.TAG_BITS / 8
  private const val RECORD_OVERHEAD = 4 + SEAL_OVERHEAD
  const val MAX_STREAM_FILE_BYTES = 8L shl 30
  private const val PEER_FILE = "hoff_lan_peer.json"
  private const val USER_AGENT = "hoff-android/0.4.0"
  private const val DISCOVERY_TIMEOUT_MS = 3000L
  private const val SETTINGS_FILE = "hoff_settings.json"
  private val refreshing = AtomicBoolean(false)

  data class Peer(val host: String, val port: Int) {
    fun url(path: String) = "http://$host:$port$path"
  }

  // ---- wire helpers (mirrors src-tauri/src/lan.rs, checked by protocol/vectors.json) ----

  fun discoveryId(topic: String): String =
    MessageDigest.getInstance("SHA-256")
      .digest("hoff1:disc:$topic".toByteArray(Charsets.UTF_8))
      .copyOfRange(0, 8)
      .joinToString("") { "%02x".format(it) }

  fun chunkAad(topic: String, id: String, index: Long, last: Boolean): ByteArray =
    "hoff1:chunk:$topic:$id:$index:${if (last) 1 else 0}".toByteArray(Charsets.UTF_8)

  fun streamLength(size: Long): Long {
    val chunks = maxOf(1L, (size + CHUNK_BYTES - 1) / CHUNK_BYTES)
    return size + chunks * RECORD_OVERHEAD
  }

  fun ackMatches(pairing: HoffPairing, body: String, id: String): Boolean {
    val t = body.trim()
    if (!t.startsWith(HoffCrypto.ENVELOPE_PREFIX)) return false
    val sealed = HoffCrypto.b64uDecode(t.removePrefix(HoffCrypto.ENVELOPE_PREFIX)) ?: return false
    val aad = "hoff1:ack:${pairing.topic}".toByteArray(Charsets.UTF_8)
    val opened = HoffCrypto.open(pairing.key, aad, sealed) ?: return false
    return String(opened, Charsets.UTF_8) == id
  }

  private fun readFully(input: InputStream, buf: ByteArray, len: Int) {
    var off = 0
    while (off < len) {
      val n = input.read(buf, off, len - off)
      if (n < 0) throw EOFException("stream ended early")
      off += n
    }
  }

  /** Encrypts exactly [size] bytes from [input] into the chunked stream format. */
  fun writeStream(input: InputStream, out: OutputStream, pairing: HoffPairing, id: String, size: Long) {
    val buf = ByteArray(CHUNK_BYTES)
    var remaining = size
    var index = 0L
    while (true) {
      val n = minOf(remaining, CHUNK_BYTES.toLong()).toInt()
      readFully(input, buf, n)
      remaining -= n
      val last = remaining == 0L
      val sealed = HoffCrypto.seal(pairing.key, chunkAad(pairing.topic, id, index, last), buf.copyOf(n))
      val len = sealed.size
      out.write(byteArrayOf((len ushr 24).toByte(), (len ushr 16).toByte(), (len ushr 8).toByte(), len.toByte()))
      out.write(sealed)
      if (last) {
        out.flush()
        return
      }
      index++
    }
  }

  /** Decrypts a stream announced as [size] plaintext bytes; rejects truncation, splicing and trailing data. */
  fun readStream(input: InputStream, out: OutputStream, pairing: HoffPairing, id: String, size: Long) {
    val lenBuf = ByteArray(4)
    var total = 0L
    var index = 0L
    while (true) {
      readFully(input, lenBuf, 4)
      val len = ((lenBuf[0].toInt() and 0xff) shl 24) or ((lenBuf[1].toInt() and 0xff) shl 16) or
        ((lenBuf[2].toInt() and 0xff) shl 8) or (lenBuf[3].toInt() and 0xff)
      if (len < SEAL_OVERHEAD || len > CHUNK_BYTES + SEAL_OVERHEAD) throw HoffRelay.RelayException("bad chunk length")
      val ptLen = (len - SEAL_OVERHEAD).toLong()
      val last = total + ptLen == size
      if (total + ptLen > size || (!last && ptLen != CHUNK_BYTES.toLong())) {
        throw HoffRelay.RelayException("stream does not match announced size")
      }
      val sealed = ByteArray(len)
      readFully(input, sealed, len)
      val pt = HoffCrypto.open(pairing.key, chunkAad(pairing.topic, id, index, last), sealed)
        ?: throw HoffRelay.RelayException("file failed to decrypt")
      out.write(pt)
      total += ptLen
      if (last) {
        if (input.read() != -1) throw HoffRelay.RelayException("unexpected data after stream")
        out.flush()
        return
      }
      index++
    }
  }

  // ---- discovery ----

  /** Only try the LAN when on Wi-Fi / Ethernet; on mobile data it would just add latency. */
  private fun onLocalNetwork(ctx: Context): Boolean = try {
    val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val caps = cm.getNetworkCapabilities(cm.activeNetwork)
    caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
      caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
  } catch (_: Exception) {
    false
  }

  private fun loadPeer(ctx: Context, disc: String): Peer? = try {
    val json = JSONObject(File(ctx.filesDir, PEER_FILE).readText(Charsets.UTF_8))
    if (json.optString("d") != disc) null
    else Peer(json.getString("host"), json.getInt("port"))
  } catch (_: Exception) {
    null
  }

  private fun savePeer(ctx: Context, disc: String, peer: Peer) {
    try {
      File(ctx.filesDir, PEER_FILE).writeText(
        JSONObject().put("d", disc).put("host", peer.host).put("port", peer.port).toString(),
        Charsets.UTF_8
      )
    } catch (_: Exception) {
    }
  }

  private fun discover(ctx: Context, disc: String): Peer? {
    val nsd = ctx.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: return null
    val wanted = "hoff-$disc"
    val found = LinkedBlockingQueue<NsdServiceInfo>()
    val listener = object : NsdManager.DiscoveryListener {
      override fun onDiscoveryStarted(serviceType: String) {}
      override fun onDiscoveryStopped(serviceType: String) {}
      override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
        HoffLog.w("lan", "NSD discovery failed to start: $errorCode")
      }
      override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
      override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
      override fun onServiceFound(serviceInfo: NsdServiceInfo) {
        if (serviceInfo.serviceName.equals(wanted, ignoreCase = true)) found.offer(serviceInfo)
      }
    }
    try {
      nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
    } catch (_: Exception) {
      return null
    }
    try {
      val deadline = SystemClock.elapsedRealtime() + DISCOVERY_TIMEOUT_MS
      while (true) {
        val left = deadline - SystemClock.elapsedRealtime()
        if (left <= 0) return null
        val info = found.poll(left, TimeUnit.MILLISECONDS) ?: return null
        resolve(nsd, info, maxOf(800L, deadline - SystemClock.elapsedRealtime()))?.let { return it }
      }
    } finally {
      try {
        nsd.stopServiceDiscovery(listener)
      } catch (_: Exception) {
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun resolve(nsd: NsdManager, info: NsdServiceInfo, timeoutMs: Long): Peer? {
    val latch = CountDownLatch(1)
    var result: Peer? = null
    try {
      nsd.resolveService(info, object : NsdManager.ResolveListener {
        override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
          HoffLog.w("lan", "NSD resolve failed: $errorCode")
          latch.countDown()
        }

        override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
          val addrs: List<InetAddress> = if (Build.VERSION.SDK_INT >= 34) {
            serviceInfo.hostAddresses
          } else {
            listOfNotNull(serviceInfo.host)
          }
          val v4 = addrs.firstOrNull { it is Inet4Address }?.hostAddress
          if (v4 != null && serviceInfo.port > 0) result = Peer(v4, serviceInfo.port)
          latch.countDown()
        }
      })
    } catch (_: Exception) {
      return null
    }
    latch.await(timeoutMs, TimeUnit.MILLISECONDS)
    return result
  }

  /** Re-discovers the PC in the background so the next send has a fresh cached address. */
  private fun refreshPeerAsync(ctx: Context, disc: String) {
    if (!refreshing.compareAndSet(false, true)) return
    Thread {
      try {
        discover(ctx.applicationContext, disc)?.let { savePeer(ctx.applicationContext, disc, it) }
      } finally {
        refreshing.set(false)
      }
    }.apply { name = "hoff-lan-discover"; isDaemon = true }.start()
  }

  /**
   * Runs [attempt] against the cached PC address, then (if that fails) against a freshly discovered
   * one. Returns true only when an attempt was acknowledged by our PC. With [discoverInline] false the
   * caller never waits for discovery (used for small texts, where ntfy is just as good); discovery
   * then runs in the background for next time.
   */
  private fun withPeer(
    ctx: Context,
    pairing: HoffPairing,
    discoverInline: Boolean,
    attempt: (Peer) -> Boolean
  ): Boolean {
    if (!isEnabled(ctx)) return false
    if (!onLocalNetwork(ctx)) {
      HoffLog.i("lan", "skip: not on Wi-Fi/Ethernet")
      return false
    }
    val disc = discoveryId(pairing.topic)
    val cached = loadPeer(ctx, disc)
    if (cached != null && tryPeer("cached", cached, attempt)) return true
    if (!discoverInline) {
      refreshPeerAsync(ctx, disc)
      return false
    }
    val fresh = discover(ctx, disc)
    if (fresh == null) {
      HoffLog.i("lan", "discovery found no PC")
      return false
    }
    if (fresh == cached) return false
    val ok = tryPeer("discovered", fresh, attempt)
    if (ok) savePeer(ctx, disc, fresh)
    return ok
  }

  private fun tryPeer(label: String, peer: Peer, attempt: (Peer) -> Boolean): Boolean {
    val started = SystemClock.elapsedRealtime()
    val result = runCatching { attempt(peer) }
    val ms = SystemClock.elapsedRealtime() - started
    result.exceptionOrNull()?.let { HoffLog.w("lan", "$label ${peer.host}:${peer.port} failed after ${ms}ms", it) }
      ?: HoffLog.i("lan", "$label ${peer.host}:${peer.port} acked=${result.getOrNull()} in ${ms}ms")
    return result.getOrDefault(false)
  }

  // ---- "Wi-Fi direct" setting (off by default; the relay is the main path) ----

  /** Read from a file, not SharedPreferences: the UI and `:sync` processes both need the live value. */
  fun isEnabled(ctx: Context): Boolean = try {
    val f = File(ctx.filesDir, SETTINGS_FILE)
    f.exists() && JSONObject(f.readText(Charsets.UTF_8)).optBoolean("lanEnabled", false)
  } catch (_: Exception) {
    false
  }

  fun setEnabled(ctx: Context, on: Boolean) {
    val f = File(ctx.filesDir, SETTINGS_FILE)
    val json = try {
      if (f.exists()) JSONObject(f.readText(Charsets.UTF_8)) else JSONObject()
    } catch (_: Exception) {
      JSONObject()
    }
    json.put("lanEnabled", on)
    val tmp = File(ctx.filesDir, "$SETTINGS_FILE.tmp")
    tmp.writeText(json.toString(), Charsets.UTF_8)
    if (!tmp.renameTo(f)) {
      f.writeText(json.toString(), Charsets.UTF_8)
      tmp.delete()
    }
    HoffLog.i("lan", "Wi-Fi direct ${if (on) "on" else "off"}")
  }

  /** Test hook (adb only, see HoffDebugReceiver): pins the PC address, e.g. 10.0.2.2 from an emulator. */
  fun debugSetPeer(ctx: Context, pairing: HoffPairing, host: String, port: Int) {
    savePeer(ctx, discoveryId(pairing.topic), Peer(host, port))
  }

  private fun open(url: String, method: String, connectMs: Int, readMs: Int): HttpURLConnection =
    (URL(url).openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = connectMs
      readTimeout = readMs
      instanceFollowRedirects = false
      useCaches = false
      setRequestProperty("User-Agent", USER_AGENT)
    }

  private fun readSmallBody(conn: HttpURLConnection): String {
    val out = ByteArrayOutputStream()
    conn.inputStream.use { input ->
      val buf = ByteArray(1024)
      while (out.size() < 4096) {
        val n = input.read(buf)
        if (n <= 0) break
        out.write(buf, 0, n)
      }
    }
    return String(out.toByteArray(), Charsets.UTF_8)
  }

  // ---- public API ----

  /** Sends one inline envelope directly to the PC. */
  fun sendMessage(ctx: Context, pairing: HoffPairing, sealedEnvelope: String, id: String): Boolean {
    val body = sealedEnvelope.toByteArray(Charsets.UTF_8)
    return withPeer(ctx, pairing, discoverInline = false) { peer ->
      val conn = open(peer.url("/hoff1/msg"), "POST", 800, 5000)
      try {
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(body.size)
        conn.setRequestProperty("Content-Type", "text/plain")
        conn.outputStream.use { it.write(body) }
        conn.responseCode == 200 && ackMatches(pairing, readSmallBody(conn), id)
      } finally {
        conn.disconnect()
      }
    }
  }

  /** Streams [size] bytes from [openInput] to the PC, sealed chunk by chunk (no size limit). */
  fun sendStream(
    ctx: Context,
    pairing: HoffPairing,
    env: HoffCrypto.Envelope,
    size: Long,
    openInput: () -> InputStream
  ): Boolean {
    if (size > MAX_STREAM_FILE_BYTES) return false
    val header = HoffCrypto.sealEnvelope(pairing.key, pairing.topic, env)
    return withPeer(ctx, pairing, discoverInline = true) { peer ->
      val conn = open(peer.url("/hoff1/file"), "POST", 800, 60000)
      try {
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(streamLength(size))
        conn.setRequestProperty("Content-Type", "application/octet-stream")
        conn.setRequestProperty("X-Hoff-Envelope", header)
        openInput().use { input ->
          BufferedOutputStream(conn.outputStream, 256 * 1024).use { out ->
            writeStream(input, out, pairing, env.id, size)
          }
        }
        conn.responseCode == 200 && ackMatches(pairing, readSmallBody(conn), env.id)
      } finally {
        conn.disconnect()
      }
    }
  }

  /** Downloads and decrypts a PC file offered with `file.via = "lan"` into [out]. */
  fun fetchBlob(pairing: HoffPairing, env: HoffCrypto.Envelope, out: OutputStream) {
    val file = env.file ?: throw HoffRelay.RelayException("Item has no file")
    val url = file.url ?: throw HoffRelay.RelayException("Item has no LAN address")
    if (file.via != "lan" || !HoffCrypto.isSafeHttpUrl(url)) throw HoffRelay.RelayException("Blocked unsafe URL")
    if (file.size > MAX_STREAM_FILE_BYTES) throw HoffRelay.RelayException("File too large")
    val conn = open(url, "GET", 3000, 30000)
    try {
      val code = try {
        conn.responseCode
      } catch (e: Exception) {
        throw HoffRelay.RelayException(
          "This file was too big for the relay, so your PC is holding it. Download it on the same Wi-Fi as your PC."
        )
      }
      if (code == 404) throw HoffRelay.RelayException("Your PC isn't holding this file anymore. Send it again from the PC.")
      if (code == 403) throw HoffRelay.RelayException("Wi-Fi direct is off on your PC, so it can't hand over this file. Turn it on, or send a smaller file.")
      if (code != 200) throw HoffRelay.RelayException("PC returned $code")
      val len = conn.contentLengthLong
      if (len != -1L && len != streamLength(file.size)) throw HoffRelay.RelayException("size mismatch")
      conn.inputStream.buffered(256 * 1024).use { input ->
        readStream(input, out, pairing, env.id, file.size)
      }
    } finally {
      conn.disconnect()
    }
  }
}
