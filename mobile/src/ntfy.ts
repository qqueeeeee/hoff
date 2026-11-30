import { File, Paths } from "expo-file-system";
import { getMobileDeviceId } from "./nativeSync";
import {
  DEFAULT_NTFY_TOPIC,
  type HandoffKind,
  type MobileHandoffItem,
  classifyTextInput,
  isOwnSender,
  isSafeHttpUrl,
  mergeHandoffItems,
  parseNtfyLine,
} from "./protocol";

export {
  DEFAULT_NTFY_TOPIC,
  type HandoffKind,
  type MobileHandoffItem,
  classifyTextInput,
  isOwnSender,
  isSafeHttpUrl,
  mergeHandoffItems,
  parseNtfyLine,
};

export async function pollTopic(
  topic: string,
  since: string = "12h",
): Promise<MobileHandoffItem[]> {
  const safeTopic = encodeURIComponent(topic.trim() || DEFAULT_NTFY_TOPIC);
  const res = await fetch(
    `https://ntfy.sh/${safeTopic}/json?poll=1&since=${encodeURIComponent(since)}`,
  );
  if (!res.ok) {
    throw new Error(`ntfy poll failed (${res.status})`);
  }

  const text = await res.text();
  const items: MobileHandoffItem[] = [];
  for (const line of text.split("\n")) {
    const item = parseNtfyLine(line);
    if (item) items.push(item);
  }
  return items.sort((a, b) => b.timestampSec - a.timestampSec);
}

export async function sendTextOrLink(
  topic: string,
  raw: string,
): Promise<{
  kind: "youtube_handoff" | "url_handoff" | "text_handoff";
  payload: string;
}> {
  const classified = classifyTextInput(raw);
  if (!classified) {
    throw new Error("Cannot send an empty handoff.");
  }

  const safeTopic = encodeURIComponent(topic.trim() || DEFAULT_NTFY_TOPIC);
  const sender = await getMobileDeviceId();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (
    classified.kind === "youtube_handoff" ||
    classified.kind === "url_handoff"
  ) {
    headers["X-Click"] = classified.payload;
  }

  const res = await fetch(`https://ntfy.sh/${safeTopic}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: classified.kind,
      payload: classified.payload,
      sender,
    }),
  });

  if (!res.ok) {
    throw new Error(`Send failed (${res.status})`);
  }

  return classified;
}

export async function sendImageUri(
  topic: string,
  uri: string,
  width: number,
  height: number,
  fileName?: string | null,
): Promise<string> {
  const safeTopic = encodeURIComponent(topic.trim() || DEFAULT_NTFY_TOPIC);
  const sender = await getMobileDeviceId();
  const blobRes = await fetch(uri);
  const blob = await blobRes.blob();
  const kb = Math.max(1, Math.round(blob.size / 1024));
  const summary = `${width}x${height} image (${kb} KB)`;
  const safeName = fileName || `hoff_mobile_${Date.now()}.jpg`;

  const res = await fetch(`https://ntfy.sh/${safeTopic}`, {
    method: "PUT",
    headers: {
      Filename: safeName,
      Title: "Image Handoff",
      Message: JSON.stringify({
        type: "image_handoff",
        payload: summary,
        sender,
      }),
    },
    body: blob,
  });

  if (!res.ok) {
    throw new Error(`Image upload failed (${res.status})`);
  }

  return summary;
}

export async function sendFileUri(
  topic: string,
  uri: string,
  fileName: string,
  sizeBytes?: number,
): Promise<string> {
  const safeTopic = encodeURIComponent(topic.trim() || DEFAULT_NTFY_TOPIC);
  const sender = await getMobileDeviceId();
  const blobRes = await fetch(uri);
  const blob = await blobRes.blob();
  const totalBytes = sizeBytes ?? blob.size;
  const label =
    totalBytes >= 1024 * 1024
      ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round(totalBytes / 1024))} KB`;
  const summary = `${fileName} (${label})`;

  const res = await fetch(`https://ntfy.sh/${safeTopic}`, {
    method: "PUT",
    headers: {
      Filename: fileName,
      Title: "File Handoff",
      Message: JSON.stringify({
        type: "file_handoff",
        payload: summary,
        sender,
      }),
    },
    body: blob,
  });

  if (!res.ok) {
    throw new Error(`File upload failed (${res.status})`);
  }

  return summary;
}

export async function downloadFileToCache(
  url: string,
  fileName?: string,
): Promise<string> {
  if (!isSafeHttpUrl(url)) {
    throw new Error("Blocked unsafe download URL");
  }
  const safeName = (fileName || "hoff_download").replace(/[^\w.\-() ]+/g, "_");
  const target = new File(Paths.cache, safeName);
  const downloaded = await File.downloadFileAsync(url, target, {
    idempotent: true,
  });
  return downloaded.uri;
}
