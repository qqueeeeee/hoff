# Reference aesthetic: askbrowser (thisisask.com) + Orbit (browsewithorbit.com)

Pulled from their live CSS on 2026-11-30. The user's taste: "how random solo devs make cool macOS apps".

## askbrowser
- Paper `#0a0a09`, ink `#edebe5`, ink-2 `#d4d2cb`; text tiers `#a3a199` / `#858379` / `#6e6c65`; faint `#4a4943`.
- Hairlines, not borders: `box-shadow: inset 0 0 0 1px var(--line)` with line `#262521`, `#2e2d29`, `#33322d`.
- Soft pastel accents: green `#c3ceb2`, amber `#e2c98f`, blue `#a8b4f5`, red `#e8a898`.
- Type: Geist + Geist Mono (metadata, keys). Italic captions as accents.
- Radii: 4/6/8/12 for controls, 20 for windows. Lifted window: `inset 0 0 0 1px #2a2925, 0 18px 40px #0009`.
- Motion: enter `cubic-bezier(.16,1,.3,1)`, move `cubic-bezier(.65,0,.35,1)`, exit `cubic-bezier(.4,0,1,1)`.
- Glass: `backdrop-filter: blur(16px)`. Optional grain/dither texture.

## Orbit
- bg `#0d0d0d`, card `#141414`, raised `#1c1c1c`, fg `#f2f2f2`, muted `#a0a0a0`, faint `#6e6e6e`,
  line `#272727`, line-strong `#3c3c3c`.
- Glass `#ffffff0f` (hover `#ffffff1a`), stroke `#ffffff21`, blur `22px saturate(1.2)`.
- Gradients: frame `linear-gradient(150deg,#2e2e2e,#1f1f1f)`, graphite `(150deg,#2b2b2b,#181818)`,
  aurora `(150deg,#154c3a,#102637)`.
- Type: Inter + Geist Serif (`--serif`) for display accents. Radii 8–14. Ease `cubic-bezier(.32,.72,0,1)`.
- Data shown as ranked rows with bold tabular values ("0.21 s", "464 MB").

## Shared rules for hoff
1. The real UI is the illustration: small windows, hairline frames, one status line.
2. One quiet accent per screen; pastel state colors (green = linked, amber = relay only, red = broken).
3. Sans for UI, mono for metadata (sizes, ids, transport), serif italic for one display line at most.
4. Hairline insets instead of borders; depth from one soft shadow, not many.
5. Dense inside cards (12–16px), generous between sections.
6. Motion is short and springy (enter .16,1,.3,1); nothing loops except a live-status pulse.
