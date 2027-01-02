---
title: "BokyBot FAQ"
summary: "Short answers to the questions people and bots ask most"
updated: "2027-01-02"
sources: []
---
# BokyBot FAQ

## What is BokyBot?

A self-hosted personal assistant for a household. One **Hub** on your server runs your bots,
keeps their memory and holds your credentials; small **nodes** on your machines give bots hands
on those devices without opening any ports. See [[bokybot-overview]].

## Where does my data live?

On the Hub server, in its data directory. Conversations, searchable chat history, settings,
encrypted vault items and the audit log are in the Hub's SQLite database; your wiki is plain
markdown files under `wiki/<your-user-id>/`. Nothing is sent to a BokyBot cloud — there is no
BokyBot cloud. Messages and tool results do go to whichever model provider or harness you
chose for that bot.

## Who can change BokyBot's settings?

The **Hub owner** manages Hub-wide settings (users, runtimes, Hub switches, updates,
capabilities) in Settings or through their primary bot. Every enabled **member** also gets
their own starter **Boss** primary bot and can manage their own bots, brains, devices,
routines, and personal approval settings — while staying strictly isolated from Hub-wide
admin controls and other users' data.

## Can I rename Boss or make another bot my primary bot?

Yes. The primary role is stored as a flag on one private bot per user, not by name. You can
rename your primary bot, or open **Settings > Bots** and click **Set as primary bot** on any
private (unshared) bot you own — such as Chuck — to transfer the primary role without losing
chat history or settings. Other bots automatically refer to your new primary bot by name. Your
active primary bot cannot be deleted or shared until you make another bot primary first. See
[[bokybot-boss]].

## A bot said it can't change a setting. Why?

Only your current **primary bot** (Boss by default, or whichever private bot you promoted) has
the tools to manage bots and settings. Other bots dynamically name your primary bot and point
you to it instead of pretending they made a change.

## Why does a bot ask for approval?

Once a run reads anything from outside the conversation — a web page, a file, command output,
a skill, an ordinary wiki page or chat history — the run is **tainted**, and writes or
commands follow your approval mode (**Paranoid**, **Auto** or **Yolo**). In Auto, deterministic
workspace fast paths and the **Approval brain** handle safe/routine actions and only ask you
when something looks wrong or high-impact. See [[bokybot-approvals-and-sandboxes]].

## Why is a wiki page read-only?

The `bokybot-*` pages in the `BokyBot` folder are shipped by the Hub itself, so every bot and
user sees the same accurate documentation and reading them alone does not taint a run. You
and your bots can add, edit, pin and delete every other page in your wiki.

## Where did USER.md and MEMORY.md go?

They are now ordinary pages in your **wiki**, under **Wiki** in the bot bar. When a Hub
upgrades from an older release, your USER.md notes move to a page called "About me" (in
`People`, or at the top level if you already had one) and each bot's MEMORY.md notes become
"<bot name> notes" in `Reference/Bot notes`; a shared bot's notes went to its owner's wiki.
Notes still waiting for approval are on the same page under **Not yet approved**. Settings >
Memory no longer has the editors, and bots keep what they learn in the wiki from now on,
looking there first. See [[bokybot-memory-and-wiki]].

## How do bots know how BokyBot works?

Every bot that has the wiki or memory tools is told to check them before its training or the
web. Questions about BokyBot are answered from the `bokybot-*` pages you are reading, which
the Hub ships to every user. Developers update them in the same change that alters BokyBot's
architecture or inner workings.

## Which brains can I use?

API providers (OpenAI-compatible, Anthropic, Gemini) with your own key, or harness brains
(Claude Code, Codex, Grok, Antigravity, OpenCode, Command Code) where the Hub has them turned
on. Models and reasoning effort levels are discovered live rather than hardcoded. OpenCode
also has free models. Personal subscription harnesses and OAuth subscriptions are owned by the
Hub owner; sharing a bot on one (or switching an already-shared bot onto one) is allowed only
after confirming a loud **High Risk of Account Ban** Terms of Service warning, and metered API
brains are recommended for shared bots. Antigravity is strictly single-owner-account and cannot
serve as the Approval brain or Backup Brain. See [[bokybot-bots-and-brains]] and
[[bokybot-subscriptions-and-usage]].

## Why is a usage bar empty?

That subscription is off, signed out, or the provider exposes no usage for it. Turn it on and
sign in under Settings > Brains, then refresh.

## How do I add a device?

**Settings > Devices** has this Hub's Linux and Windows install commands (including the
battery-safe Windows System Tray installer), downloads, and the manual
`bokybot-node login --hub <url>` line. Approve the login in a signed-in browser. See
[[bokybot-devices-and-remote-agent]].

## Can I use Telegram, Discord or WhatsApp?

Yes. BokyBot includes outbound-only **Messaging Gateways** for **Telegram, Discord, Slack,
WhatsApp, Matrix, and ntfy**, configurable per bot with fail-closed sender allowlists and
inline approvals. See [[bokybot-gateways]].

## Is there a desktop, Android, or iOS app?

- **Android:** Yes — the unified Kotlin Android app wraps the live Hub UI in a WebView shell
  (so Hub UI updates appear immediately with no APK rebuild) and adds native Hub
  notifications plus 4-level FOSS phone device controls. See [[bokybot-android-app]].
- **Windows:** The node runs natively in the **Windows System Tray** (`--tray`) with
  double-click pairing and battery-safe autostart; a full dual-mode desktop app is planned.
- **iOS / macOS:** There is no iOS app yet; macOS node binaries are built alongside Linux and
  Windows targets, and the web UI runs in modern browsers.

## How do I update BokyBot?

Updates use a slim decoupled Hub container image (typically sub-60s), with automatic
**pre-flight migration checks**, **rollback image snapshots**, `/healthz` verification, and
5-phase live update progress. Passive in-app update reminders appear for `z`, `y`, and `x`
releases (and `main` branch-tracking installs), while tiny `a`-level maintenance updates stay
quiet and roll into the next regular update unless you pull them manually via **Check for
updates**. Device-node binaries ship separately via GitHub Releases (`vx.y.z.a` + rolling
`node-edge`) with SHA-256 verification and an on-demand Hub cache proxy. See
[[bokybot-updates-and-architecture]].

## How do I back up?

Back up the Hub's data directory (the `hub-data` volume in the container install) and
`deploy/.env`. The wiki is ordinary markdown files in that data directory, and that is where
what the bots know about you and your systems lives now. Conversations and searchable chat
history live in the Hub's SQLite database.

## What are Tasks?

**Tasks** is a focused background execution view where the Hub owner can watch long-running or
scheduled bot work happen asynchronously in dedicated threads without tying up the main chat:

- When work might take more than ~10 seconds, a bot can call `task_spawn` (optionally
  choosing a lane, brain, model, or reasoning level) so you can keep chatting uninterrupted.
- Tasks run across `quick`, `normal`, and `long` priority lanes with queue aging, zero-token
  `task_checkin` timers, live granular progress bars, stall watchdogs, and automatic Backup
  Brain failover.
- Tasks are organized into **Working** and **Settled** lists, alongside recurring **Routines**
  and one-off **Scheduled** tasks.
- Task tools are `task_spawn`, `task_list`, `task_inspect`, `task_steer`, `task_handoff`,
  `task_checkin`, `task_cancel`, and `task_settle`. Tasks are strictly owner-only.

See [[bokybot-tasks]] for the full architecture.

## How do I steer, hand off, or control background swarms?

- Open any task in the **Tasks** tab to watch live trace steps and progress bars, approve or
  answer secret prompts, steer the run mid-flight (or restart a wedged run), or mark a task
  **Settled** once finished.
- You (or a bot via `task_handoff`) can hand off a task thread to another active bot at any
  time — the receiving bot inherits the full conversation history under a context divider.
- Each bot's **Brain** section in **Settings → Bots** has **Allow subtask models** and
  **Allow other brains** toggles controlling per-task model/brain routing, while each brain
  in **Settings → Brains** has **Allow swarm** controlling parallel subagents. See
  [[bokybot-tasks]] and [[bokybot-bots-and-brains]].

## A bot cannot see my device. Why?

The device may be offline, not ticked for that bot in **Settings → Security and Approvals**,
or owned by someone else without sharing. **Settings → Devices** shows online state; a bot
that cannot reach a device can forward the request to one that can when it has `order`.

## Related

- [[bokybot-overview]]
- [[bokybot-tasks]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-bots-and-brains]]
- [[bokybot-chat]]
- [[bokybot-boss]]
- [[bokybot-memory-and-wiki]]
- [[bokybot-updates-and-architecture]]
- [[bokybot-gateways]]
