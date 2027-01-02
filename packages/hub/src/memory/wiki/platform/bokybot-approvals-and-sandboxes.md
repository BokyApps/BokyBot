---
title: "Approvals and sandboxes"
summary: "Why bots ask before acting, unified approval modes, deterministic Auto fast paths, the Approval brain, fail-closed parsing, and sandbox isolation"
updated: "2027-01-02"
sources: []
---
# Approvals and sandboxes

BokyBot can run commands and change files on your machines, driven by a model that reads
untrusted text. The approval and sandbox layers are what keep that safe. Defaults are deny,
ask or localhost-only; loosening one is a deliberate, logged choice.

## Taint: why a run starts asking

Once a run reads something from outside the conversation, it is **tainted**. That includes
web pages, files and command output from a device, a skill, an ordinary user wiki page (not
the Hub's built-in `bokybot-*` pages), cross-chat history, or another user's bot. Taint is
sticky for the rest of the run.

A tainted run may still read freely, but its writes, commands and destructive actions go
through the approval policy. The bot cannot clear its own taint or change its permissions.
One exception: when you tell Boss, in your own chat with it, to change one of your own bots,
reading BokyBot's own configuration first (the brain list, a bot's profile, your settings)
does not turn that change into a card. Anything from outside still does, and a bot change
after outside content always goes to a person, never to the Approval brain.

Keeping your wiki is never asked about: a bot adds, edits, and deletes its own user's
unpinned wiki pages without an approval card, tainted or not (see [[bokybot-memory-and-wiki]]).
Pinning, unpinning, modifying, or deleting a **pinned** page is refused during a tainted run
(so untrusted content cannot persist into or remove pages from the auto-loaded hot cache).
Auto-loaded pinned wiki pages keep run provenance at `config_only` rather than external taint,
preserving the `<1ms` local-workspace fast path until outside content is actually read. That
exemption clears no taint, so once outside content enters, the run's next write or command is
judged as usual.

## Approval cards

A call that needs a person shows an **approval card** with the tool, the device and the exact
arguments (the command, the path, the diff). Approve / Deny / Always. The approval covers
exactly the arguments shown: a bot that changes the command has to ask again. An approval
expires after a few minutes, and a bot that keeps asking after a Deny is refused without
another card.

## Unified approval modes and overrides

All approval and bot-access controls live together under **Settings → Security and Approvals**:

- **Account default mode:** **Paranoid** (strict — asks you directly before writes, commands,
  and destructive actions; the Approval brain is never consulted), **Auto** (default — safe
  fast paths plus Approval brain review for high-risk actions), or **Yolo** (no approval cards,
  with confirmation when enabling).
- **Per-bot, per-device overrides:** For **Full access** (`host`) bots, you can set an
  explicit `(bot, device)` approval mode override (`Paranoid`, `Auto`, or `Yolo`). If no
  override is set, the account default applies.
- **Sandboxed and Folders bots:** Owner bots running in **Sandboxed** or **Folders**
  (`scoped`) mode automatically run in **Yolo** inside their sandbox (zero approval friction),
  **except** for Hub configuration changes (`create_bot`, `update_bot`, `delete_bot`,
  `change_setting`, `change_power`) and `vault_ssh` (which reaches remote hosts outside the
  sandbox), which always follow the user's approval mode to prevent sandbox escape.
- **YOLO inside any bot's own isolated sandbox and workspace:** Every owner bot — including
  **Full access** (`host`) and **Folders** (`scoped`) bots — has friction-free **Yolo** access
  inside its own isolated container sandbox (`/work` on the Sandbox Runtime Host, reached by
  omitting `device` on `sandbox` or passing `device: "sandbox"` on `sandbox`, `browser`,
  `desktop`, or `files_*`) and inside its own private Hub workspace (`/data/bots/<botId>/workspace`).
  Real paired devices still follow their normal device permissions and approval modes, and
  cross-user / shared-bot / multi-user room / email / external-app clamps remain enforced.
- **Shared bots vs. Shared devices:** Member runs on shared bots always resolve to the stricter of
  the user's mode and the bot owner's account default mode (`paranoid > auto > yolo`), and calls on
  devices inherited through a shared bot are clamped to at most **Auto** (never **Yolo**) with
  non-read actions approved by the device owner. By contrast, when a device owner explicitly shares
  a device node directly with another Hub member (**Devices → Share**), the share ceiling always
  wins over the recipient's bot mode (even **Yolo**): **Read-only** shares allow only read/inspect
  tools, **Specific folders** shares strictly confine file tools to the shared folders and deny
  shell/terminal/GUI/app/secret tools fail-closed, and **Trusted** shares let the recipient's own
  bots operate under the recipient's own approval mode without cross-user approval forwarding.
  Policy tightening uses a strictly monotonic 4-level ordered gate (`auto < ask_judge < ask_human < deny`)
  so tightening can never downgrade human-only approval to auto-judge.

## Auto mode: deterministic fast paths and the Approval brain

In **Auto** mode, routine actions avoid unnecessary LLM calls through three deterministic
fast paths before invoking the Approval brain:

1. **Local workspace rules:** On externally untainted owner user turns, read-only workspace
   tools, non-destructive workspace edits, and AST-verified safe local test/check shell
   commands pass automatically. Rules fail closed on sensitive dotfiles/secret paths
   (`.ssh`, `.env`, keys, credentials), mail/downloads directories, path traversal, shell
   redirection/piping/eval, or shell runs after the turn has written files.
2. **Self `task_checkin` exemption (timer-only & Hub child-task watches):** A working
   background task calling plain timer `task_checkin` (with no `watch`) or a Hub-only
   `watch: { kind: "tasks" }` on itself — outside routines, email runs, or external apps — is
   allowed directly (zero device/shell execution) so routine check-in scheduling and
   coordinator event waits never stall on an approval review (see [[bokybot-tasks]]). When a
   device-probing `watch` (`t3_thread` or `command`) is supplied, this tainted auto-allow
   exemption is **disabled**: destructive probe/nudge commands are rejected outright, non-read
   probe commands and shell nudge commands always require explicit user approval, device ownership and `allowedDevices` are enforced at registration and on every
   poll, and `doneRegex`/`errorRegex` are validated against catastrophic backtracking (ReDoS).
3. **In-run verdict cache:** Repeated identical `(runId, tool, canonical args, taintSources,
   risk, privileged, secretPlaceAt)` allow-verdicts within the same run reuse the cached
   decision.

High-risk actions in Auto mode — destructive actions (including shell commands the Hub
classifies as destructive), privileged (`sudo`) commands, calls on an externally tainted run,
re-reading a place where a secret was found, or background/routine high-risk calls — go to
the **Approval brain**:

- **Eligible brains:** Choose a ready **Claude Code**, **Codex**, or **Grok** account, or an
  enabled **API** brain in **Settings → Brains** (**Use for approvals**). **Antigravity is
  blocked** as an Approval brain because automated approval checks risk breaching Google's
  Terms of Service. For API brains, auxiliary calls automatically prefer a fast non-reasoning
  **utility model** on the same provider when the bot's main model is a heavy reasoning model.
- **Fallback chain:** When set to Automatic (or if the picked brain is unavailable), Auto
  tries Boss's brain, Boss's backup brain, the requesting bot's brain and its backup brain,
  the owner's ready eligible harness accounts (Claude Code, Codex, Grok), and finally the run
  user's enabled API providers (always skipping Antigravity and signed-out accounts).
- **Timeouts, usage & FD hygiene:** Harness judge attempts time out at **20 seconds** with a
  200 ms post-kill stream-drain grace window and explicit stream cancellation/release to
  prevent file-descriptor leaks; API judge calls time out at **30 seconds**. When the Approval
  brain fires, its lightweight token usage is recorded on the run.
- **Strict fail-closed reply parsing:** The Approval brain must answer strictly with `ALLOW`
  or `DENY: <reason>`. Any trailing hedge (`however`, `unless`, `caveat`, `maybe`, `unsafe`,
  etc.) or injected command token after `ALLOW` is rejected as unclear. A malformed reply
  gets at most one strict retry (if >= 4 s remain); any unclear reply, partial answer, safety
  refusal, or unavailable Approval brain **fails closed** and escalates to a human approval
  card showing **Why the Approval brain thinks you should deny this** (or refuses in an
  unattended routine).

In Auto, a few actions still ask you directly without the Approval brain: a bot changing its
own access or power, writing to an external secret store, an MCP tool set to always ask,
screen control, a write by an email-started run, an external app call, and a destructive or
root action on a shared device. Some limits hold in every mode, **Yolo included**: secrets
are redacted from logs and output, an explicit **deny** policy still denies, a `sudo`
password is still requested on the secure card, creating, running, changing, or cancelling
routines or scheduled follow-ups in an interactive owner chat or task that has read outside
content always asks you directly on a human-only approval card showing the target bot,
schedule, and full prompt with an untrusted-content warning (never auto-approved by Yolo or
the Approval brain, while unattended routines, email runs, external apps, multi-user rooms,
and tainted cross-user shared bots stay hard-blocked), and vault logins, keys, passkeys, and
payment cards always require their consent card (see [[bokybot-vault]]).

## Shell risk and privileged commands

The Hub parses and classifies shell commands conservatively: deletions (`rm`, `rmdir`, `del`,
`Remove-Item`, `shred`, `dd`, `mkfs`, `truncate`, `find -delete`, `rsync --delete`,
`git clean`, `git reset --hard`), overwrites (`cp`, `mv`, `install`, `ln -f`, `>`,
`sed -i`, `perl -pi`), targets touching `.config` or shell RC files (`.bashrc`, `.zshrc`,
`.profile`, `.bash_profile`), globbed or `-t`/`--target-directory` copy/move targets,
`$TMPDIR` variable-tail expansions or `TMPDIR=` shadowing, nested shells or inline evals, and
obfuscated or unparseable commands are elevated from `exec` to **destructive** (ordinary
read-only commands, `>>` appends, `--help`/`--version`, `chmod`/`chown`, and container/service
commands like `docker rm`, `docker compose down`, `podman`, and `systemctl` stay `exec`).
Approval brain replies strictly validate trailing prose after `ALLOW`, and verdict cache keys
include both the caller's declared risk and the active Approval brain model.

A command that elevates (`sudo`, `doas`, `pkexec`, `su`) is **privileged**. Paranoid asks you
every time (unless the device is marked **bot-only**); Auto sends it to the Approval brain;
Yolo runs it. Approving it never gives the bot a password: for `sudo` commands in `shell` or
terminal sessions, the bot requests the password once per run on the secure card
(`secret_request` with `use: { kind: "sudo", device }`) and the Hub holds it in memory only
for that run, typing it only after verifying the real setuid `sudo` is waiting (see
[[bokybot-devices-and-remote-agent]]).

A screen-control approval can grant a **10-minute session** for one bot, device, and
conversation so a sequence of Computer Use actions asks once; Stop ends it immediately.

## Sandbox modes

Each bot has one sandbox mode, and the device's own ceiling can lower it:

- **Sandboxed** (the default): commands (`sandbox` / `shell`), the bot's own Chromium
  `browser`, its own full containerized Linux `desktop` box, and `files_*` all run natively
  inside the bot's own isolated sandbox (via **Docker or rootless Podman**) with a private
  per-`(user, bot)` `/work` scratch directory — **zero paired device access required**.
  Omit `device` on those tools to run directly inside the bot's sandbox; files created or
  downloaded in `/work` are shared across `sandbox`, `browser`, `desktop`, `files_*`, and
  `send_file` (even when the Hub runs inside a container and delegates containers to its
  Sandbox Runtime Host under **Settings → Security and Approvals**). Sandboxed bots also
  call host-scoped Vault HTTPS APIs directly from the Hub via `secret_http_request`
  (offered automatically alongside `vault_list`) and fetch public files via `web_fetch`.
- **Folders** (the protocol's `scoped`): that container plus chosen host folders, each
  read-only or read-write, with `files_*` confined to the scratch directory and those folders
  only. Both the Hub and the device node enforce folder boundaries fail-closed, blocking
  prefix collisions (e.g. `vault` vs `vault-backups`), `..` traversal, symlink escapes,
  escaping `files_glob`/`files_grep` patterns, writes into nested read-only folders, and
  mid-run folder removals or `rw` → `ro` downgrades.
- **Full access** (the protocol's `host`): the node's own user, with no container — the bot
  can do whatever you can do on that device. Pick it for coder, security, or sysadmin bots.
  Whichever brain or model drives the bot, Full access stays Full access. A shared bot is
  never full access, and it needs the run's user to own both the bot and the device. Full
  access and Folders bots can still use their own isolated container sandbox (YOLO, zero host
  mounts) by omitting `device` on `sandbox` or passing `device: "sandbox"`, copy binary files
  (images, screenshots, videos, archives) directly between allowed devices, `/work`, and their
  Hub workspace with `sandbox_copy`, and deliver outputs in chat with `send_file`.

The same choice covers a Codex or Claude Code brain running on the Hub's own machine: a
**Full access** owner bot runs them with their OS sandbox off; every other bot keeps it on.

A path added in Folders is refused if it is `/`, your home or a parent of either, or is,
contains or sits inside `~/.ssh`, `/etc`, the Docker socket, the node's config or state
directory, or the Hub's data directory. The device node auto-detects both **Docker** and **Podman** (falling back to rootless Podman
when Docker is absent or unreachable, and handling `podman-docker` shims). If no usable
container engine is available, the call fails with `sandbox_unavailable` (distinguishing
"no engine installed" from "daemon not running or unreachable" from "seccomp unconfirmed");
it never silently falls back to the host.

## Secrets

- The vault encrypts credentials at rest. A secret typed into the secure input card goes
  straight there; the model gets a handle, not the value.
- A secret a run finds is held in a temporary vault slot, replaced by a placeholder in the
  chat, trace and memory, and offered to you to keep. Reading that source again asks you
  first in Paranoid, goes to the Approval brain in Auto, and runs in Yolo.
- A credential found in ordinary text is quarantined the same way. Detection is pattern-based,
  so it can miss some secrets and flag harmless values.

Every tool call is audited: who, which bot, which device, what happened and whether a person
approved it.

## Related

- [[bokybot-tasks]]
- [[bokybot-bots-and-brains]]
- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-settings]]
- [[bokybot-boss]]
- [[bokybot-vault]]
