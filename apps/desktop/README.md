# @bokybot/desktop (U-20)

The dual-mode Tauri 2 desktop app for **Linux, Windows, and macOS** (`.deb`, `.AppImage`, `.exe` NSIS, `.msi`, `.dmg`):

1. **Run Locally (all-in-one, zero Docker/VPS):** Starts a private, bundled BokyBot Hub inside the app using the multi-mode `bokybot-runtime` sidecar and staged static Hub resources (`resources/hub/`), with automatic 1-click local computer pairing (`bokybot-runtime --boky-mode=node`) governed by normal approval guardrails and vault isolation.
2. **Connect to a Remote Hub:** Acts as a native multi-Hub client for VPS, home-server, or Tailscale Hubs, with an optional 1-click installer for the persistent per-user `bokybot-node` background service (`systemd --user` on Linux, `launchd` LaunchAgent on macOS, Scheduled Task `BokyBotNode` on Windows).

The system tray menu keeps both modes one click away: **Open BokyBot**, live Local Hub status (`Running`, `Starting…`, `Stopped`, `Error`) with **Start / Stop / Restart**, saved Hub switching, **Switch Hub / Setup…**, **Keep running in background**, **Launch at login**, **Check for updates**, and **Quit**.

## Layout

| Path | What it is |
|---|---|
| `src/` | TypeScript the Hub page runs in the app: parsing `bokybot-node login`'s output, receiving it from the shell (`node-output.ts`), and approving the bundled node (`pairing.ts`). `packages/ui` imports it; `bun test apps/desktop` tests it. |
| `ui/` | Local Tauri setup UI: first-launch dual-mode chooser (`Run locally` vs `Connect to a remote Hub`), boot splash (`?boot=local`), Hub switcher/manager, Local Hub controls, and collapsible diagnostics & log viewer (`?view=diagnostics`). |
| `src-tauri/` | The native shell: window, tray, autostart, updater, Local Hub + sidecar supervision, and remote node service management. |
| `src-tauri/binaries/` | Where the compiled multi-mode `bokybot-runtime` sidecar binary goes before `tauri build`: `bun run --cwd apps/desktop sidecar` builds it (alongside staged `src-tauri/resources/hub/`). |
| `src-tauri/capabilities/default.json` | The IPC allowlist, granted to the local `tauri://` / `http://tauri.localhost` pages only (never to Local or Remote Hub origins). |

## Why the window loads the Hub

The UI is same-origin with its Hub: `/api/auth/*`, the session cookie, passkeys bound to the
Hub's domain, and the Hub's CSP all depend on it. On first launch, the local page lets the user
either start the bundled **Local Hub** on `127.0.0.1` or enter a **Remote Hub**'s address (HTTPS,
or HTTP only to this computer). The shell saves the configuration in `settings.json` (v3) in the
app's data folder and opens the active Hub's origin. Both Local and Remote Hub pages are untrusted
external content to Tauri and receive **no** IPC. Use **Switch Hub / Setup…** in the tray menu
(or edit/delete `settings.json` / set `BOKY_HUB_URL`) to switch or reconfigure Hubs.

## How pairing works (threat-model §2)

The app is two principals: a **client session** (the human, on the Hub page) and a **node
identity** (the device, in the sidecar).

- **Local Hub mode:** When **Allow bots to use this computer** is enabled, the shell waits until
  the owner account is created, then runs the bundled `bokybot-runtime --boky-mode=node login`
  against `http://127.0.0.1:<port>` using the isolated `<app_data_dir>/nodes/local` identity.
  After 1-click approval, it runs the local node as a supervised child process with
  `BOKY_HUB_DATA_DIR` set so your Hub vault, database, and keys stay off-limits to bot tools.
- **Remote Hub mode:** Until the node has joined, the shell runs `bokybot-node login --hub <hub>`
  and pushes its output into the Hub page, but only while the page is on the configured Hub's
  origin, because the output carries the check code.

In both modes, `packages/ui`'s boot picks up the prompt (`watchLocalJoinPrompt`) and opens the
approval page with the codes filled in: "Add this computer". One click approves through `autoPair`.
That approves only a request whose key fingerprint is the one the sidecar printed (T1.03), and the
Hub's fresh-sign-in step still applies (T2.15). Abuse cases: `tests/security/desktop-autopair.test.ts`.

## Develop & Build

```sh
bun test apps/desktop                # the TypeScript core & UI unit tests
bun test tests/deploy/desktop-release.test.ts  # release workflow contract tests
bun run --cwd apps/desktop sidecar   # build bokybot-runtime + stage resources/hub/
cd apps/desktop && bunx @tauri-apps/cli@2 dev   # dev build (needs Rust + Tauri v2 prereqs)
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml   # the shell's pure helpers
```

To produce an unsigned local installer bundle (`.deb`/`.AppImage`, `.exe`/`.msi`, or `.dmg`) before
release updater keys are configured in `tauri.conf.json`:

```sh
# Linux / macOS
cd apps/desktop && NO_STRIP=true BOKY_ALLOW_UNSIGNED_BUILD=1 bunx @tauri-apps/cli@2 build

# Windows (PowerShell)
cd apps/desktop; $env:BOKY_ALLOW_UNSIGNED_BUILD = "1"; bunx @tauri-apps/cli@2 build
```

The sidecar step comes first: Tauri refuses to build without the `bokybot-runtime` binary and staged
`resources/hub/` assets it bundles (`bundle > externalBin` and `bundle > resources`), and `cargo test`
builds that same crate. The Rust toolchain has to be a recent one — the Tauri 2 crates need rustc
1.90 or newer.

A signed release build refuses to run while `tauri.conf.json` still has the updater placeholders
(`build.rs`) unless `BOKY_ALLOW_UNSIGNED_BUILD=1` is set; the real endpoint and key come from the
release pipeline (D-12, X-05).

The updater is built without its `zip` feature (the `zip` 4.x crate has unfixed Critical/High
advisories), so update artifacts must stay Tauri 2's native format (`createUpdaterArtifacts: true`), not
`"v1Compatible"`. `osv-scanner.toml` beside `Cargo.lock` lists the two accepted gtk-rs 0.18 residuals
(see `docs/security/decisions.md`, 2026-10-20); scan with
`osv-scanner scan source -L apps/desktop/src-tauri/Cargo.lock`.
