use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use arboard::Clipboard;
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use url::Url;

use crate::file_beam;

pub const HANDOFF_EVENT: &str = "hoff://handoff";
pub const STATUS_EVENT: &str = "hoff://status";
pub const NTFY_TOPIC: &str = "hoff_dev_sandbox_99";
pub const NTFY_ENDPOINT: &str = "https://ntfy.sh/hoff_dev_sandbox_99";
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const NTFY_FILE_LIMIT_BYTES: u64 = 14 * 1024 * 1024;
const MAX_HISTORY: usize = 16;
const MAX_RECENT_OUTBOUND: usize = 32;
const MAX_SEEN_IDS: usize = 256;
const MAX_INBOUND_PAYLOAD_CHARS: usize = 8192;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct HandoffPayload {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiToastEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: String,
    pub tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_url: Option<String>,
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
    recent_outbound: Mutex<VecDeque<String>>,
    suppressed_clipboard: Mutex<Option<String>>,
}

impl DaemonState {
    pub fn new(first_run: bool, initial_theme: String, device_id: String) -> Self {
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
            recent_outbound: Mutex::new(VecDeque::new()),
            suppressed_clipboard: Mutex::new(None),
        }
    }

    pub fn record_handoff(
        &self,
        kind: &str,
        payload: &str,
        direction: &str,
        action_url: Option<String>,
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
                },
            );
            guard.truncate(MAX_HISTORY);
        }
    }

    fn note_outbound(&self, payload: &str) {
        if let Ok(mut guard) = self.recent_outbound.lock() {
            guard.push_back(payload.to_string());
            while guard.len() > MAX_RECENT_OUTBOUND {
                guard.pop_front();
            }
        }
    }

    fn remove_outbound_if_present(&self, payload: &str) -> bool {
        if let Ok(mut guard) = self.recent_outbound.lock() {
            if let Some(pos) = guard.iter().position(|entry| entry == payload) {
                guard.remove(pos);
                return true;
            }
        }
        false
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

pub fn emit_local_status(app: &AppHandle, message: &str) {
    let _ = app.emit(
        HANDOFF_EVENT,
        &UiToastEvent {
            kind: "daemon_status".to_string(),
            payload: message.to_string(),
            tag: "HOFF".to_string(),
            action_url: None,
        },
    );
}

fn record_and_emit(
    app: &AppHandle,
    state: &DaemonState,
    kind: &str,
    tag: &str,
    payload: &str,
    direction: &str,
    action_url: Option<String>,
) -> Result<(), String> {
    state.record_handoff(kind, payload, direction, action_url.clone());
    app.emit(
        HANDOFF_EVENT,
        &UiToastEvent {
            kind: kind.to_string(),
            payload: payload.to_string(),
            tag: tag.to_string(),
            action_url,
        },
    )
    .map_err(|err| format!("failed to emit handoff event: {err}"))
}

pub async fn send_classified_text(
    app: &AppHandle,
    state: &DaemonState,
    kind: &str,
    tag: &str,
    payload: String,
) -> Result<(), String> {
    let body = HandoffPayload {
        kind: kind.to_string(),
        payload: payload.clone(),
        sender: Some(state.device_id.clone()),
    };

    state.note_outbound(&payload);

    let mut request = state
        .http_client
        .post(NTFY_ENDPOINT)
        .timeout(Duration::from_secs(10))
        .json(&body);
    if kind == "youtube_handoff" || kind == "url_handoff" {
        request = request.header("X-Click", &payload);
    }

    let response = match request.send().await {
        Ok(resp) => resp,
        Err(err) => {
            state.remove_outbound_if_present(&payload);
            return Err(format!("ntfy POST failed: {err}"));
        }
    };

    if !response.status().is_success() {
        state.remove_outbound_if_present(&payload);
        return Err(format!(
            "ntfy POST returned non-success status: {}",
            response.status()
        ));
    }

    let action_url = (kind == "youtube_handoff" || kind == "url_handoff").then(|| payload.clone());
    record_and_emit(app, state, kind, tag, &payload, "outbound", action_url)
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
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let filename = format!("hoff_{ts}.png");

    state.note_outbound(&summary);

    let message_json = serde_json::to_string(&HandoffPayload {
        kind: "image_handoff".to_string(),
        payload: summary.clone(),
        sender: Some(state.device_id.clone()),
    })
    .unwrap_or_else(|_| summary.clone());

    let response = match state
        .http_client
        .put(NTFY_ENDPOINT)
        .timeout(Duration::from_secs(20))
        .header("Filename", filename)
        .header("Title", "Image Handoff")
        .header("Message", message_json)
        .body(png_bytes)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            state.remove_outbound_if_present(&summary);
            return Err(format!("ntfy image PUT failed: {err}"));
        }
    };

    if !response.status().is_success() {
        state.remove_outbound_if_present(&summary);
        return Err(format!(
            "ntfy image PUT returned non-success status: {}",
            response.status()
        ));
    }

    record_and_emit(app, state, "image_handoff", "IMAGE", &summary, "outbound", None)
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
    let size_label = file_beam::format_bytes(file_size);

    if file_size <= NTFY_FILE_LIMIT_BYTES {
        let bytes = tokio::task::spawn_blocking(move || std::fs::read(&path))
            .await
            .map_err(|err| format!("read task failed: {err}"))?
            .map_err(|err| format!("failed to read file bytes: {err}"))?;

        let summary = format!("{file_name} ({size_label})");
        state.note_outbound(&summary);

        let message_json = serde_json::to_string(&HandoffPayload {
            kind: "file_handoff".to_string(),
            payload: summary.clone(),
            sender: Some(state.device_id.clone()),
        })
        .unwrap_or_else(|_| summary.clone());

        let response = match state
            .http_client
            .put(NTFY_ENDPOINT)
            .timeout(Duration::from_secs(30))
            .header("Filename", file_beam::sanitize_header_filename(&file_name))
            .header("Title", "File Handoff")
            .header("Message", message_json)
            .body(bytes)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                state.remove_outbound_if_present(&summary);
                return Err(format!("ntfy file PUT failed: {err}"));
            }
        };

        if !response.status().is_success() {
            state.remove_outbound_if_present(&summary);
            return Err(format!(
                "ntfy file PUT returned status: {}",
                response.status()
            ));
        }

        record_and_emit(app, state, "file_handoff", "FILE", &summary, "outbound", None)?;
        return Ok(summary);
    }

    // Files > 14 MB bypass ntfy's 15 MB cloud limit via ephemeral LAN HTTP beam
    let (lan_url, name, _) = file_beam::serve_file_on_lan(path)?;
    let summary = format!("{name} ({size_label} · Wi-Fi)");
    state.note_outbound(&lan_url);

    let body = HandoffPayload {
        kind: "file_handoff".to_string(),
        payload: lan_url.clone(),
        sender: Some(state.device_id.clone()),
    };

    let response = match state
        .http_client
        .post(NTFY_ENDPOINT)
        .timeout(Duration::from_secs(10))
        .header("X-Title", format!("File Handoff · {} ({size_label})", file_beam::sanitize_header_filename(&name)))
        .header("X-Click", &lan_url)
        .json(&body)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            state.remove_outbound_if_present(&lan_url);
            return Err(format!("ntfy LAN beam POST failed: {err}"));
        }
    };

    if !response.status().is_success() {
        state.remove_outbound_if_present(&lan_url);
        return Err(format!(
            "ntfy LAN beam POST returned status: {}",
            response.status()
        ));
    }

    record_and_emit(
        app,
        state,
        "file_handoff",
        "FILE",
        &summary,
        "outbound",
        Some(lan_url),
    )?;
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
            eprintln!("[hoff] {err}");
        }
    });
}

pub fn dispatch_clipboard_now(app_handle: &AppHandle, state: &Arc<DaemonState>) {
    let app = app_handle.clone();
    let state = Arc::clone(state);

    tauri::async_runtime::spawn(async move {
        if let Err(err) = send_current_clipboard(&app, &state).await {
            eprintln!("[hoff] clipboard handoff skipped/failed: {err}");
        }
    });
}

#[derive(Deserialize)]
struct NtfyAttachment {
    name: Option<String>,
    url: Option<String>,
    #[serde(rename = "type")]
    mime_type: Option<String>,
}

#[derive(Deserialize)]
struct NtfyPollMessage {
    id: Option<String>,
    time: Option<u64>,
    event: Option<String>,
    title: Option<String>,
    message: Option<String>,
    attachment: Option<NtfyAttachment>,
}

#[derive(Deserialize)]
struct InnerHandoffJson {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<String>,
    sender: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct InboundParsed {
    id: String,
    time: Option<u64>,
    sender: Option<String>,
    kind: String,
    payload: String,
    action_url: Option<String>,
}

fn is_safe_http_url(raw: &str) -> bool {
    Url::parse(raw.trim())
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

fn sanitize_inbound_text(raw: &str) -> String {
    raw.chars()
        .filter(|&c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        .take(MAX_INBOUND_PAYLOAD_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

fn extract_event_time(raw_line: &str) -> Option<u64> {
    serde_json::from_str::<NtfyPollMessage>(raw_line)
        .ok()
        .and_then(|msg| msg.time)
}

fn parse_inbound_message(raw_line: &str) -> Option<InboundParsed> {
    let outer: NtfyPollMessage = serde_json::from_str(raw_line).ok()?;
    if outer.event.as_deref() != Some("message") {
        return None;
    }
    let id = outer.id?;
    let safe_attachment_url = outer
        .attachment
        .as_ref()
        .and_then(|att| att.url.as_deref())
        .map(str::trim)
        .filter(|u| is_safe_http_url(u))
        .map(ToString::to_string);
    let body = outer.message.unwrap_or_default();

    if let Ok(inner) = serde_json::from_str::<InnerHandoffJson>(&body) {
        if let (Some(kind), Some(raw_payload)) = (inner.kind, inner.payload) {
            if !matches!(
                kind.as_str(),
                "youtube_handoff" | "url_handoff" | "text_handoff" | "image_handoff" | "file_handoff"
            ) {
                return None;
            }

            let cleaned = sanitize_inbound_text(&raw_payload);
            if cleaned.is_empty() {
                return None;
            }

            // Reject dangerous URI schemes (javascript:, file:, data:, vbscript:, cmd:, etc.) on link handoffs
            if matches!(kind.as_str(), "youtube_handoff" | "url_handoff") && !is_safe_http_url(&cleaned) {
                return None;
            }

            let action_url = if matches!(kind.as_str(), "youtube_handoff" | "url_handoff") {
                Some(cleaned.clone())
            } else if let Some(att_url) = safe_attachment_url.clone() {
                Some(att_url)
            } else if kind == "file_handoff" && is_safe_http_url(&cleaned) {
                Some(cleaned.clone())
            } else {
                None
            };

            let display_payload = if kind == "file_handoff" {
                outer
                    .title
                    .as_deref()
                    .and_then(|t| t.strip_prefix("File Handoff · "))
                    .map(sanitize_inbound_text)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(cleaned)
            } else {
                cleaned
            };

            return Some(InboundParsed {
                id,
                time: outer.time,
                sender: inner.sender,
                kind,
                payload: display_payload,
                action_url,
            });
        }
    }

    if let Some(att_url) = safe_attachment_url {
        let is_image = outer
            .attachment
            .as_ref()
            .and_then(|a| a.mime_type.as_deref())
            .is_some_and(|m| m.starts_with("image/"));
        let name = outer
            .attachment
            .and_then(|a| a.name)
            .map(|s| sanitize_inbound_text(&s))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if is_image {
                    "Image handoff".to_string()
                } else {
                    "File handoff".to_string()
                }
            });
        return Some(InboundParsed {
            id,
            time: outer.time,
            sender: None,
            kind: if is_image { "image_handoff" } else { "file_handoff" }.to_string(),
            payload: name,
            action_url: Some(att_url),
        });
    }

    let cleaned_plain = sanitize_inbound_text(&body);
    let (kind, _, normalized) = classify_text_handoff(&cleaned_plain)?;
    let action_url = matches!(kind, "youtube_handoff" | "url_handoff").then(|| normalized.clone());
    Some(InboundParsed {
        id,
        time: outer.time,
        sender: None,
        kind: kind.to_string(),
        payload: normalized,
        action_url,
    })
}

fn handle_inbound_line(
    line: &str,
    app_handle: &AppHandle,
    state: &DaemonState,
    seen_ids: &mut HashSet<String>,
    seen_order: &mut VecDeque<String>,
) {
    let Some(parsed) = parse_inbound_message(line) else {
        return;
    };
    if seen_ids.contains(&parsed.id) {
        return;
    }
    seen_ids.insert(parsed.id.clone());
    seen_order.push_back(parsed.id);
    if seen_order.len() > MAX_SEEN_IDS {
        if let Some(old) = seen_order.pop_front() {
            seen_ids.remove(&old);
        }
    }

    if parsed.sender.as_deref() == Some(state.device_id.as_str()) {
        return;
    }

    if state.remove_outbound_if_present(&parsed.payload) {
        return;
    }

    let tag = match parsed.kind.as_str() {
        "youtube_handoff" => "IN · YT",
        "url_handoff" => "IN · LINK",
        "image_handoff" => "IN · IMG",
        "file_handoff" => "IN · FILE",
        _ => "IN · TEXT",
    };

    if state.auto_copy_inbound.load(Ordering::Relaxed)
        && !matches!(parsed.kind.as_str(), "image_handoff" | "file_handoff")
    {
        if let Ok(mut guard) = state.suppressed_clipboard.lock() {
            *guard = Some(parsed.payload.clone());
        }
        if let Ok(mut cb) = Clipboard::new() {
            let _ = cb.set_text(parsed.payload.clone());
        }
    }

    let _ = record_and_emit(
        app_handle,
        state,
        &parsed.kind,
        tag,
        &parsed.payload,
        "inbound",
        parsed.action_url,
    );
}

/// Streams `ntfy.sh` JSON events in real time for low-latency, zero-polling mobile-to-PC sync.
pub fn spawn_ntfy_receiver(app_handle: AppHandle, state: Arc<DaemonState>) {
    tauri::async_runtime::spawn(async move {
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut seen_order: VecDeque<String> = VecDeque::new();
        let mut last_event_time: Option<u64> = None;
        let mut backoff_secs = 2u64;

        loop {
            if !state.receive_enabled.load(Ordering::Relaxed) {
                if state.receive_connected.swap(false, Ordering::Relaxed) {
                    let _ = app_handle.emit(STATUS_EVENT, false);
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }

            let stream_url = match last_event_time {
                Some(t) => format!("{NTFY_ENDPOINT}/json?since={}", t.saturating_sub(2)),
                None => format!("{NTFY_ENDPOINT}/json?since=30s"),
            };

            match tokio::time::timeout(
                Duration::from_secs(12),
                state.http_client.get(&stream_url).send(),
            )
            .await
            {
                Ok(Ok(mut resp)) if resp.status().is_success() => {
                    backoff_secs = 2;
                    if !state.receive_connected.swap(true, Ordering::Relaxed) {
                        let _ = app_handle.emit(STATUS_EVENT, true);
                    }
                    let mut buf = String::new();

                    while state.receive_enabled.load(Ordering::Relaxed) {
                        // ntfy sends keepalive frames every ~55s; break if a half-open socket stalls >90s.
                        match tokio::time::timeout(Duration::from_secs(90), resp.chunk()).await {
                            Ok(Ok(Some(chunk))) => {
                                buf.push_str(&String::from_utf8_lossy(&chunk));
                                while let Some(nl) = buf.find('\n') {
                                    let line = buf[..nl].trim().to_string();
                                    buf.drain(..=nl);
                                    if !line.is_empty() {
                                        if let Some(t) = extract_event_time(&line) {
                                            last_event_time = Some(
                                                last_event_time.map_or(t, |prev| prev.max(t)),
                                            );
                                        }
                                        handle_inbound_line(
                                            &line,
                                            &app_handle,
                                            &state,
                                            &mut seen_ids,
                                            &mut seen_order,
                                        );
                                    }
                                }
                            }
                            Ok(Ok(None)) => break,
                            Ok(Err(err)) => {
                                eprintln!("[hoff] ntfy stream chunk error: {err}");
                                break;
                            }
                            Err(_) => {
                                eprintln!("[hoff] ntfy stream stalled >90s, reconnecting");
                                break;
                            }
                        }
                    }
                }
                Ok(Ok(resp)) => {
                    eprintln!("[hoff] ntfy stream HTTP {}", resp.status());
                }
                Ok(Err(err)) => {
                    eprintln!("[hoff] ntfy stream connect error: {err}");
                }
                Err(_) => {
                    eprintln!("[hoff] ntfy stream connect timed out");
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
                        eprintln!("[hoff] waiting for OS clipboard: {err}");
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

    #[test]
    fn parses_inbound_ntfy_message_lines_and_blocks_unsafe_schemes() {
        let valid = r#"{"id":"abc123","time":1796024271,"event":"message","message":"{\"type\":\"text_handoff\",\"payload\":\"hello\\u0000 from phone\",\"sender\":\"mob_1234\"}"}"#;
        assert_eq!(
            parse_inbound_message(valid),
            Some(InboundParsed {
                id: "abc123".to_string(),
                time: Some(1796024271),
                sender: Some("mob_1234".to_string()),
                kind: "text_handoff".to_string(),
                payload: "hello from phone".to_string(),
                action_url: None,
            })
        );

        let att = r#"{"id":"img1","time":1796024280,"event":"message","message":"{\"type\":\"image_handoff\",\"payload\":\"Shared image (42 KB)\",\"sender\":\"mob_1234\"}","attachment":{"name":"shot.jpg","type":"image/jpeg","url":"https://ntfy.sh/file/img1.jpg"}}"#;
        assert_eq!(
            parse_inbound_message(att).and_then(|p| p.action_url),
            Some("https://ntfy.sh/file/img1.jpg".to_string())
        );

        let mobile_yt = r#"{"id":"C28r54QEE5Vv","time":1796025356,"event":"message","message":"{\"type\":\"youtube_handoff\",\"payload\":\"https:\\/\\/youtube.com\\/shorts\\/Ix8byKd0-rQ?si=_KD3azktK5wpkX-I\",\"sender\":\"mob_d7fcc65201b9a425\"}"}"#;
        let parsed_yt = parse_inbound_message(mobile_yt).expect("mobile YouTube line should parse");
        assert_eq!(parsed_yt.kind, "youtube_handoff");
        assert_eq!(
            parsed_yt.payload,
            "https://youtube.com/shorts/Ix8byKd0-rQ?si=_KD3azktK5wpkX-I"
        );
        assert_eq!(parsed_yt.sender.as_deref(), Some("mob_d7fcc65201b9a425"));

        let unsafe_url = r#"{"id":"bad1","event":"message","message":"{\"type\":\"url_handoff\",\"payload\":\"javascript:alert(1)\"}"}"#;
        assert_eq!(parse_inbound_message(unsafe_url), None);

        let unknown_kind = r#"{"id":"bad2","event":"message","message":"{\"type\":\"exec_cmd\",\"payload\":\"calc.exe\"}"}"#;
        assert_eq!(parse_inbound_message(unknown_kind), None);
    }

    #[test]
    fn serializes_expected_handoff_json() {
        let payload = HandoffPayload {
            kind: "youtube_handoff".to_string(),
            payload: "https://youtu.be/dQw4w9WgXcQ".to_string(),
            sender: None,
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert_eq!(
            json,
            r#"{"type":"youtube_handoff","payload":"https://youtu.be/dQw4w9WgXcQ"}"#
        );
    }
}
