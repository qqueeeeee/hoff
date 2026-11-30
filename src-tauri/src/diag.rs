//! Diagnostics: an append-only log file in the app data dir (`hoff.log`, rotated at 2 MB) and the
//! optional `HOFF_PROFILE` test profile.
//!
//! Log lines never contain payloads, keys or file contents — only ids, kinds, sizes and errors — so the
//! file is safe to attach to a bug report.
//!
//! `HOFF_PROFILE=<name>` runs an isolated instance (own data dir, Downloads folder, single-instance
//! lock; no clipboard monitor, auto-copy or global shortcuts) and enables loopback-only test control
//! endpoints on the LAN server (see `lan.rs`). It exists for the end-to-end harness in `scripts/`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

static PROFILE: OnceLock<Option<String>> = OnceLock::new();
static LOG: Mutex<Option<(PathBuf, std::fs::File)>> = Mutex::new(None);

/// The test profile name, if `HOFF_PROFILE` is set to 1–32 chars of `[a-z0-9_-]`.
pub fn profile() -> Option<&'static str> {
    PROFILE
        .get_or_init(|| {
            std::env::var("HOFF_PROFILE").ok().filter(|p| {
                !p.is_empty()
                    && p.len() <= 32
                    && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
            })
        })
        .as_deref()
}

/// Opens `<dir>/hoff.log` for appending. Before this is called, `log` only writes to stderr.
pub fn init(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("hoff.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        let _ = std::fs::rename(&path, dir.join("hoff.log.1"));
    }
    if let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        if let Ok(mut guard) = LOG.lock() {
            *guard = Some((path, file));
        }
    }
}

pub fn log(msg: &str) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let line = format!("{}.{:03} {msg}\n", now.as_secs(), now.subsec_millis());
    eprint!("[hoff] {line}");
    if let Ok(mut guard) = LOG.lock() {
        if let Some((path, file)) = guard.as_mut() {
            let _ = file.write_all(line.as_bytes());
            if file.metadata().is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
                let rotated = path.with_extension("log.1");
                let _ = std::fs::rename(&*path, rotated);
                if let Ok(fresh) = std::fs::OpenOptions::new().create(true).append(true).open(&*path) {
                    *file = fresh;
                }
            }
        }
    }
}

#[macro_export]
macro_rules! hlog {
    ($($arg:tt)*) => { $crate::diag::log(&format!($($arg)*)) };
}
