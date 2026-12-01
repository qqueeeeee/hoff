// Regenerates protocol/vectors.json with fixed inputs. Run: node protocol/gen-vectors.mjs
import { webcrypto as crypto } from "node:crypto";
import { writeFileSync } from "node:fs";

const b64u = (b) => Buffer.from(b).toString("base64url");
const key = Uint8Array.from({ length: 32 }, (_, i) => i);
const topic = "hoff_abcdefghijklmnopqrstuvwxyz";
const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
async function seal(nonce, aad, pt) {
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, k, pt));
  const out = new Uint8Array(12 + ct.length); out.set(nonce); out.set(ct, 12); return out;
}
const enc = new TextEncoder();
const json = '{"v":1,"id":"0123456789abcdef","from":"pc_00112233445566aa","ts":1796024271,"type":"url_handoff","payload":"https://example.com/ünï"}';
const nonce1 = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
const env = "hoff1." + b64u(await seal(nonce1, enc.encode("hoff1:" + topic), enc.encode(json)));
const fileBytes = Uint8Array.from({ length: 40 }, (_, i) => (i * 7) & 0xff);
const nonce2 = Uint8Array.from({ length: 12 }, (_, i) => 0xb0 + i);
const fileAad = "hoff1:file:" + topic + ":0123456789abcdef";
const sealedFile = b64u(await seal(nonce2, enc.encode(fileAad), fileBytes));
// LAN (PROTOCOL.md §5): discovery id, one-chunk stream, ack.
const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("hoff1:disc:" + topic)));
const disc = Buffer.from(sha.slice(0, 8)).toString("hex");
const nonce3 = Uint8Array.from({ length: 12 }, (_, i) => 0xc0 + i);
const chunkAad = "hoff1:chunk:" + topic + ":0123456789abcdef:0:1";
const chunk = await seal(nonce3, enc.encode(chunkAad), fileBytes);
const stream = new Uint8Array(4 + chunk.length);
new DataView(stream.buffer).setUint32(0, chunk.length);
stream.set(chunk, 4);
const nonce4 = Uint8Array.from({ length: 12 }, (_, i) => 0xd0 + i);
const ack = "hoff1." + b64u(await seal(nonce4, enc.encode("hoff1:ack:" + topic), enc.encode("0123456789abcdef")));
const out = {
  note: "Fixed-nonce vectors for cross-language tests. Real code MUST use random nonces.",
  key_b64u: b64u(key), topic,
  pairing_uri: `hoff://pair?v=1&t=${topic}&k=${b64u(key)}&n=Test%20PC`,
  // Own relay (PROTOCOL.md section 1): server URL + access token, both URL-encoded.
  pairing_uri_custom_server:
    `hoff://pair?v=1&t=${topic}&k=${b64u(key)}&n=Test%20PC` +
    `&s=${encodeURIComponent("https://relay.example.com:8443")}&a=${encodeURIComponent("tk_abc123")}`,
  envelope: { nonce_b64u: b64u(nonce1), aad: "hoff1:" + topic, json, expected: env },
  file: { nonce_b64u: b64u(nonce2), aad: fileAad, plaintext_b64u: b64u(fileBytes), expected_b64u: sealedFile },
  lan: {
    discovery_id: disc,
    stream: { id: "0123456789abcdef", nonce_b64u: b64u(nonce3), aad: chunkAad, plaintext_b64u: b64u(fileBytes), expected_b64u: b64u(stream) },
    ack: { id: "0123456789abcdef", nonce_b64u: b64u(nonce4), aad: "hoff1:ack:" + topic, expected: ack },
  },
  must_reject: {
    wrong_topic_aad: "hoff1:hoff_zzzzzzzzzzzzzzzzzzzzzzzzzz",
    tampered_envelope: env.slice(0, -2) + (env.endsWith("A") ? "BA" : "AA"),
    plaintext: '{"type":"text_handoff","payload":"hi"}',
  },
};
writeFileSync(new URL("./vectors.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(out.envelope.expected);
