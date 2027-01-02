---
title: "Settings"
summary: "The Settings sections, the overlay they open in, and where each control lives"
updated: "2027-01-02"
sources: []
---
# Settings

The gear at the end of the bots sidebar opens Settings as a large overlay over whatever you
were doing: the bot list and chats stay behind a dimmed backdrop, and your chat is still
there when you close it. Close Settings with the × in its top-right corner, with Escape, or
by clicking outside it; the back button does the same, and walks between top-level screens
without leaving BokyBot. On a phone Settings fills the screen. The sections run down the side
(across the top on a phone). The open section is in the address (`#settings/brains`), so a
refresh or a shared link lands there. Some sections are the Hub owner's only.

## Bots

One card per bot: avatar, name, brain, security and device access. Tap the card to open its
config, collapsed into sections:

- **Instructions and Personality** — what the bot is for, and its voice and tone.
- **Brain** — brain, model, reasoning, backup brain, and background task routing toggles (**Allow subtask models** and **Allow other brains**).
- **Proactive & Follow-ups** — scheduled reminders and optional check-ins.
- **Email** — a Purelymail or AgentMail address for this bot ([[bokybot-email]]).
- **Messaging Gateways** — outbound-only Telegram, Discord, Slack, WhatsApp, Matrix, and ntfy
  bindings with allowlists and inline approvals ([[bokybot-gateways]]).
- **Security & Sharing** — links straight to **Security and Approvals** (where sandbox mode, folder scopes, device access, repository access, and per-device approval modes live) plus bot sharing settings.
- **Tools and Skills** — what the bot may use.
- **Avatar**.

**New bot** is on the left. Your current **Primary** bot (marked with ★ **Primary**) cannot
be deleted or shared; click **Set as primary bot** on any other private bot you own to
transfer the primary role first. Deleting another bot
deletes every chat with it too, for you and every member it is shared with, and asks first.
The Hub owner manages the bots; a member sees the ones shared with them.

## Security and Approvals

Unified hub for account-wide approval mode (**Paranoid**, **Auto**, or **Yolo**), per-bot
sandbox access (**Sandboxed**, **Folders**, or **Full access**), device access, inline
per-`(bot, device)` approval overrides for Full access bots, repository access, and a link to
the configured **Approval brain**. Sandboxed and Folders bots run in Yolo inside their
sandbox automatically (except Hub config changes and `vault_ssh`). See
[[bokybot-approvals-and-sandboxes]].

## Brains

Owner only. Add a brain (a harness sign-in or an API key), see its accounts and status, choose
the Approval brain, test or enable a provider, and manage capabilities. Each brain is one
card in a single column — its logo, its name and a row of labels (subscription or API, Ready
or its problem, Approvals when used for approvals, bots using it) — and tapping the card opens its actions (Rename,
Use for approvals on supported signed-in harnesses, the harness's Enabled/Disabled toggle, Update when one is available,
Sign in or Sign out, Remove; API brains also have Edit and Test), plus the per-brain **Allow swarm** toggle for background tasks. Harnesses are listed like
with like and the API brains last; a card holds its version and install source as one muted
line. Credentials never come back out of the vault. See [[bokybot-bots-and-brains]],
[[bokybot-capabilities]] and [[bokybot-subscriptions-and-usage]].

## Connectors

Your own email account (an address and an app password) and a read-only calendar feed (its
secret iCal address). BokyBot works out the mail servers itself, keeps both in the Secret
Vault, and lets you turn each on for a bot in that bot's Tools. A shared bot never uses your
accounts. An optional **Lots of apps (via Composio)** tile adds a thousand apps at once
through a third party that holds their sign-ins; everything it does asks first unless you
mark a tool as a read. See [[bokybot-connectors]]. You can also view and manage every bot's
[[bokybot-gateways]] here.

## Memory

"What bots know about you and your systems lives in the Wiki" with an **Open the wiki** button
that goes to the Wiki tab (the book button beside Routines and the gear). Your bots use two
built-in memory layers: the **Knowledge Wiki** (including **Pinned pages** auto-loaded as a
compact hot cache) for curated durable facts, and **Cross-chat history** (`history_search`,
`history_list`, `history_read`, backed by built-in SQLite FTS5) for searching past
conversations. See [[bokybot-memory-and-wiki]].

## Devices

The devices that have joined this Hub, their online state, **Push update to nodes** (which updates online nodes immediately and queues offline self-updatable nodes in SQLite so they automatically pull and apply the update on reconnect), the install panel with this Hub's commands and downloads, the "pair a device" login form and each device's settings: name, online state, revoke and delete (per-bot device access and approval modes live in **Security and Approvals**). The owner also manages folder roots
here. See [[bokybot-devices-and-remote-agent]].

## Registry

Skills and plugins your bots can install from the signed index.

## Secret Vault

API keys, website logins with MFA, passkeys and payment cards your bots can use without seeing
them: search and filter, add, show or edit after confirming it's you, revoke or delete several
at once, and Emergency Purge. Secrets a run found ("Found in chats") are here too. It replaced
the old Safety section. See [[bokybot-vault]].

## My account

Your profile, theme, chat font size, dictation settings, passkeys, two-step verification,
password, email addresses, and this browser's notifications. Opening or replying to a
conversation in a focused window or resolving an approval automatically clears matching browser,
PWA, Desktop, and Android notifications across all of your signed-in devices. Signing out (here
or everywhere) takes effect the moment you click it: the app closes its connection and goes
straight back to the sign-in page, and the browser reloads, so nothing from the signed-in
session is left on screen.

## Users

Owner only (inaccessible to non-admin members). Create new user accounts with an auto-generated
temporary 3-random-word passphrase shown once with a one-click copy button (stored only as a
password hash, never in plaintext). Newly created users — and users whose password the owner
resets to a fresh temporary passphrase — are forced to set a new password on their next sign-in
before they can access any Hub APIs, chats, tools, connectors, wiki, or WebSockets; completing
the password change clears the flag and rotates them onto a fresh session. Resetting a member's
password ends all active sessions, stops running tasks, disconnects paired devices, and includes
an optional toggle to reset two-factor authentication (2FA) if they lost their authenticator app.
The owner can also see each account's role and status (Active, Waiting for first sign-in, or
Disabled), disable or re-enable members, delete non-owner members (removing their account,
personal data, saved files, and active sessions while keeping the immutable audit log intact and
protecting the owner from self-lockout), or share single-use invite links when sharing is enabled.

## Advanced

Owner only. Feature switches, runtime retention settings (`historyRetentionDays` /
`BOKY_HISTORY_RETENTION_DAYS`, defaulting to **180 days** for settled task history,
zero-token tool telemetry, and managed Claude Code `cleanupPeriodDays`), and skills a bot
has drafted (approve, review or reject).

## Settings from chat

Each user's **primary bot** (Boss by default, or any private bot you set as primary in
**Settings > Bots**) can create and change your own bots and settings on your behalf: ask,
for example, "make me a bot for the server" or "remove OpenCode as a usable brain". On the
Hub owner's account, the primary bot can also manage Hub-wide settings; on a member's
account, it is strictly scoped to that member's own bots and personal settings and fails
closed on Hub-wide admin controls. A change that narrows something follows your approval
mode; one that widens power or touches a protected setting shows you an approval card, and
Allow may ask you to confirm it's you. A bot that is not the primary says so and dynamically
names your current primary bot for settings requests.

What never happens through chat: secrets and keys, sign-ins, device pairing, passkeys and the
audit log. Those stay in the screens and in your own hands. A change that widens a bot's or a
device's power asks you first.

## Related

- [[bokybot-tasks]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-updates-and-architecture]]
- [[bokybot-boss]]
- [[bokybot-bots-and-brains]]
- [[bokybot-connectors]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-memory-and-wiki]]
