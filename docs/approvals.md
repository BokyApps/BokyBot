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
| **Auto** (default) | Routine actions run automatically. The Approval brain reviews high-risk actions and only asks you, in plain English, when something looks wrong. | read, write, exec `auto`; destructive `ask` with `judge: true` |
| **Yolo** | No approvals at all. | everything `auto`, tainted included |

**Paranoid** asks you directly about every write, command, destructive, tainted, secret-place
(H-66), root and always-ask call.

**Auto** lets routine reads, normal file edits, and normal non-destructive commands run automatically via deterministic Hub rules, and sends high-risk calls to the **Approval brain** (`packages/hub/src/approvals/judge.ts`):
destructive calls (shell-risk promotions included), root commands, tainted runs, re-reading a place
a secret was found, background task and routine calls. The Approval brain's default is ALLOW; it replies
`DENY: <one or two plain-English sentences>` only when the action is clearly a bad idea. That
reason is stored on the approval as `bossReason` (migration v126, `approvals.boss_reason`) and the
card shows it under **Why the Approval brain thinks you should deny this**, above Deny and Allow. A long request
or command is clipped with a note, never refused as unshowable. An unattended routine can't show
a card, so a call the Approval brain won't approve there is refused with its reason.

Which brain reviews approvals (`packages/hub/src/wire/security.ts`, `packages/hub/src/approvals/judge-chain.ts`):
1. For the Hub owner, the explicitly configured Approval brain (`brain.approval.set`, API or ready Claude Code / Codex / Grok account);
2. The run user's primary bot's (Boss's) brain, then Boss's `backupBrain`;
3. The requesting bot's own brain, then its `backupBrain`;
4. For the Hub owner, all enabled ready accounts across Claude Code, Codex, and Grok (`grok-4.7`);
5. As final fallback, the run user's own enabled API providers.

Tenant & billing isolation: the owner's configured Approval brain (harness or API) and owner harnesses serve only the owner's runs — a non-owner member's runs always use the member's own brains and enabled API providers, never billing or routing prompts through the owner's private providers.

**Antigravity** is never eligible as an Approval brain because automated approval checks risk breaching Google's Terms of Service — choose Claude Code, Codex, Grok, or an API brain instead.

Short infrastructure failures before any output (unready/missing accounts, expired OAuth, usage limits, transient network/5xx errors) advance to the next eligible brain (with a cooldown on auth/quota failures). Partial answers, reasoning-then-error streams, unrecognized stderr errors, unclear replies, or upstream content/safety refusals (`code: "refused"`, HTTP 403 `permission-denied`, content/safety/usage policy filters) stop fallback immediately and always escalate to you (never failing open). If no brain can answer at all:

- **fail open** for an untainted routine call (not destructive, not root, not a secret place): allowed and logged;
- **fail closed** for a destructive, root, secret-place, or tainted call (and any unclear, truncated, refused, or tool-calling reply): it asks you with a neutral informational callout explaining that the Approval brain couldn't check it or left it to you.

Auto still asks you directly, without Boss, for: a mail-started run's writes, an external app
call or a harness's own approval request, an always-ask tool (an MCP tool set to always ask,
screen control, external secret stores, a bot widening its own power), and a destructive or root
call on a device shared with someone else or a terminal line Boss can't see reliably.

**Yolo** allows every tool call at once with zero approval cards: no Boss review, no taint,
secret-place, destructive, root, GUI, vault/payment, external-app, mail-run, or harness popups.

Limits that hold in every mode, Yolo included:

- secrets are redacted from logs and output;
- a device policy set to `deny` still denies;
- a sudo password is still asked on the secure card;
- protected Hub owner RPCs still require an active authenticated session (with no recent-sign-in wall).

## Security and Approvals: one place, per bot and per device

Decided 2026-12-16 (decisions.md): approvals are set in one place, **Settings → Security and
Approvals** (Hub UI `#settings/security`; the Android app shows the same Hub UI in its
WebView shell). The old per-device mode pickers and the granular
Read/Write/Commands/Destructive policy grid in **Devices** are gone.

- **Default approval mode**: Paranoid, Auto or Yolo (`users.approval_mode`, absent = Auto),
  set with `user.setApprovalMode`.
- **Approval brain**: shows which brain reviews high-risk actions in Auto mode (or Automatic
  fallback across your ready eligible brains, skipping Antigravity) with a 1-tap **Change in
  Brains** link.
- **Per-bot, per-device overrides**: for each bot with full system access
  (`sandbox.mode === "host"`) and each device it may use, `Default | Paranoid | Auto | Yolo`.
  Stored in `bot_device_approval_modes (user_id, bot_id, device_id, mode)` (migration v127),
  set or cleared with `approval.setBotDeviceMode`, listed with `approval.settings.get`, and
  pushed live as `approval.botDeviceMode.changed`.
- Every choice saves at once: there is no Save button and no recent-sign-in wall (an active
  session is enough).

> Scoped-folder and sandboxed bots always run in Yolo mode. These settings apply when a bot has full system access.

How the engine (`packages/hub/src/approvals/effective-mode.ts`, used by both
`approvals/service.ts` and the harness runner's `approvalsNow()`) picks the mode of one call:

1. A `sandboxed` or `scoped` bot: **Yolo**. Exception: a change to BokyBot's own
   configuration (`create_bot`, `update_bot`, `delete_bot`, `change_setting`,
   `change_power`) isn't contained by any sandbox, so it follows the user's default mode;
   otherwise a sandboxed bot could widen its own sandbox or delete other bots unasked.
2. A `host` bot: its `(user, bot, device)` override, else the user's default, else **Auto**.
   Hub-side tools with no device use the default.
3. An untrusted origin (a mail-started run, an external app, a `botConfigChange` under review)
   never gets looser than the user's default: the stricter of the default and the override.
   A member running someone else's shared bot also never runs looser than the bot owner's
   account default.
4. A device shared with another user runs under the device owner's default mode.

A leftover per-risk `ask` in `devices.policy` no longer overrides Auto or Yolo:
`user.setApprovalMode` rewrites each owned device's policy to the mode's preset, keeping only
explicit `deny`s, and the engine reads the device policy only for those `deny`s, which still
deny in every mode. Legacy per-bot `safetyPreset` values and legacy delegation ceilings no
longer override the unified Security and Approvals mode.
The harness tables above still describe what each harness does in each mode; which mode
applies now comes from these rules, not from the retired Tool safety preset.
