# Ask (`thisisask.com`) & Orbit (`browsewithorbit.com`) Teardown

Direct inspection of `thisisask.com` and `browsewithorbit.com` reveals why both apps feel unmistakably "shipped by a cracked desktop startup" rather than generic Tailwind templates.

---

## 1. Ask (`thisisask.com`) — Warm Charcoal, Precision Cards & Human Guardrails

### Architecture & Aesthetic
- Native desktop shell built in **Rust on the GPU**, pairing atmospheric dusk moodiness with razor-sharp structured action cards.
- **Voice:** Calm, direct, human, non-jargony (*"Ask does the work. You make the call."*). No `[ BRACKET_CAPS ]` clutter on user-facing prose.

### Exact Extracted CSS Tokens (`thisisask.com`)
- **Surface & Ink Hierarchy (Warm Charcoal + Alabaster, never harsh `#000`/`#fff`):**
  - `--paper`: `#0a0a09` (warm obsidian base)
  - `--ink`: `#edebe5` (warm off-white primary text)
  - `--ink-2`: `#d4d2cb`
  - `--secondary`: `#a3a199`
  - `--tertiary`: `#858379`
  - `--quaternary`: `#6e6c65`
  - `--faint`: `#4a4943`
- **Hairline Borders:**
  - `--line`: `#262521`
  - `--line-2`: `#2e2d29`
  - `--line-3`: `#33322d`
- **Muted Semantic Accents:**
  - `--green`: `#c3ceb2`
  - `--amber`: `#e2c98f`
  - `--blue`: `#a8b4f5`
  - `--red`: `#e8a898`
- **Typography:**
  - `--font-geist`: `"Geist", "Geist Fallback"` (primary UI, headings, descriptions, buttons)
  - `--font-mono`: `"Geist Mono", "Geist Mono Fallback"` (strictly for URLs, inline code, keycaps like `⏎`, status counts)
- **Motion Curves:**
  - `--ease-enter`: `cubic-bezier(0.16, 1, 0.3, 1)`
  - `--ease-exit`: `cubic-bezier(0.4, 0, 1, 1)`
  - `--ease-move`: `cubic-bezier(0.65, 0, 0.35, 1)`
  - `--resize-ease`: `cubic-bezier(0.22, 1, 0.36, 1)`
- **Card Shadows & Rim Highlights:**
  - `box-shadow: inset 0 0 0 1px #252420, 0 6px 18px #00000059`
  - Elevated modals: `0 30px 70px #000000b3, 0 0 40px #edebe50d`

### Structured Action Card Pattern
Ask renders actions as clean, scannable cards with:
1. Context header (domain/source + subtle status)
2. Plain-English intent statement
3. Compact key-value metadata row
4. Crisp primary pill button (`#edebe5` fill, `#0a0a09` text, subtle `⏎` keycap) alongside secondary ghost action.

---

## 2. Orbit (`browsewithorbit.com`) — "The Fast, Quiet Browser" (Rust + GPUI)

### Architecture & Aesthetic
- Built with **Rust + GPUI** (Zed's GPU-accelerated UI framework): zero bloat, zero startup lag, quiet native feel.
- **No-clutter visual grammar:** Generous spacing, ultra-subtle `rgba(255,255,255,0.09)` borders (`--stroke`), muted tertiary labels, and **Space Gradients** that tint the environment softly without overpowering text legibility.

### Exact Extracted CSS Tokens (`browsewithorbit.com`)
- **Surfaces & Text:**
  - `--bg`: `#0d0d0d`
  - `--card`: `#141414`
  - `--raised`: `#1c1c1c`
  - `--fg`: `#f2f2f2` / `--text`: `#f4f4f4`
  - `--muted`: `#a0a0a0` / `--faint`: `#6e6e6e`
  - `--stroke`: `#ffffff17` / `--m-stroke`: `#ffffff21`
  - `--glass`: `#ffffff0f` / `--glass-hover`: `#ffffff1a`
- **Atmospheric Space Gradients (`150deg`):**
  - `--aurora`: `linear-gradient(150deg, #154c3a, #102637)`
  - `--sunset`: `linear-gradient(150deg, #682e0d, #400d1e)`
  - `--graphite`: `linear-gradient(150deg, #2b2b2b, #181818)`
- **Typography & Motion:**
  - `--sans`: `"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`
  - `--ease`: `cubic-bezier(0.32, 0.72, 0, 1)`
  - Clean pill radii (`999px`) and soft window radii (`16px–22px`).
