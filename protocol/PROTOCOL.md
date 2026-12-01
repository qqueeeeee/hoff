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
hoff://pair?v=1&t=<topic>&k=<base64url(key), no padding>&n=<urlencoded device name>[&s=<server>][&a=<token>]
```

- `s`: the relay's base URL (URL-encoded), when it isn't the default `https://ntfy.sh`.
- `a`: an access token for a private relay, sent as `Authorization: Bearer <token>` on every
  request to that server and never anywhere else.

The phone stores all of it. "Reset pairing" on the desktop generates a new topic + key (same
server); old devices then stop decrypting and must re-scan. Changing the server keeps topic + key,
but the phone has to re-scan to learn the new address.

Validation on import: `v == 1`, topic matches `^hoff_[a-z2-7]{26}$`, key decodes to exactly 32 bytes.
If present, `s` must be `http`/`https` with a host and no query, fragment or credentials (trailing
slashes are dropped), and `a` must match `^[A-Za-z0-9._-]{1,128}$`. A present but invalid `s` or `a`
rejects the whole code; it never falls back to the default relay.

## 2. Encoding

- `base64url` = RFC 4648 §5 alphabet, **no padding**. Decoders MUST also accept padded input.
- AEAD = AES-256-GCM, 12-byte random nonce, 16-byte tag appended to the ciphertext.
- `seal(key, aad, pt)` = `nonce(12) ‖ ciphertext ‖ tag(16)`.

## 3. Envelope (every message, ntfy or LAN)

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
  "type": "youtube_handoff | url_handoff | text_handoff | image_handoff | file_handoff | hello",
  "payload": "...",                             // text/url for text kinds; display summary for files
  "file": {                                     // only when the content is not inline
    "name": "shot.png", "mime": "image/png", "size": 12345,
    "via": "attachment | lan | stream",
    "url": "http://192.168.1.5:47812/hoff1/blob/0123456789abcdef"   // only for via = "lan"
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
8. `file.via` must match how the envelope arrived: `attachment` only on an ntfy attachment event,
   `lan` only as an inline ntfy message, `stream` only on `POST /hoff1/file` (§5).

### Link check (`hello`)

`type = "hello"`, `payload` = the sender's display name (≤ 64 chars, e.g. "Google Pixel 7" or the
PC's computer name), no `file`. Never shown as a handoff or copied anywhere.

- The phone sends one right after pairing (LAN if reachable, else ntfy) and when the user asks to
  re-check the link.
- The PC records the phone's name + last-seen time and replies once with its own `hello` over ntfy.
  Phones never reply to a hello, so there is no loop.
- Any other authenticated message also refreshes the receiver's "last seen" time.

So each side can show "linked with X · seen 2 min ago" instead of guessing whether the pairing works.

## 4. Transport on the relay (ntfy)

The relay is any ntfy server: `https://ntfy.sh` unless the pairing says otherwise. `<server>` below is
the pairing's server. Senders may read the relay's file limit from `GET <server>/v1/account`
(`limits.attachment_file_size`, bytes on the wire) and refuse oversized files up front; the relay
answers `413` otherwise.

### Inline (text / links)

`POST <server>/<topic>` with the envelope as the body (`text/plain`).
**No** `X-Click`, `X-Title`, `Title` or other plaintext headers.

ntfy turns bodies over 4096 bytes into attachments, so when the envelope would exceed
**3800 bytes**, the sender switches to the attachment form below with
`type: "text_handoff"`, `payload: ""`, `file: {name: "text.txt", mime: "text/plain", size, via: "attachment"}`.
The receiver downloads, opens it and uses the UTF-8 text as the payload. Max text: 64 KiB.

### Attachment (files, images, long text)

```
PUT <server>/<topic>
Filename:       hoff.bin
Message:        <envelope>          (with file.via = "attachment")
Content-Length: streamLength(file.size)
body:           encrypted stream (§5.3) of the file bytes, bound to the envelope id
```

Size: up to whatever the relay accepts (ntfy.sh: 2 MiB anonymous) and at most 8 GiB; long text at
most 64 KiB. The stream format lets both sides encrypt and decrypt without holding the file in memory.

The receiver keeps only the `/file/<name>` part of the event's `attachment.url` (`name` must match
`^[A-Za-z0-9._-]{1,128}$` and not start with `.`) and downloads `<server>/file/<name>` from **its own**
relay, with its token. The relay builds that URL from its own configured base URL, which may be
unreachable from the device or point anywhere else. The body must be exactly
`streamLength(file.size)` bytes and is decrypted as in §5.3, then saved under `file.name`.

*(Earlier hoff1 builds sealed attachments in one piece with AAD `"hoff1:file:" + topic + ":" + id`;
that form is retired and no longer accepted.)*

### LAN pull (desktop → phone, files over the relay's limit, Wi-Fi direct on)

`POST` an inline envelope with `file.via = "lan"` and `file.url = http://<pc-ip>:<port>/hoff1/blob/<id>`.
The phone GETs that URL and receives an encrypted **stream** (§5.3) bound to the envelope id.

## 5. Direct LAN transport ("Wi-Fi direct", optional)

Off by default on both devices; each has its own switch. While it is off the PC neither listens on the
network nor advertises itself, and the phone never tries the LAN. With it on, when phone and PC share
a network they talk directly, with no relay and no size limit. The
connection is plain HTTP/1.1. Confidentiality and integrity come from the same pairing key, so
there are no TLS certificates to pin. A host that does not hold the key can only see ciphertext
sizes and timing, and cannot forge an acknowledgement (§5.4), so the sender detects it and falls back to ntfy.

### 5.1 Discovery

The PC advertises DNS-SD service `_hoff._tcp.local.` with instance name `hoff-<d>`, TXT `v=1` and
`d=<d>`, where `d` = lowercase hex of the first 8 bytes of `SHA-256(UTF-8("hoff1:disc:" + topic))`.
The phone looks for instance `hoff-<d>` and may cache the last resolved IPv4:port.
The PC listens on port 47812 when free, otherwise any port (mDNS carries it).

### 5.2 Endpoints (PC)

| Request | Body | Meaning |
| --- | --- | --- |
| `POST /hoff1/msg` | envelope (≤ 8 KiB, no `file`) | inline text / link |
| `POST /hoff1/file` + header `X-Hoff-Envelope: <envelope>` | stream (§5.3) | file, image or long text; `file.via = "stream"` |
| `GET /hoff1/blob/<id>` | – | stream for an envelope the PC sent with `file.via = "lan"` |

`Content-Length` is required on POST, and for `/file` it must equal `streamLength(file.size)`.
Envelopes go through the receiver rules in §3. `file.size` may be at most 8 GiB.
Long text over LAN is a `text_handoff` stream named `text.txt` of at most 64 KiB.

### 5.3 Encrypted stream

The file is split into chunks of 1 MiB (1048576 bytes); the last chunk may be shorter, and an empty
file is a single empty chunk. Each chunk *i* (0-based) is written as

```
u32 big-endian length of sealed ‖ sealed
sealed = seal(key, aad = UTF-8("hoff1:chunk:" + topic + ":" + id + ":" + i + ":" + last), chunk)
last   = "1" for the final chunk, else "0"
```

`streamLength(n) = n + max(1, ceil(n / 1048576)) × 32` (4 length + 12 nonce + 16 tag bytes).
A receiver rejects the stream if any chunk fails to open, if a record is longer than
1 MiB + 28, if the stream ends before a `last = 1` chunk, if anything follows that chunk, or if the
total plaintext is not equal to `file.size`. Partial output is deleted.

### 5.4 Acknowledgement

After the PC has accepted (and, for files, fully stored) an item it answers `200` with body

```
"hoff1." + b64u(seal(key, aad = UTF-8("hoff1:ack:" + topic), UTF-8(id)))
```

The phone treats the item as delivered only if this opens to the same `id`; otherwise it sends the
item again over the relay and dedupe by `id` drops any duplicate. Rejected requests get
`4xx` with an empty body.

## 6. Things v1 explicitly does not protect

The relay (and anyone watching the topic) can see message timing, sizes, and sender IPs. A
private relay with `auth-default-access: deny-all` (see `server/`) keeps strangers off the topic.
Topic names are unguessable but not authenticated: a stranger who learns the topic can post
junk that receivers drop, and can replay old envelopes, which the id/ts rules reject.
On the LAN, anyone on the network can see that a hoff PC is present (its mDNS advert) along with
the timing and sizes of transfers.
