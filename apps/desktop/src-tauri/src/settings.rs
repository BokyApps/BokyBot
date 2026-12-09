//! Desktop multi-Hub settings (`settings.json` v2) and per-Hub node home management.
//!
//! Each configured Hub gets its own isolated node home under `<app_data_dir>/nodes/<hub_id>/`,
//! so switching Hubs or adding another Hub never overwrites an existing Hub's `device.json`
//! identity or keypair.

use crate::sidecar;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::Url;

pub const SETTINGS_VERSION: u32 = 2;
pub const SETTINGS_FILE: &str = "settings.json";
pub const IDENTITY_FILE: &str = "device.json";

const MAX_HUB_ID_LEN: usize = 64;
const MAX_LABEL_LEN: usize = 64;

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HubMode {
    Remote,
    Local,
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
    #[serde(default)]
    pub hubs: Vec<HubEntry>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            version: SETTINGS_VERSION,
            active_hub_id: None,
            hubs: Vec::new(),
        }
    }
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

fn clean_single_line(raw: &str) -> String {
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

/// Parses v2 `settings.json` or migrates v1 `{ "hub": "..." }` -> v2.
/// Returns `(settings, migrated_or_normalized)`, or `None` if invalid/refused.
pub fn parse_or_migrate(text: &str) -> Option<(Settings, bool)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = value.as_object()?;

    if let Some(version_val) = obj.get("version") {
        if version_val.as_u64() != Some(u64::from(SETTINGS_VERSION)) {
            return None;
        }
        let raw: RawV2Settings = serde_json::from_value(value).ok()?;
        if raw.version != SETTINGS_VERSION {
            return None;
        }
        let mut changed = false;
        let mut hubs = Vec::with_capacity(raw.hubs.len());
        let mut seen_ids = HashSet::new();
        let mut seen_origins = HashSet::new();

        for entry in raw.hubs {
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
            if !seen_ids.insert(entry.id.clone()) || !seen_origins.insert(canonical_url.clone()) {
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

        let active_hub_id = match raw.active_hub_id {
            Some(ref id) if hubs.iter().any(|h| &h.id == id) => Some(id.clone()),
            Some(_) => {
                changed = true;
                hubs.first().map(|h| h.id.clone())
            }
            None => None,
        };

        return Some((
            Settings {
                version: SETTINGS_VERSION,
                active_hub_id,
                hubs,
            },
            changed,
        ));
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
    if let Some(existing) = settings.hubs.iter_mut().find(|h| h.url == canonical) {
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
    if settings.active_hub_id.as_deref() == Some(hub_id) {
        settings.active_hub_id = settings.hubs.first().map(|h| h.id.clone());
    }
    Some(removed)
}

/// Returns the currently active Hub entry, if one is selected.
pub fn active_hub(settings: &Settings) -> Option<&HubEntry> {
    let active_id = settings.active_hub_id.as_deref()?;
    settings.hubs.iter().find(|h| h.id == active_id)
}

/// Loads `settings.json`, migrating v1 to v2 on disk when needed, or initializes from `env_hub`.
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
    fn v1_settings_migrate_to_v2_and_preserve_canonical_origin() {
        let (settings, migrated) =
            parse_or_migrate(r#"{"hub":"https://Boky.Example.com/app?x=1"}"#).unwrap();
        assert!(migrated);
        assert_eq!(settings.version, 2);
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
    fn load_or_init_reads_env_hub_and_migrates_v1_file() {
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
        assert_eq!(migrated.version, 2);
        assert_eq!(migrated.hubs[0].url, "https://legacy.example");
        let disk = std::fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap();
        assert!(disk.contains("\"version\": 2"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
