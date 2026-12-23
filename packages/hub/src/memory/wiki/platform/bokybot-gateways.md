---
title: "Messaging Gateways"
summary: "Connect each bot directly to Telegram, Discord, Slack, WhatsApp, Matrix, or ntfy with outbound-only connections, fail-closed allowlists, and inline approvals"
updated: "2026-12-23"
sources: []
---
# Messaging Gateways

**Messaging Gateways** let you talk to any of your BokyBots straight from **Telegram**,
**Discord**, **Slack**, **WhatsApp**, **Matrix**, or **ntfy**. Every gateway runs outbound-only
from the Hub (using long-polling or WebSockets), so you do not need to open firewall ports or
expose a public webhook URL.

You can manage gateways per bot under **Settings → Bots → \<bot\> → Messaging Gateways**, or see
every bot's gateways in one list under **Settings → Connectors → Messaging Gateways**.

## Supported platforms

- **Telegram**: Create a bot with `@BotFather`, paste the Bot Token, and click **Create & Connect**.
  Supports direct messages, groups, supergroups, forum topics, photos, files, voice notes, and
  inline **Approve / Deny** buttons.
- **Discord**: Create a bot in the Discord Developer Portal with **Message Content Intent**
  enabled, paste its Bot Token, and connect over Discord Gateway v10. Supports DMs, channels,
  threads, attachments, and interactive **Approve / Deny** buttons.
- **Slack**: Enable **Socket Mode** on your Slack app and paste both the App-Level Token
  (`xapp-…`) and Bot Token (`xoxb-…`). Supports DMs, channels, threads, files, and Block Kit
  approval buttons.
- **WhatsApp**: No API token required. Click **Create & Generate QR**, then scan the live QR
  code from **WhatsApp → Settings → Linked Devices → Link a Device** on your phone. Your linked
  Signal Protocol keys are encrypted in your [[bokybot-vault]] with a per-gateway key. You can
  enter bare phone numbers (such as `+15551234567`, which normalize to
  `15551234567@s.whatsapp.net`) or full `@s.whatsapp.net` and `@lid` JIDs in allowlists.
- **Matrix**: Enter your Homeserver URL and bot Access Token (long-polling `/_matrix/client/v3/sync`).
  Supports rooms, threads, media, and `approve <code>` / `deny <code>` replies.
- **ntfy**: Enter your ntfy server URL (such as `https://ntfy.sh`), an unguessable inbound topic,
  an outbound topic, and an access token (required with server ACLs). Because ntfy does not
  authenticate per-sender identities, anyone who can publish to the inbound topic is trusted, and
  **remote approvals are disabled for ntfy** — approve actions inside BokyBot instead.

## Fail-closed security and allowlists

Every new gateway starts **fail-closed**:

- **Allowed senders** is empty by default — strangers cannot reach your bot, and their messages
  are never stored or passed to the model.
- **Group chat policy** defaults to **Direct messages only**. When you enable **DMs + Allowed
  groups**, you must explicitly list each allowed group/channel ID, and group triggers default to
  **Only when @mentioned or replied to**. Even inside an allowed group, only people whose sender
  ID is also in **Allowed senders** can invoke the bot.
- **Approver senders** is a separate allowlist controlling who can tap **Approve / Deny** or
  reply `approve <code>` / `deny <code>`. Keep it restricted to your own user IDs when sharing
  groups with others. Remote approvals are disabled for **ntfy** because ntfy does not verify
  sender identities.
- **Recent blocked IDs**: When you send a test message from your phone before adding your ID,
  the rejected attempt's sender/chat ID (without message text) appears under **Recent blocked
  IDs** so you can allow yourself quickly. Granting approver rights from a blocked entry shows an
  inline confirmation displaying the raw immutable sender ID, because display names can be spoofed.

## Tainting, read scopes, and secret protection

- **Telegram (`Allowed senders`)**: Messages from an explicitly allowed Telegram user ID in a DM
  (or a group turn containing only allowed participants) carry the same trust weight as chatting
  directly in the Hub — they are **not** auto-tainted and are not restricted by **Allowed private
  reads**. Keep **Allowed senders** restricted to your own or fully trusted Telegram user IDs.
  Unapproved Telegram user IDs are still rejected fail-closed, reading external content during the
  run (web pages, files, shell output, etc.) still taints the run identically to direct Hub chat,
  and a group turn that includes quoted/replied-to context from a non-allowed participant is still
  tainted and gated by **Allowed private reads**.
- **Other platforms (Discord, Slack, WhatsApp, Matrix, and unauthenticated ntfy)**: Messages are
  treated as **external / tainted** input. Reads of private data (`email`, `calendar`, `memory`,
  `wiki`, `vault`, `files`, `mcp`, `composio`, `repo`, `device`, `chat`) stay blocked unless you
  explicitly check them under **Allowed private reads** for that gateway, or approve the call on
  an approval card.
- Every reply and approval card sent back to any platform is scrubbed for API keys, tokens, PEM
  blocks, and the gateway's own credentials.
- Self-hosted **Matrix** and **ntfy** URLs block private/local network ranges unless the Hub owner
  explicitly enables **Allow private/local network host**.
- **Voice notes & audio attachments:** Inbound voice notes and audio files are stored as inline
  attachments and delivered natively whenever the bot's brain/model supports native audio input
  (skipping Whisper completely). Only brains/models without native audio support fall back to
  the bot's configured **Speech to text** service (see [[bokybot-bots-and-brains]]).

See also [[bokybot-connectors]], [[bokybot-approvals-and-sandboxes]], [[bokybot-vault]], and
[[bokybot-settings]].
