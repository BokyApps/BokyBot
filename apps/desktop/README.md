# @bokybot/desktop (U-20)

The Tauri 2 desktop app for **Linux, Windows, and macOS** (`.deb`, `.AppImage`, `.exe` NSIS, `.msi`, `.dmg`).
Its main window loads your configured Hub's page, supports managing multiple Hubs from the local
Hub Manager / tray menu, and offers a 1-click installer for the persistent per-user `bokybot-node`
background service (`systemd --user` on Linux, `launchd` LaunchAgent on macOS, Scheduled Task
`BokyBotNode` on Windows) alongside auto-pairing and auto-update support.

## Layout

| Path | What it is |
|---|---|
| `src/` | TypeScript the Hub page runs in the app: parsing `bokybot-node login`'s output, receiving it from the shell (`node-output.ts`), and approving the bundled node (`pairing.ts`). `packages/ui` imports it; `bun test apps/desktop` tests it. |
| `ui/` | The local first-run page: asks for the Hub's address and calls `set_hub`. |
| `src-tauri/` | The native shell: window, tray, autostart, updater, sidecar supervision. |
| `src-tauri/binaries/` | Where the sidecar binary goes before `tauri build`: `bun run --cwd apps/desktop sidecar` builds it, the release pipeline drops the signed one there. |
| `src-tauri/capabilities/default.json` | The IPC allowlist: `set_hub`, for the local page only. |

## Why the window loads the Hub

The UI is same-origin with its Hub: `/api/auth/*`, the session cookie, passkeys bound to the
Hub's domain, and the Hub's CSP all depend on it. A copy of the UI served from inside the app
could not sign in. So on first run the local page asks for the Hub's address
(HTTPS, or HTTP only to this computer), the shell saves it in the app's `settings.json` and opens
the Hub. The Hub's page is remote content and gets **no** IPC. To change the Hub, edit or delete
`settings.json` in the app's data folder (or set `BOKY_HUB_URL`).

## How pairing works (threat-model §2)

The app is two principals: a **client session** (the human, on the Hub page) and a **node
identity** (the device, in the sidecar). Until the node has joined, the shell runs
`bokybot-node login --hub <hub>` and pushes its output into the Hub page, but only while
the page is on the configured Hub's origin, because the output carries the check code.
`packages/ui`'s boot picks it up (`watchLocalJoinPrompt`) and opens the approval page with
the codes filled in: "Add this computer". One click approves through `autoPair`. That approves
only a request whose key fingerprint is the one the sidecar printed (T1.03), and the Hub's
fresh-sign-in step still applies (T2.15). Abuse cases: `tests/security/desktop-autopair.test.ts`.

## Develop & Build

```sh
bun test apps/desktop                # the TypeScript core
bun run --cwd apps/desktop sidecar   # build the node the app bundles as its sidecar
cd apps/desktop && bunx @tauri-apps/cli@2 dev   # dev build (needs Rust + Tauri v2 prereqs)
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml   # the shell's pure helpers
```

To produce an unsigned local installer bundle (`.deb`/`.AppImage`, `.exe`/`.msi`, or `.dmg`) before
release updater keys are configured in `tauri.conf.json`:

```sh
# Linux / macOS
cd apps/desktop && BOKY_ALLOW_UNSIGNED_BUILD=1 bunx @tauri-apps/cli@2 build

# Windows (PowerShell)
cd apps/desktop; $env:BOKY_ALLOW_UNSIGNED_BUILD = "1"; bunx @tauri-apps/cli@2 build
```

The sidecar step comes first: Tauri refuses to build without the node binary it bundles
(`bundle > externalBin`), and `cargo test` builds that same crate. The Rust toolchain has to
be a recent one — the Tauri 2 crates need rustc 1.90 or newer.

A signed release build refuses to run while `tauri.conf.json` still has the updater placeholders
(`build.rs`) unless `BOKY_ALLOW_UNSIGNED_BUILD=1` is set; the real endpoint and key come from the
release pipeline (D-12, X-05).

The updater is built without its `zip` feature (the `zip` 4.x crate has unfixed Critical/High
advisories), so update artifacts must stay Tauri 2's native format (`createUpdaterArtifacts: true`), not
`"v1Compatible"`. `osv-scanner.toml` beside `Cargo.lock` lists the two accepted gtk-rs 0.18 residuals
(see `docs/security/decisions.md`, 2026-10-20); scan with
`osv-scanner scan source -L apps/desktop/src-tauri/Cargo.lock`.
