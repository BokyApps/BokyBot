//! U-20: the tray icon. The app keeps running when the window is closed, so there is one
//! place to bring it back, switch between saved Hubs, open the Hub manager, start the app at
//! login, check for an update, or quit.

use crate::settings::{self, HubEntry};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Manager, Runtime, Url,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_updater::UpdaterExt;

pub const HUB_MENU_PREFIX: &str = "hub:";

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

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "Show BokyBot", true, None::<&str>)?;
    let snapshot = app.state::<crate::AppSettings>().snapshot();

    let mut builder = MenuBuilder::new(app).item(&show).separator();

    for hub in &snapshot.hubs {
        let checked = snapshot.active_hub_id.as_deref() == Some(hub.id.as_str());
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

    let manage_hubs = MenuItem::with_id(app, "manage_hubs", "Manage Hubs...", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start BokyBot when I sign in",
        true,
        autostart_enabled(app),
        None::<&str>,
    )?;
    let update = MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    builder
        .item(&manage_hubs)
        .separator()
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
                "show" => show_main(app),
                "manage_hubs" => crate::open_hub_manager_window(app),
                "autostart" => toggle_autostart(app),
                // The webview is not given the updater's IPC permission, so the update is
                // initiated from Rust. Checking is a deliberate user action, so an available
                // update is installed and the app restarted without a second prompt (U-20).
                "update" => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move { check_for_updates(app).await });
                }
                "quit" => app.exit(0),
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

/// Rebuilds the tray menu in place so saved Hubs, active Hub checkmark, and autostart state stay current.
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
            match update.download_and_install(|_, _| {}, || {}).await {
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
        assert_eq!(parse_hub_menu_id("hub:home-hub-1"), Some("home-hub-1"));
        assert_eq!(parse_hub_menu_id("home-hub-1"), None);
        assert_eq!(parse_hub_menu_id("hub:"), None);
        assert_eq!(parse_hub_menu_id("hub:../evil"), None);
        assert_eq!(parse_hub_menu_id("hub:a/b"), None);
    }

    #[test]
    fn format_hub_menu_label_displays_label_and_host_cleanly() {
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
}
