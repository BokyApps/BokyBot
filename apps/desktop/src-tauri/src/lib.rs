//! Desktop shell (Tauri 2): multi-Hub client + optional OS-service node installer.
//!
//! Why the main window loads the Hub rather than a bundled copy of the UI: the UI is same-origin
//! with its Hub by design (`/api/auth/*`, session cookie, passkeys bound to the Hub's domain,
//! the Hub's CSP, SEC-11). On first run (or when managing Hubs) a local page (`apps/desktop/ui`)
//! lets the user add, switch, or remove Hubs.
//!
//! Security boundary (SEC-30, T3.06):
//! - No capability grants any IPC to remote Hub pages (`capabilities/default.json` is `local: true`).
//! - Every `#[tauri::command]` handler enforces `require_app_page(&window)?` first.
//! - Remote Hub pages receive frozen status via `window.__BOKY_DESKTOP__` and `login --json`
//!   output via `window.__BOKY_NODE_OUTPUT__` ONLY when the main window's origin matches the active
//!   Hub's origin.
//! - Remote Hub pages trigger fixed-enum `bokydesktop://action/<enum>` navigations that are always
//!   intercepted (`return false`), origin-verified, and (for OS-modifying actions) confirmed in
//!   the separate local `confirm` window with a single-use nonce before execution.

mod bridge;
mod service;
mod settings;
mod sidecar;
mod tray;

use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_shell::process::CommandChild;

static NEXT_NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Legacy sidecar handle kept for clean shutdown of any child process on exit or upgrade.
#[derive(Default)]
struct Sidecar(Mutex<Option<CommandChild>>);

impl Sidecar {
    fn stop(&self) {
        if let Some(child) = self.0.lock().unwrap().take() {
            let _ = child.kill();
        }
    }
}

/// Active `bokybot-node login --json` child process handle so exit/switch can terminate it cleanly.
#[derive(Default)]
struct ActiveLoginProcess(Arc<Mutex<Option<std::process::Child>>>);

impl ActiveLoginProcess {
    fn stop(&self) {
        if let Some(ref mut child) = *self.0.lock().unwrap() {
            let _ = child.kill();
        }
    }
}

#[derive(Default)]
pub(crate) struct AppSettings(Mutex<settings::Settings>);

impl AppSettings {
    pub(crate) fn snapshot(&self) -> settings::Settings {
        self.0.lock().unwrap().clone()
    }

    fn active(&self) -> Option<settings::HubEntry> {
        let guard = self.0.lock().unwrap();
        settings::active_hub(&guard).cloned()
    }
}

#[derive(Default)]
struct CurrentPageOrigin(Mutex<Option<String>>);

/// Current `login` run's stdout output, re-delivered when the Hub page (re)loads.
#[derive(Default)]
struct LoginOutput(Mutex<String>);

#[derive(Default)]
struct NodeRuntime {
    installing_hub_id: Option<String>,
    last_error: Option<(String, String)>,
    cached: Option<bridge::DesktopNodeStatus>,
}

#[derive(Default)]
struct NodeStatusState(Mutex<NodeRuntime>);

#[derive(Default)]
struct OperationLock(Arc<AtomicBool>);

struct OperationGuard(Arc<AtomicBool>);

impl OperationLock {
    fn try_acquire(&self) -> Option<OperationGuard> {
        self.0
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| OperationGuard(Arc::clone(&self.0)))
    }
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct PendingConfirmation(Mutex<Option<bridge::PendingAction>>);

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Sidecar::default())
        .manage(ActiveLoginProcess::default())
        .manage(AppSettings::default())
        .manage(CurrentPageOrigin::default())
        .manage(LoginOutput::default())
        .manage(NodeStatusState::default())
        .manage(OperationLock::default())
        .manage(PendingConfirmation::default())
        .invoke_handler(tauri::generate_handler![
            set_hub,
            list_hubs,
            add_hub,
            switch_hub,
            remove_hub,
            open_hub_manager,
            get_pending_action,
            confirm_desktop_action,
            cancel_desktop_action
        ])
        .setup(|app| {
            let env_hub = std::env::var("BOKY_HUB_URL").ok();
            let loaded = app
                .path()
                .app_data_dir()
                .ok()
                .and_then(|dir| {
                    let s = settings::load_or_init_settings(&dir, env_hub.as_deref()).ok()?;
                    settings::migrate_legacy_identity(&dir, &s);
                    Some(s)
                })
                .unwrap_or_default();

            let active = settings::active_hub(&loaded).cloned();
            *app.state::<AppSettings>().0.lock().unwrap() = loaded;

            let start = match active.as_ref().and_then(|h| sidecar::parse_hub(&h.url)) {
                Some(url) => WebviewUrl::External(url),
                None => WebviewUrl::App("index.html".into()),
            };

            let nav_handle = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", start)
                .title("BokyBot")
                .inner_size(1100.0, 760.0)
                .min_inner_size(360.0, 480.0)
                .on_page_load(|window, payload| {
                    let origin = sidecar::canonical_origin(payload.url());
                    *window
                        .app_handle()
                        .state::<CurrentPageOrigin>()
                        .0
                        .lock()
                        .unwrap() = Some(origin);
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        deliver(&window);
                        let handle = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            refresh_node_status(handle).await;
                        });
                    }
                })
                .on_navigation(move |url| {
                    if url.scheme() == bridge::ACTION_SCHEME {
                        if let Some(action) = bridge::DesktopAction::parse_action_url(url) {
                            let handle = nav_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                handle_action_navigation(handle, action).await;
                            });
                        }
                        return false;
                    }
                    true
                })
                .build()?;

            tray::install(app)?;
            #[cfg(unix)]
            exit_on_signal(app.handle());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                refresh_node_status(handle).await;
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // Closing the main window keeps the app alive in the tray.
                    api.prevent_close();
                    let _ = window.hide();
                } else if window.label() == "confirm" {
                    if let Ok(mut guard) = window
                        .app_handle()
                        .state::<PendingConfirmation>()
                        .0
                        .lock()
                    {
                        *guard = None;
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building BokyBot desktop")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Sidecar>().stop();
                app.state::<ActiveLoginProcess>().stop();
            }
        });
}

/// SEC-30 (T3.06): every IPC command must verify the calling window's URL belongs to the app's
/// own local bundle origin before touching any state, file, window, or service.
fn require_app_page(window: &WebviewWindow) -> Result<(), String> {
    let caller = window
        .url()
        .map_err(|_| "This page cannot access desktop settings.".to_string())?;
    if !sidecar::is_app_page(&caller) {
        return Err("Only the local BokyBot desktop page may call this command.".to_string());
    }
    Ok(())
}

#[tauri::command]
fn set_hub(window: WebviewWindow, app: AppHandle, url: String) -> Result<(), String> {
    require_app_page(&window)?;
    add_and_open_hub(&app, &url, None)?;
    Ok(())
}

#[tauri::command]
fn list_hubs(window: WebviewWindow, app: AppHandle) -> Result<settings::Settings, String> {
    require_app_page(&window)?;
    Ok(app.state::<AppSettings>().snapshot())
}

#[tauri::command]
fn add_hub(
    window: WebviewWindow,
    app: AppHandle,
    url: String,
    label: Option<String>,
) -> Result<settings::HubEntry, String> {
    require_app_page(&window)?;
    add_and_open_hub(&app, &url, label.as_deref())
}

#[tauri::command]
fn switch_hub(
    window: WebviewWindow,
    app: AppHandle,
    hub_id: String,
) -> Result<settings::HubEntry, String> {
    require_app_page(&window)?;
    switch_to_hub_internal(&app, &hub_id)
}

#[tauri::command]
fn remove_hub(
    window: WebviewWindow,
    app: AppHandle,
    hub_id: String,
) -> Result<settings::Settings, String> {
    require_app_page(&window)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "The app has no data folder.".to_string())?;

    let mut next = app.state::<AppSettings>().snapshot();
    settings::remove_hub(&mut next, &hub_id)
        .ok_or_else(|| "That Hub could not be found.".to_string())?;
    settings::save_settings(&dir, &next)
        .map_err(|_| "The updated Hub list couldn't be saved.".to_string())?;

    *app.state::<AppSettings>().0.lock().unwrap() = next.clone();
    app.state::<ActiveLoginProcess>().stop();
    app.state::<LoginOutput>().0.lock().unwrap().clear();
    *app.state::<PendingConfirmation>().0.lock().unwrap() = None;
    {
        let node_state = app.state::<NodeStatusState>();
        let mut rt = node_state.0.lock().unwrap();
        rt.last_error = None;
        rt.cached = None;
    }

    tray::rebuild_menu(&app);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        refresh_node_status(handle).await;
    });
    Ok(next)
}

#[tauri::command]
fn open_hub_manager(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_app_page(&window)?;
    open_hub_manager_window(&app);
    Ok(())
}

#[tauri::command]
fn get_pending_action(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<bridge::PendingActionView>, String> {
    require_app_page(&window)?;
    if window.label() != "confirm" {
        return Err("Pending actions can only be read from the confirmation window.".to_string());
    }
    let pending_state = app.state::<PendingConfirmation>();
    let guard = pending_state.0.lock().unwrap();
    Ok(guard.as_ref().map(|p| p.to_view()))
}

#[tauri::command]
fn confirm_desktop_action(
    window: WebviewWindow,
    app: AppHandle,
    nonce: String,
) -> Result<(), String> {
    require_app_page(&window)?;
    if window.label() != "confirm" {
        return Err("Actions can only be confirmed from the confirmation window.".to_string());
    }
    let Some(op_guard) = app.state::<OperationLock>().try_acquire() else {
        return Err("Another node operation is already in progress.".to_string());
    };

    let pending = {
        let pending_state = app.state::<PendingConfirmation>();
        let mut guard = pending_state.0.lock().unwrap();
        match guard.as_ref() {
            Some(p) if p.nonce == nonce => guard.take().unwrap(),
            _ => return Err("This confirmation request has expired.".to_string()),
        }
    };

    if let Some(confirm_win) = app.get_webview_window("confirm") {
        let _ = confirm_win.close();
    }
    tray::show_main(&app);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        execute_desktop_action(handle, pending, op_guard).await;
    });
    Ok(())
}

#[tauri::command]
fn cancel_desktop_action(
    window: WebviewWindow,
    app: AppHandle,
    nonce: Option<String>,
) -> Result<(), String> {
    require_app_page(&window)?;
    if window.label() != "confirm" {
        return Err("Actions can only be cancelled from the confirmation window.".to_string());
    }
    {
        let pending_state = app.state::<PendingConfirmation>();
        let mut guard = pending_state.0.lock().unwrap();
        match nonce {
            Some(ref target) => {
                if guard.as_ref().is_some_and(|p| &p.nonce == target) {
                    *guard = None;
                }
            }
            None => *guard = None,
        }
    }
    if let Some(confirm_win) = app.get_webview_window("confirm") {
        let _ = confirm_win.close();
    }
    Ok(())
}

fn add_and_open_hub(
    app: &AppHandle,
    url: &str,
    label: Option<&str>,
) -> Result<settings::HubEntry, String> {
    let hub_url = sidecar::parse_hub(url)
        .ok_or_else(|| "Use the Hub's https:// address (http:// only for this computer).".to_string())?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "The app has no data folder.".to_string())?;

    let mut next = app.state::<AppSettings>().snapshot();
    let entry = settings::add_or_select_hub(&mut next, &hub_url, label, settings::HubMode::Remote, None);
    settings::save_settings(&dir, &next)
        .map_err(|_| "The Hub's address couldn't be saved.".to_string())?;

    *app.state::<AppSettings>().0.lock().unwrap() = next;
    *app.state::<CurrentPageOrigin>().0.lock().unwrap() = None;
    app.state::<ActiveLoginProcess>().stop();
    app.state::<LoginOutput>().0.lock().unwrap().clear();
    *app.state::<PendingConfirmation>().0.lock().unwrap() = None;
    {
        let node_state = app.state::<NodeStatusState>();
        let mut rt = node_state.0.lock().unwrap();
        rt.last_error = None;
        rt.cached = None;
    }

    tray::rebuild_menu(app);

    if let Some(main_win) = app.get_webview_window("main") {
        main_win
            .navigate(hub_url)
            .map_err(|_| "The Hub's page couldn't be opened.".to_string())?;
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        refresh_node_status(handle).await;
    });

    Ok(entry)
}

fn switch_to_hub_internal(app: &AppHandle, hub_id: &str) -> Result<settings::HubEntry, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "The app has no data folder.".to_string())?;

    let mut next = app.state::<AppSettings>().snapshot();
    let entry = settings::switch_hub(&mut next, hub_id)
        .ok_or_else(|| "That Hub could not be found.".to_string())?;
    let target_url = sidecar::parse_hub(&entry.url)
        .ok_or_else(|| "That Hub's address is invalid.".to_string())?;

    settings::save_settings(&dir, &next)
        .map_err(|_| "The selected Hub couldn't be saved.".to_string())?;

    *app.state::<AppSettings>().0.lock().unwrap() = next;
    *app.state::<CurrentPageOrigin>().0.lock().unwrap() = None;
    app.state::<ActiveLoginProcess>().stop();
    app.state::<LoginOutput>().0.lock().unwrap().clear();
    *app.state::<PendingConfirmation>().0.lock().unwrap() = None;
    {
        let node_state = app.state::<NodeStatusState>();
        let mut rt = node_state.0.lock().unwrap();
        rt.last_error = None;
        rt.cached = None;
    }

    tray::rebuild_menu(app);

    if let Some(main_win) = app.get_webview_window("main") {
        main_win
            .navigate(target_url)
            .map_err(|_| "The Hub's page couldn't be opened.".to_string())?;
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        refresh_node_status(handle).await;
    });

    Ok(entry)
}

pub(crate) fn switch_to_hub_from_tray(app: &AppHandle, hub_id: &str) {
    if let Err(err) = switch_to_hub_internal(app, hub_id) {
        eprintln!("bokybot: couldn't switch Hub: {err}");
        tray::rebuild_menu(app);
    }
}

pub(crate) fn open_hub_manager_window(app: &AppHandle) {
    *app.state::<CurrentPageOrigin>().0.lock().unwrap() = None;
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.navigate(sidecar::app_setup_url()) {
            eprintln!("bokybot: couldn't open the Hub manager: {error}");
        }
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

async fn handle_action_navigation(app: AppHandle, action: bridge::DesktopAction) {
    let Some(hub) = app.state::<AppSettings>().active() else {
        return;
    };
    let Some(hub_url) = sidecar::parse_hub(&hub.url) else {
        return;
    };

    let current_origin = app.state::<CurrentPageOrigin>().0.lock().unwrap().clone();
    let window_matches = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .is_some_and(|u| {
            u.origin() == hub_url.origin()
                && bridge::origin_matches(Some(sidecar::canonical_origin(&u).as_str()), &hub.url)
        });
    if !bridge::origin_matches(current_origin.as_deref(), &hub.url) || !window_matches {
        return;
    }

    if !action.requires_confirmation() {
        open_hub_manager_window(&app);
        return;
    }

    let pending = bridge::PendingAction {
        nonce: next_nonce(),
        action,
        hub_id: hub.id,
        hub_label: hub.label,
        hub_origin: hub.url,
    };
    *app.state::<PendingConfirmation>().0.lock().unwrap() = Some(pending);

    if let Some(confirm_win) = app.get_webview_window("confirm") {
        let confirm_url = sidecar::app_confirm_url();
        if confirm_win.url().ok().as_ref() == Some(&confirm_url) {
            let _ = confirm_win.eval("window.location.reload()");
        } else {
            let _ = confirm_win.navigate(confirm_url);
        }
        let _ = confirm_win.show();
        let _ = confirm_win.unminimize();
        let _ = confirm_win.set_focus();
        return;
    }

    if let Err(err) = WebviewWindowBuilder::new(
        &app,
        "confirm",
        WebviewUrl::App("confirm.html".into()),
    )
    .title("Confirm BokyBot Action")
    .inner_size(460.0, 340.0)
    .min_inner_size(380.0, 280.0)
    .resizable(false)
    .on_navigation(|u| sidecar::is_app_page(u))
    .build()
    {
        eprintln!("bokybot: couldn't open confirmation window: {err}");
        *app.state::<PendingConfirmation>().0.lock().unwrap() = None;
    }
}

fn next_nonce() -> String {
    let seq = NEXT_NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());

    #[cfg(unix)]
    {
        use std::fs::File;
        use std::io::Read as _;
        if let Ok(mut f) = File::open("/dev/urandom") {
            let mut buf = [0u8; 16];
            if f.read_exact(&mut buf).is_ok() {
                hasher.update(buf);
            }
        }
    }

    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn build_desktop_status(app: &AppHandle) -> Option<bridge::DesktopStatus> {
    let snapshot = app.state::<AppSettings>().snapshot();
    let hub = settings::active_hub(&snapshot)?.clone();

    let node = {
        let node_state = app.state::<NodeStatusState>();
        let rt = node_state.0.lock().unwrap();
        let installing_this_hub = rt.installing_hub_id.as_deref() == Some(hub.id.as_str());
        let error_for_hub = rt
            .last_error
            .as_ref()
            .filter(|(err_hub, _)| err_hub == &hub.id)
            .map(|(_, msg)| msg.clone());
        if let Some(ref cached) = rt.cached {
            let mut cloned = cached.clone();
            if installing_this_hub {
                cloned.state = bridge::NodeState::Installing;
                cloned.error = None;
            } else if let Some(err) = error_for_hub {
                cloned.state = bridge::NodeState::Error;
                cloned.error = Some(err);
            }
            cloned
        } else if installing_this_hub {
            bridge::DesktopNodeStatus {
                state: bridge::NodeState::Installing,
                service_mode: bridge::ServiceMode::None,
                installed: false,
                paired: false,
                version: None,
                device_id: None,
                error: None,
            }
        } else if let Some(err) = error_for_hub {
            bridge::DesktopNodeStatus {
                state: bridge::NodeState::Error,
                service_mode: bridge::ServiceMode::None,
                installed: false,
                paired: false,
                version: None,
                device_id: None,
                error: Some(err),
            }
        } else {
            bridge::DesktopNodeStatus {
                state: bridge::NodeState::NotInstalled,
                service_mode: bridge::ServiceMode::None,
                installed: false,
                paired: false,
                version: None,
                device_id: None,
                error: None,
            }
        }
    };

    Some(bridge::DesktopStatus {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: bridge::normalized_os().to_string(),
        arch: bridge::normalized_arch().to_string(),
        mode: hub.mode,
        hub_id: hub.id,
        hub_label: hub.label,
        hub_origin: hub.url,
        hub_count: snapshot.hubs.len(),
        node,
    })
}

/// Hands desktop status and any buffered `login` output to the main window — ONLY when the
/// page's origin matches the active configured Hub's origin.
fn deliver(window: &WebviewWindow) {
    let app = window.app_handle();
    let Some(hub) = app.state::<AppSettings>().active() else {
        return;
    };
    let Some(hub_url) = sidecar::parse_hub(&hub.url) else {
        return;
    };
    match window.url() {
        Ok(page)
            if page.origin() == hub_url.origin()
                && bridge::origin_matches(
                    Some(sidecar::canonical_origin(&page).as_str()),
                    &hub.url,
                ) => {}
        _ => return,
    }

    if let Some(status) = build_desktop_status(app) {
        let _ = window.eval(&bridge::desktop_status_script(&status));
    }

    let text = app.state::<LoginOutput>().0.lock().unwrap().clone();
    if !text.is_empty() {
        let _ = window.eval(&sidecar::node_output_script(&text));
    }
}

fn deliver_status_to_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(hub) = app.state::<AppSettings>().active() else {
        return;
    };
    let Some(hub_url) = sidecar::parse_hub(&hub.url) else {
        return;
    };
    match window.url() {
        Ok(page)
            if page.origin() == hub_url.origin()
                && bridge::origin_matches(
                    Some(sidecar::canonical_origin(&page).as_str()),
                    &hub.url,
                ) => {}
        _ => return,
    }
    if let Some(status) = build_desktop_status(app) {
        let _ = window.eval(&bridge::desktop_status_script(&status));
    }
}

fn deliver_login_output_to_main(app: &AppHandle, expected_origin: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(hub) = app.state::<AppSettings>().active() else {
        return;
    };
    if hub.url != expected_origin {
        return;
    }
    let Some(hub_url) = sidecar::parse_hub(&hub.url) else {
        return;
    };
    match window.url() {
        Ok(page)
            if page.origin() == hub_url.origin()
                && bridge::origin_matches(
                    Some(sidecar::canonical_origin(&page).as_str()),
                    &hub.url,
                ) => {}
        _ => return,
    }
    let text = app.state::<LoginOutput>().0.lock().unwrap().clone();
    if !text.is_empty() {
        let _ = window.eval(&sidecar::node_output_script(&text));
    }
}

async fn refresh_node_status(app: AppHandle) {
    let Some(hub) = app.state::<AppSettings>().active() else {
        return;
    };
    let (installing, last_error) = {
        let node_state = app.state::<NodeStatusState>();
        let rt = node_state.0.lock().unwrap();
        (
            rt.installing_hub_id.as_deref() == Some(hub.id.as_str()),
            rt.last_error
                .as_ref()
                .filter(|(err_hub, _)| err_hub == &hub.id)
                .map(|(_, msg)| msg.clone()),
        )
    };
    let handle = app.clone();
    let hub_clone = hub.clone();
    let probed = tauri::async_runtime::spawn_blocking(move || {
        service::probe_node_status(&handle, &hub_clone, installing, last_error.as_deref())
    })
    .await;

    if let Ok(status) = probed {
        let still_same_hub = app
            .state::<AppSettings>()
            .active()
            .is_some_and(|h| h.id == hub.id);
        if still_same_hub {
            app.state::<NodeStatusState>().0.lock().unwrap().cached = Some(status);
            deliver_status_to_main(&app);
        }
    }
}

fn finish_action_error(app: &AppHandle, hub_id: &str, msg: String) {
    {
        let node_state = app.state::<NodeStatusState>();
        let mut rt = node_state.0.lock().unwrap();
        rt.installing_hub_id = None;
        rt.last_error = Some((hub_id.to_string(), msg));
    }
    app.state::<LoginOutput>().0.lock().unwrap().clear();
}

async fn execute_desktop_action(
    app: AppHandle,
    pending: bridge::PendingAction,
    _op_guard: OperationGuard,
) {
    match pending.action {
        bridge::DesktopAction::OpenHubManager => {
            open_hub_manager_window(&app);
            return;
        }
        bridge::DesktopAction::NodeUninstall => {
            app.state::<Sidecar>().stop();
            app.state::<ActiveLoginProcess>().stop();
            {
                let node_state = app.state::<NodeStatusState>();
                let mut rt = node_state.0.lock().unwrap();
                rt.last_error = None;
            }
            let handle = app.clone();
            let res = tauri::async_runtime::spawn_blocking(move || service::uninstall_service(&handle))
                .await
                .map_err(|e| format!("uninstall task failed: {e}"))
                .and_then(|r| r);
            if let Err(err) = res {
                finish_action_error(&app, &pending.hub_id, err);
            }
            refresh_node_status(app).await;
            return;
        }
        _ => {}
    }

    let Some(hub_origin) = sidecar::parse_hub(&pending.hub_origin) else {
        finish_action_error(&app, &pending.hub_id, "invalid Hub origin".to_string());
        refresh_node_status(app).await;
        return;
    };
    let hub_entry = app
        .state::<AppSettings>()
        .snapshot()
        .hubs
        .into_iter()
        .find(|h| h.id == pending.hub_id)
        .unwrap_or(settings::HubEntry {
            id: pending.hub_id.clone(),
            label: pending.hub_label.clone(),
            mode: settings::HubMode::Remote,
            url: pending.hub_origin.clone(),
            port: None,
        });

    let Ok(app_data_dir) = app.path().app_data_dir() else {
        finish_action_error(
            &app,
            &pending.hub_id,
            "could not resolve app data directory".to_string(),
        );
        refresh_node_status(app).await;
        return;
    };
    let Some(bin_path) = service::default_node_binary_path(&app) else {
        finish_action_error(
            &app,
            &pending.hub_id,
            "unsupported platform for local node".to_string(),
        );
        refresh_node_status(app).await;
        return;
    };

    app.state::<Sidecar>().stop();

    match pending.action {
        bridge::DesktopAction::NodeInstall | bridge::DesktopAction::NodeUpdate => {
            {
                let node_state = app.state::<NodeStatusState>();
                let mut rt = node_state.0.lock().unwrap();
                rt.installing_hub_id = Some(pending.hub_id.clone());
                rt.last_error = None;
            }
            deliver_status_to_main(&app);

            // Stop any running service first so Windows never hits a file lock replacing bokybot-node.exe.
            let stop_handle = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = service::stop_service(&stop_handle);
            })
            .await;

            if let Err(err) = service::download_verified_binary(&hub_origin, &bin_path).await {
                finish_action_error(&app, &pending.hub_id, err);
                refresh_node_status(app).await;
                return;
            }

            let node_home = match settings::ensure_node_home(&app_data_dir, &hub_entry.id) {
                Ok(home) => home,
                Err(err) => {
                    finish_action_error(
                        &app,
                        &pending.hub_id,
                        format!("failed to prepare node home: {err}"),
                    );
                    refresh_node_status(app).await;
                    return;
                }
            };

            if !node_home.join(settings::IDENTITY_FILE).is_file() {
                app.state::<LoginOutput>().0.lock().unwrap().clear();
                let stream_app = app.clone();
                let bin_clone = bin_path.clone();
                let origin_clone = hub_origin.clone();
                let expected_origin = pending.hub_origin.clone();
                let home_clone = node_home.clone();
                let active_child = Arc::clone(&app.state::<ActiveLoginProcess>().0);

                let login_res = tauri::async_runtime::spawn_blocking(move || {
                    service::run_node_login_streaming(
                        &bin_clone,
                        &origin_clone,
                        &home_clone,
                        &active_child,
                        |chunk| {
                            sidecar::append_output(
                                &mut stream_app.state::<LoginOutput>().0.lock().unwrap(),
                                chunk,
                            );
                            deliver_login_output_to_main(&stream_app, &expected_origin);
                        },
                    )
                })
                .await
                .map_err(|e| format!("node login task failed: {e}"))
                .and_then(|r| r);

                app.state::<LoginOutput>().0.lock().unwrap().clear();
                if let Err(err) = login_res {
                    finish_action_error(&app, &pending.hub_id, err);
                    refresh_node_status(app).await;
                    return;
                }
            }

            let svc_app = app.clone();
            let svc_bin = bin_path.clone();
            let svc_entry = hub_entry.clone();
            let svc_origin = hub_origin.clone();
            let svc_home = node_home.clone();
            let svc_res = tauri::async_runtime::spawn_blocking(move || {
                service::install_and_start_service(
                    &svc_app,
                    &svc_bin,
                    &svc_entry,
                    &svc_origin,
                    &svc_home,
                )
            })
            .await
            .map_err(|e| format!("service installation task failed: {e}"))
            .and_then(|r| r);

            {
                let node_state = app.state::<NodeStatusState>();
                let mut rt = node_state.0.lock().unwrap();
                rt.installing_hub_id = None;
                if let Err(err) = svc_res {
                    rt.last_error = Some((pending.hub_id.clone(), err));
                }
            }
            refresh_node_status(app).await;
        }
        bridge::DesktopAction::NodeRestart => {
            {
                let node_state = app.state::<NodeStatusState>();
                let mut rt = node_state.0.lock().unwrap();
                rt.last_error = None;
            }
            let node_home = match settings::ensure_node_home(&app_data_dir, &hub_entry.id) {
                Ok(home) => home,
                Err(err) => {
                    finish_action_error(
                        &app,
                        &pending.hub_id,
                        format!("failed to prepare node home: {err}"),
                    );
                    refresh_node_status(app).await;
                    return;
                }
            };
            let meta_matches = service::load_service_metadata(&app_data_dir)
                .is_some_and(|m| m.hub_id == hub_entry.id && m.hub_origin == hub_entry.url);

            let svc_app = app.clone();
            let svc_res = tauri::async_runtime::spawn_blocking(move || {
                if meta_matches {
                    service::restart_service(&svc_app)
                } else {
                    service::install_and_start_service(
                        &svc_app,
                        &bin_path,
                        &hub_entry,
                        &hub_origin,
                        &node_home,
                    )
                }
            })
            .await
            .map_err(|e| format!("service restart task failed: {e}"))
            .and_then(|r| r);

            if let Err(err) = svc_res {
                finish_action_error(&app, &pending.hub_id, err);
            }
            refresh_node_status(app).await;
        }
        bridge::DesktopAction::NodeUninstall | bridge::DesktopAction::OpenHubManager => {}
    }
}

/// `kill`, Ctrl-C or a closed terminal would end the app without `RunEvent::Exit`, leaving
/// any legacy sidecar or login child running on its own. Each signal becomes a normal exit.
#[cfg(unix)]
fn exit_on_signal(app: &AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    for kind in [
        SignalKind::terminate(),
        SignalKind::interrupt(),
        SignalKind::hangup(),
    ] {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Ok(mut stream) = signal(kind) {
                if stream.recv().await.is_some() {
                    app.exit(0);
                }
            }
        });
    }
}
