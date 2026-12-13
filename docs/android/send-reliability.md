# Android send acceptance and recovery

Acceptance criteria: tapping Send consumes the current draft synchronously, shows a pending
user bubble, rejects a second submit while acceptance is in flight, and preserves text typed
after the tap. A failed send restores the original text/uploads only into an empty composer;
Retry resends the original payload and clientMessageId. The same restored draft submitted
with Send also reuses that ID. A Hub message event or RPC result reconciles the bubble.

## Findings and changes

The native path is ChatComposer → ChatScreen → AppViewModel.sendMessage →
HubRpcClient.sendChat → Connection.dispatch/serve → chat.send in
packages/hub/src/agent/runs/chat.ts. Connection.serve awaits only the handler result and then
responds; requests are dispatched concurrently, rather than queued behind an agent turn.
Active runs use the
same chat.send RPC, which stores the user message and returns delivery=steer.

Previously Android cleared the draft only after receiving the RPC response. There was no
in-flight submit guard, so another tap generated another clientMessageId and another message.
ChatSendController now owns synchronous acceptance, optimistic state, failure restoration,
and stable retry identity. The screen keeps its initial composer key when a bot's first
conversation is created, so the next draft and uploaded files remain visible. Reconciliation
examines only conversations with pending sends. A live message.created event echoes the ID,
allowing confirmation even when its RPC acknowledgment was lost.

The connection loop also treated its normal backoff timeout as CancellationException,
leaving a Reconnecting (attempt 1) state until an external wakeup. RPC and handshake timeouts
could similarly cancel their callers instead of recovering. Backoff now expires normally;
request timeout aborts the dead socket and becomes a transport error; chat retry waits for
a live replacement session with the same ID. Disconnects fail outstanding RPCs immediately,
and callbacks from an old session cannot invalidate its replacement. All outgoing RPC
encoding, socket sends, and decoding run on the client's background dispatcher.

RoomHubCache has synchronous DAO methods, but the inspected send path performs no cache
write. Cache hydration, event-batch delta writes, and scheduled persistence already run in
the client's IO scope, outside its state lock. No runBlocking or send mutex was found.

The Hub commits message/run acceptance before replying and did not await model completion
or Antigravity session opening. Runtime startup nevertheless began inline before acceptance
returned. It now yields one event-loop turn, allowing the response to flush before commands,
history, runtime setup, or model work. The active run is registered before startup; cancelling
in that interval prevents startup. Persistence of acceptance is intentionally still required
before acknowledgment. No measured device trace was available to attribute exactly ten
seconds to a single operation; the confirmed UI wait and connection recovery defects are
covered by regression tests.

## Limits and handoff

The existing Hub idempotency map is user-scoped, bounded to 1,000 recent sends, and held in
memory. It deduplicates concurrent and reconnect retries within that window, including
attachment claims and waiting messages. It is not a durable receipt across Hub restarts.
Android pending sends and drafts also live in the ViewModel rather than a persistent outbox.
The ID echoed in live events is not added to the Hub message table. Old Hubs fall back to
reconciliation using messageId from the acknowledgment.

Do not restart bokybot-hub or merge this branch as part of this fix. Testing and release APK
build use /tmp/bokybot-gradle.lock with flock, --no-daemon, and --no-configuration-cache.
No device/emulator was connected during this work; release installation and interactive
latency/double-tap checks must be performed when a device is available.

## Validation

- Independent review completed against base bdbdd21a0a3e8be36686739d0e0cf4e9a146375b;
  fixed the first-chat composer identity, test fixture, and reconciliation cost findings.
- Final targeted Hub/protocol run: 365 passed, 0 failed (chat coordinator, upload behavior,
  protocol domain and methods). Coordinator coverage includes concurrent duplicate RPCs,
  acknowledgment before runtime startup, cancellation before startup, per-user identity,
  and retry after rejected acceptance.
- Broader Hub/protocol run: 570 passed, 21 failed. All 21 failing test names also fail on
  an unchanged HEAD snapshot (215 passed, 21 failed across loop/runtime suites); these are
  existing policy/approval/sandbox expectation failures, not new send regressions.
- bunx biome check on the three changed TypeScript files and bunx tsc --noEmit passed.
- First locked Android run: 24 tests passed across send state, RPC/reconnect, sync, key
  pinning, backoff, and Room cache. Final attachment coverage and release build pending.
