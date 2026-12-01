export type HandoffKind =
  | "youtube_handoff"
  | "url_handoff"
  | "text_handoff"
  | "image_handoff"
  | "file_handoff";

export interface MobileHandoffItem {
  id: string;
  kind: HandoffKind;
  payload: string;
  timestampSec: number;
  sender?: string;
  fromSelf?: boolean;
  /** File metadata from the sealed envelope (images / files). */
  fileName?: string;
  fileMime?: string;
  fileSize?: number;
  /** attachment = ntfy blob · lan = large PC file on its LAN server · stream = sent by this phone over LAN. */
  fileVia?: "attachment" | "lan" | "stream";
  /** ntfy URL of the *encrypted* blob. Never render it directly; decrypt natively first. */
  attachmentUrl?: string;
  /** PC LAN server URL for > 14 MB desktop files; serves an encrypted stream, never open it directly. */
  lanUrl?: string;
  /** Envelope JSON handed back to native code to download + decrypt the attachment. */
  envelope?: string;
  /** file:// URI of a locally decrypted image preview, filled in lazily. */
  previewUri?: string;
  /** Received files: saved to Downloads already, or the last attempt failed (native records). */
  downloadState?: "saved" | "failed";
  /** Why the last download failed, in words for the user. */
  downloadError?: string;
}

const MAX_PAYLOAD_CHARS = 8192;
const MAX_FEED_ITEMS = 80;

const YOUTUBE_HOSTS = new Set([
  "youtu.be",
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function sanitizeInboundText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < MAX_PAYLOAD_CHARS; i++) {
    const code = raw.charCodeAt(i);
    const isAllowedControl = code === 9 || code === 10 || code === 13;
    const isUnsafeControl =
      (code < 32 && !isAllowedControl) || code === 127;
    if (!isUnsafeControl) {
      out += raw[i];
    }
  }
  return out.trim();
}

export function classifyTextInput(raw: string): {
  kind: "youtube_handoff" | "url_handoff" | "text_handoff";
  payload: string;
} | null {
  const trimmed = sanitizeInboundText(raw);
  if (!trimmed) return null;

  if (!/\s/.test(trimmed) && isSafeHttpUrl(trimmed)) {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (YOUTUBE_HOSTS.has(host)) {
      const isYt =
        host === "youtu.be"
          ? parsed.pathname.replace(/^\/+|\/+$/g, "").length > 0
          : parsed.pathname === "/watch"
            ? Boolean(parsed.searchParams.get("v")?.trim())
            : ["/shorts/", "/live/", "/embed/", "/v/"].some((p) =>
                parsed.pathname.startsWith(p),
              );
      if (isYt) {
        return { kind: "youtube_handoff", payload: trimmed };
      }
    }
    return { kind: "url_handoff", payload: trimmed };
  }

  return { kind: "text_handoff", payload: trimmed };
}

const TOPIC_RE = /^hoff_[a-z2-7]{26}$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}=?$/;

/**
 * Cheap client-side shape check for a `hoff://pair?...` code (protocol/PROTOCOL.md §1) so the UI
 * can give instant feedback. Native code re-validates and is the authority.
 */
const TOKEN_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Same rules as the desktop/Android: http(s) + host, no query/fragment/userinfo, no trailing slash. */
function normalizeServer(raw: string): string | null {
  const m = /^(https?):\/\/([^/?#@\s]+)(\/[^?#\s]*)?$/i.exec(raw.trim());
  return m ? `${m[1].toLowerCase()}://${m[2]}${(m[3] ?? "").replace(/\/+$/, "")}` : null;
}

export function parsePairingUri(
  raw: string,
): { topic: string; deviceName: string; server: string | null } | null {
  const match = /^hoff:\/\/pair\?(.*)$/.exec(raw.trim());
  if (!match) return null;
  const params = new Map<string, string>();
  for (const part of match[1].split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    try {
      params.set(part.slice(0, eq), decodeURIComponent(part.slice(eq + 1)));
    } catch {
      return null;
    }
  }
  const topic = params.get("t") ?? "";
  const key = params.get("k") ?? "";
  if (params.get("v") !== "1" || !TOPIC_RE.test(topic) || !B64URL_32_RE.test(key)) {
    return null;
  }
  // Own relay: a present but invalid server or token rejects the code (never silently use ntfy.sh).
  const rawServer = params.get("s");
  const server = rawServer === undefined ? null : normalizeServer(rawServer);
  if (rawServer !== undefined && !server) return null;
  const token = params.get("a");
  if (token !== undefined && !TOKEN_RE.test(token)) return null;
  return {
    topic,
    deviceName: sanitizeInboundText(params.get("n") ?? "").slice(0, 64) || "PC",
    server,
  };
}

const KINDS = new Set<string>([
  "youtube_handoff",
  "url_handoff",
  "text_handoff",
  "image_handoff",
  "file_handoff",
]);

/**
 * Validates the JSON the native module returns from `fetchFeed` (decrypted there). Defensive:
 * drops anything malformed and re-applies the URL / control-character rules.
 */
export function parseFeedJson(json: string): MobileHandoffItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const out: MobileHandoffItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id || typeof e.kind !== "string" || !KINDS.has(e.kind)) {
      continue;
    }
    const kind = e.kind as HandoffKind;
    const payload = sanitizeInboundText(typeof e.payload === "string" ? e.payload : "");
    if ((kind === "youtube_handoff" || kind === "url_handoff") && !isSafeHttpUrl(payload)) {
      continue;
    }
    const fileName = str(e.fileName);
    const attachmentUrl = str(e.attachmentUrl);
    const lanUrl = str(e.lanUrl);
    const item: MobileHandoffItem = {
      id: e.id,
      kind,
      payload: payload || (fileName ? sanitizeInboundText(fileName) : ""),
      timestampSec:
        typeof e.timestampSec === "number" ? e.timestampSec : Math.floor(Date.now() / 1000),
      sender: str(e.sender),
      fromSelf: e.fromSelf === true,
      fileName: fileName ? sanitizeInboundText(fileName) : undefined,
      fileMime: str(e.fileMime),
      fileSize: typeof e.fileSize === "number" ? e.fileSize : undefined,
      fileVia:
        e.fileVia === "attachment" || e.fileVia === "lan" || e.fileVia === "stream"
          ? e.fileVia
          : undefined,
      attachmentUrl: attachmentUrl && isSafeHttpUrl(attachmentUrl) ? attachmentUrl : undefined,
      lanUrl: lanUrl && isSafeHttpUrl(lanUrl) ? lanUrl : undefined,
      envelope: str(e.envelope),
      downloadState: e.downloadState === "saved" || e.downloadState === "failed" ? e.downloadState : undefined,
      downloadError: typeof e.downloadError === "string" ? sanitizeInboundText(e.downloadError).slice(0, 200) : undefined,
    };
    if (!item.payload) continue;
    out.push(item);
  }
  return out;
}

export function mergeHandoffItems(
  existing: MobileHandoffItem[],
  incoming: MobileHandoffItem[],
): MobileHandoffItem[] {
  const byId = new Map<string, MobileHandoffItem>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) {
    const prev = byId.get(item.id);
    byId.set(item.id, prev?.previewUri ? { ...item, previewUri: prev.previewUri } : item);
  }
  return Array.from(byId.values())
    .sort((a, b) => b.timestampSec - a.timestampSec)
    .slice(0, MAX_FEED_ITEMS);
}
