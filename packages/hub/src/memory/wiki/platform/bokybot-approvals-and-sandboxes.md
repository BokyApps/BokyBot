---
title: "Approvals and sandboxes"
summary: "Why bots ask before acting, the approval modes, the Approval brain, and the sandbox a run gets"
updated: "2026-12-16"
sources: []
---
# Approvals and sandboxes

BokyBot can run commands and change files on your machines, driven by a model that reads
untrusted text. The approval and sandbox layers are what keep that safe. Defaults are deny,
ask or localhost-only; loosening one is a deliberate, logged choice.

## Taint: why a run starts asking

Once a run reads something from outside the conversation, it is **tainted**. That includes
web pages, files and command output from a device, a skill, an ordinary wiki page (not the
Hub's `bokybot-*` pages), long-term memory, or another user's bot. Taint is sticky for the
rest of the run.

A tainted run may still read freely, but its writes, commands and destructive actions go
through the approval policy. The bot cannot clear its own taint or change its permissions.
One exception: when you tell Boss, in your own chat with it, to change one of your own bots,
reading BokyBot's own configuration first (the brain list, a bot's profile, your settings)
does not turn that change into a card. Anything from outside still does, and a bot change
after outside content always goes to a person, never to the Approval brain.

Keeping your wiki is never asked about: a bot adds, edits and deletes its own user's wiki
pages without an approval card, tainted or not (see [[bokybot-memory-and-wiki]]). That
exemption clears no taint, so the run's next write or command is still judged as usual.

## Approval cards

A call that needs a person shows an **approval card** with the tool, the device and the exact
arguments (the command, the path, the diff). Approve / Deny / Always; Always needs a recent
sign-in. The approval covers exactly the arguments shown: a bot that changes the command has
to ask again. An approval expires after a few minutes, and a bot that keeps asking after a
Deny is refused without another card.

## Modes, policies, and the Approval brain

There are two layers:

- **Device policy** — per risk level: read, write, exec and destructive, each `auto`, `ask`
  or `deny`. The account-wide approval mode (**Paranoid**, **Auto** or **Yolo**) sets all four
  for every device you own, and a device's own settings can override them. Yolo asks for a
  confirmation when you turn it on, because it runs everything without asking.
- **Bot tool safety** — Paranoid, Auto or Yolo (the protocol still calls these presets
  `cautious`, `balanced` and `full_access`). Paranoid and Auto are a **ceiling** on that bot's
  runs: they can only add an ask, never remove one the device set by hand. **Yolo** on your own
  bot, on a device you own (or a Hub tool), is your own say-so: the bot acts as you and nothing
  asks, whatever the device's mode. A Yolo bot shared with others, a member's run, someone
  else's device and a project card run keep the device's own policy.

The three modes:

- **Paranoid** — Ask me before running actions (strict checks). Every write, command and
  destructive call asks you directly; Boss is never consulted.
- **Auto** (the default) — Routine actions run automatically. The Approval brain reviews high-risk
  actions — destructive actions (shell commands the Hub rates destructive included), root (`sudo`)
  commands, calls on a run that read untrusted content, re-reading a place a secret was found,
  and background task or routine calls — and only asks you, in plain English, when something looks
  wrong. Its default is to allow; it says no only when an action is clearly a bad idea, and then
  the approval card shows **Why the Approval brain thinks you should deny this** with one or two
  sentences, above Deny and Approve. A routine that runs unattended can't show a card, so a call
  the Approval brain won't approve there is refused with its reason.
- **Yolo** — No approvals at all. Every call runs at once with no card and no Boss review,
  root commands, screen control, email-started writes and always-ask tools included.

The **Approval brain** can be picked in **Settings → Brains** with **Use for approvals** (or
viewed and opened from **Settings → Security and Approvals**): choose a ready Claude Code, Codex,
or Grok account, or an enabled API brain. Antigravity is blocked for approvals because automated
approval checks risk breaching Google's Terms of Service — pick Claude Code, Codex, Grok, or an
API brain instead. The owner's configured Approval brain and harnesses apply only to the owner's
runs; members always use their own brains and enabled API providers. When set to Automatic (or if
the picked brain is unavailable), Auto tries Boss's brain, Boss's backup brain, the requesting
bot's brain and its backup brain, the owner's ready eligible harness accounts (Claude Code, Codex,
Grok), and finally the run user's own enabled API providers. Partial answers or safety refusals
stop fallback immediately and ask you. If no brain can review at all, a high-risk or tainted action
asks you with a clear note explaining the Approval brain wasn't available (fail closed). Only one
brain judges at a time, and its card shows a green **Approvals** badge even when closed.
The same Approval brain also runs the **progress check** on long runs, chats and project cards (every 10
minutes: still moving, or stuck?); it only adds a line to the trace and never stops a run
(see [[bokybot-chat]], "Long runs and the progress check").

In Auto, a few things still ask you directly without Boss: a bot changing its own access or
power, writing to an external secret store, an MCP tool you set to always ask, screen control,
a write by a run that an email started, an external app call, and a destructive or root action
on a device shared with someone else. Some limits hold in every mode, Yolo included: secrets are
still redacted from logs and output, a device policy set to **deny** still denies, a sudo
password is still asked on the secure card, using a vault login, key, passkey or payment card
still shows its consent card (see [[bokybot-vault]]), and Hub security changes still need a
recent passkey sign-in.

The Hub classifies shell commands conservatively: deletions (`rm`, `rmdir`, `del`,
`Remove-Item`, `shred`, `dd`, `mkfs`, `truncate`, `find -delete`, `rsync --delete`,
`git clean`, `git reset --hard`), overwrites (`cp`, `mv`, `install`, `ln -f`, `>`,
`sed -i`, `perl -pi`), nested shells or inline evals, and obfuscated or unparseable
commands are elevated from `exec` to **destructive** (ordinary read-only commands, `>>`
appends, `--help`/`--version`, `chmod`/`chown`, and container/service commands like `docker
rm`, `docker compose down`, `podman`, and `systemctl` stay `exec`). In Paranoid that means a
card; in Auto, Boss reviews it.

A command that elevates (`sudo`, `doas`, `pkexec`, `su`) is **privileged**. Paranoid asks you
every time (unless the owner marked the device **bot-only**); Auto sends it to Boss; Yolo runs
it. Approving it does not give the bot a password: for sudo commands in `shell` (or terminal
sessions), the bot asks for it once per run on the secure card (`secret_request` with
`use: { kind: "sudo", device }`), or for a single waiting terminal prompt with a `terminal`
use. Never write a sudo password to a file. The Hub keeps a run-scoped password in memory only
until the run ends, and the device types it once per command, only after checking that the real setuid
`sudo` itself is the one waiting; the bot never sees it. A device policy that denies the command, or a bot
in a sandbox, gets no card. See [[bokybot-devices-and-remote-agent]].
A screen-control approval can be granted for a 10-minute session for one bot, device and
conversation, so a sequence of clicks and typing asks once; Stop ends it.

## Sandbox modes

Each bot has one sandbox mode, and the device's own ceiling can lower it:

- **Sandboxed** (the default): commands run in a container with a per-bot scratch directory.
- **Folders** (the protocol's `scoped`): that container plus chosen host folders, each
  read-only or read-write, with `files_*` confined to them.
- **Full access** (the protocol's `host`): the node's own user, with no container — the bot
  can do whatever you can do on that device. Pick it for coder, security or sysadmin bots.
  Whichever brain or model drives the bot, Full access stays Full access: there is no model
  "trust list" that moves it back into a container. A shared bot is never full access, and it
  needs the run's user to own both the bot and the device.

For a bot that should just get things done on your machine, pick **Full access** and **Yolo**.
For a roleplay or shopping bot, keep **Sandboxed**.

The same choice covers a Codex or Claude Code brain. Those run on the Hub's own machine, in
their own OS sandbox. A **Full access** bot (your own, not shared) runs them with that sandbox
off, so its commands reach everything the Hub's user can. Every other bot keeps it on. There is
no separate switch for it in Settings > Brains any more. If a Codex or Claude Code chat says its
sandbox can't start, the fix is the bot's Access setting, not a Hub switch.

A path added in Folders is refused if it is `/`, your home or a parent of either, or is,
contains or sits inside `~/.ssh`, `/etc`, the Docker socket, the node's config or state
directory, or the Hub's data directory. With no sandbox engine the call fails; it never
silently falls back to the host.

## Secrets

- The vault encrypts credentials at rest. A secret typed into the secure input card goes
  straight there; the model gets a handle, not the value.
- A secret a run finds is held in a temporary vault slot, replaced by a placeholder in the
  chat, trace and memory, and offered to you to keep. Reading that source again asks you
  first in Paranoid, goes to Boss in Auto, and runs in Yolo.
- A credential found in ordinary text is quarantined the same way. Detection is pattern-based,
  so it can miss some secrets and flag harmless values.

Every tool call is audited: who, which bot, which device, what happened and whether a person
approved it.

## Related

- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-settings]]
- [[bokybot-boss]]
