---
title: "BokyBot overview"
summary: "What BokyBot is, the Hub, nodes, clients, background tasks, gateways, and where to start"
updated: "2026-12-23"
sources: []
---
# BokyBot overview

BokyBot is a personal, family-scale assistant you host yourself: one brain on a server you
own, hands on every device you own, and the same bots on every screen. It is built first for
one household, not as a commercial cloud service.

## The pieces

- **Hub.** The server on your VM or home machine. It holds the agent loop, bots, background
  task scheduler, knowledge wiki, searchable chat history, credentials, the Secret Vault,
  outbound messaging gateways, and the web UI. The Hub is the brain.
- **Node.** A small agent process on a device: a Linux machine, Windows PC (with native
  System Tray mode), macOS host, or the Hub's own machine. It runs shell commands, reads and
  writes files, opens apps, drives Computer Use (accessibility tree + screenshots + atomic
  GUI batching), and can host MCP servers. Nodes dial out to the Hub over an encrypted
  WebSocket, so a node needs no open port and no port forwarding.
- **Client.** Any UI that talks to the Hub: the responsive web app served by the Hub, the
  unified Android app (live Hub WebView shell + native notifications + 4-level FOSS phone
  device controls), and the planned desktop app.

A bot runs on the Hub. It acts on a device only through tools, and only on devices the user
who owns the run may reach. That is why one bot can work on several machines without feeling
like several bots.

## First steps

1. Install the Hub from a checkout with `sudo sh deploy/install.sh`, or with the signed
   one-liner once a signed release is published. The installer adds the Hub's own machine as
   a device if you want it to.
2. Open the Hub's address and create the admin account. **The first visitor to an unclaimed
   Hub becomes its admin**, so keep a new Hub private until you have set it up.
3. Connect a brain in **Settings > Brains**: sign in to a supported harness, or add an API
   key. Models and reasoning levels are discovered live.
4. Add a device under **Settings > Devices** with the Linux or Windows install command shown
   there, then approve its sign-in in the browser.
5. Chat. Four starter bots are already there: Boss, Coder, Researcher and SysAdmin.

## What it can do

- Chat with one or more bots across main chats, expiring topical chats, group chats, external
  bot bridges, and outbound messaging gateways (Telegram, Discord, Slack, WhatsApp, Matrix,
  ntfy), with the final answer kept clean and reasoning, tool calls, and diffs in the trace.
- Run asynchronous **background tasks** with priority lanes, zero-token check-ins, live
  progress bars, steering, handoffs, stall watchdogs, and automatic Backup Brain failover.
- Work across paired devices for files, shell commands, interactive terminals, desktop boxes,
  browser automation, and Computer Use under unified **Paranoid / Auto / Yolo** approvals.
- Keep durable knowledge in a per-user **Knowledge Wiki** (with auto-loaded **Pinned Pages**)
  plus built-in SQLite FTS5 **Cross-Chat History**.
- Let each user's **primary bot** (**Boss** by default, or any private bot you promote via
  **Set as primary bot**) manage their own bots and settings from chat (Hub-wide admin
  settings stay strictly on the Hub owner's primary bot, and widening changes ask you first).
- Update cleanly via a slim decoupled Hub image with pre-flight migration checks, rollback
  snapshots, and SHA-256-verified node binary releases.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-tasks]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-memory-and-wiki]]
- [[bokybot-updates-and-architecture]]
- [[bokybot-gateways]]
- [[bokybot-android-app]]
- [[bokybot-settings]]
- [[bokybot-faq]]
