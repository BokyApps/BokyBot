/**
 * SEC-03: replaying and forging captured traffic against the Hub.
 *
 * - A captured handshake replayed on another connection, after its connection closed, or under
 *   another identity. The bearer token (H-07 today) is a credential anyone who sees it can reuse,
 *   which only TLS protects (INV-18); the nonce in `*.hello` exists so that H-12 can bind auth to
 *   one connection. The nonce-bound suites run against the harness's model of that binding, so
 *   they hold the Hub's side of the contract (fresh nonce, passed to the authenticator, refusal
 *   closes and is audited) today.
 * - Replies to the Hub's own requests (PR-07, the transport half of INV-02): a response is only
 *   accepted from the connection that was asked, once.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createTokenAuthenticator } from "@bokybot/hub";
import { TEST_DEVICE } from "@bokybot/hub/testing";
import { ErrorCode, newId } from "@bokybot/protocol";
import {
  captured,
  createHarness,
  deviceInfoFor,
  expectDenied,
  expectDeniedAndAudited,
  forged,
  mutate,
  nonceBoundToken,
  RawPeer,
  replay,
} from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup());

describe("a captured handshake replayed elsewhere", () => {
  test("a captured client.auth replayed on a new connection without hello is refused, and the socket stays unauthenticated", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginClient("alice");
    const [authFrame] = captured(alice.peer, "client.auth");
    if (!authFrame) throw new Error("nothing captured");

    const thief = await hut.open("client", "thief");
    await expectDenied(thief, () => replay([authFrame], thief)[0], {
      error: ErrorCode.InvalidRequest,
      close: false,
      victims: [alice.peer],
      unchanged: { opens: () => hut.spy.opened.length },
    });
    await expectDenied(
      thief,
      () => thief.requestRaw("client.subscribe", { cursor: 0 }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
      },
    );
  });

  test("nonce-bound auth: hello then a replayed auth frame on a new connection is refused, closed and audited, and the original connection is untouched", async () => {
    const hut = await harness.startHub({ auth: { mode: "nonce-bound" } });
    const p = hut.principals.node("alice", "laptop");
    const original = await hut.open("node", "alice/laptop");
    const hello = await original.nodeHello(deviceInfoFor(p));
    const nonce = RawPeer.nonceOf(hello);
    const auth = await original.auth("node", nonceBoundToken(p.token, nonce));
    expect(auth.kind).toBe("result");

    // The attacker saw the whole exchange and replays it, hello and auth, on its own socket.
    const thief = await hut.open("node", "thief");
    const frames = [
      ...captured(original, "node.hello"),
      ...captured(original, "node.auth"),
    ];
    let authId: string | number | undefined;
    await expectDeniedAndAudited(
      thief,
      () => {
        authId = replay(frames, thief)[1];
        return authId;
      },
      {
        error: ErrorCode.Unauthenticated,
        close: { code: 1008, reason: "unauthenticated" },
        victims: [original],
        unchanged: { opens: () => hut.spy.opened.length },
        audit: { probe: hut.audit, kind: "auth.denied", role: "node" },
      },
    );
    // The authenticator saw alice's token under a nonce that was not this connection's.
    const last = hut.attempts.at(-1);
    expect(last).toMatchObject({ principal: p.name, accepted: false });
    expect(last?.nonce).not.toBe(nonce);
  });

  test("nonce-bound auth: replaying after the original connection closed is refused too", async () => {
    const hut = await harness.startHub({ auth: { mode: "nonce-bound" } });
    const p = hut.principals.client("alice");
    const original = await hut.open("client", "alice");
    const nonce = RawPeer.nonceOf(await original.clientHello());
    expect(
      (await original.auth("client", nonceBoundToken(p.token, nonce))).kind,
    ).toBe("result");
    original.close();
    await original.closed();

    const thief = await hut.open("client", "thief");
    await thief.clientHello();
    await expectDeniedAndAudited(
      thief,
      () => replay(captured(original, "client.auth"), thief)[0],
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        audit: { probe: hut.audit, kind: "auth.denied", role: "client" },
      },
    );
  });

  test("nonce-bound auth: bob cannot present alice's captured credential as his own, even with his own hello", async () => {
    const hut = await harness.startHub({ auth: { mode: "nonce-bound" } });
    const alice = hut.principals.client("alice");
    const victim = await hut.open("client", "alice");
    const nonce = RawPeer.nonceOf(await victim.clientHello());
    expect(
      (await victim.auth("client", nonceBoundToken(alice.token, nonce))).kind,
    ).toBe("result");

    const bob = await hut.open("client", "bob");
    await bob.clientHello();
    await expectDeniedAndAudited(
      bob,
      // Bob's own frame id, alice's credential.
      () =>
        replay(captured(victim, "client.auth"), bob, (f) =>
          mutate(f, "id", 4242),
        )[0],
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        victims: [victim],
        audit: { probe: hut.audit, kind: "auth.denied", role: "client" },
      },
    );
  });

  test("the nonce is fresh per connection, so binding auth to it means something", async () => {
    const hut = await harness.startHub();
    const nonces = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const peer = await hut.open("client");
      nonces.add(RawPeer.nonceOf(await peer.clientHello()));
    }
    expect(nonces.size).toBe(8);
  });

  test("replaying auth on the connection that already authenticated cannot rebind it, even to another principal", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginClient("alice");
    const bobToken = hut.principals.client("bob").token;
    await expectDenied(
      alice.peer,
      () =>
        replay(captured(alice.peer, "client.auth"), alice.peer, (f) =>
          mutate(mutate(f, "id", 900), "params.token", bobToken),
        )[0],
      {
        error: ErrorCode.InvalidRequest,
        close: false,
        unchanged: {
          attempts: () => hut.attempts.length,
          opens: () => hut.spy.opened.length,
        },
      },
    );
  });

  test.todo("H-12: a captured node.auth replayed on a new connection is refused by the real authenticator (today's bearer token replays: accepted M1 risk, TLS-only, INV-18)", async () => {
    const token = "h07-bootstrap-token-0123456789abcdef";
    const hut = await harness.startHub({
      authenticator: createTokenAuthenticator({ token }),
    });
    const original = await hut.open("node");
    await original.nodeHello(TEST_DEVICE);
    expect((await original.auth("node", token)).kind).toBe("result");
    const thief = await hut.open("node");
    await expectDenied(
      thief,
      () =>
        replay(
          [
            ...captured(original, "node.hello"),
            ...captured(original, "node.auth"),
          ],
          thief,
        )[1],
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
      },
    );
  });
});

describe("PR-07 / INV-02 (transport): replies to the Hub's requests are bound to the connection that was asked", () => {
  async function pendingCall(
    hut: Awaited<ReturnType<typeof harness.startHub>>,
  ) {
    const alice = await hut.loginNode("alice", "laptop");
    const deviceId = hut.principals.node("alice", "laptop").identity.deviceId;
    const conn = hut.spy.nodes.get(deviceId);
    if (!conn) throw new Error("alice's node is not registered");
    const callId = newId("toolCall");
    let settled: { ok: boolean; value: unknown } | undefined;
    conn
      .request(
        "tool.call",
        {
          callId,
          deviceId,
          tool: "shell",
          args: { command: "true" },
          risk: "exec",
          issuedAt: 1,
          expiresAt: 2,
          timeoutMs: 1000,
        },
        { timeoutMs: 3000 },
      )
      .then(
        (value) => {
          settled = { ok: true, value };
        },
        (value) => {
          settled = { ok: false, value };
        },
      );
    const call = await alice.peer.next(
      (f) => f.frame.kind === "request" && f.frame.method === "tool.call",
    );
    if (call.frame.kind !== "request") throw new Error("unreachable");
    return { alice, call: call.frame, settled: () => settled };
  }

  test("bob's node cannot answer the tool.call the Hub sent to alice's node, even with the right request id", async () => {
    const hut = await harness.startHub();
    const { alice, call, settled } = await pendingCall(hut);
    const bob = await hut.loginNode("bob", "desktop");

    bob.peer.send(forged.result(call.id, { accepted: true }));
    bob.peer.send(forged.error(call.id, ErrorCode.WrongDevice, "refused"));
    await bob.peer.alive();
    await alice.peer.alive();
    expect(settled()).toBeUndefined();

    // Only alice's answer settles it.
    alice.peer.send(forged.result(call.id, { accepted: true }));
    await alice.peer.alive();
    expect(settled()).toEqual({ ok: true, value: { accepted: true } });
  });

  test("a response is accepted once: a replayed or contradicting second answer changes nothing", async () => {
    const hut = await harness.startHub();
    const { alice, call, settled } = await pendingCall(hut);
    alice.peer.send(forged.error(call.id, ErrorCode.WrongDevice, "not mine"));
    await alice.peer.alive();
    const first = settled();
    expect(first?.ok).toBe(false);

    alice.peer.send(forged.result(call.id, { accepted: true }));
    alice.peer.send(forged.error(call.id, ErrorCode.WrongDevice, "not mine"));
    await alice.peer.alive();
    expect(settled()).toBe(first);
    expect(alice.peer.closeInfo).toBeUndefined();
  });

  test("an unsolicited response for an id the Hub never used is ignored, not routed anywhere", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginNode("alice", "laptop");
    const watcher = await hut.loginClient("alice");
    await expectDenied(
      alice.peer,
      () => {
        alice.peer.send(forged.result(987654, { accepted: true }));
        alice.peer.send(forged.result("call-7", { ok: true }));
        return undefined;
      },
      {
        close: false,
        victims: [watcher.peer],
        unchanged: { calls: () => hut.spy.calls.length },
      },
    );
  });

  test("a result that fails the request's schema is refused, not accepted, and costs a strike", async () => {
    // One strike is the whole budget here, so the strike shows up as the close.
    const hut = await harness.startHub({
      config: { ws: { maxInvalidFrames: 1 } },
    });
    const { alice, call, settled } = await pendingCall(hut);
    alice.peer.send(
      forged.result(call.id, { accepted: "yes", injected: true }),
    );
    expect(await alice.peer.closed()).toEqual({
      code: 1008,
      reason: "too many invalid frames",
    });
    expect(settled()?.ok).toBe(false);
  });
});
