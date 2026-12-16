# Approvals for a bot's brain

A bot has two separate settings in its editor's **Security** section:

- **Device access** is the sandbox: *Sandboxed* (a container or the harness's OS sandbox, with a
  scratch folder), *Folders* (the sandbox plus folders you list) or *Full access* (the device's
  own user). It holds in every approval mode.
- **Tool safety** is who approves what the bot does inside that sandbox.

## Harness brains (Claude Code, Codex, OpenCode, Grok, Command Code, Antigravity, ACP agents)

Decided 2026-12-04 (HA-01): a harness brain uses the harness's own approvals. BokyBot does not
add a second approval layer on top of them.

| Tool safety | What the harness does | What BokyBot adds |
| --- | --- | --- |
| **Auto** (the default, also when nothing is picked) | Its own Auto mode: Claude Code's `auto` permission mode (a classifier), Codex's `on-request` policy with its `auto_review` reviewer; Antigravity stays on ACP `default` mode so it does not spawn its internal `sbox` sandbox (which fails `mount proc` inside containers and nested `bwrap`, and would sandbox *Full access* bots) | Only the sandbox check (or Hub `dataDir` check on Full access). When Claude Code or Codex asks a person, you get a card; Antigravity's calls within bot access are allowed without prompts or the Approval brain. |
| **Yolo** | Never asks: Claude Code `bypassPermissions`, Codex `never`, Antigravity `--dangerously-skip-permissions` | Only the sandbox check (or Hub `dataDir` check on Full access) |
| **Paranoid** (wire name `cautious`) | Asks about every call | BokyBot's own approvals: you're asked before every write, command or destructive call |

When **Device access** is *Sandboxed* or *Folders*, the sandbox check refuses:

- protected paths (BokyBot's own data folder, `~/.ssh`, credential stores, the container socket);
- a file write or edit outside the bot's folders.

The harness's own OS sandbox (Claude Code's and Codex's, or bubblewrap for Antigravity, OpenCode, Grok and Command Code) also stays unless **Device access** is *Full access*. When it is *Full access* on your own unshared bot, the OS sandbox turns off across all harnesses, and BokyBot protects only its own Hub data folder (your vault, DB, and other bots' state) so system commands (`/etc`, `/proc`, `2>/dev/null`, etc.) work like your host account.

Some harnesses have no native Auto classifier of their own (OpenCode, Grok, Command Code, generic ACP agents), or may run where Claude Code's Auto mode isn't available for the chosen model/login, or where native sandboxed auto-execution fails inside containers/bubblewrap (Antigravity `mode=auto`). Unless Tool safety is **Paranoid**, BokyBot does not add its own approval layer on top: it allows calls within the bot's sandbox and device access instead of asking about every call.

BokyBot's own approvals apply only when:

- the bot or a bot that delegated to it is on **Paranoid**;
- the run was started by email (mail is a stranger's text and nobody is watching the run);
- the run's user doesn't own the bot.

A tool BokyBot itself provides to the harness (device tools on other machines, wiki, vault, bot settings) keeps BokyBot's own rules via Hub MCP without prompting twice on the ACP wrapper.

Changing a bot's Tool safety mid-run takes effect at once. Exception: a Codex session's own mode, or an Antigravity session opened in Yolo (`--dangerously-skip-permissions`), is fixed when the session starts, so a turn made stricter stops and says so. Send the message again to carry on under the new setting.

## API brains

An API brain runs on BokyBot's own loop. Tool safety caps the device's approval mode there:
*Auto* lets Boss decide what would otherwise ask you.

## The three approval modes

Decided 2026-12-16 (decisions.md): the account, each device and each bot's Tool safety use the
same three modes. The bot preset keeps its wire names (`cautious`, `balanced`, `full_access`);
older mode names are still accepted on `user.setApprovalMode` and `device.setPolicy`
(`manual`, `cautious`, `ask` → `paranoid`; `smart` → `auto`; `off`, `bypass` → `yolo`), and
migration v126 rewrote stored ones.

| Mode | Picker text | Device policy |
| --- | --- | --- |
| **Paranoid** | Ask me before running actions (strict checks). | read `auto`; write, exec, destructive `ask`; no Boss |
| **Auto** (default) | Boss approves automatically, including destructive actions; only asks you in plain English if Boss thinks it should be denied. | read, write, exec `auto`; destructive `ask` with `judge: true` |
| **Yolo** | No approvals at all. | everything `auto`, tainted included |

**Paranoid** asks you directly about every write, command, destructive, tainted, secret-place
(H-66), root and always-ask call.

**Auto** sends everything that would ask to **Boss** first (`packages/hub/src/approvals/judge.ts`):
destructive calls (shell-risk promotions included), root commands, tainted runs, re-reading a place
a secret was found, background task and routine calls. Boss's default is ALLOW; it replies
`DENY: <one or two plain-English sentences>` only when the action is clearly a bad idea. That
reason is stored on the approval as `bossReason` (migration v126, `approvals.boss_reason`) and the
card shows it under **Why Boss thinks you should deny this**, above Deny and Allow. A long request
or command is clipped with a note, never refused as unshowable. An unattended routine can't show
a card, so a call Boss won't approve there is refused with Boss's reason.

Which brain is Boss: the configured Approval brain (`brain.approval.set`) if it resolves; else
the user's primary bot's (Boss's) brain; else the requesting bot's brain; else, for the Hub owner,
any enabled ready Claude Code or Codex account. An unclear reply from Boss always asks you. If
Boss can't answer at all (no brain, an error, a timeout):

- **fail open** for a routine call (not destructive, not root, not a secret place): allowed and logged;
- **fail closed** for a destructive, root or secret-place call: it asks you, with a `bossReason`
  saying Boss couldn't review it.

Auto still asks you directly, without Boss, for: a mail-started run's writes, an external app
call or a harness's own approval request, an always-ask tool (an MCP tool set to always ask,
screen control, external secret stores, a bot widening its own power), and a destructive or root
call on a device shared with someone else or a terminal line Boss can't see reliably.

**Yolo** allows every tool call at once: no card, no Boss review, always-ask tools, external
apps, mail runs, bot settings and harness approvals included.

Limits that hold in every mode, Yolo included:

- secrets are redacted from logs and output;
- a device policy set to `deny` still denies;
- a sudo password is still asked on the secure card;
- SEC-14's consent card for a vault login, key, passkey or payment card leaving the Hub still asks;
- Hub owner security changes (`change_power` and friends) still need a recent passkey sign-in
  (step-up), so Yolo auto-allowing the call does not skip it.
