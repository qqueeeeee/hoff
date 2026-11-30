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

/** Downloads + decrypts an item's attachment into Downloads/hoff and opens it. */
export async function downloadAndOpen(item: MobileHandoffItem): Promise<string> {
  if (!item.envelope || !item.attachmentUrl) {
    throw new Error("Nothing to download");
  }
  return requireBridge().downloadAndOpen(item.envelope, item.attachmentUrl);
}

/** Decrypts an image attachment into app cache and returns a file:// URI for previews. */
export async function decryptPreview(item: MobileHandoffItem): Promise<string> {
  if (!item.envelope || !item.attachmentUrl) {
    throw new Error("No preview available");
  }
  return requireBridge().decryptToCache(item.envelope, item.attachmentUrl);
}
