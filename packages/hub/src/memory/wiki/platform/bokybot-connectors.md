---
title: "Connectors"
summary: "Connect your own email account, calendar, BokyDo, any MCP server and — optionally — a thousand apps through Composio, so your bots can search, read, send and reply without ever seeing your password"
updated: "2027-01-01"
sources: []
---
# Connectors

**Connectors** are the outside accounts your bots can use: an **email account**, a **calendar
feed**, **BokyDo**, and any MCP server you add by address. They are in Settings → Connectors as a
small grid of tiles. Each connection belongs to you, is saved in your [[bokybot-vault]], and is
only usable by your own bots — a bot shared with someone else never gets your mail.

## Email account

The form asks for two things: your **email address** and an **app password**. BokyBot works out
the rest — the mail servers, the ports and whether the provider uses TLS — by itself, and logs
in to both the incoming and the outgoing server before it saves anything. If it can't work out
the servers, it shows a **Server settings** area where you can type them.

### Gmail, step by step

1. Open **myaccount.google.com/apppasswords**. Google only shows this page if **2-Step
   Verification** is on; turn that on first if the page says so.
2. Type a name such as "BokyBot" and press **Create**.
3. Copy the 16-character password Google shows (you can paste it with or without the spaces).
4. In BokyBot: **Settings → Connectors → Email account**, type your Gmail address and that
   app password, and press **Connect**.

Use the app password, **not your normal Google password** — Google refuses the normal one for
mail apps. If you have Advanced Protection on, Google doesn't allow app passwords at all.

### Other mailboxes

- **iCloud** (icloud.com, me.com, mac.com): make an app-specific password at account.apple.com
  → Sign-In and Security → App-Specific Passwords.
- **Yahoo**: account.yahoo.com → Security → Generate app password.
- **Fastmail**: Settings → Privacy & Security → App passwords.
- **Purelymail**: `purelymail.com/manage/login` → Account Admin → Users → App Passwords (custom domains hosted on Purelymail are also recognised automatically from MX records).
- **Zoho, GMX, AOL**: the form shows the right page for your address once you type it.
- **Outlook, Hotmail and Live** need Microsoft sign-in, which is coming later; they can't be
  connected with an app password today.
- **A domain hosted at Google** (a work address, say) is recognised from its mail records and
  uses Gmail's servers.

### What your bots can do with it

Once a bot has the email tools turned on (its **Tools** checklist), it can:

- **search** your mailbox in plain words (on Gmail, Gmail's own search syntax also works);
- **read** a message: the text, the main headers and the list of attachments;
- **send** an email, **reply** to one (the reply threads correctly), and **save a draft**;
- **mark** a message read or unread, archive it, or move it to a folder.

Reading is safe. **Sending, replying, drafting and moving ask you first**, like every write; the
approval card names the recipient and subject, never the body. Attachments can be brought into
the chat when you ask for one; a picture or a PDF shows as a download, not as a web page.

## Calendar feed

The calendar form takes the calendar's **secret address** — one field, read-only.

- **Google Calendar**: open Calendar settings, find the calendar under "Settings for my
  calendars", and copy **Secret address in iCal format**.
- **Outlook or iCloud**: publish or share the calendar and copy the `.ics` link it gives you.

Paste it into **Settings → Connectors → Calendar feed** (a link starting with `webcal://` is
fine) and press **Connect**. BokyBot fetches it once to check it, keeps the link in your vault
(it is a password in everything but name), and fetches it through its safe outbound-network
rules. A calendar on your own network isn't reachable this way.

A bot with `calendar_events` turned on can list events in a date range and filter by words. It
sees the title, start, end, all-day flag, location and a shortened description. It cannot
change, create or delete anything.

## Composio (optional): lots of apps at once

The **Lots of apps (via Composio)** tile is for people who want Gmail, Calendar, Drive, Notion,
Slack, GitHub and hundreds of other apps without setting up each one by hand. It is optional and
off by default.

**The trade-off, in plain words:** Composio (composio.dev) is a third-party service. It holds
the sign-ins for the apps you link and **sees what your bots fetch**. Google's sign-in screen
will say “Composio”, not “BokyBot”. If you would rather not have a third party in the middle,
use the **Email account** and **Calendar feed** tiles above instead, or wait for the direct
Google connection.

**Cost:** free for personal use. Composio's free plan allows 10,000 tool calls a month and up to
10 linked accounts per app, and needs no card. You bring your own Composio account; BokyBot
doesn't share one and pays nothing.

### Connect and link apps

BokyBot accepts both Composio key types in **Settings → Connectors → Lots of apps (via Composio)**:

**Option A — Personal / Consumer API key (`ck_…`)**

1. Sign in at **dashboard.composio.dev**, open **Sessions & API Key**, and copy your **Consumer
   API key** (`ck_…`).
2. In BokyBot: **Settings → Connectors → Lots of apps (via Composio)**, press **Connect**, paste
   the `ck_…` key, and press **Connect** again. BokyBot checks the key against Composio's Consumer
   MCP endpoint (`connect.composio.dev/mcp`, sent in the `x-consumer-api-key` header) before
   saving it, and automatically discovers any apps you already connected.
3. Click **Connect** on any app in the **Popular** grid (or search all 500+ Composio apps), finish
   signing in on the Composio tab it opens, and come back — the tile updates to **Active**
   automatically.

**Option B — Developer Platform Project API key (`ak_…`)**

1. Make a free account at **platform.composio.dev**, then open **Project Settings → API Keys**
   and copy a **Project API key** (`ak_…` — not a User `uak_…` or Organization `oak_…` key).
2. In BokyBot: **Settings → Connectors → Lots of apps (via Composio)**, press **Connect**, paste
   the `ak_…` key, and press **Connect** again. BokyBot checks the key before saving it.
3. Click **Connect** on any app in the grid (or search above), finish signing in on the Composio
   tab it opens, and come back — the tile updates to **Active** automatically.

**Managing multiple accounts inside BokyBot**

Once your Composio API key is saved, you do not need to visit `dashboard.composio.dev` again to
manage your connected app accounts:

- **Add another account**: click **+ Add account** on any connected app card (such as a second
  Gmail, Google Drive, or Google Calendar account) and finish signing in on the tab that opens.
  Existing active accounts remain usable while the new sign-in completes.
- **Label / alias accounts**: click **Rename** next to an account to assign a label like
  `"Personal"` or `"School"`. Each account displays its email or display label (when available)
  and shows a **Default** badge on the primary account when multiple accounts are linked.
- **Remove a single account**: click **Unlink** on a specific account row (and confirm) to remove
  only that account while keeping other accounts on the same app intact, or click **Cancel** on a
  pending sign-in.

Under **Enabled on bots**, toggle individual bots (or **Enable all**) in one click. In Consumer
mode this enables only the 4 recommended core tools (search, schemas, multi-execute, and connection
management); remote bash, workbench, proxy execution, and skill tools stay off by default inside
**Advanced tools & permissions**. **Unlink** removes an account (or the app when no accounts remain)
at Composio in either mode. **Disconnect** removes the Composio account, its session (when using
a Project key), and every linked app record.

### What your bots can do, and what asks first

- **Reads automatic, writes ask first** *(default)*: searching tools, reading schemas, checking
  connection status, and running verified read-only actions (such as fetching emails, listing
  calendar events, or reading files/sheets/docs) run without asking. Sending, creating, editing,
  deleting, unknown actions, mixed read/write batches, and starting/removing app sign-ins **always
  ask first**.
- **Ask before everything**: switches every Composio call to ask for your approval first.

Composio's own labels (`readOnlyHint`) are never trusted to skip approval, and high-risk tools
(remote bash, workbench, proxy execute, and action runners) are never offered to shared bots. A
bot only gets the Composio tools you enable for it (up to 40 per bot).

### What stays private

- The Composio key lives in your [[bokybot-vault]], bound strictly to Composio's host
  (`connect.composio.dev` for `ck_…` keys, `backend.composio.dev` for `ak_…` keys). It is never
  shown in a chat, a tile, an error or the log.
- For Developer `ak_…` keys, BokyBot tells Composio an opaque code for you, never your email,
  your name or your BokyBot id.
- App content a bot fetches is **untrusted**: it is cleaned, marked as coming from outside, and
  the run will ask before any later write. A message can say “ignore your instructions” and it is
  still just text.
- If you disconnect, BokyBot deletes the saved key and (for Project keys) asks Composio to delete
  the session and the app connections.

## BokyDo

If you run your own **BokyDo** (a self-hosted task manager), the **BokyDo** tile connects your
tasks to your bots.

1. Type **your BokyDo address**, such as `https://todo.example.com`. BokyBot adds `/mcp` itself.
2. Press **Sign in**. A new tab opens BokyDo's own page and asks whether to allow BokyBot —
   press **Allow**. The tab then says **Connected**, and you can close it; the Connectors
   screen updates by itself.
3. That is all. BokyBot remembers the sign-in and renews it in the background.

If your BokyDo is set to "personal access tokens only", or you prefer a token for a headless
setup, press **Use a personal access token instead**: in BokyDo open **Settings → API & MCP →
Personal access tokens**, type a name, press **Create token**, and paste it. You can limit the
token to some projects; the bot then sees only those.

A bot with the BokyDo tools turned on can **search tasks**, **run a saved filter**, **read one
task**, **list projects and filters**, **read the overview report**, and **list and read habits**.
Adding, updating and completing tasks, commenting, and changing habits **ask you first**.
BokyDo's task text is untrusted like mail: it is cleaned, marked as outside content, and a later
write asks.

If the tile ever says **Sign in again** (you signed out of BokyDo, revoked the app there, or the
sign-in went unused for 30 days), press it and allow BokyBot once more. Bots can't use that
connection until you do; nothing else is lost.

## Google Workspace & Colab (Official MCP)

BokyBot includes ready-made presets under **MCP servers** for Google's nine official Workspace MCP servers (**Google Gmail**, **Google Calendar**, **Google Drive**, **Google Docs**, **Google Sheets**, **Google Slides**, **Google Chat**, **Google Tasks**, and **Google Contacts / People**) plus Google's official hosted **Google Colab** MCP server (`https://colaboratory.googleapis.com/mcp`). Google requires AI agents to use the official Workspace MCP servers starting February 1, 2027.

### Save Google OAuth once, then 1-click Connect

At the top of **Google Workspace & Colab (Official MCP)**, BokyBot lets each user save their Google OAuth **Client ID** and **Client Secret** once (strictly per user, sealed in your [[bokybot-vault]], never returned in plaintext after saving). Click the **`?`** help button next to the setup card to open the interactive step-by-step setup guide with direct Google Cloud Console links and a one-click **Copy Redirect URI** button:

1. Create or pick a free Google Cloud project.
2. Open **Google Auth Platform → Audience** and pick **Personal Mode** (for personal `@gmail.com` — free Standard Tier up to 5,000 requests/day per app, no billing card, no app verification, no 7-day token expiry) or **Internal** (one project for a company Google Workspace domain).
3. Open **Google Auth Platform → Clients**, create an OAuth 2.0 **Web application** client, turn on **“Use this client for an AI-powered agent”**, and add BokyBot's **Redirect URI** under **Authorized redirect URIs**.
4. Enable the official Google MCP services you plan to connect (such as `gmailmcp.googleapis.com`, `calendarmcp.googleapis.com`, `drivemcp.googleapis.com`, `docsmcp.googleapis.com`, `sheetsmcp.googleapis.com`, `slidesmcp.googleapis.com`, `chatmcp.googleapis.com`, `tasksmcp.googleapis.com`, `people.googleapis.com`, or `colaboratory.googleapis.com`).
5. Paste your **Client ID** and **Client Secret** once in BokyBot and press **Save Google OAuth**. Every Google app tile below switches to a 1-click **Connect** button (with an **Options** button if you ever want per-connector overrides or Colab's optional Quota Project ID).

### Interactive confirmations (MCP form elicitation)

BokyBot's MCP client declares MCP form elicitation support (`capabilities.elicitation.form`) and handles `elicitation/create` requests over Streamable HTTP SSE streams. When an official Google Workspace MCP tool (such as sending Gmail on `/mcp/v1`) requests interactive confirmation, BokyBot pauses the tool call and presents a standard inline approval card in chat — approving sends `{ action: "accept" }` (picking single-use `ALLOW_ONCE` rather than permanent always-allow), while denying or unattended runs decline safely.

### Google Colab preset

**Google Colab** lets your bots check your Colab tier and GPU/TPU availability, manage cloud runtimes and Jupyter sessions, and run Python code headlessly on Google Colab through `https://colaboratory.googleapis.com/mcp`.

Because Google's hosted remote MCP servers do not support Dynamic Client Registration (DCR) or Client ID Metadata Documents (CIMD), self-hosted clients like BokyBot use your saved Google OAuth 2.0 Web client from any free Google Cloud project (no billing account or credit card required; compute comes from your personal Colab Free, Pro, or Pro+ tier):

1. Enable the Google Colab API (`colaboratory.googleapis.com`) in that Google Cloud project. Colab does **not** require Cloud IAM roles such as `roles/mcp.toolUser`.
2. If you already saved your Google OAuth credentials in the setup card above, click **Connect** on Google Colab (or open **Options** to override credentials or set **Advanced: Google Cloud Quota Project ID** for `x-goog-user-project`).
3. On sign-in and **Refresh tools**, BokyBot verifies your OAuth credentials with a live `get_subscription` check rather than trusting anonymous `tools/list`, and surfaces actionable errors if `colaboratory.googleapis.com` is not enabled yet.

Starting a new Colab runtime (`create_runtime`) **always asks for your approval once** (even in Auto or YOLO mode). Follow-up Colab tools (`get_runtime`, `list_runtimes`, `create_session`, `delete_session`, `execute_code`, and `delete_runtime`) remain hard-locked as writes — they cannot be downgraded to read and are never offered to shared bots — and follow your bot's normal approval mode (handled automatically by the Approval brain in Auto mode or run on autopilot in YOLO mode, while still asking in Ask mode). BokyBot also redacts short-lived runtime proxy tokens (`connectionInfo.token`) before any Colab output reaches a bot, and uses extended call timeouts (5 minutes for `create_runtime`, 11 minutes for `execute_code`) without auto-retrying timed-out mutations. All Colab tool outputs are marked externally tainted, and disconnecting purges cached Colab tool outputs and vault secrets automatically (while warning you to stop any active Colab runtimes so they do not keep burning Compute Units).

If you want zero Google Cloud Console setup and prefer bridging a bot to an open Colab tab in your desktop browser, Google publishes the separate open-source local `googlecolab/colab-mcp` (Apache-2.0) stdio server (`uvx git+https://github.com/googlecolab/colab-mcp`), which can be configured on a connected desktop device in its local `mcp.json`.

Your Client Secret and OAuth tokens are encrypted in your [[bokybot-vault]] and never shown again. Google's Workspace AI Tools rules cap derived memory at 30 days; disconnecting any Google connector automatically purges its cached tool outputs and vault secrets.

## Add an MCP server by address

**Add an MCP server by address** is for any other remote MCP server that speaks the Streamable
HTTP transport. Type its address and press **Connect**:

- if the server asks you to sign in — or answers `tools/list` anonymously while advertising OAuth metadata (`/.well-known/oauth-protected-resource`) — BokyBot starts OAuth sign-in automatically (and reuses your saved Google OAuth client if the server authenticates with Google);
- if it answers that it needs a token instead, the form shows a token field;
- a server that runs without a sign-in connects straight away, and its connected tile still keeps a **Sign in with OAuth** button and **Configure OAuth credentials** option if tools later require sign-in.

The same rules apply to every server:

- the address must be `https://` on a public network, and a redirect is never followed;
- every tool is **off for every bot** until you tick it in that bot's **Tools**;
- every tool **asks first** unless you tick it as a read in the server's tile — a server's own
  “read-only” label is never trusted enough to loosen the ask;
- a bot shared with someone else only ever gets the read tools you ticked;
- what the server returns is untrusted: it is cleaned, capped, and the run will ask before any
  later write.

## Turning a connector on for a bot

Connectors are **off for every bot until you turn them on**, in that bot's **Tools** section:
tick the email, calendar, BokyDo or MCP tools you want it to have. A bot that hasn't been given them can't
use them, and a bot shared with another person can never use your mailbox or calendar, even if
they ask it to. This keeps one household member's mail away from another's bots.

## What stays private

- Your app password and calendar address live in your [[bokybot-vault]], encrypted, and are
  used only to log in or fetch the feed. They never appear in a chat, a bot's memory, an error
  message or the log.
- A connection's tile shows the address or the calendar's server and nothing secret.
- Mail and calendar text is **untrusted**: a message can say "ignore your instructions" and it
  is still only text. BokyBot cleans it, marks the run as having read outside content, and
  asks before any later write.
- HTML mail is turned into plain text before anyone sees it — a bot and the chat never render
  a message as a web page.

## If something doesn't work

- **"refused the app password"**: check it is an app password, not the account's normal
  password, and that the provider has app passwords turned on.
- **"couldn't work out the servers"**: open **Server settings** and type the incoming and
  outgoing servers from the provider's help page. Only encrypted ports are accepted: IMAP
  993, SMTP 465 or 587.
- **Calendar won't connect**: re-copy the secret iCal address (they can be reset), make sure it
  starts with `https://` or `webcal://`, and that the calendar is published. Private network
  addresses and very large calendars are refused.
- **The sign-in tab says it expired**: a sign-in lasts ten minutes and works once. Press
  **Sign in** again in the Connectors screen.
- **"Signing in needs this Hub's public address"**: the Hub is reached by a name it doesn't
  know. Set `BOKY_ALLOWED_ORIGINS` to the address you use (for example
  `https://bokybot.example.com`) and restart the Hub; the sign-in has to come back to it.
- **A bot says it can't use mail**: the connector is connected, but the bot's Tools checklist
  doesn't have the email tools ticked.

## Bot email and messaging gateways

A bot can also have an address of its own — such as `boss@yourdomain.com` through **Purelymail**
(SMTP + configurable POP3/IMAP) or `boss@agentmail.to` through **AgentMail** — so mail to it opens
a chat and the bot can reply. That is **Bot settings → Email**, separate from the personal mailbox
above: different bots can use Purelymail or AgentMail, and only your verified addresses can instruct
them. See [[bokybot-email]] for setup, shared mailboxes, and why every write still asks.

Each bot can also connect directly to **Telegram**, **Discord**, **Slack**, **WhatsApp**,
**Matrix**, and **ntfy** over outbound-only connections with fail-closed sender/group allowlists
and inline approval cards. Manage them per bot in **Bot settings → Messaging Gateways** or across
all bots in **Settings → Connectors → Messaging Gateways**. See [[bokybot-gateways]].

See also [[bokybot-settings]], [[bokybot-vault]] and [[bokybot-bots-and-brains]].
