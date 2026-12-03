import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { KeyFingerprint } from "@bokybot/protocol";
import {
  checkHubKey,
  HUB_KEY_PINNING_ENFORCED,
  type HubKeyStore,
  hubKeyStoreKey,
} from "./hub-key.ts";

const FINGERPRINT = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;

/** A store in memory: what an app hands the SDK when it wants the pin kept somewhere. */
function memoryStore(initial: Record<string, string> = {}): HubKeyStore & {
  readonly data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

describe("the pinned Hub key (SEC-30, INV-18)", () => {
  test("the first connection pins the key the Hub named, per Hub URL", async () => {
    const store = memoryStore();
    const check = await checkHubKey(
      store,
      "wss://hub.example.com/ws/client",
      FINGERPRINT,
    );
    expect(check).toEqual({ kind: "pinned", fingerprint: FINGERPRINT });
    expect(
      store.data.get(hubKeyStoreKey("wss://hub.example.com/ws/client")),
    ).toBe(FINGERPRINT);
    // Another Hub has its own pin, so the two don't fight over it.
    const other = await checkHubKey(
      store,
      "wss://other.example.com/ws/client",
      OTHER,
    );
    expect(other).toEqual({ kind: "pinned", fingerprint: OTHER });
  });

  test("the same key again is the Hub this app knows", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    expect(await checkHubKey(store, "url", FINGERPRINT)).toEqual({
      kind: "ok",
    });
  });

  test("enforced, another key is a change, and nothing is overwritten", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    const check = await checkHubKey(store, "url", OTHER, true);
    expect(check).toEqual({
      kind: "changed",
      pinned: FINGERPRINT,
      offered: OTHER,
    });
    // The pin the app had is still there: a changed Hub does not get to replace it.
    expect(store.data.get(hubKeyStoreKey("url"))).toBe(FINGERPRINT);
  });

  test("enforced, a Hub that stops naming a key is a change too", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    expect(await checkHubKey(store, "url", undefined, true)).toEqual({
      kind: "changed",
      pinned: FINGERPRINT,
      offered: undefined,
    });
  });

  test("a Hub that names no key and has none pinned is nothing to compare", async () => {
    const store = memoryStore();
    expect(await checkHubKey(store, "url", undefined)).toEqual({
      kind: "no-key",
    });
    expect(store.data.size).toBe(0);
  });

  test("a stored value that is not a fingerprint is discarded, not trusted", async () => {
    const store = memoryStore({ [hubKeyStoreKey("url")]: "not-a-fingerprint" });
    const check = await checkHubKey(store, "url", FINGERPRINT);
    expect(check).toEqual({ kind: "pinned", fingerprint: FINGERPRINT });
    expect(store.data.get(hubKeyStoreKey("url"))).toBe(FINGERPRINT);
  });

  test("a fingerprint that is not the Hub's shape never comes out of the check", () => {
    expect(KeyFingerprint.safeParse(FINGERPRINT).success).toBe(true);
    expect(KeyFingerprint.safeParse("sha256:zz").success).toBe(false);
  });
});

describe("the pin while it is not enforced (DF-52, until DF-53)", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  afterEach(() => warn.mockClear());
  afterAll(() => warn.mockRestore());

  test("pinning is off by default while we test", () => {
    expect(HUB_KEY_PINNING_ENFORCED).toBe(false);
  });

  test("another key replaces the pin, says so once, and reads as a first use", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    const check = await checkHubKey(store, "url", OTHER);
    expect(check).toEqual({ kind: "pinned", fingerprint: OTHER });
    expect(store.data.get(hubKeyStoreKey("url"))).toBe(OTHER);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("url");
    expect(line).toContain(FINGERPRINT);
    expect(line).toContain(OTHER);
    // The new pin is the Hub this app knows from now on.
    expect(await checkHubKey(store, "url", OTHER)).toEqual({ kind: "ok" });
  });

  test("a Hub that stops naming a key drops the pin, says so, and has nothing to compare", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    expect(await checkHubKey(store, "url", undefined)).toEqual({
      kind: "no-key",
    });
    expect(store.data.has(hubKeyStoreKey("url"))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("the same key, or a first use, warns about nothing", async () => {
    const store = memoryStore();
    await checkHubKey(store, "url", FINGERPRINT);
    await checkHubKey(store, "url", FINGERPRINT);
    expect(warn).not.toHaveBeenCalled();
  });
});
