import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyTextInput,
  isOwnSender,
  isSafeHttpUrl,
  mergeHandoffItems,
  parseNtfyLine,
} from "../protocol.ts";

test("isSafeHttpUrl allows http/https and rejects dangerous schemes", () => {
  assert.equal(isSafeHttpUrl("https://youtu.be/dQw4w9WgXcQ"), true);
  assert.equal(isSafeHttpUrl("http://192.168.1.42:54321/tok/hoff.exe"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("file:///etc/passwd"), false);
  assert.equal(isSafeHttpUrl("tel:+123456789"), false);
});

test("classifyTextInput routes youtube, url, and text accurately", () => {
  assert.deepEqual(classifyTextInput("https://youtu.be/dQw4w9WgXcQ"), {
    kind: "youtube_handoff",
    payload: "https://youtu.be/dQw4w9WgXcQ",
  });
  assert.deepEqual(classifyTextInput("https://thisisask.com"), {
    kind: "url_handoff",
    payload: "https://thisisask.com",
  });
  assert.deepEqual(classifyTextInput("hello world"), {
    kind: "text_handoff",
    payload: "hello world",
  });
  assert.equal(classifyTextInput("   \u0000  "), null);
});

test("parseNtfyLine sanitizes control chars and rejects unsafe inbound URLs", () => {
  const validLine = JSON.stringify({
    id: "m1",
    time: 1000,
    event: "message",
    message: JSON.stringify({
      type: "text_handoff",
      payload: "code 4921\u0000",
    }),
  });
  assert.deepEqual(parseNtfyLine(validLine), {
    id: "m1",
    kind: "text_handoff",
    payload: "code 4921",
    title: undefined,
    timestampSec: 1000,
    attachmentUrl: undefined,
    attachmentName: undefined,
    sender: undefined,
  });

  const ownLine = JSON.stringify({
    id: "m1b",
    time: 1000,
    event: "message",
    message: JSON.stringify({
      type: "youtube_handoff",
      payload: "https://youtu.be/dQw4w9WgXcQ",
      sender: "mob_abc123",
    }),
  });
  const parsedOwn = parseNtfyLine(ownLine);
  assert.equal(parsedOwn?.sender, "mob_abc123");
  assert.equal(isOwnSender(parsedOwn!, "mob_abc123"), true);
  assert.equal(isOwnSender(parsedOwn!, "pc_xyz999"), false);

  const xssLine = JSON.stringify({
    id: "m2",
    time: 1001,
    event: "message",
    message: JSON.stringify({
      type: "url_handoff",
      payload: "javascript:alert(1)",
    }),
  });
  assert.equal(parseNtfyLine(xssLine), null);

  const fileBeamLine = JSON.stringify({
    id: "m3",
    time: 1002,
    event: "message",
    title: "File Handoff · hoff.exe (8.4 MB)",
    message: JSON.stringify({
      type: "file_handoff",
      payload: "http://192.168.1.5:51234/abc/hoff.exe",
    }),
  });
  const parsedFile = parseNtfyLine(fileBeamLine);
  assert.equal(parsedFile?.kind, "file_handoff");
  assert.equal(parsedFile?.payload, "hoff.exe (8.4 MB)");
  assert.equal(
    parsedFile?.attachmentUrl,
    "http://192.168.1.5:51234/abc/hoff.exe",
  );
  assert.equal(parsedFile?.attachmentName, "hoff.exe");
});

test("mergeHandoffItems deduplicates by id and sorts newest first", () => {
  const merged = mergeHandoffItems(
    [
      { id: "a", kind: "text_handoff", payload: "old", timestampSec: 10 },
      { id: "b", kind: "text_handoff", payload: "mid", timestampSec: 20 },
    ],
    [
      { id: "b", kind: "text_handoff", payload: "mid", timestampSec: 20 },
      { id: "c", kind: "text_handoff", payload: "new", timestampSec: 30 },
    ],
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ["c", "b", "a"],
  );
});
