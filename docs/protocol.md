# BokyBot wire protocol (v0)

The contract between the Hub, nodes and clients. The source of truth is the code in
[`packages/protocol`](../packages/protocol/src); this page explains it. If they disagree, the code wins
and this page has a bug.

- **Transport:** WebSocket over TLS. `/ws/node` for nodes, `/ws/client` for clients. Plain `ws://` is only
  for localhost.
- **Framing:** one [JSON-RPC 2.0](https://www.jsonrpc.org/specification) message per text frame. No batches.
- **Version:** `PROTOCOL_VERSION = 0`. Exchanged in `*.hello`. A mismatch fails with `UnsupportedVersion`.
- **Schemas:** zod, in `packages/protocol/src`. TypeScript types are inferred from them.

## Evolving the protocol

The protocol is a contract (TASKS.md rule 3). Changes must be **additive**:

- new optional fields, new methods, new event types, new variants of a discriminated union.
- **Unknown fields are stripped** by every receiver, so an old peer ignores a new field instead of failing.
- **Unknown methods and event types are rejected.** A sender must not use a new method until the
  receiver's version supports it.

Anything else (removing or renaming a field, making one required, tightening a limit) is breaking and
needs its own `protocol!:` PR. Every PR that touches `packages/protocol` gets an Opus review.

## Frames and limits

Every inbound frame goes through two steps before any handler sees it:

1. **`decodeFrame(raw)`** checks, in order:
   - size: at most `LIMITS.frameBytes` (1 MiB) of UTF-8, or `LIMITS.preAuthFrameBytes` (16 KiB) before the
     connection has authenticated, checked **before** `JSON.parse`
   - valid UTF-8 and valid JSON
   - a JSON object (arrays, meaning batches, and scalars are rejected)
   - nesting at most `LIMITS.jsonDepth` (32), checked without recursion
   - no `__proto__` key anywhere (prototype pollution)
   - a well-formed JSON-RPC 2.0 envelope (`jsonrpc: "2.0"`; ids are strings up to 64 chars or
     non-negative integers; `null` ids only on error responses)
2. **`parseInbound(table, frame)`** looks the method up in the receiver's method table (own keys only, so
   `toString` or `__proto__` never resolve), checks it was sent as the right kind (request or
   notification), and validates the params. Validation errors report field paths, never the input values,
   so a mistyped secret is never echoed back.

Senders use `encodeRequest`, `encodeNotification`, `encodeResult` and `encodeError`. They validate
outbound values too, so a bug can't put an invalid or oversized frame on the wire.

Other limits (`LIMITS` in `common.ts`): names 200 chars, bot instructions 32k, a bot's personality 4k, message text 64k, trace
text and tool output 128k (longer output is truncated, with `truncated: true`, and the full output stays
on the Hub), progress chunks 16k and 8 MiB of progress per call, lists 256 items. Everything a node reports
about itself (`DeviceInfo`) is capped at 128 chars per label and 64 items per list, and may not contain
control characters, newlines or Unicode line separators: it's untrusted text that ends up near a prompt.
`DeviceInfo.desktop` (RA-20) is optional: `{ session: "wayland" | "x11" | "windows" | "none", name? }` names the
desktop a signed-in user is running on that device (or `none` when nobody is), so a bot knows whether it can open a
window there and which kind. `name` is `XDG_CURRENT_DESKTOP`'s first item, e.g. `GNOME`.
One image the Hub keeps as an attachment is at most 5 MiB (`LIMITS.attachmentBytes`), sent in 512 KiB
chunks (`attachmentChunkBytes`), and a message, tool result or call carries at most 8 of them
(`MAX_ATTACHMENTS`). A file a bot sends to the chat (OB-31) may state a size up to 1 GiB
(`LIMITS.fileBytes`); the Hub applies its own cap, `BOKY_FILE_MAX_BYTES` (256 MiB by default).

## Errors

Standard JSON-RPC codes plus BokyBot's own (`ErrorCode` in `rpc.ts`):

| Code | Name | When |
|---|---|---|
| -32700 | `ParseError` | not UTF-8 or not JSON |
| -32600 | `InvalidRequest` | bad envelope, batch, too deep, `__proto__`, wrong call kind |
| -32601 | `MethodNotFound` | not in the receiver's table (including the other direction's methods) |
| -32602 | `InvalidParams` | params (or a result) fail the schema |
| -32603 | `Internal` | the receiver failed |
| -32000 | `Unauthenticated` | anything but a pre-auth method before `*.auth` succeeds |
| -32001 | `Forbidden` | authenticated, but not allowed (another user's run, a device you can't access) |
| -32002 | `NotFound` | the entity doesn't exist **or isn't visible to you** (don't leak which) |
| -32003 | `RateLimited` | too many requests |
| -32004 | `PayloadTooLarge` | frame over the limit |
| -32005 | `CursorExpired` | `client.subscribe` cursor is older than the log |
| -32006 | `Conflict` | e.g. a `callId` that's already running |
| -32007 | `UnsupportedVersion` | protocol version mismatch |
| -32008 | `UnknownTool` | the node doesn't have that tool |
| -32009 | `WrongDevice` | a `tool.call` addressed to a different device |
| -32010 | `ReauthRequired` | a step-up change (`STEP_UP_METHODS` in `packages/hub/src/accounts/step-up.ts`, `approval.respond` `always_device`/`screen_session`, sandbox widening/harness activation, `hub.settings.set`, `hub.config.set`) from a session that is no longer live (idle past 3 days, past its 30-day cap, or revoked), or from a connection with no session once the Hub is claimed. An active signed-in session (cookie or Bearer app token) is enough for every step-up change: there is no 10-minute recent-sign-in requirement (removed 2026-12-16). Sign in again and retry; `POST /api/auth/reauth` (or `/api/auth/reauth/passkey`) still works for older clients |

Never reply to a notification, not even with an error. A peer that sends invalid frames repeatedly should
be disconnected.

## Connection lifecycle

Both links follow the same three steps:

```
peer                                  Hub
 │── node.hello / client.hello ──────►│  first frame; version check
 │◄───────────── { nonce, … } ────────│
 │── node.auth / client.auth ────────►│  token (M1), a session (client, H-10), or a device signature (node, H-12)
 │◄──────── { deviceId | user } ──────│  connection is now bound to that identity
 │◄════════ normal traffic ══════════►│
```

- Before auth succeeds, only `PRE_AUTH_METHODS` are accepted (`*.hello`, `*.auth`, `ping`, and for nodes
  `device.register` / `device.poll` / `device.enrollKey` / `device.enroll`). Anything else gets `Unauthenticated` and the connection
  is closed. The Hub also closes connections that don't authenticate promptly. Those three are *only* valid
  before auth.
- **Identity comes from the connection, never from params.** No method a client or node sends has a
  `userId` field. A node's device id is whatever it authenticated as. Fields like `chat.send.deviceId` are
  *hints* the Hub checks against the user's access.
- `nonce` is fresh per connection. Signature auth signs over it, so a captured handshake can't be replayed
  on another connection. Once the Hub has a signing key, the hello result also carries `hubKeyId`; a paired
  node compares it with the key it pinned and stops on a mismatch.
- Either side sends `ping` if it has sent nothing for `heartbeatMs`.

## Hub ↔ Node

What each side may **receive**: `NodeToHub` (the Hub handles these) and `HubToNode` (the node handles these).

| Method | Kind | Direction | Params → Result |
|---|---|---|---|
| `node.hello` | request | node → Hub | `{ protocolVersion, device: DeviceInfo, tools: ToolName[], maxSandboxMode?, features? }` (`features`, ≤32 strings of ≤64, OB-92: feature-gated Hub → node methods the node serves; `terminal.secret` lets the Hub send it) → `{ protocolVersion, hubVersion, nonce, heartbeatMs, maxFrameBytes, hubKeyId? }` |
| `node.auth` | request | node → Hub | `{ method: "token", token }` or `{ method: "device-sig", deviceId, nodeNonce, sig }` → `{ deviceId, userId, deviceName }` |
| `device.register` | request | node → Hub | `{ publicKey, nodeNonce, name, sig }` → `{ userCode, verificationUri, expiresAt, intervalMs, hub: { name, publicKey, keyId } }` |
| `device.poll` | request | node → Hub | `{ proof?: { publicKey, nodeNonce, sig } }` → `{ status: "pending", expiresAt }` \| `{ status: "approved", deviceId, userId, deviceName, certificate }` \| `{ status: "denied" }` \| `{ status: "expired" }` |
| `device.enrollKey` | request | node → Hub | `{}` → `{ hubPublicKey, sealKey, sig }`: this connection's X25519 key, signed with the Hub key over `enrollKeySigningInput` (RA-02) |
| `device.enroll` | request | node → Hub | `{ publicKey, nodeNonce, name, loginName, sealed: { epk, iv, ct }, sig }` → `{ deviceId, userId, deviceName, certificate, hub: { name, publicKey, keyId } }` (RA-02) |
| `tool.call` | request | Hub → node | `{ callId, deviceId, tool, args, risk, issuedAt, expiresAt, timeoutMs, sandbox?, bot?, sig? }` → `{ accepted: true }`. `sandbox` (SB-03): see below. `bot` (N-10): the bot the call belongs to |
| `tool.progress` | notification | node → Hub | `{ callId, chunk, stream: stdout\|stderr\|status, data }` |
| `tool.result` | request | node → Hub | `{ callId, status, output, truncated, exitCode?, error?, durationMs, attachments?, sudo? }` → `{ ok: true }`. OB-95: `sudo: { entered (0–1000), drop?: rejected\|anomaly }` only for a call sent `ToolCallParams.sudo` |
| `attachment.put` | request | node → Hub | `{ callId, chunk, data (base64), last, id?, mediaType?, size?, name? }` → `{ id (att_…), received }` (U-23). One chunk of an image the node wants the Hub to keep for that call; the first chunk (no `id`) says what it is and how big it will be and is the one the Hub mints the id for, later chunks carry that `id`, and the last one (`last: true`) is the one the Hub checks against the declared size. Chunks are at most 512 KiB of bytes each and must arrive in order. The node quotes the `id` in the `tool.result` that references the image; the Hub keeps only ids it holds for that call |
| `mcp.tools` | request | node → Hub | `{ servers: [{ name, tools: [{ name, description, inputSchema }] }] }` → `{ accepted }` (H-45). After auth; replaces the node's last list. All untrusted: the Hub names each tool `mcp_<server>_<tool>` (`mcpToolName`, so none can shadow a built-in), keeps only schemas that pass the built-in checks (object root, ≤32 KiB, compiles, no `device`), fences each description for the model, and makes every one `exec` risk with `egress`. A `tool.call` for one is signed and routed like any other, only to a device that listed it. Server names are `[a-z][a-z0-9]{0,15}`; ≤16 servers, ≤128 tools each. Pinned (SEC-41): the first list from a server is trusted as sent; after that a new tool, or a tool whose listing changed, is withheld (neither offered nor routed) until its owner approves it with `mcp.approve`, and a server set `off` offers nothing |
| `tool.cancel` | request | Hub → node | `{ callId, reason? }` → `{ running }` |
| `takeover.open` | request | node → Hub | `{ callId, reason, host }` → `{ helpId (bhp_…), expiresAt }`: the `browser` tool's `ask_person` needs its owner (RD-01) — the node's own browser only, since RD-06 sends a `desktop: true` ask to `desktophelp.open`. Only for a call the Hub registered as an `ask_person` on this device that is still running; only when the run's user owns the bot (a shared bot's run is Forbidden) and is not a routine. A retry gets the same help back; `expiresAt` is ten minutes out |
| `takeover.frame` | notification | node → Hub | `{ callId, helpId, seq, data (base64 JPEG, ≤ 700 000 chars), width, height }`: one screencast frame, acked on the node's side. Best effort and never stored; the Hub forwards it only to the one subscribed viewer of that help while it is watched |
| `takeover.closed` | request | node → Hub | `{ callId, helpId, outcome: done\|cancel\|expired }` → `{ ok: true }`: the node's page wait ended (Done, Cancel, expiry, a canceled call). Idempotent; the Hub resolves the card |
| `takeover.watch` | request | Hub → node | `{ callId, helpId, viewport: { width (240–1920), height (180–1080) } }` → `{ ok: true }`: the owner opened the live view. The node starts `Page.startScreencast` (JPEG, quality 60) at that size |
| `takeover.unwatch` | request | Hub → node | `{ callId, helpId }` → `{ ok: true }`: the viewer left. The node stops the screencast; the help stays open |
| `takeover.input` | request | Hub → node | `{ callId, helpId, event: TakeoverInput }` → `{ ok: true }`: one pointer, wheel, key or text event from the person. The node validates it again and maps it to CDP `Input.*`; out-of-range points, unknown keys and oversized text are InvalidParams |
| `takeover.finish` | request | Hub → node | `{ callId, helpId, outcome: done\|cancel\|expired }` → `{ ok: true }`: the person handed the page back (`done`), could not help (`cancel`), or the Hub's ten minutes ran out. For `done` the tool returns the page (a fresh screenshot and its rendered text), never what was typed |
| `desktophelp.open` | request | node → Hub | `{ callId, boxId, reason }` → `{ helpId (dhf_…), expiresAt }`: the `desktop` tool's `ask_person` needs its owner (RD-05); RD-06: a `browser` `ask_person` with `desktop: true` sends the same open, on the box its browser is in. Only for a call the Hub registered as an `ask_person` on this device that is still running; only when the run's user owns the bot **and** the device (the desktop routes' rule), and is not a routine. `reason` is one line, capped at the browser card's `MAX_BROWSER_HELP_REASON` with no control characters. A retry gets the same hand-off back; `expiresAt` is ten minutes out |
| `desktophelp.closed` | request | node → Hub | `{ callId, helpId, outcome: done\|cancel\|expired }` → `{ ok: true }`: the node's box wait ended (Done, Cancel, expiry, a canceled call). Idempotent; the Hub resolves the card |
| `terminal.secret` | request | Hub → node | OB-92: `{ op: "probe", session, bot? }` or `{ op: "enter", session, bot?, expect: { pid, startTime, cmdline }, secret (1–16,383) }` → `{ ok: true, sudo: { pid, startTime, cmdline } }` or `{ ok: false, code: no_session\|not_at_sudo_prompt\|unsupported\|delivery_unknown, message }`. Not a tool: the model is never offered it. The node checks, from `/proc` and the PTY's live termios, that the session's foreground is one process named `sudo`, asleep, with real uid the node's and effective uid 0, no children, echo off, and no process outside the session holding the PTY open; `enter` also needs the same pid, start time and cmdline as `expect`, then writes `secret + "\r"` in the same turn, re-reading the foreground group and echo just before and the foreground just after; a write the PTY took only part of, or a foreground that changed as it was typed, is `delivery_unknown` (it may have been typed). A cmdline over 256 arguments or 4,096 characters per argument is refused, never truncated. A same-user process outside the session whose fds can't be listed is a possible reader; `hidepid` is `unsupported`. Sent only to a node whose hello lists it in `features`. Linux with `setsid` only |
| `desktophelp.finish` | request | Hub → node | `{ callId, helpId, outcome: done\|cancel\|expired }` → `{ ok: true }`: the person is done with the box (`done`), could not help (`cancel`), or the Hub's ten minutes ran out. The tool returns one fixed sentence, never anything the person did inside the box |
| `ping` | request | both | `{ t? }` → `{ t }` |

### Owner folder picker (DF-22, DF-31)

The client requests `fs.listDirs { deviceId, path?, showHidden?, root? }` (`path` defaults to `~`,
`showHidden` to false), returning `{ path, parent, entries: [{ name, path }], truncated }`.
Only directories are returned, sorted by name, at most 500 and 512 KiB of entries; no file
names, metadata or contents. `parent` is null at the node user's home. Returned paths are
canonical real paths. Hidden directories require `showHidden: true`.

`fs.mkdir { deviceId, parent, name, root? }` returns `{ path }` and creates one private (0700)
directory without replacing anything. The name is one component (1–255 characters), with
no slash, backslash, `..`, control characters, colon, or trailing dot/space. A single dot
is refused too. The explicit human request approves an `ask` write; a device's `deny`
policy still refuses it. These methods are client actions, never model tools.

Both methods require the device owner's authenticated session, including for a shared
device; another user receives `Forbidden`. The Hub forwards them over the live node
connection with `{ nonce, expiresAt, sig }` added. The signature is Ed25519 over the UTF-8
canonical JSON of `{ domain: "bokybot.folder.v1", method, params, sessionId }`, with `sig`
removed from `params`. Defaults are filled before signing. The node checks its own device
id, the pinned Hub key, connection session, expiry (at most 60 seconds ahead), and a nonce
used once per connection (10,000 requests maximum). Unsigned/bootstrap nodes cannot serve
these methods. The node's local denied tools, maximum risk and sandbox ceiling still apply.

For the built-in Hub device, the owner manages `folderRoots` using `folder.roots.get {}`
and `folder.roots.set { roots: string[] }` (1–32 absolute paths, 4096 characters each).
Both return `{ roots, home, user, unreadable, deviceId? }`; `user` is the Hub's Unix user,
`unreadable` lists roots awaiting OS permission changes, and `deviceId` is present when
the built-in device has started. Setting needs an active signed-in session (step-up) and records one
`folder.root` audit row per added/removed canonical path. Fresh and migrated installations
start with the Hub user's home; restarting preserves the saved list.

On this device, `root` must exactly match a saved root. When omitted, the Hub chooses the
deepest saved root containing the requested path (the first root for `~`). The chosen
root is bound into the signed node request. `~` opens that root, parent navigation stops
there, and both listing and mkdir refuse traversal and realpath/symlink escapes. The
listing adds optional `{ root, rootInfo: { roots, home, user } }` for the switcher. Other
devices retain DF-22's rules and cannot accept a Hub-configured `root`.

Roots are revalidated on save and every request: real directory paths only; no system,
kernel, credential or container data roots, the Hub data directory, or ancestors of
protected locations. The existing home browse boundary remains allowed, with protected
children excluded; selecting a home itself as a bot folder is still refused. An
inaccessible suffix can be saved as pending, with its accessible ancestors resolved;
it cannot be browsed until the complete path passes realpath and permission checks.
`EACCES`/`EPERM` give `PermissionDenied` (-32011), distinct from `NotFound` and
`Forbidden`. On the Hub device, folder errors include `data.rootInfo` so the client can
name the Unix user and offer the other roots even after a permission refusal. No OS
permissions are changed.

The picker is confined to the node user's home, resolved by real path, and the existing
credential/system-directory deny rules. Home itself can be browsed but remains forbidden
as a bot mount. Traversal components and symlinks outside home are refused; an internal
symlink is offered only when its target is an allowed directory. The node's configured
protected paths (including its key and Hub data) stay inaccessible. Open directories are
checked with the existing descriptor/inode checks; Linux directory operations use that
pinned descriptor. Failures use plain `not allowed` / `not found` errors without echoing
paths or OS errors.

A tool call, end to end:

```
Hub                                           node
 │── tool.call {callId, deviceId, …} ────────►│  node checks deviceId == its own, else WrongDevice
 │◄──────────────── { accepted: true } ───────│
 │◄── tool.progress {callId, chunk: 0, …} ────│  best effort, deduped by (callId, chunk)
 │◄── tool.progress {callId, chunk: 1, …} ────│
 │◄── tool.result {callId, status, output} ───│  authoritative; resent until acked
 │──────────────────────── { ok: true } ─────►│
```

- **The node must refuse a `tool.call` whose `deviceId` isn't its own** (`WrongDevice`). This is a second
  check behind the Hub's router. It must also refuse a call that arrives after `expiresAt` (the deadline to
  *start*, allowing ±5 min of clock skew) or reuses a `callId`, so a delayed or replayed call never runs.
  A node that authenticated by device signature also refuses a call whose `sig` is missing or doesn't verify
  (see Pairing and signatures).
- **Confined calls (SB-03, INV-26).** The Hub resolves a run's effective sandbox mode at dispatch, beside the
  router's device check. For `sandboxed` or `scoped` it sends `sandbox: { bot, roots: [{ path, ro }] }` (the
  bot's `scoped` folders on that device; none for `sandboxed`), and a model's `shell` goes out as the node's
  `sandbox` tool with only `command`, `env` and `timeoutMs` (its `cwd` and `shell` have no meaning in the
  container). The node keeps one scratch folder per bot (`~/bokybot-scratch/<bot>`, made 0700 on first use and
  refused if it is a symlink). Under a `sandbox`: the `sandbox` tool mounts that folder, or one inside it, as
  `/work` with `strictCwd` forced; `files_*` resolve `~` and relative paths against it and must stay under it
  or a root (by real path, `rw` needed to write; a root whose real path fails `sandboxPathRefusal` or overlaps
  the node's own files is dropped), and a file is re-checked after it is opened (its real path, then its inode),
  so a symlink swapped in after the check is refused (`path_changed`, `path_outside_sandbox`,
  `path_read_only`). There is no host fallback: a node with no usable Docker (`docker_unavailable`,
  `sandbox_unconfined`) or no `sandbox` tool makes the call fail with `sandbox_unavailable`, which the chat
  shows. The call's audit row records `sandboxMode` (and `sandboxReason` when `host` was taken away).
  `sandbox` is signed: a node that predates it strips it, fails the signature check and refuses the call.
  A `scoped` run's extra folders land in the container at `/mnt/1`, `/mnt/2`, … in the order the Hub
  sent them (`SANDBOX_MOUNT_ROOT`, `sandboxMountTarget`, SB-04); the run prompt names them there, so
  the model knows where a folder is (SB-09).
- **The rest of a confined run (SB-03b).** For a `scoped` run the Hub replaces the model's `mounts` and `cwd`
  with the bot's own folders on that device and a `cwd` in the first read-write one that neither holds nor sits
  inside a read-only one; the node mounts exactly the `sandbox.roots` (never the model's folders) and the
  working directory must be a read-write one of them (`path_read_only`, `path_outside_sandbox`). Only the tools
  in `CONFINABLE_TOOLS` (`sandbox` and `files_*`; `shell` is rewritten to `sandbox`) run confined: the Hub
  refuses any other (`coding_cli`, `browser`, the GUI tools, MCP tools) with `sandbox_confined` before it is
  sent, and the node refuses a confined call for one with `Forbidden`, audited `sandbox_confined`.
  `secret_write_file` in a confined run writes only inside a read-write folder of the bot's own, sent as a
  confined `files_write` (`sandbox_confined` otherwise). The node reports its own `maxSandboxMode`
  (`sandboxed`, `scoped`, `host`; SB-04) in `node.hello`; the Hub caps the run with it before dispatch and
  audits the demotion as `sandboxReason: "node_ceiling"`. Absent, the Hub caps nothing and the node still
  enforces its own floor; a `sandboxed` ceiling refuses a call that names folders or a `cwd` (`sandbox_ceiling`).
- **Whose call it is (N-10).** The Hub names the bot the call belongs to (`bot`), signed with the rest of
  the call, so a node that keeps per-bot state (the browser's profiles) binds it to that bot and two bots
  never share one. The model never names it. Absent: a call that belongs to no bot.
- `tool.result` is a request so the node knows the Hub has it. The node keeps unacknowledged results across
  reconnects and resends them after re-authenticating. The Hub ignores duplicates by `callId` (and acks
  them anyway).
- `tool.cancel` is idempotent and acknowledged (`running: false` if there was nothing to stop). The node
  stops the call and still sends a `tool.result` with status `cancelled` (or `timeout` when it hits
  `timeoutMs`). The Hub drops late progress and results for calls it has already closed.
- `node.hello.tools` lists the built-in tools the node supports, **by name only** (see Tools below).

### Images as attachments (U-23)

A screenshot or any other image a tool produces travels as a typed **reference**, never as text:

```
node                                              Hub
  │── attachment.put {callId, chunk: 0, ──────────►│  mediaType, size and the first chunk;
  │     mediaType, size, data}                     │  the Hub mints att_… and answers it
  │◄──────────────── { id, received } ─────────────│
  │── attachment.put {id, chunk: 1, data, ────────►│  the rest, in order, naming the id
  │     last: true}                                │
  │◄──────────────── { id, received } ─────────────│  the byte count now matches the size
  │── tool.result {callId, attachments: ──────────►│  the result references the id
  │     [{ id, mediaType, size }]}                 │
```

- **The tool saves the file, the result references it.** A node's tool writes the image (the browser tool's
  screenshot already saves one) and uploads it while the call runs; the Hub stores the bytes and hands back
  an unguessable id. A `Message` or `ToolResultStep` then carries `attachments: [{ id, mediaType, size,
  name? }]`, and the client fetches the bytes with `GET /api/attachments/<id>` under its own session.
- **Nothing is scraped out of tool text.** Output stays output: an `Attachment` is a separate typed field, so
  a prompt-injected `data:image/png;base64,…` in a page's text is characters, not an image (INV-06).
- **The Hub only keeps what it finished.** An upload with no matching `tool.result` reference, or whose byte
  count doesn't add up to the declared `size`, is dropped: the reference in a result is validated against what
  was uploaded for that call, on that device, with the same media type and size. An attachment belongs to the
  run's user (INV-03): the connection's device only proves the upload, the call it names decides who may read
  it.
- **The allowlist is closed** (`AttachmentMediaType`): `image/png`, `image/jpeg`, `image/webp`, `image/gif`,
  `audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/webm`, `video/mp4`, `video/webm`. No
  SVG or executable media — the Hub serves exactly the type it validated, with
  `x-content-type-options: nosniff` on top. A node's upload is always one of these.
- **Files a bot sends** (OB-31, the Hub's `send_file` tool) add `application/pdf`, `application/zip` and
  `application/octet-stream`. The label comes from the file's first bytes: a known image, sound or video keeps
  its own type, and anything unrecognised (HTML, SVG and text included) is `application/octet-stream`.
  `GET /api/attachments/<id>` serves every type outside image, audio and video as a download:
  `content-disposition: attachment` with the file's name (quotes and controls replaced, RFC 6266), `nosniff`,
  and the CSP `sandbox; default-src 'none'; frame-ancestors 'none'`. `?download=1` does the same for an image,
  a sound or a video. A client shows such an attachment as a file to download, never inline.

### A person's uploads (OB-47)

The other direction: a file the user attaches to their own chat message.

```
POST /api/uploads?name=<url-encoded file name>
Cookie: boky_session=…        (H-10; the same session as GET /api/attachments)
Origin: http://hub.example    (must be this Hub's page, or a configured origin)
<raw file bytes>
```

- **Auth and CSRF.** The session cookie is the only credential. A missing `Origin`, or one that is neither
  this Hub's own page nor in `BOKY_ALLOWED_ORIGINS`, is `403 { error: "origin" }`; no session is
  `401 { error: "signed_out" }`. Every refusal is `cache-control: no-store`.
- **The body is the file**, with no multipart wrapper. It is read with a hard cap and cancelled past it:
  `BOKY_UPLOAD_MAX_BYTES` (`26214400`, 25 MiB, by default; at most 1 GiB), and an image at
  `LIMITS.attachmentBytes` (5 MiB). A declared `content-length` over a cap is refused before a byte is
  read; a chunked body is cancelled at the cap. Either way: `413 { error: "too_large" }`. An empty body is
  `400 { error: "invalid" }`.
- **The bytes decide the type**, never the `content-type` header (which is only the browser's claim). The
  sniffing is OB-31's: PNG, JPEG, WebP, GIF, MP3, WAV, OGG, WebM, MP4, PDF and zip keep their magic-number
  labels. Valid UTF-8 text and a JSON object or array are `application/octet-stream` on the wire: the Hub
  keeps the finer kind internally for the model, but no client ever meets a media type its enum lacks.
  Everything else is `application/octet-stream` too. An SVG is text here, never an image, and so is an HTML
  page: `GET` serves both as downloads (`content-disposition: attachment`, `nosniff`, sandbox CSP), never
  inline.
- **The name is a label, not a path.** Control characters, `/`, `\` and invisible characters are removed,
  `.` and `..` become `file`, and it is capped at the `UntrustedLabel` limit (128); with no name it is
  `file`. The Hub never uses it as a path on upload: the bytes live under `attachments/<id>`, mode 0600.
- **The answer is an `Attachment`**: `200 { id (att_…), mediaType, size, name }`. It is stored as the
  caller's, **unclaimed**, with a timestamp. A `chat.send` naming it in `attachments` claims it atomically
  with the message insert; it then becomes the user message's `attachments`. Every id must be the caller's
  own and unclaimed — anything else fails the whole send with `NotFound` ("not found"), the same message
  whatever the reason, and claims nothing. An unclaimed upload older than 24 hours is evicted, and the
  per-user count and byte budget are OB-31's.
- **The model sees them in order, by name.** The user turn is the text, then for each attachment a line
  (`Attached image "image-1.png":` or `Attached file "notes.txt":`) and its content:
  - images go as image inputs (API brains on `LlmMessage.images`; Claude Code, Codex and ACP as their own
    image blocks; Codex takes a `data:` URL, never a path). A brain with no image input (Command Code) gets a
    note naming the file;
  - a text or JSON file of at most 100 KB is decoded, stripped of controls, passed through the same
    credential hold and scrub as the user's typed message (H-64, SEC-23) and fenced as untrusted content
    (`source=file`);
  - anything else is a note and nothing more: `Attached file "<name>" (<media type>, <size> bytes): this bot
    can't open this kind of file yet.` The Hub never copies an upload into the bot's workspace — a shared
    bot's members all read that folder, and the copy would spend a second disk budget — so a PDF and the
    like wait for a follow-up card.

  A message that carries an upload taints its run with the existing `file` source (INV-10; a new trust
  source would break deployed clients), and a later API turn keeps its images in history (at most
  `DEFAULT_MAX_IMAGES`, oldest dropped first). A runtime session holds its own history; a new one gets the
  DF-39 hand-off, which names earlier attachments only.


### The GUI helper channel (N-20)

`gui_screenshot`, `gui_mouse`, `gui_keyboard` and `gui_windows` do not touch the screen in the node: a
service has no access to the user's desktop session (S-05). They ask a **per-user helper** that runs in
that session, over a local socket: one request per connection, one line of newline-delimited JSON each way.

| Direction | Line |
|---|---|
| node → helper | `{"id":"…","op":"screenshot"｜"mouse"｜"keyboard"｜"windows", …}\n` |
| helper → node | `{"id":"…","ok":true, …}\n`, or `{"id":"…","ok":false,"error":{"code":"…"}}\n` |

The `id` comes back untouched, or the reply is refused as a bad response. An `ok: true` reply carries the
shape of the operation: a screenshot is `{display?, width, height, png}` (a base64 PNG), a mouse is
`{x, y}`, a keyboard is nothing, a window list is `{displays: […], windows: […]}` (a display is
`{id, name, width, height, primary}`, a window is `{id, title, app, x, y, width, height, focused?,
minimized?}`). A refusal names one of `no_backend`, `no_consent`, `display_not_found`,
`out_of_bounds` or `unsupported`; the helper's own words are never sent on. The socket belongs to the
user's own uid (mode 0600, in a 0700 directory) and the node checks that before every call, not only at
startup. This channel is local to the device: it is not part of the Hub's wire.

### Desktop boxes (RD-02)

A node can hold a small Linux desktop in a container and stream it to its owner through the Hub. The port
never crosses the wire: the Hub names a box id and the node resolves the loopback port from its own
record, so no Hub message can address another service.

| Method | Direction | Shape |
|---|---|---|
| `desktop.list` | Hub → node | `{}` → `{runtime: "podman"｜"docker"｜null, boxes: DesktopBoxView[]}` |
| `desktop.start` | Hub → node | `{boxId?, publicOrigin?}` → `{box}` (a new id when absent; a 3.75 GB pull the first time) |
| `desktop.stop` | Hub → node | `{boxId}` → `{box}` (the named volume stays) |
| `desktop.delete` | Hub → node | `{boxId}` → `{deleted}` (container and volume) |
| `desktop.tunnel.open` | Hub → node | `{tunnelId, boxId, kind: "http"｜"ws", path, method?, headers?, body?}` → an HTTP head plus its first body chunk, or `{kind:"ws"}` |
| `desktop.tunnel.send` | Hub → node | `{tunnelId, data (base64), binary?}` → `{ok:true}` (one browser frame) |
| `desktop.tunnel.end` | Hub → node | `{tunnelId, reason}` → `{ok:true}` |
| `desktop.boxes` | node → Hub | `{runtime, boxes}` → `{accepted}` (sent after auth and on every change) |
| `desktop.tunnel.data` | node → Hub | `{tunnelId, seq, data, binary?, last?}` → `{ok:true}` (an HTTP body chunk or a WebSocket frame) |
| `desktop.tunnel.end` | node → Hub | `{tunnelId, reason}` → `{ok:true}` |

A `DesktopBoxView` is `{id, deviceId, name, state: "pulling"｜"starting"｜"running"｜"stopped"｜"error",
progress?, detail?, createdAt, lastUsedAt?}`; a `detail` is one fixed sentence, never a runtime's stderr.
`DesktopDeviceView` is `{deviceId, online, runtime, boxes, supported?}`; `supported: false` says the node's
build has no desktop box at all (it answers `MethodNotFound`), so Devices asks the person to update it.
`publicOrigin` (RD-03) is the origin a browser reaches the Hub at; the node puts it in the box's
`SELKIES_ALLOWED_ORIGINS` so Selkies accepts the page's own Origin behind a proxy. Without it a node falls
back to its own Hub URL's origin.
`seq` starts at 0 per tunnel and rises by one. One frame carries at most 48 KiB before base64, so a frame
stays inside `LIMITS.frameBytes`. The node passes the box's bytes **raw**: it uses a client that does not
decompress, so `content-encoding` stays true and a body is never re-encoded (the spike's gotcha). The node
drops `set-cookie` from a box's response and never forwards a cookie in, since a box is served on the Hub's
own origin.

The client methods are `desktop.list` `{deviceId}`, `desktop.start` `{deviceId}`, `desktop.stop`
`{deviceId, boxId}` and `desktop.delete` `{deviceId, boxId, confirm: true}`, each answering with the
device's `DesktopDeviceView`; each change is also pushed as a `desktop.updated` event to that device's
owner. The browser reaches a box at `<hub>/desktop/<boxId>/…`. `POST /desktop/session` (an allowed Origin and a
session cookie required) mints an `HttpOnly`, `SameSite=Strict` cookie scoped to `/desktop/<boxId>/`, good
for 15 minutes and renewed while used; it is signed with a per-process key and names the box, the user and
the device, so a cookie for one box is refused at another. The tunnel passes HTTP (buffered to 32 MiB) and
WebSocket frames. Owner only: a shared user and a stranger get the same 404 as an unknown box.

### Joining by sign-in, and signatures

Defined in `pairing.ts` and `signing.ts` (P-07); H-12 implements the Hub side, N-05 the node side. Keys
are Ed25519 through WebCrypto, so the Hub, the node and the apps share one implementation. A device joins
by **signing in**, RFC 8628 style (decided 2026-10-08): no pairing secret travels from the device to the
Hub. The node makes its own key and asks to be registered; a signed-in user approves it.

```
node                                              Hub                    user's browser
 │── node.hello ──────────────────────────────────►│
 │◄──────────────── { nonce: hubNonce, hubKeyId } ──│
 │── device.register { publicKey, nodeNonce,     ──►│  sig: proof of the new private key, for
 │                     name, sig }                  │  this connection and this Hub key
 │◄── { userCode, verificationUri, hub, … } ────────│
 │   prints the code, the URL and its own check     │◄── device.lookup { userCode } ───│
 │   code (deviceCheckCode of its key)              │─── { name, keyFingerprint } ────►│
 │                                                  │◄── device.approve { userCode,  ──│
 │                                                  │      checkCode } (typed by the user)
 │── device.poll ─────────────────────────────────►│
 │◄── { status: "approved", certificate, … } ───────│
 │── node.auth { method: "device-sig", … } ────────►│  same connection or a new one
```

- **Joining never authenticates.** After an approved `device.poll` the connection is exactly as
  unauthenticated as before; the node continues with `node.auth { method: "device-sig" }`.
- **The check code is the security of the flow.** The device computes `deviceCheckCode(publicKey)` (`XXXX-XXXX`,
  Crockford base32, 40 bits of a hash of its key under its own purpose) and puts it in the verification link
  fragment it prints (`#code=<userCode>&check=<checkCode>`, OB-104); `device.approve` still requires it.
  Nothing the Hub sends a client contains it (`device.lookup` shows a fingerprint, from which it can't be
  computed), so a hand-made link carrying only `code=` can't be approved, and a TLS-terminating proxy that
  registers *its own* key produces a different check code. Because the link carries the check code, approval
  no longer proves the user read the device's screen — see the OB-104 decision in `docs/security/decisions.md`
  — so the approval page names the device, warns to add it only if you just ran the installer on it, and
  still requires an active signed-in session (step-up). Manual entry without `check` in the link (or after
  a rejected link check code) still asks the user to type it from the device's screen. The user code is not a
  credential: it only points at a pending request, and approving binds the device to the approving user's
  account. Whether the Hub owner must also approve new devices is a server setting (not built yet).
- **The request** outlives the connection that registered it (the Hub closes pre-auth connections after a
  few seconds). On that connection, `device.poll {}` asks about it; from any other, the node sends
  `device.poll { proof: { publicKey, nodeNonce, sig } }`, `sig` over `devicePollSigningInput` for that
  connection's `hubNonce` (a bad proof is `Unauthenticated`, an unknown key `NotFound`). It lives a few minutes
  (`expiresAt`), is decided once, hands an approval over once, is polled no faster than `intervalMs`
  (`RateLimited` otherwise), and the Hub caps how many wait at once (`device.register` is then `RateLimited`).
- **Joining by signing in on the device (RA-02).** The install wizard's path: `device.enroll` carries the
  register proof (under `deviceEnrollSigningInput`, which also binds `loginName`) plus the account's password
  and, if it has TOTP, a code, **sealed** to the Hub. First the node asks `device.enrollKey` (once per connection):
  the Hub makes a fresh X25519 key for this connection and signs it, with the hello nonce, using its Ed25519 Hub
  key. The node checks that this key's fingerprint is the Hub key it expects (`--expect-hub-key`, else the
  hello's) and that the signature holds, and only then seals `{password, totp}` to it (`sealCredentials`:
  X25519, HKDF-SHA-256, AES-256-GCM, with the hello nonce, Hub key, device key, device name and login name as
  additional data). The fingerprint in the hello alone proves nothing, since an impostor can copy it; a sealed
  password reaches only the holder of the Hub key, and only for this enrolment. `device.enroll` without a
  `device.enrollKey` on the connection is `InvalidRequest`; credentials that don't open are `Unauthenticated`.
  The Hub checks the proof first, then the credentials exactly as a web sign-in
  (same throttle and per name+address lockout), and on success adds the device to that account and returns its
  certificate at once: no user code, no check code, no poll. Typing the password on the device is what proves
  the user is looking at it. Wrong name and wrong password are one answer (`Unauthenticated`,
  `data: { reason: "invalid" }`); a missing code is `data: { reason: "totp_required" }`; a lockout is
  `RateLimited`. One try per connection (a second is `InvalidRequest`). The password is never stored, logged
  or signed, and the node sends it only over TLS (or loopback), read from stdin, and only to the Hub key the
  user was shown when the wizard pinned one (`bokybot-node hub-info`, then `login --user --expect-hub-key`).
- **What gets signed.** Every signature is Ed25519 over the UTF-8 of `canonicalJson` of an object whose
  `purpose` names the step and its version (`SIGNING_PURPOSE`): `bokybot/node.auth/v0`,
  `bokybot/device.register/v0`, `bokybot/device.poll/v0`, `bokybot/device.enroll/v0`, `bokybot/device.enrollKey/v0`, `bokybot/tool.call/v0`, `bokybot/device-cert/v0`. The purposes differ, so a
  signature from one step is useless at another. Build the bytes with the exported helpers, never by hand:

  | Helper | Signer | Covers |
  |---|---|---|
  | `nodeAuthSigningInput` | node | `hubNonce`, `nodeNonce`, `hubKeyId`, `deviceId`, `protocolVersion` |
  | `deviceRegisterSigningInput` | node (new key) | `hubNonce`, `nodeNonce`, `hubKeyId`, `publicKey`, `name` |
  | `deviceEnrollSigningInput` | node (new key) | `hubNonce`, `nodeNonce`, `hubKeyId`, `publicKey`, `name`, `loginName` |
  | `toolCallSigningInput` | Hub | `TOOL_CALL_SIGNED_FIELDS` plus the `sessionId` |
  | `deviceCertificateSigningInput` | Hub | every certificate field but `sig` |

- **The session.** `sessionId = deriveSessionId(hubNonce, nodeNonce)` from the `device-sig` auth. A signed
  `tool.call` only verifies on that session, so a captured call is worthless on any other connection. A call
  re-sent after a reconnect is re-signed for the new session.
- **Signed fields are a fixed list.** Receivers strip fields they don't know, so signing "whatever is
  present" would break on the first additive field. A new `tool.call` field that matters for safety comes
  with a new purpose version, or joins the list if it is optional: an absent field is left out of the
  canonical JSON, so a call without it signs as before and a node that predates it refuses a call with it
  (`sandbox`, SB-03). A test fails until each new field is placed on one side of that line.
- **Binding the Hub key.** The node signs `device.register` over the `hubKeyId` it will trust, so a
  TLS-terminating proxy that substituted its own Hub key can't register it with the real Hub.
- **Pinning it in a client.** `client.hello` names the Hub's key too (`hubKeyId`), so an app can pin it
  the first time it connects and refuse a Hub that names another key before it sends its session token
  (SEC-30, INV-18). The pin is a public fingerprint, per Hub URL, and lives in the app's own storage.
- **Keys.** Public keys and signatures are unpadded base64url, canonical only (the schema refuses a second
  spelling of the same bytes). `importPublicKey` and `verify` also refuse non-canonical and **small-order**
  points: WebCrypto as Bun ships it accepts a forged signature (R = identity, S = 0) for *any* message
  under the identity key. `keyFingerprint` is `sha256:` plus the hex digest of the raw key; the Hub's is its
  `hubKeyId`.
- **The certificate** (`DeviceCertificate`) is the Hub's signed statement "this key is device D of user U".
  The node checks it against the pinned Hub key. The Hub never trusts a certificate on its own: `device-sig`
  auth checks the key against the device registry, which also knows about revocation.
- **User codes** are `XXXX-XXXX` from 20 consonants (`USER_CODE_ALPHABET`, RFC 8628 §6.1): no vowels, no
  digit look-alikes. `normalizeUserCode` accepts what a person types (any case, spaces, with or without the
  dash).
- **Verification links**: `https://hub.example/device#code=<userCode>` or, when the device includes its key
  check code (OB-104), `https://hub.example/device#code=<userCode>&check=<checkCode>`, built and read with
  `buildVerificationLink` / `parseVerificationLink` / `parseVerificationLinkParts`. Both parameters sit in the
  fragment, so neither reaches a server log or `Referer`; plain `http:` only on loopback, no credentials or
  query string. A malformed optional `check` parameter yields `checkCode: null` rather than throwing.
- **Untrusted text.** The Hub's `name` in `device.register`'s result is printed in a terminal, and the
  device's suggested `name` is shown on the approval page, so both are `UntrustedLabel`s (no control
  characters: no escape sequences).
- **As built (H-12, N-05).** The Hub's key is made on first start and kept in the vault; `node.hello` and
  `client.hello` carry its `hubKeyId`. A join request lives 10 minutes, is polled no faster than every 5 s, and at most 50 wait
  at once, 5 per address; five wrong check codes refuse it. Approval needs an active signed-in session (step-up,
  `ReauthRequired` otherwise). Every `tool.call` to a node that signed in by key carries the Hub's signature; such a
  node (`Node({ device })`) refuses an unsigned or wrongly signed call, and a Hub whose `hubKeyId` isn't the
  one it pinned. `device.revoke` ends the device's key and live connection; `device.delete` deletes an active or revoked device from the Hub, removing its shares, MCP pins and device facts while keeping history. Once the Hub is claimed (H-10)
  the bootstrap token signs no node in, and nodes that used it are disconnected: they join with
  `bokybot-node login --hub <url>`. The node keeps its key and certificate in `device.json` (mode 0600)
  under `BOKY_NODE_HOME`. Owner approval of members' devices waits for members (H-11).

### Handing the bot's browser to its owner (RD-01)

When a page needs a person (a CAPTCHA, a 2FA code, a login), the bot's `browser` tool calls
`ask_person` with a one-line reason. The node opens the page, sends `takeover.open`, and waits.
The Hub registers the call before it is dispatched, checks the caller (the bot must be the
run's user's own, and the run is not a routine), creates a `browser.help` event for the owner
and answers. The chat shows **"<Bot> needs your help on <host> — <reason> · Take over"**.
RD-06: this is the node's *own* browser's path only — an `ask_person` with `desktop: true`
takes the desktop hand-off below instead.

**Take over** is `takeover.start`: the Hub ties that one connection to the help, starts the
node's screencast and streams `takeover.frame` notifications back on the same connection. The
person's input goes client → Hub → node as `takeover.input` and reaches the page through CDP
`Input.dispatchMouseEvent`, `dispatchKeyEvent` and `insertText`. Coordinates are integers in
ten-thousandths of the page (`0` = left/top, `10_000` = right/bottom), so a phone and a desktop
drive the same page; the node scales them to the page's CSS pixels. Only `Enter`, `Tab`,
`Backspace`, `Delete`, `Escape`, the arrows, `Home`, `End`, `PageUp`, `PageDown` and `Space`
are key events; all other text travels as one `insertText` of at most 4 096 characters.

Security: only the help's own user may start, drive or finish it (anyone else gets NotFound,
never an existence oracle); the window is ten minutes and also ends with the run or the
viewer's connection; frames only flow while someone watches (a leave, an expiry or a dropped
viewer stops the screencast); a second viewer replaces the first, which is told
`takeover.ended`; and what the person types is never in an event, trace, audit row, log line or
the model's context. While a person drives, the bot's own browser calls on that profile are
refused by the node ("paused: the person is driving"). **Done** returns the page to the bot as
an ordinary read (URL, title, rendered text and a screenshot); **Cancel** answers "the person
couldn't help".

### Handing the desktop box to its owner (RD-05)

When a bot working a desktop box reaches something only a person can finish (a CAPTCHA, a 2FA
code, a sign-in), the `desktop` tool's `ask_person` names the box and sends
`desktophelp.open` with a one-line reason. The Hub — which registered the call before
dispatch, and requires the run's user to own both the bot and the device — publishes a
`desktop.help` event and the chat shows **"<Bot> needs you on the desktop: <reason> · Open
desktop"**. The run pauses on the call.

RD-06: the `browser` tool's `ask_person` with `desktop: true` is the same hand-off, on the
box the browser is in. The Hub registers it with the desktop broker (not the browser's) and
gives it the desktop's transport deadline; the node brings the bot's tab to the front before
handing over, so the person lands on the page the bot is on, and the card, the Done return,
the ten-minute window and the fixed sentences are RD-05's, unchanged. The owner-only rule is
the router's (RD-04): a `desktop: true` call for anyone but the device's owner is refused
before the node, hand-offs included.

**Open desktop** never touches the hand-off: the card opens the box in its own tab through
the same sign-in-backed `/desktop/session` cookie flow Settings → Devices uses, so the box's
owner-only rules apply unchanged. The card keeps the tab's window handle and treats the
person closing it as **Done**; **Done** itself is `desktophelp.finish`, and the Hub tells the
node either way. The tool's result is one fixed sentence ("The person is done with the
desktop. Take a screenshot or read the page before you continue."), so nothing the person
did inside the box reaches an event, trace, audit row, log line or the model. The window is
the same ten minutes as RD-01's and also ends with the run; the box is held off the idle
sweep while the hand-off is active. A timeout answers "The person did not finish in time.";
the tool's `start` action, meanwhile, starts or creates the box through the same manager
start Settings uses and answers within a bounded wait, never blocking a run on the ~3.8 GB
first pull.

## Hub ↔ Client

What each side may **receive**: `ClientToHub` and `HubToClient`.

| Method | Kind | Params → Result |
|---|---|---|
| `client.hello` | request | `{ protocolVersion, client: { name, version }, features? }` → same as `node.hello`. `features` (≤32 strings of ≤64, OB-92): what this client can show beyond the version's baseline; `secret.terminal` gets it terminal password cards |
| `client.auth` | request | `{ method: "token", token }` or `{ method: "session", token? }` → `{ user }`. A browser sends `session` with no token: the `HttpOnly` cookie the upgrade carried is used (H-10). The bootstrap token signs a client in only until the Hub is claimed |
| `client.subscribe` | request | `{ cursor }` → `{ headSeq }` |
| `chat.send` | request | `{ clientMessageId, conversationId? \| botId?, botIds?, attachments?, text }` → `{ conversationId, messageId, runId, delivery? }`. Without `conversationId`, `botId` goes to that bot's main chat (OB-61), created on first use: one continuous chat per user and bot, never expiring. `botIds` adds further bots to a **new topical** group chat (the lead is `botId`), each one the caller can see, at most `MAX_GROUP_BOTS` in total (H-51). `attachments` (OB-47) names at most `MAX_ATTACHMENTS` upload ids from `POST /api/uploads`; `text` may then be empty, but a send with neither text nor an attachment is InvalidParams. Every id must be the caller's own unclaimed upload: any other id fails the whole send with the same NotFound, and nothing is claimed. When a run is already going in the conversation the message is still accepted: it is stored at once and waits (OB-63), `delivery` is `steer`, and `runId` is that run. At most `MAX_WAITING_MESSAGES` (5) may wait; a 6th is RateLimited and stores nothing |
| `run.cancel` | request | `{ runId }` → `{ cancelled }` (false if it had already finished) |
| `conversation.setBots` | request | `{ conversationId, botIds }` → `{ conversation }`: replaces the participants (the lead always stays, first). Every bot must be one the caller can see, at most `MAX_GROUP_BOTS`; NotFound for another user's conversation (H-51). A main chat (OB-61) takes no other bot: InvalidParams |
| `conversation.restart` | request | `{ conversationId }` → `{ stopped, cleared }`: stops any turn running in the conversation and drops its runtime bots' saved sessions, so the next message starts fresh with the bots' current tools, skills and instructions; the messages stay. It also stores one `restart` divider (below) after the last message, sent as an ordinary `message.created`; two restarts with nothing between them store one. NotFound for another user's conversation (OB-32, OB-62) |
| `conversation.createTopic` | request | `{ botId, title?, expiryDays? }` → `{ conversation }`: a new topical chat with fresh context (OB-61). An empty or absent `title` becomes "New topic"; `expiryDays` defaults to 7 and `null` never expires. A topic idle past its expiry is **deleted** (OB-66), never archived. NotFound for a bot the caller can't see |
| `conversation.update` | request | `{ conversationId, title?, expiryDays? }` → `{ conversation }`: renames a topical chat or changes when it expires (OB-61). A main chat's title is its bot's name and it never expires, so a change to one is InvalidParams; NotFound for a conversation that isn't the caller's |
| `conversation.delete` | request | `{ conversationId }` → `{ deleted: true }`: deletes a topical or group chat outright (OB-66). Its messages, runs, traces, approvals, runtime sessions and participants go with it, its uploads only it named go too, and its events are purged; every open client gets `conversation.deleted`. A run going in it is stopped first and its waiting messages are dropped. Its audit rows stay (INV-20). A main chat is InvalidParams ("a main chat can't be deleted; restart it instead") and a card run's own conversation is InvalidParams too; NotFound for a conversation that isn't the caller's |
| `approval.respond` | request | `{ approvalId, decision: approve\|deny\|self_entry, argsHash, scope: once\|always_device\|screen_session }` → `{ status }`: only the approval's decider may answer (anyone else: NotFound). Approving with `always_device` needs step-up; once or deny doesn't. `screen_session` (RA-25) is accepted only for one of the four GUI tools on a device, never for a card run, and grants 10 minutes of screen control for that bot, device and conversation; anything else is InvalidParams and the approval stays pending. `self_entry` (RD-06) is accepted only for a `vault_fill_card` approval and only with `scope: "once"`: the person will type the card themselves, so the approval settles `self_entry`, nothing is filled or approved, and no policy widens. For any other approval (or with another scope) it is InvalidParams and the approval stays pending |
| `approvals.screenSessionEnd` | request | `{ deviceId, conversationId? }` → `{ ended }`: ends the caller's own screen-control grants on that device (or only that conversation's). Another user's grant is never touched; an unknown device or conversation ends 0 (RA-25) |
| `takeover.start` | request | `{ helpId, viewport: { width (240–1920), height (180–1080) } }` → `{ help }`: opens the live view of a page the bot asked for help with (RD-01). The help's user only; a shared bot's run never creates one. Starts the node's screencast and streams `takeover.frame` on this connection; a previous viewer is told `takeover.ended` with `replaced`. Conflict when the help already ended, Forbidden when the device is offline |
| `takeover.input` | request | `{ helpId, event: TakeoverInput }` → `{ ok: true }`: one pointer (`click`/`down`/`up`/`move`, normalised x/y, button), `wheel`, `key` (allowlisted, plus Alt/Control/Meta/Shift) or `text` (1–4096 characters) event for the page. Only the watching connection; Conflict when it is not the viewer or the help ended, InvalidParams when the node refuses the event |
| `takeover.leave` | request | `{ helpId }` → `{ ok: true }`: closes the live view. Frames stop and the help returns to `waiting`, for the owner to take over again; the bot stays paused |
| `takeover.finish` | request | `{ helpId, outcome: done\|cancel }` → `{ ok: true }`: hands the page back (`done`) or says the person could not help (`cancel`). Only the watching connection; ends the help and the run resumes with the page as the tool's result (never the input) |
| `desktophelp.finish` | request | `{ helpId, outcome: done\|cancel }` → `{ ok: true }`: the person is done with the desktop box (`done`) or could not finish (`cancel`), as the card's **Done** sends (closing the opened tab does the same). Only the hand-off's own user, straight from the authenticated connection; another user's is NotFound (no oracle), an ended one Conflict. The run resumes with the tool's fixed sentence, never with anything the person did inside the box |
| `takeover.frame` | notification | Hub → client: `{ helpId, seq, data (base64 JPEG), width, height }`. One live-view frame, only on the connection that called `takeover.start` and only while it watches. Ephemeral: never stored, logged or replayed; a viewer drops a `seq` it has already seen |
| `takeover.ended` | notification | Hub → client: `{ helpId, reason: done\|cancelled\|expired\|replaced\|run_ended\|device_gone }`. The watched session is over, or another viewer took it; the overlay closes |
| `secret.submit` | request | `{ requestId, secret? (1–16384 chars, taken as typed), values?, name?, expiresIn? }` → `{ status }`: answers a `secret.requested` card (P-08). Exactly one of `secret` and `values`: a request with an `item` (SV-04) takes that item type's `values` and an optional time to live in seconds; any other takes `secret`. SV-11: `name` is the name typed on an API-key card (validated as an item name, never a value), and the request's name is the fallback. The only message that carries the value: the Hub puts it in the vault and never echoes, logs or replays it, and the model gets only a handle. `status` is `submitted`, or what the request already was (an answered, cancelled or expired request takes no value). Only the request's user may answer; anyone else, or an unknown id: NotFound |
| `secret.cancel` | request | `{ requestId }` → `{ status }`: declines a request; the bot is told the user said no. As `secret.submit` for a request that isn't pending, and for NotFound |
| `secret.list` | request | `{}` → `{ secrets: UserSecret[] }` (≤256, newest first): the caller's own secrets that a card filled (H-61), each `{ handle (vlt_…), label, use, botId, createdAt }`. Never a value |
| `secret.delete` | request | `{ handle }` → `{ deleted }`: removes one of the caller's secrets from the vault. False for an unknown handle, someone else's, or a vault entry no card filled (a provider's key goes with its provider) |
| `vault.list` | request | `{}` → `{ items: VaultItem[] }` (≤256, newest first): the caller's Secret Vault (SV-02), metadata only. Includes revoked items and the H-61 secrets as `source: "legacy"` `api_key` items; an expired item is gone |
| `vault.add` | request | `{ type, fields, values, expiresIn? }` → `{ item }`: adds an item. `fields.bots` absent means `all` (on `vault.update`, absent means unchanged). `values.type` must be `type`. SV-11: an `api_key` may be just a `name` and a key; the Hub detects the service from the key's prefix and then the name (`items/detect.ts`), takes that service's hosts, env name, auth style and powers, and derives a unique env name from the name when the key is unknown. A name that names more than one service ("NanoGPT (OpenAI compatible)") names none, so the key is unknown. An unknown key is `custom` with no `hosts` until a first use binds one. An explicit `service`, `hosts` or `envName` from an API caller is still accepted, never required. A `login` needs `sites`; a `passkey`'s site is its `rpId`. SV-12: a `sudo` item needs `fields.device`, one of the caller's own devices (not one shared with them; InvalidParams naming `fields.device` otherwise), and is added only here, never from a chat card (`VaultTypedItemType` has no `sudo`). `expiresIn` is a time to live in seconds (60 s to 5 years) that the Hub turns into `expiresAt` with its own clock. The values go straight into the vault and are never echoed, logged or replayed |
| `vault.update` | request | `{ id, fields?, values?, expiresIn? (null: never) }` → `{ item }`: changes an item. Needs step-up (ReauthRequired) whatever changes. `values` replaces them all and must be the item's type. SV-11: for an `api_key`, the stored key is compared with the new one. The same key keeps the item's service, hosts (including sites a person approved later), env name and powers, so a rename never moves where a key may go; an omitted `note` keeps the stored note. A different key is re-detected from the new key and name: the same service keeps the item's hosts (an ordinary rotation), while any other service takes its own hosts, env name and powers, and an unknown key takes no hosts, so its first use asks again. An explicit `service`, `hosts`, `envName` or `useFor` from an API caller still wins. NotFound for an unknown item or someone else's (alike); Conflict for a `legacy` item's binding |
| `vault.reveal` | request | `{ id }` → `{ values, totp? }`: an item's values for its owner, after step-up (ReauthRequired); audited. A login with a TOTP seed also gets the code that works now (`{ code, period, validUntil }`). NotFound for an unknown, expired or someone else's item (alike) |
| `vault.delete` | request | `{ ids (1–256) }` → `{ deleted }`: deletes items, values and all. No step-up (the UI confirms first). Unknown ids and other people's are skipped |
| `vault.revoke` | request | `{ ids (1–256), revoked }` → `{ changed }`: a revoked item is kept but no bot may list or use it; `revoked: false` restores it. No step-up. Skips as `vault.delete` does |
| `vault.purge` | request | `{ confirm: "PURGE" }` → `{ deleted }`: Emergency Purge. Deletes every vault item, H-61 secret and held quarantine of the caller. Brains' keys and sign-ins are untouched |
| `connector.list` | request | `{}` → `{ connectors: ConnectorView[], catalogue: ConnectorCatalogueEntry[] }` (≤256): the caller's connections (CN-04a): one mailbox and one calendar feed per user. A view carries `{ id (con_…), kind: email\|calendar, account (the address, or a feed's host), label, status, detail?, lastError?, createdAt, updatedAt, lastUsedAt? }`, never the app password or a feed's secret path. `catalogue` is the tile data, including each provider's app-password help |
| `connector.connect` | request | `{ kind: "email", email, appPassword, advanced? }` or `{ kind: "calendar", url, name? }` → `{ connector }`: connects one. Email's `advanced` is `{ imapHost, imapPort, smtpHost, smtpPort }`, used only for the disclosure after inference fails. The Hub infers email servers from `connectors/email-presets.json`, then Mozilla's ISPDB, then the domain's MX; it logs in to IMAP and SMTP before saving, and every discovered host must resolve publicly and meet the TLS rules (IMAP 993; SMTP 465 or 587 STARTTLS). Calendar accepts `https://` and `webcal://` (stored as https), fetches once through the egress policy and parses it. The password and feed URL go straight into the vault: they are never in a result, event or error. Inference failure answers InvalidParams with `data: { needsAdvanced: true, provider? }`, which is the UI's cue to show the server fields. One connection per kind per user: connecting again replaces it |
| `connector.disconnect` | request | `{ id (con_…) }` → `{ removed }`: deletes the connector and its vault item. False for an unknown id or someone else's (alike) |
| `connector.test` | request | `{ id }` → `{ connector }`: logs in to IMAP and SMTP again, or fetches the feed again, and records the outcome on the connector (`status` `connected`/`error`, `lastError`). NotFound for an unknown id or someone else's; a failure is in `lastError`, in plain words, never a secret |
| `composio.status` | request | `{ refresh? }` → `{ status: ComposioStatusView }` (CN-09): the caller's optional Composio account and the apps linked through it (or Composio Connect plus discovered/linked Consumer apps in consumer mode). `refresh: true` asks Composio first (what the tile polls while a sign-in is open, or refreshes tools and connected apps in consumer mode). A view is `{ connected, mode?: developer\|consumer, approvalPreset?: reads_auto\|ask_all, status?, lastError?, links: [{ toolkit, name, status: pending\|connected\|error, connectedAt?, lastError?, tools?: [{ slug, name, description?, risk: read\|write, recommended?: boolean }] }], updatedAt? }`. Never a key, session id or connected-account id |
| `composio.connect` | request | `{ apiKey }` → `{ status }`: accepts both Consumer API keys (`ck_…`, verified over Streamable HTTP MCP at `connect.composio.dev/mcp` via `x-consumer-api-key` and saved in the vault bound to `connect.composio.dev`, discovering connected apps from tool metadata and `COMPOSIO_MANAGE_CONNECTIONS`) and Developer Project API keys (`ak_…`, verified at `backend.composio.dev/api/v3.1` via `x-api-key` and saved bound to `backend.composio.dev` with a fresh Tool Router session whose `user_id` is an opaque HMAC of the caller's id). Connecting again replaces the old account, links and key. InvalidParams, in plain words, when the key is refused or Composio is unreachable; nothing is saved |
| `composio.disconnect` | request | `{}` → `{ removed }`: deletes the session and every connected account at Composio, then the vault item, links and risk rows. False when none was connected |
| `composio.toolkits` | request | `{ query (≤80) }` → `{ toolkits: [{ slug, name, description? }] }` (≤100): searches Composio's catalogue (Developer API search in developer mode; curated popular apps + best-effort `COMPOSIO_SEARCH_TOOLS` discovery + direct slug candidate in consumer mode). InvalidParams when nothing is connected or Composio fails; the result is clipped and cleaned |
| `composio.link` | request | `{ toolkit }` → `{ url, link }`: starts a hosted Composio sign-in (via Tool Router `/link` in developer mode or `COMPOSIO_MANAGE_CONNECTIONS` `action: "add"` in consumer mode) and returns its `https` URL on a Composio host (anything else is refused; empty string if already active in consumer mode) for the browser to open, plus the `ComposioLinkView` |
| `composio.unlink` | request | `{ toolkit }` → `{ removed }`: deletes that app's connected account at Composio (`deleteAccount` in developer mode; `COMPOSIO_MANAGE_CONNECTIONS` `action: "remove"` in consumer mode) and forgets it here. False for an unknown toolkit, `composio_mcp`, or someone else's (alike) |
| `composio.risk` | request | `{ tool, risk: read\|write }` → `{ tool: ComposioToolView }`: the owner's classification of one linked tool. `read` is a deliberate loosening (no ask); Composio's own labels are ignored, and locked meta tools (`COMPOSIO_MULTI_EXECUTE_TOOL`, `COMPOSIO_MANAGE_CONNECTIONS`, remote bash/workbench/proxy) cannot be marked `read` globally. InvalidParams for a tool that isn't linked |
| `composio.preset` | request | `{ preset: reads_auto\|ask_all }` → `{ status: ComposioStatusView }`: switches the caller's Composio approval preset (`reads_auto` lets verified reads run without asking while writes/unknowns ask; `ask_all` makes every Composio tool call ask first) |
| `mcpServer.list` | request | `{}` → `{ servers: McpConnectorView[], catalogue: McpCatalogueEntry[] }` (CN-01a/CN-01b): the caller's remote MCP servers and the Connectors tiles. A view is `{ id (con_…), catalogueId: bokydo\|custom, name, address, toolCount, status: connected\|error\|needs_sign_in, lastError?, tools?: [{ name, title, risk: read\|write, locked? }], createdAt, updatedAt, lastUsedAt? }`; no token, client id or vault ref is ever in it. `status: needs_sign_in` means the OAuth grant ended (a revoked or expired refresh token) and the tile offers "Sign in again"; nothing is called until it is done. `catalogue` carries each tile's name, icon, blurb, address and token labels and hints, and `signIn` (the tile leads with a sign-in) and `clientId` (a server whose authorization server has no dynamic registration). One BokyDo per user; custom servers are unique by endpoint |
| `mcpServer.add` | request | `{ catalogue: bokydo\|custom, address, token?, clientId? }` → `{ server?, authorizeUrl? }`: connects a remote MCP server after `initialize` and `tools/list` both succeed, so a wrong address or token saves nothing. The Hub adds `/mcp` when the address has no path; HTTPS only, no user/query/fragment, and a public address by the egress policy. The token, when given, goes straight into the vault as an API key bound to exactly that server's host. A catalogue entry that always wants a credential (BokyDo) or a tokenless server answering 401 with `resource_metadata` starts the OAuth sign-in instead: the result then carries `authorizeUrl` (the page to open in a new tab) and `server` is absent until `/oauth/callback` finishes. `clientId` is only for a server whose authorization server has no dynamic registration. InvalidParams, in plain words; `data.needsToken` asks the UI for a token, `data.needsClientId` for a client id, `data.needsPublicOrigin` means the Hub has no public address set |
| `mcpServer.signIn` | request | `{ id? \| catalogue?+address?, clientId? }` (CN-01b) → `{ authorizeUrl }`: starts the normal MCP sign-in for a saved server (`id`) or one being added. Discovery reads the 401's `resource_metadata` (fallback `<origin>/.well-known/oauth-protected-resource[/path]`), then the protected-resource document, then the authorization server's RFC 8414 metadata (fallback OIDC); all through the pinned egress, https only, public addresses only, redirects refused, capped. BokyBot registers as a public client (RFC 7591, `token_endpoint_auth_method: none`) with `<hub public origin>/oauth/callback` as its redirect, or reuses the client id saved for that server, or takes `clientId`; PKCE S256 and a random 10-minute state bound to the caller and the endpoint. Nothing is saved until the callback. InvalidParams, in plain words, never a token or a metadata body |
| `mcpServer.refresh` | request | `{ id (con_…) }` → `{ server }`: checks the saved server again (`initialize` + `tools/list`), replaces its tool set and records the outcome. This is the tile's "Refresh tools" and its test. NotFound for an unknown id or someone else's; a failure is in `lastError`, in plain words, never a token. A changed tool set simply replaces the old one (SEC-41-style re-approval is out of scope here) |
| `mcpServer.remove` | request | `{ id }` → `{ removed }`: forgets the server, its tool risk rows, its vault token or sealed OAuth pair, and any sign-in in flight. False for an unknown id or someone else's (alike) |
| `mcpServer.risk` | request | `{ id, tool, risk: read\|write }` → `{ tool }`: the owner's classification of one of that server's tools. `read` is a deliberate loosening (no ask); the server's own annotations are ignored. InvalidParams for a tool that isn't on that server |
| `agentmail.status` | request | `{}` → `{ status: AgentMailStatusView }` (BE-01, BE-05): whether a verified AgentMail key is saved, what it reaches, every bot of the caller's with an address, and the caller's own addresses. `status` is `{ connected, status?: connected\|error, lastError?, keyScope?: { type: organization\|pod\|inbox, address? }, inboxes: [{ botId, address, status, lastError?, lastSeenAt?, createdAt, updatedAt }], addresses: [{ id (ema_…), address, verified, createdAt, verifiedAt? }], updatedAt? }`. `keyScope.address` is an inbox key's own address. Never the key or an AgentMail inbox id |
| `agentmail.connect` | request | `{ apiKey }` → `{ status }`: proves the key with `GET /v0/auth/me` — not an inbox list, which a scoped key may be refused — and puts it straight into the vault, bound to `api.agentmail.to` and `ws.agentmail.to`. Saves what the key reaches: a whole organization, one pod or one inbox. Connecting again replaces the old key. 401 is "AgentMail refused the key"; a 403, or any other failure, is a fixed sentence that names the ability, never AgentMail's own text. The key is never in a result, event, error or log |
| `agentmail.disconnect` | request | `{}` → `{ removed }`: forgets the key and this Hub's inbox rows and thread mappings. The inboxes stay at AgentMail; delete an address first to free it there |
| `agentmail.inbox.create` | request | `{ botId, name? }` → `{ inbox: BotEmailView }`: creates the caller's bot an inbox at AgentMail, inside the key's pod when it is pod-scoped. `name` is the address's name part (lower-case, ≤32, `[a-z0-9._-]`, starting with a letter or digit); absent, the Hub slugifies the bot's name. A taken name is InvalidParams with a plain sentence suggesting a suffix. An inbox-scoped key creates nothing: it uses the inbox it already names (see `agentmail.inbox.attach`). Only the bot's owner may; NotFound for another user's bot |
| `agentmail.inbox.remove` | request | `{ botId }` → `{ removed }`: deletes the bot's inbox at AgentMail (asynchronous there; the Hub forgets it at once) and its thread mappings. An inbox-scoped key never deletes: removing only forgets the address here, because the inbox was made in AgentMail's console and a scoped key couldn't delete it |
| `agentmail.inbox.get` | request | `{ botId }` → `{ inbox: BotEmailView \| null }`: one bot's address, for Bot settings → Email |
| `agentmail.inbox.attach` | request | `{ botId, address? }` → `{ inbox: BotEmailView }` (BE-05): uses an inbox that already exists at AgentMail for one bot. An inbox-scoped key uses its own inbox when `address` is absent; an organization or pod key names one of its addresses. One AgentMail inbox belongs to exactly one bot here; a second bot is InvalidParams ("already belongs to another bot"). Only the bot's owner may |
| `agentmail.inbox.available` | request | `{}` → `{ addresses: string[] }` (BE-05): up to 100 addresses AgentMail already has that no bot here uses, for "Use an inbox you already made". Addresses only, never inbox ids |
| `agentmail.address.add` | request | `{ address }` → `{ address: OwnerEmailAddressView }`: adds one of the owner's own addresses and mails it a 6-digit code from the first bot inbox. Conflict when no bot has an address ("Give a bot an address first"); InvalidParams for an address that is a bot's own. Pending until verified; only a verified address may instruct a bot by mail |
| `agentmail.address.verify` | request | `{ id (ema_…), code }` → `{ address }`: verifies a pending address. The code expires in 15 minutes and gets 5 tries; InvalidParams for a wrong or expired code, naming the rule and never the code |
| `agentmail.address.remove` | request | `{ id }` → `{ removed }`: forgets one of the caller's addresses; a verified one stops instructing bots. False for an unknown id and someone else's (alike) |
| `botEmail.purelymail.test` | request | `{ botId?, address, password?, username?, protocol?, imapFolder?, smtpHost?, smtpPort?, inboundHost?, inboundPort? }` → `{ ok: true, messageCount? }`: verifies Purelymail inbound (POP3 TLS 995 or IMAP TLS 993) and outbound (SMTP TLS 465 or STARTTLS 587) login without saving. When `password` is omitted and `botId` is owned, tests with that bot's saved Vault password. Private/loopback hosts and plaintext ports are refused; never echoes secrets |
| `botEmail.purelymail.connect` | request | `{ botId, address, password?, apiKeyVaultItemId?, username?, displayName?, protocol?, deleteAfterFetch?, imapFolder?, pollIntervalSec?, smtpHost?, smtpPort?, inboundHost?, inboundPort? }` → `{ inbox: BotEmailView }`: requires exactly one of `password` or `apiKeyVaultItemId` (an active Secret Vault `api_key` owned by the caller and bound to `purelymail.com`). When `apiKeyVaultItemId` is set (and hosts are Purelymail's standard mail servers), the Hub mints a dedicated app password server-side via Purelymail's `createAppPassword` API without returning it to the browser, verifies inbound + outbound login (rolling back via `deleteAppPassword` on failure), seals the password in the Vault bound strictly to `[inboundHost, smtpHost]` and `[botId]`, stores config (`protocol` default `pop3`, `deleteAfterFetch` default `true` for POP3 / `false` for IMAP, `pollIntervalSec` `30..3600` default `60`), and starts grouped polling. Refuses if the bot already has an AgentMail or Purelymail inbox |
| `botEmail.purelymail.update` | request | `{ botId, address?, password?, apiKeyVaultItemId?, username?, displayName?, protocol?, deleteAfterFetch?, imapFolder?, pollIntervalSec?, smtpHost?, smtpPort?, inboundHost?, inboundPort? }` → `{ inbox: BotEmailView }`: updates Purelymail settings after re-verifying inbound + outbound login (using `password` if supplied, minting a fresh app password server-side if `apiKeyVaultItemId` is supplied, else reusing the saved Vault secret), rotates Vault item if password/hosts/address changed (rolling back any newly minted app password on failure), and restarts polling |
| `botEmail.purelymail.remove` | request | `{ botId }` → `{ removed }`: stops Purelymail polling, deletes the inbox config and its Vault item; local chat topics remain intact |
| `botEmail.purelymail.sync` | request | `{ botId }` → `{ inbox: BotEmailView, fetched, ingested, deleted }`: triggers an immediate sequential poll for that bot's Purelymail mailbox group and returns counts |
| `embed.xPost` | request | `{ url }` → `{ status: "ok", post: XPost }` or `{ status: "unavailable" }`: one X post as a chat card (OB-80). Only an X/Twitter status link is accepted (`x.com/<user>/status/<id>`, the `twitter.com`/`mobile.` forms, and the `fxtwitter`/`vxtwitter` hosts; the id is 1–20 digits), anything else is InvalidParams before any network work. The Hub fetches the post once from X's syndication endpoint (oEmbed's text as the fallback) through its egress policy, pinned to `cdn.syndication.twimg.com`, `publish.twitter.com`, `pbs.twimg.com` and `video.twimg.com`, and stores the avatar and each image (magic-byte checked, ≤ 5 MB) in the attachment store: the card names attachment ids, so the browser never contacts X and no X script runs (INV-21). A video or gif shows its poster and links out. Cached for 24 h per user (attachments are per user, INV-03), 60 calls a minute per user (RateLimited past it), and a deleted, private or unreachable post answers `unavailable` so the UI keeps the plain link |
| `secret.keep` | request | `{ quarantineId (q_…), use, label? }` → `{ status }`: keeps a held value as one of the caller's secrets (P-09, H-61), under `label` (as a `SecretRequest` label: ≤128, trimmed, no control characters, no Unicode format (`Cf`) character and no variation selector (`U+FE00–FE0D`, `U+E0100–E01EF`, or a run of two or more `U+FE0E`/`U+FE0F`)) or the detector's. `use` (a `SecretUse`, required) is the one place it may go, which the owner picks on the card: a detector can't know it. It is bound to the quarantine's `botId`; a hold without one is discard-only (Conflict). Needs step-up (`ReauthRequired`). `status` is `kept`, or what the quarantine already was. Only its owner may answer; anyone else, or an unknown id: NotFound |
| `secret.discard` | request | `{ quarantineId }` → `{ status }`: deletes the held value now; the placeholder stays. As `secret.keep` for a quarantine that isn't pending, and for NotFound |
| `secret.sources` | request | `{}` → `{ sources: SecretSourceRecord[] }` (≤256, newest first): the caller's recorded places where a secret was found (H-66), each `{ id (src_…), source, foundAt }` |
| `secret.forgetSource` | request | `{ sourceId }` → `{ forgotten }`: allows a recorded place again, so reading there stops asking (H-66). Keeping or discarding the value doesn't. False for an unknown source and for someone else's (alike) |
| `secret.scan` | request | `{ restart = false }` → `{ stores: [{ store, scanned, redacted, failed, done }], done }` (H-65): starts the sweep of credentials already stored (`messages`, `trace_steps`, `memories`, staged `memory_pending` notes, `audit` details, and the `events` log that replays them), or with `restart` starts it again from the first row. Hub owner only (Forbidden for a member, before anything runs). The sweep runs in batches in the background and resumes after a Hub restart, so the call answers with where it stands: per store, rows scanned, rows rewritten, rows that could not be, and whether it is done. A found value is held like any other (`secret.quarantined`, already exposed, no `runId`; `botId` is the stored conversation's or memory note's, none for a user-wide note, an audit detail or an event: discard-only) and its placeholder replaces it; past H-64's caps it becomes `[redacted]`. Counts only: no value, prefix or hash leaves the Hub |
| `provider.list` | request | `{}` → `{ providers: ProviderView[] }`: only the caller's own (≤256; D-06) |
| `reasoning.default.get` | request | `{}` → `{ effort: "none" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| null }` (D-09): the Hub-wide reasoning default; null leaves the provider default unchanged |
| `reasoning.default.set` | request | `{ effort }` → `{ effort }`: owner only; persists the Hub-wide default; null restores the provider default |
| `provider.add` | request | `{ name, kind: "openai-compatible" \| "anthropic", baseUrl?, apiKey?, apiKeyRef?, allowPrivateHost = false }` → `{ provider }`. `baseUrl` is required for `openai-compatible`; `anthropic` defaults to `https://api.anthropic.com/v1` and needs a key. `apiKeyRef` (H-19, instead of `apiKey`): `env:NAME` or `bao:path#field`, a key kept outside the Hub (Hub owner only). Anyone adds providers of their own; a member's is always on a public address |
| `provider.update` | request | `{ providerId, name?, enabled?, apiKey? }` → `{ provider }`. The caller's own provider only; NotFound for any other id. To let someone else use it, share the brain (`brain.share.upsert`) |
| `provider.remove` | request | `{ providerId }` → `{ removed }`. The caller's own provider only (`removed: false` for any other id); also deletes the key and every share of that brain |
| `provider.test` | request | `{ providerId, chatModel? }` → `{ ok, models, error?, chat?: { ok, latencyMs, error? } }`. The caller's own provider only; NotFound for any other id |
| `provider.subscriptions` | request | `{}` → `{ subscriptions: [{ subscription, label, availability: "available" \| "disabled" }] }` (H-17). `not_configured` is no longer returned: each subscription signs in with the provider's own CLI client |
| `provider.signIn` | request | `{ subscription: "xai" \| "openai", name }` → `{ signInId, userCode, verificationUri, verificationUriComplete?, expiresAt, intervalMs }`. Hub owner only (Forbidden for a member). Forbidden when not available; RateLimited at 3 pending per user |
| `provider.signInPoll` | request | `{ signInId }` → `{ status: "pending" \| "denied" \| "expired" }`, `{ status: "failed", error }` or `{ status: "ok", provider }`. Hub owner only (Forbidden for a member). NotFound for an unknown, finished or someone else's id |
| `modelPreset.list` | request | `{}` → `{ modelPresets: ModelPresetView[] }`: the caller's own named models, then any shared with the whole Hub (≤256) |
| `modelPreset.add` | request | `{ name, providerId, model, temperature?, thinkingBudget?, shared = false }` → `{ modelPreset }` (DA-02): a reusable named model. `shared` needs the Hub owner, as for a provider. NotFound for a provider they can't use; InvalidParams names the field for a model the tested provider doesn't list or a default out of range; Conflict past 64 per user |
| `modelPreset.update` | request | `{ modelPresetId, name?, providerId?, model?, temperature?, thinkingBudget?, shared? }` → `{ modelPreset }`: changes the caller's own named model; omitted fields stay. NotFound for an unknown or someone else's id |
| `modelPreset.remove` | request | `{ modelPresetId }` → `{ removed }`: false for an unknown or someone else's id. A bot pointing at it fails closed at run time, rather than the delete being blocked |
| `model.trust.list` | request | Deprecated (OB-96, 2026-11-27): model trust is removed and every brain or model the owner adds is trusted. `{}` → `{ trusted: [] }`, always empty; kept for older clients |
| `model.trust.set` | request | Deprecated (OB-96): `{ trusted }` → `{ trusted: [] }`; stores nothing, audits nothing, needs no step-up. Kept for older clients |
| `tool.catalog` | request | `{}` → `{ tools: [{ name, summary }] }` (OB-41): every tool a bot may enable, sorted by name, each with a one-line summary (≤200 characters, control characters stripped) from the tool's own catalogue description. Any enabled user; a member's answer leaves out the Hub settings and recipe tools, which only the Hub owner's primary bot has. The Tools checklist in Settings > Bots reads it |
| `bot.setModel` | request | `{ botId, model: { providerId, model }, acceptUntrustedModel? }` → `{ bot }`. Bot owner only. Clears any named model, since an inline model replaces it. A model change stores a `brain` divider in the caller's conversations with the bot (OB-62). `acceptUntrustedModel` is deprecated and ignored (OB-96: any model the owner adds is trusted) |
| `bot.list` | request | `{}` → `{ bots: Bot[], primaryBotId? }`: the caller's own bots, then bots other users share; never archived ones (H-20). Then sorted by the caller's `bot.reorder` order, when they set one (OB-86). `primaryBotId` is the caller's own Boss: the bot flagged `primary` (D-03), never matched by name |
| `bot.starters.create` | request | `{ bots: [{ preset, model?, brain?, avatar? }] }` → `{ bots, primaryBotId }` (W-03): owner only, first-run setup in one transaction. Boss is required and becomes primary; preset ids must be known and unique (1–16 picks). Each pick carries its own brain (OB-89: there is no Hub default brain): `brain` is checked exactly as `bot.create`'s (a ready harness account, `invalid_params` otherwise; a harness that is off is turned on, which needs step-up (an active signed-in session); an `api` brain names a provider and one of its models), and `model` must be usable by the caller. A pick with neither is `invalid_params` (`brain: choose a brain for each bot`). `avatar` (D-05) is a preset key as in `bot.create`; absent, the preset's own avatar. All bots start personal and sandboxed; suggested skills grant nothing. A durable receipt makes retries return the original result, including after reconnect/restart; existing bots without a receipt give Conflict. |
| `bot.create` | request | `{ name, avatar? ("preset:<slug>": "preset:boss", or the pixel builder's "preset:px1-<base36>"), instructions?, personality?, model?, modelPresetId?, brain?, backupBrain?, tools?, skills?, allowedDevices? ("all" or device ids), visibility?, sharedWith? (user ids), sharedDevices? (device ids or null), ownerCanRead?, sharedMemory?, safetyPreset? ("cautious" \| "balanced" \| "full_access") }` → `{ bot, warnings? }`: a new bot owned by the caller, any enabled user. It starts `sandboxed` and `personal`. Any bot owner may use their own API providers, shared API brains, or their own isolated harness accounts, and share their own non-host bots with chosen enabled Hub users. Omitted lists start empty (no tools, no devices). `personality` is the bot's voice and tone (≤4000 characters, appended after its instructions), and may hold tab and newlines only. `backupBrain` is the brain a run moves to when the main brain is unavailable (failover lands in OB-43): validated exactly like `brain`, and refused when it equals the main brain. `sharedWith` names the chosen enabled users; each gets a separate conversation if they have none (`conversation.created`). Empty revokes all grants; `visibility` alone never grants access. InvalidParams names the field for an unknown tool or skill or a device the caller can't reach, or a named model they can't use; NotFound for a provider they can't use; Conflict past 64 bots |
| `bot.update` | request | `{ botId, …any bot.create field }` → `{ bot, warnings? }`: changes the caller's own bot, with `bot.create`'s rules (NotFound for anyone else's, a shared one included). Omitted fields stay. Only names the change adds are checked, so a bot keeps a tool, skill or device it already lists. `personality` follows the same rule as `instructions`; `backupBrain: null` clears the backup brain. Turning it `shared` opens a conversation for each member who has none with it. `safetyPreset: null` clears the preset, leaving each device's own policy alone. A change to the bot's brain (runtime/harness, account, provider, `model`, `modelPresetId` or `reasoningEffort`) stores a `brain` divider in each of the caller's non-archived conversations with it that has a message, sent as a `message.created` (OB-62). NotFound for an unknown or archived bot |
| `bot.delete` | request | `{ botId }` → `{ deleted }`: the caller's own bot only (false for anyone else's). Deletes the bot and every chat led by it, for every user, in one operation (OB-66): each chat gets `conversation.deleted` on its own owner's stream, a group where the bot was only a participant keeps its chat and loses the bot from its participants (`conversation.updated`), its routines, memory rows and runs go with it, and every user whose list held it gets `bot.deleted` so `bot.list` is read again. A user left with no conversation gets one with the oldest bot they can still see. Audit rows stay (INV-20). False for an unknown or archived bot; Conflict for the caller's `primary` bot (Boss is required, D-03; it can still be renamed and re-avatared) |
| `bot.reorder` | request | `{ botIds }` → `{ botIds }`: the caller's own order for their bot list, top first (OB-86). Any signed-in user, for the bots `bot.list` shows them; an id they can't see, or a repeat, is dropped rather than refused, and the result is the order as stored. Per user: a shared bot sits wherever each person put it. `bot.list` then lists in that order, and a bot it doesn't name keeps its default place after the named ones. A deleted bot leaves the order with it |
| `bot.memberConversations` | request | `{ botId }` → `{ conversations: Conversation[] }` (≤200): other users' live conversations with the caller's **shared** bot, active since its `ownerReadSince`, newest first. NotFound when the bot isn't the caller's, isn't shared or hasn't *owner can read* on (alike) |
| `bot.readConversation` | request | `{ botId, conversationId }` → `{ conversation, messages }`: one of those, with only the messages sent since `ownerReadSince`. Each call writes a `conversation.read_by_owner` row into the **member's** audit log (they see it in `audit.list`). NotFound as above, or for a conversation with another bot |
| `device.lookup` | request | `{ userCode }` → `{ request: { name, keyFingerprint, requestedAt, expiresAt } }`: a device asking to join |
| `device.approve` | request | `{ userCode, checkCode, name? }` → `{ deviceId }`. The check code (carried in the link's `#code=…&check=…` fragment in OB-104, or typed off the device) must match the request's key |
| `device.deny` | request | `{ userCode }` → `{ denied }` |
| `device.revoke` | request | `{ deviceId }` → `{ revoked }`: revoke one of your own devices; its key stops working and its live connection closes (INV-17). Needs step-up (an active signed-in session). |
| `device.delete` | request | `{ deviceId }` → `{ deleted }`: permanently delete one of your own devices (active or revoked); closes any live connection, removes its shares, MCP pins and device facts, prunes it from bots' explicit device lists and scoped sandbox paths, and emits `device.deleted` to the owner and any sharees. Audit and chat history stay. Needs a live trusted session (step-up). |
| `memory.pending` | request | **Deprecated (OB-59):** profile memory moved into the wiki, so the Settings screen has no `USER.md`/`MEMORY.md` editors and a bot has no `memory_update`. The method stays for old staged writes and existing clients. `{}` → `{ writes: PendingMemoryWrite[] }`: the caller's memory writes waiting for a decision (SEC-25), oldest first (≤256; the Hub keeps at most 50 a user). A `PendingMemoryWrite` is `{ id (mwr_…), botId, runId?, target: "user" \| "bot" (USER.md or the bot's MEMORY.md), action: "add" \| "replace" \| "remove", text? (the note to save, ≤512), current? (the note a replace or remove targets, as it was when staged), reason: "tainted" \| "unattended" \| "approval", taintSources, createdAt }`. A `memory_update` is staged, not saved and not dropped, when its run had read untrusted content, ran unattended (a routine), or `BOKY_MEMORY_WRITE_APPROVAL` is on. Text is model output: render it as text |
| `memory.approve` | request | **Deprecated (OB-59):** profile memory moved into the wiki, so the Settings screen has no `USER.md`/`MEMORY.md` editors and a bot has no `memory_update`. The method stays for old staged writes and existing clients. `{ id }` → `{ approved: true }`: save a pending write as its run would have, with its provenance and the approval time. NotFound, alike, for an unknown or someone else's id or a bot the caller can no longer use; `Conflict` for a replace or remove whose note changed or went since it was staged (it stays pending until rejected); InvalidParams when the document is full or the text fails the injection scan |
| `memory.reject` | request | **Deprecated (OB-59):** profile memory moved into the wiki, so the Settings screen has no `USER.md`/`MEMORY.md` editors and a bot has no `memory_update`. The method stays for old staged writes and existing clients. `{ id }` → `{ rejected }`: drop a pending write; false for an unknown or someone else's id |
| `skill.proposals` | request | `{}` → `{ proposals: SkillProposal[] }`: the caller's skill drafts waiting for a decision (H-42), newest first. A `SkillProposal` is `{ id (skp_…), botId, runId, kind: "new" \| "refine", name, description, content (the whole SKILL.md, ≤32 KiB), hash (sha256 hex of content), diff? (refine: a line diff from the installed SKILL.md), tainted, taintSources, reviewFindings? (SEC-42: the names of the injection rules the automated review matched in this draft — never the matched text — absent when it reads clean), createdAt }`. Content is model output about a run that may have read untrusted text: render it as text; a `reviewFindings` entry is what the owner should look at, but nothing installs without their approval either way |
| `skill.approveProposal` | request | `{ proposalId, hash }` → `{ name }`: install the draft, if `hash` is the one shown. A new skill is pinned (source `learned`) and enabled on the bot whose run drafted it; a refinement replaces the learned skill's SKILL.md, only if it is still the version the draft was made against (else `Conflict`). Hub owner only; needs step-up (an active signed-in session) |
| `skill.rejectProposal` | request | `{ proposalId }` → `{ rejected }`: drop a draft; false for an unknown or someone else's id |
| `skill.curatorProposals` | request | `{}` → `{ proposals: SkillCuratorProposal[] }`: the curator's (K-03) proposals waiting for the owner's decision, newest first: at most 20 are pending per user (the review drafts nothing more until some are decided), and a listing stops before 768 KiB, so a full inbox of large merges still fits a frame (the oldest wait for the next listing). A `SkillCuratorProposal` is `{ id (skc_…), kind: "merge" \| "remove", name (for a merge: the skill that replaces the sources; for a removal: the one that goes), sources (the skills a merge folds in, or the one a removal takes out), description (one sentence, ≤1024), content (a merge: the whole proposed SKILL.md, ≤32 KiB; a removal: empty), hash (sha256 hex of the canonical JSON `{"kind","name","sources","content"}`, keys in that order: the whole change, so one removal's hash can't approve another), diff? (a merge: a line diff from each source, in `sources` order), tainted (always true: the review read skill bodies, which are untrusted text), taintSources (always `["skill"]`), reviewFindings? (SEC-42: as on a `SkillProposal`, for a merge's text), createdAt }`. Render `content` and `diff` as text, never as markup |
| `skill.approveCuratorProposal` | request | `{ proposalId, hash }` → `{ applied: string[] }` (the names now installed): apply a curator proposal if `hash` is the one shown. A merge writes the proposed SKILL.md as one skill and takes the folded ones away, re-pointing the bots that had them; a removal deletes one skill. Both are refused with `Conflict` if a skill changed since the proposal was drafted, or if any skill it would take away is now pinned, disabled, or no longer covered by the opt-ins (`includeInstalled`, `includeBundled`): those are checked again at approval, not only when the review drafted it. A merged skill is recorded in the skills lock as `learned` from its proposal, whatever its sources were; a removed or folded skill is remembered, so startup does not seed a removed bundled skill again (installing it again clears that). `NotFound` for an unknown id and for someone else's, alike; `Forbidden` for anyone but the Hub owner; `InvalidParams` for a hash that isn't the one shown. Hub owner only; needs step-up (an active signed-in session) |
| `skill.rejectCuratorProposal` | request | `{ proposalId }` → `{ rejected }`: drop a curator proposal; false for an unknown or someone else's id |
| `skill.curatorStatus` | request | `{}` → `{ skills: SkillCuratorEntry[], config }`: every installed skill with its use (at most 256), and the settings in force (K-03). A `SkillCuratorEntry` is `{ name, source: "learned" \| "git" \| "directory" \| "bundled", useCount, lastUsedAt (null if never read), pinned, disabled, wouldDisable (unused for `unusedDays` under today's settings), reviewable }`. Hub owner only |
| `skill.setSkillPinned` | request | `{ name, pinned }` → `{ entry }`: pin or unpin one skill (K-03). A pinned skill is never disabled, merged or removed. Hub owner only; needs step-up (an active signed-in session) |
| `skill.restoreSkill` | request | `{ name }` → `{ entry }`: bring a skill the curator disabled back, re-enabled on the bots it was taken from (K-03). Its files were never touched. `Conflict` if it is not disabled. Hub owner only |
| `skill.setCuratorConfig` | request | `{ config }` → `{ config }`: change the curator's settings (K-03) — `enabled`, `unusedDays`, `reviewEnabled`, `includeInstalled`, `includeBundled`. Defaults: on, 90 days, the review **off** (it sends skill text to the owner's model provider, so it is opt-in), both opt-ins off. Hub owner only; needs step-up (an active signed-in session) |
| `routine.list` | request | `{}` → `{ routines: Routine[] }` (≤50): the caller's routines (H-30), soonest next run first, paused ones last. A `Routine` is `{ id (rtn_…), userId, botId, conversationId, title, prompt (≤4000), cron, timezone, enabled, nextRunAt?, lastRunAt?, lastRunId?, lastStatus? ("succeeded" \| "failed" \| "cancelled" \| "skipped" \| "missed"), createdInRunId?, tools? (the bot's tool set when it was created, SEC-33), createdAt, updatedAt }`. `cron` is five fields (`minute hour day-of-month month day-of-week`; numbers, `*`, ranges, steps, lists, `JAN`–`DEC`, `SUN`–`SAT`) read in `timezone` (IANA). Title and prompt may be model text: render as text |
| `routine.create` | request | `{ botId, conversationId?, title, prompt, cron, timezone, enabled? }` → `{ routine }`: a routine on a bot the caller can use; without `conversationId` the Hub starts a conversation with the bot for it, and the Hub records the bot's current tools so a run never gains a tool added later (SEC-33). InvalidParams names the field (a cron the Hub can't read or that runs more often than every 5 minutes, an unknown timezone, a conversation with another bot); NotFound for a bot or conversation the caller can't see; Conflict past 50 routines |
| `routine.update` | request | `{ routineId, title?, prompt?, cron?, timezone?, enabled? }` → `{ routine }`: edit, pause (`enabled: false`) or resume the caller's own routine; omitted fields stay. Pausing cancels the routine's run in progress (the kill switch, SEC-33). NotFound for someone else's |
| `routine.delete` | request | `{ routineId }` → `{ deleted }`: false for an unknown or someone else's id. Cancels the routine's run in progress first (SEC-33). Its past runs stay in their conversation |
| `routine.runs` | request | `{ routineId, limit? (1–100, default 20) }` → `{ runs: Run[] }`: the routine's latest runs, newest first. NotFound for someone else's |
| `push.config` | request | `{}` → `{ publicKey }`: the Hub's VAPID public key (H-31), base64url of its 65-byte point, for `pushManager.subscribe` |
| `push.subscribe` | request | `{ endpoint (https, ≤1024), keys: { p256dh (base64url, 65-byte point), auth (base64url, 16 bytes) }, content? ("none" \| "preview", default "none") }` → `{ subscriptionId (psh_…) }`: registers this browser or UnifiedPush distributor for wake-ups, bound to the authenticated user and session. `content: "preview"` opts in to the v1 payload (bot name, kind, ids and a cleaned ≤160-character body, at most 2 KiB; AA-03); content-free stays the default and is also the fallback when an event is not this user's. The same endpoint again replaces its keys and content mode. Forbidden without a signed-in session (the setup token); Conflict when the user already has 10 endpoints |
| `push.unsubscribe` | request | `{ endpoint (https, ≤1024) }` → `{ removed }`: stops waking the caller's own endpoint; false if they had none |
| `registry.list` | request | `{}` → `{ entries: RegistryEntryView[] }` (≤256): what the signed index offers (H-52), with whether each is installed and whether the disk tree still matches the pin. A `RegistryEntryView` is `{ name, description (index text: render as text), kind: "skill" \| "plugin", version?, source (`{ kind: "bundled" }` or `{ kind: "git", url }`), hash? (`sha256:` of the exact tree), installed, updateAvailable }`. Anyone authenticated may browse |
| `registry.install` | request | `{ name }` → `{ name }`: install the entry. Bundled entries are already on disk, so this only confirms them; git entries are cloned, refused unless they hold exactly the named skill and match the pin, and locked by URL and commit like any other install (SEC-24). Hub owner only (Forbidden for a member); needs step-up (an active signed-in session). NotFound for an unknown name; Conflict when the entry is not installable yet or what was fetched does not match the index |
| `mcp.list` | request | `{ deviceId }` → `{ servers: McpServerView[] }` (≤64): the MCP servers seen on one of the caller's **own** devices (SEC-41). A `McpServerView` is `{ deviceId, server, mode: on\|ask\|off, tools: [{ name, status: approved\|pending, hash, description, changed }] }` (≤128 tools). `hash` is sha256 of the canonical JSON of the tool's spec as the Hub offers it; `description` is what a model is shown for the pending version when there is one (else the approved one), cut to 1000 characters (`mcp.tool` has it whole); `changed` means an approved version exists and differs. Descriptions are the server's text: render them as text. NotFound for a device the caller doesn't own, shared or not (alike) |
| `mcp.tool` | request | `{ deviceId, tool }` → `{ approved, pending }`: one MCP tool's whole `ToolSpec`s on one of the caller's own devices (SEC-41), approved and pending, each null when there is none: everything the hash covers, so the owner can compare before approving (`mcp.list` cuts descriptions). The server's text: render it as text. NotFound, alike, for an unknown tool or a device the caller doesn't own |
| `mcp.approve` | request | `{ deviceId, tool, hash }` → `{ approved }`: offer a new or changed MCP tool again, if `hash` is still the pending one. Step-up. False, alike, for an unknown tool, a device the caller doesn't own, or a stale hash |
| `mcp.setServer` | request | `{ deviceId, server, mode }` → `{ server }`: `on` follows the device's policy, `ask` asks for every call (Yolo too), `off` offers none of its tools. Step-up. NotFound, alike, for a server not seen on that device or a device the caller doesn't own |
| `device.facts` | request | `{ deviceId }` → `{ facts: DeviceFact[] }` (≤200): what the Hub knows about one of the caller's **own** devices (M-03). A `DeviceFact` is `{ key (\`auto:<name>\` or \`learned:<sha256>\`), kind: "auto" \| "learned", text (≤512), source, updatedAt }`. `auto` facts are the device's own report (untrusted); render text as text. NotFound for an unknown device or one the caller doesn't own, shared or not (alike) |
| `device.addFact` | request | `{ deviceId, text (1–512) }` → `{ fact }`: adds a learned fact to one of the caller's own devices (source `user`). Control, format and separator characters become spaces; the same text again is the same fact. NotFound as above; InvalidParams for text that is empty once cleaned, or a device with 50 learned facts already |
| `device.removeFact` | request | `{ deviceId, key }` → `{ removed }`: removes a learned fact. `auto:` facts can't be removed (the next report writes them back); false for an unknown key or device, or one the caller doesn't own |
| `memory.list` | request | **Deprecated (OB-59):** profile memory moved into the wiki, so the Settings screen has no `USER.md`/`MEMORY.md` editors and a bot has no `memory_update`. The method stays for old staged writes and existing clients. `{}` → `{ user: MemoryDoc, bots: MemoryBotDoc[] }` (≤256): the caller's profile memory (M-01/M-02, U-13): `USER.md` and one `MEMORY.md` per bot they can see. A `MemoryDoc` is `{ content, base }`: the notes, one per line, `""` when nothing is saved, and `base` the revision (`sha256:…`) the text was read at. A `MemoryBotDoc` is `{ botId, name, shared, content, base }`; `shared` means the document is the one everyone who uses the bot reads (H-20). `name` and `content` are the user's or the model's text: render as text |
| `memory.set` | request | **Deprecated (OB-59):** profile memory moved into the wiki, so the Settings screen has no `USER.md`/`MEMORY.md` editors and a bot has no `memory_update`. The method stays for old staged writes and existing clients. `{ target: "user", base, content }` or `{ target: "bot", botId, base, content }` → `{ content, base }`: replaces `USER.md` or one bot's `MEMORY.md` with a whole document, one note per line (U-13). Each line is cleaned of controls and bidi overrides and blanks are dropped, as `memory_update` does; a note past the note cap (400), a document past its cap (USER.md 1500, MEMORY.md 2500), or one with more than 200 notes is refused (InvalidParams), not cut. `base` is the revision `memory.list` reported for the document being edited; when the document is no longer that text the Hub answers Conflict and stores nothing, so a note saved in between is not lost. Stored as the user's own text (source `user`); empty content removes the document. NotFound for a bot the caller can't see (anyone else's private bot); Forbidden for a bot whose memory is shared, because each note there carries its author's name and a whole document could strip another member's. Returns the stored text and its new revision |
| `device.setPolicy` | request | `{ deviceId, mode: paranoid\|auto\|yolo }` (legacy `manual`/`cautious`/`ask`, `smart`, `off`/`bypass` accepted) or `{ deviceId, policy: DevicePolicy }` → `{ device }`: how calls on one of the caller's own devices are decided (H-13). Step-up. NotFound for a device the caller doesn't own (a shared one is its owner's to set) |
| `device.share` | request | `{ deviceId, targetUserId, shared }` → `{ device }`: shares one of the caller's own devices with another active user, or stops. Step-up. NotFound as above; InvalidParams, alike, for themself or an unknown or disabled user |
| `device.setBotOnly` | request | `{ deviceId, botOnly }` → `{ device }`: marks one of the caller's own devices as one the owner works on through bots (SB-05). A command that asks for root on the host (`sudo`, `doas`, `pkexec`, `su`) runs there without asking, for the owner alone; on every other device it asks a person, every time. Step-up. NotFound for a device the caller doesn't own (a shared one is its owner's to set) |
| `user.setAvatar` | request | `{ avatar }` → `{ user }`: saves only the authenticated caller's avatar (DF-24). Same local preset / pixel-builder format as `bot.create`; URLs and uploads are refused. No target user id is accepted. The optional `User.avatar` is returned by `client.auth`; `/api/auth/state` and the existing owner-only `/api/auth/members` include it too. Absent means the existing fallback. |
| `user.setApprovalMode` | request | `{ mode }` → `{ user, devices }`: the caller's approval mode, applied to every device they own that is on a mode; a device set risk by risk only takes whichever of its own and the mode's setting is stricter, per risk (a mode never loosens it). New devices and the Hub's own tools follow the mode. Step-up |
| `device.revokeProxyTokens` | request | `{ deviceId }` → `{ revoked }`: ends every LLM proxy token one of the caller's own devices issued so far, without unpairing it; false for a device the caller doesn't own |
| `usage.get` | request | `{ targetUserId?, days? (1..31, default 7) }` → `{ days: { day, requests, inputTokens, outputTokens }[], dailyTokens \| null }`: the caller's LLM proxy use per UTC day with any use, newest first, and their budget. Another user's only for the owner (NotFound otherwise) |
| `usage.setBudget` | request | `{ targetUserId, dailyTokens \| null }` → `{ dailyTokens }`: a user's daily proxy token budget; null removes it. Owner only (Forbidden otherwise). Step-up |
| `audit.list` | request | `{ botId?, kind?, runId?, deviceId?, tool?, since?, until?, beforeId?, limit? (1..500, default 100) }` → `{ entries: AuditEntry[] }`: the caller's own audit rows, newest first (≤500). `botId` and `kind` narrow it to one bot's activity and one kind (SB-07); they only ever narrow the caller's own rows. A row carries an optional `summary`: one readable line about what happened, written by the Hub, never an argument or a secret. No arguments, no `detail` |
| `task.list` | request | `{ state?: "working" \| "settled", botId? }` → `{ tasks: Task[] }` (`TASKS_MAX = 200` active `working` tasks; settled history is not counted against the cap): lists the owner's background tasks, working first then newest updated. Owner only; returns `Forbidden` if the caller is a member or the `projects` feature switch is off |
| `task.get` | request | `{ taskId }` → `{ task: Task }`: fetches one background task thread by id (`NotFound` for unknown IDs) |
| `task.create` | request | `{ title? (≤200, plain text; derived from prompt if omitted), prompt (≤8000), botId, scheduledAt? }` → `{ task }`: creates a dedicated `topic` conversation (`expiryDays: null`) and a `Task` authored by `{ kind: "user" }`. Runs asynchronously right away unless `scheduledAt` is in the future. Emits `conversation.created` and `task.updated` |
| `task.update` | request | `{ taskId, title?, state?: "working" \| "settled", scheduledAt? \| null }` → `{ task }`: renames a task (updating its thread title), transitions between `"working"` and `"settled"` (`settledAt` set when settled), or updates/clears `scheduledAt` before the task has run (`Conflict` if `lastRunId` is already set). Emits `task.updated` |
| `task.handoff` | request | `{ taskId, botId, note? (≤4000) }` → `{ task }`: stops any active run on the thread, reassigns the lead bot on the task conversation, clears native runtime session state, appends a `brain` context boundary divider message, updates `botId`/`handedOffFromBotId`, marks `working`, and kicks off a new run for the receiving bot. Emits `conversation.updated`, `message.created`, and `task.updated` |
| `task.run` | request | `{ taskId, prompt? }` → `{ task }`: stops any active run on the thread, clears `scheduledAt`, marks `working`, and immediately starts a fresh background run with `prompt` (or the task's stored prompt). Emits `task.updated` |
| `task.delete` | request | `{ taskId }` → `{ ok: true, taskId }`: cancels any active run on the thread, deletes its conversation (and task row via cascade), and emits `task.deleted` |
| `brain.swarm.set` | request | `{ brain: BrainRef, allowSwarm: boolean }` → `{ brain, allowSwarm }`: toggles per-brain background swarm mode (owner only; step-up: an active signed-in session, either direction) and writes a `brain.swarm` audit record |
| `brain.share.list` | request | `{ brain?: BrainRef }` → `{ shares: BrainShareView[], recipients: [{ userId, displayName }] }`: the grants on the caller's own brains, and who they can share with |
| `brain.share.upsert` | request | `{ brain, targetKind: "user" \| "all_members", targetUserId?, allowedModels = null, dailyLimitUsd = null, monthlyLimitUsd = null, confirmTosRisk? }` → `{ share }`: shares one of the caller's own brains, or changes that grant (step-up: an active signed-in session). NotFound for anyone else's brain; Conflict with `TosBanRiskErrorData` (`trigger: "share_brain"`) for a personal subscription until `confirmTosRisk: true` |
| `brain.share.remove` | request | `{ shareId }` → `{ removed }`: takes back the caller's own grant, from the recipient's next model call |
| `brain.spend.summary` | request | `{ brain?: BrainRef }` → `{ owned, received }`: spend per recipient on the caller's brains (day, month, total, tokens, runs, caps), and the caller's own budget on brains shared with them |
| `hub.status` | request | `{}` → `{ startedAt, lastBeatAt, intervalMs, downtime }`: the Hub's own liveness (H-85). `lastBeatAt` moves every minute; `startedAt` is this boot's first beat. `downtime` is `{ from, to, ms }` for the gap before this boot, or null when there was none or it was shorter than two intervals. The screen shows the gap, never a guess |
| `event` | notification (Hub → client) | one `Event` |
| `ping` | request (both ways) | `{ t? }` → `{ t }` |

- `chat.send` without `conversationId` goes to the bot's main chat and then needs `botId`
  (OB-61: it is created on first use; `botIds` starts a topical group chat instead).
  A `Conversation` is `{ id, userId, botId, title, createdAt, updatedAt, archivedAt?, participantBotIds?, kind?, expiryDays? }`:
  `kind: "main"` is the user's one continuous chat with a bot and `"topic"` a one-off chat
  (absent reads as `"topic"`, so every older conversation is one); `expiryDays` is a topic's
  idle days before the Hub archives it (`null` never; absent is 7).
  A topic whose last message is older than its `expiryDays` is deleted by an hourly Hub
  sweep (and at startup), with its messages and events (OB-66); a chat with a run going or
  an approval waiting is left for a later sweep.
  `clientMessageId` is an idempotency key: resending the same one after a reconnect doesn't post twice.
- **Sending while the bot works (OB-63).** `chat.send` to a conversation whose run is still going does
  not fail: the message is stored as a normal user message and put on that conversation's waiting list.
  An API-brain run takes waiting messages as extra user turns before its next model call ("steering");
  a harness brain, or a run already past its last model call, answers them in one follow-up run when
  it ends. A message a run has taken stops being `waiting` (`message.updated` without the flag); the
  flag itself is event-only and the list is in memory, so a Hub restart leaves those messages stored
  but unanswered. `conversation.restart` drops the waiting list's steer claim and keeps the messages,
  and the fresh run answers them.
- There is no `deviceId` on `chat.send`. The device the user is chatting from (the default tool target)
  comes from the authenticated connection: a client session bound to a paired device (H-12). A client
  can't pick it.
- `approval.respond` must echo the approval's `argsHash`. The Hub rejects a decision whose hash doesn't
  match the pending call, so an approval only ever covers the exact arguments the user saw. Decisions are
  single use and expire to deny.
- **Tasks (background task threads).** Every `task.*` RPC is client-role only (INV-03: from a node
  it returns `MethodNotFound`) and owner-only (`Forbidden` before any lookup for members, or
  "Tasks are turned off for now" when the `projects` feature switch is off). Each task owns a
  dedicated non-expiring `topic` conversation (`conversationId`) that runs asynchronously in a
  decoupled background concurrency pool (`DEFAULT_MAX_ACTIVE_TASKS_PER_USER = 8`) so main chat remains
  free. The Hub also exposes four snake_case tools (`task_spawn`, `task_list`, `task_handoff`,
  `task_settle`) exclusively to the owner's active bots when Tasks are enabled (`bot.userId ===
  ownerId`), letting bots spin up background tasks, hand tasks to other bots, and settle finished
  work against the exact same Hub service and validation rules.
- **Image attachments (U-23).** Not a method: `GET /api/attachments/<id>`, over the Hub's same-origin HTTP
  API, carrying the bytes of one attachment a `Message` or a `TraceStep` references. It answers only for the
  session that owns it (401 without a signed-in session, 404 for an unknown id or another user's, alike), with
  the media type the Hub validated and nothing else.
- **A person's uploads (OB-47).** Also not a method: `POST /api/uploads?name=…` takes one file's raw bytes
  (cookie session, same-origin `Origin`, capped by `BOKY_UPLOAD_MAX_BYTES`, images at 5 MiB) and answers
  `{ id, mediaType, size, name }`. The id then goes in `chat.send`'s `attachments`; see "A person's uploads"
  above for the type, name, claim and model rules.
- **Secret entry (P-08).** A bot that needs a key or password raises a `SecretRequest`: `{ id (srq_…), userId,
  botId, runId, conversationId, callId, label, purpose, use, tainted, taintSources?, status:
  pending|submitted|cancelled|expired, createdAt, expiresAt, resolvedAt? }`. `label` (≤128, trimmed) and `purpose`
  (≤500) are the model's words: render them as text. They, the store `name`, the file `path` and the provider
  `name` refuse control characters, every Unicode format (`Cf`) character and variation
  selectors (`U+FE00–FE0D`, `U+E0100–E01EF`, or a run of two or more `U+FE0E`/`U+FE0F`) — bidi overrides and isolates,
  zero-width and word-joiner characters, tag characters and the BOM — so the card reads as what it says. `use` is where the value will go, written by the Hub and enforced by the tool that later
  uses the handle (H-61–H-63), so the card leads with it: `{ kind: "provider", preset?, host?, name? }` (the key goes
  only to `host`; required unless `preset` is a catalog entry with a fixed address, `presetHost(preset)`, and then
  equal to it), `{ kind: "http", host }` (https only, port 443 unless `host` names one; a bare lowercase host,
  optional port, written as a URL parser reads it (not `0x7f.1` or `2130706433`): no scheme, path or userinfo; the Hub sends through its egress rules, INV-19, so a loopback or private address needs the operator's allow-list whatever the card says),
  `{ kind: "store", backend: bitwarden|openbao, name }`, `{ kind: "file", deviceId, path }`, or (OB-92)
  `{ kind: "terminal", sessionId (term_…), deviceId, command? }`: a **sudo** password, typed once by the node into
  a terminal session (RA-19) followed by Enter, never stored and never a handle. The bot passes only
  `use: { kind: "terminal", sessionId }`; the Hub fills in the device from its own record of sessions this run, or
  this bot in this conversation, opened, on a device the user owns (a shared one is refused), with the bot still
  resolving to `host` (the node's `maxSandboxMode` included) and the device's live policy for
  a `terminal_send` there not `deny`. A node whose
  `node.hello` doesn't list `terminal.secret` in `features` is never sent it: `unsupported` from the Hub. The node
  then probes the session (`terminal.secret` `probe`, below): no card unless its foreground is the system's setuid
  sudo waiting with echo off; a probe that raises no card counts against the run's three requests. `command`
  (≤4,096: render as text) is that sudo's whole `/proc/<pid>/cmdline` as the node read it, never the model's
  words, each argument shell-quoted (`$'…'` escapes for controls and invisible characters); a longer one gets no
  card, never a clipped one. On submit the Hub checks all of that again and sends `terminal.secret` `enter` with
  the sudo the probe found; the node types only if the same one is still waiting. The model gets
  `{ entered: true }`; the value is masked, at any length, in that session's later output (and Hub-wide from 8
  characters, SEC-23). `secret.keep` refuses a `terminal` use. A terminal request carries `delivery`:
  `submitting` (being typed; it takes no second submit and no cancel, and the expiry doesn't end it), then
  `entered` (status `submitted`), `not_entered` (`cancelled`: refused, nothing typed) or `unknown` (`submitted`:
  the node's answer was lost after the value left the Hub, so it may have been typed; a Hub restart mid-delivery
  ends here too). `secret.submit` and `secret.cancel` return `{ status, delivery? }`. A value longer than
  16,383 characters is InvalidParams and the card stays open. Linux nodes only; any other refuses `unsupported`.
  Only a client whose `client.hello` lists the feature `secret.terminal` gets the `secret.requested` and
  `secret.resolved` events of a terminal request: an older client's strict parse has no `terminal` use.
  OB-95 adds `{ kind: "sudo", deviceId }` to `SecretUse`: a run-scoped sudo password for Linux devices the user
  owns (same gating as `terminal`: owner-only device, live `host` mode, device policy not `deny`,
  counts against the per-run cap). It requires both a connected client whose `client.hello.features` lists
  `secret.sudo` (`CLIENT_FEATURE_SECRET_SUDO`; otherwise refused with no card, and `EventStream` hides `sudo` cards
  from older clients) and a node whose `node.hello.features` lists `shell.sudo` (`NODE_FEATURE_SHELL_SUDO`). On
  submit the Hub holds the password in memory only (Buffer-backed, zeroed when the run reaches any terminal state or
  on Hub restart), keyed by `(userId, runId, deviceId)` and bound to `botId` (inherited by same-bot subagent runs);
  later `secret_request` sudo calls for that run and device return immediately with no card. SV-12: when the run
  holds nothing for the device yet and the user saved an active `sudo` vault item for it that this bot may use
  (newest first), the request passes the same gates, then holds that password for the run with no card (a
  `vault.used` and a `secret.sudo` audit row, never the value). Once the run's password was retired (rejected,
  anomaly or the cap), the next request shows a card: a saved password is never retried on its own. When that run dispatches
  a host-mode `shell` call whose command names `sudo`, or a call to a terminal session that run opened, to that
  device, the Hub
  attaches optional `ToolCallParams.sudo` (`{ secret }`, included in `TOOL_CALL_SIGNED_FIELDS` when present, never
  in `args`, only to a `shell.sudo` node). The node gives that `shell` command a PTY only as its controlling
  terminal (stdin `/dev/null`, stdout/stderr pipes, `setsid -c <bash|sh> -m -c`, `TIOCEXCL`) and types the password
  only when `checkSudoPrompt` passes, once per command; sudo asking again is interrupted (`sudo_password_rejected`),
  sudo in a pipeline fails fast (`sudo_in_pipeline`), and anything that looks like tampering is `sudo_anomaly`. It
  reports `tool.result.sudo`; the Hub counts entries and retires the password on `drop` or after
  `MAX_SUDO_AUTO_ENTRIES_PER_RUN` (20) per run (then `sudo_password_dropped` until a new card). The password is
  masked case-insensitively, across line breaks and cursor movement, at any length, on node and Hub.
  `tainted` says the run had read untrusted content, so the request may not be the user's own idea. A
  `SecretRequest` never holds the value, so neither does any event or the replayed log.
  The bot asks through the Hub tool `secret_request` (H-61), only if its tool list names it, and never from a
  routine's run (nobody is there to answer). A run has at most one request pending and raises at most three. The
  model gets back the handle (`vlt_…`) and the label; the Hub dereferences the handle only for its user and only
  for a use with the same destination as the card's (the provider's host, the `http` host with `:443` as its
  default, the store backend and name, or the device and path). The Hub tools that do so (H-62) are
  `secret_add_provider` (a provider whose https base URL is on the bound host), `secret_http_request` (the bound host
  through INV-19's egress rules, `BOKY_HTTP_REQUEST_ALLOW` for private ranges; a redirect is refused) and
  `secret_write_file` (the bound device and path, through `files_write`, after an approval a person gives in every
  mode, YOLO included; the card and the audit row hold the handle, only the node call's args the value).
  A `store` handle is used by the owner-only Hub tool `secret_save { handle }` (H-63), which takes the backend and
  name from the card's binding, never from the model, and always asks the owner, Yolo included.
- **Quarantine (P-09).** A credential a run comes across (in tool output, the user's message, the answer, a
  memory write or stored history) is held in a temporary vault slot, and a placeholder goes where it would have
  gone (H-64). Its owner gets a `SecretQuarantine`: `{ id (q_…), userId, runId?, botId?, kind:
  api_key|private_key|password|token, label, source, placeholder, status: pending|kept|discarded|expired,
  createdAt, expiresAt, resolvedAt? }`. `userId` is the source's owner (the device's owner for a device read,
  the run's user otherwise), the only one who may keep or discard it. `runId` is absent when a sweep of stored
  history found it (H-65). `botId` is the bot a kept value is bound to (H-61): the run's, or for a sweep the
  stored conversation's or memory note's; a hold with no bot (a user-wide memory note, an audit summary) can
  only be discarded. `label` (≤64) is the detector's ("OpenAI-style key"), from the rule that matched.
  `placeholder` is always `quarantinePlaceholder(label, id)`, `[secret held: <label>, q_…]`, so it holds nothing
  from the value. `source` is where it was found: `{ kind: "file", deviceId, path }` (`path` as for a
  `SecretUse` file), `{ kind: "url", url }` (http or https; scheme, host and path only, written as a URL parser
  writes it: no userinfo, query or fragment, which may themselves hold a credential), `{ kind: "tool", tool,
  deviceId? }` (`shell`, an MCP tool `mcp_<server>_<tool>`, a subagent, a memory write) or `{ kind: "message" }`.
  A URL's path can hold a credential too (`/bot<token>/getUpdates`, a webhook secret), and so can a file `path`
  or a `tool` name: `url`, `path` and `tool` are untrusted, and the Hub runs H-64's detector and `logger.scrub`
  over each before it builds a `SecretQuarantine` or `SecretSourceRecord`, replacing a hit with the placeholder
  or cutting the URL down to its origin (INV-07).
  Detection is heuristic: no event here means nothing was *detected*, not that no secret got through.
- **LLM proxy (H-18).** Not part of the WebSocket protocol: plain HTTP at `/api/llm/v1` (`GET /models`;
  `POST /chat/completions` in the OpenAI chat-completions format; and, for coding CLIs, H-18b, `POST /responses`
  in the OpenAI Responses format and `POST /messages` in the Anthropic Messages format — all streaming included),
  for programs on a device.
  The API key is a token the device signs itself, `bkp1.<deviceId>.<issuedAt>.<expiresAt>.<sig>` over
  `proxyTokenSigningInput({ hubKeyId, deviceId, issuedAt, expiresAt })`, living at most 24 hours
  (`mintProxyToken` in `@bokybot/node`); the Hub checks it on every request, so a revoked device or disabled
  user stops at once, and `device.revokeProxyTokens` ends the tokens a device issued so far without unpairing
  it. Tokens found in tool output are redacted before the trace and the model see them.
  `model` is `<providerId>/<model>` on a provider the device's user may use, or `bot/<botId>` for one of their
  own or shared bots (DA-05): a served bot runs through the agent loop and its final turn is returned, metered
  and audited the same way, and only the request's last user message is used. The body is parsed, never
  forwarded, so it can't name a URL or key. Text content only; sampling settings are not passed on. Each
  request is metered (the provider's token counts, else an estimate) and audited (`llm.proxy`). With a budget, a
  request reserves its input plus up to 32 000 output tokens before it starts and is stopped (`finish_reason:
  length`) once it has produced them; a user with no room left gets 429 `insufficient_quota`. At most 4
  requests run at once per device and 8 per user; while usage can't be recorded, requests get 503. Errors are OpenAI-shaped and never carry the provider's text.
- **Approvals (H-13).** A call is decided by its target device's policy (set by the device's owner; a user
  the device is shared with runs under it), or for the Hub's own tools by the run user's mode. Per risk it is
  `auto`, `ask` or `deny`; on a tainted run, `auto` above read becomes an ask unless the risk is in
  `autoWhenTainted`. The modes are presets (see `docs/approvals.md`): *Paranoid* asks before every write, exec and
  destructive call; *Auto* (the default for a user who never chose) sends everything that would ask
  (tainted, destructive, root, secret-place, background) to Boss (`judge`), which approves by default
  and asks the person only with a plain-English `bossReason` on the approval; *Yolo* runs everything. An ask stores an `Approval` (its `callId` is the one the call is sent with),
  emits `approval.requested`, and sets the run to `awaiting_approval` until it is answered, expires (5
  minutes) or the run ends. A call on a device shared with the run's user is decided by the device's
  owner (OQ-01): the approval carries `deciderId`, its events go to that user only, and the run's user
  can't answer it (their run waits). `scope: always_device` sets that risk to `auto` on the device and
  never touches `autoWhenTainted` (only `device.setPolicy` does); only the device's owner may use it,
  never for a destructive call, never for a card the Hub raised itself (H-62's `secret_write_file`,
  approved one at a time), and it needs step-up. Once a person has denied 3 asks of one run, its
  further asks are refused without asking. A pending approval whose run is gone (a Hub restart) is
  cancelled at startup, except a card run's (H-77): it carries `cardId`, waits 24 hours rather than five
  minutes (Sarel 2026-10-13), and survives the restart. Answered then, it is used once, by the resumed run
  asking for the same `callId`, `runId`, `deviceId` and `argsHash`; a mismatch or a second use is refused.
  Policy, sharing and mode changes are audited (`policy.changed`,
  `device.shared`, `mode.changed`). RD-06: a `vault_fill_card` approval may also be answered
  `decision: self_entry` ("I'll type it myself"): it settles `self_entry` (a normal final status),
  approves nothing, widens no policy, and is refused for any other tool or with a scope.
- **Screen control for a session (RA-25, Sarel 2026-11-10: "Allow for a session").** A GUI-tool approval
  (`gui_screenshot`, `gui_mouse`, `gui_keyboard`, `gui_windows`) may also be answered with
  `scope: screen_session`: one yes lets that bot's GUI calls on that device and in that conversation run
  without a card for 10 minutes. It is not a policy change and never applies to a routine or any other
  unattended run, another bot, device or conversation, a card run, an MCP server's always-ask tool or any
  non-GUI call. The node's own deny-list (password managers, banking apps) still refuses. Every granted call
  is audited (`screen_session.used`; its dispatched call row says `grant_allowed`), the grant lives only in the
  Hub's memory (a restart ends it), and `approvals.screenSessionEnd` ends it at once.
- **The `privileged` risk (SB-05).** A `shell` call whose command line names a helper that asks for root on the
  host — `sudo`, `doas`, `pkexec`, `su` or `run0`, as any word of the line, behind a path, quotes or an escape — is
  its own risk. It fails towards asking, so the name as an argument (`grep sudo …`) asks too. It applies only to
  the `shell` tool, which runs as the device's own user: a `sandboxed` or `scoped` run's command line goes to the
  `sandbox` tool (SB-03), where `sudo` acts inside the container and the container's own policy applies. On a device the owner marked bot-only
  (`device.setBotOnly`) the privileged part runs unasked, for the owner alone, and the device's own policy still
  decides the call (so a tainted run still asks, INV-10). On every other device it asks a person, every time,
  YOLO included, and the approval model never decides it. The approval carries `privileged: true`, names the exact
  command, its working directory and its environment, and is approved one at a time: `scope: always_device` is
  refused for it. The classifier is a prompt, not a boundary — the node user's `sudoers` allow-list (SB-10a) is
  what really stops a command.
- **Provider catalog (H-46).** `PROVIDER_PRESETS` (in `@bokybot/protocol`, not a method) lists what the "Add
  provider" screen offers: a label, how it signs in (`api_key`, `none`, `subscription`), and the `kind` and `baseUrl`
  it fills into `provider.add`. A preset is a convenience, never trusted: `provider.add` checks it like typed input.
  The "on my own network" toggle is offered for every preset, but only to the Hub's owner, since a preset's address
  may resolve privately behind a proxy or a local mirror and only the owner may confirm that (BUG-03).
- **Providers (H-16).** `apiKey` is the only secret a client ever sends after auth, and it is inbound only:
  the Hub puts it in the vault, and no result carries it, its vault ref or the owner's user id
  (`ProviderView` has `mine` and `hasKey` instead). Everyone manages their own providers and nobody else's
  (SEC-60): another user's id reads exactly like a made-up one. `signIn`, `signInPoll` and `apiKeyRef` are
  the Hub owner's, and answer `Forbidden` to a member. A provider row is never shared (D-06); a brain on it
  can be (see "Shared brains").
  `provider.list` and direct proxy resolution expose only the caller's own providers.
  `shared` and `acknowledgeSubscriptionSharing` are no longer RPC fields; an old client
  sending them cannot grant access. The retired wire `scope` always reads `"user"` and grants nothing;
  migration 58 removes its storage column and audits each former provider share. A base URL on
  a loopback or private address needs `allowPrivateHost`; link-local and metadata addresses are always
  refused, and any other private refusal carries `{ reason: "private_host" }` in the error `data`, so the UI
  can point at the toggle (BUG-03). The `198.18.0.0/15` fake-IP range a proxy hands out (Clash, sing-box TUN
  DNS) is allowed automatically for the owner's provider hosts; a provider row of a member never reaches a
  private or proxy address (BUG-03). The confirmation is kept on the row (`privateHost`) and the address is
  re-checked on every request
  the Hub makes to the provider, so a name that later moves to a private address nobody confirmed, or to a
  metadata one, is not reached. A key is at least 16 characters with no spaces (leave it out for a server
  that needs none). `provider.test` lists models with `GET {baseUrl}/models` (at most 256 ids and 32 KiB
  are kept) and, with `chatModel`, sends one short message; its errors are codes (`bad_key`, `http_error`,
  `unreachable`, `timeout`, `bad_response`, `bad_address`, `chat_failed`), never the provider's response
  body: a `chat_failed` message carries at most the provider's own short error code, with the key cut out.
  Only the owner's test updates the stored model list, and only the owner can test a disabled provider.
  `Conflict` answers a 65th provider for one user and a second test while one is running.
  `bot.setModel` needs an enabled provider; it accepts any model until the provider has been tested, then
  only listed ones.
- **Reasoning effort (D-09, DF-21).** `Bot.reasoningEffort`, `bot.create`,
  `bot.update` and the Hub default accept `none`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max`, or null (inherit). Legacy `off` reads as `none`; migration 63
  normalizes existing bot, run and Hub-default rows without losing their preferences.
  Omitted updates keep the current value. The Hub default starts null.
  `ProviderView.reasoning` and `provider.test.reasoning` are optional records keyed by
  model id, with `{ levels: ReasoningEffort[], default?: ReasoningEffort }` per model.
  Codex `/models?client_version=...`, OpenRouter `/api/v1/models`, NanoGPT
  `/api/v1/models?detailed=true`, Vercel AI Gateway `/v1/models`, OpenCode Zen
  `/zen/v1/models`, and any compatible OpenAI gateway publishing structured effort
  metadata supply live capabilities, cached per provider for one hour and refreshed
  by `provider.test`.
  `provider.list` refreshes an expired cache before returning it. A successful live
  list is authoritative, including a model without levels (such as toggle-only or
  non-reasoning models); otherwise the Hub uses
  its vendored catalog and family fallback. Unknown endpoints/models have no knob.
  A bot override wins over the Hub default. A preference outside the supported list
  is clamped to the nearest level by rank (lower on a tie), without changing storage;
  a model without a knob gets no effort override. With no saved preference, a known
  model default is sent and reported by DF-12; otherwise it says provider default.
  The picker shows exactly the list
  plus Hub default, marks the model default and explains an unavailable saved choice.
  Responses sends `reasoning.effort`, Chat Completions (including NanoGPT and OpenCode
  Zen) sends `reasoning_effort`, OpenRouter and Vercel AI Gateway send
  `reasoning.effort`, and native Anthropic sends `output_config.effort` with adaptive
  thinking on supported models. Adaptive-only Claude models never receive a saved
  `budget_tokens`; older models retain their supported budget behavior.
  Each model request includes the bot name, provider display name, model id and the
  resolved effort (or explicitly says provider default); no URL, key or vault ref.
  `Run.reasoningEffort` (DF-12, optional) prefers the provider's reported effort
  (Responses `response.reasoning.effort`), else the resolved effort sent by the Hub.
  Absent means no override was sent. It follows fallbacks, is pushed with
  `run.updated`, and appears beside the model id in the chat header.
- **Named models (DA-02).** A `ModelPreset` is `{ id (mdl_…), userId, scope: "hub" \| "user", name, providerId,
  model, temperature?, thinkingBudget?, createdAt }`: a reusable provider-and-model reference with the sampling
  defaults many bots share. It holds no secret — the provider row has the base URL, the vault has the key.
  A user's is private; a Hub-wide preset shares model metadata only, never provider access. A bot may carry
  `modelPresetId` instead of `model`; every run resolves the stored bot's **owner**'s named model and provider,
  after checking the caller still has access to that bot. Sharing a bot authorizes that spending; the owner pays. The defaults reach the provider request:
  `temperature` on both adapters, and on Anthropic a set `thinkingBudget` enables extended thinking with
  `max_tokens` raised to fit it (thinking and a custom temperature are mutually exclusive, so the budget wins).
  The OpenAI-compatible family has no reasoning-budget knob, so it ignores `thinkingBudget`.
  A client sees `ModelPresetView`, which has `mine` instead of `userId` and never the vault ref.
- **Subscriptions (H-17).** A user can spend their own plan instead of a key: Grok (`xai`) and ChatGPT
  (`openai`). `provider.signIn` starts a device sign-in (Grok: RFC 8628; ChatGPT: OpenAI's own device login,
  the Codex CLI's): show `userCode` and
  `verificationUri` (always https on the provider's own host), then call `provider.signInPoll` no more often
  than `intervalMs` (faster polls answer `pending` without reaching the provider) until it isn't `pending`. A
  pending sign-in belongs to the user who started it and lives only in the Hub's memory. On `ok` the new
  provider has `auth: "oauth"` and `subscription`, is private to its owner, and talks only to that
  subscription's fixed endpoint through the Responses API. Its tokens stay in the vault, refreshed (and
  rotated) by the Hub. It can't be given an `apiKey` or shared. Sharing a bot that uses it
  spends the owner's plan; the bot-sharing form discloses that before saving (D-06). A
  subscription signs in with the provider's own CLI client unless the owner sets another (Sarel, 2026-10-10;
  `not_configured` is no longer returned), and is `disabled` by the kill switch (`BOKY_SUBSCRIPTIONS_OFF`), which also stops stored sign-ins. `provider.test` on one answers
  `subscription_refused` when the provider refuses the plan the API (some tiers do: add an API-key provider
  instead), and `signed_out` when the sign-in can't be refreshed or the switch is on.
- **Push notifications (H-31).** Standard Web Push (RFC 8030/8291/8292, S-07), no relay. A client asks
  `push.config` for the Hub's VAPID public key, subscribes with its browser or UnifiedPush distributor, and
  registers the endpoint with `push.subscribe`. The web UI is one such client: its service worker is served
  at `/sw.js` from the UI's directory, and the Settings screen subscribes and unsubscribes the browser. The
  Hub then sends a **content-free, encrypted wake-up**
  (`{"v":0,"t":"wake"}`) when a run finishes, an approval is needed (`Urgency: high`) or a routine
  finishes; the client fetches the real event over its authenticated connection. A subscription that asked
  for `content: "preview"` instead gets the v1 JSON from `docs/design/android-app.md` (AA-03): the kind
  (`message`, `approval`, `routine`, `note`), the conversation and bot ids, the bot's name and a cleaned
  body of at most 160 characters, capped at 2 KiB. An approval names the tool and device and never its
  arguments; every field is encrypted to that one device, so the push service and distributor still see
  only ciphertext, size and timing. A preview only goes to the user whose event it is; an approval a
  device owner decides for someone else's run falls back to content-free. `Topic` collapses a burst
  of the same kind to one notification and `TTL` is short, so a wake-up that arrives late is dropped. The
  endpoint is client-chosen, so it goes through the SEC-28 egress rules: `https:` only, a public address
  checked after DNS resolution and pinned for the connection, no redirects. A subscription belongs to the
  session that registered it, so revoking the session (or disabling the user) stops its wake-ups; `404`/`410`
  from the push service deletes it. **Back-off:** five consecutive `failed` or `429` results mark the endpoint
  and it is not tried again until the client registers it again with `push.subscribe`; an endpoint the egress
  rules refuse (a non-public address, say) is deleted at once. A user may hold at most ten endpoints, and the
  Hub sends at most four wake-ups at a time.
  **Categories.** `push.preferences.get`/`.set` hold the user's per-category switches (default: everything
  on except `tasks`). A finished run wakes under `errors` if it failed, `tasks` if it ran in a task's
  conversation, `routines` for a routine, otherwise `messages`; a run with no answer of its own (a handoff,
  a check-in or tool turn) wakes nobody. A task's report in the main chat carries the task run's `runId`
  and never wakes on its own. Only a Hub-authored notice (a final assistant message with no `runId`, outside
  an External Bot Bridge thread) wakes under `errors`. Android's background connection applies the same
  rules and the same switches to its local notifications, kept in step by `push.preferences.changed`.

- **The mobile app's sign-in (U-21).** Not a WebSocket method: plain HTTP, because the app signs in
  through the **system browser**, where passkeys work for any host name (S-04 §2). Three steps:
  1. `GET /app/login?redirect=bokybot://auth&state=<nonce>` — the Hub's own sign-in page, in the browser.
     A passkey or a password; the page ends up with the Hub's session cookie. Any `redirect` other than
     the pinned `bokybot://auth` is refused, so the Hub is never a redirector.
  2. `POST /api/auth/app/code` `{ state }` — the signed-in page asks for a one-time code bound to that
     `state`. Same-origin only (the `/api/auth/*` rule), and a session cookie is required. Answers
     `{ code, state }`. The code lives in the Hub's memory for five minutes and works once.
  3. `POST /api/auth/app/exchange` `{ code }` — the app's own call (a native app sends no `Origin`, so
     this one route is exempt from the same-origin rule; the code in the body is the credential). Answers
     `{ token }`: a **session token**, which the app keeps in the platform's secure store and sends as
     `client.auth { method: "session", token }`. It is an ordinary session: it ends when the session ends.
     The new session inherits the browser session's authentication time.
  4. For Android Device Access step-up, `/app/login?…&reauth=1` starts a WebAuthn assertion even
     when a browser session exists. The page sends `app: { state, challenge }` to
     `/api/auth/passkey/login/verify`. A successful assertion returns a PKCE-bound code.
     The app exchanges it with `{ code, verifier, reauth: true }` and its current bearer token.
     The Hub requires the assertion and bearer to identify the same user and records the
     assertion time on that existing session. The app can then retry `device.approve` on its live
     socket and collect the certificate for the original request.
- **Voice notes (U-21, H-32).** `POST /api/voice/transcribe`: the recorded clip (raw bytes, an `audio/*`
  content type, at most 512 KiB) goes up, the Hub transcribes it with the caller's own provider (the same
  key and the same address rule as every other provider call) and answers `{ text }`. The app then sends
  that text as an ordinary `chat.send`, so a voice note needs no new wire message. The credential is the
  app's session token in an `Authorization: Bearer` header (a browser's session cookie works too).

W-05's resumable owner wizard reads authenticated Hub facts on each load and sign-in:
`GET /api/auth/passkey/setup` returns `{ passkeys: number, skipped: boolean }` for the
session's user only; `POST /api/auth/passkey/skip` (same-origin session required) persists
that user's skip and returns `{ ok: true }`. Both responses are `no-store`; neither accepts
a user id. Skipping changes no credential and does not dismiss the Settings passkey nag.
After passkeys (present or explicitly skipped), only `bot.list` decides the rest: setup is
done once Boss (its `primaryBotId`, never a bot's name) has a brain of its own (a `model`, a
`modelPresetId`, or a harness brain). Otherwise, including when there is no `primaryBotId`,
the wizard resumes at the brain step. OB-89 dropped the Hub default, so the brain picked
there is kept only in the page and sent with `bot.starters.create`; a reload before Finish
asks for it again. Browser onboarding/progress flags never skip an unfinished Hub step.
Failed checks require Retry.

### The event stream

Every change a client can see is an event, appended to that user's log and pushed as an `event`
notification. Each event is `{ seq, ts, type, data }`:

| `type` | `data` |
|---|---|
| `conversation.created` / `conversation.updated` | `{ conversation }` |
| `conversation.deleted` | `{ conversationId }` |
| `message.created` / `message.updated` | `{ message }`. A user message may carry `waiting: true` (OB-63): the Hub stored it while a run was going and no run has taken it yet. It is an upsert like any other message, so one without the flag says it was taken |
| `run.started` / `run.updated` / `run.finished` | `{ run }` |
| `trace.step` | `{ step }` (sent again with `endedAt` when the step ends) |
| `approval.requested` / `approval.resolved` | `{ approval }` |
| `secret.requested` / `secret.resolved` | `{ request }`: a `SecretRequest` (P-08), never its value |
| `secret.quarantined` / `secret.quarantineResolved` | `{ quarantine }`: a `SecretQuarantine` (P-09), never its value, a prefix of it or its hash |
| `vault.changed` | `{ item }`: a `VaultItem` added or changed (SV-02), to its owner only. Never a value |
| `vault.removed` | `{ ids }`: vault items deleted, expired or purged, to their owner only |
| `device.status` | `{ deviceId, status, lastSeenAt? }` |
| `device.updated` | `{ device }` |
| `device.deleted` | `{ deviceId }`: the device was removed from the Hub (sent to its owner and any users it was shared with) |
| `screen_session.changed` | `{ deviceId, botId, conversationId, expiresAt \| null }`: a 10-minute screen-control grant was made (`expiresAt`) or ended (`null`). Sent only to the grant's user (RA-25) |
| `browser.help` | `{ help }`: a `BrowserHelp` (RD-01) — `{ id (bhp_…), userId, runId, conversationId, botId, deviceId, host, reason, status: waiting\|watching\|done\|cancelled\|expired, createdAt, expiresAt }`. The bot's browser needs its owner; sent only to the bot's owner, and only while the run that asked is going. An upsert: `waiting` shows the Take over card, `watching` says someone is driving, a terminal status makes it go. Never carries what was typed |
| `desktop.help` | `{ help }`: a `DesktopHelp` (RD-05) — `{ id (dhf_…), userId, runId, conversationId, botId, deviceId, boxId, reason, status: waiting\|done\|cancelled\|expired, createdAt, expiresAt }`. A bot's desktop box needs its owner; sent only to the run's user, and only while the run that asked is going. An upsert: `waiting` shows the Open desktop card (the box opens through the same `/desktop/session` cookie flow Settings → Devices uses), and a terminal status makes it go. Carries only the bot's one-line reason; nothing the person did inside the box ever reaches an event |
| `task.updated` | `{ task }`: a `Task` was created, renamed, scheduled, handed off, updated with run status (`lastRunId` / `lastRunStatus`), or toggled between `working` and `settled` |
| `task.deleted` | `{ taskId, userId }`: a background task and its thread were deleted. Clients drop the task from store |
| `bot.changed` | `{ bot }`: one of the user's own bots was created, changed or archived (`archivedAt` set), by a client's `bot.*` call or a bot's `create_bot`/`update_bot` (OB-01). An upsert keyed by bot id; sent only to the bot's owner |
| `bot.deleted` | `{ botId }`: the bot was deleted outright (OB-66). A tombstone with no owner in it, sent to the bot's owner, every user it was shared with and every user whose chat it was in; an open client reads `bot.list` again and drops it |
| `user.approvalMode.changed` | `{ mode }` sent to the caller’s own sessions in the same transaction as the device updates, even with no devices paired. |
| `push.preferences.changed` | `{ preferences }`: the user's notification categories (`messages`, `approvals`, `errors`, `routines`, `tasks`) after a `push.preferences.set` that changed them, from any device. Sent only to that user. Clients that gate local notifications (Android's background connection) switch to these at once; it never wakes anyone itself. Older clients drop it as an unknown type |

**Final answers vs the trace.** Only user input and the final assistant answer are `message`s. Reasoning,
tool calls, tool results and notes are `trace.step`s. A streamed answer is a `message.created` with
`final: false`, then `message.updated` until `final: true`.

**Bot email (BE-01).** A `Message` may carry `email: { from, subject?, verified, spf?, dkim?, dmarc? }`: it
came from a bot's own email inbox (AgentMail or Purelymail). `verified` is the Hub's decision (the sender is one of the owner's
verified addresses and the mail passed DMARC with an aligned SPF or DKIM pass from the service's authoritative authentication results), not the sender's. A stranger's
mail is stored as a `system` message — fenced as untrusted `source=email` for the model — and this field is what
makes it visible in the transcript, with the verified/unverified chip. Mail-started runs record `trigger:
"email"`; they never change bots or settings, and every write asks in the topic.

**Context dividers (OB-62).** A `Message` may carry `boundary: { kind: "restart" | "brain", label? }`. Such a
row is a divider in the transcript, not something anyone said: its `text` is empty, `final` is true and its role
is `system`. A `restart` divider is where the bot's context starts fresh — `history()`, the DF-39 hand-over and
`history_search`/`history_read` see only messages after the newest one, while clients still list and draw
everything above it. A `brain` divider records a change of the bot's brain (`label` is the Hub's own text, e.g.
`"Boss now uses gpt-6-luna:high"`) and cuts nothing: the hand-over still carries the conversation across a
switch. Neither kind is ever model input, neither counts toward the history limit, and `history_search` never
matches one. The Hub writes them; a client can't send one (`chat.send` has no such field), and they are scoped to
the conversation's own user like every other message.

**Resuming.** `seq` strictly increases within one user's stream but may have gaps; a gap is not data
loss. The client stores the last `seq` it applied and resumes with it:

```
client                                         Hub
 │── client.subscribe { cursor: 41 } ─────────►│
 │◄──────────────────── { headSeq: 57 } ───────│
 │◄── event seq 42 … event seq 57 ─────────────│  replay, in order
 │◄── event seq 58, 59, … ─────────────────────│  live
```

The client is caught up once it has applied `headSeq`. Events carry whole entities and act as upserts by
entity id, so applying one twice is harmless; clients skip any `seq` they've already applied. If the cursor
is older than the log, the Hub answers `CursorExpired` and the client starts again from 0.

**Scoping.** A user's stream only ever contains their own entities, plus devices shared with them. Replay
from any cursor follows the same rule.

**Deleting.** Deleting a conversation removes every event of that conversation from the log and appends a
`conversation.deleted` tombstone in the same transaction. Its content can't be replayed from any cursor;
a client that cached it drops it when the tombstone arrives. `seq` numbers are never reused. Nothing else
expires yet: `CursorExpired` currently means the cursor is *ahead* of the log (the client talked to another
Hub, or the data dir was reset).

**Device events** go to the owner and to every user the device is shared with. A sharee's copy of
`device.updated` has `sharedWith` emptied.

## Domain types

Defined in `domain.ts` (P-02): `User`, `Device` (+ `DeviceInfo`, `DevicePolicy`), `Provider`, `Bot`,
`Conversation`, `Message`, `Run`, `TraceStep` (`reasoning` | `tool_call` | `tool_result` | `note`) and
`Approval`.

- **Every user-owned entity has a `userId`**, and the Hub scopes every query and event by it.
- **X post cards (OB-80, `x-embeds.ts`):** `XPost` is `{ id, url, author: { name, handle, verified? }, avatar?,
  text, createdAt?, media: XPostMedia[], quoted?: XPostQuoted, metrics?: { replies?, reposts?, likes? } }`.
  `XPostMedia` is `{ kind: "image"|"video"|"gif", attachment?, posterAttachment?, width?, height? }`: a photo's
  bytes are `attachment`, a video's or gif's poster is `posterAttachment`. `XPostQuoted` is the same shallow
  shape without a quote of its own. `EmbedXPostResult` is `{ status: "ok", post }` or
  `{ status: "unavailable" }`. Everything from X is untrusted text and typed attachments, never markup or HTML.
- **Ids are prefixed and branded** (`usr_`, `dev_`, `bot_`, `cnv_`, `msg_`, `run_`, `stp_`, `call_`, `prv_`,
  `apr_`, `skp_`, `rtn_`, `srq_`, `q_`, `src_`, `att_`, `prj_`, `tsk_`, `tcm_`, `con_`). A device id is never accepted where a user id is expected. `newId(kind)` makes new ones.
- **Secrets never appear.** A `Provider` holds a `secretRef` into the Hub's vault, never a key. The only fields
  that carry one are the auth handshakes' tokens, `provider.add`/`provider.update`'s `apiKey`,
  `secret.submit`'s `secret` and `values`, `vault.add`/`vault.update`'s `values`, `connector.connect`'s
  `appPassword` and calendar `url`, `composio.connect`'s `apiKey`, `agentmail.connect`'s `apiKey`, `botEmail.purelymail.{test,connect,update}`'s `password`, and `mcpServer.add`'s `token`, all client or node to Hub. The one way back is `vault.reveal`'s result,
  to the item's owner after step-up (`no-secrets.test.ts`, `vault.test.ts`).
  CN-01b's sign-in has no secret on the wire: `/oauth/callback` receives an authorization code and a state in
  its query, exchanges the code at once and never stores it; the access and refresh tokens go only into the
  vault, sealed, and the page it answers carries neither. The HTTP log records the path alone.
- **Secret Vault items** (SV-01, `vault.ts`, `docs/design/secret-vault.md`): a `VaultItem` is metadata
  (`id` a `vlt_` handle, `type` `api_key`/`login`/`passkey`/`card`/`sudo`, `name`, `service`, `hosts`, `envName`,
  `sites` each `{ host, match: domain|host }`, a sudo item's `device`, `bots` `all` or a list, `status` `active`/`revoked`, `source`,
  `has*` flags, `rpId`, card `brand` and `last4`, `expiresAt`, times). `VaultValues` is the sealed part, by
  type, with Bitwarden's field names (`key`; `username`, `password`, `totp`; `cardholderName`, `number`,
  `expMonth`, `expYear`, `code`; a sudo item's `password` (1–16,383); a passkey's `credentialId`, `keyValue` as PKCS#8, `rpId`, `userHandle`,
  `userName`, `counter`, `discoverable`; and `note` on each). `VaultEnvName` takes only names ending in `_KEY`,
  `_TOKEN`, `_SECRET`, `_PASSWORD` or `_PAT`, never under `BOKY_`; SV-11 derives it from the item's name or the
  service, so nobody types it, and the rule still keeps a key out of `PATH` or `LD_PRELOAD`. `VAULT_SERVICES` is
  the API-key catalogue: hosts, env name, the capabilities each can power, and optionally the key `keyPrefixes`,
  name `keywords` and `auth` style (`{ header, prefix? }` or `{ query }`) that let the Hub work out where a key
  named only "my key" belongs. A `SecretRequest` with `use.kind` `vault` carries an
  `item` (`VaultRequestForm`: type `api_key`/`login`/`card`, name, service, hosts, env name, sites), never a
  passkey. SV-11: for an API key the card's service, hosts and env name are optional; when they are absent the
  card asks only for a name and a key, and the Hub detects the service when the card is submitted.
- **Secure defaults:** a device's policy defaults to `read: auto` and `ask` for `write`, `exec` and
  `destructive`, with nothing auto-approved once a run is tainted. Runs start untainted. Bots are personal.
- **Bot sharing (D-06):** `Bot.sharedWith` is an optional bounded array of chosen Hub user ids,
  returned only to the owner (members receive `[]`). `visibility: "shared"` alone is no grant.
  Only the bot owner manages grants, instructions, tools, model and memory rules. Selected members
  see and chat with the bot using its owner's provider and model, without receiving credentials or
  direct provider/proxy access. Each conversation and event stream stays the chatting user's own.
  Shares and revocations are audited (`bot.shared`, `bot.unshared`). Revocation blocks further sends,
  model requests and tool dispatches; a provider request already sent may finish. Private history
  remains readable by its member and can be continued if re-shared. No device access is granted.
  Owner-reading and shared-memory settings remain explicit and are disclosed before sending.
  Migration 58 converts old household-wide bot sharing into grants for current enabled users only.
- **Boss is a flag, not a name (D-03):** each user's primary bot carries `primary: true`, set only by the Hub
  (Boss from `bot.starters.create`; for older Hubs, migration 57 flagged the starter-bots receipt's bot, else the
  oldest live bot named "Boss", else the oldest live bot). Setup, the chat list and `bot.delete` read the flag;
  a bot's name is display only, and two bots may share one. `delegate` and the group `handoff` take a bot id
  (their descriptions list `name (id)`) and refuse a display name that more than one candidate has.
- **Per-bot sandbox modes (SB-02, INV-26):** every `Bot` carries a `sandbox`. It is `{ mode: "sandboxed" }`
  (the default: the N-11 container with a per-bot scratch dir), `{ mode: "scoped", paths: [{ device, path, ro }] }`
  (the container plus chosen host folders, each read-only or read-write) or `{ mode: "host" }` (the node's own
  user). A bot never reaches the host unless the owner chose it: the migration moves every existing bot to
  `sandboxed` and marks it `sandboxMigrated`, which the bot editor shows once until the owner saves a mode
  (SB-08). This is the bot's own setting; a run's *effective* mode is the most restrictive of it, the node's
  `maxSandboxMode` ceiling and sharing (INV-26), resolved at dispatch (SB-03).
  `bot.create`/`bot.update` take it as `BotFields.sandbox` (a member's bot is always `sandboxed`; not part of a bot
  bundle, so an import is always `sandboxed`). A widening (`sandboxed` < `scoped` < `host`, a new folder, `ro`
  to `rw`) answers `ReauthRequired` from an ended session, and sets back to `ask` each risk an "always"
  approval on the bot's runs had made `auto` (audited as `policy.changed`, `via: "bot.sandbox"`). `host` on a
  shared bot is `InvalidParams`, whichever is set first. A `scoped` folder must be on the caller's own device and
  pass `sandboxPathRefusal`: absolute, no `.`/`..`, never `/`, a home (including macOS's `/var/root`) or a
  parent of one, and never is, contains or sits inside `~/.ssh`, `/etc`, the Docker socket (`/run`, `/var/run`,
  `~/.docker`), Docker's or Podman's data, the kernel's views (`/proc`, `/sys`, `/dev`), macOS's `/private/etc`
  and `/private/var/run`, the node's config dir or the Hub's data dir. The error names the rule, never the path; the node
  re-checks after `realpath` (SB-04), and only the node knows a non-default config dir (`BOKY_NODE_HOME`).
- **Bot brains (DF-32, DF-57):** `Bot.brain` (optional) says what thinks for a bot: `{ kind: "api", providerId?,
  model?, reasoning? }`, the Hub's own loop over a provider, or `{ kind: "harness", runtimeId, accountId, model?,
  reasoning? }`, one login of a CLI agent runtime (`RuntimeId`: `claude-code`, `codex`, `acp:<agent>`; the Hub's
  registry decides which exist; `accountId` names one of its logins, `default` being the harness's first). DF-32's
  `{ kind: "runtime", runtimeId, accountId, … }` is read as the `harness` brain of that account, and the Hub never
  returns it. Since DF-60 every harness brain sent names its account: a `runtime` or `harness` brain without `accountId` is
  `invalid_params` (issue path `brain.accountId`, message "accountId: a runtime brain names its harness account" for
  `runtime`) and changes nothing. Migration 72 rewrote the stored `runtime` brains, and migration 74 gave any stored
  brain still without an account its harness's `default` account. An `api` brain always
  mirrors `model` and `reasoningEffort`, and absent reads as `api`; migration 68 gave every existing bot its `api`
  brain. A bot with no model, named model or harness of its own (a bare `{ kind: "api" }`) has no brain: its run
  fails with the "pick a brain" error (OB-89 removed the Hub default brain; migration 102 gave each such bot the
  stored default first, then dropped `default_brain`). A runtime
  brain's run keeps the same rows and events: only the turn's last text is the answer, and a tool the runtime ran
  itself is a `tool_call` step named `runtime_<tool>` with `ToolCallStep.runtime` set (the UI's badge), approved
  through the Hub's policy. `bot.create`/`bot.update` set it with `brain` (DF-57): an `api` brain needs a
  provider and one of its models and sets `model` and `reasoningEffort`; a `harness` brain clears them, and if
  that runtime is off it is turned on, which needs step-up, an active signed-in session (as `brain.swarm.set` (`{brain, allowSwarm}` → `{brain, allowSwarm}`, owner only,
step-up: an active signed-in session, either direction) persists a per-brain swarm toggle in
`brain_settings` (`harness:<runtimeId>:<accountId>` or
`api:<providerId>`) and records a `brain.swarm` audit entry. When enabled, background
task runs on that brain allow parallel subagent/swarm spawning; when disabled, background
task runs cap helper delegation at a single focused subagent (`allowSwarm` absent or
`false` in `ProviderView` / `RuntimeAccountView` / `BrainView`).

`runtime.enable`); `null` leaves the
  bot no brain of its own. A runtime this Hub doesn't have fails the run with `runtime_unavailable`.
- **Bot personality and backup brain (OB-41):** `Bot.personality` (optional, ≤4000 characters) is the
  bot's voice and tone. The prompt builders add it after the instructions as its own
  `Personality and tone:` section; the instructions already go to a harness as append/developer
  instructions, so the harness's own system prompt is never replaced. An empty personality reads as
  absent, so existing bots are unchanged on the wire. `Bot.backupBrain` (optional) is the brain a run
  moves to when its main brain is unavailable; failover itself is OB-43. `bot.create`/`bot.update`
  take it as `backupBrain`, validated exactly like `brain` (an API provider and one of its models, a
  ready harness account); `null`
  clears it, and a backup equal to the main brain is refused. It is stored, never used yet, and is
  not part of a bot bundle.
- **Model trust is removed (OB-96, 2026-11-27; was SB-06/SB-11):** every brain, harness or API model the owner
  adds is trusted, and a run's model never changes its sandbox mode, its sudo or terminal password cards, or what
  it is asked. Older clients keep parsing: `model.trust.list`/`model.trust.set` answer an empty list and change
  nothing, `acceptUntrustedModel` on `bot.create`/`bot.update`/`bot.setModel` is accepted and ignored, and a bot's
  `untrustedModelAck` is never set (migration v104 cleared it and dropped the `model_trust` table). The
  `untrusted_model` card, refusal code and `sudo_untrusted_model` tool error are gone.
- **The node's side of a scoped run (SB-04):** the `sandbox` tool takes `mounts: [{ host, ro }]` (at most 16),
  mounted at `/mnt/1`, `/mnt/2`, … in the order given. Each folder is re-checked on the device after `realpath`
  (`sandboxPathRefusal` on the real path and its macOS firmlink spellings, plus the node's actual config dir),
  never mounted twice, never a read-only folder overlapping a read-write one, and refused if its name would break
  docker's `--mount` spec. A call with `mounts` forces
  `strictCwd`, its `cwd` (mounted read-write at `/work`) passes the same deny-list, and a read-only folder may not
  overlap it, so a scoped call must name a `cwd` (the default `~` is a home folder). The container runs as the
  node's uid (`--user`, or none on a rootless daemon); a rootful daemon whose user the node can't name is refused
  (`sandbox_user_unknown`). `maxSandboxMode` in the node's own `policy.json` (`host` by default, `scoped`,
  `sandboxed`) is the ceiling the Hub can't raise: below `host` every tool but `sandbox` is `Forbidden` (audited
  `sandbox_ceiling`) and `cwd` passes the deny-list; at `sandboxed` a call with `mounts` or a `cwd` fails
  `sandbox_ceiling`, and `/work` is an executable throwaway `tmpfs` with no host folder behind it. Read-only
  recursive mounts require Linux 5.12 or newer; Docker failures identifying this unsupported mount option
  return `sandbox_kernel_unsupported`. The Hub isn't told the ceiling yet, so it learns it from these refusals.
- **Tool-safety presets (DA-08):** a `Bot` may carry a `safetyPreset` (`cautious` | `balanced` | `full_access`),
  a named `DevicePolicy` offered in the bot editor. It is applied on top of each device's own policy by
  tightening only (`tighten`, H-13): it can make a call ask where the device would have run it, never the
  reverse. A delegated run inherits the delegating run's preset, so a child bot without one can't get around
  its parent's ceiling (H-41). `bot.list`/`bot.create`/`bot.update` carry the field, so the bot screen can say
  which is in force.
- Tool results carry a `trust` level (default `untrusted`) and a `source`. Untrusted content taints the
  run (SEC-21), and the run records `taintSources`.
- A run records its `trigger` (`user`, `routine`, `delegation`, `order` or `email`), its `parentRunId` and its
  `originDeviceId`. A `user`, `order` or `email` run can raise an approval card; a routine run's `ask` is
  refused, never sent to a person or the approval model (SEC-33). An `email` run is unattended: its writes
  always ask, even in YOLO, and the card waits in the mail's own topic (BE-01).
- **Bot orders (DF-15).** A bot that enables `order` (Boss always has it) asks another bot the user can
  see to act in its **own** chat with that user: `trigger: "order"`, `parentRunId` the requesting run,
  and a new conversation with the target bot when the user has none. The instruction is stored as a
  `system` message pointing at the requesting run (fenced as untrusted, like a handoff task), and the
  target's answer carries `Message.requestedBy { botId, name }` so the client can show "Requested by
  …". A shared bot's order always targets the requesting user's own conversation with it, never another
  member's.
- **Delegation (H-41).** A bot that enables `delegate` hands a task to another bot the user can see (their
  own first, then a shared one of that name). It runs as a child run in the same conversation:
  `trigger: "delegation"`, `parentRunId` the parent, the parent's `triggerMessageId` and
  `originDeviceId`, its own `run.started`/`trace.step`/`run.finished` events. It starts from the task
  alone, with its own tools (no `delegate` or `subagent`, so one level deep) and at most the parent's
  devices, starts with the parent's taint, and its report comes back as the parent's `delegate` tool
  result (untrusted, `source: "model"`) rather than a message. Its `ask`s go where the parent's would:
  to the person who started a `user` run, refused under a routine.
- **Group chat (H-51).** A conversation may hold more than one of the user's bots: `chat.send` with
  `botIds` starts one (**refused when `conversationId` is given**) and `conversation.setBots` changes
  the participants (the lead first, at most `MAX_GROUP_BOTS`). Every bot named must be one the caller can see,
  and a conversation is still one user's (PR-31): the others are only bots, never other people. In a
  group, a bot that enables `handoff` may hand the conversation to another participant: the target's run
  starts once this one has ended, in the same conversation with `trigger: "delegation"`, `parentRunId` the
  run that handed over, and the taint that run carried; its answer is the one the user sees. A chain
  stops after `DEFAULT_MAX_HANDOFFS` (4) handoffs, so bots can't bounce a turn forever.
- **Routines (H-30).** Each run of a routine posts its `prompt` to the routine's conversation as the
  user's message (the run's `triggerMessageId`), then runs as the routine's bot with `trigger: "routine"`
  and `routineId`, so its messages, trace and status reach clients as the usual events. A run is skipped
  while the routine's previous run is still going. A run the Hub was down for is `missed`, not made up.
  A run offers at most the `tools` the bot had when the routine was created, intersected with its current
  tools, so an unattended job never gains a tool added later; pausing or deleting the routine cancels its
  current run (SEC-33).
- An `Approval` carries `argsHash = hashArgs(args)`: sha256 over canonical JSON (RFC 8785 style: sorted
  keys, no whitespace). For `reason: "tainted"` it also carries `taintSources`, so the card can say what
  tainted the run. `userId` is the run's user; `deciderId`, when set, is the other user who decides it
  (the owner of a shared device) and the one whose stream carries it.
- A paired `Device` carries its `publicKey` and the `certSerial` of its certificate.
- **Tasks (background task threads, `projects.ts`).** A `Task` is `{ id (tsk_…), userId, botId,
  conversationId, sourceConversationId?, title (≤200), prompt (≤8000), state: "working" | "settled",
  scheduledAt?, lastRunId?, lastRunStatus?, createdBy: TaskAuthor, handedOffFromBotId?, createdAt,
  updatedAt, settledAt? }`. `TaskAuthor` is `{ kind: "user" } | { kind: "bot", botId }`.
  - **Dedicated thread (`conversationId`):** every task opens a `kind: "topic"`, `expiryDays: null`
    conversation owned by `botId` (deleted on task deletion via foreign-key cascade). Clients stream
    live messages, trace steps, approvals, and steering in the task view and exclude task threads from
    ordinary chat lists.
  - **Scheduled execution & ticker:** tasks created with a future `scheduledAt` stay queued until due;
    the 15-second Hub ticker starts due `working` tasks automatically (or immediately via `task.run`).
  - **Handoffs (`task.handoff`, `task_handoff`):** reassigns the task conversation lead bot, clears
    native runtime sessions on that thread, posts a `brain` context boundary divider, attributes
    `handedOffFromBotId`, and starts a run on the new bot (deferring until the active run settles when
    called from inside the task's own running turn).
  - **Caps & untrusted text:** each user holds at most `TASKS_MAX` (`200`) active (`working`) tasks; settled tasks do not count toward the cap. Single-line `Task.title`
    rejects control characters (including newlines), Unicode format (`Cf`) characters, and variation
    selectors; multi-line `Task.prompt` and handoff `note` (≤4000) permit newlines and tabs while
    rejecting other control, bidi override, and invisible characters. All user- and bot-written task text
    is treated as untrusted text in clients and prompts (INV-15).
- **Hub tools.** Four owner-bot Hub tools (`task_spawn`, `task_list`, `task_handoff`, `task_settle`)
  expose the background task service to active bots owned by the Hub owner (`bot.userId === userId`)
  when the `projects` ("Tasks") feature switch is on (`task_spawn`, `task_handoff`, and `task_settle`
  mark `source: "hub"`, `taints: false`, `ownProjects: true`, refuse unattended runs, and propagate taint
  into newly spawned task runs; `task_list` marks `source: "memory"` and taints runs).

## Tools

### Connectors (CN-04a)

Seven Hub tools (`targetable: false`) read and write through a connector the run user connected in
Settings. They are in `tool.catalog` and off until a bot's Tools checklist enables them. `offeredTo`
also requires the run user to own the bot (`bot.userId === userId`) and a connection of that kind to
exist, so a shared bot never reaches the owner's mail and a bot with no connector gets "unknown tool".

| Tool | Risk | What it does |
|---|---|---|
| `email_search` | read (taints, `email`) | Plain words → IMAP SEARCH (`text`); on Gmail `X-GM-RAW`, so Gmail's own query syntax works. Returns id (the INBOX UID), sender, subject, date, snippet and unread, at most 25 |
| `email_read` | read (taints, `email`) | One message: cleaned text (HTML converted to text), headers and attachment list. `attachment: n` saves that file to the chat's attachment store when its type is one the Hub serves; oversize and unsupported types are named, not stored |
| `email_send` | write | `{to, subject, body}` over SMTP. Asks by default like any write, and the summary names recipient and subject, never the body |
| `email_reply` | write | Replies to one message, setting `In-Reply-To` and `References` from it. Asks by default |
| `email_draft` | write | APPENDs a plain-text draft to the mailbox's Drafts folder. Asks |
| `email_mark` | write | read/unread flags, archive (the `\Archive` mailbox), or move to an existing folder (the name is checked against the mailbox's list). Asks |
| `calendar_events` | read (taints, `web`) | Events overlapping `[from, to)` (ISO dates; default now to seven days; at most 90 days), recurring ones expanded, optionally filtered by `query`. Returns title, start, end, all-day, location and a clipped description |

Mail and calendar text is untrusted (INV-10): controls and invisible characters are stripped, output is
clipped and scrubbed of the connection's secrets, and the tool taints the run. A connector's view never
names its app password or a feed's secret path.

### Composio (CN-09)

Composio's linked apps add one Hub tool per app tool, named `composio_<slug>` in lower case
(`GMAIL_FETCH_EMAILS` → `composio_gmail_fetch_emails`), `targetable: false` and `egress: true`. They are listed in
`tool.catalog` and off until a bot's Tools checklist enables them. A user sees only the tools of the apps **they**
linked; a bot gets the 40 most relevant of its ticked tools (each app's common tools first), and `offeredTo` also
requires the run user to own the bot and to still have the app connected.

Risk is BokyBot's, not Composio's: a tool is `write` (asks, like every write) unless its slug is in
`connectors/composio-reads.json` or the owner marks it read in the Connectors screen (with `approvalPreset` set to
`reads_auto`; under `ask_all`, every Composio tool asks). Composio's own `readOnlyHint` is ignored, so a remote
label cannot loosen anything. In Consumer MCP mode, `COMPOSIO_MULTI_EXECUTE_TOOL` and `COMPOSIO_MANAGE_CONNECTIONS`
inspect each call fail-closed via `riskFor`: `COMPOSIO_MULTI_EXECUTE_TOOL` runs without asking only when every
requested `tool_slug` is a verified read and `sync_response_to_workbench` is not set; `COMPOSIO_MANAGE_CONNECTIONS`
runs without asking only when every entry has `action: "list"`. Locked high-risk/meta tools
(`COMPOSIO_MULTI_EXECUTE_TOOL`, `COMPOSIO_MANAGE_CONNECTIONS`, `COMPOSIO_REMOTE_BASH_TOOL`,
`COMPOSIO_REMOTE_WORKBENCH`, `COMPOSIO_PROXY_EXECUTE`) are never offered to shared bots. A shared bot is offered
reads only, and only the ones the owner ticked. A `read` call does not ask; a `write` call goes through the approval
policy.

The schema is rebuilt from an allowlist of structural keywords, the H-45 rule: no `title`, `default`, `example`,
`$ref` or `pattern` reaches the model, and the app's description and parameter notes are cleaned, clipped and fenced
as information. A call's output is a third party's content: cleaned, clipped, scrubbed of the key, and it taints the
run (INV-15). A failure is a fixed sentence (auth, quota, not linked, unreachable, redirect refused), never
Composio's own body.

### Remote MCP servers (CN-01a, CN-03, CN-01b)

A remote server the owner added by address (BokyDo, or anything through "Add an MCP server by
address") adds one Hub tool per `tools/list` entry, named `mcp_<connector>_<tool>` and
`targetable: false`, `egress: true`. BokyDo's connector name is `bokydo`; a custom server gets a
short lower-case host plus four hex digits of its endpoint, so two servers never share names. The
name always sits under `mcp_`, so no server tool can take a built-in's name or a node MCP tool's.

Every tool is `write` (asks) unless the catalogue entry for that server (`connectors/mcp-catalogue.json`)
lists it as a read, or the owner marks it read in the tile. A server's own annotations can only make a
tool stricter: `readOnlyHint: false` or `destructiveHint: true` turns a catalogue read back into a
write, and a write labelled `readOnlyHint: true` still asks. A shared bot is offered reads only, and
only after the owner ticks them in that bot's Tools; nothing is on by default.

The schema is rebuilt through H-45's structural allowlist (`tools/mcp-schema.ts`), so no `title`,
`default`, `example`, `$ref` or `pattern` reaches the model, and the description and parameter notes
are clipped and fenced as information. A call's text is cleaned, capped, scrubbed of the token, and
taints the run (`web`, INV-15). The transport is Streamable HTTP over HTTPS with the egress pin:
public addresses only, redirects refused, `initialize` offering `2025-11-25` and accepting a known
revision, `tools/list` paginated and capped at 128, byte and time caps, and an `Mcp-Session-Id` when
the server sets one. A failure is a fixed sentence, never the server's body or a token.

CN-01b adds the standard MCP sign-in (`connectors/mcp-oauth.ts`), which is what Claude, ChatGPT and
OpenBot do. A tokenless `initialize` that answers 401 with
`WWW-Authenticate: Bearer resource_metadata="…"` starts it; without the header the spec's
well-known path on the server's origin is tried. The protected-resource document must name this MCP
endpoint as its `resource`, and its `authorization_servers[0]` is then asked for RFC 8414 metadata
(fallback OIDC). The authorization server may be another host, but only one the resource document
named, and its authorize/token/registration endpoints must stay on its own origin; every fetch is
https, pinned to a public address, redirect-refused and capped. BokyBot registers a public client
(RFC 7591, no secret) with `<hub public origin>/oauth/callback` as its redirect; PKCE S256 and a
random 10-minute state bound to the user and endpoint go to the browser. The callback is single
use (the state row and the sealed verifier are consumed before the code is exchanged), refuses a
session that isn't the state's user, and saves the server only after the exchange. The access and
refresh tokens live sealed in one vault secret (`oauth_ref`); the refresh token rotates single-use,
concurrent calls share one refresh, and a failed refresh sets `needs_sign_in` so the tile asks for
a new sign-in instead of retrying. The Hub's public address for the redirect is
`BOKY_ALLOWED_ORIGINS`' first origin, or `http://localhost:<port>` on a loopback bind; with
neither, the tile says the public address must be set.

### Bots manage bots (OB-01)

Four Hub tools (`targetable: false`) let a bot set up the user's other bots. The user's primary bot (Boss, the `primary` flag, never the name) is
offered them in chat (not in a routine, a card or a delegated run); another bot only by enabling them; a member's run never (only the owner manages bots).
They act for the run's user only (INV-03).

| Tool | Risk | What it does |
|---|---|---|
| `list_brains` | read (taints) | `brain.list` for a bot: each brain's `id` (`harness:<runtime>:<account>` or `api:<provider>`), kind, label, `ready` (and `reason`), and its models with their reasoning levels (25 per brain; `query` searches them, 40 at most). Never an account email (a harness is named by its runtime and account id), a key or a folder. Its model ids come from providers and CLIs, so it taints the run |
| `read_bot` | read (taints) | One of the user's own bots by id or unique name: name, avatar, instructions, personality, brain id with model and reasoning, tools, skills, `primary`/`you`/`shared`. Never who it is shared with. Instructions may be a bot's words, so it taints the run |
| `create_bot` | write | `{name, instructions?, personality?, avatar?, brain?, model?, reasoning?, tools?, skills?}`. The bot is personal and sandboxed, and reaches its creator's devices, never more; `tools` and `skills` must be a subset of the creator's (default: all its tools, no skills) and never include these four. No brain: the creating bot's own brain (OB-89). `personality` is its voice and tone (OB-41); a backup brain is not offered here |
| `update_bot` | write | `{bot, name?, instructions?, personality?, avatar?, brain?, model?, reasoning?}` on one of the user's own unshared bots; `brain` must name a ready brain id. A bot with more than a sandbox keeps its brain (the owner moves it). A bot changed since it was read is refused. No other field exists |
| `delete_bot` | write | OB-01b/OB-66: deletes one of the user's own personal bots as Settings' Delete does (the bot and every chat with it are deleted, `conversation.deleted` and `bot.deleted` follow). Never Boss, the bot asking, or a shared bot; audited as `bot.deleted`. Offered, like the others, only to the owner's primary bot in a run of theirs |

A brain, model or reasoning level must be one `list_brains` lists as ready, else the call fails naming the
valid values. A harness the owner turned off is refused (turning one on is the owner's step-up). Each change
writes a `bot.created`/`bot.updated` audit row naming the bot and run that made it, and emits `bot.changed`.
Their schemas have `additionalProperties: false`, so a model that adds `sandbox`, `sharedWith` or `tools` to
an update gets an error. Writes follow the user's approval mode like any write; a tainted run asks (INV-10).

### Interactive terminal sessions (RA-19)

`terminal_open`, `terminal_send`, `terminal_read` and `terminal_close` are node tools (`targetable: true`;
risk `exec`, `exec`, `read`, `exec`) for programs that need a real terminal: `ssh`, a `sudo` or installer
prompt, `top`, Claude Code's interface. `shell` closes stdin and gives the child pipes rather than a TTY, so
anything interactive fails there.

`terminal_open` runs a command line through the same shell choice as `shell` (or starts the user's
interactive shell when no `command` is given) on a real PTY, with a headless terminal emulator rendering it.
The bot reads the rendered screen, not the raw escape stream, and `terminal_send` writes `text` raw (`"\r"` is
Enter) followed by any `keys`; both return the screen after it settles. A session's screen also carries up to
2000 lines of scrollback. `Bun.Terminal` is POSIX-only: a Windows node does not register these tools and
therefore never advertises them, and the Hub's router refuses a call to a tool a device did not advertise.

Sessions are bound to the calling bot (`bot`, signed like the rest of the call): a call from another bot and
an unknown session id get the same `no_session` error (`"no such terminal session"`), so an id cannot be used
to probe what exists. Every terminal tool refuses a confined call (`sandboxed`): a session runs as the device
user on the host, never in the container, and is not in `CONFINABLE_TOOLS`. The child gets the INV-24
allowlist plus the call's `env`, `TERM=xterm-256color` and `COLORTERM=truecolor`; no `BOKY_*` variable ever
reaches it. A node keeps at most 8 live sessions and a bot at most 4 (`too_many_sessions`), kills a session
idle for 30 minutes or older than 8 hours, and keeps an exited session readable for 10 minutes. The PTY and
everything it started are killed as a process group. Output is redacted like every tool's (`redact.ts`).

### Secret Vault use (SV-05)

Three Hub tools let a bot use an API key without the value entering a chat or a model's context. Each takes the
`vlt_…` handle; the item's `bots`, its `active` status and its expiry are checked on every use, a shared bot
acting for someone else gets nothing, and a use writes `last_used_at` plus a `vault.used` audit row with the handle
and the tool, never a value.

| Tool | Risk | What it does |
|---|---|---|
| `secret_http_request` | write (egress) | H-62's bound-host request, now also for a vault `api_key`. SV-11: `header`/`prefix` may be left out, and the Hub sends the key the way its service expects (`x-api-key`, `Authorization: Bearer …`); a key it does not recognise takes `Authorization: Bearer `. The bot names `host`; a site the item lists is sent as before, while a site it does not list (or any site, for a key with no hosts) is asked of a person every time in every mode, with a card saying BokyBot will remember the site for the key. A yes binds the host (audited, `updatedAt` touched) and sends; a no sends nothing. The card is for the key it was raised for: if the item's key, bot list or status changed while it waited, the yes binds and sends nothing and the bot is told to ask again. A routine, or a call with no person to ask, is refused with a message to ask in a chat. Otherwise everything is H-62's: https only, egress-checked, a redirect is refused, and the answer is scrubbed of the key raw and encoded |
| `web_search` | read (egress) | When the operator set no `BOKY_WEB_SEARCH` backend, the run user's own active Tavily, Brave or Exa key powers it, newest first and resolved per call; SV-11 turns a recognised service's powers on automatically, and the item's service picks the endpoint (an Exa backend is `POST https://api.exa.ai/search` with `x-api-key`). With no key the tool says how to add one. An operator backend stays first |
| `vault_run` | exec (egress) | Runs one `shell` command on a named device with the item's key in its `envName` variable. It asks a person before every call, in every mode, and an "always" is refused (approvals have no per-item-per-device scope); a tainted run's card says so. The node call is the only place the value goes; the result is scrubbed of it. A confined bot's command is sent as the node's `sandbox` call, key and all |

`vault_run` accepts the node `shell` tool's `command` cap (100 000 characters), an optional `cwd`, and
`timeoutMs` within that tool's 1-hour maximum. The `envName` the command receives is the item's own, which the
schema restricts to `*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD` or `*_PAT`, never under `BOKY_`; an item whose
stored name is not one is refused rather than passed on.

### Secret Vault cards (SV-07)

`vault_fill_card` fills a `card` item into a checkout page. It takes the `vlt_…` handle, the device, an optional
`profile`, and a **required** `url`: the checkout page, https only, or http on loopback. The item's
`bots`, its `active` status and its expiry are checked on every use; the values go only into the node call's args, at
dispatch.

| Tool | Risk | What it does |
|---|---|---|
| `vault_fill_card` | exec (egress) | Fills the card's holder name, number, expiry and security code into the checkout page at `url`, after opening it, and submits that form. The user is asked before **every** payment, in every mode including YOLO, and an "always" is refused (approvals have no per-card scope); a tainted run's card says so, and a routine is refused because it can't ask. The card names the merchant origin (`https://shop.example`) and the brand with the last four digits only, never the expiry or the code. There is no `submit` argument: approving the card is approving the payment, and a fill that did not submit would vanish with the call's browser context. The bot navigates to the final payment step itself; if the site then shows a review page it reports it and asks the person before clicking the final button. RD-06: the approval card offers a third choice, **I'll type it myself** (`decision: self_entry` on `approval.respond`, always `once`): nothing is filled, the tool answers one fixed sentence telling the bot to hand the page over with `ask_person` and wait, and the audit row records the choice with the handle and the merchant origin only. The node checks the live top-level page's origin is exactly the approved origin before every fill and again before the submit, and returns `{filled, origin}` only; the Hub reports the origin it built from `url`, never the node's string, and rebuilds the result from `filled`. If the number changed while the card waited, nothing is sent (`item_changed`) |

The node's `browser` tool gains one action for it: `fill_card`, with `origin` (the approved merchant origin) and the
card's fields (`cardholderName`, `number`, `expMonth`, `expYear`, `securityCode`), all set by the Hub; it always
submits the form. Fields are
looked for only in the top frame and same-origin frames: a hosted payment form on another origin (Stripe, Adyen, …)
is never filled, and when the only card fields are in such a frame the node answers `fields_in_payment_frame` so the
bot asks the person to type them. `extract` reads rendered text, never an input's value.

## Secret Vault logins (SV-06)

Two Hub tools sign in to a website with a `login` item. Each takes the `vlt_…` handle, the device, an optional
`profile` and `submit`, and an optional `url` for the page to open first (a browser call opens a fresh page, so
the page an earlier `browser navigate` opened is gone by the time the fill runs). The item's `bots`, its `active`
status and its expiry are checked on every use; the values go only into the node call's args, at dispatch.

| Tool | Risk | What it does |
|---|---|---|
| `vault_sign_in` | exec (egress) | Fills the login's user name and password into the page after opening `url`. The user is asked before every call, in every mode, and an "always" is refused (approvals have no per-login scope); a tainted run's card says so, and a routine is refused because it can't ask. The node checks the live page against the item's `sites` before each fill and returns `{filled, origin}` only; the Hub audits the handle, device and origin, and the result is rebuilt from those two fields |
| `vault_fill_totp` | exec (egress) | Computes the item's current RFC 6238 code **on the Hub** (the seed never leaves it) and fills a one-time-code field. It asks like `vault_sign_in`, except that a sign-in already approved in the same run for the same item and device covers it; the code is computed after the approval, so a card that waited never stamps a stale one |

The node's `browser` tool gains two actions for them: `fill_login` and `fill_totp`. A site is matched on the live
top-level page's origin: https only (http on loopback for tests), `host` is the hostname alone and `domain` is the
hostname and its subdomains on a label boundary (`evil-facebook.com` is not `facebook.com`). A site host with a
single label, or one that is a public suffix (`co.uk`, `github.io`, …), is refused; the built-in suffix list is the
maintained Public Suffix List (`tldts`, including its wildcard and exception rules). Fields are looked for only in
the top frame and same-origin frames — never a cross-origin iframe — and a page that changes origin between the
user name and the password gets nothing more. `extract` reads rendered text, never an input's value, so a filled
password is not in the model's output.

### Secret Vault passkeys (SV-08)

Two Hub tools give a bot its own passkey on a site — the passkey is the bot's own credential, not the person's.
Each takes the device, an optional `profile`, a `url`, and an optional `click`, a Playwright selector for the button
that starts the site's prompt ("Add a passkey", "Sign in with a passkey"); the press happens inside the node's own
call, while the virtual authenticator is attached, so a site that only prompts after a press works. `url` and
`click` are both shown on the approval card, and the card's one-line summary names the selector only when it fits
in 80 characters. `vault_passkey_sign_in` also takes the `vlt_…` handle.
The item's `bots`, its `active` status and its expiry are checked on every use, and every call asks a person in
every mode, YOLO included (an "always" is refused); a routine is refused because it can't ask.

| Tool | Risk | What it does |
|---|---|---|
| `vault_passkey_register` | exec (egress) | Opens `url`, creates a credential for the site (`rpId`, default the URL's host, or a parent domain the bot names) in the bot's browser, and stores it as a `passkey` item open to this bot only. Returns `{item, name, rpId}`. A credential whose `rpId` is not the requested one is discarded |
| `vault_passkey_sign_in` | exec (egress) | Adds the one stored credential to the bot's browser, opens `url` if given, and waits for one assertion. Returns `{item, signedIn, origin}`, where `origin` is built by the Hub from the item's `rpId` (scheme from `url`), never from the node. The stored signature counter is updated on success |

The node's `browser` tool gains `passkey_register` and `passkey_sign_in`, which use Chromium's CDP `WebAuthn`
domain and a virtual authenticator (`ctap2`, `internal`, resident keys, user verification always yes). The
authenticator is attached before the page opens and removed afterwards in a `finally`, on success, failure and
timeout; so is the credential. The live page's host must be the `rpId` or a subdomain of it on a label boundary,
https (http only on loopback), and the `rpId` must be a name with a public suffix that is not the whole name. The
check is made before the press (or before the wait, when there is no press) and again when the credential or
assertion is read. While the authenticator is attached the top page cannot leave the site at all: a guard on the
page's CDP session (`Fetch` on document requests) aborts any main-frame navigation or redirect off the site before
it commits, service workers are bypassed, popups are closed, and a main frame that commits off-site anyway loses the
authenticator at once; such a call ends as `site_mismatch`, with no credential made and no counter moved. A new
credential or a moved counter is only the authenticator's half: the call then keeps the page open until the site's
follow-up requests have finished and the page has been quiet for 500 ms, bounded by the action timeout. A site that
does not settle in time is `unconfirmed`: a sign-in is not reported as done (the counter is still kept, since the key
was used), and a registration's credential is discarded rather than stored.
`passkey_register` is the one node result that carries a private key (PKCS#8, base64url to the Hub); a sign-in's
result is only `{signedIn, origin, signCount}`. A private key is never logged: the node registers the key with its
redactor for every sign-in, and the Hub seals it in the vault.

### Tool specs

Defined in `tools.ts` (P-03). A `ToolSpec` is what the LLM sees plus what the Hub needs to route and gate:

| Field | Meaning |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,63}$`, e.g. `files_read`. That's the set every provider accepts (no dots). |
| `description` | Shown to the LLM. Written by us. |
| `params` | JSON Schema (2020-12) with an `object` root. It must compile, stay under 32 KiB, use only local `$ref`s, and not define `device`. |
| `targetable` | True if the tool runs on a node and takes a `device` argument. False for Hub-side tools (`web_fetch`). |
| `risk` | `read` \| `write` \| `exec` \| `destructive`: the **minimum** risk of any call. The Hub may raise it for a given call, never lower it. |
| `egress` | True if a call can send data off the device or Hub (`web_fetch`, browser, MCP). Default false. No egress gate yet (threat-model G3); credentials a run finds are quarantined (H-64). |
| `platforms` | The OSes it runs on. Absent means all. |

- **Built-in tools are defined in code** with `defineTool({ ..., params: z.object(...) })`, which generates the
  JSON Schema (with `additionalProperties: false`, so a hallucinated argument is an error the model sees).
  The Hub and the node share these definitions.
- **Nodes advertise names, not specs.** `node.hello.tools` is a list of built-in tool names. A node never
  supplies a description or schema, so a compromised node can't rewrite what the LLM is told. Tools
  described by outsiders (MCP) are untrusted and get their own handling (SEC-41).
- **The `device` argument.** `llmParamsSchema(spec, deviceNames)` adds an optional `device` property (an enum
  of the devices the run may target) to a targetable tool. `splitDeviceArg` takes it back out of the model's
  call. The device name is then resolved against the user's and bot's access; it is never trusted as-is.
- **Validate twice.** The Hub checks the model's arguments with `validateArgs(spec, args)` before routing;
  the node checks again with its own zod schema before running.

## Security requirements

The security requirements on this protocol are PR-01 to PR-38. The schema-level ones are implemented and tested here, in
`packages/protocol/src/*.test.ts`, `tests/security/protocol-frames.test.ts` and
`packages/protocol/src/no-secrets.test.ts`. The rest are Hub or node behaviour, and their tasks own them.

## Testing helpers

`@bokybot/protocol/testing` exports `fixtures`: a sample user, devices, bot, conversation, a full run with
its trace, an approval, and the ordered event stream a client sees for it. It also exports `tools`: sample
tool definitions (`shell`, `files_list`, `files_write`, `web_fetch`, and a macOS-only one). It also exports:

- `FakeHub` (P-04): a real WebSocket server speaking the protocol. It replays scripted runs to clients and
  accepts nodes. It also lets them join by sign-in (P-07): its own hub key, `device.register` /
  `device.poll`, the client's `device.lookup` / `device.approve` / `device.deny` (or `approveDevice(code)`,
  `denyDevice(code)` and `pendingJoins` from a test), `device-sig` auth, signed `tool.call`s for those
  sessions, and `revokeDevice(id)`.
- `FakeNode` (P-05): connects to a hub and answers `tool.call` from canned fixtures, with configurable latency,
  injected errors, and reconnect with resend of unacked results.
- `mockLlm` (P-06): a deterministic, script-driven LLM that streams reasoning, tool calls and text.

## Capabilities (DF-25)

The Hub owner chooses defaults for `stt`, `tts`, `image`, `video`, `x_search` and
`web_search`. All start unconfigured. `Bot.capabilities` and the optional
`capabilities` field of `bot.create`/`bot.update` carry an object keyed by slot;
each value is `{source?, providerId?, model, options?}`. A `source` is one of:

- `{kind: "provider", providerId}` — a stored API provider (the pre-OB-69 shape);
- `{kind: "brain", brainId}` — one signed-in harness login (`harness:<runtime>:<account>`,
  the `BrainView.id`);
- `{kind: "vault", itemId}` — a Secret Vault API key handle;
- `{kind: "recipe", recipeId, vaultItemId}` — OB-78a: a `bokybot.recipe/1` document run
  with that vault key (see "Capability recipes" below).

A pre-OB-69 selection has only `providerId` and is read as a provider source. The Hub
stores a provider selection in that old shape, so old clients keep parsing it; brain and
vault selections carry `source` and no `providerId`. Options are at most 16 bounded string
labels (for example `voice`), never credentials. Replacing a bot's object with `{}`
restores every Hub default; omitting a slot inherits that default.

Owner-only client methods:

- `capability.list {}` →
  `{selections, allSelections?, offers, sourceOffers?, vaultKeys?, hints?}`.
  `selections` is the pre-OB-69 provider-only view, so an old client never sees a source
  it can't name; `allSelections` carries every slot, including brains and vault keys. `offers` is
  unchanged for old clients: one per connected provider adapter, always with a
  `providerId`. `sourceOffers` (OB-69/OB-78a) carries one offer per signed-in brain that
  can serve a slot, one per matching vault key, and one per (vault key × recipe) that
  fits the key's service. Both use the same shape,
  `{slot, providerId?, providerName?, models, source?, label?, note?, available?,
  needsApproval?, modelFilter?}`. `label` is the option's text ("Codex · ChatGPT sub",
  `NanoGPT images`); `note` is a plain limit ("Only the bots allowed on this key can use
  it."); `available: false` marks a source shown but unable to serve now, and
  `needsApproval: true` marks a recipe that names a host its key is not tied to yet.
  `vaultKeys` (OB-78d) names the owner's active API keys
  (`{itemId, label, serviceName, service?}`, e.g. `NanoGPT key "Work"`, `NanoGPT`) so a
  screen can group each key's offers under it and offer "Set up NanoGPT for video…" for a
  slot that key has no recipe for. `hints` names what would enable a slot with no offer. A
  UI merges the two offer arrays. No key, endpoint, header or base URL is part of an
  offer.
- `capability.set {slot, selection}` → `{selections, allSelections?}`. `selections` is
  the provider-only view; `allSelections` is the whole set. A null selection clears
  the Hub default. Model lists and the source are validated before saving; a vault
  handle is checked to be the owner's, active, an API key and a service that can serve
  the slot, without reading its value. A Grok brain needs the Grok CLI, a Claude Code
  search brain the Claude Code CLI; each runs on its own account's login. (OB-69d's
  `accountId` pin on a `brain` selection was removed with the subscription proxy on
  2026-12-09; an old selection that still carries one parses, and the pin is dropped.)
- `capability.test {slot, selection, input}` → `{ok, output, attachments?}`. It works
  for every source kind: a provider, a brain (the Grok or Claude Code CLI), a vault key
  (read on the Hub, sent only to its catalogue host) or a recipe. Input is
  `{text?, attachmentId?}` with at least one present. Text is capped at 16,000
  characters; an audio attachment must belong to the authenticated caller.
  `attachments` are media the test generated, as typed attachment references the client
  fetches from `GET /api/attachments/<id>` (bytes never travel base64 in this JSON).
  `output` is what a Test shows under its row: a fixed sentence for stored media, the
  search hit list or the transcript as plain text, or a fixed failure sentence. It never
  carries raw provider errors or credentials.

OB-78c adds four owner-only methods for the recipes Boss built (the Capabilities screen,
OB-78d, reads them):

- `recipe.list {}` → `{recipes}`: one `RecipeView` per saved recipe, newest first,
  `{id, userId, name, service, slot, hosts, version, status, draft, pending?, lastTest?,
  createdAt, updatedAt}`. `status` is `draft` (never saved), `active` or `broken`;
  `draft: true` means an unpublished document is in progress, `pending: true` means a
  save from an unattended run waits for the owner. `lastTest` is `{at, ok, error?}` with
  the fixed error class. No key, and no document, is part of a view.
- `recipe.get {id}` → `{recipe, published?, draft?}`: the view plus the published
  `bokybot.recipe/1` document and any draft. NotFound for an unknown or someone else's
  id (PR-29).
- `recipe.delete {id}` → `{deleted}`. False for an unknown or someone else's id. A
  built-in recipe is a file with its own id and is never in this table, so it can't be
  deleted here.
- `recipe.approve {id}` → `{recipe}`: publishes a draft a run nobody watched staged
  (`pending`), after the `recipe_save` test rule. Conflict when the recipe is not
  waiting, or its last test did not pass.

`recipe.changed` (`{recipe: RecipeView}`) is the matching event: an upsert keyed by recipe
id, sent only to the recipe's owner. It is how a screen hears about a save, and how the
owner is told once when real use marks a recipe `broken` (a content-free push wake-up).
A saved recipe is stored per user with a stable `rcp_…` id and a version history: a save
publishes the next version, the previous document stays readable, and the currently
published version is still offered while a new draft is being tested. Built-ins are
files and cannot be overwritten; a user recipe can never take a built-in's id.

`mcpServer.changed` (`{server: McpConnectorView}`) (CN-01b) is the matching event for a
remote MCP server: an upsert keyed by connector id, sent only to its owner. The browser
finishes a sign-in on `<hub>/oauth/callback` in another tab, so the open Settings tab hears
about the new or reconnected server without a reload. It carries the same view
`mcpServer.list` does, never a token.

OB-69's source resolution is behind these fields:

- A **brain** runs under the owner's own signed-in harness. A subscription brain is
  refused for a bot owned by or shared with another user, exactly as a harness turn is.
  Grok X and web search, and Grok images, run the Grok CLI in that brain account's home
  with only the one tool allowed; Claude Code web search runs `claude -p` the same way.
  Codex offers no capability source (its image route was the subscription proxy's,
  removed 2026-12-09).
- A **vault key** is read at call time through the Secret Vault's own path
  (`lastUsedAt` and a `vault.used` audit row). A bot run also applies the item's bot
  list, status and expiry; `capability.test` is the owner's own action. The key is sent
  only to the service catalogue's host, never to a model, a log line, an event or the
  UI, and never copied into the selection. Vault services with no adapter are not
  offered.

### Capability recipes (OB-78a)

A recipe is a `bokybot.recipe/1` JSON document: one fixed format, no code and no
expressions, that turns a capability request into HTTP calls to one service and says how
to read the answer. The Hub has one engine that runs any recipe, so a new service needs
data, not code. Boss drafts and tests recipes with Hub tools (OB-78c); the built-in files
live in `packages/hub/src/capabilities/recipes/builtin/` (OB-78b).

A recipe has a `name`, the vault `service` its key belongs to (or `custom`), one
capability `slot`, and the `hosts` it calls with the key. `auth` is `{kind: "bearer"}`,
`{kind: "header", name}`, `{kind: "query", param}`, `{kind: "basic"}` or `{kind: "token"}`
(`Authorization: Token <key>`, Deepgram's convention). `request` is a
`method` (`GET` or `POST`), a `path` (path and query only: no scheme, host, `..` or
fragment; a placeholder may not be its first segment), an `encoding` (`json`, `multipart`,
`form`, `binary` or `none`), a JSON `body`, and at most 8 constant `headers` (never
`authorization`, `cookie`, `host` or a framing header). `models` is `{default?, static?}`
or `{default?, list: {request, ids}}`; `capability.list` shows a keyed recipe's fixed
models, and a live list is read by a Test or by Boss (it needs the key, so listing offers
never calls it). `response` names exactly one success kind — `image_base64`,
`image_url`, `audio_binary`, `audio_base64`, `video_url`, `text` or
`results: {from, title?, url?, snippet?}` — and an optional `error` path read only to
classify a failure. `async` is `{id, poll, done: {path, equals}, failed?: {path, equals},
every_seconds, max_seconds}` for a job that finishes later. `test` is the prompt a Test
runs.

Only these placeholders are allowed, each with an optional literal default
(`{{size|1024x1024}}`): `prompt`, `text`, `query`, `model`, `voice`, `size`, `duration`,
`language` and `vocabulary` (speech-to-text hints), `audio` (a multipart file part, or the
whole body of a `binary` request, which must be exactly `"{{audio}}"`; a models list request
is never multipart or binary) and `job.id` (async polls only). A value is a JSON string
in a body and URL-encoded in a path or query, so it can never splice into the document.
`language` and `vocabulary` are optional: with no value and no default, the whole body
field or query pair is left out rather than sent empty, so they may only be a whole query
value or a whole body field (never a path segment, a query key, an array item, or spliced
into other text). The engine re-validates them (`SttLanguage`, `SttPrompt`) and drops an
invalid one.
A JSON path is the subset `$.a.b[0].c` (keys, indexes, one `[*]` wildcard): no filters
or scripts. The design's fixed limits apply: a 64 KiB body plus uploads, an 8 MiB answer,
20 result rows, three HTTP calls per run plus polls, `max_seconds` at most 900.

The core rule is the key's destination. The engine sends the key only to the recipe's
`hosts`, and only when every one of those hosts is already tied to the vault key (the
catalogue's hosts for its service, or a host a person bound on first use). A recipe whose
hosts are not all tied is still offered, with `needsApproval: true` and `available:
false`, and says in `note` which host needs an OK; running it refuses with a fixed
sentence and reads no key. A `custom` recipe is offered only when the key already names
every host it calls. Requests are HTTPS through the egress policy, a redirect is refused
rather than followed, and media links in an answer are fetched without the key through
the same policy, size-capped and stored as attachments. Far-end errors become one fixed
sentence per class (`auth`, `quota`, `bad_request`, `not_found`, `server`, `timeout`,
`shape`); the service's own words are used only to choose the class and never shown.

A selection with a recipe source is
`{source: {kind: "recipe", recipeId, vaultItemId}, model}`. Its offer appears in
`sourceOffers` once per (vault key × recipe) that fits the key's service, with the label
`NanoGPT images` (the key's name is the select's group) and the key's source.
`capability.list` offers models only from
`models.static`/`models.default`; `capability.set` accepts a recipe's selected model
without reading the key.

A run receives `transcribe`, `speak`, `generate_image`, `generate_video`,
`x_search` and `web_search` only for its effective configured slots. Bot overrides
win, then the Hub owner's defaults. Missing/disabled sources produce an explicit
unavailable state; they never select another source. Capabilities pass the usual
policy, audit, taint and tool-output fencing path. Frozen routine tool lists are
still a ceiling. The system's identity context names slot, source and model.

Adapters may return text, a bounded HTTP(S) result URL (without userinfo), or typed
media bytes. A result URL is kept as a link when media exceeds the cap or cannot be
stored. Hub-produced media uses the
same attachment store and ownership checks as node uploads. Audio (`audio/mpeg`,
`audio/wav`, `audio/ogg`, `audio/webm`) and video (`video/mp4`, `video/webm`) join
the four image types; byte signatures are checked before storage. Every type keeps
the existing 5 MiB cap and 8-attachment message limit. Migration 64 preserves
existing attachment metadata and bytes, bot settings and provider selections.
Provider-specific adapters are added by DF-26/27, and chat media controls by DF-28.

DF-26 registers all six slots for the xAI API endpoint or a Grok subscription.
Image/video generation polls deferred jobs within a three-minute deadline and emits
a trace note while waiting. Generated media is downloaded without credentials over
public, pinned DNS; redirects are refused. Oversized media remains a result link.
Search uses Responses server-side `x_search`/`web_search` tools and retains citation
URLs. Speech uses `/tts` (the `grok-tts` picker label denotes its fixed engine), with
`voice` and `language` options defaulting to `eve` and `auto`; transcription sends
the caller's audio as multipart to `/stt`.

The existing provider key or refreshable subscription token authenticates requests
only to `https://api.x.ai/v1`. A subscription refused with 401/403 returns the fixed
`xai_api_key_required` error and the Settings Test status says
"this endpoint needs an xAI API key". Provider response bodies never become errors.

DF-29 provider model selection: `Provider`/`ProviderView` and successful
`provider.test` results carry optional `modelFilter: {mode: "all_except" | "only",
ids: string[]}` (at most 1024 printable ids). `provider.update` accepts it through
the existing owner-only, recent-sign-in path. Pickers apply exclusions or an
allowlist to the catalog; execution and saved references are unchanged. Existing
providers migrate to `all_except` with no exclusions. New providers initialize on
the first successful catalog: at most 30 models enables all, otherwise `only`
starts empty, retaining any existing bot, default, preset or capability references.
Capability offers also carry the provider's optional filter; their catalogs stay
complete so saved disabled selections remain visible and executable. Trust remains
separate, keyed by model id through `model.trust.set` with its existing audit and
step-up requirements. Disabling an in-use model asks for confirmation in the UI.

DF-28 adds same-origin, session-cookie HTTP actions for chat voice controls:

- `GET /api/chat/voice/<botId>` → `{stt, tts}` booleans, resolved against the
  visible bot's overrides and Hub defaults. Removed/disabled providers are unavailable.
- `POST /api/chat/voice/<botId>/transcribe[?language=xx&prompt=…]` takes raw audio
  bytes with an allowlisted `audio/*` Content-Type (codec parameters accepted). Clips are
  at most 6 MiB (`STT_AUDIO_MAX_BYTES`; a route-level body limit, and the server's body
  cap is raised for this path only: JSON routes keep 1 MiB) and checked against their
  media signature; the provider call may take 90 s. `language` (`SttLanguage`, e.g. `en`,
  `pt-BR`; empty or `auto` means detect) and `prompt` (vocabulary, at most 1000
  characters, control characters removed) are optional; when absent, the Hub uses the
  caller's synced `dictationLanguage` and `dictationVocabulary`, so the web client sends
  neither and vocabulary never travels in a URL. An invalid `language` is 400
  `invalid_language`. The effective STT adapter receives them as `language`/`prompt` and
  omits empty ones. It returns `{text}` (cleaned, secret-scrubbed, nonempty, at most
  64k). An empty transcript, or a known Whisper silence hallucination ("you", "Thanks for
  watching", subtitle credits) on a clip under 64 KiB, is 422 `no_speech`; a provider
  rate limit is 502 `rate_limited`. Recordings are transient; neither audio nor
  transcript is persisted or sent as a message.
- `POST /api/chat/voice/messages/<messageId>/speak` reads the caller's stored,
  final assistant message (at most 16,000 characters), checks current bot access
  and the effective TTS slot, and returns `{attachment}`. Speech uses the existing
  authenticated attachment route. A bounded in-memory cache reuses speech for
  each message and selection, and regenerates it after attachment eviction.

All responses are `no-store`; foreign entities return 404, expired sessions 401,
foreign browser origins 403, concurrent voice requests by the same user 429,
unavailable slots 503, and provider failures a fixed error code with 502.
The UI records only after a click, a hold or the shortcut and browser permission, stops
tracks on cancel, unmount or a hidden page (which finalizes the clip), and limits clips to
300 seconds at 28 kbit/s. It skips the Hub for clips under 400 ms or near-silent audio. A
transcript is inserted at the cursor and remains editable in the composer until Send,
unless the user chose Auto-send (`dictationAutoSend`); a failed transcription keeps the
clip in memory behind Retry. Typed image/audio/video attachments render inline;
provider-only media URLs remain ordinary links and never autoplay remote media.

## Knowledge wiki and long-term memory on the Memory screen (OB-30)

Every user's own, picked from the session; no parameter names another user (INV-03, INV-04).

- `wiki.list` (`{}` → `{pages}`): the caller's wiki pages (`slug`, `title`, `summary`,
  `updated`, `pinned?: true` when pinned for hot-cache auto-loading, and `platform: true` on
  the Hub's own read-only BokyBot pages). OB-54 adds
  `folder` (names joined by `/`, at most 4 deep and 40 characters a name; absent is the top
  level; the platform pages are in `BokyBot`, and no other page may be) and `links` (the
  distinct `[[slug]]` links in the body, for backlinks). A folder is a label in the page's
  frontmatter, not a directory: slugs stay unique across the wiki, so links survive a move. The Hub's own
  `index`, `log` and `schema` are not pages. The `bokybot-*` pages ship with the Hub; they
  appear in the list and in search, and `wiki.read` returns them with `platform: true`.
- `wiki.read` (`{slug}` → `{page, revision}`): one page with its `body` (markdown),
  `sources`, and `pinned?: true` when pinned; NotFound for a page that doesn't exist. A
  `platform: true` page is a Hub-written BokyBot page; its content is trusted and read-only.
- `wiki.write` (`{slug, title, summary, body, folder?, pinned?, base?}` → `{slug, revision, created}`): `base`
  is the revision the page was read at. A stale `base` is Conflict and stores nothing; with
  no `base` only a new page can be made. A reserved name is InvalidParams, and so is any
  `bokybot-*` name: the Hub's BokyBot pages cannot be written or shadowed. OB-54's optional
  `folder` files the page there (`""` is the top level); omitted, an existing page stays where
  it is and a new one goes to the top level. The `BokyBot` folder is InvalidParams. Optional
  `pinned` sets or clears the page's pinned hot-cache flag (omitted keeps the existing state).
- `wiki.pin` (`{slug, pinned, base?}` → `{slug, pinned, revision}`): toggle whether a user
  wiki page is pinned into bots' auto-loaded hot cache (at most 25 pages pinned per user).
  Optional `base` enforces optimistic concurrency (Conflict when stale). Platform/reserved
  names are InvalidParams; missing or other users' pages are NotFound.
- `wiki.delete` (`{slug, base}` → `{ok}`): delete one page; a stale `base` is Conflict and the
  page stays, a platform page InvalidParams, a missing one NotFound.
- `wiki.folder.rename` (`{from, to}` → `{moved}`): refile every page in `from` or below it
  under `to`, all or none. `from` may not be `""`; a result too deep, or `BokyBot` on either
  side, is InvalidParams.
- `wiki.pending` (`{}` → `{writes}`): **Deprecated (OB-97):** bots write, ingest and delete
  wiki pages without asking (a bot shared by someone else asks, and works on the wiki of the
  person using it, never its owner's), so nothing new is staged; the method (with `wiki.pendingText`,
  `wiki.approve` and `wiki.discard`) stays to drain changes already waiting and for existing
  clients. OB-64. The caller's wiki changes waiting for a decision,
  oldest first (at most 20; the Hub keeps at most 20 a user). A `WikiPendingWrite` is
  `{ id (wwr_…), botId, runId?, kind: "write" | "ingest", reason: "tainted" | "unattended",
  taintSources, slug? (a write's page), title, summary?, folder?, sources?, base? (the
  revision a write replaces; absent when the page did not exist), url? (an ingest's source),
  preview (the first 2,000 characters of the proposed text), length, createdAt }`. A bot's
  `wiki_write`/`wiki_ingest` is staged, not written, when its run had read untrusted content
  (a web page, a file, a device, another user's bot — not a read of the owner's own
  configuration, OB-68) or ran unattended (a routine, a card run, a delegated child). All of
  it is model output: render it as text, never markup (INV-21).
- `wiki.pendingText` (`{id}` → `{text}`): the whole proposed text (≤200,000 characters), for
  the screen's "read the whole text". NotFound for an unknown or someone else's id.
- `wiki.approve` (`{id}` → `{approved: true}`): apply a waiting change as its run would have.
  NotFound for an unknown or someone else's id; Conflict when a write's page changed or
  appeared since it was saved (it stays waiting, and the newer page is kept); InvalidParams
  when the wiki refuses it or its text fails the injection scan.
- `wiki.discard` (`{id}` → `{discarded}`): drop a waiting change; false for an unknown or
  someone else's id.

## Subscription usage (OB-28)

`usage.subscriptions` (`{refresh?}` → `{subscriptions}`) is owner-only and read-only. Each
entry has `id` (`claude-code`, `codex`, `grok`, `antigravity`, `opencode-go`, `commandcode`, `vercel-token-pass`), `checkedAt`,
and `accounts`, one per signed-in account: `label` (its email or a name), `windows`
(`name` such as `5-hour`, `Weekly` or `Monthly`, `usedPercent` 0–100, optional `resetsAt`)
and `unavailable` when its usage couldn't be read just now. A subscription the owner hasn't
turned on, or one with no account, is left out. Answers are cached for 5 minutes;
`refresh` asks the providers again, at most every 30 seconds. Each subscription is read
through its own brain's login: Claude Code from Anthropic's `/api/oauth/usage` with the
account's OAuth access token (read, never refreshed, sent only to that origin), Codex from
its own app server's `account/rateLimits/read`, Grok from its agent's `_x.ai/billing`.

## Runtime management (DF-33)

`runtime.list` (`{}` → `{runtimes}`), `runtime.check` (`{}` → `{ok}`),
`runtime.install` and `runtime.cancel` (`{runtimeId: "claude-code" | "codex" | "grok" | "antigravity" | "opencode" | "commandcode"}` →
`{ok}`) are owner-only, except that `runtime.list` answers any enabled user, naming only their own
bots. Every change needs an active signed-in session (step-up); `runtime.list` and
`runtime.scan` only read, so they don't (DF-55: setup's cards and an install's
progress poll must keep working on a session older than ten minutes). Runtime rows
contain `id`, `status` (`managed`, `system`, `missing`), optional `path`, `version`,
`latest` (a version with verified upstream integrity metadata), `progress`
(`waiting`, `downloading`, `installing`, `verifying`), redacted `error`, and `bots`
(`id`, `name`). Install acknowledges a background operation; poll `runtime.list`
for progress and errors. Check refreshes upstream metadata without installing.
Only the built-in IDs are accepted; clients cannot supply a URL, path,
version, command or hash. Updates wait for the runtime's active turns and activate
with an atomic pointer rename after artifact, file and version verification.
`grok` (OB-11), `opencode` (OB-12) and `commandcode` (OB-29) are listed from the machine only (`system` or
`missing`, never `managed`): the Hub doesn't install or update them, and
`runtime.install` refuses them. OpenCode has no sign-in (`runtime.login.start` refuses
it): its free models need no account, so a found OpenCode scans as `signed-in`.

`runtime.scan` (`{}` → `{harnesses, activeLogin?}`, DF-47) answers any enabled user with their own
`accounts` only (a member's rows also leave out `path`, `mode` and the `default` account's sign-in); as a read it needs
no recent sign-in (DF-55). `activeLogin` is the caller's own guided sign-in still
running or starting. A reloaded page or another device can show its link and paste
box. A later scan can replace or clear that view. A terminal event for the same
`attemptId` takes precedence even if it arrives before the scan response.
It returns one row per agent CLI the Hub knows (`claude-code`, `codex`, `grok`,
`antigravity`, `opencode`, `gemini`, `pi`, `commandcode`): `found` (`managed` for the DF-33 copy, else
`system` from `PATH`, `~/.local/bin` or `/usr/local/bin`, else `none`), optional
`path` and `version` (from `--version`, 5 s timeout, child-env allow-list),
`tooOld`, `signIn` (`signed-in`, `signed-out`, `unknown`, or `refused` for an
account on `BOKY_RUNTIME_DENY_ACCOUNTS`), optional `account` (an email) and
`mode` (`subscription` or `api-key`, Claude Code and Codex only), and `adapter`
(`ready` for Claude Code and Codex, `coming-soon` for OpenCode and Gemini,
`unsupported` for Pi). Only a `ready` adapter's sign-in is checked (`claude auth
status --json` under the Hub's own `CLAUDE_CONFIG_DIR`; Codex's app-server
`account/read` under the Hub's own `CODEX_HOME`, DF-36); a system copy is
reported and never updated. (OB-89 removed the result's `defaultBrain` and
`defaultAccountId`.)

DF-58 adds `accounts` to each supported harness row: up to five entries with
`id`, `label` (the owner's label, or the CLI-reported email), nullable `email`,
`createdAt`, `signIn`, `refused`, `ready` and optional `reason`. The first
account keeps id `default` and its existing `runtimes/<id>/home`; no files move.
Each account is a separate `brain.list` entry, labelled "Claude Code – <label>"
or "Codex – <label>".
`bot.create`, `bot.update` and `bot.starters.create` reject a nonexistent
or refused account on the server, and another user's exactly like a nonexistent one.
A subscription account serves only the bots of the user who owns it; the Hub owner may
share such a bot after confirming the account-ban warning. There is no automatic account selection or rotation,
including when a CLI reports a usage limit; waits belong to the selected account.

Account RPCs (DF-58). Every enabled user has their own accounts (`owner_user_id`,
migration 152) and reaches no one else's: another user's is `not_found`, the Hub owner's
`default` `forbidden`, and the Hub owner has no way into a member's. A member adds one only
for a harness the Hub owner has on. Every CLI on a member's account runs in bubblewrap with
the Hub's data folder hidden but for that account and the bot's own folder; where bubblewrap
doesn't work, adding one is `conflict` and its bots are refused.

- `runtime.account.list`: `{runtimeId}` → `{accounts}` (same entries as the scan).
  This read needs no recent sign-in.
- `runtime.account.add`: `{runtimeId}` → `{accountId}`. Rejects unknown request
  fields, including paths. The Hub reserves the sign-in slot before creating
  anything. A sign-in already running or starting returns `conflict` and leaves
  no new account or folder. On success the Hub creates an account ID and an empty
  `runtimes/<id>/accounts/<accountId>/home` with mode 0700, then starts that
  harness's guided login there. Five accounts a user (the Hub owner's including
  `default`) is the cap for each harness; a sixth is `conflict`. Failed or cancelled
  login leaves an account to retry or remove.
- `runtime.account.rename`: `{runtimeId, accountId, label}` → `{ok}`. Labels
  have at most 128 characters; empty resets the display label to the email.
- `runtime.account.remove`: `{runtimeId, accountId, confirm?}` →
  `{bots: [{id, name}], removed}`. Without `confirm`, previews affected bots,
  including archived bots, without changing anything. Confirmation requires a prior preview with the
  same affected bots, checked again after logout. Runs the CLI's own logout
  in that account, then deletes only its validated home (no symlink aliases;
  realpath must be inside that harness's `accounts/`). Failed logout leaves
  the home and assignments intact.
  The Hub owner's bots move to the harness's ready `default`; otherwise, and for a
  member, they are left with no brain (OB-89: their owner picks one). An Approval brain on the removed account
  is left as it was (OB-88): the stale selection is kept, and every decision
  goes to a person until the owner picks another brain. All affected bots' old
  native sessions are cleared.
  `default` cannot be removed.

Add, rename, removal (including preview) and all login changes require an active signed-in session (step-up).
The `runtime.login.*` params and `runtime.login` events accept optional
`accountId` (omitted means `default` for compatibility). Start, submit, cancel
and sign-out operate only on that account. Login/status/model/turn processes
get only its `CLAUDE_CONFIG_DIR` (Claude) or `CODEX_HOME` (Codex) and its own
`HOME`. The Hub never copies credential files; the one it reads is Claude Code's
`.credentials.json`, for the usage bars only (see `usage.subscriptions`). Status is only the
CLI-reported email, and deny-listed emails use the existing deny-list source.

Every harness runs straight on its own CLI login (Sarel 2026-12-09). OB-69d's
subscription proxy (CLIProxyAPI), its `runtime.pool.list` / `runtime.pool.move`
RPCs, the `pooled` flags and the "Pool (any account)" brain were removed; a
client that still calls a pool RPC gets an unknown-method error.

Migration 73 adds `runtime_accounts(id, runtime_id, label, email, created_at)`
with primary key `(runtime_id, id)`. Opening storage discovers existing homes
and seeds their `default` rows. It rewrites `<runtimeId>:<botId>` session keys
to `<runtimeId>:default:<botId>`. New sessions use
`<runtimeId>:<accountId>:<botId>`; changing a bot's brain clears its old native
sessions so an account switch starts fresh.

`brain.list` (`{}` → `{brains}`, DF-57) is every brain a
bot of the caller's can think with, on harness accounts and providers they may use (`docs/design/brains.md`): first each `ready` harness from
the scan as `harness:<runtimeId>:<accountId>`, with `ready` false and a `reason`
("Not installed", "Not signed in", …) when it can't be picked now, and the
harness's own models and their reasoning levels (`RuntimeAdapter.models()`,
cached for 5 minutes); then each enabled provider as `api:<providerId>`, with
the models the owner enabled (DF-29) and their DF-21 effort levels, not ready
until tested; then the brains shared with the caller, each with `sharedBy`
(the owner's name and the caller's budget). Labels are names and
the account's email, never a credential.

**Shared brains.** Anyone can lend a brain they own, without its key, to one user or
to all members (`brain_shares`). A grant to a person wins over the one for all
members. The Hub checks the grant when it lists models, when a bot is saved, and
again before every model call, so narrowing or removing it takes effect at once.
A lent brain works only on the recipient's own private bots, and answers only them.
`allowedModels` narrows it to some of the models the owner has turned on.
`dailyLimitUsd` and `monthlyLimitUsd` cap each recipient per UTC day and month:
every call is priced into `brain_spend_ledger`, one row per run, and the next call is
refused with `brain_spend_cap_exceeded` once the recorded spend reaches a cap. Calls
already running still finish and are paid for, so spend can end slightly over a cap.
A capped grant refuses a model with no known price (`brain_price_unknown`).
A personal subscription (a harness sign-in, a ChatGPT or Grok sign-in, OpenCode Go, Vercel Token Pass) has
no price per token, so no caps, and is shared only after the owner accepts the
account-ban risk; that is kept on the grant and audited. A shared harness is
listed for its recipient but isn't ready: it can't run their bots yet.

**No Hub default brain (OB-89, `protocol!:`).** `brain.default.get` and
`brain.default.set` are gone (`method_not_found`), with `brain.list`'s `default`
and `runtime.scan`'s `defaultBrain`/`defaultAccountId`. Every bot carries its own
brain: migration 102 gave each bot with no brain, model or named model of its own
the stored default (a harness default as its harness brain, an API default as its
model, with the default's effort where it had none; an API default whose provider
row was gone wrote nothing), then dropped `default_brain`. Every creation path picks
a brain: `bot.starters.create` takes one per pick, a bot's `create_bot` with none
named takes the creating bot's own, and Settings always sends one. A bot that still
has none answers with the "pick a brain" error; it never borrows one at run time.

`brain.approval.get` (`{}` → `{brain}`, owner only) and `brain.approval.set`
(`{brain}` → `{brain}`, owner only, needs an active signed-in session) configure the
Hub-wide **Approval Brain** that judges actions on the user's behalf (as Boss) in Auto
mode (migration 101, `approval_brain`). Accepts a tested API provider with one
of its enabled models, or a ready judge-capable harness (`claude-code` or
`codex`, turning that runtime on if needed); other harnesses (`grok`,
`opencode`, `commandcode`, and by name `antigravity`, OB-99) are refused (`invalid_params`). `null` resets to
Automatic (per-bot API model or Claude Code Sonnet / Codex `gpt-6-sol`). One
`brain.approval` audit line records each change. When the configured Approval
Brain can't be resolved, Boss's own brain (the primary bot's) reviews instead, then
the requesting bot's. When no brain can answer, a routine call fails open (allowed and
logged) and a destructive, root or secret-place call fails closed (asks the person).

`brain.swarm.set` (`{brain, allowSwarm}` → `{brain, allowSwarm}`, owner only,
step-up: an active signed-in session, either direction) persists a per-brain swarm toggle in
`brain_settings` (`harness:<runtimeId>:<accountId>` or
`api:<providerId>`) and records a `brain.swarm` audit entry. When enabled, background
task runs on that brain allow parallel subagent/swarm spawning; when disabled, background
task runs cap helper delegation at a single focused subagent (`allowSwarm` absent or
`false` in `ProviderView` / `RuntimeAccountView` / `BrainView`).

`runtime.enable` (`{runtimeId: "claude-code" | "codex" | "grok" | "opencode", enabled}` →
`{ok}`, DF-49; `codex` since DF-36, `grok` since OB-11, `opencode` since OB-12) is the owner's switch for an experimental runtime
brain; each is off by default and each change writes a `brain.swarm.set` (`{brain, allowSwarm}` → `{brain, allowSwarm}`, owner only,
step-up: an active signed-in session, either direction) persists a per-brain swarm toggle in
`brain_settings` (`harness:<runtimeId>:<accountId>` or
`api:<providerId>`) and records a `brain.swarm` audit entry. When enabled, background
task runs on that brain allow parallel subagent/swarm spawning; when disabled, background
task runs cap helper delegation at a single focused subagent (`allowSwarm` absent or
`false` in `ProviderView` / `RuntimeAccountView` / `BrainView`).

`runtime.enable` audit
line. Every `runtime.list` row carries `enabled`. While a runtime is off,
sessions of its existing bots are refused. Turned on, each account serves only the bots of the
user who owns it. Same owner and session (step-up) rules as the other runtime methods.

**Antigravity (OB-99, "Subscription, guarded").** `antigravity` is Google's Antigravity CLI
(`agy` ≥ 1.5.12) over ACP, on the user's own subscription. Under Google's Dec 1, 2026
Clause 6 Terms, the Hub keeps each account to the user who signed in to it and the
unmodified official `agy` loop (`docs/design/antigravity-brain.md`): each user adds accounts
of their own as for any other harness (below), with `HOME` and `GEMINI_HOME` pinned to that
account's home and no rotation between accounts; `bot.create`/`bot.update` refuse another
user's account (`invalid_params`); it is
never a `backupBrain` or the Approval brain (`invalid_params`); and any request served over
DA-05's OpenAI-compatible model proxy (`servedProxy`) is refused before `agy` starts.
Owner chats, owner routines, owner delegations/handoffs, and owner Project Mode runs are
allowed via unmodified `agy acp`. Its sign-in link must
be a `https://accounts.google.com` OAuth URL whose `redirect_uri` is
`https://antigravity.google/oauth-callback`; `runtime.login.submit` takes the bare code or
that callback URL with the same `state`, and refuses anything else (`invalid_params`).
The Hub never reads its token or calls a Google endpoint (usage bars are read solely via the official `agy usage --json` CLI), names
itself `bokybot` to `agy`, and sends no system prompt.

`runtime.login.start` (`{runtimeId, accountId?, replace?}` → `{ok, attemptId?}`),
`runtime.login.cancel` (`{runtimeId, accountId?}` → `{ok}`) and
`runtime.login.submit` (`{runtimeId, accountId?, code}` → `{ok}`, `code` printable ASCII up
to 1024 characters) are the guided sign-in (DF-48), with the same owner and
session (step-up) rules. The Hub assigns a unique `attemptId` (1–64 characters)
to each start. The start response, `activeLogin` and every `runtime.login` event
for that attempt share the ID, including a cancellation during startup. Events
can precede the start response. Clients use the ID to distinguish the replacement
from the sign-in it cancelled. Older Hubs omit the ID.

The Hub runs the CLI's own login in a pseudo-terminal
(Claude Code: `claude auth login --claudeai` under the Hub's `CLAUDE_CONFIG_DIR`)
and reports progress to the caller as `runtime.login` events (`{login}`):
`runtimeId`, `state` (`starting`, `waiting`, `signed-in`, `refused`, `failed`,
`cancelled`, `timed-out`), and while waiting only the sign-in `url` (https, on
the CLI's own sign-in hosts), a `deviceCode`, and `paste: true` when the CLI asks
for the code the page shows; `submit` writes that code to the CLI's stdin. All
other CLI output is discarded; only the outcome is logged (DF-58). The `url` is
taken from an OSC 8 hyperlink's target (Claude Code 2.1.348 prints one) or the
visible text, and either must pass the https schema and the host allow-list. One
login runs at a time (a second `start` is `conflict`, "a sign-in is already
running"). With `replace: true`, the Hub checks the target with a fresh scan and
prepares the profile before stopping the caller's current CLI and sending its
`cancelled` event. Failed preparation preserves the existing login. A caller
cannot replace another user's login or interrupt a start still preparing.
A login is killed after 10 minutes or on `cancel`. When the
CLI exits the Hub re-scans (`runtime.scan`): an account on the deny list is
signed out again and reported `refused` with its `account`. Codex (DF-36) runs
`codex login --device-auth` under the Hub's `CODEX_HOME`: the relayed `url` is
on `openai.com`/`chatgpt.com` and the `deviceCode` is the one printed after
"Enter this one-time code"; nothing to paste. The Hub never asks for or stores a
password.

`runtime.login.signOut` (`{runtimeId}` → `{ok}`, DF-50) runs the CLI's own
sign-out under the Hub's config dir (Claude Code: `claude auth logout`; Codex: `codex logout`): the
refused card's button. Same owner and session (step-up) rules; `conflict` while a
sign-in of that CLI runs or when it is not installed.

The Hub's runtime registry uses `runtimeManager.registry(adapters)` so the agent
loop verifies the selected install before opening a session, and holds its update
lease until the session closes. A cancelled turn can leave that wait immediately.
First installs use `packages/hub/src/runtimes/runtimes.lock.json`; Claude Code
requires Node/npm on the Hub's PATH and uses npm with lifecycle scripts disabled.
The lock pins npm's [package integrity metadata](https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.29)
and the [Codex release asset digests](https://api.github.com/repos/openai/codex/releases/tags/rust-v0.164.0).

### Hub scope switches (DF-65)

`hub.settings.get {}` returns `{features: {sharing, routines, projects, devices},
runtimeSandbox}`, all booleans, to any authenticated client. Missing rows mean each
feature is off and `runtimeSandbox` is on. `hub.settings.set {key, value}` accepts one
of those five keys and a boolean, returns the same settings shape, and requires the
Hub owner and recent authentication (`Forbidden` for members, `ReauthRequired` for
an owner needing step-up). Changes are audited and emit `hub.settings.changed
{settings}` to each active user's stream; clients also read once on connection.

A switched-off feature returns `Forbidden` with a message naming the feature and
containing "turned off for now". This covers `routine.*`, `task.*`, and the background
task Hub tools (`task_spawn`, `task_list`, `task_handoff`, `task_settle`), device
management and external folder browsing, pairing,
and bot-sharing changes or owner reads of member conversations. The built-in Hub
node remains connected for chat tools; external node authentication is refused and
logged while devices are off. Stored grants and feature data are preserved.
`runtimeSandbox` is deprecated (OB-105, 2026-11-28): it is still read, stored and
announced, but the Hub ignores it. A Codex or Claude Code session runs with its OS sandbox
off exactly when its bot's sandbox mode resolves to `host` for the run (the Hub owner's
own unshared bot); every other bot is sandboxed. Hub approvals, credential environment
scrubbing and the rules-folder cwd apply in both modes.
