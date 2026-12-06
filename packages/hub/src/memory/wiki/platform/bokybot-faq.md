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

On your Hub: SQLite (conversations, long-term memory and the old profile notes kept for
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
what the bots know about you and your systems lives now. Long-term memory lives in the Hub's
SQLite database.

## What is Project Mode?

The Hub owner's Kanban: a project's goal is planned into cards on a five-column board
(Blocked, Ready, In Progress, For Review, Complete), you approve the plan, and the cards are
worked while you watch. Start one from a chat's Start project card or with **+ New Project**
on the Projects screen. Members cannot start or steer projects in V1. A project runs either on
your **dev team of models** (tiers plus an orchestrator) or on a **team of your bots**.

## What is a Bot Board?

A project in Bot Board mode needs no workspace: no Docker, no git repo. Your bots plan the goal
into cards and each card produces a written **deliverable** you can read, copy, accept and
export (Markdown or JSON). A Git Workspace (the sandbox) or a Device Folder can also be worked
by bots, for code.

## How do bots work together on a project?

- **Planning Bot** breaks the goal into cards: title, description, done-when line,
  dependencies, specialty tags and a suggested bot. Re-plan adds or revises cards without
  touching started work. Every planned card waits for your approval before it runs.
- **Project Lead Bot** acts only when you ask it ("Ask Lead" on the board). It can read the
  board, assign cards to bots, add or split cards (which wait for your approval) and ask you a
  question. It never skips your approval or a review.
- **Worker Bots** work the cards with their own brain (API or harness) and persona. Leave the
  roster empty to let every eligible bot take cards. Harness-brain bots run inside an
  isolated read-only rules directory using only the project's scoped Hub tools.
- **Subagents**: a worker may hand a sub-task to a helper (`subagent`, one level deep, inside
  the card's limits). The board shows how many are working; the card detail lists them.
- Work is reviewed by a bot on a **different model** than the one that did it. When there is
  none, the card waits for you to accept it.

## How does a card find the right bot?

Each bot has owner-set **Description**, **Specialties** (tags like `research`, `writing`,
`coding`, `testing`) and **Project role** (Worker, Lead, Planner, Reviewer) under Bots >
the bot > Projects. The Hub first keeps only bots that can work the card right now, then scores
them on specialty and tag overlap, fit, the planner's suggestion and earlier failures, with
current load as the tie-break. You can always assign or pin a bot yourself from the card. Only
you can change a bot's specialties and role; a bot can't rewrite them.

## What can I do with a card?

Open it to see the deliverable, the diff, the subagents and the planner, lead, reviewer and
your own notes. Drag a card between Blocked and Ready (or use Park / Unpark) to hold it back
or release it. Accept a For Review card, edit or delete a card that has never started, and
assign or pin its bot.

## A bot cannot see my device. Why?

The device may be offline, not ticked for that bot, or owned by someone else without sharing.
Settings > Devices shows the online state and which bots may reach it. A bot that cannot reach
a device can forward the request to one that can, when it has `order`.

## Related

- [[bokybot-overview]]
- [[bokybot-chat]]
- [[bokybot-boss]]
- [[bokybot-memory-and-wiki]]
