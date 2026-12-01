//! Pairing secret (topic + AES key) plus the relay server, shared with the phone via QR code.
//! See `protocol/PROTOCOL.md` §1.

use std::path::Path;

use qrcode::render::svg;
use qrcode::{EcLevel, QrCode};
use serde::{Deserialize, Serialize};

use crate::crypto::{b64u_decode, b64u_encode, random_bytes};

const BASE32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

/// Relay used when the user hasn't set up their own server.
pub const DEFAULT_SERVER: &str = "https://ntfy.sh";

#[derive(Clone)]
pub struct Pairing {
    pub topic: String,
    pub key: [u8; 32],
    /// ntfy-compatible relay base URL (scheme + host [+ port/path]), no trailing slash.
    pub server: String,
    /// Access token for a private relay (`Authorization: Bearer`).
    pub token: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct PairingFile {
    v: u32,
    topic: String,
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

/// Checks and canonicalises a relay URL: http(s), a host, no query/fragment/credentials, no
/// trailing slash. Returns a message suitable for the UI on failure.
pub fn normalize_server(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.contains("://") { trimmed.to_string() } else { format!("https://{trimmed}") };
    let url = url::Url::parse(&with_scheme).map_err(|_| "that doesn't look like a server address".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("the server address must start with https:// or http://".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err("leave out ?query, #fragment and user:password from the address".to_string());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// ntfy access tokens look like `tk_<29 chars>`; accept any short URL-safe token.
pub fn is_valid_token(token: &str) -> bool {
    (1..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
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
            server: DEFAULT_SERVER.to_string(),
            token: None,
        }
    }

    pub fn endpoint(&self) -> String {
        format!("{}/{}", self.server, self.topic)
    }

    /// The public relay (ntfy.sh): text, links and small files only.
    pub fn is_default_server(&self) -> bool {
        self.server == DEFAULT_SERVER
    }

    /// Adds the relay access token, if any. Only use on requests to `self.server`.
    pub fn authorize(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.token {
            Some(t) => req.bearer_auth(t),
            None => req,
        }
    }

    /// Where to download an ntfy attachment from. The relay announces an absolute URL built from its
    /// own configured base URL, which may not be reachable from here (or may point anywhere), so only
    /// the `/file/<name>` part is kept and fetched from our own server. `None` if the path is odd.
    pub fn attachment_url(&self, announced: &str) -> Option<String> {
        let path = url::Url::parse(announced.trim()).ok()?.path().to_string();
        let name = path.rsplit_once("/file/").map(|(_, n)| n)?;
        let ok = !name.is_empty()
            && name.len() <= 128
            && !name.starts_with('.')
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
        ok.then(|| format!("{}/file/{name}", self.server))
    }

    pub fn load(path: &Path) -> Option<Self> {
        let raw = std::fs::read_to_string(path).ok()?;
        let file: PairingFile = serde_json::from_str(&raw).ok()?;
        let key: [u8; 32] = b64u_decode(&file.key)?.try_into().ok()?;
        let server = match file.server.as_deref() {
            Some(s) => normalize_server(s).ok()?,
            None => DEFAULT_SERVER.to_string(),
        };
        let token = file.token.filter(|t| is_valid_token(t));
        (file.v == 1 && is_valid_topic(&file.topic)).then_some(Self { topic: file.topic, key, server, token })
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string(&PairingFile {
            v: 1,
            topic: self.topic.clone(),
            key: b64u_encode(&self.key),
            server: (self.server != DEFAULT_SERVER).then(|| self.server.clone()),
            token: self.token.clone(),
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
            crate::hlog!("failed to persist pairing: {err}");
        }
        fresh
    }

    pub fn uri(&self, device_name: &str) -> String {
        let enc = |v: &str| url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>().replace('+', "%20");
        let mut uri = format!("hoff://pair?v=1&t={}&k={}&n={}", self.topic, b64u_encode(&self.key), enc(device_name));
        // No `s` means the default relay, so default pairings keep their short QR codes.
        if self.server != DEFAULT_SERVER {
            uri.push_str(&format!("&s={}", enc(&self.server)));
        }
        if let Some(token) = &self.token {
            uri.push_str(&format!("&a={}", enc(token)));
        }
        uri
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
        let mut p = Pairing {
            topic: v["topic"].as_str().unwrap().to_string(),
            key: b64u_decode(v["key_b64u"].as_str().unwrap()).unwrap().try_into().unwrap(),
            server: DEFAULT_SERVER.to_string(),
            token: None,
        };
        assert_eq!(p.uri("Test PC"), v["pairing_uri"].as_str().unwrap());
        assert!(p.qr_svg("Test PC").starts_with("<?xml"));

        let dir = std::env::temp_dir().join(format!("hoff-pair-test-{}", crate::crypto::random_id()));
        let path = dir.join("pairing.json");
        p.save(&path).unwrap();
        let loaded = Pairing::load(&path).unwrap();
        assert_eq!(loaded.topic, p.topic);
        assert_eq!(loaded.key, p.key);
        assert_eq!(loaded.server, DEFAULT_SERVER);

        p.server = "https://relay.example.com:8443".to_string();
        p.token = Some("tk_abc123".to_string());
        assert_eq!(p.uri("Test PC"), v["pairing_uri_custom_server"].as_str().unwrap());
        p.save(&path).unwrap();
        let loaded = Pairing::load(&path).unwrap();
        assert_eq!(loaded.server, "https://relay.example.com:8443");
        assert_eq!(loaded.token.as_deref(), Some("tk_abc123"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn servers_are_normalized() {
        assert_eq!(normalize_server("ntfy.example.com/").unwrap(), "https://ntfy.example.com");
        assert_eq!(normalize_server(" http://192.168.1.4:2586 ").unwrap(), "http://192.168.1.4:2586");
        assert_eq!(normalize_server("https://x.org/ntfy/").unwrap(), "https://x.org/ntfy");
        assert!(normalize_server("ftp://x.org").is_err());
        assert!(normalize_server("https://x.org/?a=1").is_err());
        assert!(normalize_server("https://u:p@x.org").is_err());
        assert!(is_valid_token("tk_abcdefghijklmnopqrstuvwxyz012"));
        assert!(!is_valid_token("a b"));
    }

    #[test]
    fn attachment_urls_are_rebased_onto_our_server() {
        let mut p = Pairing::generate();
        p.server = "http://10.0.2.2:2586".to_string();
        assert_eq!(
            p.attachment_url("http://localhost:2586/file/zYx5zXzdA2Xz.bin").as_deref(),
            Some("http://10.0.2.2:2586/file/zYx5zXzdA2Xz.bin")
        );
        assert_eq!(p.attachment_url("https://evil.example/file/abc").as_deref(), Some("http://10.0.2.2:2586/file/abc"));
        assert_eq!(p.attachment_url("https://ntfy.sh/other/abc"), None);
        assert_eq!(p.attachment_url("https://ntfy.sh/file/.hidden"), None);
        assert_eq!(p.attachment_url("not a url"), None);
    }
}
