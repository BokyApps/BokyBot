import { afterEach, describe, expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import {
  CACHE_SCHEMA_VERSION,
  createIdbCache,
  DEFAULT_DB_NAME,
  noopCache,
  parseSnapshot,
} from "./cache.ts";
import { applyEvents, initialState, toSnapshot } from "./store.ts";

const HUB = "wss://hub.example.com/ws/client";
const USER = fixtures.ids.owner;

const state = applyEvents(initialState, fixtures.events.slice(0, 17));
const snapshot = toSnapshot(state);

/** Reads every record of the cache database, as raw JSON text. */
async function dump(
  factory: IDBFactory,
  name = DEFAULT_DB_NAME,
): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const out: Record<string, unknown> = {};
  for (const store of Array.from(db.objectStoreNames)) {
    const tx = db.transaction(store, "readonly");
    const os = tx.objectStore(store);
    const keys = await new Promise<IDBValidKey[]>((res) => {
      const r = os.getAllKeys();
      r.onsuccess = () => res(r.result);
    });
    const values = await new Promise<unknown[]>((res) => {
      const r = os.getAll();
      r.onsuccess = () => res(r.result);
    });
    out[store] = { keys, values };
  }
  db.close();
  return JSON.stringify(out);
}

/** Writes a raw record, bypassing the cache (to plant stale or corrupt data). */
async function plant(
  factory: IDBFactory,
  key: string,
  value: unknown,
  name = DEFAULT_DB_NAME,
): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, CACHE_SCHEMA_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("snapshots");
      req.result.createObjectStore("meta");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction("snapshots", "readwrite");
  tx.objectStore("snapshots").put(value, key);
  await new Promise<void>((res) => {
    tx.oncomplete = () => res();
  });
  db.close();
}

describe("IndexedDB cache", () => {
  test("a snapshot round-trips, with its lastSeq", async () => {
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: new IDBFactory() });
    expect(cache.available).toBe(true);
    expect(await cache.load(USER)).toBeUndefined();
    expect(await cache.save(USER, snapshot)).toBe(true);
    const loaded = await cache.load(USER);
    expect(loaded).toEqual(snapshot);
    expect(loaded?.lastSeq).toBe(17);
    cache.close();
  });

  test("the last-user pointer follows the last save", async () => {
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: new IDBFactory() });
    expect(await cache.lastUser()).toBeUndefined();
    await cache.save(USER, snapshot);
    expect(await cache.lastUser()).toBe(USER);
    await cache.save(fixtures.ids.member, snapshot);
    expect(await cache.lastUser()).toBe(fixtures.ids.member);
  });

  test("records are scoped by Hub URL and user", async () => {
    const factory = new IDBFactory();
    const a = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    const b = createIdbCache({
      hubUrl: "wss://other.example.com/ws/client",
      indexedDB: factory,
    });
    await a.save(USER, snapshot);
    expect(await b.load(USER)).toBeUndefined();
    expect(await a.load(fixtures.ids.member)).toBeUndefined();
    expect(await a.load(USER)).toEqual(snapshot);
  });

  test("clear forgets one user, clearHub forgets every user of the Hub", async () => {
    const factory = new IDBFactory();
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    const other = createIdbCache({
      hubUrl: "wss://other.example.com/ws/client",
      indexedDB: factory,
    });
    await cache.save(USER, snapshot);
    await cache.save(fixtures.ids.member, snapshot);
    await other.save(USER, snapshot);

    await cache.clear(fixtures.ids.member);
    expect(await cache.load(fixtures.ids.member)).toBeUndefined();
    expect(await cache.load(USER)).toEqual(snapshot);
    expect(await cache.lastUser()).toBeUndefined(); // it pointed at the member

    await cache.save(USER, snapshot);
    await cache.clearHub();
    expect(await cache.load(USER)).toBeUndefined();
    expect(await cache.lastUser()).toBeUndefined();
    expect(await other.load(USER)).toEqual(snapshot); // another Hub is untouched
  });

  test("a record holds the state and where it came from, nothing else", async () => {
    const factory = new IDBFactory();
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    await cache.save(USER, snapshot);
    const raw = JSON.parse(await dump(factory));
    expect(Object.keys(raw.snapshots.values[0]).sort()).toEqual([
      "hub",
      "savedAt",
      "snapshot",
      "user",
      "v",
    ]);
    // The pointer is a user id: not a secret, and not a token.
    expect(raw.meta.values).toEqual([USER]);
  });

  test("a record with another schema version is wiped, not trusted", async () => {
    const factory = new IDBFactory();
    await plant(factory, `${HUB}|${USER}`, {
      v: CACHE_SCHEMA_VERSION + 1,
      hub: HUB,
      user: USER,
      savedAt: 1,
      snapshot,
    });
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    expect(await cache.load(USER)).toBeUndefined();
    expect(await dump(factory)).not.toContain("Files on the VM"); // deleted, not just ignored
  });

  test("corrupt or tampered records are wiped", async () => {
    const factory = new IDBFactory();
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    const bad = [
      "not an object",
      { v: CACHE_SCHEMA_VERSION, hub: HUB, user: USER, snapshot: "nope" },
      { v: CACHE_SCHEMA_VERSION, hub: "wss://evil", user: USER, snapshot },
      {
        v: CACHE_SCHEMA_VERSION,
        hub: HUB,
        user: USER,
        snapshot: { ...snapshot, lastSeq: -1 },
      },
      {
        v: CACHE_SCHEMA_VERSION,
        hub: HUB,
        user: USER,
        // One message with a field of the wrong type, as a tampered cache might have.
        snapshot: {
          ...snapshot,
          messages: [{ ...snapshot.messages[0], text: 42 }],
        },
      },
      {
        v: CACHE_SCHEMA_VERSION,
        hub: HUB,
        user: USER,
        snapshot: { ...snapshot, conversations: [{ id: "__proto__" }] },
      },
    ];
    for (const record of bad) {
      await plant(factory, `${HUB}|${USER}`, record);
      expect(await cache.load(USER)).toBeUndefined();
      // The bad record was removed, so a second load is a plain miss.
      expect(await dump(factory)).not.toContain(HUB);
    }
    // And the cache still works afterwards.
    expect(await cache.save(USER, snapshot)).toBe(true);
    expect(await cache.load(USER)).toEqual(snapshot);
  });

  test("parseSnapshot rejects anything that isn't a full, valid snapshot", () => {
    expect(parseSnapshot(structuredClone(snapshot))).toEqual(snapshot);
    expect(parseSnapshot(null)).toBeUndefined();
    expect(parseSnapshot({})).toBeUndefined();
    expect(parseSnapshot({ ...snapshot, devices: undefined })).toBeUndefined();
    // A record from before U-33 has no requests: dropped, so the client replays from 0
    // and a pending card from before the reload is not lost.
    expect(
      parseSnapshot({ ...snapshot, secretRequests: undefined }),
    ).toBeUndefined();
    // Likewise from before U-34: a held secret's card must not be lost.
    expect(
      parseSnapshot({ ...snapshot, quarantines: undefined }),
    ).toBeUndefined();
    expect(
      parseSnapshot({
        ...snapshot,
        quarantines: [{ ...fixtures.quarantine, placeholder: "sk-live-x" }],
      }),
    ).toBeUndefined();
    expect(parseSnapshot({ ...snapshot, tasks: undefined })).toBeUndefined();
    expect(
      parseSnapshot({ ...snapshot, tasks: [fixtures.taskWorking] })?.tasks,
    ).toEqual([fixtures.taskWorking]);
    expect(parseSnapshot({ ...snapshot, lastSeq: 1.5 })).toBeUndefined();
    expect(parseSnapshot({ ...snapshot, deleted: [3] })).toBeUndefined();
  });

  test("schema version is 4", () => {
    expect(CACHE_SCHEMA_VERSION).toBe(4);
  });

  test("a database from a newer build is deleted and recreated", async () => {
    const factory = new IDBFactory();
    // A future build's database: higher version, different shape.
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(DEFAULT_DB_NAME, CACHE_SCHEMA_VERSION + 4);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("future-store");
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    expect(await cache.load(USER)).toBeUndefined();
    expect(cache.available).toBe(true);
    expect(await cache.save(USER, snapshot)).toBe(true);
    expect(await cache.load(USER)).toEqual(snapshot);
    expect(await dump(factory)).not.toContain("future-store");
  });
});

describe("storage failures never break the client", () => {
  const original = globalThis.indexedDB;
  afterEach(() => {
    Object.defineProperty(globalThis, "indexedDB", {
      value: original,
      configurable: true,
      writable: true,
    });
  });

  test("no IndexedDB at all: a cache that does nothing", async () => {
    Object.defineProperty(globalThis, "indexedDB", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const cache = createIdbCache({ hubUrl: HUB });
    expect(cache).toBe(noopCache);
    expect(cache.available).toBe(false);
    expect(await cache.lastUser()).toBeUndefined();
    expect(await cache.load(USER)).toBeUndefined();
    expect(await cache.save(USER, snapshot)).toBe(false);
    await cache.clear(USER);
    await cache.clearHub();
    cache.close();
  });

  test("touching indexedDB throws (some sandboxes do)", async () => {
    Object.defineProperty(globalThis, "indexedDB", {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
      configurable: true,
    });
    const cache = createIdbCache({ hubUrl: HUB });
    expect(cache.available).toBe(false);
    expect(await cache.save(USER, snapshot)).toBe(false);
  });

  test("open() throws: every call falls back, and none rejects", async () => {
    const factory = {
      open() {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as IDBFactory;
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    expect(await cache.lastUser()).toBeUndefined();
    expect(cache.available).toBe(false);
    expect(await cache.load(USER)).toBeUndefined();
    expect(await cache.save(USER, snapshot)).toBe(false);
    await cache.clear(USER);
    await cache.clearHub();
  });

  test("open() fails asynchronously (private mode, a blocked disk)", async () => {
    const factory = {
      open() {
        const req = {
          error: new DOMException("nope", "UnknownError"),
          onerror: undefined as undefined | ((e: unknown) => void),
        };
        queueMicrotask(() => req.onerror?.({}));
        return req as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: factory });
    expect(await cache.load(USER)).toBeUndefined();
    expect(cache.available).toBe(false);
    expect(await cache.save(USER, snapshot)).toBe(false);
  });

  test("a full disk: the write fails, the previous record stays", async () => {
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: new IDBFactory() });
    await cache.save(USER, snapshot);
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("disk full", "QuotaExceededError");
    };
    try {
      const smaller = { ...snapshot, lastSeq: 99 };
      expect(await cache.save(USER, smaller)).toBe(false);
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(cache.available).toBe(true);
    expect((await cache.load(USER))?.lastSeq).toBe(17);
    expect(await cache.save(USER, { ...snapshot, lastSeq: 18 })).toBe(true);
  });

  test("a transaction that aborts counts as a failed save", async () => {
    const cache = createIdbCache({ hubUrl: HUB, indexedDB: new IDBFactory() });
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      const req = put.apply(this, args);
      this.transaction.abort();
      return req;
    };
    try {
      expect(await cache.save(USER, snapshot)).toBe(false);
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(await cache.load(USER)).toBeUndefined();
  });
});
