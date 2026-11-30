use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use url::form_urlencoded;

const SERVER_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_REQUEST_LINE_BYTES: u64 = 2048;
const MAX_ACTIVE_BEAMS: usize = 4;
const MAX_CONCURRENT_CLIENTS: usize = 4;
const MAX_REQUESTS_PER_BEAM: usize = 16;

static ACTIVE_BEAMS: AtomicUsize = AtomicUsize::new(0);

struct ActiveGuard<'a>(&'a AtomicUsize);
impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;

    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.0} KB", (b / KB).max(1.0))
    } else {
        format!("{bytes} B")
    }
}

/// Resolves the machine's active LAN IPv4 address using the OS route table without sending packets.
pub fn detect_lan_ipv4() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    match ip {
        IpAddr::V4(v4) if !v4.is_loopback() => Some(IpAddr::V4(v4)),
        _ => None,
    }
}

/// Generates a 128-bit cryptographic random hex token using the OS CSPRNG.
fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| format!("CSPRNG failed: {err}"))?;
    let mut hex = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Sanitizes a filename for HTTP `Content-Disposition` to prevent header injection.
pub fn sanitize_header_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "handoff.bin".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn verify_request_token(target: &str, expected_token: &str) -> bool {
    let Some(stripped) = target.strip_prefix('/') else {
        return false;
    };
    let Some((req_token, _rest)) = stripped.split_once('/') else {
        return false;
    };
    constant_time_eq(req_token.as_bytes(), expected_token.as_bytes())
}

fn handle_client(
    mut stream: TcpStream,
    path: &PathBuf,
    expected_token: &str,
    safe_name: &str,
    encoded_name: &str,
    size: u64,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(
        match stream.try_clone() {
            Ok(s) => s,
            Err(_) => return,
        }
        .take(MAX_REQUEST_LINE_BYTES),
    );

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    if !matches!(method, "GET" | "HEAD") || !verify_request_token(target, expected_token) {
        let _ = stream.write_all(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    let headers = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: application/octet-stream\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Content-Length: {size}\r\n\
         Content-Disposition: attachment; filename=\"{safe_name}\"; filename*=UTF-8''{encoded_name}\r\n\
         Connection: close\r\n\r\n"
    );

    if stream.write_all(headers.as_bytes()).is_err() {
        return;
    }

    if method == "HEAD" {
        return;
    }

    if let Ok(mut file) = File::open(path) {
        let _ = std::io::copy(&mut file, &mut stream);
        let _ = stream.flush();
    }
}

/// Starts an ephemeral LAN HTTP endpoint for a large file and returns `(url, file_name, size_bytes)`.
pub fn serve_file_on_lan(path: PathBuf) -> Result<(String, String, u64), String> {
    if ACTIVE_BEAMS.load(Ordering::Acquire) >= MAX_ACTIVE_BEAMS {
        return Err("too many active file transfers; wait for a previous beam to expire".to_string());
    }

    let meta = std::fs::metadata(&path).map_err(|err| format!("failed to stat file: {err}"))?;
    if !meta.is_file() {
        return Err("only regular files can be handed off".to_string());
    }
    let size = meta.len();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid file name".to_string())?
        .to_string();

    let lan_ip = detect_lan_ipv4().ok_or_else(|| {
        "could not detect a local Wi-Fi/LAN IPv4 address for large file transfer".to_string()
    })?;

    let listener = TcpListener::bind("0.0.0.0:0")
        .map_err(|err| format!("failed to bind LAN file server: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("failed to inspect listener port: {err}"))?
        .port();
    let _ = listener.set_nonblocking(true);

    let token = generate_token()?;
    let safe_name = sanitize_header_filename(&file_name);
    let encoded_name: String = form_urlencoded::byte_serialize(file_name.as_bytes()).collect();
    let url = format!("http://{lan_ip}:{port}/{token}/{encoded_name}");

    ACTIVE_BEAMS.fetch_add(1, Ordering::AcqRel);
    let active_clients = Arc::new(AtomicUsize::new(0));
    let serve_encoded = encoded_name.clone();

    let spawn_res = std::thread::Builder::new()
        .name("hoff-lan-file-beam".to_string())
        .spawn(move || {
            let _beam_guard = ActiveGuard(&ACTIVE_BEAMS);
            let started = Instant::now();
            let mut served_count = 0usize;

            while started.elapsed() < SERVER_TTL && served_count < MAX_REQUESTS_PER_BEAM {
                match listener.accept() {
                    Ok((stream, _addr)) => {
                        if active_clients.load(Ordering::Acquire) >= MAX_CONCURRENT_CLIENTS {
                            drop(stream);
                            continue;
                        }
                        served_count += 1;
                        active_clients.fetch_add(1, Ordering::AcqRel);
                        let clients_ref = Arc::clone(&active_clients);
                        let p = path.clone();
                        let tok = token.clone();
                        let s_name = safe_name.clone();
                        let e_name = serve_encoded.clone();
                        std::thread::spawn(move || {
                            let _client_guard = ActiveGuard(&clients_ref);
                            handle_client(stream, &p, &tok, &s_name, &e_name, size);
                        });
                    }
                    Err(ref err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(60));
                    }
                    Err(_) => break,
                }
            }
        });

    if let Err(err) = spawn_res {
        ACTIVE_BEAMS.fetch_sub(1, Ordering::AcqRel);
        return Err(format!("failed to spawn LAN file thread: {err}"));
    }

    Ok((url, file_name, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_byte_sizes_cleanly() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(4096), "4 KB");
        assert_eq!(format_bytes(32_410_627), "30.9 MB");
    }

    #[test]
    fn sanitizes_header_filenames_against_crlf_injection() {
        assert_eq!(
            sanitize_header_filename("evil\r\nX-Inject: true\".exe"),
            "evil__X-Inject_ true_.exe"
        );
        assert_eq!(sanitize_header_filename("..."), "handoff.bin");
    }

    #[test]
    fn validates_tokens_in_constant_time() {
        let t1 = generate_token().unwrap();
        let t2 = generate_token().unwrap();
        assert_eq!(t1.len(), 32);
        assert_ne!(t1, t2);
        assert!(verify_request_token(&format!("/{t1}/file.bin"), &t1));
        assert!(!verify_request_token(&format!("/{t2}/file.bin"), &t1));
        assert!(!verify_request_token("/short/file.bin", &t1));
        assert!(!verify_request_token("no-leading-slash", &t1));
    }
}
