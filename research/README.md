# Design Research: Next-Gen Browser & Utility UI (`Arc`, `Zen`, `Ask`, `Orbit`)

This folder captures a deep-dive teardown of four benchmark desktop interfaces — **Arc**, **Zen**, **Ask (`thisisask.com`)**, and **Orbit (`browsewithorbit.com`)** — and translates their exact visual tokens, motion curves, and onboarding craft into **hoff**.

## Index
1. [Arc & Zen Browser Teardown](./arc-and-zen.md) — Spatial scenery, multi-step onboarding, Command Bar (`⌘T`), Compact Mode, Peek/Glance overlays, and motion caveats.
2. [Ask & Orbit Browser Teardown](./ask-and-orbit.md) — Live CSS design tokens, warm vs. graphite dark palettes, Geist/Inter + Mono typography pairing, cubic-bezier curves, approval cards, and GPUI-native minimalism.
3. [hoff Design System & Onboarding Spec](./hoff-design-system.md) — Concrete token system, multi-step onboarding flow, Command/Actions hub, and floating handoff pill specification.

## Core Takeaways That Elevate `hoff`
1. **Never use monospace for everything.** Ask (`Geist` + `Geist Mono`) and Orbit (`Inter` + native sans) use crisp geometric sans-serif with tight negative tracking (`-0.02em` to `-0.03em`) for all headlines, body copy, and controls. Monospace is reserved strictly for URLs, keyboard hints (`⏎`, `Ctrl+K`), timestamps, and topic IDs.
2. **Warm / layered dark materiality beats raw `#09090b` + white boxes.** Instead of harsh `#FFFFFF` on flat dark grey, Ask pairs `--paper: #0a0a09` with warm alabaster `--ink: #edebe5`, hairline borders (`#262521` / `rgba(255,255,255,0.08)`), and Orbit's `150deg` atmospheric gradients (`aurora`, `sunset`, `graphite`) that give the window emotional warmth.
3. **Onboarding must be an interactive experience, not a banner inside a settings form.** Borrowed from Arc's famous multi-step "Meet Arc" flow:
   - **Step 1 — Arrival:** Editorial welcome, zero clutter, clear promise.
   - **Step 2 — Atmosphere (Arc/Orbit Theme Picker):** Pick your Space tint (`Aurora`, `Dusk`, `Graphite`) with real-time live preview across the entire window + pill.
   - **Step 3 — Live Magic ("Try it now"):** Instead of passive instructions, let the user trigger an actual handoff or copy a sample link and *watch the top-center pill drop down live* before finishing onboarding.
   - **Step 4 — Quiet Residence:** Hand off cleanly to the system tray with clear keyboard/tray cues.
4. **Progressive disclosure & command-first ergonomics.** Once onboarded, the main window acts as a calm **Actions & Activity Workspace** (inspired by Ask's structured action cards and Orbit's Command Bar) — never a wall of `[ BRACKET ]` developer headers.
