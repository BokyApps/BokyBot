# BokyBot

A self-hosted, personal AI assistant: the Hub runs on your own server, and nodes
on your devices give your bots hands on every machine you own.

## Install the Hub

On a Linux server or VM (Debian, Ubuntu or Fedora), run:

```sh
git clone https://github.com/BokyApps/BokyBot.git && sudo sh BokyBot/deploy/install.sh
```

Or let your coding agent (Claude Code, Codex, Antigravity, Grok, etc.) set it up for you.

The installer sets up Docker if needed, asks how your devices will reach the
Hub, starts it, and prints the address to open. The first person to open a new
Hub becomes its admin, so finish setup before you expose it.

More server and deployment options are in [`deploy/README.md`](deploy/README.md).

## Desktop & Mobile Apps

| Client | Platforms | Status / Download |
|---|---|---|
| **Web app** | Any desktop or mobile browser | Built into every Hub — open `https://<your-hub>` |
| **Desktop app** (Tauri 2) | Linux (`.deb`, `.AppImage`), Windows (`.exe`, `.msi`), macOS (`.dmg`) | Source ready in [`apps/desktop/`](apps/desktop/README.md); prebuilt installers will appear on [GitHub Releases](https://github.com/BokyApps/BokyBot/releases) once the first release is published |
| **Android app** (native Kotlin) | Android 8.0+ (`bokybot.apk`) | Source ready in [`apps/android/`](apps/android/README.md); served by your Hub at `https://<your-hub>/install/android/bokybot.apk` when configured, and on [GitHub Releases](https://github.com/BokyApps/BokyBot/releases) once published |
| **Device node** (headless) | Linux (`x64`/`arm64`), macOS (`arm64`/`x64`), Windows (`x64`/`arm64`) | Served directly by your Hub (commands below) |

### Desktop App (Linux, Windows, macOS)

The desktop app (`apps/desktop/`) is a native Tauri 2 multi-Hub client with system tray support and an optional 1-click installer for the local background control node (`systemd --user` on Linux, `launchd` on macOS, Scheduled Task on Windows).

> **Releases status:** No prebuilt desktop installers have been published to [GitHub Releases](https://github.com/BokyApps/BokyBot/releases) yet. Once a release is published, grab the installer for your OS there; until then, you can build an unsigned local installer from source in a few commands below.

#### Build & install from source

**Prerequisites:** [Bun](https://bun.sh/) (`1.4.2+`), a recent [Rust toolchain](https://rustup.rs/), and the [Tauri v2 system prerequisites](https://v2.tauri.app/start/prerequisites/) (WebKitGTK on Linux, WebView2 + Visual Studio C++ Build Tools on Windows, or Xcode Command Line Tools on macOS).

1. Clone the repo, install workspace dependencies, and compile the bundled `bokybot-node` sidecar binary:

   ```sh
   git clone https://github.com/BokyApps/BokyBot.git
   cd BokyBot
   bun install --frozen-lockfile
   bun run --cwd apps/desktop sidecar
   ```

2. Build the installer for your platform (`BOKY_ALLOW_UNSIGNED_BUILD=1` opts into a local unsigned build while release updater keys are not yet configured):

   **Linux** (`.deb` and `.AppImage`):

   ```sh
   cd apps/desktop
   BOKY_ALLOW_UNSIGNED_BUILD=1 bunx @tauri-apps/cli@2 build
   ```

   Installers are written to `apps/desktop/src-tauri/target/release/bundle/`:
   - Debian / Ubuntu: `sudo apt install ./src-tauri/target/release/bundle/deb/*.deb`
   - AppImage: `chmod +x src-tauri/target/release/bundle/appimage/*.AppImage` and run it directly.

   **Windows** (PowerShell — `.exe` NSIS installer and `.msi`):

   ```powershell
   cd apps/desktop
   $env:BOKY_ALLOW_UNSIGNED_BUILD = "1"
   bunx @tauri-apps/cli@2 build
   ```

   Run the generated installer from `apps/desktop/src-tauri/target/release/bundle/nsis/` (`.exe`) or `.../msi/` (`.msi`).

   **macOS** (`.dmg`):

   ```sh
   cd apps/desktop
   BOKY_ALLOW_UNSIGNED_BUILD=1 bunx @tauri-apps/cli@2 build
   ```

   Open the `.dmg` in `apps/desktop/src-tauri/target/release/bundle/dmg/` and drag **BokyBot** into Applications.

3. **First launch:** Enter your Hub's HTTPS address (or `http://localhost:<port>` for a local Hub) and sign in. The app starts as a pure client; to let bots use this computer, click **Install control node** in the banner or under **Settings → Devices**.

For development (`bunx @tauri-apps/cli@2 dev`) and security details, see [`apps/desktop/README.md`](apps/desktop/README.md).

### Android App

The native Android app (`apps/android/`) wraps your Hub with built-in background notifications, optional UnifiedPush / embedded FCM wake-ups, full Device Access (Levels 1–4), and an in-app self-updater.

- **Install from your Hub:** If your Hub has a built APK in its Android install directory, open `https://<your-hub>/install/android/bokybot.apk` on your phone, allow installing from that source if prompted, and install. Future updates can be installed from **About & Updates** inside the app.
- **Prebuilt releases:** Check [GitHub Releases](https://github.com/BokyApps/BokyBot/releases) once the first release is published.
- **Build from source:** Requires JDK 17 and Android SDK platform 36 (`ANDROID_HOME` or `apps/android/local.properties`):

  ```sh
  bun run --cwd apps/android check
  ```

  APKs are written to `apps/android/app/build/outputs/apk/`. See [`apps/android/README.md`](apps/android/README.md) for release signing and full details.

### Headless Device Node (No Desktop UI)

To give your bots access to a machine without installing the desktop app, run the installer served by your Hub (using your Hub's address, no `sudo` or admin rights required):

**Linux & macOS:**

```sh
curl -fsSL https://<your-hub>/install/node.sh | sh
```

(Installs a `systemd --user` service on Linux or a `launchd` LaunchAgent on macOS; `/install/node-macos.sh` is an alias for macOS.)

**Windows (PowerShell):**

```powershell
irm https://<your-hub>/install/node.ps1 | iex
```

(Installs a per-user Scheduled Task named `BokyBotNode`.)

More options (custom device names, uninstalling, rootless Docker, signed updates) are in [`deploy/README.md`](deploy/README.md).

## License

MIT (see [`LICENSE`](LICENSE)).
