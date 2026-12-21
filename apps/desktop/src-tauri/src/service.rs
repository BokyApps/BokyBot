//! Persistent OS service management and verified `bokybot-node` binary downloads.
//!
//! Remote Hubs default to pure client mode; when the user explicitly confirms installing the
//! local control node, this module downloads `bokybot-node` from the active Hub, verifies its
//! SHA-256 digest (refusing HTTPS->HTTP downgrades and non-loopback HTTP redirects), streams
//! `login --json` output into the Hub page for auto-pairing, and registers the per-user OS
//! background service (`systemd --user`, `launchd`, or Windows Scheduled Task `BokyBotNode`).

use crate::bridge::{self, DesktopNodeStatus, NodeState, ServiceMode};
use crate::settings::{self, HubEntry};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::io::Read as _;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, Url};

pub const SERVICE_STATE_FILE: &str = "service-state.json";
#[cfg_attr(not(windows), allow(dead_code))]
pub const WINDOWS_TASK_NAME: &str = "BokyBotNode";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const SYSTEMD_UNIT_NAME: &str = "bokybot-node.service";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const LAUNCHD_LABEL: &str = "bot.boky.node";

#[cfg(windows)]
static NEXT_BIN_TMP_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceMetadata {
    pub hub_id: String,
    pub hub_origin: String,
}

/// Maps normalized `(os, arch)` to the exact binary filename served under `/install/` on the Hub.
pub fn node_asset_name(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("linux", "x64") => Some("bokybot-node-linux-x64"),
        ("linux", "arm64") => Some("bokybot-node-linux-arm64"),
        ("macos" | "darwin", "arm64") => Some("bokybot-node-darwin-arm64"),
        ("macos" | "darwin", "x64") => Some("bokybot-node-darwin-x64"),
        ("windows", "x64") => Some("bokybot-node-windows-x64.exe"),
        ("windows", "arm64") => Some("bokybot-node-windows-arm64.exe"),
        _ => None,
    }
}

/// Resolves the installed `bokybot-node` binary path for the given platform directories.
pub fn node_binary_path(
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    os: &str,
) -> Option<PathBuf> {
    match os {
        "linux" => home.map(|h| h.join(".local").join("bin").join("bokybot-node")),
        "macos" | "darwin" => home.map(|h| {
            h.join("Library")
                .join("Application Support")
                .join("BokyBot")
                .join("bin")
                .join("bokybot-node")
        }),
        "windows" => local_app_data.map(|d| d.join("BokyBot").join("bokybot-node.exe")),
        _ => None,
    }
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(v4) = host.parse::<Ipv4Addr>() {
        return v4.is_loopback();
    }
    let stripped = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(v6) = stripped.parse::<Ipv6Addr>() {
        return v6.is_loopback();
    }
    false
}

/// Enforces INV-18 transport safety for binary & checksum downloads and redirects:
/// `https` is allowed anywhere; plain `http` is allowed ONLY for loopback when not requiring HTTPS.
pub fn is_safe_download_url(scheme: &str, host: &str, require_https: bool) -> bool {
    if host.is_empty() {
        return false;
    }
    match scheme {
        "https" => true,
        "http" => !require_https && is_loopback_host(host),
        _ => false,
    }
}

/// Builds the `(binary_url, sha256_url)` pair for downloading `bokybot-node` from `hub_origin`.
pub fn download_urls(hub_origin: &Url, os: &str, arch: &str) -> Result<(Url, Url), &'static str> {
    if !hub_origin.username().is_empty() || hub_origin.password().is_some() {
        return Err("hub origin must not contain credentials");
    }
    let host = hub_origin.host_str().unwrap_or("");
    let require_https = hub_origin.scheme() == "https";
    if !is_safe_download_url(hub_origin.scheme(), host, require_https) {
        return Err("hub origin must use https or loopback http");
    }
    let asset = node_asset_name(os, arch).ok_or("unsupported target platform")?;
    let origin = sidecar::canonical_origin(hub_origin);
    let bin_url = Url::parse(&format!("{origin}/install/{asset}"))
        .map_err(|_| "invalid binary download URL")?;
    let sum_url = Url::parse(&format!("{origin}/install/{asset}.sha256"))
        .map_err(|_| "invalid checksum download URL")?;
    Ok((bin_url, sum_url))
}

/// Parses a `<64-hex>  bokybot-node` or `<64-hex>` checksum response, returning lowercase hex.
pub fn parse_sha256_sum(text: &str) -> Option<String> {
    let token = text.split_whitespace().next()?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(token.to_ascii_lowercase())
}

/// Computes the lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Verifies `bytes` against `sum_text`, returning the verified digest or an error.
pub fn verify_sha256(bytes: &[u8], sum_text: &str) -> Result<String, &'static str> {
    let expected = parse_sha256_sum(sum_text).ok_or("invalid sha256 checksum response")?;
    let actual = sha256_hex(bytes);
    let mut diff = 0u8;
    for (a, b) in actual.bytes().zip(expected.bytes()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err("sha256 checksum mismatch");
    }
    Ok(actual)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn systemd_unit_path(config_dir: &Path) -> PathBuf {
    config_dir
        .join("systemd")
        .join("user")
        .join(SYSTEMD_UNIT_NAME)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn escape_systemd_quoted(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_control() {
            continue;
        }
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn render_systemd_unit(bin_path: &Path, hub_origin: &Url, node_home: &Path) -> String {
    let origin = sidecar::canonical_origin(hub_origin);
    let bin = escape_systemd_quoted(&bin_path.display().to_string());
    let home = escape_systemd_quoted(&node_home.display().to_string());
    format!(
        "[Unit]\n\
         Description=BokyBot node\n\
         Documentation={origin}\n\
         \n\
         [Service]\n\
         ExecStart=\"{bin}\" --hub {origin}\n\
         Environment=\"BOKY_NODE_HOME={home}\"\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         RestartPreventExitStatus=1 2\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn launchd_plist_path(home: &Path) -> PathBuf {
    home.join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCHD_LABEL}.plist"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn launchd_log_dir(home: &Path) -> PathBuf {
    home.join("Library").join("Logs").join("BokyBot")
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
pub fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_control() {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn render_launchd_plist(
    bin_path: &Path,
    hub_origin: &Url,
    node_home: &Path,
    log_dir: &Path,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let origin = xml_escape(&sidecar::canonical_origin(hub_origin));
    let home = xml_escape(&node_home.display().to_string());
    let out_log = xml_escape(&log_dir.join("node.out.log").display().to_string());
    let err_log = xml_escape(&log_dir.join("node.err.log").display().to_string());
    format!(
        concat!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
            "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n",
            "<plist version=\"1.0\">\n",
            "<dict>\n",
            "  <key>Label</key>\n",
            "  <string>{label}</string>\n",
            "  <key>ProgramArguments</key>\n",
            "  <array>\n",
            "    <string>{bin}</string>\n",
            "    <string>--hub</string>\n",
            "    <string>{origin}</string>\n",
            "  </array>\n",
            "  <key>EnvironmentVariables</key>\n",
            "  <dict>\n",
            "    <key>BOKY_NODE_HOME</key>\n",
            "    <string>{home}</string>\n",
            "  </dict>\n",
            "  <key>RunAtLoad</key>\n",
            "  <true/>\n",
            "  <key>KeepAlive</key>\n",
            "  <dict>\n",
            "    <key>SuccessfulExit</key>\n",
            "    <false/>\n",
            "  </dict>\n",
            "  <key>StandardOutPath</key>\n",
            "  <string>{out_log}</string>\n",
            "  <key>StandardErrorPath</key>\n",
            "  <string>{err_log}</string>\n",
            "</dict>\n",
            "</plist>\n",
        ),
        label = LAUNCHD_LABEL,
        bin = bin,
        origin = origin,
        home = home,
        out_log = out_log,
        err_log = err_log,
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn render_windows_task_xml(bin_path: &Path, hub_origin: &Url, node_home: &Path) -> String {
    let origin = sidecar::canonical_origin(hub_origin);
    let command = xml_escape(&bin_path.display().to_string());
    let safe_home: String = node_home
        .display()
        .to_string()
        .chars()
        .filter(|c| !c.is_control() && *c != '"')
        .collect();
    let arguments = xml_escape(&format!("--hub {origin} --home \"{safe_home}\""));
    let working_dir = bin_path
        .parent()
        .map(|p| {
            let dir = xml_escape(&p.display().to_string());
            format!("\n      <WorkingDirectory>{dir}</WorkingDirectory>")
        })
        .unwrap_or_default();

    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n\
         <Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\n\
           <RegistrationInfo>\n\
             <URI>\\{WINDOWS_TASK_NAME}</URI>\n\
             <Description>Connects this machine to a BokyBot Hub.</Description>\n\
           </RegistrationInfo>\n\
           <Triggers>\n\
             <LogonTrigger>\n\
               <Enabled>true</Enabled>\n\
             </LogonTrigger>\n\
           </Triggers>\n\
           <Principals>\n\
             <Principal id=\"Author\">\n\
               <LogonType>InteractiveToken</LogonType>\n\
               <RunLevel>LeastPrivilege</RunLevel>\n\
             </Principal>\n\
           </Principals>\n\
           <Settings>\n\
             <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n\
             <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n\
             <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n\
             <AllowHardTerminate>true</AllowHardTerminate>\n\
             <StartWhenAvailable>true</StartWhenAvailable>\n\
             <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\n\
             <AllowStartOnDemand>true</AllowStartOnDemand>\n\
             <Enabled>true</Enabled>\n\
             <Hidden>true</Hidden>\n\
             <RunOnlyIfIdle>false</RunOnlyIfIdle>\n\
             <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n\
             <Priority>7</Priority>\n\
             <RestartOnFailure>\n\
               <Interval>PT1M</Interval>\n\
               <Count>3</Count>\n\
             </RestartOnFailure>\n\
           </Settings>\n\
           <Actions Context=\"Author\">\n\
             <Exec>\n\
               <Command>{command}</Command>\n\
               <Arguments>{arguments}</Arguments>{working_dir}\n\
             </Exec>\n\
           </Actions>\n\
         </Task>\n"
    )
}

#[cfg(windows)]
fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + text.len() * 2);
    out.push(0xFF);
    out.push(0xFE);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

pub fn save_service_metadata(app_data_dir: &Path, meta: &ServiceMetadata) -> std::io::Result<()> {
    let mut json = serde_json::to_string_pretty(meta)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    json.push('\n');
    settings::write_atomic(&app_data_dir.join(SERVICE_STATE_FILE), json.as_bytes(), 0o600)
}

pub fn load_service_metadata(app_data_dir: &Path) -> Option<ServiceMetadata> {
    let text = std::fs::read_to_string(app_data_dir.join(SERVICE_STATE_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn remove_service_metadata(app_data_dir: &Path) {
    let _ = std::fs::remove_file(app_data_dir.join(SERVICE_STATE_FILE));
}

/// Creates a `std::process::Command` that suppresses console windows on Windows (`CREATE_NO_WINDOW`).
pub fn new_hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn default_node_binary_path(app: &AppHandle) -> Option<PathBuf> {
    let home = app.path().home_dir().ok();
    let local_app_data = app
        .path()
        .local_data_dir()
        .ok()
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from));
    node_binary_path(
        home.as_deref(),
        local_app_data.as_deref(),
        bridge::normalized_os(),
    )
}

/// Downloads `bokybot-node` and its `.sha256` from `hub_origin`, verifies the checksum before
/// writing anything to `dest`, and atomically writes the verified binary with `0o755` on Unix.
pub async fn download_verified_binary(hub_origin: &Url, dest: &Path) -> Result<(), String> {
    let os = bridge::normalized_os();
    let arch = bridge::normalized_arch();
    let (bin_url, sum_url) = download_urls(hub_origin, os, arch).map_err(|e| e.to_string())?;
    let require_https = hub_origin.scheme() == "https";

    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        let next = attempt.url();
        let host = next.host_str().unwrap_or("");
        if !is_safe_download_url(next.scheme(), host, require_https) {
            return attempt.error("unsafe redirect target");
        }
        attempt.follow()
    });

    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    let client = reqwest::Client::builder()
        .redirect(policy)
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;

    let sum_resp = client
        .get(sum_url)
        .send()
        .await
        .map_err(|e| format!("checksum download failed: {e}"))?;
    if !sum_resp.status().is_success() {
        return Err(format!(
            "checksum download failed with HTTP {}",
            sum_resp.status().as_u16()
        ));
    }
    let sum_bytes = sum_resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read checksum response: {e}"))?;
    let sum_text = std::str::from_utf8(&sum_bytes)
        .map_err(|_| "checksum response was not valid UTF-8".to_string())?
        .to_string();
    if parse_sha256_sum(&sum_text).is_none() {
        return Err("invalid sha256 checksum response".to_string());
    }

    let bin_resp = client
        .get(bin_url)
        .send()
        .await
        .map_err(|e| format!("node binary download failed: {e}"))?;
    if !bin_resp.status().is_success() {
        return Err(format!(
            "node binary download failed with HTTP {}",
            bin_resp.status().as_u16()
        ));
    }
    let bin_bytes = bin_resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read node binary response: {e}"))?;

    verify_sha256(&bin_bytes, &sum_text).map_err(|e| e.to_string())?;

    let dest_owned = dest.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        settings::write_atomic(&dest_owned, &bin_bytes, 0o755)
            .map_err(|e| format!("failed to install node binary: {e}"))
    })
    .await
    .map_err(|e| format!("node binary write task failed: {e}"))?
}

#[cfg(target_os = "linux")]
fn linux_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = app.path().config_dir() {
        return Ok(dir);
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return Ok(PathBuf::from(xdg));
        }
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|_| "could not locate home directory".to_string())?;
    Ok(home.join(".config"))
}

#[cfg(target_os = "macos")]
fn mac_uid_string() -> Result<String, String> {
    let output = new_hidden_command("id")
        .arg("-u")
        .output()
        .map_err(|e| format!("failed to run `id -u`: {e}"))?;
    if !output.status.success() {
        return Err("`id -u` failed".to_string());
    }
    let uid = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if uid.is_empty() || !uid.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid uid from `id -u`".to_string());
    }
    Ok(uid)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run_checked(mut cmd: Command, label: &str) -> Result<(), String> {
    let output = cmd
        .output()
        .map_err(|e| format!("failed to run {label}: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        if detail.is_empty() {
            return Err(format!("{label} exited with status {}", output.status));
        }
        return Err(format!("{label} failed: {detail}"));
    }
    Ok(())
}

/// Installs/updates the per-user OS background service and starts it.
pub fn install_and_start_service(
    app: &AppHandle,
    bin_path: &Path,
    hub: &HubEntry,
    hub_origin: &Url,
    node_home: &Path,
) -> Result<(), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "could not resolve app data directory".to_string())?;
    let meta = ServiceMetadata {
        hub_id: hub.id.clone(),
        hub_origin: sidecar::canonical_origin(hub_origin),
    };

    #[cfg(target_os = "linux")]
    {
        let config_dir = linux_config_dir(app)?;
        let unit_path = systemd_unit_path(&config_dir);
        let unit = render_systemd_unit(bin_path, hub_origin, node_home);
        settings::write_atomic(&unit_path, unit.as_bytes(), 0o644)
            .map_err(|e| format!("failed to write systemd unit: {e}"))?;

        let mut reload = new_hidden_command("systemctl");
        reload.args(["--user", "daemon-reload"]);
        run_checked(reload, "systemctl --user daemon-reload")?;

        let mut enable = new_hidden_command("systemctl");
        enable.args(["--user", "enable", SYSTEMD_UNIT_NAME]);
        run_checked(enable, "systemctl --user enable")?;

        let mut restart = new_hidden_command("systemctl");
        restart.args(["--user", "restart", SYSTEMD_UNIT_NAME]);
        run_checked(restart, "systemctl --user restart")?;

        // Best-effort linger so the user service can run when logged out.
        if let Ok(id_out) = new_hidden_command("id").arg("-un").output() {
            let user = String::from_utf8_lossy(&id_out.stdout).trim().to_string();
            if !user.is_empty() {
                let _ = new_hidden_command("loginctl")
                    .args(["enable-linger", &user])
                    .output();
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let home = app
            .path()
            .home_dir()
            .map_err(|_| "could not locate home directory".to_string())?;
        let plist_path = launchd_plist_path(&home);
        let log_dir = launchd_log_dir(&home);
        std::fs::create_dir_all(&log_dir)
            .map_err(|e| format!("failed to create log directory: {e}"))?;
        let plist = render_launchd_plist(bin_path, hub_origin, node_home, &log_dir);
        settings::write_atomic(&plist_path, plist.as_bytes(), 0o644)
            .map_err(|e| format!("failed to write launchd plist: {e}"))?;

        let domain = format!("gui/{}", mac_uid_string()?);
        let _ = new_hidden_command("launchctl")
            .args(["bootout", &domain])
            .arg(&plist_path)
            .output();

        let mut bootstrap = new_hidden_command("launchctl");
        bootstrap.args(["bootstrap", &domain]).arg(&plist_path);
        run_checked(bootstrap, "launchctl bootstrap")?;

        let service_target = format!("{domain}/{LAUNCHD_LABEL}");
        let _ = new_hidden_command("launchctl")
            .args(["kickstart", "-k", &service_target])
            .output();
    }

    #[cfg(windows)]
    {
        let seq = NEXT_BIN_TMP_ID.fetch_add(1, Ordering::Relaxed);
        let xml_path = app_data_dir.join(format!(".task-{}-{seq}.xml", std::process::id()));
        let xml = render_windows_task_xml(bin_path, hub_origin, node_home);
        let utf16 = encode_utf16le_bom(&xml);
        settings::write_atomic(&xml_path, &utf16, 0o600)
            .map_err(|e| format!("failed to write scheduled task XML: {e}"))?;

        let _ = new_hidden_command("schtasks.exe")
            .args(["/End", "/TN", WINDOWS_TASK_NAME])
            .output();

        let create_res = new_hidden_command("schtasks.exe")
            .args(["/Create", "/TN", WINDOWS_TASK_NAME, "/XML"])
            .arg(&xml_path)
            .arg("/F")
            .output();
        let _ = std::fs::remove_file(&xml_path);

        let create_out = create_res.map_err(|e| format!("failed to run schtasks.exe: {e}"))?;
        if !create_out.status.success() {
            let detail = String::from_utf8_lossy(&create_out.stderr);
            return Err(format!("schtasks /Create failed: {}", detail.trim()));
        }

        let run_out = new_hidden_command("schtasks.exe")
            .args(["/Run", "/TN", WINDOWS_TASK_NAME])
            .output()
            .map_err(|e| format!("failed to start scheduled task: {e}"))?;
        if !run_out.status.success() {
            let detail = String::from_utf8_lossy(&run_out.stderr);
            return Err(format!("schtasks /Run failed: {}", detail.trim()));
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (bin_path, hub_origin, node_home);
        return Err("persistent node service is not supported on this OS".to_string());
    }

    save_service_metadata(&app_data_dir, &meta)
        .map_err(|e| format!("failed to save service metadata: {e}"))?;
    Ok(())
}

/// Restarts the already-installed OS node service.
pub fn restart_service(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let mut cmd = new_hidden_command("systemctl");
        cmd.args(["--user", "restart", SYSTEMD_UNIT_NAME]);
        run_checked(cmd, "systemctl --user restart")
    }

    #[cfg(target_os = "macos")]
    {
        let uid = mac_uid_string()?;
        let domain = format!("gui/{uid}");
        let target = format!("{domain}/{LAUNCHD_LABEL}");
        let mut kick = new_hidden_command("launchctl");
        kick.args(["kickstart", "-k", &target]);
        if run_checked(kick, "launchctl kickstart").is_ok() {
            return Ok(());
        }
        let home = app
            .path()
            .home_dir()
            .map_err(|_| "could not locate home directory".to_string())?;
        let plist_path = launchd_plist_path(&home);
        let mut bootstrap = new_hidden_command("launchctl");
        bootstrap.args(["bootstrap", &domain]).arg(&plist_path);
        run_checked(bootstrap, "launchctl bootstrap")
    }

    #[cfg(windows)]
    {
        let _ = app;
        let _ = new_hidden_command("schtasks.exe")
            .args(["/End", "/TN", WINDOWS_TASK_NAME])
            .output();
        let out = new_hidden_command("schtasks.exe")
            .args(["/Run", "/TN", WINDOWS_TASK_NAME])
            .output()
            .map_err(|e| format!("failed to run schtasks.exe: {e}"))?;
        if !out.status.success() {
            let detail = String::from_utf8_lossy(&out.stderr);
            return Err(format!("schtasks /Run failed: {}", detail.trim()));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = app;
        Err("persistent node service is not supported on this OS".to_string())
    }
}

/// Stops the OS node service if running.
pub fn stop_service(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let _ = new_hidden_command("systemctl")
            .args(["--user", "stop", SYSTEMD_UNIT_NAME])
            .output();
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let uid = mac_uid_string()?;
        let domain = format!("gui/{uid}");
        if let Ok(home) = app.path().home_dir() {
            let plist_path = launchd_plist_path(&home);
            let _ = new_hidden_command("launchctl")
                .args(["bootout", &domain])
                .arg(&plist_path)
                .output();
        }
        let target = format!("{domain}/{LAUNCHD_LABEL}");
        let _ = new_hidden_command("launchctl")
            .args(["bootout", &target])
            .output();
        Ok(())
    }

    #[cfg(windows)]
    {
        let _ = app;
        let _ = new_hidden_command("schtasks.exe")
            .args(["/End", "/TN", WINDOWS_TASK_NAME])
            .output();
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = app;
        Ok(())
    }
}

/// Stops and removes the OS node service definition and binary, keeping per-Hub `device.json` keys.
pub fn uninstall_service(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = new_hidden_command("systemctl")
            .args(["--user", "disable", "--now", SYSTEMD_UNIT_NAME])
            .output();
        if let Ok(config_dir) = linux_config_dir(app) {
            let unit = systemd_unit_path(&config_dir);
            if let Err(err) = std::fs::remove_file(&unit) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!("failed to remove systemd unit: {err}"));
                }
            }
        }
        let _ = new_hidden_command("systemctl")
            .args(["--user", "daemon-reload"])
            .output();
    }

    #[cfg(target_os = "macos")]
    {
        let _ = stop_service(app);
        if let Ok(home) = app.path().home_dir() {
            let plist = launchd_plist_path(&home);
            if let Err(err) = std::fs::remove_file(&plist) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!("failed to remove launchd plist: {err}"));
                }
            }
        }
    }

    #[cfg(windows)]
    {
        let _ = new_hidden_command("schtasks.exe")
            .args(["/End", "/TN", WINDOWS_TASK_NAME])
            .output();
        let _ = new_hidden_command("schtasks.exe")
            .args(["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"])
            .output();
    }

    if let Some(bin_path) = default_node_binary_path(app) {
        if bin_path.exists() {
            #[cfg(windows)]
            {
                let mut removed = false;
                for _ in 0..10 {
                    match std::fs::remove_file(&bin_path) {
                        Ok(()) => {
                            removed = true;
                            break;
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                            removed = true;
                            break;
                        }
                        Err(_) => std::thread::sleep(Duration::from_millis(150)),
                    }
                }
                if !removed {
                    return Err("failed to remove bokybot-node.exe (still in use)".to_string());
                }
            }
            #[cfg(not(windows))]
            {
                if let Err(err) = std::fs::remove_file(&bin_path) {
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(format!("failed to remove node binary: {err}"));
                    }
                }
            }
        }
    }

    if let Ok(app_data_dir) = app.path().app_data_dir() {
        remove_service_metadata(&app_data_dir);
    }
    Ok(())
}

fn probe_binary_version(bin_path: &Path) -> Option<String> {
    let out = new_hidden_command(bin_path).arg("--version").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() || text.len() > 64 || text.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(text)
}

fn probe_os_service(app: &AppHandle) -> (bool, bool) {
    #[cfg(target_os = "linux")]
    {
        let unit_installed = linux_config_dir(app)
            .ok()
            .is_some_and(|dir| systemd_unit_path(&dir).is_file());
        let active = unit_installed
            && new_hidden_command("systemctl")
                .args(["--user", "is-active", "--quiet", SYSTEMD_UNIT_NAME])
                .status()
                .is_ok_and(|s| s.success());
        (unit_installed, active)
    }

    #[cfg(target_os = "macos")]
    {
        let plist_installed = app
            .path()
            .home_dir()
            .ok()
            .is_some_and(|home| launchd_plist_path(&home).is_file());
        let active = if plist_installed {
            mac_uid_string().ok().is_some_and(|uid| {
                let target = format!("gui/{uid}/{LAUNCHD_LABEL}");
                new_hidden_command("launchctl")
                    .args(["print", &target])
                    .output()
                    .ok()
                    .is_some_and(|o| {
                        o.status.success()
                            && String::from_utf8_lossy(&o.stdout).contains("state = running")
                    })
            })
        } else {
            false
        };
        (plist_installed, active)
    }

    #[cfg(windows)]
    {
        let _ = app;
        let task_installed = new_hidden_command("schtasks.exe")
            .args(["/Query", "/TN", WINDOWS_TASK_NAME])
            .output()
            .is_ok_and(|o| o.status.success());
        let active = if task_installed {
            let task_running = new_hidden_command("schtasks.exe")
                .args(["/Query", "/TN", WINDOWS_TASK_NAME, "/FO", "LIST"])
                .output()
                .ok()
                .is_some_and(|o| {
                    o.status.success()
                        && String::from_utf8_lossy(&o.stdout).contains("Running")
                });
            if task_running {
                true
            } else {
                new_hidden_command("tasklist.exe")
                    .args(["/FI", "IMAGENAME eq bokybot-node.exe", "/NH"])
                    .output()
                    .ok()
                    .is_some_and(|o| {
                        o.status.success()
                            && String::from_utf8_lossy(&o.stdout)
                                .to_ascii_lowercase()
                                .contains("bokybot-node.exe")
                    })
            }
        } else {
            false
        };
        (task_installed, active)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = app;
        (false, false)
    }
}

/// Inspects the installed binary version, per-Hub `device.json`, OS service active/installed
/// status, and `service-state.json` to compute the current `DesktopNodeStatus` for `hub`.
pub fn probe_node_status(
    app: &AppHandle,
    hub: &HubEntry,
    installing: bool,
    last_error: Option<&str>,
) -> DesktopNodeStatus {
    let app_data_dir = app.path().app_data_dir().ok();
    let bin_path = default_node_binary_path(app);
    let binary_exists = bin_path.as_ref().is_some_and(|p| p.is_file());
    let version = bin_path.as_deref().and_then(probe_binary_version);

    let device_id = app_data_dir
        .as_ref()
        .and_then(|dir| settings::node_home_for(dir, &hub.id))
        .and_then(|home| std::fs::read_to_string(home.join(settings::IDENTITY_FILE)).ok())
        .and_then(|text| sidecar::device_id_from_identity(&text));
    let paired = device_id.is_some();

    let (unit_installed, service_active) = probe_os_service(app);
    let service_meta = app_data_dir.as_deref().and_then(load_service_metadata);
    let meta_matches = service_meta
        .as_ref()
        .is_some_and(|m| m.hub_id == hub.id && m.hub_origin == hub.url);

    if installing {
        return DesktopNodeStatus {
            state: NodeState::Installing,
            service_mode: if unit_installed {
                ServiceMode::Service
            } else {
                ServiceMode::None
            },
            installed: binary_exists && unit_installed,
            paired,
            version,
            device_id,
            error: None,
        };
    }

    if let Some(err) = last_error {
        return DesktopNodeStatus {
            state: NodeState::Error,
            service_mode: if unit_installed {
                ServiceMode::Service
            } else {
                ServiceMode::None
            },
            installed: binary_exists && unit_installed,
            paired,
            version,
            device_id,
            error: Some(err.to_string()),
        };
    }

    if !binary_exists || !unit_installed {
        return DesktopNodeStatus {
            state: NodeState::NotInstalled,
            service_mode: ServiceMode::None,
            installed: false,
            paired,
            version,
            device_id,
            error: None,
        };
    }

    if !meta_matches && !paired {
        return DesktopNodeStatus {
            state: NodeState::NotInstalled,
            service_mode: ServiceMode::None,
            installed: false,
            paired: false,
            version,
            device_id: None,
            error: None,
        };
    }

    let running = meta_matches && service_active && paired;
    DesktopNodeStatus {
        state: if running {
            NodeState::Running
        } else {
            NodeState::Stopped
        },
        service_mode: ServiceMode::Service,
        installed: true,
        paired,
        version,
        device_id,
        error: None,
    }
}

pub(crate) fn device_hostname() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            new_hidden_command("hostname")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .unwrap_or_else(|| "BokyBot Desktop".to_string());

    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "BokyBot Desktop".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocalBootstrapError {
    pub code: Option<String>,
    pub message: String,
}

fn extract_json_error_detail(stdout_text: &str) -> Option<(Option<String>, String)> {
    for line in stdout_text.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                let code = val
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|s| s.chars().filter(|c| !c.is_control()).take(64).collect::<String>())
                    .filter(|s| !s.is_empty());
                if let Some(msg) = val.get("message").and_then(|v| v.as_str()) {
                    let clean: String = msg.chars().filter(|c| !c.is_control()).take(200).collect();
                    if !clean.is_empty() {
                        return Some((code, clean));
                    }
                }
            }
        }
    }
    None
}

fn extract_json_error(stdout_text: &str) -> Option<String> {
    extract_json_error_detail(stdout_text).map(|(_, msg)| msg)
}

/// Runs silent Local Hub bootstrap enrollment (`--local-bootstrap --json`) without streaming
/// any output into the WebView or `LoginOutput`. Strips inherited `BOKY_*` env vars first so
/// only explicitly passed credentials reach the short-lived child process.
pub(crate) fn run_local_bootstrap_enroll(
    bin_path: &Path,
    args: &[String],
    env: &[(String, String)],
    node_home: &Path,
    active_child: &Arc<Mutex<Option<Child>>>,
) -> Result<(), LocalBootstrapError> {
    let mut cmd = new_hidden_command(bin_path);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, _) in std::env::vars() {
        if k.starts_with("BOKY_") {
            cmd.env_remove(k);
        }
    }
    for (k, v) in env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| LocalBootstrapError {
        code: Some("spawn_failed".to_string()),
        message: format!("failed to launch local node enrollment: {e}"),
    })?;

    let mut stdout = child.stdout.take().ok_or_else(|| LocalBootstrapError {
        code: Some("io".to_string()),
        message: "failed to capture local node enrollment stdout".to_string(),
    })?;
    let stderr = child.stderr.take();

    *active_child.lock().unwrap() = Some(child);

    let stderr_handle = std::thread::spawn(move || -> String {
        let mut buf = Vec::new();
        if let Some(err_stream) = stderr {
            let _ = err_stream.take(16 * 1024).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).trim().to_string()
    });

    let mut all_stdout = String::new();
    let mut chunk_buf = [0u8; 4096];
    let read_res = loop {
        match stdout.read(&mut chunk_buf) {
            Ok(0) => break Ok(()),
            Ok(n) => {
                let text = String::from_utf8_lossy(&chunk_buf[..n]).into_owned();
                sidecar::append_output(&mut all_stdout, &text);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => {
                break Err(LocalBootstrapError {
                    code: Some("io".to_string()),
                    message: format!("failed reading local node enrollment output: {err}"),
                });
            }
        }
    };

    let status = {
        let mut guard = active_child.lock().unwrap();
        guard
            .take()
            .ok_or_else(|| LocalBootstrapError {
                code: Some("cancelled".to_string()),
                message: "local node enrollment process handle missing".to_string(),
            })?
            .wait()
            .map_err(|e| LocalBootstrapError {
                code: Some("io".to_string()),
                message: format!("failed waiting for local node enrollment: {e}"),
            })?
    };
    let stderr_text = stderr_handle.join().unwrap_or_default();

    read_res?;

    if !status.success() {
        if let Some((code, message)) = extract_json_error_detail(&all_stdout) {
            return Err(LocalBootstrapError { code, message });
        }
        if !stderr_text.is_empty() {
            let clean: String = stderr_text
                .chars()
                .filter(|c| !c.is_control())
                .take(200)
                .collect();
            return Err(LocalBootstrapError {
                code: None,
                message: clean,
            });
        }
        return Err(LocalBootstrapError {
            code: None,
            message: "local node enrollment did not complete".to_string(),
        });
    }

    if !node_home.join(settings::IDENTITY_FILE).is_file() {
        return Err(LocalBootstrapError {
            code: Some("missing_identity".to_string()),
            message: "local node enrollment exited without writing device identity".to_string(),
        });
    }

    Ok(())
}

/// Spawns `<bin> login --hub <origin> --name <hostname> --json` with `BOKY_NODE_HOME`
/// (no secrets in argv) and streams stdout chunks to `on_chunk` as they arrive.
pub fn run_node_login_streaming<F>(
    bin_path: &Path,
    hub_origin: &Url,
    node_home: &Path,
    active_child: &Arc<Mutex<Option<Child>>>,
    on_chunk: F,
) -> Result<(), String>
where
    F: FnMut(&str),
{
    let origin = sidecar::canonical_origin(hub_origin);
    let name = device_hostname();
    let args = sidecar::login_json_args(&origin, &name);
    let env = sidecar::node_env(node_home, None);
    run_login_process_streaming(bin_path, &args, &env, node_home, active_child, on_chunk)
}

/// Spawns a `login --json` command with explicit argv and env (used both for remote `bokybot-node`
/// and bundled `bokybot-runtime --boky-mode=node`) and streams stdout chunks as they arrive.
pub(crate) fn run_login_process_streaming<F>(
    bin_path: &Path,
    args: &[String],
    env: &[(String, String)],
    node_home: &Path,
    active_child: &Arc<Mutex<Option<Child>>>,
    mut on_chunk: F,
) -> Result<(), String>
where
    F: FnMut(&str),
{
    let mut child = new_hidden_command(bin_path)
        .args(args)
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to launch bokybot-node login: {e}"))?;

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "failed to capture bokybot-node stdout".to_string())?;
    let stderr = child.stderr.take();

    *active_child.lock().unwrap() = Some(child);

    let stderr_handle = std::thread::spawn(move || -> String {
        let mut buf = Vec::new();
        if let Some(err_stream) = stderr {
            let _ = err_stream.take(16 * 1024).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).trim().to_string()
    });

    let mut all_stdout = String::new();
    let mut chunk_buf = [0u8; 4096];
    let read_res = loop {
        match stdout.read(&mut chunk_buf) {
            Ok(0) => break Ok(()),
            Ok(n) => {
                let text = String::from_utf8_lossy(&chunk_buf[..n]).into_owned();
                sidecar::append_output(&mut all_stdout, &text);
                on_chunk(&text);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => break Err(format!("failed reading bokybot-node login output: {err}")),
        }
    };

    let status = {
        let mut guard = active_child.lock().unwrap();
        guard
            .take()
            .ok_or_else(|| "login process handle missing".to_string())?
            .wait()
            .map_err(|e| format!("failed waiting for bokybot-node login: {e}"))?
    };
    let stderr_text = stderr_handle.join().unwrap_or_default();

    read_res?;

    if !status.success() {
        if let Some(msg) = extract_json_error(&all_stdout) {
            return Err(msg);
        }
        if !stderr_text.is_empty() {
            let clean: String = stderr_text
                .chars()
                .filter(|c| !c.is_control())
                .take(200)
                .collect();
            return Err(clean);
        }
        return Err("node pairing did not complete".to_string());
    }

    if !node_home.join(settings::IDENTITY_FILE).is_file() {
        return Err("node login exited without writing device identity".to_string());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_asset_name_covers_all_six_targets_and_rejects_unknown() {
        assert_eq!(node_asset_name("linux", "x64"), Some("bokybot-node-linux-x64"));
        assert_eq!(
            node_asset_name("linux", "arm64"),
            Some("bokybot-node-linux-arm64")
        );
        assert_eq!(
            node_asset_name("macos", "arm64"),
            Some("bokybot-node-darwin-arm64")
        );
        assert_eq!(
            node_asset_name("darwin", "arm64"),
            Some("bokybot-node-darwin-arm64")
        );
        assert_eq!(
            node_asset_name("macos", "x64"),
            Some("bokybot-node-darwin-x64")
        );
        assert_eq!(
            node_asset_name("darwin", "x64"),
            Some("bokybot-node-darwin-x64")
        );
        assert_eq!(
            node_asset_name("windows", "x64"),
            Some("bokybot-node-windows-x64.exe")
        );
        assert_eq!(
            node_asset_name("windows", "arm64"),
            Some("bokybot-node-windows-arm64.exe")
        );
        assert_eq!(node_asset_name("linux", "x86"), None);
        assert_eq!(node_asset_name("freebsd", "x64"), None);
    }

    #[test]
    fn node_binary_path_resolves_per_platform_locations() {
        let home = Path::new("/home/alice");
        let local = Path::new("C:\\Users\\Alice\\AppData\\Local");

        assert_eq!(
            node_binary_path(Some(home), None, "linux"),
            Some(PathBuf::from("/home/alice/.local/bin/bokybot-node"))
        );
        assert_eq!(
            node_binary_path(Some(home), None, "macos"),
            Some(PathBuf::from(
                "/home/alice/Library/Application Support/BokyBot/bin/bokybot-node"
            ))
        );
        assert_eq!(
            node_binary_path(None, Some(local), "windows"),
            Some(local.join("BokyBot").join("bokybot-node.exe"))
        );
        assert_eq!(node_binary_path(None, None, "linux"), None);
    }

    #[test]
    fn download_urls_and_redirect_safety_enforce_https_and_loopback_only() {
        assert!(is_safe_download_url("https", "hub.example", true));
        assert!(!is_safe_download_url("http", "127.0.0.1", true));
        assert!(!is_safe_download_url("http", "localhost", true));
        assert!(is_safe_download_url("http", "127.0.0.1", false));
        assert!(is_safe_download_url("http", "localhost", false));
        assert!(is_safe_download_url("http", "[::1]", false));
        assert!(!is_safe_download_url("http", "192.168.1.50", false));
        assert!(!is_safe_download_url("http", "hub.lan", false));
        assert!(!is_safe_download_url("file", "localhost", false));
        assert!(!is_safe_download_url("https", "", false));

        let https_hub = Url::parse("https://hub.example/app").unwrap();
        let (bin, sum) = download_urls(&https_hub, "linux", "x64").unwrap();
        assert_eq!(bin.as_str(), "https://hub.example/install/bokybot-node-linux-x64");
        assert_eq!(
            sum.as_str(),
            "https://hub.example/install/bokybot-node-linux-x64.sha256"
        );

        let local_hub = Url::parse("http://127.0.0.1:8080/").unwrap();
        assert!(download_urls(&local_hub, "windows", "x64").is_ok());

        let lan_hub = Url::parse("http://hub.lan:8080/").unwrap();
        assert!(download_urls(&lan_hub, "linux", "x64").is_err());
    }

    #[test]
    fn sha256_verification_matches_valid_and_rejects_mismatches() {
        let payload = b"bokybot-node-binary";
        let expected_hex = sha256_hex(payload);
        let sum_line = format!("{}  bokybot-node\n", expected_hex.to_ascii_uppercase());

        assert_eq!(parse_sha256_sum(&sum_line).as_deref(), Some(expected_hex.as_str()));
        assert_eq!(verify_sha256(payload, &sum_line), Ok(expected_hex));
        assert!(verify_sha256(b"tampered", &sum_line).is_err());
        assert!(verify_sha256(payload, "").is_err());
        assert!(verify_sha256(payload, "not-hex  bokybot-node").is_err());
    }

    #[test]
    fn render_systemd_unit_sets_restart_policy_and_node_home() {
        let bin = Path::new("/home/alice/.local/bin/bokybot-node");
        let hub = Url::parse("https://hub.example/ignored").unwrap();
        let home = Path::new("/home/alice/.local/share/bot.boky.desktop/nodes/hub-1");
        let unit = render_systemd_unit(bin, &hub, home);

        assert_eq!(
            systemd_unit_path(Path::new("/home/alice/.config")),
            PathBuf::from("/home/alice/.config/systemd/user/bokybot-node.service")
        );
        assert!(unit.contains("ExecStart=\"/home/alice/.local/bin/bokybot-node\" --hub https://hub.example"));
        assert!(unit.contains("Environment=\"BOKY_NODE_HOME=/home/alice/.local/share/bot.boky.desktop/nodes/hub-1\""));
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("RestartSec=5"));
        assert!(unit.contains("RestartPreventExitStatus=1 2"));
        assert!(unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn render_launchd_plist_xml_escapes_and_sets_keepalive_and_logs() {
        let home = Path::new("/Users/a&b");
        let bin = Path::new("/Users/a&b/Library/Application Support/BokyBot/bin/bokybot-node");
        let hub = Url::parse("https://hub.example").unwrap();
        let node_home = Path::new("/Users/a&b/Library/Application Support/bot.boky.desktop/nodes/h1");
        let log_dir = launchd_log_dir(home);

        assert_eq!(
            launchd_plist_path(home),
            PathBuf::from("/Users/a&b/Library/LaunchAgents/bot.boky.node.plist")
        );
        assert_eq!(
            log_dir,
            PathBuf::from("/Users/a&b/Library/Logs/BokyBot")
        );

        let plist = render_launchd_plist(bin, &hub, node_home, &log_dir);
        assert!(plist.contains("<string>bot.boky.node</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(plist.contains("<key>SuccessfulExit</key>\n    <false/>"));
        assert!(plist.contains("<key>BOKY_NODE_HOME</key>"));
        assert!(plist.contains("/Users/a&amp;b/Library/Logs/BokyBot/node.out.log"));
        assert!(plist.contains("/Users/a&amp;b/Library/Logs/BokyBot/node.err.log"));
        assert_eq!(xml_escape("a&b<c>'d\""), "a&amp;b&lt;c&gt;&apos;d&quot;");
    }

    #[test]
    fn render_windows_task_xml_contains_required_task_scheduler_settings() {
        let bin = Path::new("C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe");
        let hub = Url::parse("https://hub.example:8443/path").unwrap();
        let node_home = Path::new("C:\\Users\\Alice\\AppData\\Roaming\\bot.boky.desktop\\nodes\\hub-1");
        let xml = render_windows_task_xml(bin, &hub, node_home);

        assert!(xml.contains("BokyBotNode"));
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("<RunLevel>LeastPrivilege</RunLevel>"));
        assert!(xml.contains("<Hidden>true</Hidden>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(xml.contains("<Interval>PT1M</Interval>"));
        assert!(xml.contains("<Count>3</Count>"));
        assert!(xml.contains("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
        assert!(xml.contains("bokybot-node.exe</Command>"));
        assert!(xml.contains(
            "<Arguments>--hub https://hub.example:8443 --home &quot;C:\\Users\\Alice\\AppData\\Roaming\\bot.boky.desktop\\nodes\\hub-1&quot;</Arguments>"
        ));
    }

    #[test]
    fn extract_json_error_detail_parses_structured_code_and_message() {
        let raw = r#"{"ok":false,"error":"unclaimed","message":"waiting for owner"}"#;
        assert_eq!(
            extract_json_error_detail(raw),
            Some((Some("unclaimed".to_string()), "waiting for owner".to_string()))
        );
        assert_eq!(extract_json_error_detail(r#"{"ok":true}"#), None);
    }
}
