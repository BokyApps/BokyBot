# The security test harness (SEC-03)

`tests/security/harness/` is what every abuse-case suite in `tests/security/` builds on: a real Hub on a loopback
port, peers that can send anything, and one assertion, **denied plus audited**. `bun test` runs the suites, so CI's
`bun test` step runs them too; `bun test tests/security` runs only them, and `bun test --todo tests/security` also
runs the `test.todo`s, which are the known gaps (each fails today, with a message that says why).

```ts
import { afterEach, test } from "bun:test";
import { ErrorCode } from "@bokybot/protocol";
import { createHarness, expectDeniedAndAudited } from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup()); // stops every Hub, closes every peer and fake node

test("a node token on the client endpoint is refused, closed and audited", async () => {
  const hut = await harness.startHub(); // alice (laptop, phone) and bob (desktop) by default
  const peer = await hut.open("client");
  await peer.clientHello();
  const token = hut.principals.node("alice", "laptop").token;
  await expectDeniedAndAudited(peer, () => peer.requestRaw("client.auth", { method: "token", token }), {
    error: ErrorCode.Unauthenticated,
    close: 1008,
    unchanged: { opens: () => hut.spy.opened.length },
    audit: { probe: hut.audit, kind: "auth.denied", role: "client" },
  });
});
```

## The pieces

| Module | What it gives a suite |
|---|---|
| `hub.ts` | `createHarness()` → `startHub({ principals, auth, authenticator, handler, config, audit })`, a `HubUnderTest` with `open(role)`, `present(endpoint, token)`, `loginClient(user)`, `loginNode(user, device)`, `url(role)`, the `spy`, the `audit` probe and the authenticator's `attempts`. `cleanup()` closes everything. |
| `principals.ts` | `Principals`: users, their devices, a token per client and per node, deterministic ids, `idsOf(user)` for IDOR attempts. `createTestAuthenticator` maps those tokens to those identities: `bearer` (H-07/H-10 shape), `nonce-bound` (models H-12, so replay suites have something to fail against), or deliberately broken (`ignoreRole`, `acceptAnyAs`). |
| `peer.ts` | `RawPeer`: sends anything (`send`, `sendBinary`, `sendJson`, `requestRaw`, `notifyRaw`, or `request` through the real codec), records every frame both ways, and waits with tight bounds: `next(match)`, `response(id)`, `closed(ms)`, `alive()`, `receivedSince(mark)`. |
| `forge.ts` | `wellFormed.*` (the protocol's `encode*`), `forged.*` (hand-built envelopes), the `MALFORMED` corpus with the code each must get, `frameOfSize(bytes)`, `nested(depth)`, `mutate`/`fieldOf`/`retarget` for captured frames, `captured(peer, method)` and `replay(frames, onto, rewrite)`. |
| `impersonate.ts` | `crossRoleCredentials` (every token on the wrong endpoint), `forgedIdentityFields` (every spelling of "I am user/device X" for params), `forgedNodeHello`. |
| `hostile-node.ts` | `hostileNode()`: the P-05 fake node logged in as a real principal, answering every call with a `HOSTILE_OUTPUT` payload (prompt injection, fake turns, control characters, JSON-RPC inside output, markup, at and over the cap). `rawToolResult`/`rawToolProgress` for what the codec refuses. `toolTraffic()` records what reached the node handler; `issueToolCall()` makes the Hub send a `tool.call`. |
| `spy.ts` | `spyHandler(inner)`: wraps the handler under test, records every open, close and call that got past the connection layer, and keeps the live node and client connections. Wire-identical to the unwrapped handler. |
| `assert.ts` | `expectDenied`, `expectAudited`, `expectDeniedAndAudited`, `eventually`. |
| `audit.ts` | The `AuditProbe` interface and `LogAuditProbe`. |

## Denied plus audited

`expectDenied(attacker, attempt, spec)` runs `attempt` (which returns the request id, if it sent one) and checks, as
configured: the reply is an **error** with an expected code and never a result; the socket **closed** with an
expected code and reason within the bound, or (`close: false`) is still open *and answering*; **no victim** socket got
a frame because of it; every **`unchanged`** snapshot (handler state, `spy.calls`, `attempts`) is deep-equal before
and after. `expectDeniedAndAudited` adds the audit half. Write the expectation so it fails if the defence is
removed: `tests/security/harness.test.ts` runs each helper against a broken authenticator or handler to show it does.

### "Audited" is a log check until H-14

There is no audit log yet (H-14, INV-20). Until there is, `LogAuditProbe` reads the Hub's structured logger, passed
in through `startHub`'s `logger` option, and maps the messages the Hub logs on a refusal to audit kinds
(`LOG_MESSAGE_KINDS`: `auth.denied`, `auth.error`, `frame.rejected`, ...). Two rules keep it honest:

- A line only counts if production keeps it: at or above `minLevel`, default `info`, the Hub's default level. A
  refusal logged at `debug` is reported as "logged only below the production level", which is a failure.
- A line with an `audit` field (`logger.warn("...", { audit: "preauth.rejected", conn, role })`) is taken as that
  kind, so the Hub can mark new refusals without this table changing.

This is weaker than INV-20 (a durable row no tool can write or delete). Suites ask the probe, never the log, so when
H-14 lands an audit-table probe implements the same `AuditProbe` interface and the suites stay as they are. What H-14
(and H-03, H-06 for their own refusals) needs to provide for that:

- a way for a test to read audit rows written since a point (a sequence number or rowid works as `mark()`);
- on each row, the fields `AuditQuery` filters on: `kind` (or a decision such as `denied`/`policy-denied` that maps to
  one), `role`, `userId`, `deviceId`, the connection id where there is one, and a reason;
- rows for refusals that never reach a handler (pre-auth, wrong role, strikes, oversize), written by the connection
  layer, not only for tool calls.

## Known gaps the suites track

Each is a `test.todo` with a body that fails today. (Two gaps the harness found on its first run are closed:
INV-03's "audited" — every connection refusal is now logged at `warn` with an `audit` kind — and PR-01's binary
frame cap. Their tests are ordinary tests now.)

- PR-11: a second live connection for the same device does not close the first (H-06).
- H-12: a captured bearer handshake replays on a new connection (accepted M1 risk; TLS only, INV-18).
- SEC-21: tool output is not yet stripped of control characters, fenced or labelled before a prompt, and nothing
  taints a run yet (INV-10, INV-15).
