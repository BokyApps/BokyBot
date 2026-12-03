import { describe, expect, test } from "bun:test";
import {
  createSessionStore,
  isSessionToken,
  SESSION_KEY,
} from "./session-store.ts";

function memoryStore() {
  const held = new Map<string, string>();
  const writes: string[] = [];
  return {
    held,
    writes,
    store: {
      get: async (key: string) => held.get(key) ?? null,
      set: async (key: string, value: string) => {
        writes.push(key);
        held.set(key, value);
      },
      remove: async (key: string) => {
        held.delete(key);
      },
    },
  };
}

const TOKEN = "session-token-1234567890";

describe("isSessionToken", () => {
  test("accepts a token-shaped string and rejects anything else", () => {
    expect(isSessionToken(TOKEN)).toBe(true);
    expect(isSessionToken("short")).toBe(false);
    expect(isSessionToken("has space in it here")).toBe(false);
    expect(isSessionToken(undefined)).toBe(false);
    expect(isSessionToken(123)).toBe(false);
  });
});

describe("createSessionStore", () => {
  test("saves and reads the token through the secure store only", async () => {
    const { store, writes, held } = memoryStore();
    const session = createSessionStore(store);
    await session.save(TOKEN);
    expect(await session.read()).toBe(TOKEN);
    expect(writes).toEqual([SESSION_KEY]);
    expect([...held.keys()]).toEqual([SESSION_KEY]);
  });

  test("refuses to store something that is not a token", async () => {
    const { store } = memoryStore();
    const session = createSessionStore(store);
    await expect(session.save("nope")).rejects.toThrow();
  });

  test("reads null for a corrupted stored value", async () => {
    const { held, store } = memoryStore();
    held.set(SESSION_KEY, "not a token");
    const session = createSessionStore(store);
    expect(await session.read()).toBeNull();
  });

  test("clears the token", async () => {
    const { store } = memoryStore();
    const session = createSessionStore(store);
    await session.save(TOKEN);
    await session.clear();
    expect(await session.read()).toBeNull();
  });
});
