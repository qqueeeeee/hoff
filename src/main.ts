import "./style.css";
import { invoke, isTauri, listen } from "./bridge";
import { resolveTheme } from "./theme";

interface HandoffPayload {
  type: string;
  payload: string;
  tag?: string;
}

interface SnapshotTheme {
  theme?: string;
}

const HANDOFF_EVENT = "hoff://handoff";
const THEME_EVENT = "hoff://theme";
const DISPLAY_DURATION_MS = 3000;

const pillEl = document.getElementById("handoff-pill");
const dotEl = document.getElementById("handoff-dot");
const tagEl = document.getElementById("handoff-tag");
const urlEl = document.getElementById("handoff-url");

let hideTimer: number | undefined;

function formatDisplayPayload(payload: HandoffPayload): string {
  if (payload.type === "youtube_handoff" || payload.type === "url_handoff") {
    return payload.payload.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
  }
  return payload.payload.replace(/\s+/g, " ").trim();
}

function applyPillTheme(themeId?: string): void {
  if (!dotEl) return;
  const theme = resolveTheme(themeId);
  dotEl.style.backgroundColor = theme.dot;
  dotEl.style.boxShadow = `0 0 8px ${theme.dot}aa`;
}

/** "IN · LINK" -> "↓ link", "YOUTUBE" -> "↑ youtube": direction arrow + kind, lowercase like a status line. */
function formatTag(tag: string | undefined): string {
  const raw = (tag ?? "YOUTUBE").trim();
  const inbound = raw.startsWith("IN");
  const kind = raw.replace(/^IN\s*·\s*/, "").toLowerCase();
  const label = kind === "yt" ? "youtube" : kind === "img" ? "image" : kind;
  if (raw.startsWith("HOFF")) return label;
  return `${inbound ? "↓" : "↑"} ${label}`;
}

function showHandoffToast(payload: HandoffPayload): void {
  if (!pillEl || !urlEl || !tagEl) return;

  tagEl.textContent = formatTag(payload.tag);
  urlEl.textContent = formatDisplayPayload(payload);

  if (hideTimer !== undefined) {
    window.clearTimeout(hideTimer);
    hideTimer = undefined;
  }

  requestAnimationFrame(() => {
    pillEl.classList.remove("-translate-y-full");
    pillEl.classList.add("translate-y-0");
  });

  const duration = payload.tag?.startsWith("IN") ? 4800 : DISPLAY_DURATION_MS;
  hideTimer = window.setTimeout(() => {
    pillEl.classList.remove("translate-y-0");
    pillEl.classList.add("-translate-y-full");
    hideTimer = undefined;
  }, duration);
}

async function bootstrap(): Promise<void> {
  try {
    const snapshot = await invoke<SnapshotTheme>("get_dashboard_state");
    applyPillTheme(snapshot.theme);
  } catch {
    applyPillTheme("aurora");
  }

  await listen<string>(THEME_EVENT, (event) => {
    applyPillTheme(event.payload);
  });

  await listen<HandoffPayload>(HANDOFF_EVENT, (event) => {
    if (!event.payload?.payload) return;
    showHandoffToast(event.payload);
  });
}

void bootstrap().then(() => {
  // Design preview in a plain browser: show a sample toast and keep it up.
  if (!isTauri) {
    showHandoffToast({ type: "url_handoff", payload: "https://thisisask.com/", tag: "IN · LINK" });
    if (hideTimer !== undefined) window.clearTimeout(hideTimer);
  }
});
