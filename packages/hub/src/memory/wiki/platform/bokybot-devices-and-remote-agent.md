---
title: "Devices and the remote agent"
summary: "How devices join, what bots can do on them, and what the agent app will add"
updated: "2026-11-29"
sources: []
---
# Devices and the remote agent

## What a node is

A node is the small agent that runs on a device you own. It connects **out** to the Hub over
an encrypted WebSocket, so the device needs no inbound port, no port forwarding and no VPN
just for BokyBot. The Hub signs every call for that device, connection and exact arguments.
A node that cannot prove it is talking to your Hub does not run the call.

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

Revoking a device takes one click. A revoked device cannot reconnect until it joins again, and you can delete a device permanently (whether active or revoked) to remove it and its saved device facts from the Hub.

## What bots can do on a device

- **Read and write files**, list folders, search and stat.
- **Run shell commands**, in the device's user session or in a sandbox container when the
  bot's sandbox mode says so.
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
- **Send files** to the chat with `send_file`; file transfer from the chat to a device and
  device-to-device transfer are still landing.

## Approvals and access

Every device has a policy per risk: read, write, exec and destructive, each set to auto, ask
or deny. The account-wide approval mode (Manual, Smart or YOLO) sets all four for every device
you own and anything paired later; a device's own settings can then override it. A bot's
Cautious or Auto tool-safety preset can only tighten that policy, never loosen it; your own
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
then types what you entered, followed by Enter, once. It is not saved in the vault, the bot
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

## The BokyBot Agent app

The **BokyBot Agent** is a planned desktop app beside the node: a setup wizard (Hub address
with its key fingerprint, sign-in, this device's abilities and approval mode), a tray that
shows the connection and pauses bots, a popup for elevation, computer use on Windows and
Wayland, file transfer both ways, and signed self-updates. It installs the same node as a
background service, so the headless node stays the part that does the work.

It is not in the current release. Today, install the node directly with the commands on the
Devices screen. A `shell` or terminal command on Linux that needs a sudo password gets it from
the secure card once per run (see "Sudo passwords for `shell` and terminal commands" above).
A `shell` command that doesn't name sudo, or runs without an active run sudo password, keeps
its plain behaviour; a passwordless `sudo` rule, or rootless work, still runs after its
approval.

## Related

- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-settings]]
- [[bokybot-chat]]
- [[bokybot-android-app]]
