import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  classifyTextInput,
  isSafeHttpUrl,
  mergeHandoffItems,
  parseFeedJson,
  parsePairingUri,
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

test("parsePairingUri accepts the shared vector and rejects bad codes", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../../../protocol/vectors.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(parsePairingUri(vectors.pairing_uri), {
    topic: "hoff_abcdefghijklmnopqrstuvwxyz",
    deviceName: "Test PC",
    server: null,
  });
  assert.deepEqual(parsePairingUri(vectors.pairing_uri_custom_server), {
    topic: "hoff_abcdefghijklmnopqrstuvwxyz",
    deviceName: "Test PC",
    server: "https://relay.example.com:8443",
  });
  assert.equal(parsePairingUri(vectors.pairing_uri + "&s=ftp%3A%2F%2Fx.org"), null);
  assert.equal(parsePairingUri(vectors.pairing_uri + "&a=bad%20token"), null);
  assert.equal(parsePairingUri("https://ntfy.sh/hoff_dev_sandbox_99"), null);
  assert.equal(parsePairingUri("hoff://pair?v=2&t=hoff_abcdefghijklmnopqrstuvwxyz&k=" + "A".repeat(43)), null);
  assert.equal(parsePairingUri("hoff://pair?v=1&t=hoff_dev_sandbox_99&k=" + "A".repeat(43)), null);
  assert.equal(parsePairingUri("hoff://pair?v=1&t=hoff_abcdefghijklmnopqrstuvwxyz&k=short"), null);
});

test("parseFeedJson keeps valid decrypted items and drops unsafe ones", () => {
  const json = JSON.stringify([
    { id: "a1", kind: "text_handoff", payload: "code 4921\u0000", timestampSec: 1000, fromSelf: false },
    { id: "a2", kind: "url_handoff", payload: "javascript:alert(1)", timestampSec: 1001 },
    { id: "a3", kind: "exec_cmd", payload: "calc.exe", timestampSec: 1002 },
    {
      id: "a4",
      kind: "image_handoff",
      payload: "shot.png (12 KB)",
      timestampSec: 1003,
      fromSelf: true,
      fileName: "shot.png",
      fileVia: "attachment",
      attachmentUrl: "https://ntfy.sh/file/x.bin",
      envelope: "{}",
    },
    { id: "a5", kind: "file_handoff", payload: "big.zip", timestampSec: 1004, fileVia: "lan", lanUrl: "file:///etc/passwd" },
  ]);
  const items = parseFeedJson(json);
  assert.deepEqual(items.map((i) => i.id), ["a1", "a4", "a5"]);
  assert.equal(items[0].payload, "code 4921");
  assert.equal(items[1].fromSelf, true);
  assert.equal(items[1].attachmentUrl, "https://ntfy.sh/file/x.bin");
  assert.equal(items[2].lanUrl, undefined);
  assert.deepEqual(parseFeedJson("not json"), []);
});

test("shared crypto vectors open with WebCrypto (reference for a future iOS/JS client)", async () => {
  const v = JSON.parse(
    readFileSync(new URL("../../../protocol/vectors.json", import.meta.url), "utf8"),
  );
  const b64u = (s: string) => Buffer.from(s, "base64url");
  const key = await crypto.subtle.importKey("raw", b64u(v.key_b64u), "AES-GCM", false, ["decrypt"]);
  const sealed = b64u(v.envelope.expected.slice("hoff1.".length));
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: Buffer.from(v.envelope.aad) },
    key,
    sealed.subarray(12),
  );
  assert.equal(Buffer.from(pt).toString("utf8"), v.envelope.json);

  await assert.rejects(
    crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: Buffer.from(v.must_reject.wrong_topic_aad) },
      key,
      sealed.subarray(12),
    ),
  );
});

test("LAN vectors (discovery id, chunk stream, ack) work with WebCrypto", async () => {
  const v = JSON.parse(
    readFileSync(new URL("../../../protocol/vectors.json", import.meta.url), "utf8"),
  );
  const b64u = (s: string) => Buffer.from(s, "base64url");
  const key = await crypto.subtle.importKey("raw", b64u(v.key_b64u), "AES-GCM", false, ["decrypt"]);
  const open = async (sealed: Buffer, aad: string) =>
    Buffer.from(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: Buffer.from(aad) },
        key,
        sealed.subarray(12),
      ),
    );

  const digest = Buffer.from(
    await crypto.subtle.digest("SHA-256", Buffer.from("hoff1:disc:" + v.topic)),
  );
  assert.equal(digest.subarray(0, 8).toString("hex"), v.lan.discovery_id);

  // One-chunk stream: u32 BE length ‖ nonce ‖ ct ‖ tag, final flag = 1.
  const stream = b64u(v.lan.stream.expected_b64u);
  const len = stream.readUInt32BE(0);
  assert.equal(stream.length, 4 + len);
  const chunk = await open(stream.subarray(4), v.lan.stream.aad);
  assert.deepEqual(chunk, b64u(v.lan.stream.plaintext_b64u));
  // The same chunk must not open as a non-final chunk (truncation protection).
  await assert.rejects(open(stream.subarray(4), v.lan.stream.aad.replace(/:1$/, ":0")));

  const ack = await open(b64u(v.lan.ack.expected.slice("hoff1.".length)), v.lan.ack.aad);
  assert.equal(ack.toString("utf8"), v.lan.ack.id);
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
