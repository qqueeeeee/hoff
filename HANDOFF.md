# hoff — Engineering & Agent Handoff

Last updated: `2026-12-01`  
Workspace: `C:\Users\que\projects\hoff`  
Relay: any ntfy server — `ntfy.sh` by default, or the user's own (`server/`); per-pairing random topic,
**end-to-end encrypted** (`hoff1` protocol, see `protocol/PROTOCOL.md`). Wi-Fi direct is opt-in.
GitHub: https://github.com/qqueeeeee/hoff (public, branch `main`, created 2026-12-01).  
Git: monorepo initialised 2026-11-30 (old `mobile/.git` template repo moved to `..\hoff-mobile-git-backup`).

`hoff` is a cross-device handoff daemon & mobile companion for sharing YouTube links, URLs, text notes, clipboard screenshots/images, and files between a Windows desktop (Tauri v2 + Rust) and mobile (Expo / React Native).

---

## 1. Current State & Active Builds

- **Desktop binary**: Rebuilt release binary at `src-tauri\target\release\hoff.exe` (2026-12-01, commit `4ebeefa`; not running at handoff time).
- **Latest Android preview APK (EAS)** — stale, predates the factory fixes (`since=now` 400, 429 retries); queue a new one: finished build `d4847a10-3620-4a4d-a11d-b15b40e5683b` (step 2: E2E + direct LAN; EAS account `@qqueeeeee`, project ID `d155cc28-4161-44aa-8d0a-d869f54d4dfb`):
  - APK: `https://expo.dev/artifacts/eas/dRrRxAWPzIhw45t0gxOqvvv480mzeeipOwNaLzmdEsE.apk`
  - Dashboard/Logs: `https://expo.dev/accounts/qqueeeeee/projects/hoff/builds/d4847a10-3620-4a4d-a11d-b15b40e5683b`
  - Inspect status/APK URL: `npx --yes eas-cli build:view d4847a10-3620-4a4d-a11d-b15b40e5683b --json` (inside `mobile/`).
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
- `src-tauri/src/lan.rs`: Direct LAN transport (PROTOCOL.md §5). Hand-rolled HTTP/1.1 server on `0.0.0.0:47812` (fallback: any port, max 8 connections, 16 KiB headers, Content-Length required), mDNS advert `hoff-<d>._hoff._tcp.local.` via `mdns-sd`, chunked AES-GCM stream encode/decode, sealed acks, blob table for large PC→phone files (30 min TTL, 16 GETs). Replaces the old unencrypted `file_beam.rs`.
- `src-tauri/tauri.conf.json`: Two hidden-by-default windows (`main` and `dashboard`), strict CSP (`default-src 'self'; ...`).

### Mobile (`C:\Users\que\projects\hoff\mobile`)
- `package.json`: Expo `~58.1.0`, React `19.3.0`, React Native `0.88.1` (New Architecture / Bridgeless active).
- `app.json`: Bundle/package `com.hoff.mobile`, URL scheme `hoff`, `expo-notifications`, `expo-background-task`, `./plugins/withHoffSyncService`, `expo-build-properties` (`arm64-v8a` only, minify/shrink disabled).
- `eas.json`: `preview` profile builds Android `.apk` (`distribution: "internal"`); `production` builds `.aab`.
- `plugins/withHoffSyncService.js`: Expo Config Plugin that copies **`plugins/android/*.kt`** (real Kotlin files, no longer template strings) into the generated project, plus manifest permissions/service/receivers/activity and `MainApplication.kt` registration. Kotlin: `HoffCrypto` (hoff1 seal/open + shared sanitizers/classifier), `HoffPairing`, `HoffLan` (NSD discovery, LAN streams, acks), `HoffRelay` (sends LAN-first with ntfy fallback, feed, downloads, local sent log), `HoffSyncService`, `HoffShareActivity`, `HoffSyncModule` (JS bridge), `HoffActionReceiver`, `HoffBootReceiver`, `HoffDeviceId`, `HoffSyncPackage`.
- `src/protocol.ts`: Pure TS helpers: classification, sanitization, scheme guard, `parsePairingUri`, `parseFeedJson` (validates native feed output), `mergeHandoffItems`.
- `src/relay.ts` (was `ntfy.ts`): thin wrappers over the native bridge — `pollFeed`, `sendTextOrLink`, `sendLocalFile`, `downloadAndOpen`, `decryptPreview`. **The pairing key never enters JS.**
- `src/nativeSync.ts`: JS bridge for `NativeModules.HoffSyncBridge` (pairing, send/feed, service control, status, battery/notification settings). `isRelaySupported` is false on iOS.
- `src/components/PairingPanel.tsx`: QR scanner + paste-code pairing UI (used in onboarding step 3).
- `src/notifications.ts`: `expo-notifications` channel/category setup and iOS-only `HOFF_BACKGROUND_SYNC` registration (explicitly unregisters on Android to avoid WorkManager duplicate notifications).
- `src/components/OnboardingFlow.tsx`: 4-step wizard (`Welcome` → `Atmosphere` → `Relay Channel` → `Instant Alerts` permissions/battery setup).
- `src/components/BigHandoffBanner.tsx`, `DynamicPillToast.tsx`, `ImageLightbox.tsx`.
- `App.tsx`: Main feed, composer (text, paste-and-send, image picker, document picker), background sync status alert banner, notification response handling, and `AppErrorBoundary`.
- `src/__tests__/protocol.test.mts`: Node built-in test runner suite for `protocol.ts`.

*(Note: `web/` contains a static landing/companion Vite project that was not part of the active changes.)*

---

## 3. Protocol (`hoff1`, E2E encrypted) — spec: `protocol/PROTOCOL.md`

- **Pairing**: desktop generates a random topic (`hoff_` + 26 base32 chars) and 256-bit key on first run
  (`app_data_dir()/pairing.json`) and shows `hoff://pair?v=1&t=…&k=…&n=…` as a QR code (onboarding step
  "Pair Your Phone" and Actions → Phone Pairing; "Reset pairing" rotates both). Phone scans it
  (`expo-camera`), pastes it, or opens the `hoff://` deep link; stored natively in `filesDir/hoff_pairing.json`.
  Own relay: the URI adds `&s=<server>&a=<token>` (Actions → Relay server; `set_relay_server` probes the server
  first, keeps topic + key, and the phone must re-scan). Token goes out as `Authorization: Bearer` only to that server.
- **Envelope**: every ntfy message body is `"hoff1." + b64url(nonce ‖ AES-256-GCM(json))` with
  AAD `"hoff1:" + topic`. JSON = `{v, id, from, ts, type, payload, file?}`. No plaintext headers
  (`X-Click`/`Title` removed). Envelopes > 3800 bytes (long text) go as attachments.
- **Attachments (2026-12-01)**: `PUT` the chunked encrypted stream (same format as LAN, §5.3) as `hoff.bin`;
  envelope rides in the `Message` header. Size = whatever the relay allows (read from `GET /v1/account`
  `limits.attachment_file_size`; **ntfy.sh anonymous = 2 MB**, the old code assumed 14 MB, which is why big files
  failed for the user). Both sides check the limit before uploading (a refused upload otherwise blocks forever on
  Android) and say "too big for your relay server (limit X)". Receivers keep only `/file/<name>` from the
  announced URL and fetch it from their own server. Desktop encrypts to / downloads into a temp file, phone
  streams; nothing holds a whole file in memory. Saved to `Downloads\hoff\` / `Downloads/hoff`.
- **Direct LAN (step 2, "Wi-Fi direct", off by default since 2026-12-01)**: separate switch on each device
  (desktop `lan.txt` → `LanHub.enabled`, phone `filesDir/hoff_settings.json`). Off = PC doesn't listen or advertise
  (test profiles still bind for `/debug`, but refuse non-debug requests). Phone finds the PC via mDNS (`hoff-<d>`, `d` = SHA-256 of topic, 8 bytes) and
  pushes sealed envelopes (`POST /hoff1/msg`) and chunked encrypted streams (`POST /hoff1/file`, 1 MiB
  AES-GCM chunks, final flag authenticated) over plain HTTP; the PC answers with a sealed ack, else the
  phone falls back to ntfy. Texts only try the cached PC address (no discovery wait); files discover
  inline. PC → phone files over the relay limit (Wi-Fi direct on): envelope with
  `via:"lan"` + `GET /hoff1/blob/<id>` (encrypted stream, decrypted natively on "Save").
  Android manifest sets `usesCleartextTraffic` (payloads are sealed) and `ACCESS_NETWORK_STATE`.
- **Receiver rules**: drop anything that doesn't decrypt (closes the old clipboard-injection hole),
  echo (`from` == own id), replays (`ts` outside −24 h/+1 h), duplicate `id`s, unsafe URL schemes.
- **Cross-language check**: `protocol/vectors.json` (regenerate with `node protocol/gen-vectors.mjs`) is
  asserted by Rust (`crypto.rs`, `pairing.rs`) and Node/WebCrypto (`mobile/src/__tests__`). Kotlin uses
  stock `javax.crypto` AES/GCM with the same layout.
- **Breaking**: pre-`hoff1` builds can't talk to these builds.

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
- `cargo test`: 27 tests (crypto + LAN vectors from `protocol/vectors.json`, stream truncation/tamper, HTTP head parsing, inbound rules). Step 2 was also checked live with a Node "fake phone" against the running server (garbage/plaintext → 403, 2.5 MiB stream saved byte-exact, retry deduped, tampered stream → 400 with no leftovers) and an mDNS PTR query answering `hoff-<d>`.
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
- **Node test warning**: `npm test` passes `7/7` tests cleanly; emits a harmless `MODULE_TYPELESS_PACKAGE_JSON` warning because `mobile/package.json` omits `"type": "module"` for Expo/Metro compatibility.

### Local test factory (emulator + both apps, no EAS) — set up 2026-11-30
- `scripts/dev-env.sh`: JDK 17 (`C:\Program Files\Microsoft\jdk-17*`), Android SDK at `%LOCALAPPDATA%\Android\Sdk`
  (platform `android-37.0`, build-tools 37, NDK 27.1, CMake 3.22.1 **with ninja 1.12.1 swapped in** — the bundled
  ninja 1.10 can't do long paths; original kept as `ninja-1.10.2.exe.bak`), emulator + `android-36` x86_64 image.
- `scripts/android.sh emulator|build [abi]|install`: AVD `hoff_e2e` (headless, WHPX). Builds run in a robocopy mirror
  at `C:\hb\m` because RN's CMake object paths exceed MAX_PATH from the real checkout (subst/junctions don't help:
  node resolves real paths). Builds use `--no-daemon`; resident Gradle/Kotlin daemons once held ~6 GB.
- Desktop test instance: `CARGO_TARGET_DIR="$PWD/src-tauri/target-e2e" npm run tauri build -- --no-bundle` from the
  repo root (**absolute path**: cargo runs in `src-tauri`, so a relative one lands in `src-tauri/src-tauri/`; the user's
  running `target\release\hoff.exe` is locked). `HOFF_PROFILE=e2e` = own data dir (`profiles\e2e`), own Downloads
  folder (`Downloads\hoff-e2e`), no clipboard/shortcuts, and loopback-only `/debug/*` endpoints (`diag.rs`, `lan.rs`).
- Phone test hooks: `HoffDebugReceiver` (adb-only via the `DUMP` permission): PAIR, SET_PEER, SET_LAN, SEND_TEXT,
  SEND_FILE, FEED, SAVE, STATUS, START_SYNC; each logs one `RESULT <tag>` line under logcat tag `hoff`.
  Desktop: `/debug/set-server` (body `server\ntoken`), `/debug/set-lan` (`1`/`0`).
- `node scripts/e2e.mjs [--only name]`: 22 cases — link check, text/links/long text/files (300 KB, 20 MB) both ways
  over Wi-Fi direct and relay, 40 MB both ways over the relay, 70 MB over the limit → LAN pull, clear "too big"
  error, Wi-Fi direct off → relay, share sheet, Wi-Fi off fallback, reconnect, listener surviving a UI kill.
  Big-file cases need an own server: `HOFF_E2E_SERVER=http://127.0.0.1:2586 HOFF_E2E_TOKEN=tk_…` (the phone gets
  127.0.0.1 swapped for 10.0.2.2). Test server: ntfy 2.38.3 binary in WSL Arch (`~/hoff-ntfy`), run with
  `server/server.yml` rewritten to local paths and a **64M** file limit:
  `wsl -d archlinux -e sh -c 'cd ~/hoff-ntfy && exec ./ntfy_2.38.3_linux_amd64/ntfy serve --config test.yml'`
  (user `hoff`, make a token with `ntfy token add hoff`). Without the env vars it runs on ntfy.sh, skipping 4 cases.
  Emulator reaches the PC at `10.0.2.2`; mDNS discovery and Windows Firewall still need a real-device check.
- Logs: desktop `%APPDATA%\com.hoff.daemon\hoff.log` (rotated at 2 MB; no payloads), phone `adb logcat -s hoff:I`.
- UI previews without Tauri: `npm run build`, then `scripts/shot.sh dashboard.html out.png 640,476 "?view=actions"`
  (`src/bridge.ts` serves demo data; `?onboarding=1`, `?unlinked=1`).

### Bugs the factory found (2026-11-30)
- Phone listener asked ntfy for `since=now` → **HTTP 400**, so the phone never received anything from the PC.
- The in-app feed polled ntfy every 2.6 s; ntfy rate-limits per IP (phone + PC share it) → 429s. The listener now
  keeps a local inbox (`hoff_inbox.json`); the UI polls that and only backfills from ntfy on first load / refresh.
  Relay calls retry on 429 on both sides.
- `expo-blur` renders see-through on Android (feed showed behind the composer); solid dock there now
  (`mobile/src/components/Glass.tsx`: blur on iOS, solid surface on Android, shared by banner/toast/composer).
- Attachment downloads also retry on 429 (the PC was silently dropping phone files under rate limiting).

### Polish after the factory (2026-11-30, late)
- Desktop: link card on the dashboard (phone, last seen, transport); toast pill with direction + kind in mono;
  detects a **Public** Windows network profile (`lan.rs`) — the firewall then blocks Wi-Fi direct — and offers
  "Fix Wi-Fi" on the link card.
- Mobile: Geist / Geist Mono / Instrument Serif fonts (`src/theme.ts`), quiet one-line status banners, header link
  status line (driven by the hello check), pairing copy matching the desktop "Pair" button.

### Two modes + phone settings (2026-12-01, later)
- **Public mode** (ntfy.sh, no setup): text, links, screenshots, files ≤ 2 MB. **Own-server mode**: files up to the
  server's limit. Same code; both apps read `attachment_file_size` + `attachment_expiry_duration` from the server
  (`relay_retention_secs` on desktop, `HoffRelay.relayInfo` cached in `hoff_relay_info.json` on the phone) and show
  them. Retention is a server setting: ntfy's `DELETE /<topic>/<id>` hides the message but **the file stays
  downloadable until it expires** (tested), so the app can't delete files early.
- Phone: `src/components/SettingsSheet.tsx` (relay + mode, Wi-Fi direct switch, re-pair/unpair, background
  checks); header button "Settings" replaces the Wi-Fi chip and "Setup". Sent files report "on <host> for 6 h";
  "too big" errors name the server and suggest Wi-Fi direct / own server. Onboarding pairing step explains both modes.
- Desktop: relay card shows mode + retention, with a link to the self-hosting guide in public mode.
  `SELF_HOST_GUIDE_URL` (dashboard.ts, SettingsSheet.tsx) points at `github.com/qqueeeeee/hoff/blob/main/server/README.md`.
- The user's relay: Oracle box (`ssh server`, ARM64 Ubuntu), `~/hoff-relay` (docker compose, ntfy v2.38.3, 99 MB
  limit because Cloudflare Tunnel caps bodies at 100 MB, `web-root: disable`), public at `https://hoff.sasank.lol` via
  the existing remotely-managed cloudflared tunnel. Token in `~/hoff-relay/.token`.
- e2e relay cases now switch Wi-Fi direct off on the phone: the emulator discovers the PC over mDNS on the real
  LAN, so a dead pinned peer no longer forces the relay. 22/22 against the local test server.

### Own server + big files over the relay (2026-12-01, after `4ebeefa`)
- Relay-first, self-hostable: configurable server + token in the pairing, streamed attachments of any size the
  server allows, Wi-Fi direct opt-in on both sides, `server/` kit (ntfy `server.yml`, `docker-compose.yml`, README).
- Verified: `cargo test` 29/29, mobile `npm test` 7/7, tsc clean, e2e **22/22** against a local ntfy (64 MB limit)
  and 18 + 4 skipped on ntfy.sh. Fixed while testing: Android upload of an over-limit file blocked forever
  (the server stops reading) → limit pre-check.

### Verification run 2026-12-01 (at `4ebeefa`)
- `cargo test` 27/27, mobile `npm test` 7/7, `tsc --noEmit` clean (desktop + mobile).
- Fresh e2e desktop build + fresh local x86_64 APK on the emulator: `node scripts/e2e.mjs` **17/17 passed**.
- Rebuilt `src-tauri\target\release\hoff.exe` (2026-12-01 07:26) from the same commit.
- **Not done yet**: a new EAS APK (the latest one, `d4847a10`, predates the factory fixes) and the real-phone
  check of mDNS discovery + Windows Firewall.

---

## 6. Known Limitations & Next Opportunities

1. **iOS parity**: Persistent zero-latency background notifications (`HoffSyncService`) and native Share Sheet (`HoffShareActivity`) are Android-only right now. Full iOS equivalents require Apple signing/Xcode + APNs push relay and a separate iOS Share Extension target.
2. **Roadmap (revised 2026-12-01)**: ✅ step 1 pairing + E2E. ✅ step 2 direct LAN (now opt-in). ✅ step 3 became
   "self-hostable relay" instead of own relay + FCM: any ntfy server, configurable in the pairing. FCM is dropped for
   now (doesn't fit self-hosting, blocks F-Droid); the foreground service stays. Next, per the launch plan: run a
   hosted default ntfy (small VPS, ~100 MB cap), v0.1 release (signed Windows installer/winget, APK on GitHub
   Releases + Obtainium/F-Droid, landing page in `web/`, license), Show HN / r/selfhosted; then (4) one Rust core
   (UniFFI) → iOS + macOS. Consider a more searchable name before launch.
3. **Remaining metadata leak**: the relay sees timing, sizes and IPs; on the LAN (Wi-Fi direct on), others can see a hoff PC exists (mDNS) plus transfer timing/sizes. Windows Firewall must allow `hoff.exe` on private networks or LAN silently falls back to the relay.
6. **Changing the server needs a re-scan.** Could be pushed to the phone as a sealed "relay changed" envelope over the old server instead.
4. **iOS**: send/receive is dark until iOS gets a crypto implementation (WebCrypto vectors test in `mobile/src/__tests__` is the reference).
5. **FCM Push Migration (deferred)**: When ready to remove Android's persistent `"hoff background sync"` ongoing foreground notification completely, replace `HoffSyncService`'s SSE socket with a tiny REST relay + Firebase Cloud Messaging (`google-services.json` + FCM push handler).
