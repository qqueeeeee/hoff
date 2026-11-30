#!/usr/bin/env bash
# Screenshots a built desktop page (dist/) in headless Chrome with a throwaway profile.
#   scripts/shot.sh dashboard.html out.png [WxH] [query]
# The page runs without Tauri, so src/dashboard.ts falls back to its demo snapshot.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PAGE="${1:-dashboard.html}"; OUT="$2"; SIZE="${3:-640,476}"; QUERY="${4:-}"
CHROME="/c/Program Files/Google/Chrome/Application/chrome.exe"
PROFILE="$(mktemp -d)"
cd "$ROOT/dist"
"/c/Program Files/nodejs/npx.cmd" --yes http-server -p 4173 -s -c-1 >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; taskkill //F //T //PID $SERVER >/dev/null 2>&1 || true; rm -rf "$PROFILE"' EXIT
for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:4173/$PAGE" && break; sleep 0.25; done
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
  --user-data-dir="$(cygpath -w "$PROFILE")" --window-size="$SIZE" --virtual-time-budget=8000 --run-all-compositor-stages-before-draw \
  --screenshot="$(cygpath -w "$OUT")" "http://127.0.0.1:4173/$PAGE$QUERY" >/dev/null 2>&1
ls -la "$OUT"
