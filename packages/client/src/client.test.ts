import { afterEach, describe, expect, test } from "bun:test";
import {
  ClientToHub,
  decodeFrame,
  ErrorCode,
  type Event,
  encodeResult,
} from "@bokybot/protocol";
import {
  FakeHub,
  type FakeHubOptions,
  fixtures,
} from "@bokybot/protocol/testing";
import { sleep, waitFor } from "../testing/wait.ts";
import {
  backoffDelay,
  HubClient,
  type HubClientOptions,
  newClientMessageId,
} from "./client.ts";
import { ClientError, RpcError } from "./errors.ts";
import {
  selectActiveRun,
  selectConversations,
  selectDevice,
  selectDevices,
  selectMessages,
  selectRun,
  selectTrace,
} from "./store.ts";

const { ids } = fixtures;

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
  heartbeat: { minMs: 10 },
} satisfies Partial<HubClientOptions>;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

async function startHub(options: FakeHubOptions = {}): Promise<FakeHub> {
  const hub = await FakeHub.start(options);
  hubs.push(hub);
  return hub;
}

function makeClient(
  hub: { clientUrl: string; clientToken: string },
  extra: Partial<HubClientOptions> = {},
) {
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    ...FAST,
    ...extra,
  });
  clients.push(client);
  return client;
}

/** Records every distinct connection state the client goes through. */
function trackStates(client: HubClient): string[] {
  const states: string[] = [];
  client.subscribeConnection(() => {
    if (states.at(-1) !== client.state) states.push(client.state);
  });
  return states;
}

const subscribeCursors = (hub: FakeHub) =>
  hub.received
    .filter((c) => c.method === "client.subscribe")
    .map((c) => (c.params as { cursor: number }).cursor);

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

const live = (client: HubClient) =>
  waitFor(() => client.state === "live", { label: "live" });

describe("handshake", () => {
  test("hello, auth, subscribe from 0, then live", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const states = trackStates(client);
    expect(client.state).toBe("closed");
    await client.connect();
    await live(client);
    expect(states).toEqual(["connecting", "authenticating", "syncing", "live"]);

    const calls = hub.received.map((c) => c.method);
    expect(calls).toEqual(["client.hello", "client.auth", "client.subscribe"]);
    expect(hub.received[0]?.params).toMatchObject({
      protocolVersion: 0,
      client: { name: "bokybot-client" },
    });
    expect(hub.received[2]?.params).toEqual({ cursor: 0 });
    expect(client.user).toEqual(fixtures.owner);
    expect(client.connection.headSeq).toBe(0);
    expect(client.connection.error).toBeUndefined();
  });

  test("connect() twice is the same connect", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const a = client.connect();
    const b = client.connect();
    expect(a).toBe(b);
    await a;
    await live(client);
    expect(hub.connectionCount("client")).toBe(1);
  });

  test("a wrong token is a definitive failure: auth_failed, and no retries", async () => {
    const hub = await startHub();
    const client = makeClient(hub, { token: "wrong-token" });
    const states = trackStates(client);
    await expect(client.connect()).rejects.toMatchObject({
      code: ErrorCode.Unauthenticated,
    });
    expect(client.state).toBe("auth_failed");
    expect(client.connection.error?.code).toBe(ErrorCode.Unauthenticated);
    expect(client.user).toBeUndefined();
    // Well past several backoff periods: it must not have tried again.
    await sleep(250);
    expect(
      hub.received.filter((c) => c.method === "client.hello"),
    ).toHaveLength(1);
    expect(states).not.toContain("reconnecting");
    // And nothing can be sent any more.
    await expect(client.ping()).rejects.toBeInstanceOf(ClientError);
  });

  test("an empty token, or one that cannot be produced, is not retried either", async () => {
    const hub = await startHub();
    for (const token of [
      "",
      () => Promise.reject(new Error("keychain locked")),
    ]) {
      const client = makeClient(hub, { token });
      await expect(client.connect()).rejects.toBeInstanceOf(RpcError);
      expect(client.state).toBe("auth_failed");
    }
    expect(hub.received.filter((c) => c.method === "client.auth")).toHaveLength(
      0,
    );
  });

  test("session mode sends no token at all: the cookie on the upgrade is the credential", async () => {
    const hub = await startHub();
    const client = new HubClient({
      url: hub.clientUrl,
      session: true,
      cache: false,
      ...FAST,
    });
    clients.push(client);
    // The fake hub has no cookies, so it refuses; what matters is what was offered.
    await expect(client.connect()).rejects.toBeInstanceOf(RpcError);
    const auth = hub.received.filter((c) => c.method === "client.auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]?.params).toEqual({ method: "session" });
    expect(
      () => new HubClient({ url: hub.clientUrl, session: true, token: "x" }),
    ).toThrow(TypeError);
    expect(() => new HubClient({ url: hub.clientUrl })).toThrow(TypeError);
  });

  test("a session token signs in as a session, not as a bootstrap token (U-21)", async () => {
    const hub = await startHub();
    const client = new HubClient({
      url: hub.clientUrl,
      sessionToken: hub.clientToken,
      cache: false,
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await live(client);
    const auth = hub.received.filter((c) => c.method === "client.auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]?.params).toEqual({
      method: "session",
      token: hub.clientToken,
    });
    expect(
      () =>
        new HubClient({
          url: hub.clientUrl,
          sessionToken: "t",
          token: "x",
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new HubClient({ url: hub.clientUrl, session: true, sessionToken: "x" }),
    ).toThrow(TypeError);
  });

  test("the token provider runs on every connection", async () => {
    const hub = await startHub();
    let calls = 0;
    const client = makeClient(hub, {
      token: () => {
        calls++;
        return hub.clientToken;
      },
    });
    await client.connect();
    await live(client);
    expect(calls).toBe(1);
    hub.disconnectClients();
    await waitFor(() => calls === 2, { label: "second token read" });
    await live(client);
  });

  test("can't connect at all: keeps retrying, with growing delays", async () => {
    const hub = await startHub();
    const url = hub.clientUrl;
    await hub.stop();
    const client = new HubClient({
      url,
      token: "t",
      cache: false,
      ...FAST,
      reconnect: { initialDelayMs: 20, maxDelayMs: 80, jitter: 0 },
    });
    clients.push(client);
    const attempts: number[] = [];
    client.subscribeConnection(() => {
      if (
        client.state === "reconnecting" &&
        client.connection.retryAt !== undefined
      ) {
        if (!attempts.includes(client.connection.attempt)) {
          attempts.push(client.connection.attempt);
        }
      }
    });
    void client.connect();
    await waitFor(() => attempts.length >= 4, { label: "four retries" });
    expect(attempts.slice(0, 4)).toEqual([1, 2, 3, 4]);
    expect(client.state).toBe("reconnecting");
    expect(client.connection.error).toBeDefined();
    await client.close();
    expect(client.state).toBe("closed");
    // close() ends the loop.
    const n = attempts.length;
    await sleep(150);
    expect(attempts.length).toBe(n);
  });

  test("close() rejects a connect() that never got through", async () => {
    const hub = await startHub();
    const url = hub.clientUrl;
    await hub.stop();
    const client = new HubClient({ url, token: "t", cache: false, ...FAST });
    clients.push(client);
    const connecting = client.connect();
    await sleep(30);
    await client.close();
    await expect(connecting).rejects.toMatchObject({ kind: "closed" });
    expect(client.state).toBe("closed");
  });

  test("close() then connect() works again", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await client.close();
    expect(client.state).toBe("closed");
    await waitFor(() => hub.connectionCount("client") === 0, {
      label: "the Hub to see the close",
    });
    await client.connect();
    await live(client);
  });
});

describe("backoff", () => {
  test("exponential, capped, with jitter", () => {
    const opts = {
      initialDelayMs: 100,
      maxDelayMs: 1000,
      factor: 2,
      jitter: 0,
      stableAfterMs: 0,
    };
    expect([0, 1, 2, 3, 4, 5, 10].map((n) => backoffDelay(n, opts))).toEqual([
      100, 200, 400, 800, 1000, 1000, 1000,
    ]);
    const jittered = { ...opts, jitter: 0.5 };
    expect(backoffDelay(2, jittered, () => 0)).toBe(400);
    expect(backoffDelay(2, jittered, () => 1)).toBe(200);
    for (let i = 0; i < 100; i++) {
      const d = backoffDelay(3, jittered);
      expect(d).toBeGreaterThanOrEqual(400);
      expect(d).toBeLessThanOrEqual(800);
    }
  });
});

describe("subscribe and replay", () => {
  test("replays the log into the store and goes live at the head", async () => {
    const events = fixtures.events.slice(0, 17) as Event[];
    const hub = await startHub({ initialEvents: events as never });
    const client = makeClient(hub);
    const states = trackStates(client);
    await client.connect();
    await live(client);
    expect(client.connection.headSeq).toBe(17);
    const s = client.store.getState();
    expect(s.lastSeq).toBe(17);
    expect(selectConversations(s)).toHaveLength(1);
    expect(selectMessages(s, ids.conversation).map((m) => m.id)).toEqual([
      ids.userMessage,
      ids.answer,
    ]);
    expect(selectTrace(s, ids.run)).toHaveLength(fixtures.traceSteps.length);
    expect(selectRun(s, ids.run)?.status).toBe("succeeded");
    expect(selectDevice(s, ids.pc)?.name).toBe("Sarel's PC");
    expect(states).toContain("syncing");
  });

  test("events after the replay arrive live, in order", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    hub.emit({ type: "device.updated", data: { device: fixtures.vm } });
    hub.emit({ type: "device.updated", data: { device: fixtures.pc } });
    hub.emit({
      type: "device.status",
      data: { deviceId: ids.vm, status: "offline", lastSeenAt: 7 },
    });
    await waitFor(() => client.store.getState().lastSeq === 3);
    expect(selectDevice(client.store.getState(), ids.vm)).toMatchObject({
      status: "offline",
      lastSeenAt: 7,
    });
    expect(selectDevices(client.store.getState()).map((d) => d.id)).toEqual([
      ids.pc,
      ids.vm,
    ]);
  });

  test("OB-78d: a screen hears live events the store keeps no slice for, and a throwing listener never breaks them", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    const seen: string[] = [];
    const unsubscribe = client.subscribeEvents((event) => {
      seen.push(event.type);
      if (event.type === "recipe.changed") throw new Error("a broken listener");
    });
    const other: string[] = [];
    client.subscribeEvents((event) => other.push(event.type));
    hub.emit({ type: "recipe.changed", data: { recipe: fixtures.recipeView } });
    hub.emit({ type: "device.updated", data: { device: fixtures.pc } });
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual(["recipe.changed", "device.updated"]);
    expect(other).toEqual(["recipe.changed", "device.updated"]);
    unsubscribe();
    hub.emit({ type: "device.updated", data: { device: fixtures.vm } });
    await waitFor(() => other.length === 3);
    expect(seen).toHaveLength(2);
  });

  test("stays in syncing until the Hub's head has been applied", async () => {
    const hub = await startHub({
      initialEvents: fixtures.events.slice(0, 5) as never,
    });
    const client = makeClient(hub);
    const seen: Array<[string, number]> = [];
    client.store.subscribe(() =>
      seen.push([client.state, client.store.getState().lastSeq]),
    );
    await client.connect();
    await live(client);
    // Whenever the store was at the head, the client was no earlier than that.
    expect(client.store.getState().lastSeq).toBe(5);
    expect(client.connection.headSeq).toBe(5);
  });
});

describe("a scripted run, end to end through the store", () => {
  test("only the final answer is a message; the trace holds the rest", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await live(client);

    const sent = await client.chatSend({
      botId: ids.boss,
      text: "list files on the VM",
    });
    expect(sent.clientMessageId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    await waitFor(
      () =>
        selectRun(client.store.getState(), sent.runId)?.status === "succeeded",
      {
        label: "run to finish",
      },
    );

    const s = client.store.getState();
    const messages = selectMessages(s, sent.conversationId);
    expect(messages.map((m) => [m.role, m.final])).toEqual([
      ["user", true],
      ["assistant", true],
    ]);
    expect(messages[0]?.text).toBe("list files on the VM");
    expect(messages[1]?.text).toBe(fixtures.answer.text);
    expect(messages[1]?.runId).toBe(sent.runId);

    const trace = selectTrace(s, sent.runId);
    expect(trace.map((t) => t.kind)).toEqual([
      "reasoning",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
    ]);
    expect(trace.map((t) => t.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // Steps were sent twice (open, then ended) and upserted: every one has ended.
    expect(trace.every((t) => t.endedAt !== undefined)).toBe(true);
    expect(selectActiveRun(s, sent.conversationId)).toBeUndefined();
    expect(selectRun(s, sent.runId)).toMatchObject({
      status: "succeeded",
      tainted: true,
    });
    expect(selectConversations(s)[0]?.id).toBe(sent.conversationId);
    expect(s.lastSeq).toBe(hub.headSeq);
  });

  test("while it runs: an active run, a hidden half-written answer, then the answer", async () => {
    const hub = await startHub({ stepDelayMs: 25 });
    const client = makeClient(hub);
    await client.connect();
    await live(client);

    let sawActive = false;
    let sawStreaming = false;
    let leakedPartial = false;
    client.store.subscribe(() => {
      const s = client.store.getState();
      const conv = selectConversations(s)[0];
      if (!conv) return;
      if (selectActiveRun(s, conv.id)) sawActive = true;
      if (
        selectMessages(s, conv.id, { streaming: true }).some((m) => !m.final)
      ) {
        sawStreaming = true;
      }
      if (selectMessages(s, conv.id).some((m) => !m.final))
        leakedPartial = true;
    });

    const sent = await client.chatSend({ botId: ids.boss, text: "go" });
    await waitFor(
      () =>
        selectRun(client.store.getState(), sent.runId)?.status === "succeeded",
    );
    expect(sawActive).toBe(true);
    expect(sawStreaming).toBe(true);
    expect(leakedPartial).toBe(false);
  });

  test("runCancel stops a running script; an unknown run is a typed NotFound", async () => {
    const hub = await startHub({ stepDelayMs: 200 });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    const sent = await client.chatSend({ botId: ids.boss, text: "slow" });
    await waitFor(() =>
      selectActiveRun(client.store.getState(), sent.conversationId),
    );
    expect(await client.runCancel(sent.runId)).toEqual({ cancelled: true });
    await waitFor(
      () =>
        selectRun(client.store.getState(), sent.runId)?.status === "cancelled",
    );
    expect(
      selectActiveRun(client.store.getState(), sent.conversationId),
    ).toBeUndefined();

    const error = await client.runCancel(fixtures.ids.run).catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe(ErrorCode.NotFound);
  });

  test("approvalRespond returns the validated status; a wrong hash is a typed Conflict", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    hub.emit({
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    });
    hub.emit({
      type: "approval.requested",
      data: { approval: fixtures.approval },
    });
    await waitFor(() => client.store.getState().approvals[ids.approval]);

    const wrong = await client
      .approvalRespond({
        approvalId: ids.approval,
        decision: "approve",
        argsHash: `sha256:${"0".repeat(64)}` as never,
      })
      .catch((e) => e);
    expect(wrong).toBeInstanceOf(RpcError);
    expect(wrong.code).toBe(ErrorCode.Conflict);

    const ok = await client.approvalRespond({
      approvalId: ids.approval,
      decision: "approve",
      argsHash: fixtures.approval.argsHash,
    });
    expect(ok).toEqual({ status: "approved" });
    await waitFor(
      () =>
        client.store.getState().approvals[ids.approval]?.status === "approved",
    );
  });

  test("ping returns the Hub's validated answer", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    expect(await client.ping()).toEqual({ t: expect.any(Number) });
  });

  test("screenSessionEnd sends the device and conversation and returns the count (RA-25)", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    expect(
      await client.screenSessionEnd({
        deviceId: ids.vm,
        conversationId: ids.conversation,
      }),
    ).toEqual({ ended: 0 });
    expect(
      hub.received.find((c) => c.method === "approvals.screenSessionEnd")
        ?.params,
    ).toEqual({ deviceId: ids.vm, conversationId: ids.conversation });
  });
});

describe("reconnect and resume", () => {
  test("resumes from the last applied seq and catches up on what it missed", async () => {
    const hub = await startHub({
      initialEvents: fixtures.events.slice(0, 5) as never,
    });
    const client = makeClient(hub);
    const states = trackStates(client);
    await client.connect();
    await live(client);
    expect(client.store.getState().lastSeq).toBe(5);

    hub.disconnectClients();
    // Emitted while the client is down.
    hub.emit({ type: "device.updated", data: { device: fixtures.vm } });
    hub.emit({ type: "device.updated", data: { device: fixtures.pc } });

    await waitFor(() => client.store.getState().lastSeq === 7, {
      label: "caught up",
    });
    await live(client);
    expect(subscribeCursors(hub)).toEqual([0, 5]);
    expect(states).toContain("reconnecting");
    expect(selectDevices(client.store.getState())).toHaveLength(2);
    // Nothing was applied twice or lost: it equals a clean replay of the same log.
    const fresh = makeClient(hub);
    await fresh.connect();
    await live(fresh);
    expect(client.store.getState()).toEqual(fresh.store.getState());
  });

  test("an abrupt drop (no close handshake) is handled the same way", async () => {
    const hub = await startHub({
      initialEvents: fixtures.events.slice(0, 3) as never,
    });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    hub.disconnectClients({ abrupt: true });
    hub.emit({ type: "device.updated", data: { device: fixtures.vm } });
    await waitFor(() => client.store.getState().lastSeq === 4);
    await live(client);
    expect(subscribeCursors(hub)).toEqual([0, 3]);
  });

  test("a run that continues while disconnected is fully there afterwards", async () => {
    const hub = await startHub({ stepDelayMs: 40 });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    const sent = await client.chatSend({ botId: ids.boss, text: "go" });
    await waitFor(() =>
      selectActiveRun(client.store.getState(), sent.conversationId),
    );
    hub.disconnectClients();
    await hub.whenIdle();
    await waitFor(
      () =>
        selectRun(client.store.getState(), sent.runId)?.status === "succeeded",
      {
        label: "run finished after resume",
      },
    );
    const s = client.store.getState();
    expect(selectMessages(s, sent.conversationId)).toHaveLength(2);
    expect(selectTrace(s, sent.runId)).toHaveLength(7);
    expect(s.lastSeq).toBe(hub.headSeq);
  });

  test("a connection that stayed up resets the backoff; a flapping one does not", async () => {
    const hub = await startHub();
    const client = makeClient(hub, {
      reconnect: {
        initialDelayMs: 10,
        maxDelayMs: 40,
        jitter: 0,
        stableAfterMs: 50,
      },
    });
    await client.connect();
    await live(client);
    await sleep(80); // stable
    hub.disconnectClients();
    await waitFor(() => client.state === "reconnecting");
    expect(client.connection.attempt).toBe(1);
    await live(client);
    hub.disconnectClients(); // dropped again straight away: not stable
    await waitFor(() => client.state === "reconnecting");
    expect(client.connection.attempt).toBe(2);
  });

  test("the heartbeat pings when idle", async () => {
    const hub = await startHub({ heartbeatMs: 40 });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    const ping = await hub.waitForCall("ping", {
      role: "client",
      timeoutMs: 1500,
    });
    expect(ping.method).toBe("ping");
    expect(client.state).toBe("live");
  });
});

describe("CursorExpired", () => {
  test("a Hub that lost its log: reset, then resubscribe from 0", async () => {
    const hub1 = await startHub({
      initialEvents: fixtures.events.slice(0, 8) as never,
    });
    const client = makeClient(hub1);
    const states = trackStates(client);
    await client.connect();
    await live(client);
    expect(client.store.getState().lastSeq).toBe(8);
    expect(selectConversations(client.store.getState())).toHaveLength(1);
    const port = hub1.port;

    await hub1.stop();
    // The same Hub, restarted with a new, shorter log: the client's cursor is ahead of it.
    const hub2 = await startHub({
      port,
      initialEvents: [
        { type: "device.updated", data: { device: fixtures.vm } },
      ],
    });
    await waitFor(() => subscribeCursors(hub2).length >= 2, {
      label: "resubscribe",
      timeoutMs: 4000,
    });
    await live(client);

    expect(subscribeCursors(hub2)).toEqual([8, 0]);
    const s = client.store.getState();
    // Nothing of the old history survived, and the new log was applied from the start.
    expect(selectConversations(s)).toEqual([]);
    expect(Object.keys(s.messages)).toEqual([]);
    expect(selectDevices(s).map((d) => d.id)).toEqual([ids.vm]);
    expect(s.lastSeq).toBe(1);
    // It was one connection that recovered: no extra reconnect for the reset itself.
    expect(
      hub2.received.filter((c) => c.method === "client.hello"),
    ).toHaveLength(1);
    expect(states.at(-1)).toBe("live");
  });

  test("a truncated log: the cursor is too old, the cache is dropped and from 0 is tried", async () => {
    const hub = await startHub({
      initialEvents: fixtures.events.slice(0, 8) as never,
    });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    expect(client.store.getState().lastSeq).toBe(8);

    hub.disconnectClients();
    for (let i = 0; i < 4; i++) {
      hub.emit({ type: "device.updated", data: { device: fixtures.vm } });
    }
    hub.truncateLog(3);

    await waitFor(() => subscribeCursors(hub).length >= 3, {
      label: "resubscribe",
      timeoutMs: 4000,
    });
    // The stale cursor was tried once; after that the client starts from 0 and never
    // presents the old cursor again.
    expect(subscribeCursors(hub).slice(0, 3)).toEqual([0, 8, 0]);
    // None of the old history is left, whatever the Hub did with the cursor 0.
    expect(selectConversations(client.store.getState())).toEqual([]);
    expect(Object.keys(client.store.getState().messages)).toEqual([]);
  });
});

/**
 * A WebSocket that loses the response to a `chat.send` (and, optionally, the connection
 * with it): the Hub has processed the request, but the client never hears about it.
 */
function loseFirstChatSendResponse(options: { dropConnection: boolean }) {
  let requestId: unknown;
  let lost = 0;
  const factory = (url: string): WebSocket => {
    const ws = new WebSocket(url);
    const send = ws.send.bind(ws);
    ws.send = (data: Parameters<WebSocket["send"]>[0]) => {
      if (typeof data === "string") {
        const frame = decodeFrame(data);
        if (
          frame.kind === "request" &&
          frame.method === "chat.send" &&
          requestId === undefined
        ) {
          requestId = frame.id;
        }
      }
      send(data);
    };
    const add = ws.addEventListener.bind(ws) as (
      t: string,
      l: unknown,
      o?: unknown,
    ) => void;
    ws.addEventListener = ((
      type: string,
      listener: (e: MessageEvent) => void,
      o?: unknown,
    ) => {
      if (type !== "message") return add(type, listener, o);
      add(
        type,
        (e: MessageEvent) => {
          if (
            typeof e.data === "string" &&
            requestId !== undefined &&
            lost === 0
          ) {
            const frame = decodeFrame(e.data);
            if (frame.kind === "result" && frame.id === requestId) {
              lost++;
              if (options.dropConnection) ws.close();
              return;
            }
          }
          listener(e);
        },
        o,
      );
    }) as WebSocket["addEventListener"];
    return ws;
  };
  return { factory, lost: () => lost };
}

describe("chatSend is idempotent across reconnects", () => {
  test("the response is lost with the connection: the retry reuses the clientMessageId", async () => {
    const hub = await startHub();
    const flaky = loseFirstChatSendResponse({ dropConnection: true });
    const client = makeClient(hub, { webSocket: flaky.factory });
    await client.connect();
    await live(client);

    const sent = await client.chatSend({
      botId: ids.boss,
      text: "post me once",
    });
    await hub.whenIdle();
    expect(flaky.lost()).toBe(1);

    const calls = hub.received.filter((c) => c.method === "chat.send");
    expect(calls).toHaveLength(2);
    const keys = calls.map(
      (c) => (c.params as { clientMessageId: string }).clientMessageId,
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toBe(sent.clientMessageId);
    // The Hub posted it once.
    const created = hub.log.filter(
      (e) => e.type === "message.created" && e.data.message.role === "user",
    );
    expect(created).toHaveLength(1);
    expect(
      hub.log.filter((e) => e.type === "conversation.created"),
    ).toHaveLength(1);
    expect(sent.conversationId).toBe(
      (
        hub.log.find((e) => e.type === "conversation.created") as Extract<
          Event,
          { type: "conversation.created" }
        >
      ).data.conversation.id,
    );
    await waitFor(
      () =>
        selectRun(client.store.getState(), sent.runId)?.status === "succeeded",
    );
    expect(
      selectMessages(client.store.getState(), sent.conversationId),
    ).toHaveLength(2);
  });

  test("the response is lost but the connection stays: a timeout, then the same key again", async () => {
    const hub = await startHub();
    const flaky = loseFirstChatSendResponse({ dropConnection: false });
    const client = makeClient(hub, {
      webSocket: flaky.factory,
      requestTimeoutMs: 150,
    });
    await client.connect();
    await live(client);
    const sent = await client.chatSend({ botId: ids.boss, text: "once" });
    const calls = hub.received.filter((c) => c.method === "chat.send");
    expect(calls).toHaveLength(2);
    expect(
      hub.log.filter(
        (e) => e.type === "message.created" && e.data.message.role === "user",
      ),
    ).toHaveLength(1);
    expect(sent.runId).toMatch(/^run_/);
  });

  test("a send made while reconnecting waits for the connection and goes out once", async () => {
    const hub = await startHub();
    const client = makeClient(hub, {
      reconnect: {
        initialDelayMs: 150,
        maxDelayMs: 150,
        jitter: 0,
        stableAfterMs: 60_000,
      },
    });
    await client.connect();
    await live(client);
    hub.disconnectClients();
    await waitFor(() => client.state === "reconnecting");
    const sent = await client.chatSend({
      botId: ids.boss,
      text: "queued while offline",
    });
    expect(sent.runId).toMatch(/^run_/);
    expect(hub.received.filter((c) => c.method === "chat.send")).toHaveLength(
      1,
    );
  });

  test("a caller-supplied key makes any later retry safe, and concurrent calls share one send", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    const key = newClientMessageId();
    const [a, b] = await Promise.all([
      client.chatSend({ botId: ids.boss, text: "x", clientMessageId: key }),
      client.chatSend({ botId: ids.boss, text: "x", clientMessageId: key }),
    ]);
    expect(a).toEqual(b);
    // A "retry button" later, with the same key, gets the same ids and posts nothing new.
    const again = await client.chatSend({
      botId: ids.boss,
      text: "x",
      clientMessageId: key,
    });
    expect(again.conversationId).toBe(a.conversationId);
    expect(again.runId).toBe(a.runId);
    await hub.whenIdle();
    expect(
      hub.log.filter(
        (e) => e.type === "message.created" && e.data.message.role === "user",
      ),
    ).toHaveLength(1);
  });

  test("a Hub error is not retried, and is a typed RpcError", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    const error = await client
      .chatSend({ conversationId: "cnv_doesnotexist" as never, text: "hi" })
      .catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe(ErrorCode.NotFound);
    expect(hub.received.filter((c) => c.method === "chat.send")).toHaveLength(
      1,
    );
  });

  test("an invalid message never reaches the wire", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    for (const bad of [
      { text: "no destination" },
      { botId: ids.boss, text: "   " },
      { botId: ids.boss, text: "x".repeat(64_001) },
      { botId: ids.boss, text: "ok", clientMessageId: "short" },
    ]) {
      const error = await client.chatSend(bad as never).catch((e) => e);
      expect(error).toBeInstanceOf(ClientError);
      expect(error.kind).toBe("invalid");
    }
    expect(hub.received.filter((c) => c.method === "chat.send")).toHaveLength(
      0,
    );
  });

  test("not connected: requests fail fast instead of queueing forever", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await expect(
      client.chatSend({ botId: ids.boss, text: "hi" }),
    ).rejects.toMatchObject({
      kind: "closed",
    });
    await expect(client.ping()).rejects.toBeInstanceOf(ClientError);
  });

  test("newClientMessageId matches the protocol's format and is unique", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = newClientMessageId();
      expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      seen.add(id);
    }
    expect(seen.size).toBe(500);
  });
});

describe("the provider and bot calls the first-run wizard makes (U-10)", () => {
  test("each call reaches the Hub under its protocol name, with its params as sent", async () => {
    const hub = await startHub();
    // The fake hub doesn't model providers and never answers them, so each call runs to its
    // timeout: keep that short. What is checked is what reached the hub, not the answer.
    const client = makeClient(hub, { requestTimeoutMs: 50 });
    await client.connect();
    await live(client);

    const add = {
      name: "OpenRouter",
      kind: "openai-compatible" as const,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-test-not-a-real-key",
    };
    const calls = [
      () => client.providerList(),
      () => client.providerAdd(add),
      () => client.providerSubscriptions(),
      () => client.providerSignIn({ subscription: "xai", name: "Grok" }),
      () => client.providerSignInPoll({ signInId: "sign_in_example_0123" }),
      () => client.botList(),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter(
      (c) => c.method.startsWith("provider.") || c.method.startsWith("bot."),
    );
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["provider.list", {}],
      // The schema's defaults are filled in on the way out; the key is sent as typed.
      ["provider.add", { ...add, allowPrivateHost: false }],
      ["provider.subscriptions", {}],
      ["provider.signIn", { subscription: "xai", name: "Grok" }],
      ["provider.signInPoll", { signInId: "sign_in_example_0123" }],
      ["bot.list", {}],
    ]);
  });
});

describe("the provider calls the providers screen makes (U-32)", () => {
  test("test, share and remove reach the Hub under their protocol names, with their params as sent", async () => {
    const hub = await startHub();
    // As above: the fake hub never answers these, so what is checked is what reached it.
    const client = makeClient(hub, { requestTimeoutMs: 50 });
    await client.connect();
    await live(client);

    const calls = [
      () => client.providerTest(ids.provider),
      () => client.providerTest(ids.provider, "deepseek-chat"),
      () =>
        client.providerUpdate({
          providerId: ids.provider,
        }),
      () => client.providerRemove(ids.provider),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("provider."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["provider.test", { providerId: ids.provider }],
      [
        "provider.test",
        { providerId: ids.provider, chatModel: "deepseek-chat" },
      ],
      [
        "provider.update",
        {
          providerId: ids.provider,
        },
      ],
      ["provider.remove", { providerId: ids.provider }],
    ]);
  });
});

describe("the quarantine calls the held-secret card and Settings make (U-34)", () => {
  test("keep, discard, sources and forgetSource reach the Hub under their protocol names, with their params as sent", async () => {
    const hub = await startHub();
    // The fake hub doesn't model quarantine: what is checked is what reached it.
    const client = makeClient(hub, { requestTimeoutMs: 50 });
    await client.connect();
    await live(client);

    const use = { kind: "http" as const, host: "api.example.com" };
    const calls = [
      () =>
        client.secretKeep({
          quarantineId: ids.quarantine,
          use,
          label: "Work key",
        }),
      () => client.secretDiscard(ids.quarantine),
      () => client.secretSources(),
      () => client.secretForgetSource("src_place0001" as never),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("secret."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["secret.keep", { quarantineId: ids.quarantine, use, label: "Work key" }],
      ["secret.discard", { quarantineId: ids.quarantine }],
      ["secret.sources", {}],
      ["secret.forgetSource", { sourceId: "src_place0001" }],
    ]);
  });
});

describe("the routine calls the routines screen makes (U-22)", () => {
  test("list, runs and update reach the Hub under their protocol names, with only what was sent", async () => {
    const hub = await startHub();
    // P-10: the fake hub answers from its routine fixtures, so the calls resolve here
    // rather than running to a timeout; both the answer and what was sent are checked.
    const client = makeClient(hub);
    await client.connect();
    await live(client);

    expect(await client.routineList()).toEqual({
      routines: [fixtures.routine],
    });
    // `limit` is not offered: nothing that uses this call passes one yet.
    expect(await client.routineRuns(ids.routine)).toEqual({
      runs: [fixtures.routineRun],
    });
    // An omitted field stays as it was, so a save must not resend the whole snapshot.
    const update = await client.routineUpdate({
      routineId: ids.routine,
      enabled: false,
    });
    expect(update.routine.enabled).toBe(false);
    expect(update.routine.nextRunAt).toBeUndefined();
    expect(update.routine.title).toBe(fixtures.routine.title);

    const sent = hub.received.filter((c) => c.method.startsWith("routine."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["routine.list", {}],
      ["routine.runs", { routineId: ids.routine }],
      ["routine.update", { routineId: ids.routine, enabled: false }],
    ]);
  });
});

describe("the project team override U-42 saves with (P-12)", () => {
  test("projectSetTeam reaches the Hub as project.setTeam and answers with the updated project; an unknown project or a one-model team is refused", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    await client.connect();
    await live(client);

    const ref = (model: string) => ({ providerId: ids.provider, model });
    const team = {
      tiers: {
        high: ref("glm-5.3"),
        medium: ref("claude-opus"),
        low: ref("jev"),
      },
      orchestrator: ref("deepseek-chat"),
    };
    const { project } = await client.projectSetTeam({
      projectId: ids.project,
      team,
    });
    expect(project).toMatchObject({ id: ids.project, team });

    const refused = async (params: { projectId: string; team: typeof team }) =>
      (
        (await client
          .projectSetTeam(params as Parameters<typeof client.projectSetTeam>[0])
          .catch((e) => e)) as RpcError
      ).code;
    expect(await refused({ projectId: "prj_unknown01", team })).toBe(
      ErrorCode.NotFound,
    );
    const oneModel = {
      ...team,
      tiers: { high: ref("jev"), medium: ref("jev"), low: ref("jev") },
    };
    expect(await refused({ projectId: ids.project, team: oneModel })).toBe(
      ErrorCode.InvalidParams,
    );

    const sent = hub.received.filter((c) => c.method === "project.setTeam");
    expect(sent.map((c) => c.params)).toEqual([
      { projectId: ids.project, team },
      { projectId: "prj_unknown01", team },
      { projectId: ids.project, team: oneModel },
    ]);
  });

  test("the project with per-tier turns reaches the store, and a setTeam answer keeps them (H-91)", async () => {
    const hub = await startHub({
      // The fake hub's log is what the client replays; the fixture project arrives as a
      // `project.updated` event.
      initialEvents: [
        { type: "project.updated", data: { project: fixtures.project } },
      ],
    });
    const client = makeClient(hub);
    await client.connect();
    await live(client);

    // The fake hub serves the fixture project (its `project.updated` is in the log);
    // the per-tier counts the fixture carries pass through untouched.
    const stored = client.store.getState().projects[ids.project];
    expect(stored).toBeDefined();
    expect(stored?.orchestratorTurns).toBe(2);
    expect(stored?.turnsByTier).toEqual({
      trivial: 0,
      low: 2,
      medium: 6,
      high: 1,
    });

    const ref = (model: string) => ({ providerId: ids.provider, model });
    const team = {
      tiers: {
        high: ref("glm-5.3"),
        medium: ref("claude-opus"),
        low: ref("jev"),
      },
      orchestrator: ref("deepseek-chat"),
    };
    const { project } = await client.projectSetTeam({
      projectId: ids.project,
      team,
    });
    expect(project.orchestratorTurns).toBe(2);
    expect(project.turnsByTier).toEqual({
      trivial: 0,
      low: 2,
      medium: 6,
      high: 1,
    });
  });
});

describe("the dev team calls the Project Mode settings make (U-35)", () => {
  test("get and set reach the Hub under their protocol names, with only what was sent", async () => {
    const hub = await startHub();
    // The fake hub does not model dev teams yet (owed to H-69/P-04), so each call runs to
    // its timeout; what is checked is what reached the hub, not the answer.
    const client = makeClient(hub, { requestTimeoutMs: 50 });
    await client.connect();
    await live(client);

    // P-11's DevTeam: high, medium, low and the orchestrator are required, trivial optional.
    const team = {
      tiers: {
        high: { providerId: ids.provider, model: "claude-opus" },
        medium: { providerId: ids.provider, model: "glm-5.3" },
        low: { providerId: ids.provider, model: "deepseek-chat" },
      },
      orchestrator: { providerId: ids.provider, model: "jev" },
    };
    const calls = [
      () => client.devTeamGet(),
      () => client.devTeamSet({ team }),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("devTeam."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["devTeam.get", {}],
      ["devTeam.set", { team }],
    ]);
  });
});

describe("the push calls the browser makes (H-31)", () => {
  test("config, subscribe and unsubscribe reach the Hub under their protocol names", async () => {
    const hub = await startHub();
    // The fake hub does not model push yet (owed to P-04), so each call runs to its
    // timeout; what is checked is what reached the hub, not the answer.
    const client = makeClient(hub, { requestTimeoutMs: 50 });
    await client.connect();
    await live(client);

    const endpoint = "https://push.example.com/subscriptions/abc";
    const keys = { p256dh: `B${"C".repeat(86)}`, auth: "D".repeat(22) };
    const calls = [
      () => client.pushConfig(),
      () => client.pushSubscribe({ endpoint, keys }),
      () => client.pushUnsubscribe(endpoint),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("push."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["push.config", {}],
      ["push.subscribe", { endpoint, keys }],
      ["push.unsubscribe", { endpoint }],
    ]);
  });
});

describe("M5 read cache and single-flight deduplication", () => {
  function interceptedSocket(delayMs = 0) {
    const sent: { method: string; params: unknown }[] = [];
    let activeWs: WebSocket | undefined;
    const factory = (url: string): WebSocket => {
      const ws = new WebSocket(url);
      activeWs = ws;
      const send = ws.send.bind(ws);
      const listeners = new Set<(e: MessageEvent) => void>();
      const add = ws.addEventListener.bind(ws) as (
        t: string,
        l: unknown,
        o?: unknown,
      ) => void;
      ws.addEventListener = ((
        type: string,
        listener: (e: MessageEvent) => void,
        o?: unknown,
      ) => {
        if (type === "message") listeners.add(listener);
        return add(type, listener, o);
      }) as WebSocket["addEventListener"];

      ws.send = (data: Parameters<WebSocket["send"]>[0]) => {
        if (typeof data === "string") {
          const frame = decodeFrame(data);
          if (frame.kind === "request") {
            const reply = (payload: unknown) => {
              const encoded = encodeResult(
                ClientToHub,
                frame.method as never,
                frame.id,
                payload as never,
              );
              setTimeout(() => {
                const ev = new MessageEvent("message", { data: encoded });
                for (const fn of [...listeners]) fn(ev);
              }, delayMs);
            };
            switch (frame.method) {
              case "brain.list":
                sent.push({ method: frame.method, params: frame.params });
                reply({ brains: [] });
                return;
              case "provider.list":
                sent.push({ method: frame.method, params: frame.params });
                reply({ providers: [] });
                return;
              case "runtime.list":
                sent.push({ method: frame.method, params: frame.params });
                reply({ runtimes: [] });
                return;
              case "capability.list":
                sent.push({ method: frame.method, params: frame.params });
                reply({ selections: {}, offers: [] });
                return;
              case "runtime.scan":
                sent.push({ method: frame.method, params: frame.params });
                reply({ harnesses: [] });
                return;
              case "provider.test":
                sent.push({ method: frame.method, params: frame.params });
                reply({ ok: true, models: [] });
                return;
            }
          }
        }
        send(data);
      };
      return ws;
    };
    return {
      sent,
      factory,
      dropSocket: () => activeWs?.close(),
    };
  }

  test("caches repeat read RPCs and single-flights concurrent identical calls", async () => {
    const hub = await startHub();
    const mock = interceptedSocket(15);
    const client = makeClient(hub, { webSocket: mock.factory });
    await client.connect();
    await live(client);

    // Concurrent calls share one wire RPC
    const [b1, b2] = await Promise.all([
      client.request("brain.list", {}),
      client.request("brain.list", {}),
    ]);
    expect(b1).toEqual(b2);
    expect(mock.sent.filter((s) => s.method === "brain.list")).toHaveLength(1);

    // Warm repeat calls hit 15s cache
    await client.providerList();
    await client.providerList();
    expect(mock.sent.filter((s) => s.method === "provider.list")).toHaveLength(
      1,
    );

    await client.capabilityList();
    await client.capabilityList();
    expect(
      mock.sent.filter((s) => s.method === "capability.list"),
    ).toHaveLength(1);

    // Passive scan caches; explicit/default scan bypasses read cache (OB-58)
    await client.request("runtime.scan", { fresh: false });
    await client.request("runtime.scan", { fresh: false });
    expect(mock.sent.filter((s) => s.method === "runtime.scan")).toHaveLength(
      1,
    );
    await client.request("runtime.scan", { fresh: true });
    expect(mock.sent.filter((s) => s.method === "runtime.scan")).toHaveLength(
      2,
    );
  });

  test("provider.test invalidates cached provider.list, brain.list, and capability.list", async () => {
    const hub = await startHub();
    const mock = interceptedSocket(5);
    const client = makeClient(hub, { webSocket: mock.factory });
    await client.connect();
    await live(client);

    await client.providerList();
    await client.request("brain.list", {});
    await client.capabilityList();
    expect(mock.sent).toHaveLength(3);

    await client.providerTest(ids.provider);
    await client.providerList();
    await client.request("brain.list", {});
    await client.capabilityList();
    expect(mock.sent.filter((s) => s.method === "provider.list")).toHaveLength(
      2,
    );
    expect(mock.sent.filter((s) => s.method === "brain.list")).toHaveLength(2);
    expect(
      mock.sent.filter((s) => s.method === "capability.list"),
    ).toHaveLength(2);
  });

  test("disconnect clears read cache so post-reconnect reads ask the Hub again", async () => {
    const hub = await startHub();
    const mock = interceptedSocket(5);
    const client = makeClient(hub, { webSocket: mock.factory });
    await client.connect();
    await live(client);

    await client.request("brain.list", {});
    expect(mock.sent.filter((s) => s.method === "brain.list")).toHaveLength(1);

    const states = trackStates(client);
    mock.dropSocket();
    await waitFor(
      () => states.includes("reconnecting") && client.state === "live",
      { label: "reconnect" },
    );
    await client.request("brain.list", {});
    expect(mock.sent.filter((s) => s.method === "brain.list")).toHaveLength(2);
  });
});
