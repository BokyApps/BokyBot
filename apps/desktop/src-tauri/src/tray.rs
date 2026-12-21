//! System tray icon and dynamic Dual-Mode menu:
//! Open BokyBot, Local Hub status + Start / Stop / Restart, Saved Hubs, Switch Hub / Setup…,
//! Keep running in background, Launch at login, Check for updates, and Quit.

use crate::settings::{self, HubEntry};
use crate::TrayLocalHubState;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Manager, Runtime, Url,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_updater::UpdaterExt;

pub const HUB_MENU_PREFIX: &str = "hub:";
pub const MENU_SHOW: &str = "show";
pub const MENU_LOCAL_HUB_STATUS: &str = "local_hub_status";
pub const MENU_LOCAL_HUB_START: &str = "local_hub_start";
pub const MENU_LOCAL_HUB_STOP: &str = "local_hub_stop";
pub const MENU_LOCAL_HUB_RESTART: &str = "local_hub_restart";
pub const MENU_MANAGE_HUBS: &str = "manage_hubs";
pub const MENU_KEEP_BACKGROUND: &str = "keep_background";
pub const MENU_AUTOSTART: &str = "autostart";
pub const MENU_UPDATE: &str = "update";
pub const MENU_QUIT: &str = "quit";

/// What an update check found. The tray carries the outcome in words: an error's text is
/// never shown to the user (AGENTS.md: a message names the rule, never the value).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateOutcome {
    /// A newer release exists and is being installed.
    Installing,
    /// This build is the newest release.
    UpToDate,
    /// This build has no release endpoint yet (the release pipeline fills it in).
    NotConfigured,
    /// The check failed.
    Failed,
}

/// The words the tray shows for an outcome.
pub fn update_status(outcome: UpdateOutcome) -> &'static str {
    match outcome {
        UpdateOutcome::Installing => "Installing the update...",
        UpdateOutcome::UpToDate => "BokyBot is up to date",
        UpdateOutcome::NotConfigured => "This build has no update endpoint yet",
        UpdateOutcome::Failed => "The update check failed",
    }
}

pub fn hub_menu_id(hub_id: &str) -> String {
    format!("{HUB_MENU_PREFIX}{hub_id}")
}

pub fn parse_hub_menu_id(menu_id: &str) -> Option<&str> {
    menu_id
        .strip_prefix(HUB_MENU_PREFIX)
        .filter(|id| settings::is_valid_hub_id(id))
}

pub fn format_hub_menu_label(hub: &HubEntry) -> String {
    let clean_label: String = hub
        .label
        .chars()
        .filter(|c| !c.is_control() && *c != '\u{2028}' && *c != '\u{2029}')
        .take(64)
        .collect();
    let label = clean_label.trim();

    let host = Url::parse(&hub.url)
        .ok()
        .and_then(|u| match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => Some(format!("{h}:{p}")),
            (Some(h), None) => Some(h.to_string()),
            _ => None,
        })
        .unwrap_or_else(|| hub.url.clone());

    if label.is_empty() || label.eq_ignore_ascii_case(&host) {
        host
    } else {
        format!("{label} ({host})")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LocalHubControlFlags {
    pub show_controls: bool,
    pub can_start: bool,
    pub can_stop: bool,
    pub can_restart: bool,
}

pub(crate) fn local_hub_status_label(state: TrayLocalHubState) -> Option<String> {
    match state {
        TrayLocalHubState::NotConfigured => None,
        TrayLocalHubState::Running { port } => Some(format!("Local Hub: Running (:{port})")),
        TrayLocalHubState::Starting => Some("Local Hub: Starting…".to_string()),
        TrayLocalHubState::Stopped => Some("Local Hub: Stopped".to_string()),
        TrayLocalHubState::Stopping => Some("Local Hub: Stopping…".to_string()),
        TrayLocalHubState::Error => Some("Local Hub: Error".to_string()),
    }
}

pub(crate) fn local_hub_control_flags(state: TrayLocalHubState) -> LocalHubControlFlags {
    match state {
        TrayLocalHubState::NotConfigured => LocalHubControlFlags {
            show_controls: false,
            can_start: true,
            can_stop: false,
            can_restart: false,
        },
        TrayLocalHubState::Stopped => LocalHubControlFlags {
            show_controls: true,
            can_start: true,
            can_stop: false,
            can_restart: false,
        },
        TrayLocalHubState::Starting => LocalHubControlFlags {
            show_controls: true,
            can_start: false,
            can_stop: true,
            can_restart: false,
        },
        TrayLocalHubState::Running { .. } => LocalHubControlFlags {
            show_controls: true,
            can_start: false,
            can_stop: true,
            can_restart: true,
        },
        TrayLocalHubState::Stopping => LocalHubControlFlags {
            show_controls: true,
            can_start: false,
            can_stop: false,
            can_restart: false,
        },
        TrayLocalHubState::Error => LocalHubControlFlags {
            show_controls: true,
            can_start: true,
            can_stop: false,
            can_restart: true,
        },
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let snapshot = crate::tray_snapshot(app);
    let show = MenuItem::with_id(app, MENU_SHOW, "Open BokyBot", true, None::<&str>)?;

    let mut builder = MenuBuilder::new(app).item(&show).separator();

    let flags = local_hub_control_flags(snapshot.local_hub);
    if let Some(status_label) = local_hub_status_label(snapshot.local_hub) {
        let status_item =
            MenuItem::with_id(app, MENU_LOCAL_HUB_STATUS, status_label, false, None::<&str>)?;
        let start_item = MenuItem::with_id(
            app,
            MENU_LOCAL_HUB_START,
            "Start Local Hub",
            flags.can_start,
            None::<&str>,
        )?;
        let stop_item = MenuItem::with_id(
            app,
            MENU_LOCAL_HUB_STOP,
            "Stop Local Hub",
            flags.can_stop,
            None::<&str>,
        )?;
        let restart_item = MenuItem::with_id(
            app,
            MENU_LOCAL_HUB_RESTART,
            "Restart Local Hub",
            flags.can_restart,
            None::<&str>,
        )?;
        builder = builder
            .item(&status_item)
            .item(&start_item)
            .item(&stop_item)
            .item(&restart_item)
            .separator();
    } else {
        let setup_local = MenuItem::with_id(
            app,
            MENU_LOCAL_HUB_START,
            "Start Local Hub on This Computer…",
            true,
            None::<&str>,
        )?;
        builder = builder.item(&setup_local).separator();
    }

    for hub in &snapshot.settings.hubs {
        let checked = snapshot.settings.active_hub_id.as_deref() == Some(hub.id.as_str());
        let item = CheckMenuItem::with_id(
            app,
            hub_menu_id(&hub.id),
            format_hub_menu_label(hub),
            true,
            checked,
            None::<&str>,
        )?;
        builder = builder.item(&item);
    }

    let manage_hubs = MenuItem::with_id(
        app,
        MENU_MANAGE_HUBS,
        "Switch Hub / Setup…",
        true,
        None::<&str>,
    )?;
    let keep_bg = CheckMenuItem::with_id(
        app,
        MENU_KEEP_BACKGROUND,
        "Keep running in background",
        true,
        snapshot.settings.keep_running_in_background,
        None::<&str>,
    )?;
    let autostart = CheckMenuItem::with_id(
        app,
        MENU_AUTOSTART,
        "Launch at login",
        true,
        autostart_enabled(app),
        None::<&str>,
    )?;
    let update = MenuItem::with_id(app, MENU_UPDATE, "Check for updates", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;

    builder
        .item(&manage_hubs)
        .separator()
        .item(&keep_bg)
        .item(&autostart)
        .item(&update)
        .item(&quit)
        .build()
}

pub fn install(app: &App) -> tauri::Result<()> {
    let menu = build_menu(app.handle())?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().expect("window icon").clone())
        .title("BokyBot")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            match id {
                MENU_SHOW => crate::open_bokybot_from_tray(app),
                MENU_LOCAL_HUB_START => crate::start_local_hub_from_tray(app),
                MENU_LOCAL_HUB_STOP => crate::stop_local_hub_from_tray(app),
                MENU_LOCAL_HUB_RESTART => crate::restart_local_hub_from_tray(app),
                MENU_MANAGE_HUBS => crate::open_hub_manager_window(app),
                MENU_KEEP_BACKGROUND => crate::toggle_keep_in_background_from_tray(app),
                MENU_AUTOSTART => toggle_autostart(app),
                // The webview is not given the updater's IPC permission, so the update is
                // initiated from Rust. Checking is a deliberate user action, so an available
                // update is installed and the app restarted without a second prompt (U-20).
                MENU_UPDATE => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move { check_for_updates(app).await });
                }
                MENU_QUIT => app.exit(0),
                _ => {
                    if let Some(hub_id) = parse_hub_menu_id(id) {
                        let hub_id = hub_id.to_string();
                        crate::switch_to_hub_from_tray(app, &hub_id);
                    }
                }
            }
        })
        .build(app)?;
    Ok(())
}

/// Rebuilds the tray menu in place so Local Hub status, saved Hubs, background preference,
/// and autostart state stay current.
pub fn rebuild_menu(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id("main") {
        match build_menu(app) {
            Ok(menu) => {
                if let Err(error) = tray.set_menu(Some(menu)) {
                    eprintln!("bokybot: couldn't update the tray menu: {error}");
                }
            }
            Err(error) => {
                eprintln!("bokybot: couldn't build the tray menu: {error}");
            }
        }
    }
}

/// Whether the app is registered to start at login, as the system sees it.
fn autostart_enabled<R: Runtime, M: Manager<R>>(app: &M) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Turns the "start with the system" entry on or off, and keeps the menu's tick in step
/// with what the system has. It fails closed: if the current state can't be read, nothing
/// is changed, because an entry we can't see is one we can't turn off.
fn toggle_autostart(app: &AppHandle) {
    let manager = app.autolaunch();
    let enabled = match manager.is_enabled() {
        Ok(enabled) => enabled,
        Err(error) => {
            eprintln!("bokybot: the autostart entry could not be read: {error}");
            status(app, "BokyBot could not read its autostart entry");
            rebuild_menu(app);
            return;
        }
    };
    let result = if enabled {
        manager.disable()
    } else {
        manager.enable()
    };
    match result {
        Ok(()) => rebuild_menu(app),
        Err(error) => {
            eprintln!("bokybot: the autostart entry didn't change: {error}");
            status(app, "BokyBot could not change its autostart entry");
            rebuild_menu(app);
        }
    }
}

/// Tells the user what happened, in the app's only chrome: the tray.
fn status<R: Runtime>(app: &AppHandle<R>, message: &str) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_title(Some(message));
        let _ = tray.set_tooltip(Some(message));
    }
}

/// Checks the configured endpoint and, if there is a newer release, installs it and restarts.
async fn check_for_updates(app: AppHandle) {
    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(error) => {
            // This build has no release endpoint yet: the release pipeline fills it in
            // (D-12, X-05), and `build.rs` refuses a release bundle that still has the
            // placeholders.
            eprintln!("bokybot: the updater is not set up: {error}");
            status(&app, update_status(UpdateOutcome::NotConfigured));
            return;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            status(&app, update_status(UpdateOutcome::Installing));
            let app_for_exit = app.clone();
            match update
                .download_and_install(
                    |_, _| {},
                    move || {
                        app_for_exit
                            .state::<crate::hub_manager::HubManager>()
                            .shutdown_blocking(crate::hub_manager::GRACEFUL_SHUTDOWN_TIMEOUT);
                    },
                )
                .await
            {
                Ok(()) => app.restart(),
                Err(error) => {
                    eprintln!("bokybot: the update didn't install: {error}");
                    status(&app, update_status(UpdateOutcome::Failed));
                }
            }
        }
        Ok(None) => status(&app, update_status(UpdateOutcome::UpToDate)),
        Err(error) => {
            eprintln!("bokybot: the update check failed: {error}");
            status(&app, update_status(UpdateOutcome::Failed));
        }
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::HubMode;

    #[test]
    fn every_outcome_has_a_message_and_no_error_text() {
        assert_eq!(
            update_status(UpdateOutcome::UpToDate),
            "BokyBot is up to date"
        );
        assert_eq!(
            update_status(UpdateOutcome::NotConfigured),
            "This build has no update endpoint yet"
        );
        assert_eq!(update_status(UpdateOutcome::Failed), "The update check failed");
        assert_eq!(
            update_status(UpdateOutcome::Installing),
            "Installing the update..."
        );
        // The words are fixed: an error's text never reaches the user (AGENTS.md).
        for outcome in [
            UpdateOutcome::Installing,
            UpdateOutcome::UpToDate,
            UpdateOutcome::NotConfigured,
            UpdateOutcome::Failed,
        ] {
            let message = update_status(outcome);
            assert!(!message.is_empty());
            assert!(!message.contains("http"));
        }
    }

    #[test]
    fn hub_menu_id_round_trips_and_rejects_unsafe_ids() {
        assert_eq!(hub_menu_id("home-hub-1"), "hub:home-hub-1");
        assert_eq!(hub_menu_id("local"), "hub:local");
        assert_eq!(parse_hub_menu_id("hub:home-hub-1"), Some("home-hub-1"));
        assert_eq!(parse_hub_menu_id("hub:local"), Some("local"));
        assert_eq!(parse_hub_menu_id("home-hub-1"), None);
        assert_eq!(parse_hub_menu_id("hub:"), None);
        assert_eq!(parse_hub_menu_id("hub:../evil"), None);
        assert_eq!(parse_hub_menu_id("hub:a/b"), None);
    }

    #[test]
    fn format_hub_menu_label_displays_label_and_host_cleanly() {
        let local = HubEntry {
            id: "local".to_string(),
            label: "This Computer".to_string(),
            mode: HubMode::Local,
            url: "http://127.0.0.1:18080".to_string(),
            port: Some(18080),
        };
        assert_eq!(
            format_hub_menu_label(&local),
            "This Computer (127.0.0.1:18080)"
        );

        let custom = HubEntry {
            id: "h1".to_string(),
            label: "Home\nHub".to_string(),
            mode: HubMode::Remote,
            url: "https://boky.example.com".to_string(),
            port: None,
        };
        assert_eq!(
            format_hub_menu_label(&custom),
            "HomeHub (boky.example.com)"
        );

        let same_as_host = HubEntry {
            id: "h2".to_string(),
            label: "127.0.0.1:8080".to_string(),
            mode: HubMode::Remote,
            url: "http://127.0.0.1:8080".to_string(),
            port: None,
        };
        assert_eq!(format_hub_menu_label(&same_as_host), "127.0.0.1:8080");
    }

    #[test]
    fn local_hub_status_label_and_control_flags_match_lifecycle_states() {
        assert_eq!(local_hub_status_label(TrayLocalHubState::NotConfigured), None);
        assert_eq!(
            local_hub_status_label(TrayLocalHubState::Running { port: 18080 }).as_deref(),
            Some("Local Hub: Running (:18080)")
        );
        assert_eq!(
            local_hub_status_label(TrayLocalHubState::Starting).as_deref(),
            Some("Local Hub: Starting…")
        );
        assert_eq!(
            local_hub_status_label(TrayLocalHubState::Stopped).as_deref(),
            Some("Local Hub: Stopped")
        );
        assert_eq!(
            local_hub_status_label(TrayLocalHubState::Stopping).as_deref(),
            Some("Local Hub: Stopping…")
        );
        assert_eq!(
            local_hub_status_label(TrayLocalHubState::Error).as_deref(),
            Some("Local Hub: Error")
        );

        let running = local_hub_control_flags(TrayLocalHubState::Running { port: 18080 });
        assert!(running.show_controls);
        assert!(!running.can_start);
        assert!(running.can_stop);
        assert!(running.can_restart);

        let stopped = local_hub_control_flags(TrayLocalHubState::Stopped);
        assert!(stopped.show_controls);
        assert!(stopped.can_start);
        assert!(!stopped.can_stop);
        assert!(!stopped.can_restart);

        let starting = local_hub_control_flags(TrayLocalHubState::Starting);
        assert!(!starting.can_start);
        assert!(starting.can_stop);
        assert!(!starting.can_restart);

        let error = local_hub_control_flags(TrayLocalHubState::Error);
        assert!(error.can_start);
        assert!(!error.can_stop);
        assert!(error.can_restart);
    }
}
