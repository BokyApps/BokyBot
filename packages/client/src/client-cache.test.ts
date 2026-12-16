import { afterEach, describe, expect, test } from "bun:test";
import {
  FakeHub,
  type FakeHubOptions,
  fixtures,
} from "@bokybot/protocol/testing";
import { IDBFactory } from "fake-indexeddb";
import { sleep, waitFor, waitForAsync } from "../testing/wait.ts";
import { createIdbCache, DEFAULT_DB_NAME } from "./cache.ts";
import { HubClient, type HubClientOptions } from "./client.ts";
import {
  selectConversations,
  selectDevices,
  selectMessages,
  selectTasks,
  selectTrace,
} from "./store.ts";

const { ids } = fixtures;
const TOKEN = "fake-client-token";

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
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
  factory: IDBFactory,
  extra: Partial<HubClientOptions> = {},
) {
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    indexedDB: factory,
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

const live = (c: HubClient) =>
  waitFor(() => c.state === "live", { label: "live" });

/** Reads every record of the cache database as JSON text. */
async function dumpDb(factory: IDBFactory): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(DEFAULT_DB_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const out: Record<string, unknown> = {};
  for (const store of Array.from(db.objectStoreNames)) {
    const os = db.transaction(store, "readonly").objectStore(store);
    out[store] = await new Promise((res) => {
      const keys = os.getAllKeys();
      keys.onsuccess = () => {
        const values = os.getAll();
        values.onsuccess = () =>
          res({ keys: keys.result, values: values.result });
      };
    });
  }
  db.close();
  return JSON.stringify(out);
}

/** A hub with the fixtures' first 17 events, i.e. one finished conversation. */
const withHistory = (): FakeHubOptions => ({
  initialEvents: fixtures.events.slice(0, 17) as never,
});

describe("the cache and the client together", () => {
  test("paints from the cache before connecting, and works with the Hub unreachable", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const first = makeClient(hub, factory);
    await first.connect();
    await live(first);
    await first.close(); // flushes the cache
    const url = hub.clientUrl;
    await hub.stop();

    const second = new HubClient({
      url,
      token: TOKEN,
      indexedDB: factory,
      ...FAST,
    });
    clients.push(second);
    expect(selectConversations(second.store.getState())).toEqual([]);
    await second.hydrate();
    // Instantly, with no connection and no Hub.
    expect(second.state).toBe("closed");
    const s = second.store.getState();
    expect(s.lastSeq).toBe(17);
    expect(selectConversations(s)).toHaveLength(1);
    expect(selectMessages(s, ids.conversation).map((m) => m.id)).toEqual([
      ids.userMessage,
      ids.answer,
    ]);
    expect(selectTrace(s, ids.run)).toEqual([]);
    expect(selectDevices(s).map((d) => d.id)).toEqual([ids.pc]);

    // Connecting to a dead Hub keeps retrying and keeps what was cached.
    void second.connect();
    await waitFor(() => second.state === "reconnecting");
    expect(second.store.getState()).toBe(s);
  });

  test("a reload resumes from the cached cursor, and only the new events arrive", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const first = makeClient(hub, factory);
    await first.connect();
    await live(first);
    await first.close();

    // The Hub moves on while the app is closed.
    hub.emit({ type: "device.updated", data: { device: fixtures.vm } });

    hub.clearReceived();
    const second = makeClient(hub, factory);
    await second.connect();
    await live(second);
    const subscribe = hub.received.find((c) => c.method === "client.subscribe");
    expect(subscribe?.params).toEqual({ cursor: 17, includeTraces: "live" });
    expect(second.store.getState().lastSeq).toBe(18);
    expect(
      selectDevices(second.store.getState())
        .map((d) => d.id)
        .sort(),
    ).toEqual([ids.pc, ids.vm].sort());
    // Durable entities equal a client that replayed everything from nothing (historical trace steps are fetched on demand, not persisted to IndexedDB).
    const fresh = makeClient(hub, new IDBFactory());
    await fresh.connect();
    await live(fresh);
    expect({ ...second.store.getState(), steps: {} }).toEqual({
      ...fresh.store.getState(),
      steps: {},
    });
  });

  test("what a client learns is persisted while it runs, not only at close", async () => {
    const factory = new IDBFactory();
    const hub = await startHub();
    const client = makeClient(hub, factory);
    await client.connect();
    await live(client);
    hub.emit({ type: "device.updated", data: { device: fixtures.pc } });
    await waitFor(() => client.store.getState().lastSeq === 1);
    const cache = createIdbCache({ hubUrl: client.url, indexedDB: factory });
    const snapshot = await waitForAsync(
      async () => {
        const s = await cache.load(ids.owner);
        return s?.lastSeq === 1 ? s : undefined;
      },
      { label: "the state to reach the cache" },
    );
    expect(snapshot.devices.map((d) => d.id)).toEqual([ids.pc]);
    // The client is still running.
    expect(client.state).toBe("live");
  });

  test("the token is never stored", async () => {
    const factory = new IDBFactory();
    const secret = "a-very-distinctive-token-9f8e7d6c5b4a";
    const hub = await startHub({ ...withHistory(), clientToken: secret });
    const client = makeClient(hub, factory, { token: secret });
    await client.connect();
    await live(client);
    await client.close();
    const raw = await dumpDb(factory);
    expect(raw).toContain("Files on the VM"); // it did store the state
    expect(raw).not.toContain(secret);
  });

  test("another user on the same Hub never sees the first user's cache", async () => {
    const factory = new IDBFactory();
    const hub1 = await startHub(withHistory());
    const alice = makeClient(hub1, factory);
    await alice.connect();
    await live(alice);
    await alice.close();
    const port = hub1.port;
    await hub1.stop();

    // The same URL, now signing in as someone else, with their own (empty) history.
    const hub2 = await startHub({ port, user: fixtures.member });
    const bob = makeClient(hub2, factory);
    await bob.hydrate();
    // Before authenticating, the last user's cache is what is on screen...
    expect(selectConversations(bob.store.getState())).toHaveLength(1);
    await bob.connect();
    await live(bob);
    // ...and it is gone as soon as the Hub says who this is.
    expect(selectConversations(bob.store.getState())).toEqual([]);
    expect(bob.store.getState().lastSeq).toBe(0);
    expect(bob.user?.id).toBe(ids.member);

    // Alice's record is still hers: a client for the first Hub restarted as her gets it back.
    await bob.close();
    const cache = createIdbCache({ hubUrl: bob.url, indexedDB: factory });
    expect((await cache.load(ids.owner))?.lastSeq).toBe(17);
    expect((await cache.load(ids.member))?.lastSeq).toBe(0);
  });

  test("logout forgets everything: the cache of every user, and the state", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const client = makeClient(hub, factory);
    await client.connect();
    await live(client);
    expect(selectConversations(client.store.getState())).toHaveLength(1);

    await client.logout();
    expect(client.state).toBe("closed");
    expect(client.user).toBeUndefined();
    expect(client.store.getState().lastSeq).toBe(0);
    expect(await dumpDb(factory)).not.toContain("Files on the VM");
    const cache = createIdbCache({ hubUrl: client.url, indexedDB: factory });
    expect(await cache.lastUser()).toBeUndefined();

    // A new client on the same device starts blank.
    const next = makeClient(hub, factory);
    await next.hydrate();
    expect(next.store.getState().lastSeq).toBe(0);
  });

  test("a revoked session (the Hub refuses the token) wipes the cache too", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const client = makeClient(hub, factory);
    await client.connect();
    await live(client);
    await client.close();
    expect(await dumpDb(factory)).toContain("Files on the VM");

    const revoked = makeClient(hub, factory, { token: "no-longer-valid" });
    await revoked.hydrate();
    expect(selectConversations(revoked.store.getState())).toHaveLength(1);
    await expect(revoked.connect()).rejects.toBeDefined();
    expect(revoked.state).toBe("auth_failed");
    await waitForAsync(
      async () => !(await dumpDb(factory)).includes("Files on the VM"),
      {
        label: "the cache to be wiped",
      },
    );
    expect(revoked.store.getState().lastSeq).toBe(0);
  });

  test("clearCacheOnAuthFailure: false keeps the cache", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const client = makeClient(hub, factory);
    await client.connect();
    await live(client);
    await client.close();

    const typo = makeClient(hub, factory, {
      token: "typo",
      clearCacheOnAuthFailure: false,
    });
    await expect(typo.connect()).rejects.toBeDefined();
    await sleep(60);
    expect(await dumpDb(factory)).toContain("Files on the VM");
  });

  test("CursorExpired drops the cached state, and the new history replaces it", async () => {
    const factory = new IDBFactory();
    const hub1 = await startHub(withHistory());
    const client = makeClient(hub1, factory);
    await client.connect();
    await live(client);
    const port = hub1.port;
    await hub1.stop();

    const hub2 = await startHub({
      port,
      initialEvents: [
        { type: "device.updated", data: { device: fixtures.vm } },
      ],
    });
    await waitFor(
      () => hub2.received.some((c) => c.method === "client.subscribe"),
      {
        timeoutMs: 4000,
      },
    );
    await live(client);
    await client.close();

    const cache = createIdbCache({ hubUrl: client.url, indexedDB: factory });
    const snapshot = await cache.load(ids.owner);
    expect(snapshot?.lastSeq).toBe(1);
    expect(snapshot?.conversations).toEqual([]);
    expect(snapshot?.devices.map((d) => d.id)).toEqual([ids.vm]);
    expect(await dumpDb(factory)).not.toContain("Files on the VM");
  });

  test("a tampered cache is discarded and the client simply starts from 0", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const first = makeClient(hub, factory);
    await first.connect();
    await live(first);
    await first.close();

    // Someone edits a message in the stored snapshot to something the schema forbids.
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = factory.open(DEFAULT_DB_NAME);
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction("snapshots", "readwrite");
    const store = tx.objectStore("snapshots");
    const key = await new Promise<IDBValidKey>((res) => {
      const r = store.getAllKeys();
      r.onsuccess = () => res(r.result[0] as IDBValidKey);
    });
    const record = await new Promise<{
      snapshot: { messages: { text: unknown }[] };
    }>((res) => {
      const r = store.get(key);
      r.onsuccess = () => res(r.result);
    });
    (record.snapshot.messages[0] as { text: unknown }).text = {
      html: "<img onerror=x>",
    };
    store.put(record, key);
    await new Promise<void>((res) => {
      tx.oncomplete = () => res();
    });
    db.close();

    hub.clearReceived();
    const second = makeClient(hub, factory);
    await second.hydrate();
    expect(second.store.getState().lastSeq).toBe(0);
    await second.connect();
    await live(second);
    expect(
      hub.received.find((c) => c.method === "client.subscribe")?.params,
    ).toEqual({ cursor: 0, includeTraces: "live" });
    expect(
      selectMessages(second.store.getState(), ids.conversation),
    ).toHaveLength(2);
  });

  test("storage that fails to open: the client works, just without a cache", async () => {
    const broken = {
      open() {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as IDBFactory;
    const hub = await startHub(withHistory());
    const client = makeClient(hub, broken);
    await client.hydrate();
    await client.connect();
    await live(client);
    expect(client.store.getState().lastSeq).toBe(17);
    const sent = await client.chatSend({
      botId: ids.boss,
      text: "still works",
    });
    expect(sent.runId).toMatch(/^run_/);
    await client.close(); // flushing to broken storage must not throw
    expect(client.state).toBe("closed");
  });

  test("tasks survive close and hydrate before connecting", async () => {
    const factory = new IDBFactory();
    const hub = await startHub();
    const first = makeClient(hub, factory);
    await first.connect();
    await live(first);
    hub.emit({ type: "task.updated", data: { task: fixtures.taskWorking } });
    await waitFor(() => selectTasks(first.store.getState()).length === 1);
    const url = hub.clientUrl;
    await first.close();
    await hub.stop();

    const second = new HubClient({
      url,
      token: TOKEN,
      indexedDB: factory,
      ...FAST,
    });
    clients.push(second);
    await second.hydrate();
    expect(selectTasks(second.store.getState())).toEqual([
      fixtures.taskWorking,
    ]);
  });

  test("cache: false keeps everything in memory", async () => {
    const factory = new IDBFactory();
    const hub = await startHub(withHistory());
    const client = makeClient(hub, factory, { cache: false });
    await client.connect();
    await live(client);
    await client.close();
    expect(await dumpDb(factory).catch(() => "none")).not.toContain(
      "Files on the VM",
    );
  });

  test("reconnect reconciles cached devices against authoritative subscribe deviceIds", async () => {
    const initialEvents = [
      { type: "device.updated", data: { device: fixtures.pc } },
      { type: "device.updated", data: { device: fixtures.vm } },
    ] as never;
    const factory = new IDBFactory();
    const hub1 = await startHub({ initialEvents });
    const first = makeClient(hub1, factory);
    await first.connect();
    await live(first);
    expect(
      selectDevices(first.store.getState())
        .map((d) => d.id)
        .sort(),
    ).toEqual([ids.pc, ids.vm].sort());
    await first.close();
    const port = hub1.port;
    await hub1.stop();

    // Hub restarts with the same seq head (no CursorExpired, no device.deleted event),
    // but reports only ids.pc as an existing device.
    const hub2 = await startHub({
      port,
      initialEvents,
      subscribeDeviceIds: [ids.pc],
    });
    const second = makeClient(hub2, factory);
    await second.hydrate();
    expect(
      selectDevices(second.store.getState())
        .map((d) => d.id)
        .sort(),
    ).toEqual([ids.pc, ids.vm].sort());

    await second.connect();
    await live(second);
    expect(
      hub2.received.find((c) => c.method === "client.subscribe")?.params,
    ).toEqual({ cursor: 2, includeTraces: "live" });
    expect(selectDevices(second.store.getState()).map((d) => d.id)).toEqual([
      ids.pc,
    ]);

    await second.close();
    const cache = createIdbCache({ hubUrl: second.url, indexedDB: factory });
    const snapshot = await cache.load(ids.owner);
    expect(snapshot?.devices.map((d) => d.id)).toEqual([ids.pc]);
  });

  test("skips IndexedDB writes on trace.step and run.text-only mutations while keeping steps in memory", async () => {
    let saves = 0;
    const baseCache = createIdbCache({
      hubUrl: "ws://127.0.0.1/ws/client",
      indexedDB: new IDBFactory(),
    });
    const countingCache = {
      get available() {
        return baseCache.available;
      },
      lastUser: () => baseCache.lastUser(),
      load: (u: string) => baseCache.load(u),
      save: (u: string, s: Parameters<typeof baseCache.save>[1]) => {
        saves++;
        return baseCache.save(u, s);
      },
      clear: (u: string) => baseCache.clear(u),
      clearHub: () => baseCache.clearHub(),
      close: () => baseCache.close(),
    };
    const hub = await startHub();
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: countingCache,
      ...FAST,
      persistDelayMs: 15,
    });
    clients.push(client);
    await client.connect();
    await live(client);
    // Wait for initial bindUser persist to settle.
    await sleep(40);
    const baselineSaves = saves;

    const baseStep = fixtures.traceSteps[0];
    if (!baseStep) throw new Error("missing fixture traceStep");
    for (let i = 0; i < 10; i++) {
      hub.emit({
        type: "trace.step",
        data: {
          step: {
            ...baseStep,
            id: `stp_only000${i}` as never,
            index: i,
          },
        },
      });
      hub.emit({
        type: "run.text",
        data: {
          runId: baseStep.runId,
          conversationId: baseStep.conversationId,
          text: `delta ${i}`,
        },
      });
    }
    await waitFor(
      () => selectTrace(client.store.getState(), baseStep.runId).length === 10,
    );
    await sleep(50);
    // Zero IndexedDB writes triggered by trace.step / run.text-only bursts!
    expect(saves).toBe(baselineSaves);
  });
});
