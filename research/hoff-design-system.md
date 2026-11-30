# `hoff` Design System & Onboarding Specification

Synthesizing **Ask** (warm obsidian palette, Geist typography, structured action cards), **Orbit** (quiet GPUI minimalism, atmospheric 150deg Space themes), **Arc** (multi-step interactive onboarding, Command Bar), and **Zen** (composited GPU motion, frictionless floating overlays).

## 1. Visual Tokens
- **Fonts (100% locally bundled via `@fontsource`):**
  - Primary UI (`--font-sans`): **Geist** (`@fontsource/geist` / `@fontsource/inter` fallback) — used for all headings, onboarding narrative, action titles, buttons, and descriptions.
  - Technical Mono (`--font-mono`): **JetBrains Mono** — used *only* for URLs, `ntfy.sh` topic paths, timestamps, keyboard shortcuts (`Ctrl+K`, `⏎`), and compact `[ YOUTUBE ]` pill tag.
- **Color Palette (Warm Obsidian + Alabaster):**
  - Base Paper: `#0a0a09`
  - Card Surface: `#121210` / `#161614`
  - Raised Hover: `#1d1c1a`
  - Primary Ink: `#edebe5`
  - Secondary Ink: `#a3a199`
  - Muted / Tertiary Ink: `#6e6c65`
  - Hairline Stroke: `#262521` / `rgba(237, 235, 229, 0.09)`
  - Accents: Sage `#c3ceb2`, Dusk Indigo `#a8b4f5`, Warm Amber `#e2c98f`
- **Space Atmosphere Presets (Arc + Orbit inspired, persisted locally):**
  1. `Obsidian` (`#1d1c1a` -> `#0a0a09`) — pure minimal editorial monochrome
  2. `Aurora` (`#154c3a` -> `#102637`) — deep northern emerald-slate glow
  3. `Dusk` (`#2c1f3d` -> `#121216`) — Ask-inspired twilight indigo
  4. `Sunset` (`#682e0d` -> `#400d1e`) — warm Orbit ember gradient
- **Motion Curves:**
  - Enter / Pill drop: `cubic-bezier(0.16, 1, 0.3, 1)` (`500ms`)
  - View transitions: `cubic-bezier(0.32, 0.72, 0, 1)` (`320ms`)

## 2. Multi-Step First-Run Onboarding (4 Focused Steps)
Instead of a cramped welcome banner inside a settings list, first launch opens a dedicated, airy **`540×460`** onboarding stage with smooth horizontal step transitions and a subtle progress indicator:
1. **Step 1 — Meet `hoff`:** Atmospheric hero with the monochrome ring mark, crisp display typography (*"Instant handoff, zero friction."*), and one-line explanation of clipboard-to-device sync.
2. **Step 2 — Choose Atmosphere:** Interactive Space theme swatches (`Obsidian`, `Aurora`, `Dusk`, `Sunset`) that immediately re-tint the window's ambient backdrop and subtle top-pill accent in real time.
3. **Step 3 — Live Handoff Demo ("Feel it work"):** An interactive *"Fire a live handoff"* button (or copy-a-link prompt) right inside onboarding. Clicking it sends a real payload to `ntfy.sh/hoff_dev_sandbox_99` and drops the **top-center glass pill** live at `y=0`, unlocking a crisp *"Saw it — continue"* confirmation.
4. **Step 4 — Ready in Your Tray:** Explains where `hoff` lives (system tray icon + `Ctrl+K` quick actions when open), with a primary `"Enter hoff"` button (`⏎`) that transitions into the main Workspace view.

## 3. Main App Workspace (Post-Onboarding)
- **Clean Two-Zone Layout (Sidebar-lite + Canvas, Orbit/Ask style):**
  - Left subtle status & nav rail (or clean header tabs: `Overview`, `Actions`, `Activity`) — compact, calm, zero visual noise.
  - **Command / Quick-Action Bar (`Ctrl+K` / `/`)** at the top of the workspace to filter or trigger actions instantly by keyboard!
  - **Structured Action Cards (Ask style):**
    - *YouTube Handoff* (active toggle + supported URL formats + live status dot)
    - *Send Custom / Test Handoff* (instant trigger + live pill preview)
    - *Relay Channel* (`ntfy.sh/hoff_dev_sandbox_99` with one-click copy & replay onboarding trigger so the user can re-run onboarding anytime!)
    - *Upcoming Triggers* (muted preview of future modules: Articles, Deep Links, Clipboard Files).

## 4. Top-Center Handoff Pill (`400×60` at `y=0`)
- Refined with Ask's warm obsidian glass (`#0a0a09` @ 82% opacity), `1px` specular inner rim (`rgba(237, 235, 229, 0.12)`), soft top-sheen, subtle pulsing status dot matching the chosen Atmosphere accent, crisp `[ YOUTUBE ]` tag (`Geist Mono` / `JetBrains Mono`), and clean sans/mono truncated link (`youtube.com/watch?v=...`).
