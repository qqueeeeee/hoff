# hoff

Instantaneous, cross-device state-sync daemon across **Windows Desktop**, **iOS & Android Mobile**, and **Web**.

## Architecture
- **Desktop (`/` & `src-tauri/`):** Tauri v2 + Rust + Vite + Tailwind CSS v4.
  - Frameless, transparent, click-through `400×60` top-center confirmation pill (`WS_EX_TOOLWINDOW`, `alwaysOnTop`, `skipTaskbar`).
  - System tray + `640×476` Ask/Orbit-inspired workspace with 4-step interactive onboarding, `Ctrl+K` Command Bar, and 4 Atmosphere presets (`Aurora`, `Dusk`, `Sunset`, `Obsidian`).
  - Polls OS clipboard every 1s for YouTube links (`youtube_handoff`), forwards any link/text/PNG screenshot immediately via **`Ctrl+Shift+H`**, summons Quick Send via **`Ctrl+Shift+Space`**, and polls `ntfy.sh` for inbound mobile handoffs.
- **Mobile (`mobile/`):** Expo (React Native) + TypeScript (`iOS` & `Android`, EAS Build ready).
  - Live `ntfy.sh` sync feed, tap-to-open YouTube/URLs, inline screenshot lightbox, Paste & Send dock, Photo/Screenshot picker, and matching onboarding + Atmosphere themes.
- **Landing Page (`web/`):** Vite + TypeScript + Tailwind CSS v4.
  - Atmospheric sky backdrop, interactive dual-device live handoff demo, Ask-style contrast cards, spotlight hover surfaces, and wire protocol showcase.
- **Design Research (`research/`):** Deep-dive teardown of Arc, Zen, Ask (`thisisask.com`), and Orbit (`browsewithorbit.com`).

## Quick Commands
- **Desktop Dev / Build:** `npm run tauri dev` · `npm run tauri build -- --no-bundle` · `cargo test` (in `src-tauri/`)
- **Mobile Dev / Export:** `cd mobile && npx expo start` · `npx eas build --platform all`
- **Web Landing Page:** `cd web && npm run dev` · `npm run build`
