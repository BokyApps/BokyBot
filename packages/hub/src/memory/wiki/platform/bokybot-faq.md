---
title: "BokyBot FAQ"
summary: "Short answers to the questions people and bots ask most"
updated: "2026-12-05"
sources: []
---
# BokyBot FAQ

## What is BokyBot?

A self-hosted, family-scale assistant: a Hub that holds the bots, memory and credentials, and
nodes on your devices that give the bots hands. You chat from a browser or an app, and a bot
can act on any device it is allowed to reach. See [[bokybot-overview]].

## Where does my data live?

On your Hub: SQLite (conversations, full-text chat history and the old profile notes kept for
rollback), the wiki's markdown files, the vault and the event log, in the Hub's data directory
or its `hub-data` volume. Your prompts and the answers go to the model providers you connect;
BokyBot does not run a project cloud relay. Device keys stay on the devices.

## Who can change BokyBot's settings?

On the Hub owner's account, **Boss**, the primary bot, can create and change your bots and
change the rest of BokyBot's settings from chat: brains, devices, providers, routines, the
approval mode and more. Changes that widen power or touch a protected setting show you an
approval card first. Secrets, keys, sign-ins and pairing stay in Settings. Other bots can't
change settings: they say that only the primary bot can and send you to it. See
[[bokybot-boss]] and [[bokybot-settings]].

## Can I rename Boss?

Yes. Rename it in Settings > Bots like any bot. It stays primary because the Hub stores a
primary flag, not the name, and the other bots learn the new name on their next run. You
cannot delete the primary bot or move the flag in the app today.

## A bot said it can't change a setting. Why?

It is not the primary bot. Ask Boss, or open Settings. A non-primary bot cannot change bots,
brains, devices, providers or other Hub settings, by design.

## Why does a bot ask for approval?

Once a run has read untrusted content (a web page, a file, a command's output, memory, an
ordinary wiki page), its writes and commands are judged, and a risky one asks you. The Hub's
own `bokybot-*` pages are trusted and do not count. You can approve once, deny, or allow it
for that device. The exact command or path is on the card. See
[[bokybot-approvals-and-sandboxes]].

## Why is a wiki page read-only?

It is one of the Hub's own `bokybot-*` pages. They ship with the app, are trusted, and are
updated by developers; a bot cannot write or shadow them. Ordinary pages are editable in the
Wiki tab (the book button beside Routines and the gear). See [[bokybot-memory-and-wiki]].

## Where did USER.md and MEMORY.md go?

They moved into the wiki. On the first start after the update, each person's USER.md notes
became an "About <name>" page in the `People` folder, and each bot's MEMORY.md notes became
"<bot name> notes" in `Reference/Bot notes`; a shared bot's notes went to its owner's wiki.
Notes still waiting for approval are on the same page under **Not yet approved**. Settings >
Memory no longer has the editors, and bots keep what they learn in the wiki from now on,
looking there first. See [[bokybot-memory-and-wiki]].

## How do bots know how BokyBot works?

Every bot that has the wiki or memory tools is told to check them before its training or the
web. Questions about BokyBot are answered from the `bokybot-*` pages you are reading, which
the Hub ships to every user. A developer updates them in the same change that alters what a
user sees.

## Which brains can I use?

API providers (OpenAI-compatible, Anthropic, Gemini) with your own key, or harness brains
(Claude Code, Codex, Grok, OpenCode, Command Code) where the Hub has them turned on. OpenCode
also has free models. Subscription-only accounts are the owner's own and are not shared with
family members. See [[bokybot-subscriptions-and-usage]].

## Why is a usage bar empty?

That subscription is off, signed out, or the provider exposes no usage for it. Turn it on and
sign in under Settings > Brains, then refresh.

## How do I add a device?

Settings > Devices has this Hub's Linux and Windows install commands, downloads and the
manual `bokybot-node login --hub <url>` line. Approve the login in a signed-in browser. See
[[bokybot-devices-and-remote-agent]].

## Can I use Telegram, Discord or WhatsApp?

No. BokyBot deliberately has no external messaging gateways: you chat with bots in the
Android app and the Hub's web UI.

## Is there a desktop or iOS app?

The desktop app is planned. Apple platforms are paused, so there is no iOS app, macOS app or
macOS node; the web UI still runs in Safari but is not a tested target. The Android app is in
progress. See [[bokybot-android-app]].

## How do I update BokyBot?

Re-run the Hub installer from your checkout; it keeps your settings and data. Once signed
releases are published, the installer verifies the signed manifest and the image digest, and
`--auto-update on` can check daily. The Hub also serves the node binaries from its `/install/`
route, so a device can install or replace its node there.

## How do I back up?

Back up the Hub's data directory (the `hub-data` volume in the Docker install) and
`deploy/.env`. The wiki is ordinary markdown files in that data directory, and that is where
what the bots know about you and your systems lives now. Conversations and searchable chat
history live in the Hub's SQLite database.

## What are Tasks?

**Tasks** is a focused background execution view ("mini T3 Code") where the Hub owner can watch
long-running or scheduled bot work happen asynchronously in dedicated threads without tying up the
main chat:

- When a task might take more than ~10 seconds (like configuring a server or auditing a codebase), a
  bot can quietly call `task_spawn` to start a background task in its own thread so you can keep
  chatting uninterrupted on the main thread.
- Tasks are organized into **Working** and **Settled** lists, alongside due/recurring **Routines**
  and one-off **Scheduled** tasks.
- Ask your bot to stop a task, even if it is waiting for approval. The bot can use `task_cancel`
  to stop the run, cancel pending approvals and check-ins, and discard queued follow-ups.
  Marking the task **Settled** also stops its work. A bot settling its own task can finish its reply.
- The other task tools are `task_spawn`, `task_list`, `task_inspect`, `task_steer`, `task_handoff`, `task_checkin` and `task_settle`.
  Tasks are owner-only. Shared bots and member accounts cannot read or modify them.

## How do I steer, hand off, or control background swarms?

- Open any task in the **Tasks** tab to watch live trace steps and tool calls, approve or answer
  secret prompts, steer the run mid-flight with a follow-up message, or mark a task **Settled** once
  finished.
- You (or a bot via `task_handoff`) can hand off a task thread to another active bot at any time —
  the receiving bot inherits the full conversation history cleanly under a context divider.
- Each brain in **Settings → Brains** also has an **Allow swarm** toggle. When enabled, background
  tasks running on that brain can spawn multiple parallel workers; when disabled, background tasks
  spawn at most one focused subagent.

## A bot cannot see my device. Why?

The device may be offline, not ticked for that bot, or owned by someone else without sharing.
Settings > Devices shows the online state and which bots may reach it. A bot that cannot reach
a device can forward the request to one that can, when it has `order`.

## Related

- [[bokybot-overview]]
- [[bokybot-chat]]
- [[bokybot-boss]]
- [[bokybot-memory-and-wiki]]
