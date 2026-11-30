# hoff — Engineering & Agent Handoff

Last updated: `2026-11-30`  
Workspace: `C:\Users\que\projects\hoff`  
Default relay channel: `https://ntfy.sh/hoff_dev_sandbox_99`

`hoff` is a cross-device handoff daemon & mobile companion for sharing YouTube links, URLs, text notes, clipboard screenshots/images, and files between a Windows desktop (Tauri v2 + Rust) and mobile (Expo / React Native).

---

## 1. Current State & Active Builds

- **Desktop binary**: Rebuilt release binary at `src-tauri\target\release\hoff.exe` (single-instance Windows daemon verified running as `PID 12844` at handoff time).
- **Latest Android preview APK (EAS)**: Queued build `b2afcf02-995e-408f-bd42-b9bc709ba062` (`status: IN_PROGRESS` when checked at `15:48+05:30`; EAS account `@qqueeeeee`, project ID `d155cc28-4161-44aa-8d0a-d869f54d4dfb`):
  - Dashboard/Logs: `https://expo.dev/accounts/qqueeeeee/projects/hoff/builds/b2afcf02-995e-408f-bd42-b9bc709ba062`
  - Inspect status/APK URL: `npx --yes eas-cli build:view b2afcf02-995e-408f-bd42-b9bc709ba062 --json` (inside `mobile/`).
- **Important user context / preferences**:
  - User runs `whkd` / `komorebi` and PowerToys, and uses Google Meet. Avoid hotkeys that conflict with `Ctrl+Shift+H` (Google Meet leave call), `Alt+H/J/K/L`, `Alt+Shift+...`, and `Alt+Space`.
  - User previously discussed potentially moving mobile background delivery from persistent SSE to Firebase Cloud Messaging (FCM) later, but explicitly chose to keep `ntfy.sh` for now (`"ok for now fix whatever bugs let's deal with the approach later"`).

---

## 2. Repository Structure

### Desktop (`C:\Users\que\projects\hoff`)
- `package.json`: Tauri CLI `^2.5.0`, `@tauri-apps/api` `^2.5.0`, Vite `^6.3.0`, TypeScript `^5.8.0`, Tailwind v4 (`@tailwindcss/vite`).
- `index.html`, `src/main.ts`: 400×60 top-center click-through floating pill overlay (`alwaysOnTop`, `skipTaskbar`, `WS_EX_TOOLWINDOW`). Inbound toasts stay visible `4800ms`; outbound toasts `2800ms`.
- `dashboard.html`, `src/dashboard.ts`, `src/theme.ts`, `src/style.css`: 640×476 main window with 4-step onboarding, `Ctrl+K` command bar, Quick Send composer (text/URL/paste-image/drag-drop/file picker), theme switcher (`obsidian`, `aurora`, `dusk`, `sunset`), Activity feed (`Open ↗` / `Open ↓` + click-to-copy), and Actions toggles + shortcut preset selector.
- `src-tauri/Cargo.toml`: `tauri = "2"` (`tray-icon`), `tauri-plugin-global-shortcut = "2"`, `arboard = "3"`, `image = "0.25"` (`png` only), `reqwest = "0.12"` (`json`, `rustls-tls`), `windows-sys = "0.61"`, `getrandom = "0.4"`, `tokio = "1"` (`time`), `url = "2"`. Release profile uses `lto = "thin"`, `codegen-units = 1`, `strip = true`, `panic = "abort"`.
- `src-tauri/src/lib.rs`: Window setup (`WS_EX_TOOLWINDOW`), Windows single-instance mutex/IPC, system tray, global hotkeys, Win32 native `GetOpenFileNameW` file picker, `ShellExecuteW` (`open_external_url`), Tauri commands, persisted state files in `app_data_dir()`.
- `src-tauri/src/clipboard.rs`: Clipboard sequence polling (`GetClipboardSequenceNumber`), YouTube URL extraction & classification, RGBA→PNG screenshot encoding, cloud `ntfy.sh` `POST`/`PUT`, HTTP/1.1 NDJSON inbound receiver (`spawn_ntfy_receiver`), sender deduplication, unit tests.
- `src-tauri/src/file_beam.rs`: Ephemeral LAN HTTP server for files > 14 MB (`ntfy` limit bypass), bound to `0.0.0.0:0` with 128-bit CSPRNG token (`generate_token`), constant-time token comparison, header filename CRLF sanitization, 10-minute TTL, caps (`MAX_ACTIVE_BEAMS = 4`, `MAX_CONCURRENT_CLIENTS = 4`, `MAX_REQUESTS_PER_BEAM = 16`).
- `src-tauri/tauri.conf.json`: Two hidden-by-default windows (`main` and `dashboard`), strict CSP (`default-src 'self'; ...`).

### Mobile (`C:\Users\que\projects\hoff\mobile`)
- `package.json`: Expo `~58.1.0`, React `19.3.0`, React Native `0.88.1` (New Architecture / Bridgeless active).
- `app.json`: Bundle/package `com.hoff.mobile`, URL scheme `hoff`, `expo-notifications`, `expo-background-task`, `./plugins/withHoffSyncService`, `expo-build-properties` (`arm64-v8a` only, minify/shrink disabled).
- `eas.json`: `preview` profile builds Android `.apk` (`distribution: "internal"`); `production` builds `.aab`.
- `plugins/withHoffSyncService.js`: Expo Config Plugin injecting Android native files (`HoffDeviceId.kt`, `HoffSyncService.kt`, `HoffActionReceiver.kt`, `HoffBootReceiver.kt`, `HoffShareActivity.kt`, `HoffSyncModule.kt`, `HoffSyncPackage.kt`), manifest permissions/service/receivers/activity, and `MainApplication.kt` registration.
- `src/protocol.ts`: Pure TypeScript protocol parsing, YouTube/URL classification, control-char sanitization, HTTP/HTTPS scheme guard, `sender` extraction & `isOwnSender`, `mergeHandoffItems`.
- `src/ntfy.ts`: Mobile `pollTopic`, `sendTextOrLink`, `sendImageUri`, `sendFileUri`, `downloadFileToCache` (includes `sender` via `getMobileDeviceId()`).
- `src/nativeSync.ts`: JS bridge for `NativeModules.HoffSyncBridge` (`startNativeBackgroundSync`, `stopNativeBackgroundSync`, `notifyNativeAppForeground`, `saveNativeTopic`, `getNativeSyncStatus`, `getMobileDeviceId`, `requestBatteryOptimizationExemption`, `openAppNotificationSettings`).
- `src/notifications.ts`: `expo-notifications` channel/category setup and iOS-only `HOFF_BACKGROUND_SYNC` registration (explicitly unregisters on Android to avoid WorkManager duplicate notifications).
- `src/components/OnboardingFlow.tsx`: 4-step wizard (`Welcome` → `Atmosphere` → `Relay Channel` → `Instant Alerts` permissions/battery setup).
- `src/components/BigHandoffBanner.tsx`, `DynamicPillToast.tsx`, `ImageLightbox.tsx`.
- `App.tsx`: Main feed, composer (text, paste-and-send, image picker, document picker), background sync status alert banner, notification response handling, and `AppErrorBoundary`.
- `src/__tests__/protocol.test.mts`: Node built-in test runner suite for `protocol.ts`.

*(Note: `web/` contains a static landing/companion Vite project that was not part of the active changes.)*

---

## 3. Protocol & Anti-Echo Design

### Wire Formats (`https://ntfy.sh/<topic>`)
1. **Text / YouTube / URL / >14 MB LAN File Handoff (`POST`)**:
   - Content-Type: `application/json`
   - Optional headers: `X-Click: <url>`, `X-Title: File Handoff · <name> (<size>)`
   - Body:
     ```json
     {
       "type": "youtube_handoff | url_handoff | text_handoff | image_handoff | file_handoff",
       "payload": "...",
       "sender": "pc_... | mob_..."
     }
     ```
2. **Cloud Image / File Upload `<= 14 MB` (`PUT`)**:
   - Headers: `Filename`, `Title` (`"Image Handoff"` or `"File Handoff"`), `Message` (stringified JSON `{"type":..., "payload":..., "sender":...}`).
   - Raw bytes in HTTP body; `ntfy.sh` emits `attachment: { name, type, url }` on inbound poll/SSE/NDJSON lines.

### Device Sender Identification (Echo Prevention)
- **Desktop**: `read_or_create_device_id()` in `src-tauri/src/lib.rs` persists `pc_<16 hex>` to `app_data_dir()/device_id.txt`. `handle_inbound_line` drops matching `sender` (and also keeps `remove_outbound_if_present` fallback).
- **Mobile**: `HoffDeviceId.kt` computes `"mob_" + sha256(ANDROID_ID + ":" + packageName).take(8 bytes hex)` identically across the UI process, `HoffShareActivity`, and `:sync` `HoffSyncService`. On iOS/fallback, `nativeSync.ts` persists `"mob_..."` in `AsyncStorage` (`hoff.deviceId.v1`).
  - `HoffSyncService.kt`, `notifications.ts` background task, and `App.tsx` ignore alerts/notifications for messages whose `sender` equals the device's own ID.
  - `App.tsx` tags matching items `fromSelf: true` so the mobile feed shows `SENT · <KIND>` cleanly.

### Security Guardrails Already Enforced
- Both Rust (`is_safe_http_url`) and TS/Kotlin strictly accept only `http:` / `https:` URLs with a non-empty host; `javascript:`, `file:`, `data:`, etc. are dropped.
- Control characters (`< 32` except `\t`, `\r`, `\n`, and `127`) are stripped; payloads are bounded (`8192` chars).
- Header filenames strip `\r`/`\n` and unsafe characters (`sanitize_header_filename`).
- LAN file beams require constant-time verification of a 128-bit random URL path token (`constant_time_eq`) and serve with `X-Content-Type-Options: nosniff` + `Content-Disposition: attachment`.

---

## 4. Key Implementation Details & Resolved Bugs

### Desktop (`src-tauri` & Webview)
1. **Single-instance enforcement (`lib.rs`)**:
   - Uses Win32 `CreateMutexW("Local\\hoff.desktop.singleton.v1")`.
   - Primary instance creates a hidden `STATIC` window (`"hoff_singleton_ipc_v1"`) running a `GetMessageW` loop for `WM_ACTIVATE_INSTANCE` (`0x8000 + 42`), which calls `show_dashboard`.
   - Secondary launches detect `ERROR_ALREADY_EXISTS`, call `AllowSetForegroundWindow(ASFW_ANY)` + `PostMessageW(..., WM_ACTIVATE_INSTANCE, 0, 0)`, and exit immediately.
2. **Meet-safe global shortcuts (`lib.rs`, `dashboard.html`, `src/dashboard.ts`)**:
   - `send_clipboard` default changed from `ctrl+shift+h` to `ctrl+alt+b`; presets: `ctrl+alt+b`, `ctrl+alt+v`, `ctrl+shift+y`, `ctrl+shift+j` (persisted in `shortcut.txt`, hot-swapped live via `set_clipboard_shortcut`).
   - Quick Send composer summon changed to `ctrl+alt+space`.
3. **NDJSON streaming & dashboard sync (`clipboard.rs`, `lib.rs`, `src/dashboard.ts`)**:
   - `DaemonState` builds `reqwest::Client` with `.http1_only()` and `.tcp_keepalive(30s)` because `ntfy.sh/json` streams chunked `application/x-ndjson` with `Connection: close`.
   - `spawn_ntfy_receiver` starts with `?since=30s`, updates `last_event_time` from events/keepalives, reconnects with `?since={last_event_time - 2}`, wraps `send()` in a `12s` timeout and `resp.chunk()` in a `90s` timeout, and emits `hoff://status` (`receiveConnected`).
   - `auto_copy_inbound` defaults to `true`, and `youtube_enabled`, `receive_enabled`, `auto_copy_inbound` persist to `youtube.txt`, `receive.txt`, `autocopy.txt`.
   - `show_dashboard` emits `hoff://refresh`; `dashboard.ts` also refreshes snapshot on `focus` / `visibilitychange`.
   - History rows include `actionUrl` and an `Open ↗` / `Open ↓` button invoking `open_external_url` (`ShellExecuteW`).

### Mobile & Native Android (`mobile/plugins/withHoffSyncService.js`)
1. **Dedicated `:sync` Foreground Service (`HoffSyncService.kt`)**:
   - Runs in `android:process=":sync"` with `android:stopWithTask="false"` and `android:foregroundServiceType="remoteMessaging"` (`FOREGROUND_SERVICE_REMOTE_MESSAGING`) so swiping `hoff` from Recents leaves background sync alive and avoids Android 15's 6-hour `dataSync` timeout.
   - Connects to `https://ntfy.sh/<topic>/sse`, persists up to 200 `seenIds` + `lastEventTimeSec` atomically in `filesDir/hoff_seen_state.json` (starting fresh installs with `?since=now` to avoid replaying old messages), and skips restarting the SSE thread when `onStartCommand` runs with the same topic and a live worker.
   - Determines foreground state directly via `PowerManager.isInteractive` + `ActivityManager.runningAppProcesses` (`packageName` with `IMPORTANCE_FOREGROUND`), preventing stuck foreground flags after task dismissal or screen lock.
   - Posts `IMPORTANCE_HIGH` `BigTextStyle` notifications with **`Copy` / `Copy Link`** (`HoffActionReceiver`, silent clipboard copy + cancel + Toast) and **`Open` / `Open YouTube` / `Download`** (`Intent.ACTION_VIEW`), acquiring a brief 5s `PARTIAL_WAKE_LOCK` during dispatch.
2. **RN 0.88.1 Bridgeless compatibility (`HoffSyncPackage.kt`)**:
   - Extends `BaseReactPackage` + implements `getModule` and `getReactModuleInfoProvider()` instead of deprecated `ReactPackage.createNativeModules`.
3. **Android Share Sheet (`HoffShareActivity.kt`)**:
   - Exported translucent activity (`excludeFromRecents="true"`, `noHistory="true"`) registered for `ACTION_SEND` (`text/plain`, `image/*`, `*/*`) and `ACTION_SEND_MULTIPLE` (`image/*`, `*/*`).
   - Reads the active topic from `hoff_ui_prefs` (kept synced by `HoffSyncModule.startSync` and `saveTopic`).
   - For text/links: handles Android `"Subject\nhttps://..."` formatting, classifies `youtube_handoff` / `url_handoff` / `text_handoff`, posts in a worker thread with `HoffDeviceId`.
   - For streams: queries `OpenableColumns.DISPLAY_NAME`, copies bytes (<= 14 MB) into `cacheDir` *before* calling `finish()` so `FLAG_GRANT_READ_URI_PERMISSION` isn't revoked mid-upload, uploads via `PUT`, deletes temp file, and shows `applicationContext` Toast feedback.
4. **Onboarding & Status Diagnostics (`OnboardingFlow.tsx`, `App.tsx`)**:
   - 4th onboarding step prompts for `POST_NOTIFICATIONS` and Android `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, re-checking on `AppState` resume.
   - Main screen shows `LIVE` / `SYNCING` / `IDLE` pill and a clickable amber alert bar when notifications, service, or battery exemption need attention.

---

## 5. Toolchain, Build Commands & Known Gotchas

### Environment (Windows)
For Rust/Tauri commands, prepend MinGW, Node, and Cargo to `PATH`:
```powershell
$env:PATH = "C:\Program Files\nodejs;$env:LOCALAPPDATA\winlibs\mingw64\bin;$env:USERPROFILE\.cargo\bin;" + $env:PATH
```
Installed toolchain observed: Rust `stable-x86_64-pc-windows-gnu`, WinLibs MinGW-w64 (`16.2.0` ld), Node.js.

### Desktop Verification & Build
```powershell
Stop-Process -Name "hoff" -Force -ErrorAction SilentlyContinue
Set-Location "C:\Users\que\projects\hoff\src-tauri"
cargo test

Set-Location "C:\Users\que\projects\hoff"
npm run tauri build -- --no-bundle
```
- Built executable: `C:\Users\que\projects\hoff\src-tauri\target\release\hoff.exe`
- **CRITICAL GOTCHA (MinGW)**: Do NOT add `tauri-plugin-dialog` (`rfd`) — it previously pulled/downgraded `tauri` in `Cargo.lock` and caused `STATUS_ENTRYPOINT_NOT_FOUND` on test executables under `x86_64-w64-mingw32`. File picking uses Win32 `GetOpenFileNameW` directly in `src-tauri/src/lib.rs`.
- Minor non-blocking warning: `.rsrc merge failure: multiple non-default manifests` from MinGW `ld.exe` on `hoff` tests/builds.

### Mobile Verification & Build
```powershell
Set-Location "C:\Users\que\projects\hoff\mobile"
npm test
npx tsc --noEmit
npx --yes expo-doctor
npx expo prebuild --platform android --clean --no-install
# Clean generated native dir after inspection so project stays clean managed Expo:
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "android", ".expo-verify-dist"
npx expo export --platform ios --platform android --output-dir .expo-verify-dist
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ".expo-verify-dist"
# Queue cloud APK:
npx --yes eas-cli build -p android --profile preview --non-interactive --no-wait
```
- **CRITICAL GOTCHA (Android Release Crash)**: Keep `enableMinifyInReleaseBuilds: false` and `enableShrinkResourcesInReleaseBuilds: false` in `mobile/app.json`. Enabling R8/resource shrinking previously stripped `expo.modules.**` classes and `@drawable/notification_icon`, crashing the APK immediately on launch. `buildArchs: ["arm64-v8a"]` already keeps APK size small safely.
- **`expo-notifications` Category IDs**: Do NOT use `:` or `-` in category identifiers (`HOFF_LINK`, `HOFF_TEXT`, `HOFF_FILE`).
- **Node test warning**: `npm test` passes `4/4` tests cleanly; emits a harmless `MODULE_TYPELESS_PACKAGE_JSON` warning because `mobile/package.json` omits `"type": "module"` for Expo/Metro compatibility.

---

## 6. Known Limitations & Next Opportunities

1. **iOS parity**: Persistent zero-latency background notifications (`HoffSyncService`) and native Share Sheet (`HoffShareActivity`) are Android-only right now. Full iOS equivalents require Apple signing/Xcode + APNs push relay and a separate iOS Share Extension target.
2. **Custom topic on Desktop**: Mobile lets users edit the `ntfy.sh` topic during onboarding (`AsyncStorage` + `hoff_ui_prefs`), whereas Desktop still hardcodes `NTFY_TOPIC = "hoff_dev_sandbox_99"` in `src-tauri/src/clipboard.rs`. Exposing topic configuration on desktop (using the same `app_data_dir()` pattern as `shortcut.txt`) would unlock private pairing.
3. **Public relay privacy**: Currently `ntfy.sh/hoff_dev_sandbox_99` is an unauthenticated public `ntfy.sh` topic (`GET/POST/PUT` visible to anyone knowing the topic name). Adding custom topic generation + optional E2E encryption or private relay auth would harden privacy.
4. **Desktop inbound attachment actions**: Desktop now parses `attachment.url` into `actionUrl` with `Open ↓` in `dashboard.ts`, rather than auto-downloading inbound mobile files/screenshots directly to `Downloads`.
5. **FCM Push Migration (deferred)**: When ready to remove Android's persistent `"hoff background sync"` ongoing foreground notification completely, replace `HoffSyncService`'s SSE socket with a tiny REST relay + Firebase Cloud Messaging (`google-services.json` + FCM push handler).
