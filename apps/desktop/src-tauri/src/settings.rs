//! Desktop multi-Hub settings (`settings.json` v3) and per-Hub node home management.
//!
//! Each configured Hub gets its own isolated node home under `<app_data_dir>/nodes/<hub_id>/`,
//! so switching Hubs or adding another Hub never overwrites an existing Hub's `device.json`
//! identity or keypair. v1 (`{"hub":"..."}`) and v2 (`{"version":2,...}`) files auto-migrate
//! cleanly to v3 on load.

use crate::sidecar;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::Url;

pub const SETTINGS_VERSION: u32 = 3;
pub const SETTINGS_FILE: &str = "settings.json";
pub const IDENTITY_FILE: &str = "device.json";

pub const LOCAL_HUB_ID: &str = "local";
pub const DEFAULT_LOCAL_HUB_PORT: u16 = 18080;
pub const DEFAULT_LOCAL_BIND_HOST: &str = "127.0.0.1";
pub const DEFAULT_LOCAL_HUB_LABEL: &str = "This Computer";

const MAX_HUB_ID_LEN: usize = 64;
const MAX_LABEL_LEN: usize = 64;

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum HubMode {
    Remote,
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalBindMode {
    #[default]
    Loopback,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHubSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_local_hub_port")]
    pub preferred_port: u16,
    #[serde(default)]
    pub bind_mode: LocalBindMode,
    #[serde(default = "default_local_bind_host")]
    pub bind_host: String,
    #[serde(default)]
    pub tls_terminated_upstream: bool,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    #[serde(default)]
    pub local_node_enabled: bool,
}

fn default_local_hub_port() -> u16 {
    DEFAULT_LOCAL_HUB_PORT
}

fn default_local_bind_host() -> String {
    DEFAULT_LOCAL_BIND_HOST.to_string()
}

fn default_keep_running_in_background() -> bool {
    true
}

impl Default for LocalHubSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            preferred_port: DEFAULT_LOCAL_HUB_PORT,
            bind_mode: LocalBindMode::Loopback,
            bind_host: DEFAULT_LOCAL_BIND_HOST.to_string(),
            tls_terminated_upstream: false,
            allowed_origins: Vec::new(),
            local_node_enabled: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubEntry {
    pub id: String,
    pub label: String,
    pub mode: HubMode,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    #[serde(default)]
    pub active_hub_id: Option<String>,
    #[serde(default = "default_keep_running_in_background")]
    pub keep_running_in_background: bool,
    #[serde(default)]
    pub local_hub: LocalHubSettings,
    #[serde(default)]
    pub hubs: Vec<HubEntry>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            version: SETTINGS_VERSION,
            active_hub_id: None,
            keep_running_in_background: true,
            local_hub: LocalHubSettings::default(),
            hubs: Vec::new(),
        }
    }
}

/// Returns `true` if `host` refers strictly to a loopback interface (`127.0.0.0/8`, `::1`, or `localhost`).
pub fn is_loopback_bind_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
        return v4.is_loopback();
    }
    let stripped = trimmed.trim_start_matches('[').trim_end_matches(']');
    if let Ok(v6) = stripped.parse::<Ipv6Addr>() {
        return v6.is_loopback();
    }
    false
}

/// Validates and normalizes `LocalHubSettings`.
/// Non-loopback bind hosts are refused unless `tls_terminated_upstream == true` and
/// `allowed_origins` contains at least one valid `https://` origin (mirroring Hub config guard).
pub fn validate_and_normalize_local_hub(local: &mut LocalHubSettings) -> Result<bool, &'static str> {
    let mut changed = false;
    if local.preferred_port == 0 {
        return Err("localHub.preferredPort must be between 1 and 65535");
    }

    let trimmed_host = local.bind_host.trim().to_string();
    if trimmed_host.is_empty()
        || trimmed_host.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '/' | '?' | '#' | '@' | '\\')
        })
    {
        return Err("localHub.bindHost must be a bare host name or IP address");
    }
    if trimmed_host != local.bind_host {
        local.bind_host = trimmed_host;
        changed = true;
    }

    let is_v4_loopback = local.bind_host == "127.0.0.1";
    let is_wildcard = local.bind_host == "0.0.0.0" || local.bind_host == "::";
    let loopback = is_v4_loopback;
    if local.bind_mode == LocalBindMode::Loopback && !is_v4_loopback {
        return Err("loopback bindMode requires bindHost 127.0.0.1");
    }
    if local.bind_mode == LocalBindMode::Custom && !is_wildcard {
        return Err("custom bindMode requires a wildcard bindHost (0.0.0.0 or ::) so 127.0.0.1 remains reachable");
    }

    let mut normalized_origins = Vec::with_capacity(local.allowed_origins.len());
    let mut seen_origins = HashSet::new();
    for raw in &local.allowed_origins {
        let parsed = Url::parse(raw.trim()).map_err(|_| "invalid allowedOrigin URL")?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("allowedOrigins must not contain credentials");
        }
        let is_https = parsed.scheme() == "https" && parsed.host_str().is_some();
        let is_loopback_http = parsed.scheme() == "http"
            && parsed
                .host_str()
                .is_some_and(is_loopback_bind_host);
        if !is_https && !is_loopback_http {
            return Err("allowedOrigins must use https:// (or loopback http://)");
        }
        if local.bind_mode == LocalBindMode::Custom && !is_https {
            return Err("custom bindMode requires https:// origins in allowedOrigins");
        }
        let canonical = sidecar::canonical_origin(&parsed);
        if canonical != *raw {
            changed = true;
        }
        if seen_origins.insert(canonical.clone()) {
            normalized_origins.push(canonical);
        } else {
            changed = true;
        }
    }
    local.allowed_origins = normalized_origins;

    if local.bind_mode == LocalBindMode::Custom || !loopback {
        if !local.tls_terminated_upstream {
            return Err(
                "non-loopback bindHost requires tlsTerminatedUpstream=true and https:// allowedOrigins",
            );
        }
        if local.allowed_origins.is_empty() {
            return Err("non-loopback bindHost requires at least one https:// allowedOrigin");
        }
    }

    Ok(changed)
}

/// Validates a Hub ID so it can safely serve as a single directory component under `nodes/`.
pub fn is_valid_hub_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_HUB_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Builds a deterministic, path-safe Hub ID from a validated Hub URL.
pub fn make_hub_id(url: &Url) -> String {
    let origin = sidecar::canonical_origin(url);
    let digest = Sha256::digest(origin.as_bytes());
    let mut hash = String::with_capacity(12);
    for byte in &digest[..6] {
        let _ = write!(&mut hash, "{byte:02x}");
    }

    let raw_host = url.host_str().unwrap_or("hub");
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw_host.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        slug.push_str("hub");
    }

    format!("{slug}-{hash}")
}

/// Strips control characters and caps label length; falls back to the Hub's host[:port].
pub fn sanitize_label(raw: Option<&str>, fallback_url: &Url) -> String {
    let cleaned = raw.map(clean_single_line).unwrap_or_default();
    if !cleaned.is_empty() {
        return cleaned;
    }

    let host = fallback_url.host_str().unwrap_or("Hub");
    let fallback = match fallback_url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    let clean_fallback = clean_single_line(&fallback);
    if clean_fallback.is_empty() {
        "Hub".to_string()
    } else {
        clean_fallback
    }
}

pub(crate) fn clean_single_line(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch == '\u{2028}' || ch == '\u{2029}' {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        out.push(ch);
        prev_space = false;
        if out.chars().count() >= MAX_LABEL_LEN {
            break;
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawV2Settings {
    version: u32,
    #[serde(default)]
    active_hub_id: Option<String>,
    #[serde(default)]
    hubs: Vec<HubEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawV3Settings {
    version: u32,
    #[serde(default)]
    active_hub_id: Option<String>,
    #[serde(default = "default_keep_running_in_background")]
    keep_running_in_background: bool,
    #[serde(default)]
    local_hub: LocalHubSettings,
    #[serde(default)]
    hubs: Vec<HubEntry>,
}

fn normalize_hub_entries(raw_hubs: Vec<HubEntry>) -> Option<(Vec<HubEntry>, bool)> {
    let mut changed = false;
    let mut hubs = Vec::with_capacity(raw_hubs.len());
    let mut seen_ids = HashSet::new();
    let mut seen_origins: HashSet<(HubMode, String)> = HashSet::new();

    for entry in raw_hubs {
        if !is_valid_hub_id(&entry.id) {
            return None;
        }
        let parsed_url = sidecar::parse_hub(&entry.url)?;
        let canonical_url = sidecar::canonical_origin(&parsed_url);
        if canonical_url != entry.url {
            changed = true;
        }
        let clean_label = sanitize_label(Some(&entry.label), &parsed_url);
        if clean_label != entry.label {
            changed = true;
        }
        if !seen_ids.insert(entry.id.clone())
            || !seen_origins.insert((entry.mode, canonical_url.clone()))
        {
            changed = true;
            continue;
        }
        hubs.push(HubEntry {
            id: entry.id,
            label: clean_label,
            mode: entry.mode,
            url: canonical_url,
            port: entry.port,
        });
    }

    Some((hubs, changed))
}

fn normalize_active_hub_id(
    raw_active: Option<String>,
    hubs: &[HubEntry],
    changed: &mut bool,
) -> Option<String> {
    match raw_active {
        Some(ref id) if hubs.iter().any(|h| &h.id == id) => Some(id.clone()),
        Some(_) => {
            *changed = true;
            hubs.first().map(|h| h.id.clone())
        }
        None => None,
    }
}

/// Parses v3 `settings.json` or migrates v1 (`{"hub":"..."}`) / v2 (`{"version":2,...}`) -> v3.
/// Returns `(settings, migrated_or_normalized)`, or `None` if invalid/refused.
pub fn parse_or_migrate(text: &str) -> Option<(Settings, bool)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = value.as_object()?;

    if let Some(version_val) = obj.get("version") {
        let ver = version_val.as_u64()?;
        if ver == u64::from(SETTINGS_VERSION) {
            let raw: RawV3Settings = serde_json::from_value(value).ok()?;
            if raw.version != SETTINGS_VERSION {
                return None;
            }
            let mut local_hub = raw.local_hub;
            let mut changed = match validate_and_normalize_local_hub(&mut local_hub) {
                Ok(normalized) => normalized,
                Err(_) => {
                    local_hub = LocalHubSettings::default();
                    true
                }
            };
            let (hubs, hubs_changed) = normalize_hub_entries(raw.hubs)?;
            changed |= hubs_changed;
            let active_hub_id = normalize_active_hub_id(raw.active_hub_id, &hubs, &mut changed);

            return Some((
                Settings {
                    version: SETTINGS_VERSION,
                    active_hub_id,
                    keep_running_in_background: raw.keep_running_in_background,
                    local_hub,
                    hubs,
                },
                changed,
            ));
        }
        if ver == 2 {
            let raw: RawV2Settings = serde_json::from_value(value).ok()?;
            if raw.version != 2 {
                return None;
            }
            let (hubs, _) = normalize_hub_entries(raw.hubs)?;
            let mut dummy = false;
            let active_hub_id = normalize_active_hub_id(raw.active_hub_id, &hubs, &mut dummy);

            return Some((
                Settings {
                    version: SETTINGS_VERSION,
                    active_hub_id,
                    keep_running_in_background: true,
                    local_hub: LocalHubSettings::default(),
                    hubs,
                },
                true,
            ));
        }
        return None;
    }

    // Legacy v1 format: `{ "hub": "https://..." }`
    let legacy_hub = obj.get("hub")?.as_str()?;
    let parsed_url = sidecar::parse_hub(legacy_hub)?;
    let mut settings = Settings::default();
    add_or_select_hub(&mut settings, &parsed_url, None, HubMode::Remote, None);
    Some((settings, true))
}

/// Adds a Hub (or selects an existing Hub sharing the same origin) and marks it active.
pub fn add_or_select_hub(
    settings: &mut Settings,
    url: &Url,
    label: Option<&str>,
    mode: HubMode,
    port: Option<u16>,
) -> HubEntry {
    let canonical = sidecar::canonical_origin(url);
    if let Some(existing) = settings.hubs.iter_mut().find(|h| {
        h.url == canonical
            && (mode == HubMode::Local || (h.id != LOCAL_HUB_ID && h.mode != HubMode::Local))
    }) {
        if let Some(raw_label) = label {
            let clean = clean_single_line(raw_label);
            if !clean.is_empty() {
                existing.label = clean;
            }
        }
        existing.mode = mode;
        if port.is_some() {
            existing.port = port;
        }
        let selected = existing.clone();
        settings.active_hub_id = Some(selected.id.clone());
        return selected;
    }

    let base_id = make_hub_id(url);
    let mut id = base_id.clone();
    let mut suffix = 2u32;
    while settings.hubs.iter().any(|h| h.id == id) {
        let tag = format!("-{suffix}");
        let max_prefix = MAX_HUB_ID_LEN.saturating_sub(tag.len());
        let prefix: String = base_id.chars().take(max_prefix).collect();
        id = format!("{prefix}{tag}");
        suffix = suffix.saturating_add(1);
    }

    let entry = HubEntry {
        id: id.clone(),
        label: sanitize_label(label, url),
        mode,
        url: canonical,
        port,
    };
    settings.hubs.push(entry.clone());
    settings.active_hub_id = Some(id);
    entry
}

/// Inserts or updates the dedicated `"local"` Hub entry and optionally selects it as active.
pub fn upsert_local_hub(
    settings: &mut Settings,
    port: u16,
    label: Option<&str>,
    select_active: bool,
) -> HubEntry {
    let url_str = format!("http://127.0.0.1:{port}");
    let clean_label = label
        .map(clean_single_line)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_LOCAL_HUB_LABEL.to_string());

    if let Some(existing) = settings
        .hubs
        .iter_mut()
        .find(|h| h.id == LOCAL_HUB_ID || h.mode == HubMode::Local)
    {
        existing.id = LOCAL_HUB_ID.to_string();
        existing.mode = HubMode::Local;
        existing.url = url_str;
        existing.port = Some(port);
        if label.is_some() {
            existing.label = clean_label;
        } else if existing.label.trim().is_empty() {
            existing.label = DEFAULT_LOCAL_HUB_LABEL.to_string();
        }
        let updated = existing.clone();
        if select_active {
            settings.active_hub_id = Some(LOCAL_HUB_ID.to_string());
        }
        return updated;
    }

    let entry = HubEntry {
        id: LOCAL_HUB_ID.to_string(),
        label: clean_label,
        mode: HubMode::Local,
        url: url_str,
        port: Some(port),
    };
    settings.hubs.insert(0, entry.clone());
    if select_active {
        settings.active_hub_id = Some(LOCAL_HUB_ID.to_string());
    }
    entry
}

/// Finds the Local Hub entry if configured.
pub fn find_local_hub(settings: &Settings) -> Option<&HubEntry> {
    settings
        .hubs
        .iter()
        .find(|h| h.id == LOCAL_HUB_ID || h.mode == HubMode::Local)
}

/// Switches the active Hub by ID, returning the selected entry or `None` if unknown/invalid.
pub fn switch_hub(settings: &mut Settings, hub_id: &str) -> Option<HubEntry> {
    if !is_valid_hub_id(hub_id) {
        return None;
    }
    let found = settings.hubs.iter().find(|h| h.id == hub_id)?.clone();
    settings.active_hub_id = Some(found.id.clone());
    Some(found)
}

/// Removes a Hub from `settings` without touching any on-disk `device.json` identity.
pub fn remove_hub(settings: &mut Settings, hub_id: &str) -> Option<HubEntry> {
    if !is_valid_hub_id(hub_id) {
        return None;
    }
    let idx = settings.hubs.iter().position(|h| h.id == hub_id)?;
    let removed = settings.hubs.remove(idx);
    if removed.mode == HubMode::Local || removed.id == LOCAL_HUB_ID {
        settings.local_hub.enabled = false;
    }
    if settings.active_hub_id.as_deref() == Some(hub_id) {
        settings.active_hub_id = settings.hubs.first().map(|h| h.id.clone());
    }
    Some(removed)
}

/// Clears any configured Local Hub entry and disables Local Hub auto-start while keeping all
/// saved remote Hubs and on-disk `hub-data/` untouched. Returns `true` if `settings` changed.
pub fn clear_local_hub(settings: &mut Settings) -> bool {
    let prev_enabled = settings.local_hub.enabled;
    let prev_len = settings.hubs.len();
    let prev_active = settings.active_hub_id.clone();

    settings.local_hub.enabled = false;
    settings
        .hubs
        .retain(|h| h.mode != HubMode::Local && h.id != LOCAL_HUB_ID);

    let active_missing = settings
        .active_hub_id
        .as_deref()
        .is_some_and(|id| !settings.hubs.iter().any(|h| h.id == id));
    if active_missing || settings.active_hub_id.as_deref() == Some(LOCAL_HUB_ID) {
        settings.active_hub_id = settings.hubs.first().map(|h| h.id.clone());
    }

    prev_enabled || settings.hubs.len() != prev_len || settings.active_hub_id != prev_active
}

/// Returns the currently active Hub entry, if one is selected.
pub fn active_hub(settings: &Settings) -> Option<&HubEntry> {
    let active_id = settings.active_hub_id.as_deref()?;
    settings.hubs.iter().find(|h| h.id == active_id)
}

/// Loads `settings.json`, migrating v1/v2 to v3 on disk when needed, or initializes from `env_hub`.
pub fn load_or_init_settings(
    app_data_dir: &Path,
    env_hub: Option<&str>,
) -> std::io::Result<Settings> {
    let path = app_data_dir.join(SETTINGS_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            if let Some((settings, migrated)) = parse_or_migrate(&text) {
                if migrated {
                    let _ = save_settings(app_data_dir, &settings);
                }
                return Ok(settings);
            }
            let mut fallback = Settings::default();
            if let Some(url) = env_hub.and_then(sidecar::parse_hub) {
                add_or_select_hub(&mut fallback, &url, None, HubMode::Remote, None);
            }
            Ok(fallback)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut settings = Settings::default();
            if let Some(url) = env_hub.and_then(sidecar::parse_hub) {
                add_or_select_hub(&mut settings, &url, None, HubMode::Remote, None);
            }
            Ok(settings)
        }
        Err(err) => Err(err),
    }
}

/// Atomically writes `settings.json` inside `app_data_dir` (write temp + rename).
pub fn save_settings(app_data_dir: &Path, settings: &Settings) -> std::io::Result<()> {
    std::fs::create_dir_all(app_data_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(app_data_dir, std::fs::Permissions::from_mode(0o700));
    }
    let mut json = serde_json::to_string_pretty(settings)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    json.push('\n');
    write_atomic(&app_data_dir.join(SETTINGS_FILE), json.as_bytes(), 0o600)
}

/// Computes the isolated `BOKY_NODE_HOME` path for `hub_id`, returning `None` if `hub_id` is unsafe.
pub fn node_home_for(app_data_dir: &Path, hub_id: &str) -> Option<PathBuf> {
    if !is_valid_hub_id(hub_id) {
        return None;
    }
    Some(app_data_dir.join("nodes").join(hub_id))
}

/// Ensures `<app_data_dir>/nodes/<hub_id>` exists with `0o700` permissions on Unix.
pub fn ensure_node_home(app_data_dir: &Path, hub_id: &str) -> std::io::Result<PathBuf> {
    let home = node_home_for(app_data_dir, hub_id).ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid hub id")
    })?;
    std::fs::create_dir_all(&home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(home)
}

/// Migrates a legacy `<app_data_dir>/node/device.json` into `<app_data_dir>/nodes/<hub_id>/device.json`
/// when its recorded `hub` matches one of the configured Hubs. Preserves `0o700`/`0o600` on Unix and
/// never overwrites an existing per-Hub `device.json`.
pub fn migrate_legacy_identity(app_data_dir: &Path, settings: &Settings) {
    let legacy_path = app_data_dir.join("node").join(IDENTITY_FILE);
    let Ok(text) = std::fs::read_to_string(&legacy_path) else {
        return;
    };
    let Some(legacy_hub) = sidecar::hub_from_identity(&text) else {
        return;
    };
    let Some(legacy_url) = sidecar::parse_hub(&legacy_hub) else {
        return;
    };
    let legacy_origin = sidecar::canonical_origin(&legacy_url);
    let Some(entry) = settings.hubs.iter().find(|h| h.url == legacy_origin) else {
        return;
    };
    let Some(dest_dir) = node_home_for(app_data_dir, &entry.id) else {
        return;
    };
    let dest_path = dest_dir.join(IDENTITY_FILE);
    if dest_path.exists() {
        return;
    }
    if ensure_node_home(app_data_dir, &entry.id).is_err() {
        return;
    }
    if write_atomic(&dest_path, text.as_bytes(), 0o600).is_ok() {
        let _ = std::fs::remove_file(&legacy_path);
    }
}

pub(crate) fn write_atomic(
    dest: &Path,
    bytes: &[u8],
    #[allow(unused_variables)] unix_mode: u32,
) -> std::io::Result<()> {
    use std::io::Write as _;

    let parent = dest.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent directory")
    })?;
    std::fs::create_dir_all(parent)?;
    let name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let seq = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".{name}.tmp.{}.{seq}", std::process::id()));

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(unix_mode);
    }

    let write_result = (|| -> std::io::Result<()> {
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(unix_mode))?;
        }
        std::fs::rename(&tmp, dest)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let seq = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "boky-settings-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn v1_settings_migrate_to_v3_and_preserve_canonical_origin() {
        let (settings, migrated) =
            parse_or_migrate(r#"{"hub":"https://Boky.Example.com/app?x=1"}"#).unwrap();
        assert!(migrated);
        assert_eq!(settings.version, 3);
        assert!(settings.keep_running_in_background);
        assert!(!settings.local_hub.enabled);
        assert_eq!(settings.local_hub.preferred_port, 18080);
        assert_eq!(settings.local_hub.bind_mode, LocalBindMode::Loopback);
        assert_eq!(settings.local_hub.bind_host, "127.0.0.1");
        assert_eq!(settings.hubs.len(), 1);
        assert_eq!(settings.hubs[0].url, "https://boky.example.com");
        assert_eq!(settings.hubs[0].label, "boky.example.com");
        assert_eq!(settings.hubs[0].mode, HubMode::Remote);
        assert_eq!(
            settings.active_hub_id.as_deref(),
            Some(settings.hubs[0].id.as_str())
        );

        let serialized = serde_json::to_string(&settings).unwrap();
        let (reparsed, second_migrated) = parse_or_migrate(&serialized).unwrap();
        assert!(!second_migrated);
        assert_eq!(reparsed, settings);
    }

    #[test]
    fn v2_settings_migrate_to_v3_with_defaults() {
        let v2 = r#"{
          "version": 2,
          "activeHubId": "home-abc123",
          "hubs": [
            { "id": "home-abc123", "label": "Home VPS", "mode": "remote", "url": "https://home.example/" }
          ]
        }"#;
        let (settings, migrated) = parse_or_migrate(v2).unwrap();
        assert!(migrated);
        assert_eq!(settings.version, 3);
        assert!(settings.keep_running_in_background);
        assert!(!settings.local_hub.enabled);
        assert_eq!(settings.active_hub_id.as_deref(), Some("home-abc123"));
        assert_eq!(settings.hubs.len(), 1);
        assert_eq!(settings.hubs[0].url, "https://home.example");
    }

    #[test]
    fn v3_serializes_exact_camel_case_contract_and_validates_lan_tailscale_readiness() {
        let mut settings = Settings::default();
        settings.local_hub.enabled = true;
        settings.local_hub.local_node_enabled = true;
        upsert_local_hub(&mut settings, 18080, None, true);

        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["version"], 3);
        assert_eq!(json["activeHubId"], "local");
        assert_eq!(json["keepRunningInBackground"], true);
        assert_eq!(json["localHub"]["enabled"], true);
        assert_eq!(json["localHub"]["preferredPort"], 18080);
        assert_eq!(json["localHub"]["bindMode"], "loopback");
        assert_eq!(json["localHub"]["bindHost"], "127.0.0.1");
        assert_eq!(json["localHub"]["tlsTerminatedUpstream"], false);
        assert_eq!(json["localHub"]["allowedOrigins"], serde_json::json!([]));
        assert_eq!(json["localHub"]["localNodeEnabled"], true);
        assert_eq!(json["hubs"][0]["id"], "local");
        assert_eq!(json["hubs"][0]["mode"], "local");
        assert_eq!(json["hubs"][0]["port"], 18080);

        // Non-loopback bind without tlsTerminatedUpstream resets localHub to defaults while preserving hubs.
        let unsafe_lan = r#"{
          "version": 3,
          "activeHubId": null,
          "keepRunningInBackground": true,
          "localHub": {
            "enabled": true,
            "preferredPort": 18080,
            "bindMode": "custom",
            "bindHost": "0.0.0.0",
            "tlsTerminatedUpstream": false,
            "allowedOrigins": ["https://my-mac.ts.net"],
            "localNodeEnabled": false
          },
          "hubs": [{"id":"remote1","label":"VPS","mode":"remote","url":"https://hub.example"}]
        }"#;
        let (recovered_lan, lan_changed) = parse_or_migrate(unsafe_lan).unwrap();
        assert!(lan_changed);
        assert_eq!(recovered_lan.local_hub, LocalHubSettings::default());
        assert_eq!(recovered_lan.hubs.len(), 1);

        // Non-loopback bind with http:// allowedOrigin is refused.
        let http_origin = r#"{
          "version": 3,
          "activeHubId": null,
          "keepRunningInBackground": true,
          "localHub": {
            "enabled": true,
            "preferredPort": 18080,
            "bindMode": "custom",
            "bindHost": "0.0.0.0",
            "tlsTerminatedUpstream": true,
            "allowedOrigins": ["http://100.64.0.1:18080"],
            "localNodeEnabled": false
          },
          "hubs": [{"id":"remote1","label":"VPS","mode":"remote","url":"https://hub.example"}]
        }"#;
        let (recovered, changed) = parse_or_migrate(http_origin).unwrap();
        assert!(changed);
        assert_eq!(recovered.local_hub, LocalHubSettings::default());
        assert_eq!(recovered.hubs.len(), 1);

        // Non-loopback bind WITH tlsTerminatedUpstream + https:// allowedOrigins is accepted.
        let valid_tailscale = r#"{
          "version": 3,
          "activeHubId": null,
          "keepRunningInBackground": false,
          "localHub": {
            "enabled": true,
            "preferredPort": 18080,
            "bindMode": "custom",
            "bindHost": "0.0.0.0",
            "tlsTerminatedUpstream": true,
            "allowedOrigins": ["https://my-mac.ts.net/"],
            "localNodeEnabled": true
          },
          "hubs": []
        }"#;
        let (parsed, normalized) = parse_or_migrate(valid_tailscale).unwrap();
        assert!(normalized);
        assert!(!parsed.keep_running_in_background);
        assert_eq!(parsed.local_hub.bind_mode, LocalBindMode::Custom);
        assert_eq!(parsed.local_hub.allowed_origins, vec!["https://my-mac.ts.net"]);
    }

    #[test]
    fn invalid_urls_and_unsafe_ids_are_refused() {
        assert!(parse_or_migrate(r#"{"hub":"http://hub.lan"}"#).is_none());
        assert!(parse_or_migrate(r#"{"hub":"javascript:alert(1)"}"#).is_none());
        assert!(parse_or_migrate(r#"{"hub":"https://user:pass@hub.example"}"#).is_none());
        assert!(parse_or_migrate("not json").is_none());
        assert!(parse_or_migrate(r#"{"version":99,"hubs":[]}"#).is_none());

        let bad_v2_url = r#"{"version":2,"activeHubId":"h1","hubs":[{"id":"h1","label":"Evil","mode":"remote","url":"javascript:alert(1)"}]}"#;
        assert!(parse_or_migrate(bad_v2_url).is_none());

        let bad_v2_id = r#"{"version":2,"activeHubId":"../evil","hubs":[{"id":"../evil","label":"Evil","mode":"remote","url":"https://hub.example"}]}"#;
        assert!(parse_or_migrate(bad_v2_id).is_none());
    }

    #[test]
    fn hub_id_validation_blocks_path_traversal_and_make_hub_id_is_deterministic() {
        assert!(is_valid_hub_id("home-hub_1"));
        assert!(is_valid_hub_id(LOCAL_HUB_ID));
        for bad in ["", ".", "..", "../etc", "a/b", "a\\b", "hub:1", "hub id"] {
            assert!(!is_valid_hub_id(bad), "expected {bad:?} to be invalid");
        }
        let a = Url::parse("https://hub.example").unwrap();
        let b = Url::parse("https://hub.example:8443").unwrap();
        let id_a = make_hub_id(&a);
        let id_b = make_hub_id(&b);
        assert!(is_valid_hub_id(&id_a));
        assert!(is_valid_hub_id(&id_b));
        assert_ne!(id_a, id_b);
        assert_eq!(id_a, make_hub_id(&a));
    }

    #[test]
    fn adding_duplicate_origin_selects_and_updates_without_duplication() {
        let mut settings = Settings::default();
        let u1 = Url::parse("https://hub.example/path").unwrap();
        let u2 = Url::parse("https://other.example").unwrap();
        let first = add_or_select_hub(&mut settings, &u1, Some("First\nName"), HubMode::Remote, None);
        assert_eq!(first.label, "FirstName");
        add_or_select_hub(&mut settings, &u2, Some("Second"), HubMode::Remote, None);
        assert_eq!(settings.hubs.len(), 2);

        let readded = add_or_select_hub(&mut settings, &u1, Some("Updated"), HubMode::Remote, None);
        assert_eq!(settings.hubs.len(), 2);
        assert_eq!(readded.id, first.id);
        assert_eq!(readded.label, "Updated");
        assert_eq!(settings.active_hub_id.as_deref(), Some(first.id.as_str()));
    }

    #[test]
    fn switch_and_remove_preserve_per_hub_device_json_on_disk() {
        let dir = temp_dir("preserve-identity");
        let mut settings = Settings::default();
        let h1 = add_or_select_hub(
            &mut settings,
            &Url::parse("https://one.example").unwrap(),
            Some("One"),
            HubMode::Remote,
            None,
        );
        let h2 = add_or_select_hub(
            &mut settings,
            &Url::parse("https://two.example").unwrap(),
            Some("Two"),
            HubMode::Remote,
            None,
        );

        let home1 = ensure_node_home(&dir, &h1.id).unwrap();
        let home2 = ensure_node_home(&dir, &h2.id).unwrap();
        std::fs::write(home1.join(IDENTITY_FILE), r#"{"hub":"https://one.example"}"#).unwrap();
        std::fs::write(home2.join(IDENTITY_FILE), r#"{"hub":"https://two.example"}"#).unwrap();

        assert!(switch_hub(&mut settings, &h1.id).is_some());
        assert_eq!(active_hub(&settings).map(|h| h.id.as_str()), Some(h1.id.as_str()));

        let removed = remove_hub(&mut settings, &h1.id).unwrap();
        assert_eq!(removed.id, h1.id);
        assert_eq!(active_hub(&settings).map(|h| h.id.as_str()), Some(h2.id.as_str()));
        assert!(home1.join(IDENTITY_FILE).is_file());
        assert!(home2.join(IDENTITY_FILE).is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_identity_migrates_only_when_hub_matches_and_never_overwrites() {
        let dir = temp_dir("legacy-migrate");
        let mut settings = Settings::default();
        let hub = add_or_select_hub(
            &mut settings,
            &Url::parse("https://home.example").unwrap(),
            Some("Home"),
            HubMode::Remote,
            None,
        );
        save_settings(&dir, &settings).unwrap();

        let legacy_dir = dir.join("node");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_file = legacy_dir.join(IDENTITY_FILE);
        std::fs::write(
            &legacy_file,
            r#"{"v":0,"hub":"https://home.example/","certificate":{"deviceId":"dev_1"}}"#,
        )
        .unwrap();

        migrate_legacy_identity(&dir, &settings);

        let dest_dir = node_home_for(&dir, &hub.id).unwrap();
        let dest_file = dest_dir.join(IDENTITY_FILE);
        assert!(dest_file.is_file());
        assert!(!legacy_file.exists());
        assert!(std::fs::read_to_string(&dest_file)
            .unwrap()
            .contains("dev_1"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&dest_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = std::fs::metadata(&dest_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        // Write a second legacy file for the same Hub: existing per-Hub device.json must win.
        std::fs::write(
            &legacy_file,
            r#"{"v":0,"hub":"https://home.example/","certificate":{"deviceId":"dev_new"}}"#,
        )
        .unwrap();
        migrate_legacy_identity(&dir, &settings);
        assert!(std::fs::read_to_string(&dest_file)
            .unwrap()
            .contains("dev_1"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_or_init_reads_env_hub_and_migrates_v1_file_to_v3() {
        let dir = temp_dir("load-or-init");
        let from_env = load_or_init_settings(&dir, Some("http://127.0.0.1:8080/x")).unwrap();
        assert_eq!(from_env.hubs.len(), 1);
        assert_eq!(from_env.hubs[0].url, "http://127.0.0.1:8080");

        std::fs::write(
            dir.join(SETTINGS_FILE),
            r#"{"hub":"https://legacy.example/"}"#,
        )
        .unwrap();
        let migrated = load_or_init_settings(&dir, None).unwrap();
        assert_eq!(migrated.version, 3);
        assert_eq!(migrated.hubs[0].url, "https://legacy.example");
        let disk = std::fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap();
        assert!(disk.contains("\"version\": 3"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_local_hub_resets_uncommitted_local_mode_and_preserves_remote_hubs() {
        let dir = temp_dir("clear-local-hub");

        // 1. First-run accidental Local Hub selection -> clearing returns to blank chooser state.
        let mut first_run = Settings::default();
        first_run.local_hub.enabled = true;
        first_run.local_hub.local_node_enabled = true;
        upsert_local_hub(&mut first_run, 18080, None, true);
        save_settings(&dir, &first_run).unwrap();

        assert!(clear_local_hub(&mut first_run));
        assert!(!first_run.local_hub.enabled);
        assert!(first_run.hubs.is_empty());
        assert_eq!(first_run.active_hub_id, None);
        // Second call is a clean no-op.
        assert!(!clear_local_hub(&mut first_run));

        // Persisted settings reopen cleanly without trapping the user in Local Hub mode.
        save_settings(&dir, &first_run).unwrap();
        let reopened = load_or_init_settings(&dir, None).unwrap();
        assert!(!reopened.local_hub.enabled);
        assert!(reopened.hubs.is_empty());
        assert_eq!(reopened.active_hub_id, None);

        // 2. When remote Hubs exist, clearing Local Hub keeps remote Hubs and selects the first remote.
        let mut mixed = Settings::default();
        let remote = add_or_select_hub(
            &mut mixed,
            &Url::parse("https://vps.example").unwrap(),
            Some("My VPS"),
            HubMode::Remote,
            None,
        );
        mixed.local_hub.enabled = true;
        upsert_local_hub(&mut mixed, 18080, None, true);
        assert_eq!(mixed.active_hub_id.as_deref(), Some(LOCAL_HUB_ID));

        assert!(clear_local_hub(&mut mixed));
        assert!(!mixed.local_hub.enabled);
        assert_eq!(mixed.hubs.len(), 1);
        assert_eq!(mixed.hubs[0].id, remote.id);
        assert_eq!(mixed.active_hub_id.as_deref(), Some(remote.id.as_str()));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
