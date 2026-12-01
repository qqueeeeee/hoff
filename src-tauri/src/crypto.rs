//! hoff1 wire protocol: AES-256-GCM envelopes and sealed attachments.
//! Spec: `protocol/PROTOCOL.md`. Cross-language vectors: `protocol/vectors.json`.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::{URL_SAFE_NO_PAD, URL_SAFE_NO_PAD_INDIFFERENT};
use base64::Engine;
use serde::{Deserialize, Serialize};

pub const ENVELOPE_PREFIX: &str = "hoff1.";
pub const NONCE_LEN: usize = 12;
pub const TAG_LEN: usize = 16;
/// ntfy turns bodies over 4096 bytes into attachments; stay well under it.
pub const MAX_INLINE_ENVELOPE_BYTES: usize = 3800;
pub const MAX_PAST_SECS: u64 = 24 * 60 * 60;
pub const MAX_FUTURE_SECS: u64 = 60 * 60;

pub const KINDS: [&str; 6] = [
    "youtube_handoff",
    "url_handoff",
    "text_handoff",
    "image_handoff",
    "file_handoff",
    // Link check (PROTOCOL.md §3): payload = sender's display name; never shown as a handoff.
    "hello",
];

pub fn b64u_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64u_decode(raw: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD_INDIFFERENT.decode(raw.trim()).ok()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    getrandom::fill(&mut out).expect("OS RNG unavailable");
    out
}

pub fn random_id() -> String {
    random_bytes::<8>().iter().map(|b| format!("{b:02x}")).collect()
}

fn cipher(key: &[u8; 32]) -> Aes256Gcm {
    Aes256Gcm::new(&Key::<Aes256Gcm>::from(*key))
}

pub fn seal_with_nonce(key: &[u8; 32], nonce: &[u8; NONCE_LEN], aad: &[u8], pt: &[u8]) -> Vec<u8> {
    let ct = cipher(key)
        .encrypt(&Nonce::from(*nonce), Payload { msg: pt, aad })
        .expect("AES-GCM encryption cannot fail for in-memory buffers");
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ct);
    out
}

pub fn seal(key: &[u8; 32], aad: &[u8], pt: &[u8]) -> Vec<u8> {
    seal_with_nonce(key, &random_bytes::<NONCE_LEN>(), aad, pt)
}

pub fn open(key: &[u8; 32], aad: &[u8], sealed: &[u8]) -> Option<Vec<u8>> {
    if sealed.len() < NONCE_LEN + TAG_LEN {
        return None;
    }
    let (nonce, ct) = sealed.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce.try_into().ok()?;
    cipher(key)
        .decrypt(&Nonce::from(nonce), Payload { msg: ct, aad })
        .ok()
}

pub fn envelope_aad(topic: &str) -> Vec<u8> {
    format!("hoff1:{topic}").into_bytes()
}

/// Retired single-seal attachment AAD (attachments are chunked streams now); kept for the vector test.
#[cfg(test)]
pub fn file_aad(topic: &str, id: &str) -> Vec<u8> {
    format!("hoff1:file:{topic}:{id}").into_bytes()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileMeta {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub via: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Envelope {
    pub v: u32,
    pub id: String,
    pub from: String,
    pub ts: u64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub payload: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<FileMeta>,
}

pub fn seal_envelope_with_nonce(
    key: &[u8; 32],
    topic: &str,
    env: &Envelope,
    nonce: &[u8; NONCE_LEN],
) -> String {
    let json = serde_json::to_vec(env).expect("envelope serializes");
    let sealed = seal_with_nonce(key, nonce, &envelope_aad(topic), &json);
    format!("{ENVELOPE_PREFIX}{}", b64u_encode(&sealed))
}

pub fn seal_envelope(key: &[u8; 32], topic: &str, env: &Envelope) -> String {
    seal_envelope_with_nonce(key, topic, env, &random_bytes::<NONCE_LEN>())
}

/// Decrypts and structurally validates an envelope. Freshness / echo / dedupe checks are the caller's job
/// (see `is_fresh`), since they need clock and device state.
pub fn open_envelope(key: &[u8; 32], topic: &str, body: &str) -> Option<Envelope> {
    let encoded = body.trim().strip_prefix(ENVELOPE_PREFIX)?;
    let sealed = b64u_decode(encoded)?;
    let json = open(key, &envelope_aad(topic), &sealed)?;
    let env: Envelope = serde_json::from_slice(&json).ok()?;
    if env.v != 1 || env.id.is_empty() || !KINDS.contains(&env.kind.as_str()) {
        return None;
    }
    Some(env)
}

pub fn is_fresh(ts: u64, now: u64) -> bool {
    ts + MAX_PAST_SECS >= now && ts <= now + MAX_FUTURE_SECS
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../protocol/vectors.json")).unwrap()
    }

    fn key_from(v: &Value) -> [u8; 32] {
        b64u_decode(v["key_b64u"].as_str().unwrap()).unwrap().try_into().unwrap()
    }

    fn nonce_from(s: &str) -> [u8; NONCE_LEN] {
        b64u_decode(s).unwrap().try_into().unwrap()
    }

    #[test]
    fn envelope_matches_shared_vector() {
        let v = vectors();
        let key = key_from(&v);
        let topic = v["topic"].as_str().unwrap();
        let ev = &v["envelope"];
        let json = ev["json"].as_str().unwrap();
        let sealed = seal_with_nonce(
            &key,
            &nonce_from(ev["nonce_b64u"].as_str().unwrap()),
            ev["aad"].as_str().unwrap().as_bytes(),
            json.as_bytes(),
        );
        let encoded = format!("{ENVELOPE_PREFIX}{}", b64u_encode(&sealed));
        assert_eq!(encoded, ev["expected"].as_str().unwrap());

        let opened = open_envelope(&key, topic, &encoded).expect("vector opens");
        assert_eq!(opened.kind, "url_handoff");
        assert_eq!(opened.payload, "https://example.com/ünï");
        assert_eq!(opened.from, "pc_00112233445566aa");
    }

    #[test]
    fn file_matches_shared_vector() {
        let v = vectors();
        let key = key_from(&v);
        let fv = &v["file"];
        let pt = b64u_decode(fv["plaintext_b64u"].as_str().unwrap()).unwrap();
        let sealed = seal_with_nonce(
            &key,
            &nonce_from(fv["nonce_b64u"].as_str().unwrap()),
            fv["aad"].as_str().unwrap().as_bytes(),
            &pt,
        );
        assert_eq!(b64u_encode(&sealed), fv["expected_b64u"].as_str().unwrap());
        let topic = v["topic"].as_str().unwrap();
        assert_eq!(
            open(&key, &file_aad(topic, "0123456789abcdef"), &sealed).unwrap(),
            pt
        );
    }

    #[test]
    fn rejects_wrong_topic_tampering_plaintext_and_wrong_key() {
        let v = vectors();
        let key = key_from(&v);
        let topic = v["topic"].as_str().unwrap();
        let good = v["envelope"]["expected"].as_str().unwrap();
        assert!(open_envelope(&key, "hoff_zzzzzzzzzzzzzzzzzzzzzzzzzz", good).is_none());
        assert!(open_envelope(&key, topic, v["must_reject"]["tampered_envelope"].as_str().unwrap()).is_none());
        assert!(open_envelope(&key, topic, v["must_reject"]["plaintext"].as_str().unwrap()).is_none());
        assert!(open_envelope(&[7u8; 32], topic, good).is_none());
        assert!(open_envelope(&key, topic, "hoff1.").is_none());
        assert!(open_envelope(&key, topic, "hoff1.!!!").is_none());
    }

    #[test]
    fn random_seal_roundtrips_and_uses_fresh_nonces() {
        let key = random_bytes::<32>();
        let env = Envelope {
            v: 1,
            id: random_id(),
            from: "pc_test".into(),
            ts: 1,
            kind: "text_handoff".into(),
            payload: "hello".into(),
            file: None,
        };
        let a = seal_envelope(&key, "hoff_t", &env);
        let b = seal_envelope(&key, "hoff_t", &env);
        assert_ne!(a, b);
        assert_eq!(open_envelope(&key, "hoff_t", &a).unwrap(), env);
    }

    #[test]
    fn freshness_window() {
        let now = 1_800_000_000;
        assert!(is_fresh(now, now));
        assert!(is_fresh(now - MAX_PAST_SECS, now));
        assert!(!is_fresh(now - MAX_PAST_SECS - 1, now));
        assert!(is_fresh(now + MAX_FUTURE_SECS, now));
        assert!(!is_fresh(now + MAX_FUTURE_SECS + 1, now));
    }
}
