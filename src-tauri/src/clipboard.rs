use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, RwLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use arboard::Clipboard;
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use url::Url;

use crate::crypto::{self, Envelope, FileMeta};
use crate::hlog;
use crate::lan;
use crate::pairing::Pairing;

pub const HANDOFF_EVENT: &str = "hoff://handoff";
pub const STATUS_EVENT: &str = "hoff://status";
/// The linked phone was heard from (dashboard refreshes its "linked" line).
pub const PEER_EVENT: &str = "hoff://peer";
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const NTFY_FILE_LIMIT_BYTES: u64 = 14 * 1024 * 1024;
const MAX_HISTORY: usize = 16;
const MAX_SEEN_IDS: usize = 256;
const MAX_INBOUND_PAYLOAD_CHARS: usize = 8192;
pub(crate) const MAX_TEXT_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiToastEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: String,
    pub tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRecord {
    pub kind: String,
    pub payload: String,
    pub timestamp_ms: u64,
    pub direction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_url: Option<String>,
    /// Local file saved from a decrypted inbound attachment (opened via `open_received_file`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_path: Option<String>,
}

pub struct DaemonState {
    pub device_id: String,
    pub youtube_enabled: AtomicBool,
    pub receive_enabled: AtomicBool,
    pub receive_connected: AtomicBool,
    pub auto_copy_inbound: AtomicBool,
    pub first_run: AtomicBool,
    pub theme: Mutex<String>,
    pub http_client: Client,
    pub history: Mutex<Vec<HandoffRecord>>,
    pub pairing: RwLock<Pairing>,
    /// Bumped on re-pair so the receiver drops its stream and reconnects to the new topic.
    pub pairing_epoch: AtomicU64,
    pub downloads_dir: PathBuf,
    /// Direct LAN transport (mDNS + HTTP server); see lan.rs.
    pub lan: lan::LanHub,
    /// Envelope ids already delivered, shared by the ntfy and LAN receivers.
    seen: Mutex<(HashSet<String>, VecDeque<String>)>,
    suppressed_clipboard: Mutex<Option<String>>,
    /// This PC's display name (sent in `hello` replies).
    pub local_name: String,
    /// The phone this pairing last heard from, persisted to `peer_file`.
    pub linked_peer: Mutex<Option<LinkedPeer>>,
    peer_file: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedPeer {
    pub name: String,
    pub last_seen_ms: u64,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl DaemonState {
    pub fn new(
        first_run: bool,
        initial_theme: String,
        device_id: String,
        pairing: Pairing,
        downloads_dir: PathBuf,
        local_name: String,
        peer_file: Option<PathBuf>,
    ) -> Self {
        let linked_peer = peer_file
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<LinkedPeer>(&s).ok());
        let http_client = Client::builder()
            .http1_only()
            .connect_timeout(Duration::from_secs(5))
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .expect("failed to construct reqwest client");

        Self {
            device_id,
            youtube_enabled: AtomicBool::new(true),
            receive_enabled: AtomicBool::new(true),
            receive_connected: AtomicBool::new(false),
            auto_copy_inbound: AtomicBool::new(true),
            first_run: AtomicBool::new(first_run),
            theme: Mutex::new(initial_theme),
            http_client,
            history: Mutex::new(Vec::new()),
            pairing: RwLock::new(pairing),
            pairing_epoch: AtomicU64::new(0),
            downloads_dir,
            lan: lan::LanHub::default(),
            seen: Mutex::new((HashSet::new(), VecDeque::new())),
            suppressed_clipboard: Mutex::new(None),
            local_name,
            linked_peer: Mutex::new(linked_peer),
            peer_file,
        }
    }

    /// Records that the paired phone was heard from (any authenticated inbound message).
    pub fn touch_peer(&self, name: Option<&str>) {
        let Ok(mut guard) = self.linked_peer.lock() else { return };
        let name = name
            .map(|n| n.to_string())
            .or_else(|| guard.as_ref().map(|p| p.name.clone()))
            .unwrap_or_else(|| "Phone".to_string());
        let peer = LinkedPeer { name, last_seen_ms: now_secs() * 1000 };
        if let (Some(path), Ok(json)) = (self.peer_file.as_ref(), serde_json::to_string(&peer)) {
            let _ = std::fs::write(path, json);
        }
        *guard = Some(peer);
    }

    /// Forgets the linked phone (after re-pairing).
    pub fn clear_peer(&self) {
        if let Ok(mut guard) = self.linked_peer.lock() {
            *guard = None;
        }
        if let Some(path) = self.peer_file.as_ref() {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Records `id` as delivered. Returns false if it was already seen (drop the duplicate).
    pub fn first_sighting(&self, id: &str) -> bool {
        let Ok(mut guard) = self.seen.lock() else { return true };
        let (set, order) = &mut *guard;
        if !set.insert(id.to_string()) {
            return false;
        }
        order.push_back(id.to_string());
        if order.len() > MAX_SEEN_IDS {
            if let Some(old) = order.pop_front() {
                set.remove(&old);
            }
        }
        true
    }

    pub fn is_seen(&self, id: &str) -> bool {
        self.seen.lock().map(|g| g.0.contains(id)).unwrap_or(false)
    }

    pub fn pairing(&self) -> Pairing {
        self.pairing.read().map(|p| p.clone()).expect("pairing lock poisoned")
    }

    pub fn replace_pairing(&self, next: Pairing) {
        if let Ok(mut guard) = self.pairing.write() {
            *guard = next;
        }
        self.pairing_epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn new_envelope(&self, kind: &str, payload: String, file: Option<FileMeta>) -> Envelope {
        Envelope {
            v: 1,
            id: crypto::random_id(),
            from: self.device_id.clone(),
            ts: now_secs(),
            kind: kind.to_string(),
            payload,
            file,
        }
    }

    pub fn record_handoff(
        &self,
        kind: &str,
        payload: &str,
        direction: &str,
        action_url: Option<String>,
        action_path: Option<String>,
    ) {
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        if let Ok(mut guard) = self.history.lock() {
            guard.insert(
                0,
                HandoffRecord {
                    kind: kind.to_string(),
                    payload: payload.to_string(),
                    timestamp_ms,
                    direction: direction.to_string(),
                    action_url,
                    action_path,
                },
            );
            guard.truncate(MAX_HISTORY);
        }
    }
}

/// Validates whether `raw` is a supported YouTube URL and returns the trimmed URL.
pub fn extract_youtube_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }

    let parsed = Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }

    let host = parsed.host_str()?.to_ascii_lowercase();
    let path = parsed.path();

    let is_match = match host.as_str() {
        "youtu.be" => !path.trim_matches('/').is_empty(),
        "youtube.com"
        | "www.youtube.com"
        | "m.youtube.com"
        | "music.youtube.com"
        | "youtube-nocookie.com"
        | "www.youtube-nocookie.com" => {
            if path == "/watch" {
                parsed
                    .query_pairs()
                    .any(|(key, val)| key == "v" && !val.trim().is_empty())
            } else {
                ["/shorts/", "/live/", "/embed/", "/v/"]
                    .iter()
                    .any(|prefix| {
                        path.strip_prefix(prefix)
                            .is_some_and(|rest| !rest.trim_matches('/').is_empty())
                    })
            }
        }
        _ => false,
    };

    is_match.then(|| trimmed.to_string())
}

/// Classifies arbitrary text into `youtube_handoff`, `url_handoff`, or `text_handoff`.
pub fn classify_text_handoff(raw: &str) -> Option<(&'static str, &'static str, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(yt) = extract_youtube_url(trimmed) {
        return Some(("youtube_handoff", "YOUTUBE", yt));
    }

    if !trimmed.chars().any(char::is_whitespace) {
        if let Ok(parsed) = Url::parse(trimmed) {
            if matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some() {
                return Some(("url_handoff", "LINK", trimmed.to_string()));
            }
        }
    }

    Some(("text_handoff", "TEXT", trimmed.to_string()))
}

pub fn encode_rgba_to_png(width: usize, height: usize, bytes: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("image dimensions must be non-zero".to_string());
    }
    let expected_len = width
        .checked_mul(height)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "image dimensions overflow".to_string())?;
    if bytes.len() < expected_len {
        return Err("clipboard image buffer smaller than expected".to_string());
    }

    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    encoder
        .write_image(
            &bytes[..expected_len],
            width as u32,
            height as u32,
            ExtendedColorType::Rgba8,
        )
        .map_err(|err| format!("PNG encode failed: {err}"))?;
    Ok(out)
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.0} KB", (b / KB).max(1.0))
    } else {
        format!("{bytes} B")
    }
}

pub fn emit_local_status(app: &AppHandle, message: &str) {
    let _ = app.emit(
        HANDOFF_EVENT,
        &UiToastEvent {
            kind: "daemon_status".to_string(),
            payload: message.to_string(),
            tag: "HOFF".to_string(),
            action_url: None,
            action_path: None,
        },
    );
}

#[allow(clippy::too_many_arguments)]
fn record_and_emit(
    app: &AppHandle,
    state: &DaemonState,
    kind: &str,
    tag: &str,
    payload: &str,
    direction: &str,
    action_url: Option<String>,
    action_path: Option<String>,
) -> Result<(), String> {
    state.record_handoff(kind, payload, direction, action_url.clone(), action_path.clone());
    app.emit(
        HANDOFF_EVENT,
        &UiToastEvent {
            kind: kind.to_string(),
            payload: payload.to_string(),
            tag: tag.to_string(),
            action_url,
            action_path,
        },
    )
    .map_err(|err| format!("failed to emit handoff event: {err}"))
}

/// Retry delays while ntfy.sh rate-limits us (429). It limits per IP, and the phone and PC usually
/// share one home IP, so short bursts can trip it.
const RATE_LIMIT_BACKOFF: [Duration; 3] =
    [Duration::from_millis(1500), Duration::from_secs(4), Duration::from_secs(8)];

/// Sends one relay request built by `build`, retrying on 429.
async fn send_with_retry(
    what: &str,
    build: impl Fn() -> reqwest::RequestBuilder,
) -> Result<(), String> {
    for attempt in 0..=RATE_LIMIT_BACKOFF.len() {
        let response = build().send().await.map_err(|err| format!("ntfy {what} failed: {err}"))?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        if status.as_u16() == 429 {
            if let Some(delay) = RATE_LIMIT_BACKOFF.get(attempt) {
                hlog!("ntfy {what} rate-limited (429), retry in {} ms", delay.as_millis());
                tokio::time::sleep(*delay).await;
                continue;
            }
            return Err("the relay is busy right now; try again in a minute".to_string());
        }
        return Err(format!("ntfy {what} returned status: {status}"));
    }
    unreachable!("loop returns on the last attempt")
}

async fn post_sealed(state: &DaemonState, pairing: &Pairing, sealed_envelope: String) -> Result<(), String> {
    // No X-Click / X-Title / Title headers: those would leak plaintext to the relay.
    send_with_retry("POST", || {
        state
            .http_client
            .post(pairing.endpoint())
            .timeout(Duration::from_secs(10))
            .header("Content-Type", "text/plain")
            .body(sealed_envelope.clone())
    })
    .await
}

/// Uploads `bytes` sealed with the file AAD; the envelope (with `file.via = "attachment"`) rides in `Message`.
async fn put_sealed_attachment(
    state: &DaemonState,
    pairing: &Pairing,
    env: &Envelope,
    bytes: &[u8],
) -> Result<(), String> {
    let sealed = crypto::seal(&pairing.key, &crypto::file_aad(&pairing.topic, &env.id), bytes);
    let message = crypto::seal_envelope(&pairing.key, &pairing.topic, env);
    send_with_retry("upload", || {
        state
            .http_client
            .put(pairing.endpoint())
            .timeout(Duration::from_secs(90))
            .header("Filename", "hoff.bin")
            .header("Message", message.clone())
            .body(sealed.clone())
    })
    .await
}

fn attachment_meta(name: &str, mime: &str, size: u64) -> Option<FileMeta> {
    Some(FileMeta {
        name: name.to_string(),
        mime: mime.to_string(),
        size,
        via: "attachment".to_string(),
        url: None,
    })
}

pub fn guess_mime(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "txt" | "md" | "log" => "text/plain",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

pub async fn send_classified_text(
    app: &AppHandle,
    state: &DaemonState,
    kind: &str,
    tag: &str,
    payload: String,
) -> Result<(), String> {
    if payload.len() > MAX_TEXT_BYTES {
        return Err(format!(
            "text is too long ({} KB); send it as a file instead",
            payload.len() / 1024
        ));
    }

    let pairing = state.pairing();
    let env = state.new_envelope(kind, payload.clone(), None);
    let sealed = crypto::seal_envelope(&pairing.key, &pairing.topic, &env);

    if sealed.len() <= crypto::MAX_INLINE_ENVELOPE_BYTES {
        post_sealed(state, &pairing, sealed)
            .await
            .inspect_err(|err| hlog!("send text id={} failed: {err}", env.id))?;
        hlog!("sent text id={} kind={kind} via=ntfy", env.id);
    } else {
        // Too big for an inline ntfy message: ship the text as a sealed attachment.
        let bytes = payload.as_bytes();
        let env = state.new_envelope(
            "text_handoff",
            String::new(),
            attachment_meta("text.txt", "text/plain", bytes.len() as u64),
        );
        put_sealed_attachment(state, &pairing, &env, bytes)
            .await
            .inspect_err(|err| hlog!("send long text id={} failed: {err}", env.id))?;
        hlog!("sent long text id={} via=ntfy-attachment", env.id);
    }

    let action_url = (kind == "youtube_handoff" || kind == "url_handoff").then(|| payload.clone());
    record_and_emit(app, state, kind, tag, &payload, "outbound", action_url, None)
}

pub async fn send_youtube_handoff(
    app: &AppHandle,
    state: &DaemonState,
    url: String,
) -> Result<(), String> {
    send_classified_text(app, state, "youtube_handoff", "YOUTUBE", url).await
}

pub async fn send_manual_input(
    app: &AppHandle,
    state: &DaemonState,
    raw: String,
) -> Result<String, String> {
    let (kind, tag, normalized) =
        classify_text_handoff(&raw).ok_or_else(|| "cannot send empty handoff".to_string())?;
    send_classified_text(app, state, kind, tag, normalized).await?;
    Ok(kind.to_string())
}

pub async fn send_image_handoff(
    app: &AppHandle,
    state: &DaemonState,
    width: usize,
    height: usize,
    png_bytes: Vec<u8>,
) -> Result<(), String> {
    let size_kb = (png_bytes.len() / 1024).max(1);
    let summary = format!("{width}x{height} image ({size_kb} KB)");
    let filename = format!("hoff_{}.png", now_secs());

    let pairing = state.pairing();
    let env = state.new_envelope(
        "image_handoff",
        summary.clone(),
        attachment_meta(&filename, "image/png", png_bytes.len() as u64),
    );
    put_sealed_attachment(state, &pairing, &env, &png_bytes).await?;

    record_and_emit(app, state, "image_handoff", "IMAGE", &summary, "outbound", None, None)
}

enum ClipboardSnapshot {
    File(PathBuf),
    Text(String),
    Image {
        width: usize,
        height: usize,
        png_bytes: Vec<u8>,
    },
    Empty,
}

#[cfg(target_os = "windows")]
fn read_clipboard_sequence_number() -> u32 {
    use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;
    unsafe { GetClipboardSequenceNumber() }
}

#[cfg(target_os = "windows")]
fn read_clipboard_file_path() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::UI::Shell::{DragQueryFileW, HDROP};

    const CF_HDROP: u32 = 15;

    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return None;
        }
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return None;
        }

        let result = (|| {
            let handle = GetClipboardData(CF_HDROP);
            if handle.is_null() {
                return None;
            }
            let hdrop = handle as HDROP;
            let count = DragQueryFileW(hdrop, u32::MAX, std::ptr::null_mut(), 0);
            if count == 0 {
                return None;
            }
            let len = DragQueryFileW(hdrop, 0, std::ptr::null_mut(), 0);
            if len == 0 {
                return None;
            }
            let mut buf = vec![0u16; (len + 1) as usize];
            let copied = DragQueryFileW(hdrop, 0, buf.as_mut_ptr(), buf.len() as u32);
            if copied == 0 {
                return None;
            }
            let path_str = OsString::from_wide(&buf[..copied as usize]);
            let pb = PathBuf::from(path_str);
            pb.is_file().then_some(pb)
        })();

        CloseClipboard();
        result
    }
}

#[cfg(not(target_os = "windows"))]
fn read_clipboard_file_path() -> Option<PathBuf> {
    None
}

pub async fn send_file_handoff(
    app: &AppHandle,
    state: &DaemonState,
    path: PathBuf,
) -> Result<String, String> {
    let meta = tokio::task::spawn_blocking({
        let p = path.clone();
        move || std::fs::metadata(&p)
    })
    .await
    .map_err(|err| format!("stat task failed: {err}"))?
    .map_err(|err| format!("failed to read file: {err}"))?;

    if !meta.is_file() {
        return Err("folders cannot be sent directly; zip it first".to_string());
    }

    let file_size = meta.len();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid file name".to_string())?
        .to_string();
    let size_label = format_bytes(file_size);
    let mime = guess_mime(&file_name);
    let kind = if mime.starts_with("image/") { "image_handoff" } else { "file_handoff" };
    let tag = if kind == "image_handoff" { "IMAGE" } else { "FILE" };
    let pairing = state.pairing();

    if file_size <= NTFY_FILE_LIMIT_BYTES {
        let bytes = tokio::task::spawn_blocking(move || std::fs::read(&path))
            .await
            .map_err(|err| format!("read task failed: {err}"))?
            .map_err(|err| format!("failed to read file bytes: {err}"))?;

        let summary = format!("{file_name} ({size_label})");
        let env = state.new_envelope(
            kind,
            summary.clone(),
            attachment_meta(&file_name, mime, bytes.len() as u64),
        );
        put_sealed_attachment(state, &pairing, &env, &bytes).await?;

        record_and_emit(app, state, kind, tag, &summary, "outbound", None, None)?;
        return Ok(summary);
    }

    // Files > 14 MB: offered as an encrypted stream on the LAN server (PROTOCOL.md §4 "LAN pull").
    // The phone fetches it from the URL inside the sealed envelope and decrypts it chunk by chunk.
    let mut env = state.new_envelope(
        kind,
        format!("{file_name} ({size_label} · Wi-Fi)"),
        Some(FileMeta {
            name: file_name.clone(),
            mime: mime.to_string(),
            size: file_size,
            via: "lan".to_string(),
            url: None,
        }),
    );
    let lan_url = state.lan.offer_blob(&env.id, path, file_size, pairing.clone())?;
    if let Some(file) = env.file.as_mut() {
        file.url = Some(lan_url);
    }
    let summary = env.payload.clone();
    let sealed = crypto::seal_envelope(&pairing.key, &pairing.topic, &env);
    post_sealed(state, &pairing, sealed).await?;

    record_and_emit(app, state, kind, tag, &summary, "outbound", None, None)?;
    Ok(summary)
}

fn read_clipboard_snapshot() -> Result<ClipboardSnapshot, String> {
    if let Some(file_path) = read_clipboard_file_path() {
        return Ok(ClipboardSnapshot::File(file_path));
    }

    let mut clipboard =
        Clipboard::new().map_err(|err| format!("failed to access OS clipboard: {err}"))?;

    if let Ok(text) = clipboard.get_text() {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Ok(ClipboardSnapshot::Text(trimmed.to_string()));
        }
    }

    if let Ok(img) = clipboard.get_image() {
        let png_bytes = encode_rgba_to_png(img.width, img.height, img.bytes.as_ref())?;
        return Ok(ClipboardSnapshot::Image {
            width: img.width,
            height: img.height,
            png_bytes,
        });
    }

    Ok(ClipboardSnapshot::Empty)
}

/// Reads the current clipboard (copied file, YouTube URL, URL, text, or image) and forwards it.
pub async fn send_current_clipboard(
    app: &AppHandle,
    state: &DaemonState,
) -> Result<String, String> {
    let snapshot = tokio::task::spawn_blocking(read_clipboard_snapshot)
        .await
        .map_err(|err| format!("clipboard read task failed: {err}"))??;

    match snapshot {
        ClipboardSnapshot::File(path) => {
            send_file_handoff(app, state, path).await?;
            Ok("file_handoff".to_string())
        }
        ClipboardSnapshot::Text(text) => send_manual_input(app, state, text).await,
        ClipboardSnapshot::Image {
            width,
            height,
            png_bytes,
        } => {
            send_image_handoff(app, state, width, height, png_bytes).await?;
            Ok("image_handoff".to_string())
        }
        ClipboardSnapshot::Empty => {
            emit_local_status(app, "clipboard is empty");
            Err("clipboard is empty".to_string())
        }
    }
}

pub fn dispatch_handoff(app_handle: &AppHandle, state: &Arc<DaemonState>, url: String) {
    let app = app_handle.clone();
    let state = Arc::clone(state);

    tauri::async_runtime::spawn(async move {
        if let Err(err) = send_youtube_handoff(&app, &state, url).await {
            crate::hlog!("{err}");
        }
    });
}

pub fn dispatch_clipboard_now(app_handle: &AppHandle, state: &Arc<DaemonState>) {
    let app = app_handle.clone();
    let state = Arc::clone(state);

    tauri::async_runtime::spawn(async move {
        if let Err(err) = send_current_clipboard(&app, &state).await {
            crate::hlog!("clipboard handoff skipped/failed: {err}");
        }
    });
}

#[derive(Deserialize)]
struct NtfyAttachment {
    url: Option<String>,
}

#[derive(Deserialize)]
struct NtfyEvent {
    time: Option<u64>,
    event: Option<String>,
    message: Option<String>,
    attachment: Option<NtfyAttachment>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Inbound {
    env: Envelope,
    /// ntfy-hosted sealed blob, present iff `env.file.via == "attachment"`.
    attachment_url: Option<String>,
    /// Already decrypted to disk (LAN stream).
    saved_path: Option<PathBuf>,
}

fn is_safe_http_url(raw: &str) -> bool {
    Url::parse(raw.trim())
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

pub(crate) fn sanitize_text_limited(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|&c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn sanitize_inbound_text(raw: &str) -> String {
    sanitize_text_limited(raw, MAX_INBOUND_PAYLOAD_CHARS)
}

/// Makes a sender-supplied file name safe to create inside the downloads folder.
pub fn sanitize_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .take(120)
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    let stem = trimmed.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4);
    if trimmed.is_empty() || reserved {
        "hoff_file".to_string()
    } else {
        trimmed.to_string()
    }
}

fn extract_event_time(raw_line: &str) -> Option<u64> {
    serde_json::from_str::<NtfyEvent>(raw_line).ok().and_then(|e| e.time)
}

/// Receiver rules shared by every transport (PROTOCOL.md §3, rules 3, 5–7): drops echoes and stale
/// envelopes, strips control characters, and checks inline payloads. Dedupe (rule 4) and the
/// `file.via` ↔ transport match (rule 8) are the caller's job.
pub(crate) fn check_envelope(mut env: Envelope, own_id: &str, now: u64) -> Option<Envelope> {
    if env.from == own_id || !crypto::is_fresh(env.ts, now) {
        return None;
    }
    env.payload = sanitize_inbound_text(&env.payload);
    if let Some(file) = env.file.as_mut() {
        file.name = sanitize_file_name(&file.name);
    }
    if env.file.is_none() {
        if env.payload.is_empty() || matches!(env.kind.as_str(), "image_handoff" | "file_handoff") {
            return None;
        }
        if matches!(env.kind.as_str(), "youtube_handoff" | "url_handoff") && !is_safe_http_url(&env.payload) {
            return None;
        }
    }
    Some(env)
}

/// Decrypts and validates one ntfy NDJSON line. Anything unauthenticated, stale, echoed, or unsafe
/// returns `None`.
fn parse_inbound_line(raw_line: &str, pairing: &Pairing, own_id: &str, now: u64) -> Option<Inbound> {
    let event: NtfyEvent = serde_json::from_str(raw_line).ok()?;
    if event.event.as_deref() != Some("message") {
        return None;
    }
    let Some(env) = crypto::open_envelope(&pairing.key, &pairing.topic, event.message.as_deref()?) else {
        hlog!("ntfy drop: not a hoff1 envelope for this pairing");
        return None;
    };
    if env.from == own_id {
        return None; // our own echo
    }
    let (id, ts) = (env.id.clone(), env.ts);
    let Some(env) = check_envelope(env, own_id, now) else {
        hlog!("ntfy drop id={id}: failed checks (ts skew {}s)", now as i64 - ts as i64);
        return None;
    };

    let mut attachment_url = None;
    match env.file.as_ref() {
        None => {}
        Some(file) if file.via == "attachment" => {
            let Some(url) = event.attachment.and_then(|a| a.url) else {
                hlog!("ntfy drop id={}: attachment envelope without attachment", env.id);
                return None;
            };
            if !is_safe_http_url(&url) || file.size > NTFY_FILE_LIMIT_BYTES {
                hlog!("ntfy drop id={}: unsafe attachment url or size", env.id);
                return None;
            }
            attachment_url = Some(url.trim().to_string());
        }
        // "lan" is desktop -> phone only, so the PC never accepts it; "stream" is LAN-only.
        Some(file) => {
            hlog!("ntfy drop id={}: via={} not allowed on ntfy", env.id, file.via);
            return None;
        }
    }

    Some(Inbound { env, attachment_url, saved_path: None })
}

async fn download_and_open(
    state: &DaemonState,
    pairing: &Pairing,
    url: &str,
    env: &Envelope,
    max_plain_bytes: u64,
) -> Result<Vec<u8>, String> {
    // Retry while ntfy rate-limits (429): dropping a file the phone already uploaded would lose it.
    let mut attempt = 0;
    let resp = loop {
        let resp = state
            .http_client
            .get(url)
            .timeout(Duration::from_secs(90))
            .send()
            .await
            .map_err(|err| format!("attachment download failed: {err}"))?;
        if resp.status().as_u16() == 429 {
            if let Some(delay) = RATE_LIMIT_BACKOFF.get(attempt) {
                hlog!("attachment download rate-limited (429), retry in {} ms", delay.as_millis());
                attempt += 1;
                tokio::time::sleep(*delay).await;
                continue;
            }
        }
        break resp;
    };
    if !resp.status().is_success() {
        return Err(format!("attachment download returned {}", resp.status()));
    }
    let max_sealed = max_plain_bytes + (crypto::NONCE_LEN + crypto::TAG_LEN) as u64;
    if resp.content_length().is_some_and(|len| len > max_sealed) {
        return Err("attachment larger than announced".to_string());
    }
    let sealed = resp
        .bytes()
        .await
        .map_err(|err| format!("attachment read failed: {err}"))?;
    if sealed.len() as u64 > max_sealed {
        return Err("attachment larger than announced".to_string());
    }
    crypto::open(&pairing.key, &crypto::file_aad(&pairing.topic, &env.id), &sealed)
        .ok_or_else(|| "attachment failed to decrypt".to_string())
}

pub(crate) fn unique_download_path(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    (1..1000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or_else(|| dir.join(format!("{stem}-{}{ext}", crypto::random_id())))
}

async fn deliver_inbound(app: AppHandle, state: Arc<DaemonState>, pairing: Pairing, inbound: Inbound) {
    let Inbound { env, attachment_url, saved_path } = inbound;
    let tag = match env.kind.as_str() {
        "youtube_handoff" => "IN · YT",
        "url_handoff" => "IN · LINK",
        "image_handoff" => "IN · IMG",
        "file_handoff" => "IN · FILE",
        _ => "IN · TEXT",
    };

    if env.kind == "hello" {
        let name = sanitize_text_limited(&env.payload, 64);
        hlog!("hello from {} ({})", env.from, name);
        state.touch_peer(Some(&name));
        let _ = app.emit(PEER_EVENT, ());
        // Answer so the phone can show "linked" too. Phones never answer a hello, so no loop.
        let reply = state.new_envelope("hello", state.local_name.clone(), None);
        let sealed = crypto::seal_envelope(&pairing.key, &pairing.topic, &reply);
        if let Err(err) = post_sealed(&state, &pairing, sealed).await {
            hlog!("hello reply failed: {err}");
        }
        return;
    }
    state.touch_peer(None);
    let _ = app.emit(PEER_EVENT, ());
    hlog!(
        "deliver id={} kind={} from={} file={}",
        env.id,
        env.kind,
        env.from,
        env.file.as_ref().map_or("-".to_string(), |f| format!("{}:{}", f.via, f.size))
    );
    let mut payload = env.payload.clone();
    let mut action_url = None;
    let mut action_path = None;

    match (env.kind.as_str(), env.file.as_ref(), attachment_url.as_deref()) {
        ("youtube_handoff" | "url_handoff", None, _) => action_url = Some(payload.clone()),
        (_, Some(file), _) if saved_path.is_some() => {
            if payload.is_empty() {
                payload = file.name.clone();
            }
            action_path = saved_path.map(|p| p.to_string_lossy().into_owned());
        }
        ("text_handoff", Some(_), Some(url)) => {
            match download_and_open(&state, &pairing, url, &env, MAX_TEXT_BYTES as u64).await {
                Ok(bytes) => payload = sanitize_text_limited(&String::from_utf8_lossy(&bytes), MAX_TEXT_BYTES),
                Err(err) => {
                    crate::hlog!("long text handoff dropped: {err}");
                    return;
                }
            }
            if payload.is_empty() {
                return;
            }
        }
        (_, Some(file), Some(url)) => {
            let bytes = match download_and_open(&state, &pairing, url, &env, file.size).await {
                Ok(bytes) => bytes,
                Err(err) => {
                    crate::hlog!("inbound file dropped: {err}");
                    emit_local_status(&app, "couldn't decrypt incoming file");
                    return;
                }
            };
            let dir = state.downloads_dir.clone();
            let name = file.name.clone();
            let saved = tokio::task::spawn_blocking(move || -> std::io::Result<PathBuf> {
                std::fs::create_dir_all(&dir)?;
                let target = unique_download_path(&dir, &name);
                std::fs::write(&target, bytes)?;
                Ok(target)
            })
            .await;
            match saved {
                Ok(Ok(path)) => {
                    hlog!("saved id={} -> {}", env.id, path.display());
                    if payload.is_empty() {
                        payload = file.name.clone();
                    }
                    action_path = Some(path.to_string_lossy().into_owned());
                }
                other => {
                    hlog!("save failed id={}: {:?}", env.id, other.map(|r| r.map_err(|e| e.to_string())));
                    emit_local_status(&app, "couldn't save incoming file");
                    return;
                }
            }
        }
        _ => {}
    }

    let is_text = matches!(env.kind.as_str(), "youtube_handoff" | "url_handoff" | "text_handoff");
    if is_text && state.auto_copy_inbound.load(Ordering::Relaxed) {
        if let Ok(mut guard) = state.suppressed_clipboard.lock() {
            *guard = Some(payload.clone());
        }
        if let Ok(mut cb) = Clipboard::new() {
            let _ = cb.set_text(payload.clone());
        }
    }

    let _ = record_and_emit(&app, &state, &env.kind, tag, &payload, "inbound", action_url, action_path);
}

/// Delivers an envelope that arrived over the LAN (already decrypted, checked and deduped).
pub(crate) async fn deliver_direct(
    app: AppHandle,
    state: Arc<DaemonState>,
    env: Envelope,
    saved_path: Option<PathBuf>,
) {
    let pairing = state.pairing();
    deliver_inbound(app, state, pairing, Inbound { env, attachment_url: None, saved_path }).await;
}

/// Streams `ntfy.sh` JSON events in real time; every message must be a valid `hoff1` envelope.
pub fn spawn_ntfy_receiver(app_handle: AppHandle, state: Arc<DaemonState>) {
    tauri::async_runtime::spawn(async move {
        let mut last_event_time: Option<u64> = None;
        let mut backoff_secs = 2u64;
        let mut epoch = state.pairing_epoch.load(Ordering::SeqCst);

        loop {
            if !state.receive_enabled.load(Ordering::Relaxed) {
                if state.receive_connected.swap(false, Ordering::Relaxed) {
                    let _ = app_handle.emit(STATUS_EVENT, false);
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }

            let current_epoch = state.pairing_epoch.load(Ordering::SeqCst);
            if current_epoch != epoch {
                epoch = current_epoch;
                last_event_time = None;
                backoff_secs = 2;
            }
            let pairing = state.pairing();
            let endpoint = pairing.endpoint();
            let stream_url = match last_event_time {
                Some(t) => format!("{endpoint}/json?since={}", t.saturating_sub(2)),
                None => format!("{endpoint}/json?since=30s"),
            };

            match tokio::time::timeout(
                Duration::from_secs(12),
                state.http_client.get(&stream_url).send(),
            )
            .await
            {
                Ok(Ok(mut resp)) if resp.status().is_success() => {
                    hlog!("ntfy connected ({})", if last_event_time.is_some() { "resume" } else { "since=30s" });
                    backoff_secs = 2;
                    if !state.receive_connected.swap(true, Ordering::Relaxed) {
                        let _ = app_handle.emit(STATUS_EVENT, true);
                    }
                    // Buffer raw bytes and split on '\n' before decoding, so multi-byte UTF-8
                    // characters split across network chunks are not corrupted.
                    let mut buf: Vec<u8> = Vec::new();
                    let mut idle_secs = 0u64;

                    while state.receive_enabled.load(Ordering::Relaxed)
                        && state.pairing_epoch.load(Ordering::SeqCst) == epoch
                    {
                        // Wake every 5s to notice re-pairing / receive toggles. ntfy sends keepalives
                        // every ~55s; treat >90s of silence as a half-open socket and reconnect.
                        // (`Response::chunk` is cancel-safe, so timing it out loses no data.)
                        match tokio::time::timeout(Duration::from_secs(5), resp.chunk()).await {
                            Err(_) => {
                                idle_secs += 5;
                                if idle_secs >= 90 {
                                    crate::hlog!("ntfy stream stalled >90s, reconnecting");
                                    break;
                                }
                            }
                            Ok(Ok(Some(chunk))) => {
                                idle_secs = 0;
                                buf.extend_from_slice(&chunk);
                                while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
                                    let raw: Vec<u8> = buf.drain(..=nl).collect();
                                    let line = String::from_utf8_lossy(&raw);
                                    let line = line.trim();
                                    if line.is_empty() {
                                        continue;
                                    }
                                    if let Some(t) = extract_event_time(line) {
                                        last_event_time =
                                            Some(last_event_time.map_or(t, |prev| prev.max(t)));
                                    }
                                    let Some(inbound) =
                                        parse_inbound_line(line, &pairing, &state.device_id, now_secs())
                                    else {
                                        continue;
                                    };
                                    if !state.first_sighting(&inbound.env.id) {
                                        continue;
                                    }
                                    tauri::async_runtime::spawn(deliver_inbound(
                                        app_handle.clone(),
                                        Arc::clone(&state),
                                        pairing.clone(),
                                        inbound,
                                    ));
                                }
                            }
                            Ok(Ok(None)) => break,
                            Ok(Err(err)) => {
                                crate::hlog!("ntfy stream chunk error: {err}");
                                break;
                            }
                        }
                    }
                    if state.pairing_epoch.load(Ordering::SeqCst) != epoch {
                        continue; // re-paired: reconnect to the new topic immediately
                    }
                }
                Ok(Ok(resp)) => {
                    crate::hlog!("ntfy stream HTTP {}", resp.status());
                }
                Ok(Err(err)) => {
                    crate::hlog!("ntfy stream connect error: {err}");
                }
                Err(_) => {
                    crate::hlog!("ntfy stream connect timed out");
                }
            }

            if state.receive_connected.swap(false, Ordering::Relaxed) {
                let _ = app_handle.emit(STATUS_EVENT, false);
            }
            tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
            backoff_secs = (backoff_secs * 2).min(20);
        }
    });
}

/// Starts the background clipboard polling loop on a dedicated OS thread.
pub fn spawn_clipboard_monitor(app_handle: AppHandle, state: Arc<DaemonState>) {
    std::thread::Builder::new()
        .name("hoff-clipboard-monitor".to_string())
        .spawn(move || {
            let mut clipboard = loop {
                match Clipboard::new() {
                    Ok(cb) => break cb,
                    Err(err) => {
                        crate::hlog!("waiting for OS clipboard: {err}");
                        std::thread::sleep(POLL_INTERVAL);
                    }
                }
            };

            // Seed initial clipboard text so existing content does not fire on launch.
            let mut last_seen: Option<String> = clipboard
                .get_text()
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            #[cfg(target_os = "windows")]
            let mut last_seq = read_clipboard_sequence_number();

            loop {
                std::thread::sleep(POLL_INTERVAL);

                // On Windows, skip opening the clipboard entirely if the kernel sequence counter is unchanged.
                #[cfg(target_os = "windows")]
                {
                    let seq = read_clipboard_sequence_number();
                    if seq == last_seq {
                        continue;
                    }
                    last_seq = seq;
                }

                match clipboard.get_text() {
                    Ok(text) => {
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            last_seen = None;
                            continue;
                        }
                        if last_seen.as_deref() == Some(trimmed) {
                            continue;
                        }
                        last_seen = Some(trimmed.to_string());

                        if let Ok(mut guard) = state.suppressed_clipboard.lock() {
                            if guard.as_deref() == Some(trimmed) {
                                *guard = None;
                                continue;
                            }
                        }

                        if !state.youtube_enabled.load(Ordering::Relaxed) {
                            continue;
                        }

                        if let Some(youtube_url) = extract_youtube_url(trimmed) {
                            dispatch_handoff(&app_handle, &state, youtube_url);
                        }
                    }
                    Err(arboard::Error::ContentNotAvailable) => {
                        last_seen = None;
                    }
                    Err(_) => {
                        // Transient clipboard lock (e.g. another app owns it); retry next tick.
                    }
                }
            }
        })
        .expect("failed to spawn clipboard monitor thread");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_supported_youtube_urls() {
        let valid = [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
            "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc",
            "https://youtu.be/dQw4w9WgXcQ?si=xyz123",
            "https://www.youtube.com/shorts/abcdef12345",
            "https://www.youtube.com/live/abcdef12345?feature=share",
            "  https://youtu.be/dQw4w9WgXcQ  ",
        ];

        for url in valid {
            assert_eq!(
                extract_youtube_url(url),
                Some(url.trim().to_string()),
                "expected valid YouTube URL: {url}"
            );
        }
    }

    #[test]
    fn rejects_non_video_and_non_youtube_inputs() {
        let invalid = [
            "",
            "   ",
            "https://www.youtube.com/",
            "https://www.youtube.com/watch",
            "https://www.youtube.com/watch?v=",
            "https://youtu.be/",
            "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
            "https://example.com/?url=https://youtube.com/watch?v=123",
            "check out https://youtu.be/dQw4w9WgXcQ",
            "ftp://youtu.be/dQw4w9WgXcQ",
            "javascript:alert(1)",
        ];

        for input in invalid {
            assert_eq!(
                extract_youtube_url(input),
                None,
                "expected rejection for: {input}"
            );
        }
    }

    #[test]
    fn classifies_youtube_links_urls_and_plain_text() {
        assert_eq!(
            classify_text_handoff("https://youtu.be/dQw4w9WgXcQ"),
            Some((
                "youtube_handoff",
                "YOUTUBE",
                "https://youtu.be/dQw4w9WgXcQ".to_string()
            ))
        );
        assert_eq!(
            classify_text_handoff("https://thisisask.com/privacy"),
            Some((
                "url_handoff",
                "LINK",
                "https://thisisask.com/privacy".to_string()
            ))
        );
        assert_eq!(
            classify_text_handoff("Meet at 8pm near downtown"),
            Some((
                "text_handoff",
                "TEXT",
                "Meet at 8pm near downtown".to_string()
            ))
        );
        assert_eq!(classify_text_handoff("javascript:alert(1)"), Some((
            "text_handoff",
            "TEXT",
            "javascript:alert(1)".to_string()
        )));
        assert_eq!(classify_text_handoff("   "), None);
    }

    #[test]
    fn encodes_rgba_to_valid_png_header() {
        let rgba = [255u8; 4 * 2 * 2];
        let png = encode_rgba_to_png(2, 2, &rgba).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    fn test_pairing() -> Pairing {
        Pairing {
            topic: "hoff_abcdefghijklmnopqrstuvwxyz".to_string(),
            key: [9u8; 32],
        }
    }

    fn env(kind: &str, payload: &str, from: &str, ts: u64, file: Option<FileMeta>) -> Envelope {
        Envelope {
            v: 1,
            id: crypto::random_id(),
            from: from.to_string(),
            ts,
            kind: kind.to_string(),
            payload: payload.to_string(),
            file,
        }
    }

    fn ntfy_line(message: &str, attachment_url: Option<&str>) -> String {
        let mut v = serde_json::json!({
            "id": "ntfy1", "time": 1_796_024_271u64, "event": "message", "message": message
        });
        if let Some(url) = attachment_url {
            v["attachment"] = serde_json::json!({ "name": "hoff.bin", "url": url });
        }
        v.to_string()
    }

    const NOW: u64 = 1_796_024_300;
    const ME: &str = "pc_me";

    #[test]
    fn accepts_sealed_text_and_sanitizes() {
        let p = test_pairing();
        let e = env("text_handoff", "hello\u{0000} from phone", "mob_1", NOW, None);
        let line = ntfy_line(&crypto::seal_envelope(&p.key, &p.topic, &e), None);
        let got = parse_inbound_line(&line, &p, ME, NOW).expect("valid envelope");
        assert_eq!(got.env.payload, "hello from phone");
        assert_eq!(got.attachment_url, None);
    }

    #[test]
    fn rejects_plaintext_wrong_key_echo_stale_and_unsafe() {
        let p = test_pairing();
        // Legacy plaintext (the old clipboard-injection vector) is ignored.
        let plain = ntfy_line(r#"{"type":"text_handoff","payload":"pwned"}"#, None);
        assert!(parse_inbound_line(&plain, &p, ME, NOW).is_none());
        assert!(parse_inbound_line(&ntfy_line("just text", None), &p, ME, NOW).is_none());

        let mut other = test_pairing();
        other.key = [1u8; 32];
        let e = env("text_handoff", "hi", "mob_1", NOW, None);
        let wrong_key = ntfy_line(&crypto::seal_envelope(&other.key, &p.topic, &e), None);
        assert!(parse_inbound_line(&wrong_key, &p, ME, NOW).is_none());

        let echo = env("text_handoff", "hi", ME, NOW, None);
        assert!(parse_inbound_line(&ntfy_line(&crypto::seal_envelope(&p.key, &p.topic, &echo), None), &p, ME, NOW).is_none());

        let stale = env("text_handoff", "hi", "mob_1", NOW - crypto::MAX_PAST_SECS - 10, None);
        assert!(parse_inbound_line(&ntfy_line(&crypto::seal_envelope(&p.key, &p.topic, &stale), None), &p, ME, NOW).is_none());

        let js = env("url_handoff", "javascript:alert(1)", "mob_1", NOW, None);
        assert!(parse_inbound_line(&ntfy_line(&crypto::seal_envelope(&p.key, &p.topic, &js), None), &p, ME, NOW).is_none());

        let file_without_meta = env("file_handoff", "x.bin", "mob_1", NOW, None);
        assert!(parse_inbound_line(&ntfy_line(&crypto::seal_envelope(&p.key, &p.topic, &file_without_meta), None), &p, ME, NOW).is_none());
    }

    #[test]
    fn attachment_requires_safe_ntfy_url_and_sanitizes_name() {
        let p = test_pairing();
        let meta = FileMeta {
            name: "..\\..\\evil:name.png".into(),
            mime: "image/png".into(),
            size: 42,
            via: "attachment".into(),
            url: None,
        };
        let e = env("image_handoff", "shot", "mob_1", NOW, Some(meta));
        let sealed = crypto::seal_envelope(&p.key, &p.topic, &e);

        let ok = parse_inbound_line(&ntfy_line(&sealed, Some("https://ntfy.sh/file/abc.bin")), &p, ME, NOW).unwrap();
        assert_eq!(ok.attachment_url.as_deref(), Some("https://ntfy.sh/file/abc.bin"));
        assert_eq!(ok.env.file.unwrap().name, "_.._evil_name.png");

        assert!(parse_inbound_line(&ntfy_line(&sealed, None), &p, ME, NOW).is_none());
        assert!(parse_inbound_line(&ntfy_line(&sealed, Some("file:///C:/x")), &p, ME, NOW).is_none());
    }

    #[test]
    fn file_names_are_safe_on_windows() {
        assert_eq!(sanitize_file_name("report.pdf"), "report.pdf");
        assert_eq!(sanitize_file_name("a/b\\c.txt"), "a_b_c.txt");
        assert_eq!(sanitize_file_name("CON.txt"), "hoff_file");
        assert_eq!(sanitize_file_name("..."), "hoff_file");
        assert_eq!(sanitize_file_name("\u{0007}"), "hoff_file");
    }

    #[test]
    fn guesses_common_mime_types() {
        assert_eq!(guess_mime("a.PNG"), "image/png");
        assert_eq!(guess_mime("a.tar.gz"), "application/octet-stream");
    }

    #[test]
    fn formats_byte_sizes_cleanly() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(4096), "4 KB");
        assert_eq!(format_bytes(32_410_627), "30.9 MB");
    }

    #[test]
    fn rejects_lan_and_stream_envelopes_from_ntfy() {
        let pairing = Pairing::generate();
        for via in ["lan", "stream"] {
            let env = Envelope {
                v: 1,
                id: crypto::random_id(),
                from: "mob_x".to_string(),
                ts: now_secs(),
                kind: "file_handoff".to_string(),
                payload: "x".to_string(),
                file: Some(FileMeta {
                    name: "a.bin".to_string(),
                    mime: "application/octet-stream".to_string(),
                    size: 1,
                    via: via.to_string(),
                    url: Some("http://192.168.1.2:47812/hoff1/blob/abc".to_string()),
                }),
            };
            let line = serde_json::json!({
                "event": "message",
                "message": crypto::seal_envelope(&pairing.key, &pairing.topic, &env),
            })
            .to_string();
            assert!(parse_inbound_line(&line, &pairing, "pc_self", now_secs()).is_none(), "{via}");
        }
    }
}
