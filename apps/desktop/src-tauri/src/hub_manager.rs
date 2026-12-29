//! Bundled Local Hub & Local Node sidecar lifecycle manager (100% MIT-compatible).
//!
//! Responsibilities:
//! - Loopback port selection (`18080` preferred, `18081..=18099` fallback, then ephemeral `0`)
//!   with 3-attempt spawn race retry and cryptographic `x-boky-boot-id` `/healthz` verification.
//! - Master vault key stored OUTSIDE `hub-data/` (`local-hub.key` `0600` on Unix; DPAPI-sealed
//!   `local-hub.key.dpapi` on Windows), passed once via `BOKY_VAULT_KEY` env and zeroed in Rust.
//! - Two-layer zero-orphan process lifecycle:
//!   - Layer 1: anonymous `ChildStdin` lifeline pipe (`BOKY_PARENT_WATCHDOG=stdin`) triggering
//!     clean SQLite WAL checkpoint shutdown on `"shutdown"`, `EOF`, Quit, or parent crash.
//!   - Layer 2: Linux `PR_SET_PDEATHSIG` + process group `kill(-pgid, SIGKILL)`, macOS process
//!     group + `ppid` poll, Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
//! - Bounded rotating log files (`logs/local-hub.log` 5 MiB, `logs/local-node.log` 2 MiB).
//! - Crash supervision (immediate stop on exit 2/78; 3 bounded retries for runtime crashes).
//! - Silent Local Node auto-enrollment (watches `/api/setup/state` -> completes loopback-only
//!   one-time bootstrap enrollment without ever prompting the user or showing device codes) and
//!   supervised Local Node sidecar with `BOKY_HUB_DATA_DIR` isolation.

use crate::bridge::{DesktopNodeStatus, NodeState, ServiceMode};
use crate::service;
use crate::settings::{self, LocalHubSettings, Settings};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const LOCAL_HUB_STATUS_EVENT: &str = "local-hub-status";

pub const HUB_LOG_FILE: &str = "local-hub.log";
pub const NODE_LOG_FILE: &str = "local-node.log";
pub const HUB_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const NODE_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
pub const HUB_LOG_TAIL_BYTES: usize = 48 * 1024;
pub const NODE_LOG_TAIL_BYTES: usize = 16 * 1024;

pub const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const HEALTHZ_TIMEOUT: Duration = Duration::from_secs(45);
const HEALTHZ_POLL_INTERVAL: Duration = Duration::from_millis(100);
const MAX_PORT_BIND_ATTEMPTS: usize = 3;
const MAX_CRASH_RETRIES: u32 = 3;
const HEALTHY_UPTIME_RESET: Duration = Duration::from_secs(60);
const CRASH_BACKOFF_MS: [u64; 3] = [500, 1_500, 3_000];
const EXIT_CONFIG_ERROR: i32 = 2;
const EXIT_MIGRATION_INCOMPATIBLE: i32 = 78;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalHubRunState {
    Stopped,
    Starting,
    Running,
    Stopping,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHubStatusPayload {
    pub configured: bool,
    pub state: LocalHubRunState,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub pid: Option<u32>,
    pub local_node_enabled: bool,
    pub local_node_state: NodeState,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHubLogsPayload {
    pub hub_log: String,
    pub node_log: String,
    pub data_dir: String,
}

/// 32-byte Vault master key zeroed with volatile writes on drop.
pub struct ZeroizingKey([u8; 32]);

impl ZeroizingKey {
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        for byte in &mut self.0 {
            // SAFETY: writing to our own valid mutable reference prevents dead-store elimination.
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
    }
}

fn zeroize_string(mut s: String) {
    // SAFETY: zeroing UTF-8 bytes (`0x00` is valid ASCII/UTF-8) before dropping.
    unsafe {
        for byte in s.as_bytes_mut() {
            std::ptr::write_volatile(byte, 0);
        }
    }
    drop(s);
}

/// High-entropy secret string zeroized with volatile writes on drop and redacted in `Debug`.
pub struct ZeroizingSecret(String);

impl ZeroizingSecret {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ZeroizingSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

impl Drop for ZeroizingSecret {
    fn drop(&mut self) {
        // SAFETY: zeroing UTF-8 bytes (`0x00` is valid ASCII/UTF-8) before dropping.
        unsafe {
            for byte in self.0.as_bytes_mut() {
                std::ptr::write_volatile(byte, 0);
            }
        }
    }
}

/// Generates a 256-bit cryptographically random one-time bootstrap secret (64 lowercase hex chars).
pub fn generate_local_bootstrap_secret() -> Result<ZeroizingSecret, String> {
    use std::fmt::Write as _;

    let mut raw = [0u8; 32];
    #[cfg(unix)]
    {
        let mut urandom = File::open("/dev/urandom")
            .map_err(|_| "Could not access system randomness for local node bootstrap.".to_string())?;
        urandom
            .read_exact(&mut raw)
            .map_err(|_| "Could not generate random bytes for local node bootstrap.".to_string())?;
    }
    #[cfg(windows)]
    {
        win32::fill_random(&mut raw)?;
    }
    let mut hex = String::with_capacity(64);
    for b in &raw {
        let _ = write!(&mut hex, "{b:02x}");
    }
    for b in &mut raw {
        // SAFETY: volatile zeroization of stack random buffer.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    Ok(ZeroizingSecret(hex))
}

/// Standard RFC 4648 base64 encoder (avoids adding an external crate).
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Bounded rotating file writer (`<path>` -> `<path>.1` when exceeding `max_bytes`).
pub struct RotatingFileWriter {
    path: PathBuf,
    max_bytes: u64,
    current_size: u64,
    file: Option<File>,
}

impl RotatingFileWriter {
    pub fn open(path: PathBuf, max_bytes: u64) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        let file = open_private_append(&path)?;
        let current_size = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            max_bytes: max_bytes.max(1024),
            current_size,
            file: Some(file),
        })
    }

    pub fn write_bytes(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if self.current_size.saturating_add(bytes.len() as u64) > self.max_bytes {
            self.rotate();
        }
        if self.file.is_none() {
            self.file = open_private_append(&self.path).ok();
            self.current_size = self
                .file
                .as_ref()
                .and_then(|f| f.metadata().ok())
                .map(|m| m.len())
                .unwrap_or(0);
        }
        if let Some(ref mut file) = self.file {
            if file.write_all(bytes).is_ok() {
                self.current_size = self.current_size.saturating_add(bytes.len() as u64);
            }
        }
    }

    fn rotate(&mut self) {
        self.file = None;
        let backup = PathBuf::from(format!("{}.1", self.path.display()));
        let _ = std::fs::remove_file(&backup);
        let _ = std::fs::rename(&self.path, &backup);
        self.current_size = 0;
        self.file = open_private_append(&self.path).ok();
    }
}

fn open_private_append(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(file)
}

/// Strips ASCII/Unicode control characters (keeping `\n` and `\t`) and redacts any generated
/// owner token banner lines before returning logs to the UI.
pub fn scrub_log_text(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch == '\n' || ch == '\t' || !ch.is_control() {
            cleaned.push(ch);
        }
    }
    let mut out = String::with_capacity(cleaned.len());
    let mut redact_next_non_blank = false;
    for (idx, line) in cleaned.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if redact_next_non_blank {
            if line.trim().is_empty() {
                out.push_str(line);
            } else {
                out.push_str("  [redacted-token]");
                redact_next_non_blank = false;
            }
            continue;
        }
        if line.contains("BOKY_LOCAL_NODE_BOOTSTRAP_SECRET")
            || line
                .to_ascii_lowercase()
                .contains("x-boky-local-bootstrap")
        {
            out.push_str("[redacted-bootstrap-secret]");
            continue;
        }
        if line.contains("BOKY_TOKEN was not set") {
            redact_next_non_blank = true;
        }
        out.push_str(line);
    }
    out
}

/// Reads up to the last `max_bytes` of `path` and scrubs control characters.
pub fn read_log_tail(path: &Path, max_bytes: usize) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let Ok(meta) = file.metadata() else {
        return String::new();
    };
    let len = meta.len();
    let start = len.saturating_sub(max_bytes as u64);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::with_capacity((len - start).min(max_bytes as u64) as usize);
    if file.take(max_bytes as u64).read_to_end(&mut buf).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&buf);
    scrub_log_text(&text)
}

fn spawn_log_drain<R: Read + Send + 'static>(
    mut reader: R,
    writer: Arc<Mutex<RotatingFileWriter>>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if let Ok(mut guard) = writer.lock() {
                        guard.write_bytes(&buf[..n]);
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

/// Selects an available TCP port on `bind_host`:
/// tries `preferred`, then `18081..=18099`, then OS-assigned ephemeral port `0`.
pub fn select_available_port(
    bind_host: &str,
    preferred: u16,
    skip: &HashSet<u16>,
) -> Result<u16, String> {
    let mut candidates = Vec::with_capacity(20);
    if preferred != 0 && !skip.contains(&preferred) {
        candidates.push(preferred);
    }
    for port in 18081..=18099 {
        if port != preferred && !skip.contains(&port) {
            candidates.push(port);
        }
    }
    for port in candidates {
        if let Ok(listener) = TcpListener::bind((bind_host, port)) {
            let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port);
            drop(listener);
            return Ok(bound);
        }
    }
    let listener = TcpListener::bind((bind_host, 0))
        .map_err(|_| "Could not find a free local port for BokyBot Hub.".to_string())?;
    let port = listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|_| "Could not read the local port assigned by the OS.".to_string())?;
    drop(listener);
    Ok(port)
}

/// Atomically updates `<node_home>/device.json`'s `"hub"` field when the Local Hub moved to a new
/// loopback port, preserving Ed25519 keys, `hubKeyId`, and certificate intact.
pub fn sync_local_node_identity_port(node_home: &Path, active_port: u16) -> Result<bool, String> {
    let path = node_home.join(settings::IDENTITY_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(false);
    };
    let mut val: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| "local device identity is invalid JSON".to_string())?;
    let Some(existing_hub) = val.get("hub").and_then(|v| v.as_str()) else {
        return Ok(false);
    };
    let Some(parsed) = sidecar::parse_hub(existing_hub) else {
        return Ok(false);
    };
    if parsed.scheme() != "http"
        || !parsed
            .host_str()
            .is_some_and(settings::is_loopback_bind_host)
    {
        return Ok(false);
    }
    let target = format!("http://127.0.0.1:{active_port}");
    if sidecar::canonical_origin(&parsed) == target {
        return Ok(false);
    }
    if let Some(obj) = val.as_object_mut() {
        obj.insert("hub".to_string(), serde_json::Value::String(target));
    }
    let mut json = serde_json::to_string_pretty(&val)
        .map_err(|_| "failed to serialize updated device identity".to_string())?;
    json.push('\n');
    settings::write_atomic(&path, json.as_bytes(), 0o600)
        .map_err(|_| "failed to persist updated local device identity".to_string())?;
    Ok(true)
}

/// Ensures the 32-byte Local Hub Vault master key exists OUTSIDE `hub-data/`.
/// - Unix: `<app_data_dir>/local-hub.key` (`0600`, rejects symlinks via `symlink_metadata`).
/// - Windows: `<app_data_dir>/local-hub.key.dpapi` (Win32 DPAPI `CryptProtectData`).
pub fn ensure_master_key(app_data_dir: &Path) -> Result<ZeroizingKey, String> {
    std::fs::create_dir_all(app_data_dir)
        .map_err(|_| "Could not create BokyBot app data directory.".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(app_data_dir, std::fs::Permissions::from_mode(0o700));
        ensure_master_key_unix(app_data_dir)
    }
    #[cfg(windows)]
    {
        ensure_master_key_windows(app_data_dir)
    }
}

#[cfg(unix)]
fn ensure_master_key_unix(app_data_dir: &Path) -> Result<ZeroizingKey, String> {
    use std::os::unix::fs::OpenOptionsExt;

    let key_path = app_data_dir.join("local-hub.key");
    match std::fs::symlink_metadata(&key_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err("Refusing to read local-hub.key because it is not a regular file.".to_string());
            }
            let mut opts = OpenOptions::new();
            opts.read(true).custom_flags(libc::O_NOFOLLOW);
            let file = opts
                .open(&key_path)
                .map_err(|_| "Could not open local-hub.key.".to_string())?;
            let mut buf = Vec::new();
            file.take(64)
                .read_to_end(&mut buf)
                .map_err(|_| "Could not read local-hub.key.".to_string())?;
            if buf.len() != 32 {
                return Err("local-hub.key has an unexpected length.".to_string());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&buf);
            for b in &mut buf {
                unsafe { std::ptr::write_volatile(b, 0) };
            }
            Ok(ZeroizingKey(key))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut key = [0u8; 32];
            let mut urandom = File::open("/dev/urandom")
                .map_err(|_| "Could not access system randomness for local-hub.key.".to_string())?;
            urandom
                .read_exact(&mut key)
                .map_err(|_| "Could not generate random bytes for local-hub.key.".to_string())?;
            let tmp_path = app_data_dir.join(format!(".local-hub.key.tmp.{}", std::process::id()));
            let _ = std::fs::remove_file(&tmp_path);
            let mut tmp_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|_| "Could not create temporary local-hub.key.".to_string())?;
            tmp_file
                .write_all(&key)
                .and_then(|_| tmp_file.sync_all())
                .map_err(|_| {
                    let _ = std::fs::remove_file(&tmp_path);
                    "Could not write local-hub.key.".to_string()
                })?;
            drop(tmp_file);
            match std::fs::hard_link(&tmp_path, &key_path) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    if let Ok(dir_file) = File::open(app_data_dir) {
                        let _ = dir_file.sync_all();
                    }
                    Ok(ZeroizingKey(key))
                }
                Err(link_err) if link_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let _ = std::fs::remove_file(&tmp_path);
                    // Another process raced and created the key first; read and use theirs.
                    ensure_master_key_unix(app_data_dir)
                }
                Err(_) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    Err("Could not link local-hub.key.".to_string())
                }
            }
        }
        Err(_) => Err("Could not inspect local-hub.key.".to_string()),
    }
}

#[cfg(windows)]
fn ensure_master_key_windows(app_data_dir: &Path) -> Result<ZeroizingKey, String> {
    let key_path = app_data_dir.join("local-hub.key.dpapi");
    if key_path.exists() {
        let sealed = std::fs::read(&key_path)
            .map_err(|_| "Could not read local-hub.key.dpapi.".to_string())?;
        let mut plain = win32::dpapi_unprotect(&sealed)?;
        if plain.len() != 32 {
            for b in &mut plain {
                unsafe { std::ptr::write_volatile(b, 0) };
            }
            return Err("local-hub.key.dpapi unsealed to an unexpected length.".to_string());
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&plain);
        for b in &mut plain {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        return Ok(ZeroizingKey(key));
    }

    let mut key = [0u8; 32];
    win32::fill_random(&mut key)?;
    let sealed = win32::dpapi_protect(&key)?;
    match OpenOptions::new().write(true).create_new(true).open(&key_path) {
        Ok(mut f) => {
            f.write_all(&sealed)
                .and_then(|_| f.sync_all())
                .map_err(|_| "Could not save local-hub.key.dpapi.".to_string())?;
            Ok(ZeroizingKey(key))
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            ensure_master_key_windows(app_data_dir)
        }
        Err(_) => Err("Could not save local-hub.key.dpapi.".to_string()),
    }
}

#[cfg(windows)]
mod win32 {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x01;
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
        fn LocalFree(h_mem: Handle) -> Handle;
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: Handle,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }

    pub struct JobObject(Handle);

    // SAFETY: Win32 Job Object handles are kernel handles safe to send/share when synchronized.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn create() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self(handle))
            }
        }

        pub fn assign(&self, child: &Child) {
            unsafe {
                let _ = AssignProcessToJobObject(self.0, child.as_raw_handle());
            }
        }

        pub fn terminate(&self) {
            unsafe {
                let _ = TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub fn fill_random(buf: &mut [u8]) -> Result<(), String> {
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status == 0 {
            Ok(())
        } else {
            Err("Windows BCryptGenRandom failed.".to_string())
        }
    }

    pub fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: plain.len() as u32,
            pb_data: plain.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return Err("Windows DPAPI CryptProtectData failed.".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(output.pb_data.cast::<c_void>());
        }
        Ok(result)
    }

    pub fn dpapi_unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: sealed.len() as u32,
            pb_data: sealed.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return Err("Windows DPAPI CryptUnprotectData failed.".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts_mut(output.pb_data, output.cb_data as usize) };
        let result = slice.to_vec();
        for b in slice {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        unsafe {
            LocalFree(output.pb_data.cast::<c_void>());
        }
        Ok(result)
    }
}

/// OS-enforced exclusive lock file preventing two BokyBot desktop instances from sharing one
/// local Hub SQLite database simultaneously. Automatically released by the kernel on exit/crash.
pub struct InstanceLock {
    _file: File,
}

impl InstanceLock {
    pub fn acquire(dir: &Path, filename: &str) -> Result<Self, String> {
        std::fs::create_dir_all(dir)
            .map_err(|_| "Could not create local BokyBot data folder.".to_string())?;
        let path = dir.join(filename);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            use std::os::unix::io::AsRawFd;
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&path)
                .map_err(|_| "Could not open local Hub lock file.".to_string())?;
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc != 0 {
                return Err(
                    "Another BokyBot Local Hub instance is already using this data folder."
                        .to_string(),
                );
            }
            Ok(Self { _file: file })
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(&path)
                .map_err(|_| {
                    "Another BokyBot Local Hub instance is already using this data folder."
                        .to_string()
                })?;
            Ok(Self { _file: file })
        }
    }
}

/// A supervised child process protected by Layer 1 (`ChildStdin` lifeline) and Layer 2 (OS kill).
pub struct ManagedChild {
    child: Child,
    stdin: Option<ChildStdin>,
    pid: u32,
    reaped: bool,
    #[cfg(unix)]
    pgid: i32,
    #[cfg(windows)]
    job: Option<win32::JobObject>,
}

impl ManagedChild {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        let res = self.child.try_wait();
        if matches!(res, Ok(Some(_))) {
            self.reaped = true;
        }
        res
    }

    /// Kills any surviving grandchild processes in the child's process group / Windows Job Object.
    pub fn kill_process_tree(&mut self) {
        #[cfg(unix)]
        {
            if self.pgid > 0 {
                unsafe {
                    libc::kill(-self.pgid, libc::SIGKILL);
                }
            }
        }
        #[cfg(windows)]
        if let Some(ref job) = self.job {
            job.terminate();
        }
    }

    /// Initiates graceful shutdown without blocking (used to signal Hub + Node in parallel).
    pub fn signal_stop(&mut self) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.write_all(b"shutdown\n");
            let _ = stdin.flush();
            drop(stdin);
        }
        #[cfg(unix)]
        {
            if self.pgid > 0 {
                unsafe {
                    libc::kill(-self.pgid, libc::SIGTERM);
                }
            }
        }
    }

    /// Sends `"shutdown\n"` over the lifeline pipe, closes stdin (triggering EOF), sends `SIGTERM`
    /// on Unix, waits up to `timeout` for clean exit/reap, and escalates to OS hard kill.
    pub fn stop_graceful(&mut self, timeout: Duration) {
        self.signal_stop();
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.try_wait() {
                Ok(Some(_)) => {
                    self.kill_process_tree();
                    return;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        self.force_kill();
    }

    pub fn force_kill(&mut self) {
        self.stdin = None;
        self.kill_process_tree();
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.reaped = true;
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if !self.reaped {
            if !matches!(self.child.try_wait(), Ok(Some(_))) {
                self.force_kill();
            } else {
                self.kill_process_tree();
                self.reaped = true;
            }
        }
    }
}

fn configure_child_lifecycle(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
        #[cfg(target_os = "linux")]
        {
            // Note: PR_SET_PDEATHSIG fires when the spawning thread exits, so callers MUST spawn
            // from a long-lived Tokio worker thread (never a short-lived spawn_blocking thread).
            let parent_pid = unsafe { libc::getpid() };
            // SAFETY: `prctl`, `getppid`, and `_exit` are async-signal-safe syscalls.
            unsafe {
                cmd.pre_exec(move || {
                    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                    if libc::getppid() != parent_pid {
                        libc::_exit(1);
                    }
                    Ok(())
                });
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

fn spawn_managed_child(
    bin: &Path,
    args: &[String],
    env: &[(String, String)],
    work_dir: &Path,
    log_path: PathBuf,
    log_max_bytes: u64,
) -> Result<ManagedChild, String> {
    let mut cmd = service::new_hidden_command(bin);
    cmd.args(args)
        .current_dir(work_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Strip inherited BOKY_* variables from the user's shell so external env cannot override
    // Local Hub security settings, paths, or vault configuration.
    for (k, _) in std::env::vars() {
        if k.starts_with("BOKY_") {
            cmd.env_remove(k);
        }
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    configure_child_lifecycle(&mut cmd);

    #[cfg(windows)]
    let job = win32::JobObject::create();

    let mut child = cmd
        .spawn()
        .map_err(|_| "Could not start the bundled BokyBot runtime process.".to_string())?;

    #[cfg(windows)]
    if let Some(ref j) = job {
        j.assign(&child);
    }

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Ok(writer) = RotatingFileWriter::open(log_path, log_max_bytes) {
        let shared = Arc::new(Mutex::new(writer));
        if let Some(out) = stdout {
            spawn_log_drain(out, Arc::clone(&shared));
        }
        if let Some(err) = stderr {
            spawn_log_drain(err, shared);
        }
    }

    Ok(ManagedChild {
        child,
        stdin,
        pid,
        reaped: false,
        #[cfg(unix)]
        pgid: pid as i32,
        #[cfg(windows)]
        job,
    })
}

/// Resolves the bundled `bokybot-runtime` sidecar binary path.
pub fn resolve_runtime_binary() -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|_| "Could not locate the BokyBot desktop executable.".to_string())?;
    let dir = exe
        .parent()
        .ok_or_else(|| "Could not determine the BokyBot application directory.".to_string())?;

    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let direct = dir.join(format!("bokybot-runtime{suffix}"));
    if direct.is_file() {
        return Ok(direct);
    }

    // Tauri dev/test fallback only (never active in release bundles to prevent binary planting).
    #[cfg(debug_assertions)]
    {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let s = name.to_string_lossy();
                if s.starts_with("bokybot-runtime") && entry.path().is_file() {
                    return Ok(entry.path());
                }
            }
        }

        let dev_binaries = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
        if let Ok(entries) = std::fs::read_dir(&dev_binaries) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let s = name.to_string_lossy();
                if s.starts_with("bokybot-runtime-") && entry.path().is_file() {
                    return Ok(entry.path());
                }
            }
        }
    }

    Err("The bundled BokyBot runtime binary is missing from this installation.".to_string())
}

/// Resolves the read-only `<resource_dir>/hub` directory staged by `sidecar.ts`.
pub fn resolve_hub_resources_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let candidate = res_dir.join("hub");
        if candidate.join("ui").join("index.html").is_file() {
            return Ok(candidate);
        }
    }
    #[cfg(debug_assertions)]
    {
        let dev_res = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("hub");
        if dev_res.join("ui").join("index.html").is_file() {
            return Ok(dev_res);
        }
    }
    Err("Bundled BokyBot Hub resources are missing from this installation.".to_string())
}

fn build_allowed_origins(local: &LocalHubSettings, active_port: u16) -> String {
    let mut origins = vec![format!("http://127.0.0.1:{active_port}")];
    for origin in &local.allowed_origins {
        if !origins.iter().any(|existing| existing == origin) {
            origins.push(origin.clone());
        }
    }
    origins.join(",")
}

fn build_loopback_http_client() -> Result<reqwest::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|_| "Could not initialize local HTTP health client.".to_string())
}

fn health_check_host(bind_host: &str) -> String {
    if bind_host == "0.0.0.0" || bind_host == "::" || bind_host == "[::]" {
        "127.0.0.1".to_string()
    } else if bind_host.contains(':') && !bind_host.starts_with('[') {
        format!("[{bind_host}]")
    } else {
        bind_host.to_string()
    }
}

struct HubManagerInner {
    state: LocalHubRunState,
    port: Option<u16>,
    url: Option<String>,
    boot_id: Option<String>,
    local_bootstrap_secret: Option<ZeroizingSecret>,
    error: Option<String>,
    hub_child: Option<ManagedChild>,
    node_child: Option<ManagedChild>,
    node_state: NodeState,
    node_error: Option<String>,
    node_installing: bool,
    hub_gen: u64,
    node_gen: u64,
    consecutive_crashes: u32,
    started_at: Option<Instant>,
    instance_lock: Option<InstanceLock>,
    stop_in_flight: u32,
}

impl Default for HubManagerInner {
    fn default() -> Self {
        Self {
            state: LocalHubRunState::Stopped,
            port: None,
            url: None,
            boot_id: None,
            local_bootstrap_secret: None,
            error: None,
            hub_child: None,
            node_child: None,
            node_state: NodeState::NotInstalled,
            node_error: None,
            node_installing: false,
            hub_gen: 0,
            node_gen: 0,
            consecutive_crashes: 0,
            started_at: None,
            instance_lock: None,
            stop_in_flight: 0,
        }
    }
}

/// Returns the local (non-roaming on Windows) data directory for Local Hub SQLite DB, logs, keys,
/// and node identities. Identical to `app_data_dir()` on Linux and macOS.
pub fn local_storage_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|_| "BokyBot has no local application data folder.".to_string())
}

pub struct HubManager {
    inner: Arc<Mutex<HubManagerInner>>,
    shutting_down: Arc<AtomicBool>,
    next_boot_seq: AtomicU64,
}

impl Default for HubManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HubManagerInner::default())),
            shutting_down: Arc::new(AtomicBool::new(false)),
            next_boot_seq: AtomicU64::new(1),
        }
    }
}

impl HubManager {
    pub fn status_payload(&self, settings: &Settings, app_data_dir: Option<&Path>) -> LocalHubStatusPayload {
        let guard = self.inner.lock().unwrap();
        let configured =
            settings.local_hub.enabled || settings::find_local_hub(settings).is_some();
        let paired = app_data_dir
            .and_then(|d| settings::node_home_for(d, settings::LOCAL_HUB_ID))
            .is_some_and(|h| h.join(settings::IDENTITY_FILE).is_file());

        let local_node_state = compute_local_node_state(
            settings.local_hub.local_node_enabled,
            guard.node_installing,
            guard.node_child.is_some(),
            paired,
            guard.node_error.as_deref(),
        );

        let port = guard
            .port
            .or_else(|| configured.then_some(settings.local_hub.preferred_port));
        let url = guard.url.clone().or_else(|| {
            if matches!(guard.state, LocalHubRunState::Starting | LocalHubRunState::Running) {
                port.map(|p| format!("http://127.0.0.1:{p}"))
            } else {
                None
            }
        });
        let pid = guard.hub_child.as_ref().map(ManagedChild::pid);

        LocalHubStatusPayload {
            configured,
            state: guard.state,
            port,
            url,
            pid,
            local_node_enabled: settings.local_hub.local_node_enabled,
            local_node_state,
            error: guard.error.clone(),
        }
    }

    pub fn tray_state(&self, settings: &Settings) -> crate::TrayLocalHubState {
        let configured =
            settings.local_hub.enabled || settings::find_local_hub(settings).is_some();
        if !configured {
            return crate::TrayLocalHubState::NotConfigured;
        }
        let guard = self.inner.lock().unwrap();
        match guard.state {
            LocalHubRunState::Stopped => crate::TrayLocalHubState::Stopped,
            LocalHubRunState::Starting => crate::TrayLocalHubState::Starting,
            LocalHubRunState::Running => crate::TrayLocalHubState::Running {
                port: guard.port.unwrap_or(settings.local_hub.preferred_port),
            },
            LocalHubRunState::Stopping => crate::TrayLocalHubState::Stopping,
            LocalHubRunState::Error => crate::TrayLocalHubState::Error,
        }
    }

    pub fn active_url(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap();
        if guard.state == LocalHubRunState::Running {
            guard.url.clone()
        } else {
            None
        }
    }

    pub fn local_node_desktop_status(
        &self,
        settings: &Settings,
        app_data_dir: Option<&Path>,
        app_version: String,
    ) -> DesktopNodeStatus {
        let guard = self.inner.lock().unwrap();
        let device_id = app_data_dir
            .and_then(|d| settings::node_home_for(d, settings::LOCAL_HUB_ID))
            .and_then(|home| std::fs::read_to_string(home.join(settings::IDENTITY_FILE)).ok())
            .and_then(|text| sidecar::device_id_from_identity(&text));
        let paired = device_id.is_some();
        let enabled = settings.local_hub.local_node_enabled;
        let state = compute_local_node_state(
            enabled,
            guard.node_installing,
            guard.node_child.is_some(),
            paired,
            guard.node_error.as_deref(),
        );
        DesktopNodeStatus {
            state,
            service_mode: if enabled {
                ServiceMode::Sidecar
            } else {
                ServiceMode::None
            },
            installed: enabled,
            paired,
            version: Some(app_version),
            device_id,
            error: guard.node_error.clone(),
        }
    }

    pub fn read_logs(&self, app_data_dir: &Path) -> LocalHubLogsPayload {
        let logs_dir = app_data_dir.join("logs");
        LocalHubLogsPayload {
            hub_log: read_log_tail(&logs_dir.join(HUB_LOG_FILE), HUB_LOG_TAIL_BYTES),
            node_log: read_log_tail(&logs_dir.join(NODE_LOG_FILE), NODE_LOG_TAIL_BYTES),
            data_dir: app_data_dir.join("hub-data").display().to_string(),
        }
    }

    fn next_boot_id(&self) -> String {
        use sha2::{Digest, Sha256};
        use std::fmt::Write as _;

        let seq = self.next_boot_seq.fetch_add(1, Ordering::Relaxed);
        let mut hasher = Sha256::new();
        hasher.update(seq.to_le_bytes());
        hasher.update(std::process::id().to_le_bytes());
        hasher.update(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
                .to_le_bytes(),
        );
        #[cfg(unix)]
        {
            if let Ok(mut f) = File::open("/dev/urandom") {
                let mut buf = [0u8; 32];
                if f.read_exact(&mut buf).is_ok() {
                    hasher.update(buf);
                }
            }
        }
        #[cfg(windows)]
        {
            let mut buf = [0u8; 32];
            if win32::fill_random(&mut buf).is_ok() {
                hasher.update(buf);
            }
        }
        let digest = hasher.finalize();
        let mut out = String::with_capacity(64);
        for b in digest {
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }

    /// Starts the Local Hub asynchronously if not already running or starting.
    /// Returns immediately with the current `LocalHubStatusPayload` (`Starting` or `Running`).
    pub fn start_async(&self, app: &AppHandle, open_when_ready: bool) -> LocalHubStatusPayload {
        let settings = app.state::<crate::AppSettings>().snapshot();
        let app_data_dir = local_storage_dir(app).ok();

        let generation = {
            let mut guard = self.inner.lock().unwrap();
            if guard.state == LocalHubRunState::Running {
                let url_opt = guard.url.clone();
                drop(guard);
                if open_when_ready {
                    if let Some(url) = url_opt {
                        navigate_main_to_local_hub(app, &url);
                    }
                }
                return self.status_payload(&settings, app_data_dir.as_deref());
            }
            if guard.state == LocalHubRunState::Starting {
                drop(guard);
                return self.status_payload(&settings, app_data_dir.as_deref());
            }
            guard.hub_gen = guard.hub_gen.wrapping_add(1);
            guard.state = LocalHubRunState::Starting;
            guard.boot_id = None;
            guard.local_bootstrap_secret = None;
            guard.error = None;
            guard.consecutive_crashes = 0;
            guard.hub_gen
        };

        emit_status_and_rebuild_tray(app);

        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            run_hub_boot_and_supervise(app_clone, generation, open_when_ready).await;
        });

        self.status_payload(&settings, app_data_dir.as_deref())
    }

    /// Stops the Local Hub and Local Node sidecar gracefully in the background.
    pub fn stop_async(&self, app: &AppHandle) -> LocalHubStatusPayload {
        self.stop_inner(app, false)
    }

    /// Cancels an uncommitted or in-flight Local Hub setup, stopping any running or starting
    /// Hub and Node sidecars cleanly and resetting Local Hub runtime fields.
    pub fn cancel_setup_async(&self, app: &AppHandle) -> LocalHubStatusPayload {
        self.stop_inner(app, true)
    }

    fn stop_inner(&self, app: &AppHandle, reset_setup: bool) -> LocalHubStatusPayload {
        let settings = app.state::<crate::AppSettings>().snapshot();
        let app_data_dir = local_storage_dir(app).ok();

        let (hub_child, node_child, instance_lock, had_children) = {
            let mut guard = self.inner.lock().unwrap();
            guard.hub_gen = guard.hub_gen.wrapping_add(1);
            guard.node_gen = guard.node_gen.wrapping_add(1);
            guard.boot_id = None;
            guard.local_bootstrap_secret = None;
            guard.error = None;
            guard.node_installing = false;
            guard.node_error = None;
            guard.consecutive_crashes = 0;
            guard.started_at = None;
            let hub_child = guard.hub_child.take();
            let node_child = guard.node_child.take();
            let instance_lock = guard.instance_lock.take();
            let had_children = hub_child.is_some() || node_child.is_some();
            if reset_setup {
                guard.port = None;
                guard.url = None;
                guard.node_state = NodeState::NotInstalled;
            }
            if had_children {
                guard.state = LocalHubRunState::Stopping;
                guard.stop_in_flight = guard.stop_in_flight.saturating_add(1);
            } else {
                guard.state = LocalHubRunState::Stopped;
                guard.url = None;
                if !reset_setup {
                    guard.node_state = NodeState::Stopped;
                }
            }
            (hub_child, node_child, instance_lock, had_children)
        };

        app.state::<crate::ActiveLoginProcess>().stop();
        emit_status_and_rebuild_tray(app);

        if had_children {
            let inner = Arc::clone(&self.inner);
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    if let Some(mut node) = node_child {
                        node.stop_graceful(Duration::from_secs(3));
                    }
                    if let Some(mut hub) = hub_child {
                        hub.stop_graceful(GRACEFUL_SHUTDOWN_TIMEOUT);
                    }
                    drop(instance_lock);
                })
                .await;

                {
                    let mut guard = inner.lock().unwrap();
                    guard.stop_in_flight = guard.stop_in_flight.saturating_sub(1);
                    if guard.state == LocalHubRunState::Stopping {
                        guard.state = LocalHubRunState::Stopped;
                        guard.url = None;
                        if reset_setup {
                            guard.port = None;
                            guard.node_state = NodeState::NotInstalled;
                        } else {
                            guard.node_state = NodeState::Stopped;
                        }
                    }
                }
                emit_status_and_rebuild_tray(&app_clone);
                crate::deliver_status_to_main(&app_clone);
            });
        } else {
            drop(instance_lock);
            crate::deliver_status_to_main(app);
        }

        self.status_payload(&settings, app_data_dir.as_deref())
    }

    /// Queries the running Local Hub's `/api/setup/state` over loopback and returns `true` only
    /// when the Hub explicitly reports it has no owner yet (`{"state":"open"}`).
    pub async fn is_local_hub_open(&self) -> bool {
        let port = {
            let guard = self.inner.lock().unwrap();
            if guard.state != LocalHubRunState::Running {
                return false;
            }
            guard.port
        };
        let Some(port) = port else {
            return false;
        };
        let Ok(client) = build_loopback_http_client() else {
            return false;
        };
        let url = format!("http://127.0.0.1:{port}/api/setup/state");
        let Ok(resp) = client.get(&url).send().await else {
            return false;
        };
        if !resp.status().is_success() {
            return false;
        }
        let Ok(body) = resp.text().await else {
            return false;
        };
        is_setup_state_open(&body)
    }

    /// Restarts the Local Hub cleanly in the background.
    pub fn restart_async(&self, app: &AppHandle, open_when_ready: bool) -> LocalHubStatusPayload {
        let settings = app.state::<crate::AppSettings>().snapshot();
        let app_data_dir = local_storage_dir(app).ok();

        let (generation, hub_child, node_child) = {
            let mut guard = self.inner.lock().unwrap();
            guard.hub_gen = guard.hub_gen.wrapping_add(1);
            guard.node_gen = guard.node_gen.wrapping_add(1);
            guard.state = LocalHubRunState::Starting;
            guard.boot_id = None;
            guard.local_bootstrap_secret = None;
            guard.error = None;
            guard.node_installing = false;
            guard.node_error = None;
            guard.consecutive_crashes = 0;
            (guard.hub_gen, guard.hub_child.take(), guard.node_child.take())
        };

        app.state::<crate::ActiveLoginProcess>().stop();
        emit_status_and_rebuild_tray(app);

        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if let Some(mut node) = node_child {
                    node.stop_graceful(Duration::from_secs(3));
                }
                if let Some(mut hub) = hub_child {
                    hub.stop_graceful(GRACEFUL_SHUTDOWN_TIMEOUT);
                }
            })
            .await;
            run_hub_boot_and_supervise(app_clone, generation, open_when_ready).await;
        });

        self.status_payload(&settings, app_data_dir.as_deref())
    }

    /// Updates the Local Node sidecar according to `enabled`:
    /// starts pairing/sidecar if Local Hub is running and `enabled == true`, or stops it cleanly.
    pub fn sync_local_node(&self, app: &AppHandle, enabled: bool) {
        if !enabled {
            let node_child = {
                let mut guard = self.inner.lock().unwrap();
                guard.node_gen = guard.node_gen.wrapping_add(1);
                guard.node_installing = false;
                guard.node_error = None;
                guard.node_state = NodeState::NotInstalled;
                guard.node_child.take()
            };
            app.state::<crate::ActiveLoginProcess>().stop();
            app.state::<crate::LoginOutput>().0.lock().unwrap().clear();
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    if let Some(mut node) = node_child {
                        node.stop_graceful(Duration::from_secs(3));
                    }
                })
                .await;
                emit_status_and_rebuild_tray(&app_clone);
                crate::deliver_status_to_main(&app_clone);
            });
            return;
        }

        let running_port = {
            let guard = self.inner.lock().unwrap();
            if guard.state == LocalHubRunState::Running {
                guard.port
            } else {
                None
            }
        };
        if let Some(port) = running_port {
            self.start_local_node_supervisor(app, port);
        }
    }

    /// Restarts just the supervised Local Node sidecar while the Local Hub stays running.
    pub fn restart_local_node(&self, app: &AppHandle) {
        let (running_port, old_node) = {
            let mut guard = self.inner.lock().unwrap();
            guard.node_gen = guard.node_gen.wrapping_add(1);
            guard.node_error = None;
            let port = if guard.state == LocalHubRunState::Running {
                guard.port
            } else {
                None
            };
            (port, guard.node_child.take())
        };
        app.state::<crate::ActiveLoginProcess>().stop();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if let Some(mut node) = old_node {
                    node.stop_graceful(Duration::from_secs(3));
                }
            })
            .await;
            if let Some(port) = running_port {
                app_clone
                    .state::<HubManager>()
                    .start_local_node_supervisor(&app_clone, port);
            }
        });
    }

    fn start_local_node_supervisor(&self, app: &AppHandle, port: u16) {
        let (node_gen, old_node) = {
            let mut guard = self.inner.lock().unwrap();
            guard.node_gen = guard.node_gen.wrapping_add(1);
            guard.node_error = None;
            (guard.node_gen, guard.node_child.take())
        };
        app.state::<crate::ActiveLoginProcess>().stop();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(mut node) = old_node {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    node.stop_graceful(Duration::from_secs(3));
                })
                .await;
            }
            run_local_node_lifecycle(app_clone, port, node_gen).await;
        });
    }

    /// Synchronous graceful shutdown invoked on `RunEvent::Exit` and Unix signals.
    pub fn shutdown_blocking(&self, timeout: Duration) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        let (mut hub_child, mut node_child, _lock) = {
            let mut guard = self.inner.lock().unwrap();
            guard.hub_gen = guard.hub_gen.wrapping_add(1);
            guard.node_gen = guard.node_gen.wrapping_add(1);
            guard.state = LocalHubRunState::Stopped;
            guard.boot_id = None;
            guard.local_bootstrap_secret = None;
            (
                guard.hub_child.take(),
                guard.node_child.take(),
                guard.instance_lock.take(),
            )
        };
        // Signal both processes first so they shut down in parallel within one shared deadline.
        if let Some(ref mut node) = node_child {
            node.signal_stop();
        }
        if let Some(ref mut hub) = hub_child {
            hub.signal_stop();
        }
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let node_done = node_child
                .as_mut()
                .map(|n| !matches!(n.try_wait(), Ok(None)))
                .unwrap_or(true);
            let hub_done = hub_child
                .as_mut()
                .map(|h| !matches!(h.try_wait(), Ok(None)))
                .unwrap_or(true);
            if node_done && hub_done {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if let Some(ref mut node) = node_child {
            if matches!(node.try_wait(), Ok(None)) {
                node.force_kill();
            } else {
                node.kill_process_tree();
            }
        }
        if let Some(ref mut hub) = hub_child {
            if matches!(hub.try_wait(), Ok(None)) {
                hub.force_kill();
            } else {
                hub.kill_process_tree();
            }
        }
    }
}

fn compute_local_node_state(
    enabled: bool,
    installing: bool,
    child_running: bool,
    paired: bool,
    error: Option<&str>,
) -> NodeState {
    if installing {
        return NodeState::Installing;
    }
    if error.is_some() {
        return NodeState::Error;
    }
    if !enabled {
        return NodeState::NotInstalled;
    }
    if child_running && paired {
        NodeState::Running
    } else if paired {
        NodeState::Stopped
    } else {
        NodeState::Installing
    }
}

/// Emits `LocalHubStatusPayload` to `main` ONLY when `main` is on the local app origin,
/// and rebuilds the tray menu to reflect the latest Local Hub state.
pub fn emit_status_and_rebuild_tray(app: &AppHandle) {
    let settings = app.state::<crate::AppSettings>().snapshot();
    let app_data_dir = local_storage_dir(app).ok();
    let payload = app
        .state::<HubManager>()
        .status_payload(&settings, app_data_dir.as_deref());

    if let Some(window) = app.get_webview_window("main") {
        if window.url().ok().is_some_and(|u| sidecar::is_app_page(&u)) {
            let _ = app.emit_to("main", LOCAL_HUB_STATUS_EVENT, &payload);
        }
    }
    crate::tray::rebuild_menu(app);
}

fn navigate_main_to_local_hub(app: &AppHandle, url_str: &str) {
    let snapshot = app.state::<crate::AppSettings>().snapshot();
    if !snapshot.local_hub.enabled
        || snapshot.active_hub_id.as_deref() != Some(settings::LOCAL_HUB_ID)
    {
        return;
    }
    let Some(target) = sidecar::parse_hub(url_str) else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.navigate(target);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Parses a `/api/setup/state` JSON response and returns `true` only when `state == "open"`.
pub fn is_setup_state_open(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|val| val.get("state").and_then(|v| v.as_str()).map(str::to_string))
        .is_some_and(|state| state == "open")
}

fn navigate_main_to_diagnostics_if_on_local_hub(app: &AppHandle, local_url: Option<&str>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(current) = window.url() else {
        return;
    };
    let on_local_hub = local_url
        .and_then(sidecar::parse_hub)
        .is_some_and(|local| local.origin() == current.origin());
    let on_boot_splash = sidecar::is_app_page(&current)
        && current.query().is_some_and(|q| q.contains("boot=local"));
    if on_local_hub || on_boot_splash {
        let _ = window.navigate(sidecar::app_diagnostics_url());
    }
}

fn is_hub_gen_current(manager: &HubManager, generation: u64) -> bool {
    !manager.shutting_down.load(Ordering::SeqCst)
        && manager.inner.lock().unwrap().hub_gen == generation
}

fn is_node_gen_current(manager: &HubManager, node_gen: u64) -> bool {
    !manager.shutting_down.load(Ordering::SeqCst)
        && manager.inner.lock().unwrap().node_gen == node_gen
}

async fn run_hub_boot_and_supervise(app: AppHandle, generation: u64, mut open_when_ready: bool) {
    let manager = app.state::<HubManager>();
    loop {
        if !is_hub_gen_current(&manager, generation) {
            return;
        }

        match spawn_and_wait_healthy(&app, generation).await {
            Ok((port, url)) => {
                if !is_hub_gen_current(&manager, generation) {
                    return;
                }
                // Persist active port into the `"local"` HubEntry if changed, without ever
                // resurrecting a Local Hub setup that was cancelled mid-boot.
                let local_node_enabled = {
                    let app_settings = app.state::<crate::AppSettings>();
                    let mut settings_guard = app_settings.0.lock().unwrap();
                    if !is_hub_gen_current(&manager, generation)
                        || (!settings_guard.local_hub.enabled
                            && settings::find_local_hub(&settings_guard).is_none())
                    {
                        return;
                    }
                    let mut next = settings_guard.clone();
                    let prev_url = settings::find_local_hub(&next).map(|h| h.url.clone());
                    let prev_port = settings::find_local_hub(&next).and_then(|h| h.port);
                    next.local_hub.enabled = true;
                    let select = next.active_hub_id.as_deref() == Some(settings::LOCAL_HUB_ID)
                        || next.active_hub_id.is_none();
                    settings::upsert_local_hub(&mut next, port, None, select);
                    if prev_url.as_deref() != Some(url.as_str()) || prev_port != Some(port) {
                        if let Ok(dir) = app.path().app_data_dir() {
                            let _ = settings::save_settings(&dir, &next);
                        }
                    }
                    let enabled = next.local_hub.local_node_enabled;
                    *settings_guard = next;
                    enabled
                };

                {
                    let mut guard = manager.inner.lock().unwrap();
                    if guard.hub_gen != generation {
                        return;
                    }
                    guard.state = LocalHubRunState::Running;
                    guard.port = Some(port);
                    guard.url = Some(url.clone());
                    guard.error = None;
                    guard.started_at = Some(Instant::now());
                }

                emit_status_and_rebuild_tray(&app);

                if open_when_ready && is_hub_gen_current(&manager, generation) {
                    open_when_ready = false;
                    navigate_main_to_local_hub(&app, &url);
                }

                if local_node_enabled {
                    manager.start_local_node_supervisor(&app, port);
                }

                // Monitor the running Hub child until it exits or generation changes.
                let exit_code = monitor_hub_child(&app, generation).await;
                if !is_hub_gen_current(&manager, generation) {
                    return;
                }

                // Stop any running Local Node sidecar before restarting or entering Error.
                let old_node = {
                    let mut guard = manager.inner.lock().unwrap();
                    guard.node_gen = guard.node_gen.wrapping_add(1);
                    guard.boot_id = None;
                    guard.local_bootstrap_secret = None;
                    guard.node_child.take()
                };
                if let Some(mut node) = old_node {
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        node.stop_graceful(Duration::from_secs(2));
                    })
                    .await;
                }

                // Non-retryable exit codes fail immediately with safe fixed messages.
                if let Some(fatal_msg) = non_retryable_exit_message(exit_code) {
                    let local_url = {
                        let mut guard = manager.inner.lock().unwrap();
                        guard.state = LocalHubRunState::Error;
                        guard.error = Some(fatal_msg.to_string());
                        guard.url.clone()
                    };
                    emit_status_and_rebuild_tray(&app);
                    navigate_main_to_diagnostics_if_on_local_hub(&app, local_url.as_deref());
                    return;
                }

                let backoff_ms = {
                    let mut guard = manager.inner.lock().unwrap();
                    if guard
                        .started_at
                        .is_some_and(|t| t.elapsed() >= HEALTHY_UPTIME_RESET)
                    {
                        guard.consecutive_crashes = 0;
                    }
                    guard.consecutive_crashes = guard.consecutive_crashes.saturating_add(1);
                    if guard.consecutive_crashes > MAX_CRASH_RETRIES {
                        guard.state = LocalHubRunState::Error;
                        guard.error = Some(
                            "The local BokyBot Hub exited unexpectedly several times. Open Diagnostics to inspect its logs."
                                .to_string(),
                        );
                        None
                    } else {
                        guard.state = LocalHubRunState::Starting;
                        let idx = (guard.consecutive_crashes as usize - 1).min(CRASH_BACKOFF_MS.len() - 1);
                        Some(CRASH_BACKOFF_MS[idx])
                    }
                };

                let Some(wait_ms) = backoff_ms else {
                    let local_url = manager.inner.lock().unwrap().url.clone();
                    emit_status_and_rebuild_tray(&app);
                    navigate_main_to_diagnostics_if_on_local_hub(&app, local_url.as_deref());
                    return;
                };

                let prev_url = manager.inner.lock().unwrap().url.clone();
                if let Some(window) = app.get_webview_window("main") {
                    if let Ok(current) = window.url() {
                        let on_local = prev_url
                            .as_deref()
                            .and_then(sidecar::parse_hub)
                            .is_some_and(|local| local.origin() == current.origin());
                        if on_local {
                            open_when_ready = true;
                            let _ = window.navigate(sidecar::app_boot_local_url());
                        }
                    }
                }
                emit_status_and_rebuild_tray(&app);
                tokio::time::sleep(Duration::from_millis(wait_ms)).await;
            }
            Err(err_msg) => {
                if !is_hub_gen_current(&manager, generation) {
                    return;
                }
                let local_url = {
                    let mut guard = manager.inner.lock().unwrap();
                    guard.state = LocalHubRunState::Error;
                    guard.error = Some(err_msg);
                    guard.url.clone()
                };
                emit_status_and_rebuild_tray(&app);
                navigate_main_to_diagnostics_if_on_local_hub(&app, local_url.as_deref());
                return;
            }
        }
    }
}

pub fn non_retryable_exit_message(code: Option<i32>) -> Option<&'static str> {
    match code {
        Some(EXIT_CONFIG_ERROR) => Some(
            "The local BokyBot Hub could not start due to a configuration error. Open Diagnostics to view the logs.",
        ),
        Some(EXIT_MIGRATION_INCOMPATIBLE) => Some(
            "The local BokyBot database schema is incompatible with this app version. Open Diagnostics for details.",
        ),
        _ => None,
    }
}

async fn spawn_and_wait_healthy(app: &AppHandle, generation: u64) -> Result<(u16, String), String> {
    let manager = app.state::<HubManager>();
    let app_data_dir = local_storage_dir(app)?;
    // If a previous Stop / Cancel is still finishing graceful shutdown of an old child, wait
    // briefly so `local-hub.lock` and the preferred loopback port are cleanly released first.
    while manager.inner.lock().unwrap().stop_in_flight > 0 {
        if !is_hub_gen_current(&manager, generation) {
            return Err("Startup cancelled.".to_string());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if !is_hub_gen_current(&manager, generation) {
        return Err("Startup cancelled.".to_string());
    }
    {
        let mut guard = manager.inner.lock().unwrap();
        if guard.hub_gen != generation {
            return Err("Startup cancelled.".to_string());
        }
        if guard.instance_lock.is_none() {
            guard.instance_lock = Some(InstanceLock::acquire(&app_data_dir, "local-hub.lock")?);
        }
    }
    let runtime_bin = resolve_runtime_binary()?;
    let resources_dir = resolve_hub_resources_dir(app)?;
    let hub_data_dir = app_data_dir.join("hub-data");
    std::fs::create_dir_all(&hub_data_dir)
        .map_err(|_| "Could not create the local Hub data folder.".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&hub_data_dir, std::fs::Permissions::from_mode(0o700));
    }

    let settings = app.state::<crate::AppSettings>().snapshot();
    let local_cfg = settings.local_hub;
    let client = build_loopback_http_client()?;
    let mut tried_ports = HashSet::new();

    for attempt in 0..MAX_PORT_BIND_ATTEMPTS {
        if !is_hub_gen_current(&manager, generation) {
            return Err("Startup cancelled.".to_string());
        }

        let port = select_available_port(&local_cfg.bind_host, local_cfg.preferred_port, &tried_ports)?;
        tried_ports.insert(port);

        let boot_id = manager.next_boot_id();
        let bootstrap_secret = generate_local_bootstrap_secret()?;
        let master_key = ensure_master_key(&app_data_dir)?;
        let vault_key_b64 = base64_encode(master_key.as_bytes());
        drop(master_key);

        let origins = build_allowed_origins(&local_cfg, port);
        let app_version = app.package_info().version.to_string();
        let mut env = vec![
            ("BOKY_VERSION".to_string(), app_version),
            ("BOKY_HOST".to_string(), local_cfg.bind_host.clone()),
            ("BOKY_PORT".to_string(), port.to_string()),
            ("BOKY_DATA_DIR".to_string(), hub_data_dir.display().to_string()),
            (
                "BOKY_RESOURCES_DIR".to_string(),
                resources_dir.display().to_string(),
            ),
            (
                "BOKY_UI_DIR".to_string(),
                resources_dir.join("ui").display().to_string(),
            ),
            ("BOKY_ALLOWED_ORIGINS".to_string(), origins),
            ("BOKY_HUB_NODE".to_string(), "off".to_string()),
            ("BOKY_PARENT_WATCHDOG".to_string(), "stdin".to_string()),
            ("BOKY_DESKTOP_BOOT_ID".to_string(), boot_id.clone()),
            (
                "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET".to_string(),
                bootstrap_secret.as_str().to_string(),
            ),
            ("BOKY_VAULT_KEY".to_string(), vault_key_b64.clone()),
        ];
        if local_cfg.tls_terminated_upstream {
            env.push(("BOKY_TLS_TERMINATED_UPSTREAM".to_string(), "1".to_string()));
        }

        let args = vec!["--boky-mode=hub".to_string()];
        let log_path = app_data_dir.join("logs").join(HUB_LOG_FILE);

        let spawned = spawn_managed_child(
            &runtime_bin,
            &args,
            &env,
            &app_data_dir,
            log_path,
            HUB_LOG_MAX_BYTES,
        );

        // Zeroize `BOKY_VAULT_KEY` and `BOKY_LOCAL_NODE_BOOTSTRAP_SECRET` from Rust memory immediately after spawn.
        zeroize_string(vault_key_b64);
        for (k, v) in env {
            if k == "BOKY_VAULT_KEY" || k == "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET" {
                zeroize_string(v);
            }
        }

        let mut child = spawned?;
        let probe_host = health_check_host(&local_cfg.bind_host);
        let health_url = format!("http://{probe_host}:{port}/healthz");
        let deadline = Instant::now() + HEALTHZ_TIMEOUT;
        let mut exited_early: Option<Option<i32>> = None;

        while Instant::now() < deadline {
            if !is_hub_gen_current(&manager, generation) {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    child.stop_graceful(Duration::from_secs(2));
                })
                .await;
                return Err("Startup cancelled.".to_string());
            }

            match child.try_wait() {
                Ok(Some(status)) => {
                    exited_early = Some(status.code());
                    break;
                }
                Ok(None) => {}
                Err(_) => {
                    exited_early = Some(None);
                    break;
                }
            }

            if let Ok(resp) = client.get(&health_url).send().await {
                if resp.status().is_success() {
                    let header_ok = resp
                        .headers()
                        .get("x-boky-boot-id")
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|v| v == boot_id);
                    if header_ok {
                        let url = format!("http://127.0.0.1:{port}");
                        let rejected = {
                            let mut guard = manager.inner.lock().unwrap();
                            if guard.hub_gen != generation {
                                Some(child)
                            } else {
                                guard.hub_child = Some(child);
                                guard.port = Some(port);
                                guard.url = Some(url.clone());
                                guard.boot_id = Some(boot_id);
                                guard.local_bootstrap_secret = Some(bootstrap_secret);
                                None
                            }
                        };
                        if let Some(mut stale) = rejected {
                            let _ = tauri::async_runtime::spawn_blocking(move || {
                                stale.stop_graceful(Duration::from_secs(2));
                            })
                            .await;
                            return Err("Startup cancelled.".to_string());
                        }
                        return Ok((port, url));
                    }
                }
            }

            tokio::time::sleep(HEALTHZ_POLL_INTERVAL).await;
        }

        if let Some(code) = exited_early {
            if let Some(fatal) = non_retryable_exit_message(code) {
                return Err(fatal.to_string());
            }
            if attempt + 1 < MAX_PORT_BIND_ATTEMPTS {
                continue;
            }
            return Err(
                "The local BokyBot Hub exited before becoming ready. Open Diagnostics to check its logs."
                    .to_string(),
            );
        }

        // Timed out waiting for /healthz: stop child cleanly so nothing is orphaned.
        let _ = tauri::async_runtime::spawn_blocking(move || {
            child.stop_graceful(Duration::from_secs(2));
        })
        .await;
        return Err(
            "Timed out waiting for the local BokyBot Hub to respond. Open Diagnostics to check its logs."
                .to_string(),
        );
    }

    Err("Could not bind a local port for BokyBot Hub.".to_string())
}

async fn monitor_hub_child(app: &AppHandle, generation: u64) -> Option<i32> {
    let manager = app.state::<HubManager>();
    loop {
        if !is_hub_gen_current(&manager, generation) {
            return None;
        }
        {
            let mut guard = manager.inner.lock().unwrap();
            if guard.hub_gen != generation {
                return None;
            }
            let child = guard.hub_child.as_mut()?;
            match child.try_wait() {
                Ok(Some(status)) => {
                    child.kill_process_tree();
                    guard.hub_child = None;
                    return status.code();
                }
                Ok(None) => {}
                Err(_) => {
                    child.force_kill();
                    guard.hub_child = None;
                    return None;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Watches `/api/setup/state`, silently enrolls the bundled Local Node over loopback using the
/// parent-issued one-time bootstrap secret (never prompting the user or showing pairing codes),
/// and then supervises `bokybot-runtime --boky-mode=node` against `http://127.0.0.1:<port>`.
async fn run_local_node_lifecycle(app: AppHandle, port: u16, node_gen: u64) {
    let manager = app.state::<HubManager>();
    let Ok(app_data_dir) = local_storage_dir(&app) else {
        return;
    };
    let Ok(runtime_bin) = resolve_runtime_binary() else {
        return;
    };
    let Ok(node_home) = settings::ensure_node_home(&app_data_dir, settings::LOCAL_HUB_ID) else {
        return;
    };
    let hub_origin_str = format!("http://127.0.0.1:{port}");
    let Some(hub_origin) = sidecar::parse_hub(&hub_origin_str) else {
        return;
    };

    // 1. If not yet paired, wait until the Local Hub has an owner account (`state == "claimed"`),
    //    then run silent loopback-only bootstrap enrollment (NEVER pushing login output to the UI).
    if !node_home.join(settings::IDENTITY_FILE).is_file() {
        {
            let mut guard = manager.inner.lock().unwrap();
            if guard.node_gen != node_gen {
                return;
            }
            guard.node_installing = true;
            guard.node_state = NodeState::Installing;
            guard.node_error = None;
        }
        app.state::<crate::LoginOutput>().0.lock().unwrap().clear();
        emit_status_and_rebuild_tray(&app);
        crate::deliver_status_to_main(&app);

        if let Ok(client) = build_loopback_http_client() {
            let state_url = format!("{hub_origin_str}/api/setup/state");
            loop {
                if !is_node_gen_current(&manager, node_gen) {
                    return;
                }
                let hub_still_running = {
                    let guard = manager.inner.lock().unwrap();
                    guard.state == LocalHubRunState::Running && guard.port == Some(port)
                };
                if !hub_still_running {
                    return;
                }
                if let Ok(resp) = client.get(&state_url).send().await {
                    if resp.status().is_success() {
                        if let Ok(body) = resp.text().await {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
                                if val.get("state").and_then(|v| v.as_str()) == Some("claimed") {
                                    break;
                                }
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }

        if !is_node_gen_current(&manager, node_gen) {
            return;
        }

        // Silent loopback-only one-time bootstrap enrollment with bounded retries for
        // transient `unclaimed` / loopback startup races.
        let mut enroll_attempts: u32 = 0;
        loop {
            if !is_node_gen_current(&manager, node_gen) {
                return;
            }
            let creds: Option<(String, String)> = {
                let guard = manager.inner.lock().unwrap();
                if guard.state != LocalHubRunState::Running || guard.port != Some(port) {
                    return;
                }
                match (&guard.boot_id, &guard.local_bootstrap_secret) {
                    (Some(boot_id), Some(secret)) => {
                        Some((boot_id.clone(), secret.as_str().to_string()))
                    }
                    _ => None,
                }
            };

            let Some((boot_id, secret_val)) = creds else {
                // The one-time bootstrap secret was already consumed on this Hub boot (for example
                // if `device.json` was removed while the Hub stayed running). Restart the Local Hub
                // cleanly in the background to mint a fresh one-time bootstrap secret and enroll silently.
                manager.restart_async(&app, false);
                return;
            };

            let bin_clone = runtime_bin.clone();
            let origin_clone = sidecar::canonical_origin(&hub_origin);
            let home_clone = node_home.clone();
            let data_dir_clone = app_data_dir.clone();
            let active_child = Arc::clone(&app.state::<crate::ActiveLoginProcess>().0);

            let enroll_res = tauri::async_runtime::spawn_blocking(move || {
                let name = service::device_hostname();
                let args = sidecar::runtime_local_bootstrap_args(&origin_clone, &name);
                let mut env = sidecar::local_node_env(&home_clone, &data_dir_clone, None, false);
                env.push(("BOKY_DESKTOP_BOOT_ID".to_string(), boot_id));
                env.push(("BOKY_LOCAL_NODE_BOOTSTRAP_SECRET".to_string(), secret_val));
                let res = service::run_local_bootstrap_enroll(
                    &bin_clone,
                    &args,
                    &env,
                    &home_clone,
                    &active_child,
                );
                for (k, v) in env {
                    if k == "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET" {
                        zeroize_string(v);
                    }
                }
                res
            })
            .await
            .map_err(|_| service::LocalBootstrapError {
                code: Some("join_failed".to_string()),
                message: "Local node enrollment task failed.".to_string(),
            })
            .and_then(|r| r);

            if !is_node_gen_current(&manager, node_gen) {
                return;
            }

            match enroll_res {
                Ok(()) => {
                    let mut guard = manager.inner.lock().unwrap();
                    guard.local_bootstrap_secret = None;
                    guard.node_installing = false;
                    guard.node_error = None;
                    break;
                }
                Err(err) => {
                    if err.code.as_deref() == Some("consumed") {
                        {
                            let mut guard = manager.inner.lock().unwrap();
                            guard.local_bootstrap_secret = None;
                        }
                        manager.restart_async(&app, false);
                        return;
                    }
                    if err.code.as_deref() == Some("devices_disabled") {
                        {
                            let mut guard = manager.inner.lock().unwrap();
                            guard.node_installing = false;
                            guard.node_state = NodeState::Stopped;
                            guard.node_error =
                                Some("Devices are turned off in Hub settings.".to_string());
                        }
                        emit_status_and_rebuild_tray(&app);
                        crate::deliver_status_to_main(&app);
                        return;
                    }
                    enroll_attempts = enroll_attempts.saturating_add(1);
                    let retryable = matches!(
                        err.code.as_deref(),
                        Some("unclaimed" | "unreachable")
                    );
                    if retryable && enroll_attempts < 10 {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        continue;
                    }
                    {
                        let mut guard = manager.inner.lock().unwrap();
                        guard.node_installing = false;
                        guard.node_state = NodeState::Error;
                        guard.node_error = Some(err.message);
                    }
                    emit_status_and_rebuild_tray(&app);
                    crate::deliver_status_to_main(&app);
                    return;
                }
            }
        }
    }

    // 2. Identity is present: sync loopback port if needed and supervise the Local Node sidecar.
    let mut attempt: u32 = 0;
    loop {
        if !is_node_gen_current(&manager, node_gen) {
            return;
        }
        let hub_still_running = {
            let guard = manager.inner.lock().unwrap();
            guard.state == LocalHubRunState::Running && guard.port == Some(port)
        };
        if !hub_still_running {
            return;
        }

        let _ = sync_local_node_identity_port(&node_home, port);

        let args = sidecar::runtime_node_args(&hub_origin_str);
        let roaming_dir = app.path().app_data_dir().ok();
        let env = sidecar::local_node_env(&node_home, &app_data_dir, roaming_dir.as_deref(), true);
        let log_path = app_data_dir.join("logs").join(NODE_LOG_FILE);

        let spawned = spawn_managed_child(
            &runtime_bin,
            &args,
            &env,
            &app_data_dir,
            log_path,
            NODE_LOG_MAX_BYTES,
        );

        let started_at = Instant::now();
        match spawned {
            Ok(child) => {
                let rejected = {
                    let mut guard = manager.inner.lock().unwrap();
                    if guard.node_gen != node_gen {
                        Some(child)
                    } else {
                        guard.node_child = Some(child);
                        guard.node_state = NodeState::Running;
                        guard.node_error = None;
                        None
                    }
                };
                if let Some(mut c) = rejected {
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        c.stop_graceful(Duration::from_secs(2));
                    })
                    .await;
                    return;
                }
                emit_status_and_rebuild_tray(&app);
                crate::deliver_status_to_main(&app);
            }
            Err(err) => {
                {
                    let mut guard = manager.inner.lock().unwrap();
                    guard.node_state = NodeState::Error;
                    guard.node_error = Some(err);
                }
                emit_status_and_rebuild_tray(&app);
                crate::deliver_status_to_main(&app);
                return;
            }
        }

        // Wait until the supervised node sidecar exits or generation changes.
        loop {
            if !is_node_gen_current(&manager, node_gen) {
                return;
            }
            {
                let mut guard = manager.inner.lock().unwrap();
                if guard.node_gen != node_gen {
                    return;
                }
                if let Some(ref mut child) = guard.node_child {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            guard.node_child = None;
                            guard.node_state = NodeState::Stopped;
                            break;
                        }
                        Ok(None) => {}
                    }
                } else {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        if started_at.elapsed() >= HEALTHY_UPTIME_RESET {
            attempt = 0;
        } else {
            attempt = attempt.saturating_add(1);
        }

        emit_status_and_rebuild_tray(&app);
        crate::deliver_status_to_main(&app);
        tokio::time::sleep(sidecar::backoff(attempt)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    static NEXT_TEST_DIR: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let seq = NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "boky-hub-mgr-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn base64_encoder_matches_rfc4648_for_32_byte_keys() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        let zeros = [0u8; 32];
        let encoded = base64_encode(&zeros);
        assert_eq!(encoded.len(), 44);
        assert!(encoded.ends_with('='));
    }

    #[test]
    fn port_selection_falls_back_when_preferred_port_is_occupied() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let skip = HashSet::new();
        let chosen = select_available_port("127.0.0.1", busy_port, &skip).unwrap();
        assert_ne!(chosen, busy_port);
        assert!(chosen > 0);
        drop(occupied);
    }

    #[test]
    fn master_key_is_created_outside_hub_data_and_persists_with_0600_on_unix() {
        let dir = temp_dir("master-key");
        let first = ensure_master_key(&dir).unwrap();
        let second = ensure_master_key(&dir).unwrap();
        assert_eq!(first.as_bytes(), second.as_bytes());
        assert!(!dir.join("hub-data").join("local-hub.key").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_path = dir.join("local-hub.key");
            assert!(key_path.is_file());
            let mode = std::fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn master_key_refuses_symlinks_on_unix() {
        let dir = temp_dir("master-key-symlink");
        let target = dir.join("elsewhere");
        std::fs::write(&target, [7u8; 32]).unwrap();
        std::os::unix::fs::symlink(&target, dir.join("local-hub.key")).unwrap();
        assert!(ensure_master_key(&dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotating_log_writer_caps_size_and_scrubs_control_chars() {
        let dir = temp_dir("rotating-log");
        let path = dir.join("logs").join(HUB_LOG_FILE);
        let mut writer = RotatingFileWriter::open(path.clone(), 1024).unwrap();
        writer.write_bytes(&vec![b'a'; 700]);
        writer.write_bytes(&vec![b'b'; 700]);
        assert!(PathBuf::from(format!("{}.1", path.display())).is_file());

        writer.write_bytes(b"\nhello\x00\x07\x1bworld\tok\n");
        let tail = read_log_tail(&path, 1024);
        assert!(tail.contains("helloworld\tok\n"));
        assert!(!tail.contains('\x00'));
        assert!(!tail.contains('\x1b'));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_local_node_identity_port_rewrites_loopback_port_only_and_preserves_keys() {
        let dir = temp_dir("sync-port");
        let id_path = dir.join(settings::IDENTITY_FILE);
        std::fs::write(
            &id_path,
            r#"{"v":0,"hub":"http://127.0.0.1:18080","hubKeyId":"k1","certificate":{"deviceId":"dev_local"}}"#,
        )
        .unwrap();

        assert!(sync_local_node_identity_port(&dir, 18081).unwrap());
        let updated = std::fs::read_to_string(&id_path).unwrap();
        assert!(updated.contains("http://127.0.0.1:18081"));
        assert!(updated.contains("dev_local"));
        assert!(updated.contains("k1"));

        // Second call on same port is a no-op.
        assert!(!sync_local_node_identity_port(&dir, 18081).unwrap());

        // Remote HTTPS identity is never modified.
        std::fs::write(
            &id_path,
            r#"{"v":0,"hub":"https://remote.example","certificate":{"deviceId":"dev_remote"}}"#,
        )
        .unwrap();
        assert!(!sync_local_node_identity_port(&dir, 18082).unwrap());
        assert!(std::fs::read_to_string(&id_path)
            .unwrap()
            .contains("https://remote.example"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_payload_serializes_exact_camel_case_contract() {
        let payload = LocalHubStatusPayload {
            configured: true,
            state: LocalHubRunState::Running,
            port: Some(18080),
            url: Some("http://127.0.0.1:18080".to_string()),
            pid: Some(4242),
            local_node_enabled: true,
            local_node_state: NodeState::Running,
            error: None,
        };
        let val = serde_json::to_value(&payload).unwrap();
        assert_eq!(val["configured"], true);
        assert_eq!(val["state"], "running");
        assert_eq!(val["port"], 18080);
        assert_eq!(val["url"], "http://127.0.0.1:18080");
        assert_eq!(val["pid"], 4242);
        assert_eq!(val["localNodeEnabled"], true);
        assert_eq!(val["localNodeState"], "running");
        assert!(val["error"].is_null());

        let logs = LocalHubLogsPayload {
            hub_log: "hub".to_string(),
            node_log: "node".to_string(),
            data_dir: "/tmp/hub-data".to_string(),
        };
        let logs_val = serde_json::to_value(&logs).unwrap();
        assert_eq!(logs_val["hubLog"], "hub");
        assert_eq!(logs_val["nodeLog"], "node");
        assert_eq!(logs_val["dataDir"], "/tmp/hub-data");
    }

    #[test]
    fn non_retryable_exit_codes_produce_fixed_messages() {
        assert!(non_retryable_exit_message(Some(2)).is_some());
        assert!(non_retryable_exit_message(Some(78)).is_some());
        assert!(non_retryable_exit_message(Some(1)).is_none());
        assert!(non_retryable_exit_message(None).is_none());
    }

    #[test]
    fn scrub_log_text_redacts_generated_owner_token_banner() {
        let raw = "BOKY_TOKEN was not set, so this run generated a token for clients and nodes:\n\n  super_secret_owner_token_12345\n\nIt is shown once.\n";
        let scrubbed = scrub_log_text(raw);
        assert!(!scrubbed.contains("super_secret_owner_token_12345"));
        assert!(scrubbed.contains("[redacted-token]"));
        assert!(scrubbed.contains("It is shown once."));
    }

    #[test]
    fn scrub_log_text_redacts_local_bootstrap_secret_lines() {
        let raw = "BOKY_LOCAL_NODE_BOOTSTRAP_SECRET=deadbeef1234567890\nX-Boky-Local-Bootstrap: cafebabe9876543210\nnormal log line\n";
        let scrubbed = scrub_log_text(raw);
        assert!(!scrubbed.contains("deadbeef1234567890"));
        assert!(!scrubbed.contains("cafebabe9876543210"));
        assert!(scrubbed.contains("[redacted-bootstrap-secret]"));
        assert!(scrubbed.contains("normal log line"));
    }

    #[test]
    fn generate_local_bootstrap_secret_is_high_entropy_hex_and_redacted_in_debug() {
        let s1 = generate_local_bootstrap_secret().expect("first secret");
        let s2 = generate_local_bootstrap_secret().expect("second secret");
        assert_eq!(s1.as_str().len(), 64);
        assert!(s1.as_str().chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(s1.as_str(), s2.as_str());
        assert_eq!(format!("{s1:?}"), "[redacted]");
    }

    #[test]
    fn loopback_http_client_initializes_rustls_provider_without_panicking() {
        assert!(build_loopback_http_client().is_ok());
    }

    #[test]
    fn instance_lock_prevents_concurrent_local_hub_on_same_dir() {
        let dir = std::env::temp_dir().join(format!(
            "boky-instance-lock-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let first = InstanceLock::acquire(&dir, "local-hub.lock").expect("first lock");
        let second = InstanceLock::acquire(&dir, "local-hub.lock");
        assert!(second.is_err());
        drop(first);
        let third = InstanceLock::acquire(&dir, "local-hub.lock").expect("re-acquire after drop");
        drop(third);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn setup_state_open_parser_accepts_only_explicit_open_state() {
        assert!(is_setup_state_open(r#"{"state":"open"}"#));
        assert!(!is_setup_state_open(r#"{"state":"claimed"}"#));
        assert!(!is_setup_state_open(r#"{"state":"OPEN"}"#));
        assert!(!is_setup_state_open(r#"{}"#));
        assert!(!is_setup_state_open("not-json"));
        assert!(!is_setup_state_open(""));
    }
}
