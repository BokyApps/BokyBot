---
title: "BokyBot overview"
summary: "What BokyBot is, the Hub and nodes, and where to start"
updated: "2026-11-11"
sources: []
---
# BokyBot overview

BokyBot is a personal, family-scale assistant you host yourself: one brain on a server you
own, hands on every device you own, and the same bots on every screen. It is built first for
one household, not as a commercial cloud service.

## The pieces

- **Hub.** The server on your VM or home machine. It holds the agent loop, bots, memory,
  credentials, conversation history, the vault and the web UI. The Hub is the brain.
- **Node.** A small agent process on a device: a laptop, desktop, Steam Deck or the Hub's
  own machine. It runs shell commands, reads and writes files, opens apps, takes screenshots
  and can host MCP servers. Nodes dial out to the Hub over an encrypted WebSocket, so a node
  needs no open port and no port forwarding.
- **Client.** Any UI that talks to the Hub: the web app served by the Hub, the planned
  desktop app and the Android app in progress. A desktop client can also run a node; the
  Android app is a client only.

A bot runs on the Hub. It acts on a device only through tools, and only on devices the user
who owns the run may reach. That is why one bot can work on several machines without feeling
like several bots.

## First steps

1. Install the Hub from a checkout with `sudo sh deploy/install.sh`, or with the signed
   one-liner once a signed release is published. The installer adds the Hub's own machine as
   a device if you want it to.
2. Open the Hub's address and create the admin account. **The first visitor to an unclaimed
   Hub becomes its admin**, so keep a new Hub private until you have set it up.
3. Connect a brain in Settings > Brains: sign in to a supported harness, or add an API key.
4. Add a device under Settings > Devices with the install command shown there, then approve
   its sign-in in the browser.
5. Chat. Four starter bots are already there: Boss, Coder, Researcher and SysAdmin.

## What it can do

- Chat with one or more bots, with the final answer kept clean and the reasoning, tool calls
  and diffs in the trace.
- Ask for files, shell commands, app installs and computer control on your devices.
- Give bots long-term memory, a per-user knowledge wiki and skills.
- Let Boss, on the owner's account, create and change bots and change BokyBot's settings from
  chat (widening changes ask you first).
- Run routines and projects, and use a phone as a client.

BokyBot is pre-1.0 and under active development. These pages describe what is shipped today,
and they say when something is still landing. The task board and the design docs in the
repository are the source of truth for what exists.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-memory-and-wiki]]
- [[bokybot-settings]]
- [[bokybot-faq]]
