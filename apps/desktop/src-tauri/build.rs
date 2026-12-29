//! Build script for the desktop shell. Beyond Tauri's own codegen it refuses a *release* build
//! whose `tauri.conf.json` still carries the release placeholders (the release pipeline fills
//! them: D-12, X-05). An updater shipped with a dummy `pubkey`/endpoint fails to verify every
//! update, so the app would ship with auto-update silently broken. Debug builds are left alone
//! so `tauri dev` works before the release pipeline fills the real values.

use std::path::Path;

/// Fragments that must not survive into a release bundle.
const RELEASE_PLACEHOLDERS: [&str; 2] = [
    "REPLACE_WITH_RELEASE_PUBKEY",
    "releases.bokybot.example",
];

fn allow_unsigned_build() -> bool {
    matches!(
        std::env::var("BOKY_ALLOW_UNSIGNED_BUILD").as_deref(),
        Ok("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn main() {
    println!("cargo:rerun-if-env-changed=BOKY_ALLOW_UNSIGNED_BUILD");
    println!("cargo:rerun-if-changed=tauri.conf.json");

    // Cargo sets `PROFILE` for build scripts; `tauri build` compiles with `--release`.
    if std::env::var("PROFILE").as_deref() == Ok("release") && !allow_unsigned_build() {
        refuse_release_placeholders();
    }
    // Declaring the app's commands makes each one need a permission, so local-only commands
    // reach only the windows `capabilities/default.json` names (SEC-30), never remote content.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "set_hub",
            "list_hubs",
            "add_hub",
            "switch_hub",
            "remove_hub",
            "open_hub_manager",
            "get_pending_action",
            "confirm_desktop_action",
            "cancel_desktop_action",
            "setup_local_hub",
            "cancel_local_hub_setup",
            "get_local_hub_status",
            "start_local_hub",
            "stop_local_hub",
            "restart_local_hub",
            "set_local_node_enabled",
            "get_local_hub_logs",
        ])),
    )
    .expect("failed to run tauri-build");
}

fn refuse_release_placeholders() {
    let config = Path::new("tauri.conf.json");
    // `tauri build` runs cargo from `src-tauri/`, so the config is beside this script.
    let text = std::fs::read_to_string(config)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", config.display()));
    let leftover: Vec<&str> = RELEASE_PLACEHOLDERS
        .into_iter()
        .filter(|placeholder| text.contains(placeholder))
        .collect();
    assert!(
        leftover.is_empty(),
        "tauri.conf.json still has release placeholders: {leftover:?}; fill them from the \
         release pipeline (D-12, X-05) before `tauri build --release`"
    );
}
