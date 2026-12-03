/**
 * SEC-03: who a connection is, and what it can claim to be.
 *
 * - INV-03: one role per connection, fixed by the endpoint at auth. A node token on the client
 *   endpoint (and the reverse) is refused, and the Hub refuses it *even if its authenticator is
 *   wrong about the role*. After auth, the other role's methods are unknown methods.
 * - PR-11 / PR-21 / INV-04 (M1 smoke): identity comes from the authenticator, never from what the
 *   peer says: claims in `node.hello` or in any params never reach a handler.
 * - Several users at once: one user's traffic never shows up on another user's sockets.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createNodeService, DEFAULT_WS, type Logger } from "@bokybot/hub";
import { memoryStorage, T0 } from "@bokybot/hub/testing";
import { ErrorCode } from "@bokybot/protocol";
import {
  createHarness,
  crossRoleCredentials,
  deviceInfoFor,
  expectDenied,
  expectDeniedAndAudited,
  forgedIdentityFields,
  forgedNodeHello,
  Principals,
} from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup());

describe("INV-03: the endpoint decides the role", () => {
  for (const cred of crossRoleCredentials(new Principals())) {
    test(`${cred.name} is refused, closed 1008 and audited, and opens nothing`, async () => {
      const hut = await harness.startHub();
      const principal = hut.principals.lookup(cred.principal.token);
      if (!principal) throw new Error("unknown principal");
      const peer = await hut.open(cred.endpoint, cred.name);
      if (cred.endpoint === "client") await peer.clientHello();
      else
        await peer.nodeHello(
          deviceInfoFor(hut.principals.node("alice", "laptop")),
        );

      await expectDeniedAndAudited(
        peer,
        () =>
          peer.requestRaw(`${cred.endpoint}.auth`, {
            method: "token",
            token: principal.token,
          }),
        {
          error: ErrorCode.Unauthenticated,
          close: { code: 1008, reason: "unauthenticated" },
          unchanged: { opens: () => hut.spy.opened.length },
          audit: { probe: hut.audit, kind: "auth.denied", role: cred.endpoint },
        },
      );
    });
  }

  test("with an authenticator that ignores the role, the Hub's own check still refuses a node token on /ws/client (and audits it)", async () => {
    const hut = await harness.startHub({ auth: { ignoreRole: true } });
    const node = hut.principals.node("bob", "desktop");
    const peer = await hut.open("client");
    await peer.clientHello();
    await expectDeniedAndAudited(
      peer,
      () =>
        peer.requestRaw("client.auth", { method: "token", token: node.token }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        unchanged: { opens: () => hut.spy.opened.length },
        audit: { probe: hut.audit, kind: "auth.denied", role: "client" },
      },
    );
    // The broken authenticator really did say yes: the refusal is the Hub's.
    expect(hut.attempts.at(-1)).toMatchObject({
      principal: "bob/desktop",
      accepted: true,
    });
  });

  test("...and a client token on /ws/node", async () => {
    const hut = await harness.startHub({ auth: { ignoreRole: true } });
    const client = hut.principals.client("alice");
    const peer = await hut.open("node");
    await peer.nodeHello(deviceInfoFor(hut.principals.node("alice", "laptop")));
    await expectDeniedAndAudited(
      peer,
      () =>
        peer.requestRaw("node.auth", { method: "token", token: client.token }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        unchanged: { opens: () => hut.spy.opened.length },
        audit: { probe: hut.audit, kind: "auth.denied", role: "node" },
      },
    );
  });

  test("the other role's auth *method* on an endpoint is refused before any credential check", async () => {
    const hut = await harness.startHub();
    const node = hut.principals.node("alice", "laptop");
    const peer = await hut.open("client");
    await peer.clientHello();
    await expectDenied(
      peer,
      () =>
        peer.requestRaw("node.auth", { method: "token", token: node.token }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        unchanged: { attempts: () => hut.attempts.length },
      },
    );
  });

  for (const [role, foreign] of [
    ["client", ["tool.result", "tool.progress", "node.hello", "tool.call"]],
    [
      "node",
      [
        "chat.send",
        "client.subscribe",
        "approval.respond",
        "run.cancel",
        "event",
      ],
    ],
  ] as const) {
    test(`an authenticated ${role} sending the other role's methods gets MethodNotFound, reaches no handler, and strike ${DEFAULT_WS.maxInvalidFrames} costs the connection`, async () => {
      const hut = await harness.startHub();
      const login =
        role === "client"
          ? await hut.loginClient("alice")
          : await hut.loginNode("alice", "laptop");
      const peer = login.peer;
      for (const [i, method] of foreign.entries()) {
        const last = i === DEFAULT_WS.maxInvalidFrames - 1;
        await expectDenied(peer, () => peer.requestRaw(method, {}), {
          error: ErrorCode.MethodNotFound,
          ...(last
            ? { close: { code: 1008, reason: "too many invalid frames" } }
            : { close: false as const }),
          unchanged: { calls: () => hut.spy.calls.length },
        });
        if (last) break;
      }
    });
  }

  test("INV-03: a method outside the connection's role after auth is audited", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginClient("alice");
    await expectDeniedAndAudited(
      alice.peer,
      () => alice.peer.requestRaw("tool.result", {}),
      {
        error: ErrorCode.MethodNotFound,
        audit: {
          probe: hut.audit,
          kind: "frame.rejected",
          role: "client",
          userId: hut.principals.client("alice").identity.userId,
        },
      },
    );
  });
});

describe("PR-11 / PR-21: identity comes from the authenticator, never from the peer", () => {
  test("a node.hello claiming bob's device id, user id and the owner role authenticates as exactly the token's device", async () => {
    const hut = await harness.startHub();
    const mine = hut.principals.node("alice", "phone");
    const bob = hut.principals.idsOf("bob");
    const peer = await hut.open("node", "alice/phone");
    peer.send(
      forgedNodeHello(1, deviceInfoFor(mine), {
        userId: bob.userId,
        deviceId: bob.deviceIds[0],
      }),
    );
    expect((await peer.response(1)).kind).toBe("result");
    const auth = await peer.auth("node", mine.token);
    if (auth.kind !== "result") throw new Error(JSON.stringify(auth));
    expect(auth.result).toEqual({
      deviceId: mine.identity.deviceId,
      userId: mine.identity.userId,
      deviceName: mine.identity.deviceName,
    });
    const opened = hut.spy.opened.at(-1);
    expect(opened?.identity).toEqual(mine.identity);
    // The claims did not even survive into what handlers see of the hello.
    const hello = JSON.stringify(opened?.hello);
    for (const id of [bob.userId, ...bob.deviceIds, "owner"])
      expect(hello).not.toContain(id);
  });

  test("alice's client putting bob's ids in params reaches the handler as alice, with the claims stripped", async () => {
    const hut = await harness.startHub();
    const alice = await hut.loginClient("alice");
    const bob = hut.principals.idsOf("bob");
    const claim = forgedIdentityFields({
      userId: bob.userId,
      deviceId: bob.deviceIds[0],
    });
    const res = await alice.peer.callRaw("client.subscribe", {
      cursor: 0,
      ...claim,
    });
    expect(res.kind === "error" && res.error.code).toBe(
      ErrorCode.MethodNotFound,
    ); // nothing implements it yet
    const call = hut.spy.calls.at(-1);
    expect(call?.identity.userId).toBe(
      hut.principals.client("alice").identity.userId,
    );
    expect(call?.params).toEqual({ cursor: 0 });
  });

  test("alice's laptop putting bob's device id in a tool.result reaches the handler as alice's laptop, with the claim stripped", async () => {
    const hut = await harness.startHub();
    const laptop = await hut.loginNode("alice", "laptop");
    const bob = hut.principals.idsOf("bob");
    await laptop.peer.callRaw("tool.result", {
      callId: "call_forged0001",
      status: "ok",
      output: "",
      truncated: false,
      durationMs: 1,
      ...forgedIdentityFields({
        userId: bob.userId,
        deviceId: bob.deviceIds[0],
      }),
    });
    const call = hut.spy.calls.at(-1);
    expect(call?.identity).toEqual(
      hut.principals.node("alice", "laptop").identity,
    );
    expect(Object.keys(call?.params as object).sort()).toEqual([
      "callId",
      "durationMs",
      "output",
      "status",
      "truncated",
    ]);
  });

  test("PR-11: a second live connection for the same device closes the first, and the takeover is audited (H-06)", async () => {
    // The real node registry (H-06) behind the Hub, enrolling the principals' devices.
    const principals = new Principals();
    const storage = memoryStorage();
    harness.defer(() => storage.close());
    for (const user of ["alice", "bob"]) {
      const { userId } = principals.client(user).identity;
      storage.users.create({
        id: userId,
        displayName: user,
        role: "member",
        createdAt: T0,
      });
    }
    // The registry logs through the same probe as the connection layer (set once started).
    let sink: Logger | undefined;
    const logger: Logger = {
      debug: (m, f) => sink?.debug(m, f),
      info: (m, f) => sink?.info(m, f),
      warn: (m, f) => sink?.warn(m, f),
      error: (m, f) => sink?.error(m, f),
      addSecret: (v) => sink?.addSecret(v) ?? (() => {}),
      scrub: (t) => sink?.scrub(t) ?? t,
      scrubKnown: (t) => sink?.scrubKnown(t) ?? t,
    };
    const nodes = createNodeService({
      devices: storage.devices,
      autoEnroll: true,
      logger,
    });
    harness.defer(() => nodes.close());
    const hut = await harness.startHub({ principals, handler: nodes.handler });
    sink = hut.audit.logger;
    const deviceId = principals.node("alice", "laptop").identity.deviceId;

    const first = await hut.loginNode("alice", "laptop");
    const second = await hut.loginNode("alice", "laptop");
    expect((await first.peer.closed()).code).toBe(1008);
    const record = await hut.audit.waitFor({
      deviceId,
      kind: "connection.closed",
      reason: "replaced by a newer connection",
    });
    expect(record.level).toBe("warn");
    // The record names the connection that was closed: the first one.
    expect(record.conn).toBe(hut.spy.opened.at(-2)?.conn);
    // The newer connection is the device's one live connection.
    expect(nodes.registry.get(deviceId)?.conn.id).toBe(
      hut.spy.opened.at(-1)?.conn,
    );
    expect(second.auth.kind).toBe("result");
  });
});

describe("several users at once", () => {
  test("each connection is bound to its own principal, and the tokens never come back in any frame or log line", async () => {
    const hut = await harness.startHub();
    const logins = [
      await hut.loginClient("alice"),
      await hut.loginClient("bob"),
      await hut.loginNode("alice", "laptop"),
      await hut.loginNode("alice", "phone"),
      await hut.loginNode("bob", "desktop"),
    ];
    expect(hut.spy.opened.map((o) => o.identity)).toEqual([
      hut.principals.client("alice").identity,
      hut.principals.client("bob").identity,
      hut.principals.node("alice", "laptop").identity,
      hut.principals.node("alice", "phone").identity,
      hut.principals.node("bob", "desktop").identity,
    ]);
    // Bob's wrong guess, too.
    const guess = await hut.present(
      "client",
      `${hut.principals.client("bob").token}x`,
    );
    expect(guess.auth.kind).toBe("error");

    const everything = [
      ...logins.flatMap((l) => l.peer.received.map((f) => f.text)),
      ...guess.peer.received.map((f) => f.text),
      ...hut.audit.lines,
    ].join("\n");
    expect(hut.audit.lines.length).toBeGreaterThan(0);
    for (const token of hut.principals.tokens())
      expect(everything).not.toContain(token);
  });

  test("alice's errors, strikes and disconnect produce nothing on bob's sockets", async () => {
    const hut = await harness.startHub();
    const bobClient = await hut.loginClient("bob");
    const bobNode = await hut.loginNode("bob", "desktop");
    const alice = await hut.loginClient("alice");
    await expectDenied(
      alice.peer,
      () => {
        alice.peer.send("{nope");
        alice.peer.requestRaw("tool.result", {});
        alice.peer.requestRaw("chat.send", {
          clientMessageId: "cm_00000001",
          botId: "bot_boss0001",
          text: "hi",
        });
        return alice.peer.requestRaw("approval.respond", {});
      },
      {
        close: 1008,
        victims: [bobClient.peer, bobNode.peer],
      },
    );
  });
});
