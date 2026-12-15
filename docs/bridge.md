# External Bot Bridge

The bridge lets an external program — another bot (GrokBot, Hermes, OpenClaw), a script, an
MCP-capable agent — exchange messages with some of its owner's BokyBots, in both directions.

This document covers the backend and protocol foundation (branch
`feat/external-bot-bridge-core`) and the Web UI (branch `feat/external-bot-bridge-ui`, see
[Settings UI](#settings-ui) below).

## Model

- An **external app** belongs to one user. It has a name, a slug (unique per user), a bearer
  token, an optional webhook (URL + optional HMAC secret), an `enabled` flag, and an
  **allowlist** of the owner's own bots.
- Each (app, bot) pair has one **dedicated thread**: a topical conversation (`kind: "topic"`,
  never expires) titled after the app, created the first time either side sends. The owner sees
  it in BokyBot like any chat; `Conversation.externalApp` = `{ id, name, slug }` marks it.
- The **outbox** (`external_app_outbox`) holds everything the app should receive: `reply`
  (a bot's answer to an app message) and `outbound` (a bot-initiated message). Each item has a
  monotonically increasing `seq` used by `/inbox`, `/events` and acks. Acknowledged items are
  pruned after 7 days, all items after 30 days.

Storage: migration v124 (`external_apps`, `external_app_bots`, `external_app_threads`,
`external_app_outbox`), code in `packages/hub/src/bridge/`.

## Credentials

- Token: `boky_ext_<43 base64url chars>` (32 random bytes), shown **once** on create/rotate.
  Only its SHA-256 (hex) is stored, plus a display prefix; lookup is by digest and compared in
  constant time. Rotating revokes the old token immediately and closes its live SSE streams.
- Webhook secret: 43 base64url chars, shown once, sealed in the Hub vault
  (`webhook_secret_enc` holds a `vlt_…` reference only).
- Requests authenticate with `Authorization: Bearer boky_ext_…` only. No cookies, so no CSRF.
  Unknown or malformed token → 401; disabled app (or disabled owner) → 403.
- `bridge.create`, `bridge.update` and `bridge.rotateToken` are strict step-up methods (they
  create lasting access or send data somewhere new); `bridge.rotateWebhookSecret` is step-up.

## Security decisions

- **Allowlist, both directions, fail closed.** An app can address only allow-listed, live bots
  of its owner. Any other bot — another of the owner's, another user's, archived, unknown — is
  the same 404. A bot can message only enabled apps of its own owner that list it; the tools
  are not even offered otherwise, and each call re-checks.
- **An app's message is not the owner's say-so.** Inbound messages run through the agent
  loop's own `send` as the owner, but flagged `external` (Hub-internal; `chat.send` strips it):
  the run is tainted (`model`) from the start, is never "person typed", never steers a running
  run (a second message while one runs is `409 busy`), gets no own-wiki/own-projects bypass,
  no bot-config exemption, no screen grant and no root judge, and **every non-read call asks
  the owner on a card** whatever the approval mode (YOLO included), never the approval model.
  This propagates into delegations and handoffs.
- **Limitation:** a harness (runtime brain) run's *native* tools follow the harness's own
  approval mode (HA-01); Hub tools it calls still get the rule above.
- **Webhooks are an SSRF channel.** http/https only, no URL credentials; the host is resolved
  once and every address checked (public only, unless the owner sets
  `allowPrivateWebhook`, which admits RFC 1918, CGNAT/Tailscale, ULA and loopback — never
  link-local/metadata); the connection is pinned to the checked addresses, redirects are not
  followed, 10 s timeout, the response body is never read.
- Text is cleaned of invisible characters; `text` ≤ 16 000 chars, `metadata` ≤ 8 KiB JSON
  object, request bodies ≤ ~80 KiB.

## HTTP API (`/api/bridge/v1`)

| Method & path | Purpose |
| --- | --- |
| `GET /bots` | Allow-listed bots: `{ id, name, description, conversationId }` |
| `POST /bots/:bot/messages` | Send `{ text, wait?=true, timeoutMs?=60000 (1000..120000), stream?=false, metadata? }`. `:bot` is the bot id or its exact name (case-insensitive) |
| `GET /bots/:bot/messages?limit=30` | Recent messages of the dedicated thread (`from`: `app` / `owner` / `bot`) |
| `GET /runs/:runId` | A run of this app's threads: `{ status, reply, … }` |
| `GET /inbox?since=0&limit=50&unackedOnly=true` | Outbox items after `since` |
| `POST /inbox/ack` | `{ upToSeq }` or `{ ids: [...] }` |
| `GET /events` | SSE of new outbox items (`event: message`, `id: <seq>`); resume with `Last-Event-ID` or `?since=` (replays unacknowledged items); without either, live only. Heartbeat comment every 25 s |
| `POST /mcp` | MCP server (below) |

`POST /bots/:bot/messages` answers:

- `wait: true` → `200 { ok, status: "completed" | "running" | "failed", conversationId, runId, messageId, reply, error? }` (`running` when `timeoutMs` passed first; follow with `/runs/:runId` or the inbox);
- `wait: false` → `202 { ok, status: "queued", conversationId, runId }`;
- `stream: true` → SSE: `start` `{ conversationId, runId, messageId }`, `delta` `{ text }`…, then `done` (or `error` when the run failed) with the run view.

Every reply is also put in the outbox, pushed to live `/events` streams and, if set, POSTed to
the webhook. Errors are `{ ok: false, error: { code, message } }`.

## Webhook

`POST <webhookUrl>` with `Content-Type: application/json` and:

- `X-BokyBot-Event`: `bot.message` (bot-initiated), `bot.reply` (answer to the app) or `ping` (test);
- `X-BokyBot-Delivery`: the outbox item id (`ebm_…`);
- `X-BokyBot-Timestamp`: Unix seconds;
- `X-BokyBot-Signature`: `sha256=` + hex HMAC-SHA256 of `"<timestamp>.<raw body>"` with the
  webhook secret (only when a secret is set).

Body: `{ event, deliveryId, timestamp, app: { id, slug }, item: { seq, id, direction, bot: { id, name }, conversationId, messageId, text, metadata, createdAt, … } }`.
A 2xx marks the item delivered; anything else is recorded as a failed attempt and the item stays
in the inbox.

## MCP

`POST /api/bridge/v1/mcp`, same bearer token, Streamable HTTP with JSON responses (stateless;
`GET` → 405). Supports `initialize` (protocol `2025-03-26`, server `bokybot-bridge` 1.0.0),
`notifications/initialized` (202), `ping`, `tools/list`, `tools/call` and JSON-RPC batches.
Tools: `list_bots`, `send_message { bot, text, wait?, timeoutMs? }`,
`read_messages { bot, limit? }`, `check_inbox { since?, limit?, ack? }`, `get_run { runId }`.
Results are `{ content: [{ type: "text", text: <JSON> }], isError? }`.

## Bot side

- `external_apps_list` (read): the enabled apps the bot may message.
- `external_app_send { app, text, metadata? }` (write): names the app by slug, name or id;
  writes the message into the dedicated thread, queues it, streams it, and delivers the webhook.
  Returns `{ delivered, mode: "webhook" | "inbox", deliveryId, seq, conversationId, webhookStatus?, error? }`.
- The system prompt lists connected apps when there are any, and in a dedicated thread says
  that the "user" there is the external program.

## Owner RPCs

`bridge.list`, `bridge.create`, `bridge.update`, `bridge.rotateToken`,
`bridge.rotateWebhookSecret`, `bridge.delete`, `bridge.testWebhook` — all scoped to the
caller; another user's app id is `NotFound`, and only the caller's own bots can be linked.

## Settings UI

Settings → Connectors → **External bot apps** (`packages/ui/src/connectors/ExternalAppsPanel.tsx`,
mounted under `ConnectorsSection` in `boot.tsx`; client calls `HubClient.bridge*`).

- **List:** one card per app with name, slug, Active/Disabled switch (`bridge.update { enabled }`),
  pills for the allow-listed bots, token prefix, webhook host (signed/unsigned, local allowed),
  pending outbox count (when > 0) and last seen. Actions: Edit, Test webhook (status + latency or
  error), Rotate token and Rotate secret (each asks first: the old one stops working at once),
  Delete (asks first). While a Quick setup card is open, Add and both Rotate buttons wait, so a
  second secret can't replace one not yet copied. A changed or removed webhook clears its last
  test result.
- **Form:** name, one checkbox per bot the user **owns** (shared bots owned by someone else are
  not offered, since the Hub refuses them), optional webhook URL (validated with
  `BridgeWebhookUrl` before sending), "Allow local / Tailscale webhook URL", and on create "Sign
  webhooks with a secret" (checked by default once a URL is typed); on edit, an unsigned app is
  pointed at Rotate secret. Edit sends only changed fields. A linked bot that is no longer
  offered (archived, not the user's) is dropped on save with a note, since the Hub would refuse
  the whole list; if the bot list can't be read, the allowlist is left untouched.
- **Quick setup card:** after `bridge.create`, `bridge.rotateToken` or
  `bridge.rotateWebhookSecret`, a one-time card with Copy buttons for the bearer token, an MCP
  config (`mcpServers.bokybot-<slug>` → `type: "http"`, `<hub>/api/bridge/v1/mcp`, bearer
  header), a `curl` message test against the first allowed bot (by id), the SSE `curl -N …/events` line,
  and the webhook secret. The secrets live only in that card's React state and are dropped on
  "Done". The Hub origin is derived from the client's WebSocket URL (`wss://` → `https://`,
  keeping any path prefix before `/ws/client`), so the snippets are right inside the phone app
  and behind a reverse proxy too.
- **Step-up:** any `ReauthRequired` opens the shared `Reauth` dialog over the panel (the form
  keeps its input) and the call is retried once after a successful sign-in.
- **Chat badge:** a conversation with `externalApp` gets a "Bridge" badge
  (`chat/ExternalAppBadge.tsx`) in the bot's topic list and the chat header, and "bridge thread
  with <app>" in the row's accessible name and tooltip (the rail too). The client store and cache
  keep `externalApp` as sent (`client-bridge.test.ts`).
