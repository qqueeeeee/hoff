# hoff wire protocol — v1 (`hoff1`)

Every implementation (Rust desktop, Kotlin Android, TS/JS) MUST match this document and
pass `protocol/vectors.json`. Anything that does not decrypt is dropped silently.

## 1. Pairing

The desktop generates, once, and persists:

| Field   | Value                                                                 |
|---------|-----------------------------------------------------------------------|
| `topic` | `"hoff_"` + 26 chars lowercase RFC 4648 base32 (no padding) of 16 random bytes |
| `key`   | 32 random bytes (AES-256)                                             |

It is shown as a QR code / copyable string:

```
hoff://pair?v=1&t=<topic>&k=<base64url(key), no padding>&n=<urlencoded device name>
```

The phone stores `topic` + `key`. "Reset pairing" on the desktop generates a new pair; old
devices then stop decrypting and must re-scan.

Validation on import: `v == 1`, topic matches `^hoff_[a-z2-7]{26}$`, key decodes to exactly 32 bytes.

## 2. Encoding

- `base64url` = RFC 4648 §5 alphabet, **no padding**. Decoders MUST also accept padded input.
- AEAD = AES-256-GCM, 12-byte random nonce, 16-byte tag appended to the ciphertext.
- `seal(key, aad, pt)` = `nonce(12) ‖ ciphertext ‖ tag(16)`.

## 3. Envelope (every ntfy message)

```
envelope = "hoff1." + base64url(seal(key, aad = UTF-8("hoff1:" + topic), UTF-8(json)))
```

`json` (UTF-8, compact):

```jsonc
{
  "v": 1,
  "id": "16 lowercase hex chars, random",      // dedupe + file AAD
  "from": "pc_<hex> | mob_<hex>",               // echo prevention
  "ts": 1796024271,                             // unix seconds, sender clock
  "type": "youtube_handoff | url_handoff | text_handoff | image_handoff | file_handoff",
  "payload": "...",                             // text/url for text kinds; display summary for files
  "file": {                                     // only when the content is not inline
    "name": "shot.png", "mime": "image/png", "size": 12345,
    "via": "attachment | lan",
    "url": "http://192.168.1.5:51234/<token>/shot.png"   // only for via = "lan"
  }
}
```

Receiver rules:

1. Body must start with `hoff1.`; decode, open with `aad = "hoff1:" + own topic`. Failure → drop.
2. `v == 1`, `type` in the list above, `id` non-empty. Otherwise drop.
3. Drop if `from` == own device id (echo).
4. Drop if `id` already seen (keep ≥ 200 recent ids).
5. Drop if `ts` < now − 24 h or `ts` > now + 1 h (replay guard).
6. `youtube_handoff` / `url_handoff` payloads must be `http:`/`https:` URLs with a host.
7. Strip control chars (< 32 except `\t \r \n`, and 127) from `payload`, `file.name`.

## 4. Transport on ntfy

### Inline (text / links)

`POST https://ntfy.sh/<topic>` with the envelope as the body (`text/plain`).
**No** `X-Click`, `X-Title`, `Title` or other plaintext headers.

ntfy turns bodies over 4096 bytes into attachments, so when the envelope would exceed
**3800 bytes**, the sender switches to the attachment form below with
`type: "text_handoff"`, `payload: ""`, `file: {name: "text.txt", mime: "text/plain", size, via: "attachment"}`.
The receiver downloads, opens it and uses the UTF-8 text as the payload. Max text: 64 KiB.

### Attachment (files, images, long text ≤ 14 MiB plaintext)

```
PUT https://ntfy.sh/<topic>
Filename: hoff.bin
Message:  <envelope>          (with file.via = "attachment")
body:     seal(key, aad = UTF-8("hoff1:file:" + topic + ":" + id), file bytes)
```

The receiver takes the URL from the ntfy event's `attachment.url` (must be http/https),
downloads it, opens it with the same key and AAD, and saves it under `file.name`.

### LAN beam (> 14 MiB, desktop → phone only, interim until step 2)

`POST` an inline envelope with `file.via = "lan"` and `file.url` = the beam URL. The token in the
URL is secret because it only travels inside the encrypted envelope. Bytes over the LAN are not
encrypted in v1.

## 5. Things v1 explicitly does not protect

ntfy (and anyone watching the topic) can see message timing, sizes, and sender IPs.
Topic names are unguessable but not authenticated: a stranger who learns the topic can post
junk that receivers drop, and can replay old envelopes, which the id/ts rules reject.
