//! Native <-> WebView desktop status bridge and strict `bokydesktop://action/...` parser.
//!
//! The Hub page receives zero Tauri IPC capabilities. Instead, Rust injects a frozen status
//! snapshot (`window.__BOKY_DESKTOP__` + `bokybot:desktop-status`) strictly when the main window's
//! origin matches the active Hub's origin, and intercepts custom-scheme navigations to
//! `bokydesktop://action/<enum>`. OS-modifying actions always require explicit user confirmation
//! in the local `confirm` window before executing.

use crate::settings::HubMode;
use crate::sidecar;
use serde::{Deserialize, Serialize};
use tauri::Url;

/// Keep in step with `packages/ui/src/desktop/desktop-bridge.ts`.
pub const DESKTOP_STATUS_GLOBAL: &str = "__BOKY_DESKTOP__";
pub const DESKTOP_STATUS_EVENT: &str = "bokybot:desktop-status";
pub const ACTION_SCHEME: &str = "bokydesktop";
pub const ACTION_HOST: &str = "action";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeState {
    NotInstalled,
    Installing,
    Running,
    Stopped,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceMode {
    Service,
    Sidecar,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNodeStatus {
    pub state: NodeState,
    pub service_mode: ServiceMode,
    pub installed: bool,
    pub paired: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub mode: HubMode,
    pub hub_id: String,
    pub hub_label: String,
    pub hub_origin: String,
    pub hub_count: usize,
    pub node: DesktopNodeStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopAction {
    NodeInstall,
    NodeUpdate,
    NodeRestart,
    NodeUninstall,
    OpenHubManager,
    CancelLocalSetup,
}

impl DesktopAction {
    /// Strict action parser: only exact `bokydesktop://action/<enum>` URLs with no port,
    /// credentials, query string, fragment, or extra path segments are accepted.
    pub fn parse_action_url(url: &Url) -> Option<Self> {
        if url.scheme() != ACTION_SCHEME {
            return None;
        }
        if url.host_str() != Some(ACTION_HOST) {
            return None;
        }
        if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        if url.query().is_some() || url.fragment().is_some() {
            return None;
        }
        let raw = url.as_str();
        if raw.contains('?') || raw.contains('#') {
            return None;
        }
        let action = match url.path() {
            "/node.install" => Self::NodeInstall,
            "/node.update" => Self::NodeUpdate,
            "/node.restart" => Self::NodeRestart,
            "/node.uninstall" => Self::NodeUninstall,
            "/desktop.openHubManager" => Self::OpenHubManager,
            "/desktop.cancelLocalSetup" => Self::CancelLocalSetup,
            _ => return None,
        };
        let expected = format!("{ACTION_SCHEME}://{ACTION_HOST}/{}", action.as_str());
        if raw == expected {
            Some(action)
        } else {
            None
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::NodeInstall => "node.install",
            Self::NodeUpdate => "node.update",
            Self::NodeRestart => "node.restart",
            Self::NodeUninstall => "node.uninstall",
            Self::OpenHubManager => "desktop.openHubManager",
            Self::CancelLocalSetup => "desktop.cancelLocalSetup",
        }
    }

    pub fn requires_confirmation(self) -> bool {
        !matches!(self, Self::OpenHubManager | Self::CancelLocalSetup)
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::NodeInstall => "Install BokyBot Node",
            Self::NodeUpdate => "Update BokyBot Node",
            Self::NodeRestart => "Restart BokyBot Node",
            Self::NodeUninstall => "Uninstall BokyBot Node",
            Self::OpenHubManager => "Open Hub Manager",
            Self::CancelLocalSetup => "Back to Setup",
        }
    }

    pub fn summary_for_mode(self, mode: HubMode, hub_label: &str, hub_origin: &str) -> String {
        if mode == HubMode::Local {
            return match self {
                Self::NodeInstall | Self::NodeUpdate => format!(
                    "Enable and automatically connect this computer's local control node to your local BokyBot Hub ({hub_label}) in the background."
                ),
                Self::NodeRestart => format!(
                    "Restart the bundled local control node connected to {hub_label} ({hub_origin})."
                ),
                Self::NodeUninstall => "Stop and disable the local control node for this computer. Your local Hub and pairing keys are kept.".to_string(),
                Self::OpenHubManager => "Open the BokyBot Hub Manager.".to_string(),
                Self::CancelLocalSetup => "Stop the local BokyBot Hub and return to setup choices.".to_string(),
            };
        }
        match self {
            Self::NodeInstall => format!(
                "Download bokybot-node from {hub_origin}, verify its SHA-256 checksum, register this computer, and start the background node service for {hub_label}."
            ),
            Self::NodeUpdate => format!(
                "Download the latest bokybot-node binary from {hub_origin}, verify its SHA-256 checksum, and restart the background node service for {hub_label}."
            ),
            Self::NodeRestart => format!(
                "Restart the background bokybot-node service connected to {hub_label} ({hub_origin})."
            ),
            Self::NodeUninstall => "Stop and remove the background bokybot-node service and binary. Device pairing keys in your app data folder are kept.".to_string(),
            Self::OpenHubManager => "Open the BokyBot Hub Manager.".to_string(),
            Self::CancelLocalSetup => "Open the BokyBot Hub Manager.".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAction {
    pub nonce: String,
    pub action: DesktopAction,
    pub mode: HubMode,
    pub hub_id: String,
    pub hub_label: String,
    pub hub_origin: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingActionView {
    pub nonce: String,
    pub action: String,
    pub title: String,
    pub summary: String,
    pub hub_label: String,
    pub hub_origin: String,
}

impl PendingAction {
    pub fn to_view(&self) -> PendingActionView {
        PendingActionView {
            nonce: self.nonce.clone(),
            action: self.action.as_str().to_string(),
            title: self.action.title().to_string(),
            summary: self
                .action
                .summary_for_mode(self.mode, &self.hub_label, &self.hub_origin),
            hub_label: self.hub_label.clone(),
            hub_origin: self.hub_origin.clone(),
        }
    }
}

pub fn normalized_os() -> &'static str {
    std::env::consts::OS
}

pub fn normalized_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// Builds the JS snippet that parses, deep-freezes, assigns `window.__BOKY_DESKTOP__`,
/// and dispatches `bokybot:desktop-status`.
pub fn desktop_status_script(status: &DesktopStatus) -> String {
    let json = serde_json::to_string(status).unwrap_or_else(|_| "{}".to_string());
    let literal = sidecar::html_safe_literal(&json);
    let event = serde_json::to_string(DESKTOP_STATUS_EVENT).unwrap_or_default();
    format!(
        "(()=>{{const s=JSON.parse({literal});\
         if(s&&typeof s==='object'&&s.node&&typeof s.node==='object'){{Object.freeze(s.node);}}\
         Object.freeze(s);\
         window.{DESKTOP_STATUS_GLOBAL}=s;\
         window.dispatchEvent(new CustomEvent({event},{{detail:s}}));}})();"
    )
}

/// Returns `true` only when the loaded page's canonical origin equals the active Hub's origin.
pub fn origin_matches(page_origin: Option<&str>, hub_origin: &str) -> bool {
    !hub_origin.is_empty() && page_origin == Some(hub_origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_status() -> DesktopStatus {
        DesktopStatus {
            version: "0.0.0".to_string(),
            os: "linux".to_string(),
            arch: "x64".to_string(),
            mode: HubMode::Remote,
            hub_id: "hub-1".to_string(),
            hub_label: "Home </script>\u{2028}".to_string(),
            hub_origin: "https://hub.example".to_string(),
            hub_count: 2,
            node: DesktopNodeStatus {
                state: NodeState::Running,
                service_mode: ServiceMode::Service,
                installed: true,
                paired: true,
                version: Some("1.2.3".to_string()),
                device_id: Some("dev_123".to_string()),
                error: None,
            },
        }
    }

    #[test]
    fn desktop_status_serializes_expected_json_shape() {
        let val = serde_json::to_value(sample_status()).unwrap();
        assert_eq!(val["version"], "0.0.0");
        assert_eq!(val["os"], "linux");
        assert_eq!(val["arch"], "x64");
        assert_eq!(val["mode"], "remote");
        assert_eq!(val["hubId"], "hub-1");
        assert_eq!(val["hubOrigin"], "https://hub.example");
        assert_eq!(val["node"]["state"], "running");
        assert_eq!(val["node"]["serviceMode"], "service");
        assert_eq!(val["node"]["installed"], true);
        assert_eq!(val["node"]["paired"], true);
        assert_eq!(val["node"]["version"], "1.2.3");
        assert_eq!(val["node"]["deviceId"], "dev_123");
        assert!(val["node"].get("error").is_none());
    }

    #[test]
    fn desktop_status_script_freezes_and_escapes_html_and_line_separators() {
        let script = desktop_status_script(&sample_status());
        assert!(script.contains("JSON.parse("));
        assert!(script.contains("Object.freeze(s.node)"));
        assert!(script.contains("Object.freeze(s)"));
        assert!(script.contains("window.__BOKY_DESKTOP__=s;"));
        assert!(script.contains("new CustomEvent(\"bokybot:desktop-status\",{detail:s})"));
        assert!(!script.contains("</script>"));
        assert!(!script.contains('\u{2028}'));
        assert!(script.contains("\\u003c/script\\u003e"));
        assert!(script.contains("\\u2028"));
    }

    #[test]
    fn action_url_parser_accepts_only_exact_enum_urls_and_rejects_abuse() {
        assert_eq!(
            DesktopAction::parse_action_url(&Url::parse("bokydesktop://action/node.install").unwrap()),
            Some(DesktopAction::NodeInstall)
        );
        assert_eq!(
            DesktopAction::parse_action_url(&Url::parse("bokydesktop://action/node.update").unwrap()),
            Some(DesktopAction::NodeUpdate)
        );
        assert_eq!(
            DesktopAction::parse_action_url(&Url::parse("bokydesktop://action/node.restart").unwrap()),
            Some(DesktopAction::NodeRestart)
        );
        assert_eq!(
            DesktopAction::parse_action_url(&Url::parse("bokydesktop://action/node.uninstall").unwrap()),
            Some(DesktopAction::NodeUninstall)
        );
        assert_eq!(
            DesktopAction::parse_action_url(
                &Url::parse("bokydesktop://action/desktop.openHubManager").unwrap()
            ),
            Some(DesktopAction::OpenHubManager)
        );
        assert_eq!(
            DesktopAction::parse_action_url(
                &Url::parse("bokydesktop://action/desktop.cancelLocalSetup").unwrap()
            ),
            Some(DesktopAction::CancelLocalSetup)
        );

        let rejected = [
            "https://action/node.install",
            "bokydesktop://other/node.install",
            "bokydesktop://action/node.install?confirm=true",
            "bokydesktop://action/node.install?",
            "bokydesktop://action/node.install#frag",
            "bokydesktop://action/node.install#",
            "bokydesktop://action:8080/node.install",
            "bokydesktop://user@action/node.install",
            "bokydesktop://user:pw@action/node.install",
            "bokydesktop://action/node.install/",
            "bokydesktop://action/node.install/extra",
            "bokydesktop://action//node.install",
            "bokydesktop://action/NODE.INSTALL",
            "bokydesktop://action/unknown",
            "bokydesktop:action/node.install",
        ];
        for raw in rejected {
            let url = Url::parse(raw).unwrap();
            assert_eq!(
                DesktopAction::parse_action_url(&url),
                None,
                "expected {raw} to be rejected"
            );
        }
    }

    #[test]
    fn confirmation_policy_and_origin_matching() {
        assert!(DesktopAction::NodeInstall.requires_confirmation());
        assert!(DesktopAction::NodeUpdate.requires_confirmation());
        assert!(DesktopAction::NodeRestart.requires_confirmation());
        assert!(DesktopAction::NodeUninstall.requires_confirmation());
        assert!(!DesktopAction::OpenHubManager.requires_confirmation());
        assert!(!DesktopAction::CancelLocalSetup.requires_confirmation());

        assert!(origin_matches(
            Some("https://hub.example"),
            "https://hub.example"
        ));
        assert!(!origin_matches(
            Some("https://evil.example"),
            "https://hub.example"
        ));
        assert!(!origin_matches(None, "https://hub.example"));
        assert!(!origin_matches(Some(""), ""));
    }
}
