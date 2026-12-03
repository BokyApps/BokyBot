/**
 * Abuse cases for H-07, M1's single bootstrap token, driven against a real Hub over real
 * WebSockets. TASKS.md rule 6: a 🛡 task ships abuse cases in `tests/security/`, not just
 * happy paths.
 *
 * The authenticator's unit coverage lives with the code (`packages/hub/src/config.test.ts`).
 * This suite asks an attacker's questions of the running system instead: can the credential
 * be replayed, reflected, ground down or slid between endpoints; can a peer choose its own
 * identity; and does any of it reach the log.
 *
 * M1 has exactly one user and one credential **on purpose**. The token is a stopgap that
 * H-10 (users, sessions) and H-12 (device signatures) replace, which is why H-07 keeps it
 * behind the `Authenticator` interface.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type Authenticator,
  BOOTSTRAP_USER_ID,
  type HubServer,
} from "@bokybot/hub";
import {
  captureLogs,
  errorCode,
  startTestHub,
  TEST_DEVICE,
  TEST_TOKEN,
  TestSocket,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  DeviceId,
  ErrorCode,
  LIMITS,
  NodeToHub,
  PROTOCOL_VERSION,
  type User,
} from "@bokybot/protocol";

const running: HubServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((h) => h.stop()));
});

async function start(
  overrides: Parameters<typeof startTestHub>[0] = {},
  deps: Parameters<typeof startTestHub>[1] = {},
): Promise<HubServer> {
  const hub = await startTestHub(overrides, deps);
  running.push(hub);
  return hub;
}

const wsUrl = (hub: HubServer, role: "client" | "node") =>
  `ws://127.0.0.1:${hub.port}/ws/${role}`;

/** The `result` of a response, or a loud failure if the Hub refused it. */
function resultOf<T>(response: unknown): T {
  if (
    response === null ||
    typeof response !== "object" ||
    !("result" in response)
  ) {
    throw new Error(`expected a result, got ${JSON.stringify(response)}`);
  }
  return (response as { result: T }).result;
}

describe("H-07: one token, two endpoints, and the endpoint decides the role", () => {
  test("the bootstrap token authenticates a client and a node as different identities", async () => {
    const hub = await start();

    const client = await TestSocket.client(wsUrl(hub, "client"));
    const user = resultOf<{ user: User }>(client.auth).user;
    expect(user.id).toBe(BOOTSTRAP_USER_ID);
    expect(user.role).toBe("owner");

    const node = await TestSocket.node(wsUrl(hub, "node"));
    const identity = resultOf<{
      deviceId: string;
      userId: string;
      deviceName: string;
    }>(node.auth);
    expect(identity.deviceId).toMatch(/^dev_[0-9a-f]{32}$/);
    expect(identity.userId).toBe(BOOTSTRAP_USER_ID);
    expect(identity.deviceName).toBe(TEST_DEVICE.hostname);

    // Two different hosts must never collapse into one device.
    const other = await TestSocket.node(wsUrl(hub, "node"), TEST_TOKEN, {
      ...TEST_DEVICE,
      hostname: "another-host",
    });
    expect(resultOf<{ deviceId: string }>(other.auth).deviceId).not.toBe(
      identity.deviceId,
    );
  });

  test("a node credential is not accepted on the client endpoint", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "test", version: "0" },
    });

    // The real token, the wrong lifecycle method for this endpoint.
    const res = await socket.call(NodeToHub, "node.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    expect(errorCode(res)).toBe(ErrorCode.Unauthenticated);
    expect((await socket.closed()).code).toBe(1008);
  });

  test("a client credential is not accepted on the node endpoint", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "node"));
    await socket.call(NodeToHub, "node.hello", {
      protocolVersion: PROTOCOL_VERSION,
      device: TEST_DEVICE,
      tools: [],
    });

    const res = await socket.call(ClientToHub, "client.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    expect(errorCode(res)).toBe(ErrorCode.Unauthenticated);
    expect((await socket.closed()).code).toBe(1008);
  });

  test("an authenticated client cannot reach a node method", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));

    // tool.result is node-only and is not a method this connection's table knows: it must
    // be refused as an unknown method, never acknowledged.
    const res = await socket.call(NodeToHub, "tool.result", {
      callId: "call_forged0001",
      status: "ok",
      output: "forged",
      truncated: false,
      durationMs: 1,
    } as never);
    expect(errorCode(res)).toBe(ErrorCode.MethodNotFound);
    expect(res).not.toHaveProperty("result");
  });

  test("an authenticator that returns the wrong role is refused", async () => {
    // The endpoint decides the role (INV-03): an `Authenticator` that hands back the other
    // role must not be trusted, however plausible it looks. This is the guard that keeps a
    // swapped-in H-10/H-12 implementation honest.
    const wrongRole: Authenticator = {
      authenticate: async (role) =>
        role === "client"
          ? {
              role: "node",
              userId: BOOTSTRAP_USER_ID,
              deviceId: DeviceId.parse("dev_11111111111111111111111111111111"),
              deviceName: "not-a-client",
            }
          : null,
    };
    const hub = await start({}, { authenticator: wrongRole });
    const { socket, auth } = await TestSocket.client(wsUrl(hub, "client"));
    expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
    expect(auth).not.toHaveProperty("result");
    expect((await socket.closed()).code).toBe(1008);
  });
});

describe("H-07: the credential is not forgeable, replayable or reflected", () => {
  const FORGED_DEVICE_ID = "dev_forged00000000000000000000000000";
  const FORGED_USER_ID = "usr_forged00000000000000000000000000";

  test("node.hello cannot choose its device id, user id or role", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "node"));

    // Written as raw JSON on purpose: the codec would strip these keys before they ever
    // left the node, and the point is that the Hub ignores them too.
    const forgedHelloId = 9001;
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forgedHelloId,
        method: "node.hello",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          device: TEST_DEVICE,
          tools: [],
          deviceId: FORGED_DEVICE_ID,
          userId: FORGED_USER_ID,
          role: "owner",
        },
      }),
    );
    const hello = await socket.expectResponse(forgedHelloId);
    expect(hello.kind).toBe("result");

    const res = await socket.call(NodeToHub, "node.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    const identity = resultOf<{ deviceId: string; userId: string }>(res);
    expect(identity.deviceId).toMatch(/^dev_[0-9a-f]{32}$/);
    expect(identity.deviceId).not.toBe(FORGED_DEVICE_ID);
    expect(identity.userId).toBe(BOOTSTRAP_USER_ID);
    expect(JSON.stringify(res)).not.toContain("forged");
  });

  test("replaying auth cannot change an identity that is already bound", async () => {
    const hub = await start();
    const { socket, auth } = await TestSocket.client(wsUrl(hub, "client"));
    expect(auth).toHaveProperty("result");

    const replay = await socket.call(ClientToHub, "client.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    expect(errorCode(replay)).toBe(ErrorCode.InvalidRequest);
    // Still the same live connection: a replay is refused, not a second identity.
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    expect(socket.closeInfo).toBeUndefined();
  });

  test("no frame the Hub sends ever carries the credential back", async () => {
    const hub = await start();
    const good = await TestSocket.client(wsUrl(hub, "client"));
    expect(good.auth).toHaveProperty("result");

    const guess = "guess-not-the-token-0123456789abcdef";
    const bad = await TestSocket.client(wsUrl(hub, "client"), guess);
    expect(errorCode(bad.auth)).toBe(ErrorCode.Unauthenticated);
    await bad.socket.closed();

    for (const [socket, secret] of [
      [good.socket, TEST_TOKEN],
      [bad.socket, guess],
    ] as const) {
      for (const frame of socket.received) {
        expect(frame).not.toContain(secret);
      }
    }
  });

  test("one wrong guess costs the connection, so guesses cannot be ground down in place", async () => {
    const hub = await start();
    const { socket, auth } = await TestSocket.client(
      wsUrl(hub, "client"),
      `${TEST_TOKEN}x`,
    );
    expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
    const info = await socket.closed();
    expect(info.code).toBe(1008);

    // A closed socket means every further guess needs a fresh (and rate-limitable) dial.
    expect(socket.closeInfo?.code).toBe(1008);
  });

  test("a nearly-right token is refused with the same bytes as a wholly wrong one", async () => {
    const hub = await start();
    const answers = new Set<string>();
    for (const guess of [
      TEST_TOKEN.slice(0, -1),
      `${TEST_TOKEN}x`,
      TEST_TOKEN.toUpperCase(),
      ` ${TEST_TOKEN}`,
      "a-completely-different-token-0000",
    ]) {
      const { socket, auth } = await TestSocket.client(
        wsUrl(hub, "client"),
        guess,
      );
      expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
      answers.add(JSON.stringify(auth));
      await socket.closed();
    }
    // No oracle: an attacker learns nothing about how close a guess was.
    expect(answers.size).toBe(1);
  });

  test("the Hub itself refuses an empty or oversized credential", async () => {
    // A sender's codec would refuse these, so they are written as raw JSON: the property is
    // that the Hub rejects them too, before it spends any work comparing them.
    const hub = await start();
    for (const token of ["", "x".repeat(LIMITS.token + 100)]) {
      const socket = await TestSocket.connect(wsUrl(hub, "client"));
      await socket.call(ClientToHub, "client.hello", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "test", version: "0" },
      });
      const id = 9002;
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "client.auth",
          params: { method: "token", token },
        }),
      );
      const frame = await socket.expectResponse(id);
      expect(frame.kind).toBe("error");
      if (frame.kind !== "error") return;
      expect(frame.error.code).toBe(ErrorCode.InvalidParams);
      if (token) expect(JSON.stringify(frame)).not.toContain(token);

      // And it did not authenticate: the next real call is still unauthenticated.
      expect(
        errorCode(
          await socket.call(ClientToHub, "client.subscribe", { cursor: 0 }),
        ),
      ).toBe(ErrorCode.Unauthenticated);
    }
  });

  test("malformed frames before auth still cost strikes, not information", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    for (let i = 0; i < 3; i++) {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, result: {} }));
    }
    const info = await socket.closed();
    expect(info.code).toBe(1008);
    for (const frame of socket.received) {
      expect(frame).not.toContain(TEST_TOKEN);
    }
  });
});

describe("H-07: the pre-auth surface is bounded and the credential stays out of the log", () => {
  test("a connection that stalls after hello is dropped", async () => {
    const hub = await start({ ws: { authTimeoutMs: 150 } });
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "test", version: "0" },
    });
    const info = await socket.closed(2000);
    expect(info.code).toBe(1008);
    expect(info.reason).toBe("auth timeout");
  });

  test("pre-auth chatter does not extend the auth deadline", async () => {
    // The deadline is a one-shot timer: an attacker cannot hold an unauthenticated
    // connection open by keeping it busy with the methods that are allowed before auth.
    // The assertion is liveness, not a wall-clock bound — the socket must close *while*
    // frames are still being sent, which a timer reset per frame could not do.
    const hub = await start({ ws: { authTimeoutMs: 300 } });
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: "test", version: "0" },
    });
    // One hello plus at most sixteen pings stays inside `maxPreAuthFrames` (20).
    const pumpBudget = 16;
    let framesSent = 0;
    let closedWhileSending = false;
    const pump = (async () => {
      for (let i = 0; i < pumpBudget; i++) {
        if (socket.closeInfo) {
          closedWhileSending = true;
          return;
        }
        try {
          await socket.call(ClientToHub, "ping", {});
          framesSent++;
        } catch {
          closedWhileSending = true;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    })();
    const info = await socket.closed(2000);
    await pump;

    expect(info.code).toBe(1008);
    expect(info.reason).toBe("auth timeout");
    expect(framesSent).toBeGreaterThan(0);
    // Sixteen frames at 30 ms would outlive the deadline several times over: reaching the
    // end of the budget would mean traffic had pushed the deadline back.
    expect(framesSent).toBeLessThan(pumpBudget);
    expect(closedWhileSending).toBe(true);
  });

  test("the credential never reaches the log, offered or accepted", async () => {
    const { lines, logger } = captureLogs();
    const hub = await start({}, { logger });
    const bad = "not-the-token-0123456789abcdef";

    const good = await TestSocket.client(wsUrl(hub, "client"));
    expect(good.auth).toHaveProperty("result");
    const refused = await TestSocket.client(wsUrl(hub, "client"), bad);
    expect(errorCode(refused.auth)).toBe(ErrorCode.Unauthenticated);
    await refused.socket.closed();
    const node = await TestSocket.node(wsUrl(hub, "node"));
    expect(node.auth).toHaveProperty("result");

    // The Hub really did log (a vacuous "nothing leaked" would be worthless).
    expect(lines.length).toBeGreaterThan(0);
    const text = lines.join("\n");
    expect(text).not.toContain(TEST_TOKEN);
    expect(text).not.toContain(bad);
  });
});
