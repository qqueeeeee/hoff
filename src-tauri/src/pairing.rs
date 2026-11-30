//! Pairing secret (topic + AES key) shared with the phone via QR code. See `protocol/PROTOCOL.md` §1.

use std::path::Path;

use qrcode::render::svg;
use qrcode::{EcLevel, QrCode};
use serde::{Deserialize, Serialize};

use crate::crypto::{b64u_decode, b64u_encode, random_bytes};

const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

#[derive(Clone)]
pub struct Pairing {
    pub topic: String,
    pub key: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct PairingFile {
    v: u32,
    topic: String,
    key: String,
}

fn base32_lower(bytes: &[u8]) -> String {
    let mut out = String::new();
    let (mut buf, mut bits) = (0u32, 0u32);
    for &b in bytes {
        buf = (buf << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(BASE32[((buf >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(BASE32[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn is_valid_topic(topic: &str) -> bool {
    topic.len() == 31
        && topic.starts_with("hoff_")
        && topic[5..].bytes().all(|c| BASE32.contains(&c))
}

impl Pairing {
    pub fn generate() -> Self {
        Self {
            topic: format!("hoff_{}", base32_lower(&random_bytes::<16>())),
            key: random_bytes::<32>(),
        }
    }

    pub fn endpoint(&self) -> String {
        format!("https://ntfy.sh/{}", self.topic)
    }

    pub fn load(path: &Path) -> Option<Self> {
        let raw = std::fs::read_to_string(path).ok()?;
        let file: PairingFile = serde_json::from_str(&raw).ok()?;
        let key: [u8; 32] = b64u_decode(&file.key)?.try_into().ok()?;
        (file.v == 1 && is_valid_topic(&file.topic)).then_some(Self { topic: file.topic, key })
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string(&PairingFile {
            v: 1,
            topic: self.topic.clone(),
            key: b64u_encode(&self.key),
        })
        .expect("pairing serializes");
        // Write-then-rename so a crash never leaves a half-written secret.
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, json)?;
        std::fs::rename(tmp, path)
    }

    pub fn load_or_create(path: &Path) -> Self {
        if let Some(existing) = Self::load(path) {
            return existing;
        }
        let fresh = Self::generate();
        if let Err(err) = fresh.save(path) {
            eprintln!("[hoff] failed to persist pairing: {err}");
        }
        fresh
    }

    pub fn uri(&self, device_name: &str) -> String {
        let name: String = url::form_urlencoded::byte_serialize(device_name.as_bytes()).collect();
        format!(
            "hoff://pair?v=1&t={}&k={}&n={}",
            self.topic,
            b64u_encode(&self.key),
            name.replace('+', "%20")
        )
    }

    pub fn qr_svg(&self, device_name: &str) -> String {
        QrCode::with_error_correction_level(self.uri(device_name), EcLevel::M)
            .map(|code| {
                code.render::<svg::Color>()
                    .min_dimensions(220, 220)
                    .dark_color(svg::Color("#0b0b10"))
                    .light_color(svg::Color("#ffffff"))
                    .quiet_zone(true)
                    .build()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_topics_are_valid_and_unique() {
        let a = Pairing::generate();
        let b = Pairing::generate();
        assert!(is_valid_topic(&a.topic), "{}", a.topic);
        assert_ne!(a.topic, b.topic);
        assert_ne!(a.key, b.key);
        assert!(!is_valid_topic("hoff_dev_sandbox_99"));
    }

    #[test]
    fn base32_matches_rfc4648() {
        assert_eq!(base32_lower(b"foobar"), "mzxw6ytboi");
    }

    #[test]
    fn uri_matches_shared_vector_and_persists() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../protocol/vectors.json")).unwrap();
        let p = Pairing {
            topic: v["topic"].as_str().unwrap().to_string(),
            key: b64u_decode(v["key_b64u"].as_str().unwrap()).unwrap().try_into().unwrap(),
        };
        assert_eq!(p.uri("Test PC"), v["pairing_uri"].as_str().unwrap());
        assert!(p.qr_svg("Test PC").starts_with("<?xml"));

        let dir = std::env::temp_dir().join(format!("hoff-pair-test-{}", crate::crypto::random_id()));
        let path = dir.join("pairing.json");
        p.save(&path).unwrap();
        let loaded = Pairing::load(&path).unwrap();
        assert_eq!(loaded.topic, p.topic);
        assert_eq!(loaded.key, p.key);
        let _ = std::fs::remove_dir_all(dir);
    }
}
