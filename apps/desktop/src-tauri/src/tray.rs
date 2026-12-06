//! U-20: the tray icon. The app keeps running when the window is closed, so there is one
//! place to bring it back, start the app at login, check for an update, or quit (and stop
//! the sidecar with it).

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Manager, Runtime,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_updater::UpdaterExt;

/// What an update check found. The tray carries the outcome in words: the app has no page
/// of its own to say it in (the window shows the Hub's own page), and an error's text is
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

pub fn install(app: &App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show BokyBot", true, None::<&str>)?;
    // U-20: "start with the system". The tray is the app's only chrome (the window shows
    // the Hub's own page), so the entry is toggled here. It is off until the user asks for
    // it: an autostart entry is a change to their machine, not ours to make silently.
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start BokyBot when I sign in",
        true,
        autostart_enabled(app),
        None::<&str>,
    )?;
    let update = MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>)?;
    let change_hub = MenuItem::with_id(app, "change_hub", "Change Hub...", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &autostart, &update, &change_hub, &quit])?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().expect("window icon").clone())
        .title("BokyBot")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "autostart" => toggle_autostart(app, &autostart),
            // The webview is not given the updater's IPC permission, so the update is
            // initiated from Rust. Checking is a deliberate user action, so an available
            // update is installed and the app restarted without a second prompt (U-20); a
            // progress dialog belongs with the onboarding UI.
            "update" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { check_for_updates(app).await });
            }
            "change_hub" => crate::change_hub(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

/// Whether the app is registered to start at login, as the system sees it.
fn autostart_enabled(app: &App) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Turns the "start with the system" entry on or off, and keeps the menu's tick in step
/// with what the system has. It fails closed: if the current state can't be read, nothing
/// is changed, because an entry we can't see is one we can't turn off.
fn toggle_autostart<R: Runtime>(app: &AppHandle<R>, item: &CheckMenuItem<R>) {
    let manager = app.autolaunch();
    let enabled = match manager.is_enabled() {
        Ok(enabled) => enabled,
        Err(error) => {
            eprintln!("bokybot: the autostart entry could not be read: {error}");
            status(app, "BokyBot could not read its autostart entry");
            return;
        }
    };
    let result = if enabled {
        manager.disable()
    } else {
        manager.enable()
    };
    match result {
        Ok(()) => {
            let _ = item.set_checked(!enabled);
        }
        Err(error) => {
            eprintln!("bokybot: the autostart entry didn't change: {error}");
            status(app, "BokyBot could not change its autostart entry");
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
}
