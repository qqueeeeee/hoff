//! Direct LAN transport (protocol/PROTOCOL.md §5).
//!
//! Plain HTTP/1.1 on the local network. Every byte that matters is sealed with the pairing key
//! (envelopes, chunked file streams, acks), so there are no certificates to pin and a stranger on
//! the network can neither read nor forge traffic. The PC advertises itself over mDNS; the phone
//! pushes to `/hoff1/msg` and `/hoff1/file`, and pulls large PC files from `/hoff1/blob/<id>`.
//!
//! Optional ("Wi-Fi direct" setting, off by default): the relay is the main path. While it is off
//! nothing listens on the network and nothing is advertised (test profiles still bind, for /debug).

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mdns_sd::{ServiceDaemon, ServiceInfo};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::clipboard::{self, DaemonState};
use crate::crypto;
use crate::pairing::Pairing;

pub const PREFERRED_PORT: u16 = 47812;
pub const SERVICE_TYPE: &str = "_hoff._tcp.local.";
pub const CHUNK_BYTES: usize = 1 << 20;
/// 4-byte length prefix + nonce + tag per chunk record.
const RECORD_OVERHEAD: u64 = 4 + crypto::NONCE_LEN as u64 + crypto::TAG_LEN as u64;
pub const MAX_STREAM_FILE_BYTES: u64 = 8 << 30;
const MAX_HEADER_BYTES: u64 = 16 * 1024;
const MAX_MSG_BODY: u64 = 8 * 1024;
const MAX_CONNECTIONS: usize = 8;
const BLOB_TTL: Duration = Duration::from_secs(30 * 60);
const BLOB_MAX_GETS: u32 = 16;
const MAX_BLOBS: usize = 16;

// ---------------------------------------------------------------------------------------------
// Wire helpers (pure, unit-tested against protocol/vectors.json)
// ---------------------------------------------------------------------------------------------

/// `d` = hex of the first 8 bytes of SHA-256("hoff1:disc:" + topic). Lets the phone find *its* PC
/// without broadcasting the topic itself.
pub fn discovery_id(topic: &str) -> String {
    let digest = Sha256::digest(format!("hoff1:disc:{topic}").as_bytes());
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

pub fn chunk_aad(topic: &str, id: &str, index: u64, last: bool) -> Vec<u8> {
    format!("hoff1:chunk:{topic}:{id}:{index}:{}", if last { 1 } else { 0 }).into_bytes()
}

/// Exact byte length of the encrypted stream for a plaintext of `size` bytes.
pub fn stream_len(size: u64) -> u64 {
    let chunks = size.div_ceil(CHUNK_BYTES as u64).max(1);
    size + chunks * RECORD_OVERHEAD
}

fn ack_aad(topic: &str) -> Vec<u8> {
    format!("hoff1:ack:{topic}").into_bytes()
}

pub fn seal_ack(key: &[u8; 32], topic: &str, id: &str) -> String {
    format!(
        "{}{}",
        crypto::ENVELOPE_PREFIX,
        crypto::b64u_encode(&crypto::seal(key, &ack_aad(topic), id.as_bytes()))
    )
}

#[cfg(test)]
fn open_ack(key: &[u8; 32], topic: &str, body: &str) -> Option<String> {
    let sealed = crypto::b64u_decode(body.trim().strip_prefix(crypto::ENVELOPE_PREFIX)?)?;
    String::from_utf8(crypto::open(key, &ack_aad(topic), &sealed)?).ok()
}

/// Encrypts exactly `size` bytes from `src` into the chunked stream format.
pub fn write_stream<R: Read, W: Write>(
    src: &mut R,
    dst: &mut W,
    key: &[u8; 32],
    topic: &str,
    id: &str,
    size: u64,
) -> io::Result<()> {
    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut remaining = size;
    let mut index = 0u64;
    loop {
        let n = remaining.min(CHUNK_BYTES as u64) as usize;
        src.read_exact(&mut buf[..n])?;
        remaining -= n as u64;
        let last = remaining == 0;
        let sealed = crypto::seal(key, &chunk_aad(topic, id, index, last), &buf[..n]);
        dst.write_all(&(sealed.len() as u32).to_be_bytes())?;
        dst.write_all(&sealed)?;
        if last {
            return dst.flush();
        }
        index += 1;
    }
}

/// Decrypts a chunked stream announced as `size` plaintext bytes into `dst`. Stops right after the
/// final chunk; the caller is responsible for rejecting trailing bytes (Content-Length does that).
pub fn read_stream<R: Read, W: Write>(
    src: &mut R,
    dst: &mut W,
    key: &[u8; 32],
    topic: &str,
    id: &str,
    size: u64,
) -> Result<(), String> {
    let overhead = crypto::NONCE_LEN + crypto::TAG_LEN;
    let mut total = 0u64;
    let mut index = 0u64;
    let mut sealed = Vec::with_capacity(CHUNK_BYTES + overhead);
    loop {
        let mut len_buf = [0u8; 4];
        src.read_exact(&mut len_buf).map_err(|e| format!("stream truncated: {e}"))?;
        let len = u32::from_be_bytes(len_buf) as usize;
        if len < overhead || len > CHUNK_BYTES + overhead {
            return Err("bad chunk length".to_string());
        }
        let pt_len = (len - overhead) as u64;
        // The final flag is authenticated, so cutting the stream short or splicing chunks fails here.
        let last = total + pt_len == size;
        if total + pt_len > size || (!last && pt_len != CHUNK_BYTES as u64) {
            return Err("stream does not match announced size".to_string());
        }
        sealed.resize(len, 0);
        src.read_exact(&mut sealed).map_err(|e| format!("stream truncated: {e}"))?;
        let pt = crypto::open(key, &chunk_aad(topic, id, index, last), &sealed)
            .ok_or_else(|| "chunk failed to decrypt".to_string())?;
        dst.write_all(&pt).map_err(|e| format!("write failed: {e}"))?;
        total += pt_len;
        if last {
            return dst.flush().map_err(|e| format!("write failed: {e}"));
        }
        index += 1;
    }
}

/// Resolves the machine's active LAN IPv4 address using the OS route table without sending packets.
pub fn detect_lan_ipv4() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => Some(IpAddr::V4(v4)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------------------------

struct Blob {
    path: PathBuf,
    size: u64,
    pairing: Pairing,
    expires: Instant,
    gets_left: u32,
}

/// LAN server state, owned by `DaemonState`.
pub struct LanHub {
    /// The user's "Wi-Fi direct" setting.
    enabled: AtomicBool,
    port: AtomicU16,
    active: AtomicUsize,
    /// Windows calls the current network "Public": its firewall then blocks phones from reaching
    /// this server unless the user allowed hoff there. Refreshed in the background (see `start`).
    pub network_public: std::sync::atomic::AtomicBool,
    blobs: Mutex<HashMap<String, Blob>>,
    mdns: Mutex<Option<(ServiceDaemon, Option<String>)>>,
}

impl Default for LanHub {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            port: AtomicU16::new(0),
            active: AtomicUsize::new(0),
            network_public: std::sync::atomic::AtomicBool::new(false),
            blobs: Mutex::new(HashMap::new()),
            mdns: Mutex::new(None),
        }
    }
}

impl LanHub {
    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_enabled(&self, on: bool) {
        self.enabled.store(on, Ordering::Relaxed);
    }

    pub fn port(&self) -> Option<u16> {
        match self.port.load(Ordering::Acquire) {
            0 => None,
            p => Some(p),
        }
    }

    /// `ip:port` the phone can reach, for display.
    pub fn address(&self) -> Option<String> {
        Some(format!("{}:{}", detect_lan_ipv4()?, self.port()?))
    }

    /// Makes `path` downloadable as an encrypted stream bound to envelope `id`. Returns its URL.
    pub fn offer_blob(&self, id: &str, path: PathBuf, size: u64, pairing: Pairing) -> Result<String, String> {
        let port = self.port().ok_or("LAN server is not running")?;
        let ip = detect_lan_ipv4().ok_or("no Wi-Fi/LAN address for large file transfer")?;
        let mut blobs = self.blobs.lock().map_err(|_| "blob table poisoned")?;
        let now = Instant::now();
        blobs.retain(|_, b| b.expires > now && b.gets_left > 0);
        if blobs.len() >= MAX_BLOBS {
            return Err("too many large transfers pending; try again later".to_string());
        }
        blobs.insert(
            id.to_string(),
            Blob { path, size, pairing, expires: now + BLOB_TTL, gets_left: BLOB_MAX_GETS },
        );
        Ok(format!("http://{ip}:{port}/hoff1/blob/{id}"))
    }

    fn take_blob(&self, id: &str) -> Option<(PathBuf, u64, Pairing)> {
        let mut blobs = self.blobs.lock().ok()?;
        let blob = blobs.get_mut(id)?;
        if blob.expires <= Instant::now() || blob.gets_left == 0 {
            blobs.remove(id);
            return None;
        }
        blob.gets_left -= 1;
        Some((blob.path.clone(), blob.size, blob.pairing.clone()))
    }
}

/// (Re-)announces `hoff-<d>._hoff._tcp.local.` for the current pairing. Call after re-pairing.
pub fn advertise(state: &DaemonState) {
    let Some(port) = state.lan.port() else { return };
    if !state.lan.enabled() {
        return unadvertise(state);
    }
    let d = discovery_id(&state.pairing().topic);
    let Ok(mut guard) = state.lan.mdns.lock() else { return };

    if guard.is_none() {
        match ServiceDaemon::new() {
            Ok(daemon) => *guard = Some((daemon, None)),
            Err(err) => {
                crate::hlog!("mDNS unavailable: {err}");
                return;
            }
        }
    }
    let Some((daemon, registered)) = guard.as_mut() else { return };
    if let Some(old) = registered.take() {
        let _ = daemon.unregister(&old);
    }

    let instance = format!("hoff-{d}");
    let props: HashMap<String, String> =
        [("v".to_string(), "1".to_string()), ("d".to_string(), d.clone())].into();
    // Host name is derived from `d`, not the computer name, so the advert reveals nothing personal.
    match ServiceInfo::new(SERVICE_TYPE, &instance, &format!("{instance}.local."), "", port, props) {
        Ok(info) => {
            let info = info.enable_addr_auto();
            let fullname = info.get_fullname().to_string();
            match daemon.register(info) {
                Ok(()) => *registered = Some(fullname),
                Err(err) => crate::hlog!("mDNS register failed: {err}"),
            }
        }
        Err(err) => crate::hlog!("mDNS service info invalid: {err}"),
    }
}

/// Stops announcing this PC (Wi-Fi direct turned off).
pub fn unadvertise(state: &DaemonState) {
    let Ok(mut guard) = state.lan.mdns.lock() else { return };
    if let Some((daemon, registered)) = guard.as_mut() {
        if let Some(old) = registered.take() {
            let _ = daemon.unregister(&old);
        }
    }
}

/// Binds the LAN listener (once), starts accepting connections and advertises over mDNS. Does
/// nothing while Wi-Fi direct is off, except in test profiles (they need the /debug routes).
pub fn start(app: AppHandle, state: Arc<DaemonState>) {
    if state.lan.port().is_some() {
        return advertise(&state);
    }
    if !state.lan.enabled() && crate::diag::profile().is_none() {
        crate::hlog!("Wi-Fi direct is off; not listening on the LAN");
        return;
    }
    let listener = TcpListener::bind(("0.0.0.0", PREFERRED_PORT)).or_else(|_| TcpListener::bind(("0.0.0.0", 0)));
    let listener = match listener {
        Ok(l) => l,
        Err(err) => {
            crate::hlog!("LAN server disabled: {err}");
            return;
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    state.lan.port.store(port, Ordering::Release);
    crate::hlog!("LAN listening on {}", state.lan.address().unwrap_or_else(|| format!("port {port}")));
    advertise(&state);

    let watcher_state = Arc::clone(&state);
    let _ = std::thread::Builder::new().name("hoff-net-profile".to_string()).spawn(move || loop {
        let public = watcher_state.lan.enabled() && network_is_public();
        if watcher_state.lan.network_public.swap(public, Ordering::Relaxed) != public {
            crate::hlog!("network profile: {}", if public { "Public (LAN may be firewalled)" } else { "Private" });
        }
        std::thread::sleep(Duration::from_secs(60));
    });

    let spawned = std::thread::Builder::new().name("hoff-lan-accept".to_string()).spawn(move || {
        for conn in listener.incoming() {
            let Ok(conn) = conn else { continue };
            if state.lan.active.fetch_add(1, Ordering::AcqRel) >= MAX_CONNECTIONS {
                state.lan.active.fetch_sub(1, Ordering::AcqRel);
                continue; // dropped: the phone falls back to ntfy
            }
            let app = app.clone();
            let state_ref = Arc::clone(&state);
            let res = std::thread::Builder::new().name("hoff-lan-conn".to_string()).spawn(move || {
                handle_connection(conn, &app, &state_ref);
                state_ref.lan.active.fetch_sub(1, Ordering::AcqRel);
            });
            if res.is_err() {
                state.lan.active.fetch_sub(1, Ordering::AcqRel);
            }
        }
    });
    if let Err(err) = spawned {
        crate::hlog!("LAN accept thread failed: {err}");
    }
}

// ---------------------------------------------------------------------------------------------
// HTTP handling
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
struct Head {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl Head {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    fn content_length(&self) -> Option<u64> {
        self.header("content-length")?.trim().parse().ok()
    }
}

fn read_head<R: BufRead>(reader: &mut R) -> Option<Head> {
    let mut budget = MAX_HEADER_BYTES;
    let mut next_line = |reader: &mut R| -> Option<String> {
        let mut line = Vec::new();
        let n = reader.by_ref().take(budget).read_until(b'\n', &mut line).ok()?;
        if n == 0 || !line.ends_with(b"\n") {
            return None;
        }
        budget -= n as u64;
        String::from_utf8(line).ok().map(|s| s.trim_end_matches(['\r', '\n']).to_string())
    };

    let request_line = next_line(reader)?;
    let mut parts = request_line.split(' ');
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    if !parts.next()?.starts_with("HTTP/1.") {
        return None;
    }

    let mut headers = Vec::new();
    loop {
        let line = next_line(reader)?;
        if line.is_empty() {
            break;
        }
        let (k, v) = line.split_once(':')?;
        headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        if headers.len() > 64 {
            return None;
        }
    }
    Some(Head { method, path, headers })
}

fn respond(conn: &mut TcpStream, status: u16, body: &[u8]) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = conn.write_all(head.as_bytes());
    let _ = conn.write_all(body);
    let _ = conn.flush();
}

fn handle_connection(mut conn: TcpStream, app: &AppHandle, state: &Arc<DaemonState>) {
    let _ = conn.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = conn.set_write_timeout(Some(Duration::from_secs(60)));
    let Ok(read_half) = conn.try_clone() else { return };
    let mut reader = BufReader::with_capacity(64 * 1024, read_half);

    let peer = conn.peer_addr().ok();
    let Some(head) = read_head(&mut reader) else {
        crate::hlog!("LAN {peer:?}: bad request head");
        return respond(&mut conn, 400, b"");
    };
    if head.header("transfer-encoding").is_some() {
        return respond(&mut conn, 411, b"");
    }

    // Wi-Fi direct off (the listener only exists for a test profile): refuse, the phone falls back.
    if !state.lan.enabled() && !(head.path.starts_with("/debug/") && debug_allowed(peer)) {
        return respond(&mut conn, 403, b"");
    }

    let started = Instant::now();
    let result = match (head.method.as_str(), head.path.as_str()) {
        ("POST", "/hoff1/msg") => handle_msg(&head, &mut reader, app, state),
        ("POST", "/hoff1/file") => handle_file(&head, &mut reader, app, state),
        ("GET", path) if path.starts_with("/hoff1/blob/") => {
            crate::hlog!("LAN {peer:?}: GET blob");
            return handle_blob(&path["/hoff1/blob/".len()..], &mut conn, state);
        }
        (_, path) if path.starts_with("/debug/") && debug_allowed(peer) => {
            match handle_debug(&head, &mut reader, app, state) {
                Ok(body) => respond(&mut conn, 200, body.as_bytes()),
                Err(err) => respond(&mut conn, 500, err.as_bytes()),
            }
            return;
        }
        _ => Err(404),
    };
    let status = *result.as_ref().err().unwrap_or(&200);
    crate::hlog!(
        "LAN {peer:?}: {} {} -> {status} ({} ms)",
        head.method,
        head.path,
        started.elapsed().as_millis()
    );
    match result {
        Ok(ack) => respond(&mut conn, 200, ack.as_bytes()),
        Err(status) => respond(&mut conn, status, b""),
    }
}

/// Test control is only for `HOFF_PROFILE` instances, and only from this machine.
fn debug_allowed(peer: Option<std::net::SocketAddr>) -> bool {
    crate::diag::profile().is_some() && peer.is_some_and(|p| p.ip().is_loopback())
}

/// Loopback-only test control used by `scripts/e2e.mjs` (never enabled in normal runs):
/// `GET /debug/pairing-uri`, `GET /debug/history`, `POST /debug/send-text` (body = text),
/// `POST /debug/send-file` (body = absolute path).
fn handle_debug<R: Read>(head: &Head, reader: &mut R, app: &AppHandle, state: &Arc<DaemonState>) -> Result<String, String> {
    let len = head.content_length().unwrap_or(0).min(MAX_MSG_BODY * 8);
    let mut body = vec![0u8; len as usize];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    let body = String::from_utf8(body).map_err(|e| e.to_string())?;
    match (head.method.as_str(), head.path.as_str()) {
        ("GET", "/debug/pairing-uri") => Ok(state.pairing().uri("hoff e2e")),
        ("GET", "/debug/history") => {
            let history = state.history.lock().map_err(|_| "history poisoned".to_string())?.clone();
            serde_json::to_string(&history).map_err(|e| e.to_string())
        }
        ("POST", "/debug/send-text") => {
            tauri::async_runtime::block_on(clipboard::send_manual_input(app, state, body))
        }
        ("POST", "/debug/send-file") => {
            tauri::async_runtime::block_on(clipboard::send_file_handoff(app, state, PathBuf::from(body)))
        }
        // body = "<server>\n<token>" (both may be empty = default relay)
        ("POST", "/debug/set-server") => {
            let (server, token) = body.split_once('\n').unwrap_or((body.as_str(), ""));
            tauri::async_runtime::block_on(crate::apply_relay_server(app, state, server, token))?;
            Ok(state.pairing().uri("hoff e2e"))
        }
        // body = "1" | "0"
        ("POST", "/debug/set-lan") => {
            crate::apply_lan_enabled(app, state, body.trim() == "1");
            Ok(String::new())
        }
        _ => Err("unknown debug route".to_string()),
    }
}

/// True if any connected Windows network profile is "Public" (no window flashes; ~0.5 s, so only
/// ever called from the background watcher).
fn network_is_public() -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' }).NetworkCategory -join ','",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        if let Ok(out) = out {
            return String::from_utf8_lossy(&out.stdout).contains("Public");
        }
    }
    false
}

/// `POST /hoff1/msg`: one inline envelope (text / link).
fn handle_msg<R: Read>(head: &Head, reader: &mut R, app: &AppHandle, state: &Arc<DaemonState>) -> Result<String, u16> {
    let len = head.content_length().ok_or(411u16)?;
    if len > MAX_MSG_BODY {
        return Err(413);
    }
    let mut body = vec![0u8; len as usize];
    reader.read_exact(&mut body).map_err(|_| 400u16)?;
    let body = String::from_utf8(body).map_err(|_| 400u16)?;

    let pairing = state.pairing();
    let env = crypto::open_envelope(&pairing.key, &pairing.topic, &body).ok_or(403u16)?;
    crate::hlog!("LAN msg id={} kind={}", env.id, env.kind);
    if env.file.is_some() {
        return Err(400);
    }
    let env = clipboard::check_envelope(env, &state.device_id, clipboard::now_secs()).ok_or(400u16)?;
    let ack = seal_ack(&pairing.key, &pairing.topic, &env.id);
    // Already delivered (e.g. the phone retried after a lost ack): acknowledge, don't repeat.
    if state.first_sighting(&env.id) {
        tauri::async_runtime::spawn(clipboard::deliver_direct(app.clone(), Arc::clone(state), env, None));
    }
    Ok(ack)
}

/// `POST /hoff1/file`: envelope in `X-Hoff-Envelope`, encrypted stream as the body.
fn handle_file<R: Read>(head: &Head, reader: &mut R, app: &AppHandle, state: &Arc<DaemonState>) -> Result<String, u16> {
    let len = head.content_length().ok_or(411u16)?;
    let pairing = state.pairing();
    let env = crypto::open_envelope(&pairing.key, &pairing.topic, head.header("x-hoff-envelope").ok_or(400u16)?)
        .ok_or(403u16)?;
    crate::hlog!(
        "LAN file id={} kind={} size={} content-length={len}",
        env.id,
        env.kind,
        env.file.as_ref().map_or(0, |f| f.size)
    );
    let env = clipboard::check_envelope(env, &state.device_id, clipboard::now_secs()).ok_or(400u16)?;
    let file = env.file.clone().ok_or(400u16)?;
    let is_text = env.kind == "text_handoff";
    let max = if is_text { clipboard::MAX_TEXT_BYTES as u64 } else { MAX_STREAM_FILE_BYTES };
    if file.via != "stream" || file.size > max {
        return Err(413);
    }
    if len != stream_len(file.size) {
        return Err(400);
    }
    let ack = seal_ack(&pairing.key, &pairing.topic, &env.id);
    let mut body = reader.take(len);

    if state.is_seen(&env.id) {
        let _ = io::copy(&mut body, &mut io::sink());
        return Ok(ack);
    }

    if is_text {
        let mut text = Vec::new();
        read_stream(&mut body, &mut text, &pairing.key, &pairing.topic, &env.id, file.size).map_err(|_| 400u16)?;
        let mut env = env;
        env.payload = clipboard::sanitize_text_limited(&String::from_utf8_lossy(&text), clipboard::MAX_TEXT_BYTES);
        env.file = None;
        if env.payload.is_empty() {
            return Err(400);
        }
        if state.first_sighting(&env.id) {
            tauri::async_runtime::spawn(clipboard::deliver_direct(app.clone(), Arc::clone(state), env, None));
        }
        return Ok(ack);
    }

    let saved = receive_to_downloads(&mut body, &state.downloads_dir, &file.name, |src, dst| {
        read_stream(src, dst, &pairing.key, &pairing.topic, &env.id, file.size)
    })
    .map_err(|err| {
        crate::hlog!("LAN file dropped: {err}");
        400u16
    })?;
    if state.first_sighting(&env.id) {
        tauri::async_runtime::spawn(clipboard::deliver_direct(app.clone(), Arc::clone(state), env, Some(saved)));
    }
    Ok(ack)
}

/// Streams into `<downloads>/<name>.hoffpart`, then renames over a reserved unique name.
pub(crate) fn receive_to_downloads<R: Read>(
    src: &mut R,
    dir: &Path,
    name: &str,
    decrypt: impl FnOnce(&mut R, &mut BufWriter<File>) -> Result<(), String>,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create downloads dir: {e}"))?;
    // Reserve the final name first so concurrent transfers of same-named files don't collide.
    let target = loop {
        let candidate = clipboard::unique_download_path(dir, name);
        match File::options().write(true).create_new(true).open(&candidate) {
            Ok(_) => break candidate,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("reserve file: {e}")),
        }
    };
    let part = target.with_file_name(format!(
        "{}.hoffpart",
        target.file_name().and_then(|n| n.to_str()).unwrap_or("hoff")
    ));

    let result = (|| {
        let mut out = BufWriter::with_capacity(256 * 1024, File::create(&part).map_err(|e| format!("create: {e}"))?);
        decrypt(src, &mut out)?;
        out.into_inner().map_err(|e| format!("flush: {e}"))?.sync_all().map_err(|e| format!("sync: {e}"))?;
        std::fs::rename(&part, &target).map_err(|e| format!("rename: {e}"))
    })();
    if let Err(err) = result {
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_file(&target);
        return Err(err);
    }
    Ok(target)
}

/// `GET /hoff1/blob/<id>`: encrypted stream of a file the PC offered in an envelope.
fn handle_blob(id: &str, conn: &mut TcpStream, state: &DaemonState) {
    let valid_id = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric());
    let Some((path, size, pairing)) = valid_id.then(|| state.lan.take_blob(id)).flatten() else {
        return respond(conn, 404, b"");
    };
    let Ok(mut file) = File::open(&path) else {
        return respond(conn, 404, b"");
    };
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        stream_len(size)
    );
    if conn.write_all(head.as_bytes()).is_err() {
        return;
    }
    let mut out = BufWriter::with_capacity(256 * 1024, conn);
    if let Err(err) = write_stream(&mut file, &mut out, &pairing.key, &pairing.topic, id, size) {
        crate::hlog!("LAN blob transfer aborted: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../protocol/vectors.json")).unwrap()
    }

    fn key_and_topic(v: &Value) -> ([u8; 32], String) {
        let key: [u8; 32] = crypto::b64u_decode(v["key_b64u"].as_str().unwrap()).unwrap().try_into().unwrap();
        (key, v["topic"].as_str().unwrap().to_string())
    }

    #[test]
    fn discovery_id_matches_vector() {
        let v = vectors();
        assert_eq!(discovery_id(v["topic"].as_str().unwrap()), v["lan"]["discovery_id"].as_str().unwrap());
    }

    #[test]
    fn stream_vector_decrypts_and_frames_like_js() {
        let v = vectors();
        let (key, topic) = key_and_topic(&v);
        let s = &v["lan"]["stream"];
        let id = s["id"].as_str().unwrap();
        let plain = crypto::b64u_decode(s["plaintext_b64u"].as_str().unwrap()).unwrap();
        let expected = crypto::b64u_decode(s["expected_b64u"].as_str().unwrap()).unwrap();
        assert_eq!(chunk_aad(&topic, id, 0, true), s["aad"].as_str().unwrap().as_bytes());

        let nonce: [u8; 12] = crypto::b64u_decode(s["nonce_b64u"].as_str().unwrap()).unwrap().try_into().unwrap();
        let sealed = crypto::seal_with_nonce(&key, &nonce, &chunk_aad(&topic, id, 0, true), &plain);
        let mut framed = (sealed.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&sealed);
        assert_eq!(framed, expected);
        assert_eq!(expected.len() as u64, stream_len(plain.len() as u64));

        let mut out = Vec::new();
        read_stream(&mut expected.as_slice(), &mut out, &key, &topic, id, plain.len() as u64).unwrap();
        assert_eq!(out, plain);
        // Wrong announced size or wrong id must fail.
        assert!(read_stream(&mut expected.as_slice(), &mut Vec::new(), &key, &topic, id, 41).is_err());
        assert!(read_stream(&mut expected.as_slice(), &mut Vec::new(), &key, &topic, "ffffffffffffffff", 40).is_err());
    }

    #[test]
    fn ack_vector_opens() {
        let v = vectors();
        let (key, topic) = key_and_topic(&v);
        let a = &v["lan"]["ack"];
        assert_eq!(open_ack(&key, &topic, a["expected"].as_str().unwrap()).as_deref(), a["id"].as_str());
        let ours = seal_ack(&key, &topic, "abc");
        assert_eq!(open_ack(&key, &topic, &ours).as_deref(), Some("abc"));
        assert_eq!(open_ack(&key, "hoff_other", &ours), None);
    }

    #[test]
    fn multi_chunk_round_trip_and_truncation() {
        let key = [7u8; 32];
        let size = (CHUNK_BYTES * 2 + 1234) as u64;
        let plain: Vec<u8> = (0..size).map(|i| (i * 31 % 251) as u8).collect();
        let mut stream = Vec::new();
        write_stream(&mut plain.as_slice(), &mut stream, &key, "t", "id1", size).unwrap();
        assert_eq!(stream.len() as u64, stream_len(size));

        let mut out = Vec::new();
        read_stream(&mut stream.as_slice(), &mut out, &key, "t", "id1", size).unwrap();
        assert_eq!(out, plain);

        // Dropping the final chunk and claiming a smaller size must fail (last flag is authenticated).
        let two_chunks = 2 * (CHUNK_BYTES as u64 + RECORD_OVERHEAD);
        let cut = &stream[..two_chunks as usize];
        assert!(read_stream(&mut &cut[..], &mut Vec::new(), &key, "t", "id1", 2 * CHUNK_BYTES as u64).is_err());
        assert!(read_stream(&mut &cut[..], &mut Vec::new(), &key, "t", "id1", size).is_err());
    }

    #[test]
    fn empty_file_is_one_empty_chunk() {
        let key = [1u8; 32];
        let mut stream = Vec::new();
        write_stream(&mut io::empty(), &mut stream, &key, "t", "e", 0).unwrap();
        assert_eq!(stream.len() as u64, stream_len(0));
        assert_eq!(stream_len(0), RECORD_OVERHEAD);
        let mut out = Vec::new();
        read_stream(&mut stream.as_slice(), &mut out, &key, "t", "e", 0).unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn parses_request_heads_and_rejects_garbage() {
        let raw = b"POST /hoff1/file HTTP/1.1\r\nHost: x\r\nContent-Length: 12\r\nX-Hoff-Envelope: hoff1.abc\r\n\r\nbody";
        let mut r = BufReader::new(&raw[..]);
        let head = read_head(&mut r).unwrap();
        assert_eq!(head.method, "POST");
        assert_eq!(head.path, "/hoff1/file");
        assert_eq!(head.content_length(), Some(12));
        assert_eq!(head.header("x-hoff-envelope"), Some("hoff1.abc"));
        let mut rest = String::new();
        r.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "body");

        assert!(read_head(&mut BufReader::new(&b"GET / SPDY\r\n\r\n"[..])).is_none());
        assert!(read_head(&mut BufReader::new(&b"GET / HTTP/1.1\r\nno-colon\r\n\r\n"[..])).is_none());
        let huge = format!("GET / HTTP/1.1\r\nX: {}\r\n\r\n", "a".repeat(20_000));
        assert!(read_head(&mut BufReader::new(huge.as_bytes())).is_none());
    }

    #[test]
    fn receive_to_downloads_cleans_up_on_failure() {
        let dir = std::env::temp_dir().join(format!("hoff-lan-test-{}", crypto::random_id()));
        let ok = receive_to_downloads(&mut io::empty(), &dir, "a.txt", |_, w| {
            w.write_all(b"hi").map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(std::fs::read(&ok).unwrap(), b"hi");
        let err = receive_to_downloads(&mut io::empty(), &dir, "a.txt", |_, _| Err("boom".to_string()));
        assert!(err.is_err());
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names.len(), 1, "failed transfer left files behind: {names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
