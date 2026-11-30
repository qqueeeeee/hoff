import { requireBridge } from "./nativeSync";
import { type MobileHandoffItem, parseFeedJson } from "./protocol";

export {
  type HandoffKind,
  type MobileHandoffItem,
  classifyTextInput,
  isSafeHttpUrl,
  mergeHandoffItems,
  parsePairingUri,
} from "./protocol";

/**
 * Relay operations. Everything goes through the native module, which seals / opens hoff1
 * envelopes (protocol/PROTOCOL.md) so the pairing key never enters JS.
 */

export async function pollFeed(since: string = "12h"): Promise<MobileHandoffItem[]> {
  const json = await requireBridge().fetchFeed(since);
  return parseFeedJson(json).sort((a, b) => b.timestampSec - a.timestampSec);
}

export async function sendTextOrLink(raw: string): Promise<{
  kind: "youtube_handoff" | "url_handoff" | "text_handoff";
  payload: string;
}> {
  const sent = await requireBridge().sendText(raw);
  return sent as {
    kind: "youtube_handoff" | "url_handoff" | "text_handoff";
    payload: string;
  };
}

export async function sendLocalFile(
  uri: string,
  fileName?: string | null,
  mime?: string | null,
): Promise<string> {
  return requireBridge().sendFile(uri, fileName ?? null, mime ?? null);
}

/** True if the item's file can be fetched + decrypted (ntfy attachment or the PC's LAN server). */
export function isDownloadable(item: MobileHandoffItem): boolean {
  return Boolean(item.envelope && (item.attachmentUrl || item.lanUrl));
}

/**
 * Downloads + decrypts an item's file into Downloads/hoff and opens it. LAN items (large PC files)
 * are pulled straight from the PC and only work on the same Wi-Fi.
 */
export async function downloadAndOpen(item: MobileHandoffItem): Promise<string> {
  if (!item.envelope || !isDownloadable(item)) {
    throw new Error("Nothing to download");
  }
  return requireBridge().downloadAndOpen(item.envelope, item.attachmentUrl ?? "");
}

/** Decrypts an image into app cache and returns a file:// URI for previews. */
export async function decryptPreview(item: MobileHandoffItem): Promise<string> {
  if (!item.envelope || !isDownloadable(item)) {
    throw new Error("No preview available");
  }
  return requireBridge().decryptToCache(item.envelope, item.attachmentUrl ?? "");
}
