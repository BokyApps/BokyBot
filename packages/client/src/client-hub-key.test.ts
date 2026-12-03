/**
 * SEC-30: the app pins the Hub's key and refuses a Hub that names another one (INV-18).
 *
 * The session token goes out right after the hello, so the pin has to be checked before
 * it. These tests watch what the Hub actually received: a refused Hub gets a hello and
 * nothing else.
 *
 * Pinning is off while we test (DF-52): the refusals below ask for it explicitly, and the
 * last tests check what the default does instead.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { FakeHub } from "@bokybot/protocol/testing";
import { HubClient } from "./client.ts";
import type { HubKeyStore } from "./hub-key.ts";
import { hubKeyStoreKey } from "./hub-key.ts";

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const store: HubKeyStore & { readonly data: Map<string, string> } = {
    data,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
  return store;
}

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
} as const;

async function startHub(): Promise<FakeHub> {
  const hub = await FakeHub.start();
  hubs.push(hub);
  return hub;
}

test("the first connection pins the key the Hub named", async () => {
  const hub = await startHub();
  const store = memoryStore();
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: store,
    ...FAST,
  });
  clients.push(client);
  await client.connect();
  expect(client.state).toBe("live");
  expect(store.data.get(hubKeyStoreKey(client.url))).toBe(hub.hubKeyId);
});

test("a Hub that names another key is refused, and the token never reaches it", async () => {
  const hub = await startHub();
  const other = `sha256:${"b".repeat(64)}`;
  const store = memoryStore({ [hubKeyStoreKey(hub.clientUrl)]: other });
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: store,
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  expect(client.connection.error?.code).toBe("hub_key_changed");
  expect(client.connection.hubKeyMismatch).toEqual({
    pinned: other,
    offered: hub.hubKeyId,
  });
  // The Hub got a hello and nothing else: no credential, no subscription.
  expect(hub.received.map((c) => c.method)).toEqual(["client.hello"]);
  // The pin the app had is untouched.
  expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBe(other);
});

test("the client stops instead of retrying a Hub that changed its key", async () => {
  const hub = await startHub();
  const store = memoryStore({
    [hubKeyStoreKey(hub.clientUrl)]: `sha256:${"c".repeat(64)}`,
  });
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: store,
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  expect(client.state).toBe("closed");
  // One attempt, not a retry loop: the Hub was asked once.
  expect(hub.received.filter((c) => c.method === "client.hello")).toHaveLength(
    1,
  );
});

test("a store that fails stops the client, rather than sending the credential unpinned", async () => {
  const hub = await startHub();
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: {
      get: async () => {
        throw new Error("the storage is gone");
      },
      set: async () => {},
      remove: async () => {},
    },
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  // Not a changed key: the key was never compared, so the app must not say it changed.
  expect(client.connection.error?.code).toBe("hub_key_unavailable");
  // The Hub got a hello and nothing else.
  expect(hub.received.map((c) => c.method)).toEqual(["client.hello"]);
});

test("a store that cannot forget the pin says so, and the refusal stays", async () => {
  const hub = await startHub();
  const other = `sha256:${"e".repeat(64)}`;
  const store = memoryStore({ [hubKeyStoreKey(hub.clientUrl)]: other });
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: {
      get: store.get,
      set: store.set,
      // A store that drops the removal without saying so.
      remove: async () => {},
    },
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  await expect(client.resetHubKeyPin()).rejects.toThrow();
  // The pin is still there and the warning is still up: nothing was pretended.
  expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBe(other);
  expect(client.connection.hubKeyMismatch?.pinned).toBe(other);
});

test("the user can accept a new key, and the next connection pins it", async () => {
  const hub = await startHub();
  const other = `sha256:${"d".repeat(64)}`;
  const store = memoryStore({ [hubKeyStoreKey(hub.clientUrl)]: other });
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: store,
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  await client.resetHubKeyPin();
  expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBeUndefined();
  await client.connect();
  expect(client.state).toBe("live");
  expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBe(hub.hubKeyId);
});

test("a store that leaves rubbish behind is not a pin that refused to be forgotten", async () => {
  // The pin is a fingerprint and nothing else: a value that is not one was never a pin
  // (`checkHubKey` discards it), so it must not keep the app on the warning screen with
  // nothing it can do.
  const hub = await startHub();
  const other = `sha256:${"f".repeat(64)}`;
  const store = memoryStore({ [hubKeyStoreKey(hub.clientUrl)]: other });
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    hubKeyStore: {
      get: store.get,
      set: store.set,
      // The removal "works", but something else is under the key.
      remove: async (key) => {
        store.data.set(key, "not-a-fingerprint");
      },
    },
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  await client.resetHubKeyPin();
  expect(client.connection.hubKeyMismatch).toBeUndefined();
  // And the app works again: the rubbish is discarded and the Hub's key is pinned now.
  await client.connect();
  expect(client.state).toBe("live");
  expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBe(hub.hubKeyId);
});

test("by default a changed key is re-pinned and the client connects, with no warning", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const hub = await startHub();
    const other = `sha256:${"b".repeat(64)}`;
    const store = memoryStore({ [hubKeyStoreKey(hub.clientUrl)]: other });
    // What the Hub had received when the pin was read and replaced: the check runs before
    // the credential goes out, enforced or not.
    const seenAtCheck: string[][] = [];
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      hubKeyStore: {
        get: async (key) => {
          seenAtCheck.push(hub.received.map((c) => c.method));
          return store.get(key);
        },
        set: async (key, value) => {
          seenAtCheck.push(hub.received.map((c) => c.method));
          await store.set(key, value);
        },
        remove: store.remove,
      },
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    expect(client.state).toBe("live");
    expect(client.connection.hubKeyMismatch).toBeUndefined();
    expect(client.connection.error).toBeUndefined();
    expect(store.data.get(hubKeyStoreKey(hub.clientUrl))).toBe(hub.hubKeyId);
    expect(seenAtCheck).toEqual([["client.hello"], ["client.hello"]]);
    expect(hub.received.map((c) => c.method)).toContain("client.auth");
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});
