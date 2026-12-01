/**
 * Tauri IPC, or a demo backend when the page is opened in a plain browser (design previews:
 * `npm run build` then `scripts/shot.sh dashboard.html out.png`). Query params for previews:
 * `?onboarding=1` shows first-run, `?view=actions|activity` opens a tab, `?unlinked=1` drops the phone.
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const params = new URLSearchParams(typeof location !== "undefined" ? location.search : "");
const now = Date.now();

const DEMO_HISTORY = [
  { kind: "url_handoff", payload: "https://thisisask.com/", timestampMs: now - 40_000, direction: "inbound", actionUrl: "https://thisisask.com/" },
  { kind: "image_handoff", payload: "IMG_2041.jpg (2.4 MB)", timestampMs: now - 6 * 60_000, direction: "inbound", actionPath: "C:/Users/demo/Downloads/hoff/IMG_2041.jpg" },
  { kind: "text_handoff", payload: "Your verification code is 482 913", timestampMs: now - 23 * 60_000, direction: "inbound" },
  { kind: "youtube_handoff", payload: "https://youtu.be/dQw4w9WgXcQ", timestampMs: now - 52 * 60_000, direction: "outbound", actionUrl: "https://youtu.be/dQw4w9WgXcQ" },
  { kind: "file_handoff", payload: "Q4 deck.pdf (8.1 MB)", timestampMs: now - 3 * 3_600_000, direction: "outbound" },
];

const DEMO_QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/>' +
  Array.from({ length: 140 }, (_, i) => {
    const x = (i * 7 + (i >> 3)) % 29;
    const y = (i * 11 + (i >> 2)) % 29;
    return `<rect x="${x}" y="${y}" width="1" height="1"/>`;
  }).join("") +
  "</svg>";

function demo(cmd: string): unknown {
  switch (cmd) {
    case "get_dashboard_state":
      return {
        firstRun: params.has("onboarding"),
        youtubeEnabled: true,
        receiveEnabled: true,
        receiveConnected: true,
        autoCopyInbound: true,
        theme: params.get("theme") ?? "aurora",
        clipboardShortcut: "ctrl+alt+b",
        pairedDeviceName: "DESKTOP-DEMO",
        lanAddress: params.has("lan") ? "192.168.1.20:47812" : null,
        lanEnabled: params.has("lan"),
        linkedPeer: params.has("unlinked") ? null : { name: "Google Pixel 8", lastSeenMs: now - 90_000 },
        networkPublic: params.has("public"),
        history: DEMO_HISTORY,
      };
    case "get_pairing":
    case "reset_pairing":
      return {
        uri: "hoff://pair?v=1&t=hoff_demo&k=demo",
        qrSvg: DEMO_QR,
        deviceName: "DESKTOP-DEMO",
        server: params.has("own") ? "https://hoff.example.com" : "https://ntfy.sh",
        customServer: params.has("own"),
        hasToken: params.has("own"),
        relayLimit: params.has("own") ? 99 * 1024 ** 2 : 2 * 1024 ** 2,
        relayRetentionSecs: params.has("own") ? 6 * 3600 : 3 * 3600,
      };
    case "send_manual_handoff":
      return "text_handoff";
    case "send_clipboard_handoff":
      return "url_handoff";
    case "pick_and_send_file":
      return "notes.pdf (120 KB)";
    case "set_clipboard_shortcut":
      return "ctrl+alt+b";
    default:
      return null;
  }
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) return tauriInvoke<T>(cmd, args);
  return demo(cmd) as T;
}

export async function listen<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  if (isTauri) return tauriListen<T>(event, handler);
  return () => {};
}

/** Initial tab for previews (`?view=`). */
export const previewView = params.get("view");
