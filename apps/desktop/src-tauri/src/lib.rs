//! U-20: the Tauri 2 desktop shell. Its window shows the Hub's own page, it keeps the bundled
//! node running as a sidecar, owns the tray icon and the autostart entry, and updates itself
//! from the release endpoint.
//!
//! Why the window loads the Hub rather than a bundled copy of the UI: the UI is same-origin
//! with its Hub by design (`/api/auth/*`, the session cookie, passkeys bound to the Hub's
//! domain, the Hub's CSP, SEC-11), so a copy served from `tauri://` could never sign in. On
//! first run a small local page (`apps/desktop/ui`) asks for the Hub's address (`set_hub`).
//!
//! What lives here vs. the page (threat-model §2): Rust owns the node process and the native
//! bits; the Hub page holds the client session and approves the node (`DeviceApprove`, with
//! `@bokybot/desktop`), because the session that approves it is there. The Hub page is remote
//! content, so no capability reaches it: no IPC at all (SEC-30, T3.06). The node's login output
//! is pushed into it instead, and only while it is on the configured Hub's origin.

mod sidecar;
mod tray;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// The node's identity file, written by `login` (N-05, `packages/node/src/identity.ts`).
const IDENTITY_FILE: &str = "device.json";
/// Where the app keeps the Hub's address, in its data dir.
const SETTINGS_FILE: &str = "settings.json";

/// The running sidecar, kept so quitting kills it. `spawn` hands back this handle beside the
/// event stream; dropping it leaves the node running after the app exits.
#[derive(Default)]
struct Sidecar(Mutex<Option<CommandChild>>);

impl Sidecar {
    fn replace(&self, child: CommandChild) {
        if let Some(previous) = self.0.lock().unwrap().replace(child) {
            let _ = previous.kill();
        }
    }

    fn stop(&self) {
        if let Some(child) = self.0.lock().unwrap().take() {
            let _ = child.kill();
        }
    }
}

/// The configured Hub's origin, once there is one.
#[derive(Default)]
struct Hub(Mutex<Option<Url>>);

impl Hub {
    fn get(&self) -> Option<Url> {
        self.0.lock().unwrap().clone()
    }
}

/// The current `login` run's output, re-delivered when the Hub page (re)loads.
#[derive(Default)]
struct LoginOutput(Mutex<String>);

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Sidecar::default())
        .manage(Hub::default())
        .manage(LoginOutput::default())
        .invoke_handler(tauri::generate_handler![set_hub])
        .setup(|app| {
            let hub = configured_hub(app.handle());
            *app.state::<Hub>().0.lock().unwrap() = hub.clone();
            let start = match hub {
                Some(hub) => WebviewUrl::External(hub),
                None => WebviewUrl::App("index.html".into()),
            };
            WebviewWindowBuilder::new(app, "main", start)
                .title("BokyBot")
                .inner_size(1100.0, 760.0)
                .min_inner_size(360.0, 480.0)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        deliver(&window);
                    }
                })
                .build()?;
            tray::install(app)?;
            #[cfg(unix)]
            exit_on_signal(app.handle());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { supervise(handle).await });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the node alive in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building BokyBot desktop")
        .run(|app, event| {
            // Quit stops the node with the app.
            if let RunEvent::Exit = event {
                app.state::<Sidecar>().stop();
            }
        });
}

/// The local setup page's one command: save the Hub's address and open it.
///
/// SEC-30 (T3.06): only the app's own page may call it. The capability file is the first
/// control — it names no remote URL, so the Hub's page reaches no IPC at all — and this is
/// the second one, so that a capability which ever named a remote URL still could not move
/// the app to another Hub.
#[tauri::command]
fn set_hub(window: WebviewWindow, app: AppHandle, url: String) -> Result<(), String> {
    let caller = window
        .url()
        .map_err(|_| "This page can't set the Hub's address.")?;
    if !sidecar::is_app_page(&caller) {
        return Err("Only the setup page can set the Hub's address.".to_string());
    }
    let hub = sidecar::parse_hub(&url)
        .ok_or("Use the Hub's https:// address (http:// only for this computer).")?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "The app has no data folder.")?;
    std::fs::create_dir_all(&dir)
        .and_then(|()| {
            std::fs::write(
                dir.join(SETTINGS_FILE),
                serde_json::json!({ "hub": hub.as_str() }).to_string(),
            )
        })
        .map_err(|_| "The Hub's address couldn't be saved.")?;
    *app.state::<Hub>().0.lock().unwrap() = Some(hub.clone());
    if let Some(window) = app.get_webview_window("main") {
        window
            .navigate(hub)
            .map_err(|_| "The Hub's page couldn't be opened.")?;
    }
    Ok(())
}

/// Resets the configured Hub and node identity and returns the main window to the setup page.
pub(crate) fn change_hub(app: &AppHandle) {
    app.state::<Sidecar>().stop();
    *app.state::<Hub>().0.lock().unwrap() = None;
    app.state::<LoginOutput>().0.lock().unwrap().clear();

    if let Ok(dir) = app.path().app_data_dir() {
        for path in [dir.join(SETTINGS_FILE), dir.join("node").join(IDENTITY_FILE)] {
            if let Err(error) = std::fs::remove_file(path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("bokybot: couldn't remove saved hub state: {error}");
                }
            }
        }
    }

    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.navigate(sidecar::app_setup_url()) {
            eprintln!("bokybot: couldn't open the setup page: {error}");
        }
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Hands the login output to the page — only when the page is the configured Hub's: the output
/// carries the check code, and no other origin may see it (T1.03).
fn deliver(window: &WebviewWindow) {
    let app = window.app_handle();
    let Some(hub) = app.state::<Hub>().get() else {
        return;
    };
    match window.url() {
        Ok(page) if page.origin() == hub.origin() => {}
        _ => return,
    }
    let text = app.state::<LoginOutput>().0.lock().unwrap().clone();
    if !text.is_empty() {
        let _ = window.eval(&sidecar::node_output_script(&text));
    }
}

/// The node's home inside the app's data dir (not the user's `~/.config`), so an uninstall
/// takes its key with it and the app never touches a CLI-created identity.
fn node_home(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    let home = dir.join("node");
    std::fs::create_dir_all(&home).ok()?;
    Some(home)
}

/// The Hub from the app's own `settings.json` (`set_hub` writes it) or `BOKY_HUB_URL` (the
/// variable the node CLI already reads, `packages/node/src/cli.ts`), validated either way.
fn configured_hub(app: &AppHandle) -> Option<Url> {
    let from_settings = app
        .path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(SETTINGS_FILE)).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("hub")?.as_str().map(str::to_string));
    from_settings
        .into_iter()
        .chain(std::env::var("BOKY_HUB_URL").ok())
        .find_map(|hub| sidecar::parse_hub(&hub))
}

/// The Hub this device joined, as its identity file records it, or `None` when there is no
/// identity (or it can't be read).
fn identity_hub(home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(home.join(IDENTITY_FILE)).ok()?;
    sidecar::hub_from_identity(&text)
}

/// Runs the node, restarting it with bounded backoff until the app quits. Before it has joined,
/// it waits for a Hub, then runs `login`, whose output goes to the Hub page.
///
/// The pure pieces this leans on are tested in `sidecar`.
async fn supervise(app: AppHandle) {
    let Some(home) = node_home(&app) else {
        eprintln!("bokybot: no data dir for the node");
        return;
    };

    let mut attempt = 0u32;
    loop {
        // `login` once, then run: `login` writes `device.json` and exits, so the next turn of
        // the loop starts the node proper.
        let joined = home.join(IDENTITY_FILE).exists();
        let hub = app.state::<Hub>().get();
        // A joined device stays with its Hub: the node refuses to follow a different `--hub`
        // (its own rule, `packages/node/src/cli.ts`). So when the app's Hub is not the one the
        // device joined, the app joins again — what `bokybot-node login --hub <url>` does by
        // hand. The Hub page approves it like any other join request.
        let moved = joined
            && hub.as_ref().is_some_and(|hub| {
                identity_hub(&home).is_some_and(|joined| joined != hub.as_str())
            });
        if !joined && hub.is_none() {
            // The setup page hasn't been answered yet.
            sleep(std::time::Duration::from_secs(1)).await;
            continue;
        }
        let login = !joined || moved;
        let mut command = match app.shell().sidecar("bokybot-node") {
            Ok(command) => command,
            Err(error) => {
                eprintln!("bokybot: the bundled node is missing: {error}");
                return;
            }
        };
        if let (true, Some(hub)) = (login, &hub) {
            command = command.args(sidecar::login_args(hub.as_str()));
        }
        let env: HashMap<String, String> = sidecar::node_env(&home, None).into_iter().collect();
        command = command.envs(env);

        let (mut events, child) = match command.spawn() {
            Ok(spawned) => spawned,
            Err(error) => {
                eprintln!("bokybot: the node didn't start: {error}");
                return;
            }
        };
        app.state::<Sidecar>().replace(child);

        while let Some(event) = events.recv().await {
            match event {
                // Only `login`'s stdout carries the prompt; a running node's output stays here.
                CommandEvent::Stdout(bytes) if login => {
                    sidecar::append_output(
                        &mut app.state::<LoginOutput>().0.lock().unwrap(),
                        &String::from_utf8_lossy(&bytes),
                    );
                    if let Some(window) = app.get_webview_window("main") {
                        deliver(&window);
                    }
                }
                CommandEvent::Terminated(payload) => {
                    eprintln!("bokybot: the node exited ({:?})", payload.code);
                    break;
                }
                _ => {}
            }
        }
        app.state::<LoginOutput>().0.lock().unwrap().clear();

        // A successful `login` wrote the identity for this Hub; move straight to run mode. A
        // failed one (no identity, or still the old Hub's) backs off like a crash, so a Hub
        // that refuses the join can't spin.
        if login && identity_hub(&home).as_deref() == hub.as_ref().map(|hub| hub.as_str()) {
            attempt = 0;
            continue;
        }
        sleep(sidecar::backoff(attempt)).await;
        attempt = attempt.saturating_add(1);
    }
}

/// `kill`, Ctrl-C or a closed terminal would end the app without `RunEvent::Exit`, leaving
/// the node running on its own; the next launch would then start a second node with the same
/// key. Each of those signals becomes a normal exit instead, which stops the sidecar.
/// (SIGKILL or a crash still can't be caught.)
#[cfg(unix)]
fn exit_on_signal(app: &AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    for kind in [
        SignalKind::terminate(),
        SignalKind::interrupt(),
        SignalKind::hangup(),
    ] {
        let app = app.clone();
        // `signal` needs the runtime's reactor, so it is set up inside the task.
        tauri::async_runtime::spawn(async move {
            if let Ok(mut stream) = signal(kind) {
                if stream.recv().await.is_some() {
                    app.exit(0);
                }
            }
        });
    }
}

/// A tiny wrapper so this module does not need `tokio` as a direct dependency.
async fn sleep(duration: std::time::Duration) {
    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration))
        .await
        .ok();
}
