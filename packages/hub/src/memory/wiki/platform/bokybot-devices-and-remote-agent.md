---
title: "Devices and the remote agent"
summary: "How devices join, Windows System Tray & battery-safe installs, Linux/macOS nodes, Computer Use batching, and decoupled SHA-256 node releases"
updated: "2027-01-02"
sources: []
---
# Devices and the remote agent

## What a node is

A node is the small agent that runs on a device you own. It connects **out** to the Hub over
an encrypted WebSocket (using monotonic clocks for heartbeat and reconnect timers so wall-clock
jumps never break connectivity, and ignoring late handshake opens once stopping), so the device
needs no inbound port, no port forwarding and no VPN just for BokyBot. The Hub signs every call
for that device, connection and exact arguments. A node that cannot prove it is talking to your
Hub does not run the call.

Where a node runs:

- Linux and Windows, as a command-line service (`bokybot-node`) installed by the Hub's
  script or downloaded from the Devices screen.
- The Hub's own machine, if you choose that during installation.

Android is **not a node**: the phone's browser and the Android app are clients that talk to
the Hub, so a bot has no device tools on Android. An Android node is future work.

## Adding a device

Open **Settings > Devices**. The install panel shows this Hub's own commands:

- Linux: `curl -fsSL <your-hub>/install/node.sh | sh`
- Windows: `irm <your-hub>/install/node.ps1 | iex`

There are also plain downloads for Linux x64, Linux ARM64 and Windows x64 with their
SHA-256, and the manual line `bokybot-node login --hub <your-hub>` for a node you installed
yourself. Run the one-line installer, open the link it prints, sign in, and tap **Add this
device**. The device key is kept on the device in `BOKY_NODE_HOME`, readable only by its user.
Every enabled Hub user can enroll and manage their own devices under their own account;
devices belong strictly to the user who approved them and are never visible to other users
(not even the Hub owner) unless explicitly shared.

## Sharing devices across Hub users

A device owner can share any paired device with other Hub members from **Settings > Devices**
via the **Share** button (when Sharing is enabled). Only the device owner can share, edit
shares, revoke shares, rename, or remove their device; recipients cannot re-share or alter it,
and each user's Secret Vault, sudo passwords, and personal data stay completely isolated.

Each share specifies an **access level** and an optional **folder scope**:

- **Read-only:** Recipients' bots can only inspect and read (`files_read`, `files_list`,
  `files_stat`, `files_glob`, `files_grep`, `sandbox_copy` as source only, and read-only
  `device_diagnostics` on whole-device shares). All writes, edits, shell commands, terminals,
  GUI input, `app_open`, `coding_cli`, `sudo`, `vault_run`, `secret_write_file`, and MCP tools
  are strictly denied fail-closed — even if the recipient runs their bot in Full access or Yolo
  mode.
- **Trusted:** Recipients' bots can operate on the shared device using the **recipient's own
  approval mode** (no cross-user approval forwarding to the device owner).
- **Whole device vs. Specific folders:** At either access level, the owner can restrict the
  share to one or more specific folders (chosen with the folder browser or entered manually).
  On folder-scoped shares, file tools (`files_*` and `sandbox_copy`) are strictly confined to
  the shared folders with canonicalized `realpath` and symlink-escape / `..` traversal
  prevention, while all non-folder-confineable device-wide tools (`shell`, `sandbox`,
  `terminal_*`, `gui_*`, `app_open`, `coding_cli`, `browser`, `desktop`, `sudo`, `vault_run`,
  `secret_write_file`, MCP) are denied fail-closed.

Revoking a share, downgrading Trusted to Read-only, or removing a folder takes effect
immediately across live runs, WebSockets, and bot tool routing. Authorized recipients see the
device's live online/offline status in **Devices** and **Settings > Security and Approvals**
(badged with the owner's name, access level, and folder scope) so they can assign it to their
own bots, and every tool call on a shared device logs the acting user and bot in both the
caller's and device owner's audit logs.

When a bot owner shares a sandboxed bot with another Hub user, the share panel shows which
of the bot's configured devices and folder scopes the shared bot grants access to (and lets
the owner narrow or clear that list). Authorized recipients reach those devices strictly
*through the shared bot* within its sandbox and folder boundaries, never as their own
devices; non-read calls require the device owner's approval (never Yolo and never cleared by
the approval model), and every call logs both the caller and device owner in the audit log.

Revoking a device takes one click. A revoked device cannot reconnect until it joins again, and you can delete a device permanently (whether active or revoked) to remove it and its saved device facts from the Hub.

## What bots can do on a device

- **Read and write files**, list folders, search and stat.
- **Run shell commands**, in the device's user session or in a sandbox container when the
  bot's sandbox mode says so. Remote `shell` calls default to a **5-minute** (`300 s`)
  timeout (configurable via `timeoutSeconds` or `timeoutMs` up to **30 minutes** through the
  Hub), stream quiet-period progress heartbeats so long builds and test suites stay alive
  without false stall timeouts, and terminate the entire process group cleanly on timeout or
  cancel (including root `sudo` children holding stdout/stderr pipes open, cancelling delayed
  hard-kill timers cleanly on normal exit).
- **Open apps and URLs**, including a command in the user's terminal.
- **Read device facts**: OS, version, desktop (Wayland, X11 or Windows), and facts the Hub
  already knows.
- **Use terminal sessions** for interactive programs that need a real terminal.
- **Browse the web** in their own background browser, and hand a page to you when it needs
  a person (a CAPTCHA, a 2FA code, a login): see [[bokybot-browser]].
- **Control the screen** with screenshot, click and type where the platform supports it.
- **Start a desktop box**: a whole Linux desktop in a container that the owner can open in its own
  tab and a bot can work with the `desktop` tool (see [Desktop boxes](bokybot-desktop.md)).
- **Host MCP servers**, whose tools then reach a bot through the Hub.
- **Send files** to the chat with `send_file` from either the bot's Hub workspace or its
  isolated sandbox `/work`, and copy binary files (screenshots, images, videos, archives)
  directly between an allowed device, the bot's isolated sandbox (`/work`), and its Hub
  workspace with `sandbox_copy` (chunked, binary-safe, respecting device permissions, scoped
  roots, protected paths, and device write approvals).

## Approvals and access

Every device has a policy per risk: read, write, exec and destructive, each set to auto, ask
or deny. The account-wide approval mode (Paranoid, Auto or Yolo) sets all four for every device
you own and anything paired later; a device's own settings can then override it. A bot's
Paranoid or Auto tool safety can only tighten that policy, never loosen it; your own
**Yolo** bot on your own device runs without asking at all (see
[[bokybot-approvals-and-sandboxes]]).

A running command that needs root (`sudo`, `doas`, `pkexec`, `su`) is a privileged action and
asks a person every time, unless the owner marks that device as bot-only or it comes from the
owner's own Yolo bot. The device owner can
tick which bots may reach a device when approving it, and change that later.

## Sudo passwords for `shell` and terminal commands

When a run needs `sudo` on a Linux device you own, the bot asks **once per run** on the
**secure card** with `secret_request` and `use: { kind: "sudo", device }`. The card shows the
bot's `purpose` under **Why the bot asks**, so a bot writes it as one plain sentence about what
it will do. If the run read outside content first (a web page, a file, a device's output), a red
warning above it says so; one **Submit** still sends it, with no second confirmation. Once you
submit it, the card goes away and a short toast says "Sudo password set for this run". A cancelled, expired
or unused sudo card stays only until you send your next message. The Hub holds the
password in memory only until that run ends (or the Hub restarts) and never saves it to the
vault, database, logs or model context. **To skip the card**, save the device's sudo password
in Settings → Secret Vault → Add → **Sudo password** (pick the device): a Full access bot's
request then uses it at once, with no card and no toast; if sudo rejects it, the bot asks on a
card as usual. See [[bokybot-vault]]. Whenever that run (or its subagent) calls BokyBot's
`shell` tool on that device with a command that names `sudo`, the node gives the command a
terminal of its own (stdin still closed, output still piped) and types the password only when
the same hardened `/proc` check below confirms the real setuid `sudo` is waiting with echo off.
It types it **once per command**: if sudo asks again (a wrong password, or a second sudo that
doesn't remember the first), the node stops it and the result says `sudo_password_rejected`.
A terminal session that run opened on the same device types it the same way, once per sudo.
Whichever brain or model drives the bot, it gets the password the same way: there is no
trusted-model list.

sudo must run **on its own**: in a pipeline (`sudo apt update | tail`), a `( … )` subshell or a
`$( … )` substitution it can't be given the password, and the call fails at once with
`sudo_in_pipeline`. Wrap the whole thing instead: `sudo sh -c 'apt update | tail'`.

The Hub forgets the password, and the bot must ask on a new card (`secret_request` again), when
the device says sudo rejected it, when something around a prompt looked like tampering
(`sudo_anomaly`: a fake sudo, a reader outside the session, a lost write), or after 20
automatic entries in one run. The next sudo call says `sudo_password_dropped`. Always use
BokyBot's `shell` tool (never a local harness shell). Never write a sudo password to a file:
`use: "file"` is refused when its label, purpose or path mentions sudo, which is a nudge
toward the right tool rather than a protection (a file request worded otherwise isn't caught).

For a single waiting prompt in a terminal session (`terminal_open`) without holding a run
credential, the bot can still call `secret_request` with
`use: { kind: "terminal", sessionId }`. Both forms are for sudo only, on a Linux device you
own: not an ssh password, a key passphrase, `su` or any other prompt.

The device checks first, and the card appears only if it passes: the program waiting in the
terminal's foreground must be the system's setuid sudo itself (not a script that only draws
its prompt), alone in the foreground, with echo off and no program outside the session holding
the terminal open. The card says which bot needs it and on which device ("SysAdmin needs your
sudo password on Hub (this server)") and shows that sudo's whole command line, as the device
read it — not the bot's description of it — with each argument quoted the way a shell would,
so you can see where one ends and the next begins. A long command wraps and scrolls inside the
card; one too long to show whole (over 4,096 characters) gets no card at all, and the bot
should run a shorter command. Nor does a command line the card couldn't show exactly: one
with bytes that aren't plain text (UTF-8), or one holding a value BokyBot keeps secret (a
vault key, say), which the card would have to hide. The bot should run the command with plain
text arguments, and without the secret in it.

The device refuses, and there is no card, when it can't be sure sudo is the only reader: if
a program of yours outside that terminal, started after the terminal was opened, hides its
open files from it (programs already running before, such as a container, are fine; the
message names its process id), or if
`/proc` is mounted with `hidepid`. It also needs an up-to-date node: an older one is told
"update it", and nothing is sent to it. A bot asks for at most three secrets per run, and a request that
the device refused counts as one.

When you press Submit, the device checks again that the same sudo is still waiting and only
then types what you entered, followed by Enter, once. The exclusive terminal lock is released
as soon as echo returns, and if an unexpected outside reader is detected immediately after
password entry the command is terminated at once. It is not saved in the vault, the bot
never sees it (it is told only that it was entered), and it is masked if a program prints it
back in that terminal, however short it is. If the foreground changed just as it was typed,
the card says it **may** have been typed rather than that it was. While it is being typed the card says so and can't be cancelled. If the device refuses,
nothing is typed and the card says so. If the device's answer is lost (it went offline, or the
Hub restarted), the card says it **may** have been typed: check the terminal before you enter
it again.

The Hub only does this for a session that bot opened in this conversation, on a device you own
(a device shared with you is refused), with the bot still allowed to run on the device itself
(not in a sandbox), and only if the device's approval policy would not deny a command there;
it checks that again on Submit. A routine can't ask. A bot should never ask you to type a
password into the terminal or paste it into the chat.

## Computer Use and GUI batching

When Computer Use is enabled on a paired desktop node, bots combine multiple fast grounding
channels instead of guessing blindly from raw pixels:

- **Accessibility tree first:** `gui_windows` (`mode: "tree"`) returns the open window list
  and stable `[e1]` UI element references in one call (falling back to `mode: "list"` on
  apps that expose no accessibility tree), and `mode: "focus"` brings a target window to
  the front.
- **Direct vision + annotated grids + semantic grounder:** `gui_screenshot` captures 1:1
  screenshots (with an optional coordinate grid overlay), and a vision grounder provides
  semantic `locate` / `verify` fallback for tiny or ambiguous targets alongside per-app UI
  profile memory.
- **Atomic GUI batching:** `gui_batch` executes up to **128** input steps (pointer moves,
  clicks, drags/polylines, scrolls, typing, key chords, waits) atomically on the device in a
  single round-trip.
- **Session-scoped approval:** Screen-control approval can grant a **10-minute session** for
  one bot, device, and conversation so multi-step GUI workflows ask once; Stop ends it
  immediately.

## Windows System Tray mode and battery-safe installer

On Windows, `bokybot-node.exe` ships with a native **System Tray mode** (`--tray`) and a
battery-safe PowerShell installer (`/install/node.ps1`):

- **Zero-friction tray experience:** Double-clicking `bokybot-node.exe` on first run prompts
  for the Hub URL, opens browser pairing with a tray balloon showing the verification code,
  copies itself to `%LOCALAPPDATA%\BokyBot\bokybot-node.exe`, prepares Computer Use
  (`gui-setup`), enables Launch at Login, and stays running quietly in the System Tray.
- **Native tray controls & hygiene:** Enforces a per-user single-instance mutex, writes
  persistent logs to `%LOCALAPPDATA%\BokyBot\logs\bokybot-node.log`, shows live status
  (`Connected`, `Connecting…`, `Disconnected`, `Needs Setup`), and provides a context menu
  (`Open BokyBot`, `Restart Node`, `Launch at login`, `View Logs`, `Quit`). Self-updates
  release the tray icon and mutex and respawn cleanly with zero console window flash.
- **Battery-safe autostart:** The PowerShell installer registers a per-user logon Scheduled
  Task (and GUI helper task) with `-StartWhenAvailable`, no AC-power-only restriction, and
  no execution time limit so unplugged laptops always start and stay connected, falling back
  to `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` if Task Scheduler is
  unavailable.

## Linux, macOS, and decoupled node releases

- **Multi-platform targets:** Prebuilt node binaries cover `linux`, `windows`, and `darwin`
  (macOS) on `x64` and `arm64`. Linux devices install via `/install/node.sh` as a per-user
  systemd service (`bokybot-node`).
- **Decoupled GitHub Releases + SHA-256 verification:** Node binaries are published
  independently from the Hub image via GitHub Releases (versioned `vx.y.z.a` tags, with
  legacy `vX.Y.Z` compatibility, and rolling `node-edge` builds on `main`) with a SHA-256
  release manifest. Installers and node
  self-updates verify every binary's SHA-256 checksum, downloading either directly from
  GitHub Releases or through the Hub's on-demand `/data/node-cache` proxy (see
  [[bokybot-updates-and-architecture]]).
- **Persistent Push update to nodes (online + offline):** In **Settings > Devices**, clicking
  **Push update to nodes** immediately dispatches signed, SHA-256-verified updates to all
  currently online outdated nodes you own and persists queued updates in SQLite for offline
  self-updatable nodes (surviving Hub restarts). As soon as an offline device reconnects, it
  automatically pulls and applies the update — or clears the queue cleanly if it is already
  on the target version or newer. Built-in anti-loop protection (bounded retry cap with
  cooldown, plus immediate pause on permanent errors like non-writable install directories)
  prevents infinite restart loops and surfaces clear error details in **Settings > Devices**
  until you push again.
- **Planned Desktop App:** A full dual-mode desktop client app (pairing wizard, local Hub
  mode, and node management) is planned on top of the same headless/tray node engine.

## Related

- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-updates-and-architecture]]
- [[bokybot-settings]]
- [[bokybot-chat]]
- [[bokybot-android-app]]
