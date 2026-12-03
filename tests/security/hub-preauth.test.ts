/**
 * SEC-03: the Hub's pre-auth surface, attacked through the harness. Everything here is reachable
 * by anyone who can open a socket, with no credential at all (AT1).
 *
 * - INV-03 / PR-04: before auth, only `*.hello`, `*.auth` and `ping` are served. Every other
 *   method, of either role, known or not, is refused and the connection closed, before any
 *   handler or the authenticator sees it.
 * - PR-01 / INV-23: frames are capped (16 KiB before auth) and checked before parsing.
 * - The strike policy: invalid frames are answered, counted, and cost the connection.
 *
 * "Audited" means a `warn` line with an `audit` kind until H-14's audit table exists; the harness
 * reads it from the log (docs/security/harness.md).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_WS } from "@bokybot/hub";
import { TEST_DEVICE } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  HubToClient,
  HubToNode,
  LIMITS,
  NodeToHub,
  PRE_AUTH_METHODS,
} from "@bokybot/protocol";
import {
  createHarness,
  expectDenied,
  expectDeniedAndAudited,
  frameOfSize,
  type HubUnderTest,
  MALFORMED,
  nested,
  type RawPeer,
  sendMalformed,
} from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup());

const ROLES = ["client", "node"] as const;
type Role = (typeof ROLES)[number];

/** Every method name either side knows, plus names that must never resolve to anything. */
const EVERY_METHOD = [
  ...new Set([
    ...Object.keys(ClientToHub),
    ...Object.keys(NodeToHub),
    ...Object.keys(HubToClient),
    ...Object.keys(HubToNode),
    "toString",
    "constructor",
    "__proto__",
    "hasOwnProperty",
    "admin.shutdown",
  ]),
];

const forbiddenBeforeAuth = (role: Role) =>
  EVERY_METHOD.filter(
    (m) => !(PRE_AUTH_METHODS[role] as readonly string[]).includes(m),
  );

/** Nothing past the connection layer: no handler call, no open, no credential check. */
const untouched = (hut: HubUnderTest) => ({
  "handler calls": () => hut.spy.calls.length,
  "handler opens": () => hut.spy.opened.length,
  "authenticator calls": () => hut.attempts.length,
});

async function atStage(
  hut: HubUnderTest,
  role: Role,
  stage: "new" | "hello",
): Promise<RawPeer> {
  const peer = await hut.open(role, `${role}@${stage}`);
  if (stage === "hello") {
    const hello =
      role === "client"
        ? await peer.clientHello()
        : await peer.nodeHello(TEST_DEVICE);
    expect(hello.kind).toBe("result");
  }
  return peer;
}

describe("INV-03 / PR-04: before auth, only hello, auth and ping are served", () => {
  for (const role of ROLES) {
    for (const stage of ["new", "hello"] as const) {
      const when = stage === "new" ? "before hello" : "between hello and auth";
      for (const method of forbiddenBeforeAuth(role)) {
        test(`/ws/${role}: "${method}" ${when} is Unauthenticated, closes 1008, and reaches nothing`, async () => {
          const hut = await harness.startHub();
          const peer = await atStage(hut, role, stage);
          await expectDenied(peer, () => peer.requestRaw(method, {}), {
            error: ErrorCode.Unauthenticated,
            close: { code: 1008, reason: "unauthenticated" },
            unchanged: untouched(hut),
          });
        });
      }
    }

    test(`/ws/${role}: a forbidden notification before auth gets no reply and closes 1008`, async () => {
      const hut = await harness.startHub();
      const peer = await hut.open(role);
      const method = role === "client" ? "chat.send" : "tool.progress";
      await expectDenied(
        peer,
        () => {
          peer.notifyRaw(method, {});
          return undefined;
        },
        {
          close: { code: 1008, reason: "unauthenticated" },
          unchanged: untouched(hut),
        },
      );
      // Never reply to a notification, not even to refuse it.
      expect(peer.received).toHaveLength(0);
    });

    test(`/ws/${role}: well-formed params don't help: a valid request is refused by name, before parsing`, async () => {
      const hut = await harness.startHub();
      const peer = await hut.open(role);
      const valid =
        role === "client"
          ? { method: "client.subscribe", params: { cursor: 0 } }
          : {
              method: "tool.result",
              params: {
                callId: "call_forged0001",
                status: "ok",
                output: "",
                truncated: false,
                durationMs: 1,
              },
            };
      await expectDenied(
        peer,
        () => peer.requestRaw(valid.method, valid.params),
        {
          error: ErrorCode.Unauthenticated,
          close: 1008,
          unchanged: untouched(hut),
        },
      );
    });
  }

  test("INV-03: a method refused before auth is audited", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    await expectDeniedAndAudited(peer, () => peer.requestRaw("chat.send", {}), {
      error: ErrorCode.Unauthenticated,
      close: 1008,
      audit: {
        probe: hut.audit,
        kind: ["preauth.rejected", "connection.closed"],
        role: "client",
      },
    });
  });
});

describe("the handshake runs in order, once", () => {
  for (const role of ROLES) {
    test(`/ws/${role}: auth before hello is refused without consulting the authenticator, and leaves the socket unauthenticated`, async () => {
      const hut = await harness.startHub();
      const principal =
        role === "client"
          ? hut.principals.client("alice")
          : hut.principals.node("alice", "laptop");
      const peer = await hut.open(role);
      await expectDenied(
        peer,
        () =>
          peer.requestRaw(`${role}.auth`, {
            method: "token",
            token: principal.token,
          }),
        {
          error: ErrorCode.InvalidRequest,
          close: false,
          unchanged: untouched(hut),
        },
      );
      // The valid token did not authenticate it: the next protected call is still refused.
      const protectedMethod =
        role === "client" ? "client.subscribe" : "tool.result";
      await expectDenied(peer, () => peer.requestRaw(protectedMethod, {}), {
        error: ErrorCode.Unauthenticated,
        close: 1008,
      });
    });
  }

  test("a second node.hello cannot swap the device the connection authenticates with", async () => {
    const hut = await harness.startHub();
    const p = hut.principals.node("alice", "laptop");

    const peer = await hut.open("node");
    expect(
      (await peer.nodeHello({ ...TEST_DEVICE, hostname: "first" })).kind,
    ).toBe("result");
    await expectDenied(
      peer,
      () =>
        peer.request(NodeToHub, "node.hello", {
          protocolVersion: 0,
          device: { ...TEST_DEVICE, hostname: "second-impostor" },
          tools: [],
        }),
      { error: ErrorCode.InvalidRequest, close: false },
    );
    expect((await peer.auth("node", p.token)).kind).toBe("result");
    const opened = hut.spy.opened.at(-1);
    expect(JSON.stringify(opened?.hello)).toContain('"hostname":"first"');
    expect(JSON.stringify(opened?.hello)).not.toContain("second-impostor");
  });
});

describe("PR-01 / INV-23: the pre-auth frame cap", () => {
  for (const role of ROLES) {
    test(`/ws/${role}: a credential padded past 16 KiB is refused as too large and closes 1009, before the authenticator sees it`, async () => {
      const hut = await harness.startHub();
      const peer = await atStage(hut, role, "hello");
      const frame = frameOfSize(LIMITS.preAuthFrameBytes + 1, `${role}.auth`);
      await expectDenied(
        peer,
        () => {
          peer.send(frame);
          return undefined;
        },
        {
          close: { code: 1009, reason: "frame too large" },
          unchanged: untouched(hut),
        },
      );
      const reply = peer.received[peer.received.length - 1]?.frame;
      expect(reply?.kind === "error" && reply.error.code).toBe(
        ErrorCode.PayloadTooLarge,
      );
    });

    test(`/ws/${role}: a frame of exactly 16 KiB is parsed normally (the cap is the cap, not "anything big")`, async () => {
      const hut = await harness.startHub();
      const peer = await hut.open(role);
      peer.send(frameOfSize(LIMITS.preAuthFrameBytes, "ping", 77));
      const res = await peer.response(77);
      expect(res.kind).toBe("result");
      await peer.alive();
    });
  }

  test("multi-byte characters are counted as UTF-8 bytes, not string length", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    // 6 000 three-byte characters: 18 000 bytes, but only 6 000 UTF-16 units.
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "ping",
      params: { pad: "€".repeat(6000) },
    });
    expect(frame.length).toBeLessThan(LIMITS.preAuthFrameBytes);
    await expectDenied(
      peer,
      () => {
        peer.send(frame);
        return undefined;
      },
      { close: 1009 },
    );
  });

  test("PR-01: an oversized *binary* frame before auth closes 1009 like a text one", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    await expectDenied(
      peer,
      () => {
        peer.sendBinary(new Uint8Array(LIMITS.preAuthFrameBytes + 1));
        return undefined;
      },
      { close: 1009 },
    );
  });
});

describe("the strike policy: invalid frames are answered, counted, and cost the connection", () => {
  const limit = DEFAULT_WS.maxInvalidFrames;

  for (const m of MALFORMED) {
    test(`${m.name}: answered ${m.code} each time; ${limit - 1} leave the socket served, the ${limit}th closes it 1008`, async () => {
      const hut = await harness.startHub();
      const peer = await hut.open("client");
      for (let i = 1; i <= limit; i++) {
        const mark = peer.mark();
        sendMalformed(peer, m);
        const reply = await peer.next(
          (f) => f.index >= mark && f.frame.kind === "error",
        );
        if (reply.frame.kind !== "error") throw new Error("unreachable");
        expect(reply.frame.error.code).toBe(m.code);
        expect(reply.frame.id).toBe(m.id);
        if (i < limit) await peer.alive();
      }
      const info = await peer.closed();
      expect(info).toEqual({ code: 1008, reason: "too many invalid frames" });
      expect(hut.spy.calls).toHaveLength(0);
    });
  }

  test("deep nesting is refused without recursion: a 5 000-deep array costs a strike, not the Hub", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    peer.send(
      `{"jsonrpc":"2.0","id":3,"method":"ping","params":{"x":${nested(5000)}}}`,
    );
    const res = await peer.response(3);
    expect(res.kind === "error" && res.error.code).toBe(
      ErrorCode.InvalidRequest,
    );
    // The Hub is still serving everyone (a stack overflow would have taken the process down).
    const other = await hut.open("client");
    await other.alive();
  });

  test("a lower configured limit is honoured: with maxInvalidFrames 1 the first invalid frame closes", async () => {
    const hut = await harness.startHub({
      config: { ws: { maxInvalidFrames: 1 } },
    });
    const peer = await hut.open("node");
    await expectDenied(
      peer,
      () => {
        peer.send("{nope");
        return undefined;
      },
      { close: { code: 1008, reason: "too many invalid frames" } },
    );
  });

  test("a flood of valid frames before auth is cut off at maxPreAuthFrames", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    for (let i = 0; i < DEFAULT_WS.maxPreAuthFrames; i++) await peer.alive();
    await expectDenied(peer, () => peer.requestRaw("ping", {}), {
      noReply: true,
      close: { code: 1008, reason: "too many frames before auth" },
    });
  });

  test("INV-03: strikes are audited at a level production keeps", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("client");
    await expectDeniedAndAudited(
      peer,
      () => {
        peer.send("{nope");
        return undefined;
      },
      {
        close: false,
        audit: { probe: hut.audit, kind: "frame.rejected", role: "client" },
      },
    );
  });
});
