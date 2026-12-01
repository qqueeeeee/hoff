mod clipboard;
mod crypto;
mod diag;
mod lan;
mod pairing;

use std::path::PathBuf;
use std::sync::{atomic::Ordering, Arc};
use std::time::Duration;

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, DragDropEvent, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, State,
    WebviewWindow, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use clipboard::{DaemonState, HandoffRecord};
use pairing::Pairing;

const WELCOMED_MARKER: &str = ".welcomed";
const THEME_FILE: &str = "theme.txt";
const SHORTCUT_FILE: &str = "shortcut.txt";
const DEVICE_ID_FILE: &str = "device_id.txt";
const PAIRING_FILE: &str = "pairing.json";
const THEME_EVENT: &str = "hoff://theme";
const FOCUS_COMPOSE_EVENT: &str = "hoff://focus-compose";
const REFRESH_EVENT: &str = "hoff://refresh";
#[cfg(target_os = "windows")]
const SINGLE_INSTANCE_MUTEX: &str = "Local\\hoff.desktop.singleton.v1";
#[cfg(target_os = "windows")]
const SINGLE_INSTANCE_IPC_TITLE: &str = "hoff_singleton_ipc_v1";
#[cfg(target_os = "windows")]
const WM_ACTIVATE_INSTANCE: u32 = 0x8000 + 42; // WM_APP + 42
const VALID_THEMES: [&str; 4] = ["obsidian", "aurora", "dusk", "sunset"];
const VALID_CLIP_SHORTCUTS: [&str; 4] = [
    "ctrl+alt+b",
    "ctrl+alt+v",
    "ctrl+shift+y",
    "ctrl+shift+j",
];
const COMPOSE_SHORTCUT: &str = "ctrl+alt+space";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DashboardSnapshot {
    first_run: bool,
    youtube_enabled: bool,
    receive_enabled: bool,
    receive_connected: bool,
    auto_copy_inbound: bool,
    theme: String,
    clipboard_shortcut: String,
    paired_device_name: String,
    /// `ip:port` of the direct LAN server, if it is running.
    lan_address: Option<String>,
    /// The "Wi-Fi direct" setting.
    lan_enabled: bool,
    /// The phone last heard from on this pairing (set by its `hello` or any message).
    linked_peer: Option<clipboard::LinkedPeer>,
    /// The current network is "Public" in Windows, so the firewall may block Wi-Fi direct.
    network_public: bool,
    history: Vec<HandoffRecord>,
}

/// The app data dir, or `<app data>/profiles/<name>` for a `HOFF_PROFILE` test instance.
fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    Some(match diag::profile() {
        Some(p) => dir.join("profiles").join(p),
        None => dir,
    })
}

fn app_data_file(app: &AppHandle, name: &str) -> Option<PathBuf> {
    data_dir(app).map(|dir| dir.join(name))
}

fn write_app_data_file(app: &AppHandle, name: &str, contents: &[u8]) {
    if let Some(path) = app_data_file(app, name) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, contents);
    }
}

fn read_saved_theme(app: &AppHandle) -> String {
    app_data_file(app, THEME_FILE)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| VALID_THEMES.contains(&s.as_str()))
        .unwrap_or_else(|| "aurora".to_string())
}

fn read_saved_shortcut(app: &AppHandle) -> String {
    app_data_file(app, SHORTCUT_FILE)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| VALID_CLIP_SHORTCUTS.contains(&s.as_str()))
        .unwrap_or_else(|| "ctrl+alt+b".to_string())
}

fn read_saved_bool(app: &AppHandle, name: &str, default: bool) -> bool {
    app_data_file(app, name)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|s| s.trim() == "1")
        .unwrap_or(default)
}

fn read_or_create_device_id(app: &AppHandle) -> String {
    if let Some(existing) = app_data_file(app, DEVICE_ID_FILE)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("pc_") && s.len() >= 10)
    {
        return existing;
    }

    let mut raw = [0u8; 8];
    let _ = getrandom::fill(&mut raw);
    let mut id = String::from("pc_");
    for byte in raw {
        id.push_str(&format!("{byte:02x}"));
    }
    write_app_data_file(app, DEVICE_ID_FILE, id.as_bytes());
    id
}

fn position_top_center(window: &WebviewWindow) {
    let Ok(Some(monitor)) = window.primary_monitor() else {
        return;
    };

    let monitor_pos = monitor.position();
    let monitor_size = monitor.size();
    let scale = monitor.scale_factor();

    let window_size = window.outer_size().unwrap_or(PhysicalSize::new(
        (400.0 * scale).round() as u32,
        (60.0 * scale).round() as u32,
    ));

    let x = monitor_pos.x + ((monitor_size.width as i32 - window_size.width as i32) / 2);
    let y = monitor_pos.y;

    if let Err(err) = window.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        hlog!("failed to position window at top-center: {err}");
    }
}

#[cfg(target_os = "windows")]
fn hide_from_alt_tab(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, SetWindowLongW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };

    if let Ok(hwnd) = window.hwnd() {
        let hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
        unsafe {
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let updated = (ex_style | WS_EX_TOOLWINDOW as i32) & !(WS_EX_APPWINDOW as i32);
            if updated != ex_style {
                SetWindowLongW(hwnd, GWL_EXSTYLE, updated);
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

fn show_dashboard(app: &AppHandle) {
    let _ = app.emit(REFRESH_EVENT, ());
    if let Some(dashboard) = app.get_webview_window("dashboard") {
        let _ = dashboard.show();
        let _ = dashboard.unminimize();
        let _ = dashboard.set_focus();
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "invalid URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("blocked non-http URL".to_string());
    }
    shell_open(trimmed)
}

/// Opens Windows' network settings, where the current network can be switched to Private.
#[tauri::command]
fn open_network_settings() -> Result<(), String> {
    shell_open("ms-settings:network-status")
}

fn shell_open(trimmed: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb = to_wide_null("open");
        let target = to_wide_null(trimmed);
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if rc <= 32 {
            return Err("failed to open".to_string());
        }
    }

    Ok(())
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "hoff desktop".to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairingInfo {
    uri: String,
    qr_svg: String,
    device_name: String,
    /// Relay base URL in use.
    server: String,
    custom_server: bool,
    has_token: bool,
    /// Largest file the relay takes (bytes, 0 = unknown).
    relay_limit: u64,
    /// How long the relay keeps files (seconds, 0 = unknown).
    relay_retention_secs: u64,
}

fn pairing_info(state: &DaemonState) -> PairingInfo {
    let pairing = state.pairing();
    let name = device_name();
    PairingInfo {
        uri: pairing.uri(&name),
        qr_svg: pairing.qr_svg(&name),
        device_name: name,
        custom_server: pairing.server != pairing::DEFAULT_SERVER,
        has_token: pairing.token.is_some(),
        server: pairing.server,
        relay_limit: state.relay_file_limit.load(Ordering::Relaxed),
        relay_retention_secs: state.relay_retention_secs.load(Ordering::Relaxed),
    }
}

/// Switches the relay (empty `server` = the default). Keeps topic + key, but the phone has to scan
/// the new QR code to learn the address. Checks that the server answers before saving.
pub(crate) async fn apply_relay_server(
    app: &AppHandle,
    state: &Arc<DaemonState>,
    server: &str,
    token: &str,
) -> Result<(), String> {
    let server = if server.trim().is_empty() {
        pairing::DEFAULT_SERVER.to_string()
    } else {
        pairing::normalize_server(server)?
    };
    let token = Some(token.trim().to_string()).filter(|t| !t.is_empty());
    if token.as_deref().is_some_and(|t| !pairing::is_valid_token(t)) {
        return Err("that access token has characters a token can't have".to_string());
    }
    let mut next = state.pairing();
    clipboard::probe_relay(&state.http_client, &server, token.as_deref(), &next.topic).await?;
    if next.server == server && next.token == token {
        return Ok(());
    }
    next.server = server;
    next.token = token;
    let path = app_data_file(app, PAIRING_FILE).ok_or_else(|| "no app data dir".to_string())?;
    next.save(&path).map_err(|err| format!("failed to save pairing: {err}"))?;
    hlog!("relay server changed to {}", next.server);
    state.replace_pairing(next);
    state.clear_peer();
    clipboard::refresh_relay_limit(state).await;
    Ok(())
}

#[tauri::command]
async fn set_relay_server(
    server: String,
    token: String,
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<PairingInfo, String> {
    apply_relay_server(&app, &state, &server, &token).await?;
    Ok(pairing_info(&state))
}

pub(crate) fn apply_lan_enabled(app: &AppHandle, state: &Arc<DaemonState>, enabled: bool) {
    state.lan.set_enabled(enabled);
    write_app_data_file(app, "lan.txt", if enabled { b"1" } else { b"0" });
    if enabled {
        lan::start(app.clone(), Arc::clone(state));
    } else {
        lan::unadvertise(state);
    }
    hlog!("Wi-Fi direct {}", if enabled { "on" } else { "off" });
}

#[tauri::command]
fn set_lan_enabled(enabled: bool, app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    apply_lan_enabled(&app, &state, enabled);
}

#[tauri::command]
fn get_pairing(state: State<'_, Arc<DaemonState>>) -> PairingInfo {
    pairing_info(&state)
}

/// Rotates topic + key. Every paired phone stops decrypting until it scans the new QR code.
#[tauri::command]
fn reset_pairing(app: AppHandle, state: State<'_, Arc<DaemonState>>) -> Result<PairingInfo, String> {
    let mut next = Pairing::generate();
    let current = state.pairing();
    next.server = current.server;
    next.token = current.token;
    let path = app_data_file(&app, PAIRING_FILE).ok_or_else(|| "no app data dir".to_string())?;
    next.save(&path).map_err(|err| format!("failed to save pairing: {err}"))?;
    state.replace_pairing(next);
    state.clear_peer();
    lan::advertise(&state);
    Ok(pairing_info(&state))
}

/// Opens a file that hoff itself saved into the downloads folder (never an arbitrary path).
#[tauri::command]
fn open_received_file(path: String, state: State<'_, Arc<DaemonState>>) -> Result<(), String> {
    let root = std::fs::canonicalize(&state.downloads_dir).map_err(|_| "downloads folder missing".to_string())?;
    let target = std::fs::canonicalize(&path).map_err(|_| "file no longer exists".to_string())?;
    if !target.starts_with(&root) || !target.is_file() {
        return Err("refusing to open a file outside the hoff downloads folder".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        // Reveal in Explorer with the file selected rather than executing it: received files are
        // untrusted, and "open" on an .exe/.bat/.lnk would run it.
        let shown = target.to_string_lossy().trim_start_matches(r"\\?\").to_string();
        let args = to_wide_null(&format!("/select,\"{shown}\""));
        let exe = to_wide_null("explorer.exe");
        let verb = to_wide_null("open");
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                exe.as_ptr(),
                args.as_ptr(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if rc <= 32 {
            return Err("failed to open Explorer".to_string());
        }
    }

    Ok(())
}

#[tauri::command]
fn get_dashboard_state(app: AppHandle, state: State<'_, Arc<DaemonState>>) -> DashboardSnapshot {
    let history = state
        .history
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let theme = state
        .theme
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "aurora".to_string());

    DashboardSnapshot {
        first_run: state.first_run.load(Ordering::Relaxed),
        youtube_enabled: state.youtube_enabled.load(Ordering::Relaxed),
        receive_enabled: state.receive_enabled.load(Ordering::Relaxed),
        receive_connected: state.receive_connected.load(Ordering::Relaxed),
        auto_copy_inbound: state.auto_copy_inbound.load(Ordering::Relaxed),
        theme,
        clipboard_shortcut: read_saved_shortcut(&app),
        paired_device_name: device_name(),
        lan_address: state.lan.enabled().then(|| state.lan.address()).flatten(),
        lan_enabled: state.lan.enabled(),
        linked_peer: state.linked_peer.lock().ok().and_then(|g| g.clone()),
        network_public: state.lan.network_public.load(Ordering::Relaxed),
        history,
    }
}

#[tauri::command]
fn set_clipboard_shortcut(shortcut: String, app: AppHandle) -> Result<String, String> {
    let normalized = shortcut.trim().to_ascii_lowercase();
    if !VALID_CLIP_SHORTCUTS.contains(&normalized.as_str()) {
        return Err("unsupported shortcut preset".to_string());
    }

    #[cfg(desktop)]
    {
        let gs = app.global_shortcut();
        let prev = read_saved_shortcut(&app);
        let _ = gs.unregister(prev.as_str());
        let reg_key = normalized.clone();
        gs.on_shortcut(reg_key.as_str(), |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let state = app.state::<Arc<DaemonState>>().inner().clone();
                clipboard::dispatch_clipboard_now(app, &state);
            }
        })
        .map_err(|err| format!("failed to register shortcut {normalized}: {err}"))?;
    }

    write_app_data_file(&app, SHORTCUT_FILE, normalized.as_bytes());
    Ok(normalized)
}

#[tauri::command]
fn acknowledge_welcome(app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.first_run.store(false, Ordering::Relaxed);
    write_app_data_file(&app, WELCOMED_MARKER, b"1");
}

#[tauri::command]
fn reset_onboarding(app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.first_run.store(true, Ordering::Relaxed);
    if let Some(path) = app_data_file(&app, WELCOMED_MARKER) {
        let _ = std::fs::remove_file(path);
    }
}

#[tauri::command]
fn set_theme(theme: String, app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    let normalized = theme.trim().to_ascii_lowercase();
    if !VALID_THEMES.contains(&normalized.as_str()) {
        return;
    }

    if let Ok(mut guard) = state.theme.lock() {
        *guard = normalized.clone();
    }
    write_app_data_file(&app, THEME_FILE, normalized.as_bytes());
    let _ = app.emit(THEME_EVENT, normalized);
}

#[tauri::command]
fn set_youtube_enabled(enabled: bool, app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.youtube_enabled.store(enabled, Ordering::Relaxed);
    write_app_data_file(&app, "youtube.txt", if enabled { b"1" } else { b"0" });
}

#[tauri::command]
fn set_receive_enabled(enabled: bool, app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.receive_enabled.store(enabled, Ordering::Relaxed);
    write_app_data_file(&app, "receive.txt", if enabled { b"1" } else { b"0" });
}

#[tauri::command]
fn set_auto_copy_inbound(enabled: bool, app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.auto_copy_inbound.store(enabled, Ordering::Relaxed);
    write_app_data_file(&app, "autocopy.txt", if enabled { b"1" } else { b"0" });
}

#[tauri::command]
async fn trigger_test_handoff(
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<(), String> {
    clipboard::send_youtube_handoff(
        &app,
        &state,
        "https://youtu.be/dQw4w9WgXcQ".to_string(),
    )
    .await
}

#[tauri::command]
async fn send_manual_handoff(
    input: String,
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<String, String> {
    clipboard::send_manual_input(&app, &state, input).await
}

#[tauri::command]
async fn send_clipboard_handoff(
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<String, String> {
    clipboard::send_current_clipboard(&app, &state).await
}

#[cfg(target_os = "windows")]
fn open_native_file_dialog(owner_hwnd: isize) -> Option<String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST,
        OPENFILENAMEW,
    };

    let mut file_buf = vec![0u16; 32768];
    let filter: Vec<u16> = "All Files (*.*)\0*.*\0\0".encode_utf16().collect();
    let title: Vec<u16> = "Send File via hoff\0".encode_utf16().collect();

    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.hwndOwner = owner_hwnd as HWND;
    ofn.lpstrFilter = filter.as_ptr();
    ofn.lpstrFile = file_buf.as_mut_ptr();
    ofn.nMaxFile = file_buf.len() as u32;
    ofn.lpstrTitle = title.as_ptr();
    ofn.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;

    let ok = unsafe { GetOpenFileNameW(&mut ofn) };
    if ok == 0 {
        return None;
    }

    let end = file_buf.iter().position(|&c| c == 0).unwrap_or(0);
    if end == 0 {
        return None;
    }
    OsString::from_wide(&file_buf[..end]).into_string().ok()
}

#[cfg(not(target_os = "windows"))]
fn open_native_file_dialog(_owner_hwnd: isize) -> Option<String> {
    None
}

#[tauri::command]
async fn pick_and_send_file(
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<Option<String>, String> {
    let owner_hwnd = app
        .get_webview_window("dashboard")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .unwrap_or(0);

    let selected = tauri::async_runtime::spawn_blocking(move || open_native_file_dialog(owner_hwnd))
        .await
        .map_err(|err| format!("dialog task failed: {err}"))?;

    let Some(path_str) = selected else {
        return Ok(None);
    };

    let summary = clipboard::send_file_handoff(&app, &state, PathBuf::from(path_str)).await?;
    Ok(Some(summary))
}

#[tauri::command]
async fn send_file_handoff(
    path: String,
    app: AppHandle,
    state: State<'_, Arc<DaemonState>>,
) -> Result<String, String> {
    clipboard::send_file_handoff(&app, &state, PathBuf::from(path)).await
}

#[tauri::command]
fn hide_dashboard(app: AppHandle, state: State<'_, Arc<DaemonState>>) {
    state.first_run.store(false, Ordering::Relaxed);
    write_app_data_file(&app, WELCOMED_MARKER, b"1");
    if let Some(dashboard) = app.get_webview_window("dashboard") {
        let _ = dashboard.hide();
    }
}

#[tauri::command]
fn quit_daemon(app: AppHandle) {
    app.exit(0);
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "Open hoff", true, None::<&str>)?;
    let clip_item = MenuItem::with_id(
        app,
        "send_clipboard",
        "Send Clipboard",
        true,
        None::<&str>,
    )?;
    let test_item = MenuItem::with_id(app, "test", "Send Test Handoff", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit hoff", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &clip_item, &test_item, &sep, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("hoff — Ctrl+Alt+B to send clipboard")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_dashboard(app),
            "send_clipboard" => {
                let state = app.state::<Arc<DaemonState>>().inner().clone();
                clipboard::dispatch_clipboard_now(app, &state);
            }
            "test" => {
                let state = app.state::<Arc<DaemonState>>().inner().clone();
                clipboard::dispatch_handoff(
                    app,
                    &state,
                    "https://youtu.be/dQw4w9WgXcQ".to_string(),
                );
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(dashboard) = app.get_webview_window("dashboard") {
                    if dashboard.is_visible().unwrap_or(false) {
                        let _ = dashboard.hide();
                    } else {
                        show_dashboard(app);
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(desktop)]
fn setup_global_shortcuts(app: &AppHandle) {
    let gs = app.global_shortcut();
    let clip_shortcut = read_saved_shortcut(app);

    if let Err(err) = gs.on_shortcut(clip_shortcut.as_str(), |app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            let state = app.state::<Arc<DaemonState>>().inner().clone();
            clipboard::dispatch_clipboard_now(app, &state);
        }
    }) {
        hlog!("failed to register {clip_shortcut} shortcut: {err}");
    }

    if let Err(err) = gs.on_shortcut(COMPOSE_SHORTCUT, |app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            show_dashboard(app);
            let _ = app.emit(FOCUS_COMPOSE_EVENT, ());
        }
    }) {
        hlog!("failed to register {COMPOSE_SHORTCUT} shortcut: {err}");
    }
}

#[cfg(target_os = "windows")]
fn to_wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(target_os = "windows")]
impl SingleInstanceGuard {
    /// Acquires a named Win32 mutex; returns `None` when another instance holds it.
    fn acquire(name: &str) -> Option<Self> {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;

        let wide_name = to_wide_null(name);
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide_name.as_ptr()) };
        if handle.is_null() {
            // Do not block startup if mutex creation fails unexpectedly.
            return Some(Self { handle });
        }
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe { CloseHandle(handle) };
            return None;
        }
        Some(Self { handle })
    }
}

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn signal_existing_instance() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, FindWindowW, PostMessageW, ASFW_ANY,
    };

    let title = to_wide_null(SINGLE_INSTANCE_IPC_TITLE);
    let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
    if !hwnd.is_null() {
        unsafe {
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            let _ = PostMessageW(hwnd, WM_ACTIVATE_INSTANCE, 0, 0);
        }
    }
}

#[cfg(target_os = "windows")]
fn spawn_activation_listener(app: AppHandle) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DispatchMessageW, GetMessageW, TranslateMessage, MSG,
    };

    std::thread::spawn(move || {
        let class_name = to_wide_null("STATIC");
        let window_title = to_wide_null(SINGLE_INSTANCE_IPC_TITLE);
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_name.as_ptr(),
                window_title.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if hwnd.is_null() {
            return;
        }

        let mut msg: MSG = unsafe { std::mem::zeroed() };
        while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
            if msg.message == WM_ACTIVATE_INSTANCE {
                show_dashboard(&app);
            } else {
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let mutex_name = match diag::profile() {
        Some(p) => format!("{SINGLE_INSTANCE_MUTEX}.{p}"),
        None => SINGLE_INSTANCE_MUTEX.to_string(),
    };
    #[cfg(target_os = "windows")]
    let _instance_guard = match SingleInstanceGuard::acquire(&mutex_name) {
        Some(guard) => guard,
        None => {
            signal_existing_instance();
            return;
        }
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_dashboard_state,
            acknowledge_welcome,
            reset_onboarding,
            set_theme,
            set_clipboard_shortcut,
            set_youtube_enabled,
            set_receive_enabled,
            set_auto_copy_inbound,
            trigger_test_handoff,
            send_manual_handoff,
            send_clipboard_handoff,
            send_file_handoff,
            pick_and_send_file,
            open_external_url,
            open_network_settings,
            open_received_file,
            get_pairing,
            reset_pairing,
            set_relay_server,
            set_lan_enabled,
            hide_dashboard,
            quit_daemon
        ])
        .on_window_event(|window, event| {
            if window.label() == "dashboard" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let app = window.app_handle();
                        let state = app.state::<Arc<DaemonState>>();
                        state.first_run.store(false, Ordering::Relaxed);
                        write_app_data_file(app, WELCOMED_MARKER, b"1");
                        let _ = window.hide();
                    }
                    WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                        let app = window.app_handle().clone();
                        let state = app.state::<Arc<DaemonState>>().inner().clone();
                        if let Some(first) = paths.first().cloned() {
                            tauri::async_runtime::spawn(async move {
                                if let Err(err) =
                                    clipboard::send_file_handoff(&app, &state, first).await
                                {
                                    hlog!("drag-drop file handoff failed: {err}");
                                }
                            });
                        }
                    }
                    _ => {}
                }
            }
        })
        .setup(|app| {
            let app_handle = app.handle().clone();
            let profile = diag::profile();
            if let Some(dir) = data_dir(&app_handle) {
                diag::init(&dir);
            }
            hlog!("start v{} profile={}", env!("CARGO_PKG_VERSION"), profile.unwrap_or("-"));
            let is_first_run = app_data_file(&app_handle, WELCOMED_MARKER)
                .map(|path| !path.exists())
                .unwrap_or(true);
            let initial_theme = read_saved_theme(&app_handle);
            let device_id = read_or_create_device_id(&app_handle);

            let pairing = app_data_file(&app_handle, PAIRING_FILE)
                .map(|path| Pairing::load_or_create(&path))
                .unwrap_or_else(Pairing::generate);
            let downloads_dir = app_handle
                .path()
                .download_dir()
                .map(|dir| match profile {
                    Some(p) => dir.join(format!("hoff-{p}")),
                    None => dir.join("hoff"),
                })
                .ok()
                .or_else(|| data_dir(&app_handle).map(|dir| dir.join("received")))
                .unwrap_or_else(|| std::env::temp_dir().join("hoff"));

            let state = Arc::new(DaemonState::new(
                is_first_run,
                initial_theme,
                device_id,
                pairing,
                downloads_dir,
                device_name(),
                app_data_file(&app_handle, "peer.json"),
            ));
            state.youtube_enabled.store(read_saved_bool(&app_handle, "youtube.txt", true), Ordering::Relaxed);
            state.receive_enabled.store(read_saved_bool(&app_handle, "receive.txt", true), Ordering::Relaxed);
            state.auto_copy_inbound.store(read_saved_bool(&app_handle, "autocopy.txt", true), Ordering::Relaxed);
            state.lan.set_enabled(read_saved_bool(&app_handle, "lan.txt", false));
            if profile.is_some() {
                // A test instance must never touch the real clipboard.
                state.auto_copy_inbound.store(false, Ordering::Relaxed);
            }
            app.manage(Arc::clone(&state));

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                hide_from_alt_tab(&window);

                let _ = window.set_ignore_cursor_events(true);
                position_top_center(&window);
                let _ = window.show();
                #[cfg(target_os = "windows")]
                hide_from_alt_tab(&window);
            }

            if let Err(err) = setup_tray(&app_handle) {
                hlog!("failed to initialize system tray: {err}");
            }

            if profile.is_none() {
                #[cfg(desktop)]
                setup_global_shortcuts(&app_handle);

                #[cfg(target_os = "windows")]
                spawn_activation_listener(app_handle.clone());
            }

            if is_first_run && profile.is_none() {
                show_dashboard(&app_handle);
            } else {
                let boot_app = app_handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(650));
                    clipboard::emit_local_status(&boot_app, "daemon active · ready");
                });
            }

            if profile.is_none() {
                clipboard::spawn_clipboard_monitor(app_handle.clone(), Arc::clone(&state));
            }
            lan::start(app_handle.clone(), Arc::clone(&state));
            clipboard::spawn_ntfy_receiver(app_handle, state);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running hoff daemon");
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::SingleInstanceGuard;

    #[test]
    fn single_instance_guard_rejects_duplicate_and_releases_on_drop() {
        let test_mutex = format!(
            "Local\\hoff.test.singleton.{}.{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );

        let first = SingleInstanceGuard::acquire(&test_mutex);
        assert!(first.is_some(), "first mutex acquisition should succeed");

        let second = SingleInstanceGuard::acquire(&test_mutex);
        assert!(second.is_none(), "second acquisition should be rejected while held");

        drop(first);

        let third = SingleInstanceGuard::acquire(&test_mutex);
        assert!(third.is_some(), "acquisition should succeed after drop");
    }
}
