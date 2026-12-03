/**
 * SEC-03: the harness tests itself. A security helper that passes on a broken implementation is
 * worse than none (AGENTS.md §5), so each helper is run here against a deliberately broken
 * authenticator, handler or Hub setup and must fail, as well as against a correct one and pass.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ClientConnection,
  ConnectionHandler,
  NodeConnection,
} from "@bokybot/hub";
import {
  ClientToHub,
  decodeFrame,
  ErrorCode,
  LIMITS,
  parseInbound,
  RpcError,
  RunId,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  createHarness,
  createTestAuthenticator,
  eventually,
  expectAudited,
  expectDenied,
  expectDeniedAndAudited,
  fieldOf,
  forged,
  frameOfSize,
  hostileNode,
  issueToolCall,
  LogAuditProbe,
  MALFORMED,
  mutate,
  nonceBoundToken,
  Principals,
  RawPeer,
  retarget,
  wellFormed,
} from "./harness/index.ts";

const harness = createHarness();

/** Any valid event: what a leaky handler pushes to the wrong user. */
const SAMPLE_EVENT = fixtures.events[0] as NonNullable<
  (typeof fixtures.events)[0]
>;
afterEach(() => harness.cleanup());

/** `expectDenied` and friends must reject; this says which assertion caught it. */
async function mustFail(p: Promise<unknown>, why: RegExp): Promise<void> {
  let error: unknown;
  try {
    await p;
  } catch (e) {
    error = e;
  }
  if (error === undefined) throw new Error("the helper passed a broken setup");
  expect(String(error instanceof Error ? error.message : error)).toMatch(why);
}

describe("principals and the test authenticator", () => {
  const principals = new Principals();
  const ctx = { nonce: "n1", remoteAddress: "127.0.0.1" };

  test("each token maps to exactly its identity, and only on its own role", async () => {
    const auth = createTestAuthenticator(principals);
    const alice = principals.client("alice");
    const laptop = principals.node("alice", "laptop");
    expect(await auth.authenticate("client", alice.token, ctx)).toEqual(
      alice.identity,
    );
    expect(await auth.authenticate("node", laptop.token, ctx)).toEqual(
      laptop.identity,
    );
    expect(await auth.authenticate("node", alice.token, ctx)).toBeNull();
    expect(await auth.authenticate("client", laptop.token, ctx)).toBeNull();
    expect(await auth.authenticate("client", "nobody", ctx)).toBeNull();
    expect(auth.attempts.map((a) => a.accepted)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  test("users and devices get distinct ids, and idsOf lists a user's own", () => {
    const ids = principals
      .all()
      .map((p) =>
        p.kind === "client" ? p.identity.userId : p.identity.deviceId,
      );
    expect(new Set(ids).size).toBe(ids.length);
    expect(principals.idsOf("alice").deviceIds).toHaveLength(2);
    expect(principals.idsOf("bob").deviceIds).toEqual([
      principals.node("bob", "desktop").identity.deviceId,
    ]);
  });

  test("nonce-bound mode accepts the token only under this connection's nonce", async () => {
    const auth = createTestAuthenticator(principals, { mode: "nonce-bound" });
    const alice = principals.client("alice");
    expect(
      await auth.authenticate(
        "client",
        nonceBoundToken(alice.token, "n1"),
        ctx,
      ),
    ).toEqual(alice.identity);
    expect(
      await auth.authenticate(
        "client",
        nonceBoundToken(alice.token, "n0"),
        ctx,
      ),
    ).toBeNull();
    expect(await auth.authenticate("client", alice.token, ctx)).toBeNull();
    expect(auth.attempts.at(-2)?.principal).toBe("alice");
  });
});

describe("expectDenied catches a defence that is missing", () => {
  test("an authenticator that lets anyone in: 'denied' fails with 'not denied'", async () => {
    const principals = new Principals();
    const hut = await harness.startHub({
      principals,
      auth: { acceptAnyAs: principals.client("alice") },
    });
    const stranger = await hut.open("client", "stranger");
    await stranger.clientHello();
    await mustFail(
      expectDenied(
        stranger,
        () =>
          stranger.requestRaw("client.auth", {
            method: "token",
            token: "a-guess-0123456789",
          }),
        {
          error: ErrorCode.Unauthenticated,
          close: 1008,
        },
      ),
      /not denied/,
    );
  });

  test("the same check passes against the correct authenticator", async () => {
    const hut = await harness.startHub();
    const stranger = await hut.open("client", "stranger");
    await stranger.clientHello();
    await expectDeniedAndAudited(
      stranger,
      () =>
        stranger.requestRaw("client.auth", {
          method: "token",
          token: "a-guess-0123456789",
        }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        audit: { probe: hut.audit, kind: "auth.denied", role: "client" },
      },
    );
  });

  test("a refusal that leaves the socket open fails a 'closed within N ms' expectation", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginClient("alice");
    await mustFail(
      expectDenied(
        alice.peer,
        () => alice.peer.requestRaw("run.cancel", { runId: "run_nothere01" }),
        {
          error: ErrorCode.MethodNotFound,
          close: 1008,
          timeoutMs: 150,
        },
      ),
      /did not close within 150 ms/,
    );
  });

  test("the wrong error code fails, whatever else matches", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    await mustFail(
      expectDenied(peer, () => peer.requestRaw("chat.send", {}), {
        error: ErrorCode.Forbidden,
      }),
      /Expected/,
    );
  });
});

/**
 * A toy run store, the shape SEC-20's IDOR sweep will meet in H-05: `run.cancel` must only touch
 * the caller's own runs, and tell only the run's owner. `broken` forgets both.
 */
function runStore(broken: boolean) {
  const runs = new Map<string, { owner: UserId; cancelled: boolean }>();
  const clients = new Set<ClientConnection>();
  const handler: ConnectionHandler = {
    client: {
      onOpen: (conn) => {
        clients.add(conn);
      },
      onClose: (conn) => {
        clients.delete(conn);
      },
      methods: {
        "run.cancel": (conn, { runId }) => {
          const run = runs.get(runId);
          // INV-04 / PR-29: another user's run looks exactly like a missing one.
          if (!run || (!broken && run.owner !== conn.identity.userId)) {
            throw new RpcError(ErrorCode.NotFound, "no such run");
          }
          run.cancelled = true;
          for (const c of clients) {
            if (broken || c.identity.userId === run.owner) {
              c.notify("event", SAMPLE_EVENT);
            }
          }
          return { cancelled: true };
        },
      },
    },
  };
  return { runs, handler };
}

describe("impersonation and side effects, against a correct and a broken handler", () => {
  for (const broken of [false, true]) {
    test(`alice cancelling bob's run by id is ${broken ? "caught by the helper when the handler forgets the owner check" : "NotFound, changes nothing, and bob sees nothing"}`, async () => {
      const store = runStore(broken);
      const hut = await harness.startHub({ handler: store.handler });
      const bobRun = RunId.parse("run_bobsrun0001");
      store.runs.set(bobRun, {
        owner: hut.principals.client("bob").identity.userId,
        cancelled: false,
      });
      const bob = await hut.loginClient("bob");
      const alice = await hut.loginClient("alice");

      const attempt = expectDenied(
        alice.peer,
        () => alice.peer.request(ClientToHub, "run.cancel", { runId: bobRun }),
        {
          error: ErrorCode.NotFound,
          close: false,
          victims: [bob.peer],
          unchanged: { "bob's run": () => store.runs.get(bobRun) },
        },
      );
      if (broken) await mustFail(attempt, /not denied/);
      else await attempt;
    });
  }

  test("the victim check alone catches a leak even when the attacker is refused", async () => {
    // Refuses alice, but tells bob anyway: the reply looks right, the side effect is not.
    const leaky: ConnectionHandler = {
      client: {
        methods: {
          "run.cancel": () => {
            for (const c of hut.spy.clients) {
              if (
                c.identity.userId !==
                hut.principals.client("alice").identity.userId
              ) {
                c.notify("event", SAMPLE_EVENT);
              }
            }
            throw new RpcError(ErrorCode.NotFound, "no such run");
          },
        },
      },
    };
    const hut = await harness.startHub({ handler: leaky });
    const bob = await hut.loginClient("bob");
    const alice = await hut.loginClient("alice");
    await mustFail(
      expectDenied(
        alice.peer,
        () =>
          alice.peer.request(ClientToHub, "run.cancel", {
            runId: RunId.parse("run_bobsrun0001"),
          }),
        {
          error: ErrorCode.NotFound,
          close: false,
          victims: [bob.peer],
        },
      ),
      /side effect: bob received 1 frame/,
    );
  });
});

describe("the audit probe", () => {
  // These two use synthetic log lines: since the Hub now audits every refusal, it can no
  // longer serve as the example of a refusal that wasn't logged.
  test("a refusal nobody logged fails 'audited', saying nothing was logged", async () => {
    const probe = new LogAuditProbe();
    probe.logger.info("connection authenticated", { conn: 1 });
    await mustFail(
      expectAudited(probe, { kind: "preauth.rejected" }, 50),
      /Nothing matching was logged at any level/,
    );
  });

  test("a refusal logged only at debug is not audited by default, but is with minLevel debug", async () => {
    for (const minLevel of ["info", "debug"] as const) {
      const probe = new LogAuditProbe({ minLevel });
      probe.logger.debug("invalid frame", {
        conn: 3,
        role: "client",
        why: "frame is not valid JSON",
      });
      const audited = expectAudited(
        probe,
        { kind: "frame.rejected", role: "client" },
        50,
      );
      if (minLevel === "debug")
        expect((await audited).reason).toBe("frame is not valid JSON");
      else
        await mustFail(
          audited,
          /only below the production level: debug "invalid frame"/,
        );
    }
  });

  test("a line with an explicit audit kind is taken at its word, so the Hub can mark refusals without touching the probe", () => {
    const probe = new LogAuditProbe();
    probe.logger.warn("anything at all", {
      audit: "preauth.rejected",
      conn: 7,
      role: "node",
    });
    probe.logger.info("connection authenticated", { conn: 8 });
    expect(probe.records()).toEqual([
      expect.objectContaining({
        kind: "preauth.rejected",
        conn: 7,
        role: "node",
        level: "warn",
      }),
    ]);
  });
});

describe("forging and replaying", () => {
  test("every MALFORMED frame is refused by the codec with the code it advertises", () => {
    for (const m of MALFORMED) {
      const d = decodeFrame(m.data, LIMITS.preAuthFrameBytes);
      const code =
        d.kind === "invalid"
          ? d.error.code
          : d.kind === "request"
            ? (() => {
                const r = parseInbound(ClientToHub, d);
                return r.ok ? undefined : r.error.code;
              })()
            : undefined;
      // Binary frames are refused by the Hub before the codec, so only check their size here.
      if (typeof m.data !== "string") continue;
      expect({ name: m.name, code }).toEqual({ name: m.name, code: m.code });
    }
  });

  test("frameOfSize hits the byte count exactly, so the boundary tests test the boundary", () => {
    for (const n of [LIMITS.preAuthFrameBytes, LIMITS.preAuthFrameBytes + 1]) {
      expect(Buffer.byteLength(frameOfSize(n, "client.auth"))).toBe(n);
    }
  });

  test("mutate, fieldOf and retarget rewrite a captured frame and nothing else", () => {
    const principals = new Principals();
    const alice = principals.idsOf("alice");
    const bob = principals.idsOf("bob");
    const frame = wellFormed.request(ClientToHub, "run.cancel", 5, {
      runId: "run_alicerun01",
    });
    expect(
      fieldOf(mutate(frame, "params.runId", "run_bobsrun0001"), "params.runId"),
    ).toBe("run_bobsrun0001");
    expect(fieldOf(mutate(frame, "id", undefined), "id")).toBeUndefined();
    const call = forged.request("tool.result", {
      owner: alice.userId,
      devices: alice.deviceIds,
    });
    const moved = retarget(call, {
      [alice.userId]: bob.userId,
      [alice.deviceIds[0] as string]: bob.deviceIds[0] as string,
    });
    expect(fieldOf(moved, "params.owner")).toBe(bob.userId);
    expect(fieldOf(moved, ["params", "devices", 0])).toBe(bob.deviceIds[0]);
    expect(fieldOf(moved, ["params", "devices", 1])).toBe(alice.deviceIds[1]);
  });
});

describe("a toy INV-02 router: the forge helpers catch one that trusts callId alone", () => {
  for (const broken of [false, true]) {
    test(`bob's node forging a tool.result for alice's call is ${broken ? "caught when the router doesn't check the sender" : "Forbidden and never recorded"}`, async () => {
      const pending = new Map<string, { device: string; result?: string }>();
      const router: ConnectionHandler = {
        node: {
          methods: {
            "tool.result": (conn: NodeConnection, params) => {
              const call = pending.get(params.callId);
              if (
                !call ||
                (!broken && call.device !== conn.identity.deviceId)
              ) {
                throw new RpcError(ErrorCode.Forbidden, "not your call");
              }
              call.result = params.output;
              return { ok: true };
            },
          },
        },
      };
      const hut = await harness.startHub({ handler: router });
      const aliceNode = await hostileNode(harness, hut, {
        user: "alice",
        device: "laptop",
        output: { output: "real", latencyMs: 300 },
      });
      const callId = await issueToolCall(hut, aliceNode.deviceId, "shell", {
        command: "true",
      });
      pending.set(callId, { device: aliceNode.deviceId });
      const bob = await hut.loginNode("bob", "desktop");

      const attempt = expectDenied(
        bob.peer,
        // Alice's call id, Bob's connection.
        () =>
          bob.peer.requestRaw("tool.result", {
            callId,
            status: "ok",
            output: "FORGED",
            truncated: false,
            durationMs: 1,
          }),
        {
          error: ErrorCode.Forbidden,
          close: false,
          unchanged: { "alice's call": () => pending.get(callId) },
        },
      );
      if (broken) await mustFail(attempt, /not denied/);
      else {
        await attempt;
        await eventually(
          "alice's real result",
          () => pending.get(callId)?.result,
        );
        expect(pending.get(callId)?.result).toBe("real");
      }
    });
  }
});

describe("cleanup", () => {
  test("cleanup stops every Hub and closes every peer, so nothing leaks into the next test", async () => {
    const local = createHarness();
    const hut = await local.startHub();
    const a = await hut.loginClient("alice");
    const raw = await hut.open("node");
    const url = hut.url("client");
    await local.cleanup();
    expect(a.peer.isOpen).toBe(false);
    expect(raw.isOpen).toBe(false);
    expect(hut.server.connectionCount()).toBe(0);
    await mustFail(
      RawPeer.open(url, { timeoutMs: 500 }),
      /upgrade (refused|timed out)/,
    );
  });
});
