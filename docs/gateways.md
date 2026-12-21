# Per-Bot Messaging Gateways

Per-bot Messaging Gateways let a Hub owner connect individual BokyBots directly to **Telegram**,
**Discord**, **Slack**, **WhatsApp**, **Matrix**, and **ntfy** over 100% **outbound-only**
transports (long-polling or WebSockets). No inbound firewall ports, webhooks, or public Hub URL
are required.

## Supported Platforms & Transports

| Platform | Outbound Transport | Dependencies | Interactive Approvals |
| --- | --- | --- | --- |
| **Telegram** | Bot API `getUpdates` long-polling + REST/multipart | None (built-in `fetch`) | Inline keyboard buttons (`Approve` / `Deny`) |
| **Discord** | Gateway v10 WebSocket + REST v10 | None (built-in `WebSocket`/`fetch`) | Message component buttons |
| **Slack** | Socket Mode WebSocket (`apps.connections.open`) + Web API | None (built-in `WebSocket`/`fetch`) | Block Kit `actions` buttons |
| **WhatsApp** | Multi-Device Noise/WS + WASM Signal Protocol | `baileys@7.2.4` (MIT) + `uqr@0.1.3` (MIT) | Text `approve <code>` / `deny <code>` |
| **Matrix** | Client-Server v3 `/_matrix/client/v3/sync` long-polling | None (built-in `pinnedFetch`) | Text `approve <code>` / `deny <code>` |
| **ntfy** | `/<topic>/json` NDJSON stream + HTTP `POST` | None (built-in `pinnedFetch`) | None (no verified sender identity; approve in BokyBot) |

## Credential Storage & WhatsApp Encryption

- **API/Bot tokens** (`telegram`, `discord`, `slack`, `matrix`, `ntfy`) are write-only on
  `gateway.create`, `gateway.rotateCredentials`, and `gateway.test`. They are sealed directly
  into the Hub **Vault** (`bot_gateways.vault_ref`), with only a short masked hint (`authHint`,
  e.g. `••••9a1f`) exposed to clients.
- **WhatsApp Signal keys** use envelope encryption rooted in the Hub Vault: a per-gateway
  256-bit DEK is sealed in Vault (`gateway_whatsapp_dek`), and every Signal record in
  `bot_gateway_auth_state` is encrypted with AES-256-GCM + per-record AAD.
- **Cryptographic shred:** `gateway.clearCredentials` and `gateway.delete` immediately delete
  the Vault entry / DEK and purge all `bot_gateway_auth_state` rows.

## Security Model

1. **Fail-closed allowlists (zero stranger execution):**
   - New bindings default to `chatMode: "dm_only"`, `groupTriggerMode: "mention_or_reply"`,
     `allowedSenders: []`, `approverSenders: []`, `allowedGroups: []`, and `readScopes: []`.
   - Wildcard `"*"` is rejected by schema validation.
   - In `allowed_groups` mode, both the group chat ID (`allowedGroups`) **and** the sender's user
     ID (`allowedSenders`) must match before any run starts.
   - **WhatsApp phone normalization & LIDs:** In the UI allowlist editor, bare phone digits
     (matching `/^\+?[1-9]\d{5,19}$/`, such as `+15551234567`) normalize to
     `15551234567@s.whatsapp.net` automatically, while full `@s.whatsapp.net` and `@lid` JIDs are
     accepted as-is. Because Baileys v7 may deliver `@lid` addressing alongside phone-number JIDs
     (`remoteJidAlt` / `participantAlt`), both PN and LID identities should be kept in mind when
     configuring allowlists.
   - **ntfy single-identity security:** Standard ntfy message JSON does not include an
     authenticated per-sender identity, so anyone who can publish to the inbound topic is trusted.
     Always use an unguessable random topic name or enforce server-side ACLs with an access token.
     **Remote approvals are disabled for ntfy** — approve actions inside BokyBot instead.
2. **Recent blocked IDs without execution:**
   - Rejected attempts record only sender/chat IDs, display labels, chat kind, reason, and
     attempt count in `bot_gateway_blocked` (capped at 25 rows, rate-limited per sender/chat).
   - Blocked message text and attachments are never stored, downloaded, or sent to the model.
3. **Trust, tainting, and read-scope isolation:**
   - **Approved Telegram user IDs (`allowedSenders`):** Messages from an explicitly allowed
     Telegram user ID in a DM (or in an allowed group with no context from non-allowed
     participants) carry the same direct-Hub trust weight as chatting directly in the Hub — they
     start untainted without external read-scope restrictions. Reading external content during the
     run (web pages, files, shell output, etc.) still taints the run identically to direct Hub
     chat, and unapproved Telegram user IDs remain blocked fail-closed.
   - **Telegram group context from non-allowed participants:** If an allowed Telegram sender in a
     group chat includes quoted/replied-to or recent context from a non-allowed participant, that
     turn falls back to `external: true` with `externalReadScopes`, runs tainted
     (`taintSources: ["model"]`), and fences the untrusted content in `fenceUntrusted("model", ...)`.
   - **Other platforms (including unauthenticated `ntfy`):** Inbound turns on Discord, Slack,
     WhatsApp, Matrix, and ntfy execute through `agent.send(..., { external: true, externalReadScopes })`,
     always start `tainted: true` (`taintSources: ["model"]`, plus `"file"` on media), never steer
     active owner runs, fence inbound text in `fenceUntrusted("model", ...)`, and deny private
     reads outside `readScopes` unless approved.
4. **Outbound secret scrubbing:**
   - Every outbound message, approval prompt, card update, and error string passes through
     `scrubGatewayOutbound` (`scrubValues`, `scrubCredentials`, platform token patterns, and
     `detectSecrets`) before reaching any adapter.
5. **4-wall approval verification:**
   - Interactive approval callbacks carry `boky_apr:<approvalId>:<callbackMac>` (HMAC-SHA256
     over `gatewayId`, `approvalId`, and `argsHash`); text approvals match an active 6-char
     Crockford Base32 `short_code`.
   - `event.senderId` must belong to `approverSenders` (separate from `allowedSenders`), match
     the binding/chat ownership, pass constant-time MAC/short-code + expiry checks, and always
     resolve with `scope: "once"`.
6. **SSRF & media hygiene:**
   - Telegram/Discord/Slack media downloads enforce strict platform CDN host allowlists,
     `redirect: "manual"`, max 5 attachments per message, and a 20 MB streaming byte cap.
   - Matrix and ntfy validate target URLs via `resolveHost` + `egressPolicy` + `pinnedFetch`;
     private/RFC 1918/Tailscale hosts are blocked unless the Hub owner sets `allowPrivateHost`.

## Protocol RPCs, Events & HTTP Routes

- **RPCs (`ClientToHub`):** `gateway.list`, `gateway.create`, `gateway.update`,
  `gateway.rotateCredentials`, `gateway.clearCredentials`, `gateway.delete`, `gateway.test`,
  `gateway.connect`, `gateway.disconnect`, `gateway.qr`, `gateway.blocked.list`,
  `gateway.blocked.clear`.
- **Live events (`HubToClient`):** `gateway.changed`, `gateway.deleted`.
- **Session-authenticated HTTP routes:** `GET /api/gateways/:id/qr.svg`,
  `GET /api/gateways/:id/status`.
- **Bot tools:** `bot_gateways_list` (read), `bot_gateway_send` (write + egress, allowlisted
  chats only).

## Container Build Notes (`deploy/Dockerfile`)

`baileys-core@0.6.1` loads `simd.wasm` / `nosimd.wasm` relative to `import.meta.url` at runtime.
Because Bun's isolated workspace linker does not hoist transitive dependencies directly under
`/app/node_modules/baileys-core`, `deploy/Dockerfile` resolves `baileys-core` through `baileys`
via `Bun.resolveSync` in the `build` stage and copies both `dist/wasm` and
`THIRD_PARTY_LICENSES.md` into `/app/wasm`. The `runtime` stage copies `/app/wasm` alongside
`/app/hub.js` with zero `node_modules` in `runtime`.
