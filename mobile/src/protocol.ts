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
  title?: string;
  timestampSec: number;
  attachmentUrl?: string;
  attachmentName?: string;
  sender?: string;
  fromSelf?: boolean;
}

export function isOwnSender(
  item: Pick<MobileHandoffItem, "sender">,
  deviceId?: string | null,
): boolean {
  return Boolean(deviceId && item.sender && item.sender === deviceId);
}

export const DEFAULT_NTFY_TOPIC = "hoff_dev_sandbox_99";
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

interface RawNtfyMessage {
  id?: string;
  time?: number;
  event?: string;
  title?: string;
  message?: string;
  attachment?: {
    name?: string;
    url?: string;
    type?: string;
  };
}

export function parseNtfyLine(line: string): MobileHandoffItem | null {
  if (!line.trim()) return null;
  let parsed: RawNtfyMessage;
  try {
    parsed = JSON.parse(line) as RawNtfyMessage;
  } catch {
    return null;
  }

  if (parsed.event !== "message" || !parsed.id) return null;

  const timestampSec = parsed.time ?? Math.floor(Date.now() / 1000);
  const rawMessage = parsed.message ?? "";
  const safeAttachmentUrl =
    parsed.attachment?.url && isSafeHttpUrl(parsed.attachment.url)
      ? parsed.attachment.url
      : undefined;

  try {
    const inner = JSON.parse(rawMessage) as {
      type?: string;
      payload?: string;
      sender?: string;
    };
    if (
      inner &&
      typeof inner.payload === "string" &&
      (inner.type === "youtube_handoff" ||
        inner.type === "url_handoff" ||
        inner.type === "text_handoff" ||
        inner.type === "image_handoff" ||
        inner.type === "file_handoff")
    ) {
      const cleanedPayload = sanitizeInboundText(inner.payload);
      if (!cleanedPayload) return null;

      if (
        (inner.type === "youtube_handoff" || inner.type === "url_handoff") &&
        !isSafeHttpUrl(cleanedPayload)
      ) {
        return null;
      }

      const attachmentUrl =
        safeAttachmentUrl ??
        (inner.type === "file_handoff" && isSafeHttpUrl(cleanedPayload)
          ? cleanedPayload
          : undefined);
      const attachmentName =
        parsed.attachment?.name ??
        (attachmentUrl
          ? decodeURIComponent(
              attachmentUrl.split("/").pop()?.split("?")[0] || "handoff.bin",
            )
          : undefined);

      const cleanedSender =
        typeof inner.sender === "string" && inner.sender.trim()
          ? inner.sender.trim()
          : undefined;

      return {
        id: parsed.id,
        kind: inner.type,
        payload:
          inner.type === "file_handoff" && parsed.title
            ? sanitizeInboundText(parsed.title.replace(/^File Handoff · /, ""))
            : cleanedPayload,
        title: parsed.title ? sanitizeInboundText(parsed.title) : undefined,
        timestampSec,
        attachmentUrl,
        attachmentName,
        sender: cleanedSender,
      };
    }
  } catch {
    // Plain message fallback
  }

  if (safeAttachmentUrl) {
    const isImage = parsed.attachment?.type?.startsWith("image/") ?? false;
    return {
      id: parsed.id,
      kind: isImage ? "image_handoff" : "file_handoff",
      payload: sanitizeInboundText(
        parsed.attachment?.name ?? (isImage ? "Image handoff" : "File handoff"),
      ),
      timestampSec,
      attachmentUrl: safeAttachmentUrl,
      attachmentName: parsed.attachment?.name,
    };
  }

  const classified = classifyTextInput(rawMessage);
  if (!classified) return null;

  return {
    id: parsed.id,
    kind: classified.kind,
    payload: classified.payload,
    timestampSec,
  };
}

export function mergeHandoffItems(
  existing: MobileHandoffItem[],
  incoming: MobileHandoffItem[],
): MobileHandoffItem[] {
  const byId = new Map<string, MobileHandoffItem>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return Array.from(byId.values())
    .sort((a, b) => b.timestampSec - a.timestampSec)
    .slice(0, MAX_FEED_ITEMS);
}
