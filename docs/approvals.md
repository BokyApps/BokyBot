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
| **Cautious** | Asks about every call | BokyBot's own approvals, as before: you're asked before every write, command or destructive call |

When **Device access** is *Sandboxed* or *Folders*, the sandbox check refuses:

- protected paths (BokyBot's own data folder, `~/.ssh`, credential stores, the container socket);
- a file write or edit outside the bot's folders.

The harness's own OS sandbox (Claude Code's and Codex's, or bubblewrap for Antigravity, OpenCode, Grok and Command Code) also stays unless **Device access** is *Full access*. When it is *Full access* on your own unshared bot, the OS sandbox turns off across all harnesses, and BokyBot protects only its own Hub data folder (your vault, DB, and other bots' state) so system commands (`/etc`, `/proc`, `2>/dev/null`, etc.) work like your host account.

Some harnesses have no native Auto classifier of their own (OpenCode, Grok, Command Code, generic ACP agents), or may run where Claude Code's Auto mode isn't available for the chosen model/login, or where native sandboxed auto-execution fails inside containers/bubblewrap (Antigravity `mode=auto`). Unless Tool safety is **Cautious**, BokyBot does not add its own approval layer on top: it allows calls within the bot's sandbox and device access instead of asking about every call.

BokyBot's own approvals apply only when:

- the bot or a bot that delegated to it is on **Cautious**;
- the run was started by email (mail is a stranger's text and nobody is watching the run);
- the run's user doesn't own the bot.

A tool BokyBot itself provides to the harness (device tools on other machines, wiki, vault, bot settings) keeps BokyBot's own rules via Hub MCP without prompting twice on the ACP wrapper.

Changing a bot's Tool safety mid-run takes effect at once. Exception: a Codex session's own mode, or an Antigravity session opened in Yolo (`--dangerously-skip-permissions`), is fixed when the session starts, so a turn made stricter stops and says so. Send the message again to carry on under the new setting.

## API brains

An API brain runs on BokyBot's own loop. Tool safety caps the device's approval mode there:
*Auto* lets the Approval brain decide what would otherwise ask you.
