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
| **Auto** (the default, also when nothing is picked) | Its own Auto mode: Claude Code's `auto` permission mode (a classifier), Codex's `on-request` policy with its `auto_review` reviewer | Only the sandbox check. When the harness itself can't decide and asks, you get a card. No device policy, no taint rule, no Approval brain. |
| **Yolo** | Never asks: Claude Code `bypassPermissions`, Codex `never` | Only the sandbox check |
| **Cautious** | Asks about every call | BokyBot's own approvals, as before: you're asked before every write, command or destructive call |

The sandbox check stays in all three modes. It refuses:

- protected paths (BokyBot's own data folder, `~/.ssh`, credential stores, the container socket);
- a file write or edit outside the bot's folders.

The harness's own OS sandbox (Claude Code's and Codex's, or bubblewrap for the others) also stays,
unless Device access is *Full access*.

Some harnesses have no Auto mode of their own: OpenCode, Grok, Command Code, Antigravity and
generic ACP agents. BokyBot configures them to ask about every call. In Auto and Yolo, BokyBot
allows each call that passes the sandbox check. Those harnesses always run in bubblewrap, so
the sandbox is still the boundary.

When Claude Code's Auto mode isn't available for the model or login, the CLI starts in its
`default` mode. BokyBot then uses its own approvals in place of the missing Auto mode, so the
bot doesn't ask you about every call.

BokyBot's own approvals still apply when:

- the bot or a bot that delegated to it is on **Cautious**;
- the run was started by email (mail is a stranger's text and nobody is watching the run);
- the run's user doesn't own the bot.

A tool BokyBot itself provides to the harness (device tools on other machines, wiki, vault,
bot settings) keeps BokyBot's own rules.

Codex on *Full access* has no OS sandbox, and in its own Auto or Yolo it would ask nobody.
There BokyBot keeps Codex asking it about every command and edit instead. BokyBot runs each
one that passes the sandbox check without asking you. Codex runs its "known safe" read commands
(`cat`, `ls`, …) without asking in every mode, as it always has.

Changing a bot's Tool safety mid-run takes effect at once. Exception: a Codex session's own
mode is fixed when the session starts, so a Codex turn made stricter mid-run stops and says so.
Send the message again to carry on under the new setting.

## API brains

An API brain runs on BokyBot's own loop. Tool safety caps the device's approval mode there:
*Auto* lets the Approval brain decide what would otherwise ask you.
