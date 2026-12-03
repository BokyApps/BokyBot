/**
 * SEC-30: the app pins the Hub's key (INV-18).
 *
 * The session token goes out right after the hello, so a Hub whose key changed must not get
 * it. These are the abuse cases against a real Hub: the credential never crosses, and the
 * pin is the Hub's own key.
 *
 * Pinning is off while we test (DF-52, `HUB_KEY_PINNING_ENFORCED`); the refusals here ask
 * for it, so the enforced path stays covered for when DF-53 turns it back on.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, type HubKeyStore, hubKeyStoreKey } from "@bokybot/client";
import {
  type Authenticator,
  assembleHub,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";

const ROOT = join(import.meta.dir, "..", "..");

const cleanups: (() => Promise<void> | void)[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** A store in memory: what an app hands the client to keep the pin somewhere. */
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

/** A real Hub: its own key, its own authenticator, its own log. */
async function realHub() {
  const dataDir = mkdtempSync(join(tmpdir(), "sec30-hub-"));
  const config = testConfig({ dataDir });
  const assembled = await assembleHub(config, { logger: silentLogger });
  const attempts: { role: string; token: string }[] = [];
  const authenticator: Authenticator = {
    async authenticate(role, token, ctx) {
      attempts.push({ role, token });
      return assembled.authenticator.authenticate(role, token, ctx);
    },
  };
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    attempts,
    hubKeyId: assembled.pairing.hubKeyId,
    url: `ws://127.0.0.1:${server.port}/ws/client`,
    token: config.token,
  };
}

const FAST = {
  reconnect: { initialDelayMs: 10, maxDelayMs: 40, jitter: 0 },
  persistDelayMs: 10,
  requestTimeoutMs: 5000,
  heartbeat: { minMs: 10 },
} as const;

/** Waits for the client to be live: `connect()` resolves one step earlier. */
async function waitLive(client: HubClient): Promise<void> {
  if (client.state === "live") return;
  await new Promise<void>((resolve) => {
    const off = client.subscribeConnection(() => {
      if (client.state !== "live") return;
      off();
      resolve();
    });
  });
}

test("the first connection pins the key the Hub named, and only that Hub gets the token", async () => {
  const hub = await realHub();
  const store = memoryStore();
  const client = new HubClient({
    url: hub.url,
    token: hub.token,
    cache: false,
    hubKeyStore: store,
    ...FAST,
  });
  clients.push(client);
  await client.connect();
  await waitLive(client);
  expect(client.state).toBe("live");
  expect(store.data.get(hubKeyStoreKey(client.url))).toBe(hub.hubKeyId);
  // The credential went to the Hub whose key was pinned.
  expect(hub.attempts).toHaveLength(1);
});

test("a Hub whose key changed gets no credential at all", async () => {
  const hub = await realHub();
  // The app pinned another key earlier: the Hub's key changed (a restored vault), or this
  // is not the Hub the app knows. Either way the token stays here.
  const store = memoryStore({
    [hubKeyStoreKey(hub.url)]: `sha256:${"a".repeat(64)}`,
  });
  const client = new HubClient({
    url: hub.url,
    token: hub.token,
    cache: false,
    hubKeyStore: store,
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  expect(client.connection.error?.code).toBe("hub_key_changed");
  expect(client.connection.hubKeyMismatch?.pinned).toBe(
    `sha256:${"a".repeat(64)}`,
  );
  // The Hub's authenticator was never asked: no credential crossed.
  expect(hub.attempts).toHaveLength(0);
  // The pin the app had is untouched: a changed Hub does not get to replace it.
  expect(store.data.get(hubKeyStoreKey(hub.url))).toBe(
    `sha256:${"a".repeat(64)}`,
  );
});

test("the way out that cannot forget the pin says so, and keeps refusing the Hub", async () => {
  // The user's "this is still my Hub" is the only way a pin is dropped. A store that drops
  // the removal quietly must not leave the app believing the Hub was accepted: the refusal
  // stands, and the app says the pin is still there.
  const hub = await realHub();
  const pinned = `sha256:${"a".repeat(64)}`;
  const store = memoryStore({ [hubKeyStoreKey(hub.url)]: pinned });
  const client = new HubClient({
    url: hub.url,
    token: hub.token,
    cache: false,
    hubKeyStore: {
      get: store.get,
      set: store.set,
      // A store that accepts the removal and keeps the pin.
      remove: async () => {},
    },
    hubKeyPinningEnforced: true,
    ...FAST,
  });
  clients.push(client);
  await expect(client.connect()).rejects.toThrow();
  await expect(client.resetHubKeyPin()).rejects.toThrow();
  // The refusal stands: the pin is there and the app still says which key it wanted.
  expect(store.data.get(hubKeyStoreKey(hub.url))).toBe(pinned);
  expect(client.connection.hubKeyMismatch?.pinned).toBe(pinned);
  // And no credential crossed on the way.
  expect(hub.attempts).toHaveLength(0);
});

test("with pinning off (DF-52), a changed key is re-pinned before the credential crosses, never after", async () => {
  const hub = await realHub();
  const store = memoryStore({
    [hubKeyStoreKey(hub.url)]: `sha256:${"a".repeat(64)}`,
  });
  // How many credentials the Hub had seen when the new pin was written.
  const attemptsAtPin: number[] = [];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const client = new HubClient({
      url: hub.url,
      token: hub.token,
      cache: false,
      hubKeyStore: {
        get: store.get,
        set: async (key, value) => {
          attemptsAtPin.push(hub.attempts.length);
          await store.set(key, value);
        },
        remove: store.remove,
      },
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await waitLive(client);
    expect(client.connection.hubKeyMismatch).toBeUndefined();
    expect(store.data.get(hubKeyStoreKey(hub.url))).toBe(hub.hubKeyId);
    expect(attemptsAtPin).toEqual([0]);
    expect(hub.attempts).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});

test("two Hubs have their own pins, and neither is taken for the other", async () => {
  const first = await realHub();
  const second = await realHub();
  const store = memoryStore();
  for (const hub of [first, second]) {
    const client = new HubClient({
      url: hub.url,
      token: hub.token,
      cache: false,
      hubKeyStore: store,
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await waitLive(client);
    expect(store.data.get(hubKeyStoreKey(client.url))).toBe(hub.hubKeyId);
  }
  expect(first.hubKeyId).not.toBe(second.hubKeyId);
});

describe("the app's way out of a Hub whose key changed", () => {
  /**
   * Where the UI forgets a pinned Hub key. The pin is what keeps a credential from crossing
   * to a Hub that changed, so the app may only drop it when the user says so — one place,
   * behind the button of the warning screen. The UI package cannot be imported from here
   * (it is a private package with no exports map), so the shipped source is what is read.
   */
  function pinResets(): { file: string; count: number }[] {
    const dir = join(ROOT, "packages/ui/src");
    const hits: { file: string; count: number }[] = [];
    // RF-18: the UI lives in feature folders, so the walk must recurse; the path it records
    // is POSIX-relative to `src` ("settings/HubKeyWarning.tsx"), the same on every machine.
    const walk = (current: string, prefix: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(join(current, entry.name), rel);
          continue;
        }
        if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx"))
          continue;
        const source = readFileSync(join(current, entry.name), "utf8");
        // The call, not the name: the prose about it may mention it.
        const count = source.match(/resetHubKeyPin\(/g)?.length ?? 0;
        if (count > 0) hits.push({ file: rel, count });
      }
    };
    walk(dir, "");
    hits.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return hits;
  }

  test("the pinned key is forgotten in the warning screen only, and once", () => {
    expect(pinResets()).toEqual([
      { file: "settings/HubKeyWarning.tsx", count: 1 },
    ]);
  });

  test("the warning screen asks the user, and does not decide for them", () => {
    const source = readFileSync(
      join(ROOT, "packages/ui/src/settings/HubKeyWarning.tsx"),
      "utf8",
    );
    // The reset sits behind the button: the component takes the decision as a prop and the
    // guard calls it, so nothing else in the app can drop the pin.
    expect(source).toContain("onTrust");
    expect(source).toContain("client.resetHubKeyPin()");
  });

  test("the setup wizard sits behind the key gate, so a changed key is never hidden behind setup (W-06)", () => {
    const source = readFileSync(join(ROOT, "packages/ui/src/App.tsx"), "utf8");
    // Every place the wizard is rendered is inside an open `HubKeyGuard`: a fresh Hub with a
    // new key, opened in a browser that pinned the old one, shows the warning and its
    // "trust" button rather than "Connecting to the Hub…" forever.
    const uses = [...source.matchAll(/<FirstRunTab\b/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) {
      const before = source.slice(0, use.index);
      const opened = before.split("<HubKeyGuard>").length - 1;
      const closed = before.split("</HubKeyGuard>").length - 1;
      expect(opened).toBeGreaterThan(closed);
    }
  });
});
