/*
 * The Hub is untrusted input (TB3). These tests put a hostile or broken Hub on the other
 * end of the socket: garbage and oversized frames, forged events, replays, a Hub that never
 * answers, lies about the protocol version, or echoes the token back.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import {
  ErrorCode,
  type Event,
  encodeNotification,
  encodeRequest,
  HubToClient,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  type RawConn,
  RawHub,
  type RawHubOptions,
} from "../testing/raw-hub.ts";
import { sleep, waitFor } from "../testing/wait.ts";
import { HubClient, type HubClientOptions } from "./client.ts";
import { ClientError, RpcError } from "./errors.ts";
import { selectConversations, selectDevice } from "./store.ts";

const { ids } = fixtures;
const TOKEN = "s3cr3t-token-do-not-leak-0123456789";

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 300,
  heartbeat: { minMs: 10 },
} satisfies Partial<HubClientOptions>;

const hubs: RawHub[] = [];
const clients: HubClient[] = [];

function startHub(options: RawHubOptions = {}): RawHub {
  const hub = new RawHub(options);
  hubs.push(hub);
  return hub;
}

function makeClient(
  hub: RawHub,
  extra: Partial<HubClientOptions> = {},
): HubClient {
  const client = new HubClient({
    url: hub.url,
    token: TOKEN,
    cache: false,
    ...FAST,
    ...extra,
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

/** A valid event frame, through the real encoder. */
const wire = (event: Event) => encodeNotification(HubToClient, "event", event);
/** Any event-shaped frame, valid or not: the encoder would refuse the bad ones. */
const raw = (params: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params });
const live = (c: HubClient) =>
  waitFor(() => c.state === "live", { label: "live" });
const ev = (seq: number, e: Record<string, unknown>) =>
  ({ seq, ts: 1, ...e }) as unknown as Event;
const deviceStatus = (seq: number, status: "online" | "offline"): Event =>
  ev(seq, { type: "device.status", data: { deviceId: ids.vm, status } });

/** Connects, with a Hub that hands the first connection to `onSubscribed`. */
async function connected(
  options: RawHubOptions = {},
  extra: Partial<HubClientOptions> = {},
) {
  let first: RawConn | undefined;
  const hub = startHub({
    ...options,
    onSubscribed: (c) => {
      first ??= c;
      options.onSubscribed?.(c);
    },
  });
  const client = makeClient(hub, extra);
  await client.connect();
  await live(client);
  return { hub, client, conn: first as RawConn };
}

describe("malformed and forged events never touch state", () => {
  test("invalid events are dropped; a valid one after them still applies", async () => {
    const { client, conn } = await connected();
    await waitFor(() => client.state === "live");
    const before = client.store.getState();

    const goodConversation = fixtures.conversation;
    const badFrames: string[] = [
      // Wrong shapes: an id of the wrong kind, an unknown event type, bad seq values.
      raw(
        ev(1, {
          type: "conversation.created",
          data: { conversation: { ...goodConversation, id: "dev_notaconv01" } },
        }),
      ),
      raw({ seq: 1, ts: 1, type: "evil.thing", data: {} }),
      raw({
        seq: 0,
        ts: 1,
        type: "device.status",
        data: { deviceId: ids.vm, status: "online" },
      }),
      raw({
        seq: 1.5,
        ts: 1,
        type: "device.status",
        data: { deviceId: ids.vm, status: "online" },
      }),
    ];
    for (const frame of badFrames) conn.send(frame);
    await sleep(50);
    expect(client.store.getState()).toBe(before);
    expect(client.state).toBe("live");

    conn.send(
      wire(
        ev(1, {
          type: "conversation.created",
          data: { conversation: goodConversation },
        }),
      ),
    );
    await waitFor(
      () => selectConversations(client.store.getState()).length === 1,
    );
    expect(client.store.getState().lastSeq).toBe(1);
  });

  test("a __proto__ key, deep nesting and batches are rejected by the codec", async () => {
    const { client, conn } = await connected();
    const before = client.store.getState();
    conn.send(
      '{"jsonrpc":"2.0","method":"event","params":{"seq":2,"ts":1,"type":"device.status","data":{"deviceId":"dev_vm000001","status":"online","__proto__":{"polluted":true}}}}',
    );
    let deep = "1";
    for (let i = 0; i < 40; i++) deep = `{"a":${deep}}`;
    conn.send(`{"jsonrpc":"2.0","method":"event","params":${deep}}`);
    conn.send(`[${wire(deadEvent())}]`);
    await sleep(60);
    expect(client.store.getState()).toBe(before);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(
      (Object.prototype as { polluted?: boolean }).polluted,
    ).toBeUndefined();
  });

  test("unknown fields are stripped, never stored", async () => {
    const { client, conn } = await connected();
    conn.send(
      raw(
        ev(1, {
          type: "conversation.created",
          data: {
            conversation: {
              ...fixtures.conversation,
              evil: "<script>alert(1)</script>",
            },
            extra: 1,
          },
        }),
      ),
    );
    await waitFor(
      () => selectConversations(client.store.getState()).length === 1,
    );
    const stored = selectConversations(client.store.getState())[0];
    expect(stored).toEqual(fixtures.conversation);
    expect(Object.keys(stored ?? {})).not.toContain("evil");
  });

  test("a replayed or older event is skipped, and the state keeps its identity", async () => {
    const { client, conn } = await connected();
    conn.send(wire(deviceStatusUpdated(3)));
    await waitFor(() => client.store.getState().lastSeq === 3);
    const applied = client.store.getState();
    expect(selectDevice(applied, ids.vm)?.status).toBe("online");

    // The same seq again with different content, and an older one: both already "applied".
    conn.send(wire(deviceUpdated(3, "offline")));
    conn.send(wire(deviceUpdated(2, "offline")));
    conn.send(wire(deviceUpdated(3, "offline")));
    await sleep(60);
    expect(client.store.getState()).toBe(applied);
  });

  test("events before authentication are ignored", async () => {
    const hub = startHub({
      // The Hub shoves an event down the socket before it has even answered hello.
      onConnection: (c) => c.send(wire(deviceUpdated(1, "online"))),
    });
    const client = makeClient(hub);
    await client.connect();
    await live(client);
    expect(client.store.getState().lastSeq).toBe(0);
    expect(client.store.getState().devices).toEqual({});
  });

  test("responses nobody asked for are ignored", async () => {
    const { client, conn } = await connected();
    conn.send(JSON.stringify({ jsonrpc: "2.0", id: 9999, result: { t: 1 } }));
    conn.send(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { t: 1 } })); // an old id
    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "x" },
      }),
    );
    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "abc",
        error: { code: -32000, message: "x" },
      }),
    );
    await sleep(40);
    expect(client.state).toBe("live");
    expect(await client.ping()).toEqual({ t: expect.any(Number) });
  });

  test("a result of the wrong shape is a typed error, not a crash", async () => {
    const hub = startHub({
      override: (msg) =>
        msg.method === "ping"
          ? JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { t: "yesterday" },
            })
          : undefined,
    });
    const client = makeClient(hub);
    await client.connect();
    const error = await client.ping().catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe(ErrorCode.InvalidParams);
    // The error says where, never what.
    expect(JSON.stringify(error.data)).not.toContain("yesterday");
  });
});

describe("frame limits", () => {
  test("a Hub that keeps sending invalid frames is dropped, and the client reconnects", async () => {
    const errors: unknown[] = [];
    const { hub, client, conn } = await connected(
      {},
      { onError: (e) => errors.push(e) },
    );
    for (let i = 0; i < 6; i++) conn.send(`not json ${i}`);
    await waitFor(() => hub.conns.length >= 2, { label: "a new connection" });
    await live(client);
    expect(
      errors.some(
        (e) => e instanceof ClientError && /violation/.test(e.message),
      ),
    ).toBe(true);
  });

  test("a frame over 1 MiB is refused before it is parsed", async () => {
    const { client, conn } = await connected();
    const before = client.store.getState();
    const huge = JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 1,
        ts: 1,
        type: "device.status",
        data: {
          deviceId: ids.vm,
          status: "online",
          pad: "x".repeat(1024 * 1024),
        },
      },
    });
    conn.send(huge);
    await sleep(80);
    expect(client.store.getState()).toBe(before);
    expect(client.state).toBe("live");
  });

  test("before auth only 16 KiB is accepted: an oversized hello answer never gets the token", async () => {
    const hub = startHub({ helloPadBytes: 20_000 });
    const client = makeClient(hub);
    const states: string[] = [];
    client.subscribeConnection(() => states.push(client.state));
    void client.connect();
    await waitFor(() => hub.conns.length >= 2, {
      label: "gave up on the first connection",
    });
    expect(hub.conns[0]?.methods).toEqual(["client.hello"]);
    expect(hub.conns.every((c) => c.token === undefined)).toBe(true);
    expect(states).not.toContain("authenticating");
  });

  test("binary frames are not part of the protocol", async () => {
    const { client, conn } = await connected();
    const before = client.store.getState();
    conn.send(new TextEncoder().encode(wire(deadEvent())));
    await sleep(50);
    expect(client.store.getState()).toBe(before);
  });
});

describe("requests from the Hub", () => {
  test("its heartbeat ping is answered", async () => {
    const { conn } = await connected();
    conn.send(encodeRequest(HubToClient, "ping", 77, { t: 1234 }));
    const reply = await waitFor(() => conn.replies.find((r) => r.id === 77));
    expect(reply.result).toEqual({ t: 1234 });
  });

  test("an unknown method gets MethodNotFound; an unknown notification gets nothing", async () => {
    const { conn } = await connected();
    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tool.call",
        params: {},
      }),
    );
    conn.send(
      JSON.stringify({ jsonrpc: "2.0", method: "tool.call", params: {} }),
    );
    conn.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "ping",
        params: { t: -1 },
      }),
    );
    const notFound = await waitFor(() => conn.replies.find((r) => r.id === 5));
    expect((notFound.error as { code: number }).code).toBe(
      ErrorCode.MethodNotFound,
    );
    const invalid = await waitFor(() => conn.replies.find((r) => r.id === 6));
    expect((invalid.error as { code: number }).code).toBe(
      ErrorCode.InvalidParams,
    );
    await sleep(30);
    expect(conn.replies).toHaveLength(2); // nothing was said about the notification
  });
});

describe("a Hub that does not answer, or answers wrongly", () => {
  test("a request times out with a typed error, and a late answer is ignored", async () => {
    const hub = startHub({
      override: (msg, conn) => {
        if (msg.method !== "ping") return undefined;
        setTimeout(
          () =>
            conn.send(
              JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { t: 1 } }),
            ),
          250,
        );
        return "ignore";
      },
    });
    const client = makeClient(hub, { requestTimeoutMs: 100 });
    await client.connect();
    const error = await client.ping().catch((e) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error.kind).toBe("timeout");
    await sleep(200); // the late answer arrives; nothing breaks
    expect(client.state).toBe("live");
    expect(await client.ping().catch((e) => e.kind)).toBe("timeout");
  });

  test("a dead link is noticed by the heartbeat and reconnected", async () => {
    // Answers everything but pings: the connection looks alive and is not.
    const hub = startHub({ ignore: ["ping"], heartbeatMs: 20 });
    const client = makeClient(hub, {
      heartbeat: { minMs: 20 },
      requestTimeoutMs: 1000,
    });
    await client.connect();
    await live(client);
    await waitFor(() => hub.conns.length >= 2, {
      label: "a reconnect after the dead link",
      timeoutMs: 3000,
    });
    expect(hub.conns[0]?.methods).toContain("ping");
  });

  test("a hostile heartbeatMs is clamped, so it cannot make the client spin", async () => {
    const hub = startHub({ heartbeatMs: 1 });
    const { heartbeat: _useDefault, ...noHeartbeatOverride } = FAST;
    const client = new HubClient({
      url: hub.url,
      token: TOKEN,
      cache: false,
      ...noHeartbeatOverride,
    });
    clients.push(client);
    await client.connect();
    await live(client);
    await sleep(300);
    // Clamped to the 1 s minimum: no pings in 300 ms.
    expect(hub.conns[0]?.methods.filter((m) => m === "ping")).toHaveLength(0);
  });

  test("a Hub that accepts and drops: retried with backoff, not in a hot loop", async () => {
    const hub = startHub({ dropOnOpen: true });
    const client = makeClient(hub, {
      reconnect: {
        initialDelayMs: 20,
        maxDelayMs: 80,
        jitter: 0,
        stableAfterMs: 60_000,
      },
    });
    void client.connect();
    await waitFor(() => hub.conns.length >= 3, { label: "three attempts" });
    const n0 = hub.conns.length;
    await sleep(300);
    // 20+40+80+80... ms apart: a few more attempts, but nowhere near one per millisecond.
    expect(hub.conns.length - n0).toBeLessThanOrEqual(6);
    expect(client.state).toBe("reconnecting");
  });

  test("an unsupported protocol version is final: closed, with the reason, no retries", async () => {
    const hub = startHub({ protocolVersion: 7 });
    const client = makeClient(hub);
    await expect(client.connect()).rejects.toMatchObject({
      code: ErrorCode.UnsupportedVersion,
    });
    expect(client.state).toBe("closed");
    expect(client.connection.error?.code).toBe(ErrorCode.UnsupportedVersion);
    await sleep(120);
    expect(hub.hellos).toBe(1);
  });
});

describe("the token", () => {
  test("goes out in client.auth only", async () => {
    const hub = startHub();
    const client = makeClient(hub);
    await client.connect();
    expect(hub.conns[0]?.token).toBe(TOKEN);
    expect(hub.url).not.toContain(TOKEN);
  });

  test("is scrubbed when a Hub echoes it back in an error", async () => {
    const errors: unknown[] = [];
    const hub = startHub({ rejectAuth: (t) => `no such session ${t}` });
    const client = makeClient(hub, { onError: (e) => errors.push(e) });
    const rejection = await client.connect().catch((e) => e);
    expect(client.state).toBe("auth_failed");
    expect(rejection).toBeInstanceOf(RpcError);

    const seen = [
      rejection.message,
      JSON.stringify(rejection.data ?? null),
      client.connection.error?.message,
      ...errors.map((e) => (e as Error).message),
    ].join("\n");
    expect(seen).not.toContain(TOKEN);
    expect(seen).toContain("[redacted]");
  });

  test("is not on the client object, however it is printed", async () => {
    const hub = startHub();
    const client = makeClient(hub);
    await client.connect();
    const dumps = [
      JSON.stringify(client),
      inspect(client, { depth: 8, showHidden: true }),
      JSON.stringify(client.connection),
      JSON.stringify(client.store.getState()),
      Object.getOwnPropertyNames(client).join(","),
    ].join("\n");
    expect(dumps).not.toContain(TOKEN);
  });

  test("the client never writes to the console", async () => {
    const calls: unknown[][] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((m) => console[m]);
    for (const m of methods)
      console[m] = (...args: unknown[]) => void calls.push(args);
    try {
      const { client, conn } = await connected();
      conn.send("garbage");
      conn.close(1011, "bye");
      await waitFor(() => client.state !== "live");
      await live(client);
      const bad = startHub({ rejectAuth: (t) => `bad ${t}` });
      await makeClient(bad)
        .connect()
        .catch(() => {});
    } finally {
      methods.forEach((m, i) => {
        console[m] = originals[i] as never;
      });
    }
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
    expect(calls).toEqual([]);
  });
});

// ── Small event builders ────────────────────────────────────────────────────────

function deadEvent(): Event {
  return deviceStatus(99, "online");
}

function deviceUpdated(seq: number, status: "online" | "offline"): Event {
  return ev(seq, {
    type: "device.updated",
    data: { device: { ...fixtures.vm, status } },
  });
}

function deviceStatusUpdated(seq: number): Event {
  return deviceUpdated(seq, "online");
}
