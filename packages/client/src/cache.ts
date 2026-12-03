/*
 * The local event cache (U-02): the client's state and last applied `seq`, in IndexedDB,
 * so the UI can paint before (or without) a connection and resume from the right cursor
 * after a reload.
 *
 * - One record per (Hub URL, user). The user comes from the authenticated session, and a
 *   small "last user of this Hub" pointer lets the client load the right record before it
 *   has connected.
 * - **No token is ever stored.** The caller supplies it on every connect, and nothing here
 *   takes one. (AT3: a stolen unlocked device can read this database. It holds
 *   conversations and traces, never a credential. The threat model's T3.11 asks for it to
 *   be cleared on logout and session revoke: see `clear` and `clearHub`.)
 * - The schema is versioned: the IndexedDB version is `CACHE_SCHEMA_VERSION`. Opening an
 *   older database upgrades by wiping it, a newer one is deleted and recreated, and every
 *   record is validated against the protocol schemas on load. A record that doesn't pass
 *   (a wrong version, corruption, tampering) is deleted and the client starts from 0.
 *   A cache is only ever a cache.
 * - Storage may be missing (private mode, a sandboxed iframe, a blocked or full disk), so
 *   nothing here throws or rejects: failures turn into "no cache" (`undefined`/`false`).
 *
 * Writes replace the whole record in one transaction, so what is stored is always a
 * consistent state with its matching `lastSeq`, or the previous record.
 */
import {
  Approval,
  Card,
  CardNote,
  Conversation,
  Device,
  Message,
  Project,
  ProjectProposal,
  Run,
  SecretQuarantine,
  SecretRequest,
  TraceStep,
} from "@bokybot/protocol";
import type { PersistedSnapshot } from "./store.ts";
import { hubKey } from "./url.ts";

/** Also the IndexedDB version: bump it to wipe every client's cache on the next open. */
export const CACHE_SCHEMA_VERSION = 2;
export const DEFAULT_DB_NAME = "bokybot-client";

const SNAPSHOTS = "snapshots";
const META = "meta";
const OPEN_TIMEOUT_MS = 5000;

export interface HubCache {
  /** False when storage is missing or failed to open: everything then does nothing. */
  readonly available: boolean;
  /** The user this Hub's cache was last written for. */
  lastUser(): Promise<string | undefined>;
  load(userId: string): Promise<PersistedSnapshot | undefined>;
  /** Resolves false if it could not be stored (the previous record, if any, stays). */
  save(userId: string, snapshot: PersistedSnapshot): Promise<boolean>;
  /** Forgets one user's record. */
  clear(userId: string): Promise<void>;
  /** Forgets everything cached for this Hub, for every user. Use on logout. */
  clearHub(): Promise<void>;
  close(): void;
}

/** A cache that stores nothing. */
export const noopCache: HubCache = {
  available: false,
  lastUser: async () => undefined,
  load: async () => undefined,
  save: async () => false,
  clear: async () => {},
  clearHub: async () => {},
  close: () => {},
};

// ── Validation ──────────────────────────────────────────────────────────────────

interface Parser<T> {
  safeParse(value: unknown): { success: boolean; data?: T };
}

function parseList<T>(raw: unknown, schema: Parser<T>): T[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: T[] = [];
  for (const item of raw) {
    const r = schema.safeParse(item);
    if (!r.success) return undefined;
    out.push(r.data as T);
  }
  return out;
}

/** Validates a stored snapshot entity by entity. `undefined` if any part is wrong. */
export function parseSnapshot(raw: unknown): PersistedSnapshot | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const lastSeq = r.lastSeq;
  if (
    typeof lastSeq !== "number" ||
    !Number.isSafeInteger(lastSeq) ||
    lastSeq < 0
  )
    return undefined;
  const conversations = parseList(r.conversations, Conversation);
  const messages = parseList(r.messages, Message);
  const runs = parseList(r.runs, Run);
  const steps = parseList(r.steps, TraceStep);
  const approvals = parseList(r.approvals, Approval);
  const secretRequests = parseList(r.secretRequests, SecretRequest);
  const quarantines = parseList(r.quarantines, SecretQuarantine);
  const devices = parseList(r.devices, Device);
  const projects = parseList(r.projects, Project);
  const cards = parseList(r.cards, Card);
  const cardNotes = parseList(r.cardNotes, CardNote);
  // Optional: a record written before the Start project card (U-36) has none.
  const projectProposals =
    r.projectProposals === undefined
      ? []
      : parseList(r.projectProposals, ProjectProposal);
  const deleted = parseList(r.deleted, {
    safeParse: (v) =>
      typeof v === "string" && v.length <= 80
        ? { success: true, data: v }
        : { success: false },
  });
  if (
    !conversations ||
    !messages ||
    !runs ||
    !steps ||
    !approvals ||
    !secretRequests ||
    !quarantines ||
    !devices ||
    !projects ||
    !projectProposals ||
    !cards ||
    !cardNotes ||
    !deleted
  )
    return undefined;
  return {
    lastSeq,
    conversations,
    messages,
    runs,
    steps,
    approvals,
    secretRequests,
    quarantines,
    devices,
    projects,
    projectProposals,
    cards,
    cardNotes,
    deleted,
  };
}

interface CacheRecord {
  v: number;
  hub: string;
  user: string;
  savedAt: number;
  snapshot: unknown;
}

function isRecord(raw: unknown, hub: string, user: string): raw is CacheRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Partial<CacheRecord>;
  return r.v === CACHE_SCHEMA_VERSION && r.hub === hub && r.user === user;
}

// ── IndexedDB plumbing ──────────────────────────────────────────────────────────

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function complete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openOnce(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("IndexedDB open timed out")),
      OPEN_TIMEOUT_MS,
    );
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(name, CACHE_SCHEMA_VERSION);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
      return;
    }
    // A schema change is a wipe: it is only a cache.
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const store of Array.from(db.objectStoreNames)) {
        db.deleteObjectStore(store);
      }
      db.createObjectStore(SNAPSHOTS);
      db.createObjectStore(META);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error ?? new Error("IndexedDB open failed"));
    };
  });
}

async function openDatabase(
  factory: IDBFactory,
  name: string,
): Promise<IDBDatabase> {
  try {
    return await openOnce(factory, name);
  } catch (e) {
    // The stored database is newer than this build (a downgrade): wipe it and start over.
    if ((e as { name?: unknown } | null)?.name === "VersionError") {
      await request<IDBDatabase>(factory.deleteDatabase(name));
      return openOnce(factory, name);
    }
    throw e;
  }
}

// ── The cache ───────────────────────────────────────────────────────────────────

export interface IdbCacheOptions {
  /** The Hub URL (as given to the client). The cache is keyed by it. */
  hubUrl: string;
  /** Defaults to `globalThis.indexedDB`. Tests pass a fake-indexeddb factory. */
  indexedDB?: IDBFactory;
  dbName?: string;
}

class IdbCache implements HubCache {
  readonly #factory: IDBFactory;
  readonly #name: string;
  readonly #hub: string;
  #db: Promise<IDBDatabase> | undefined;
  #failed = false;

  constructor(factory: IDBFactory, name: string, hub: string) {
    this.#factory = factory;
    this.#name = name;
    this.#hub = hub;
  }

  get available(): boolean {
    return !this.#failed;
  }

  #key(userId: string): string {
    return `${this.#hub}|${userId}`;
  }

  get #lastKey(): string {
    return `last-user|${this.#hub}`;
  }

  #open(): Promise<IDBDatabase> {
    this.#db ??= openDatabase(this.#factory, this.#name).then((db) => {
      // Another tab upgrading, or the browser dropping the database: reopen next time.
      const drop = () => {
        this.#db = undefined;
        try {
          db.close();
        } catch {
          // already closed
        }
      };
      db.onversionchange = drop;
      db.onclose = drop;
      return db;
    });
    return this.#db;
  }

  /** Runs `fn` against the database. Any failure resolves to `fallback`. */
  async #run<T>(fallback: T, fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
    if (this.#failed) return fallback;
    let db: IDBDatabase;
    try {
      db = await this.#open();
    } catch {
      // Storage is unavailable: don't keep retrying an open that cannot work.
      this.#failed = true;
      this.#db = undefined;
      return fallback;
    }
    try {
      return await fn(db);
    } catch {
      return fallback;
    }
  }

  lastUser(): Promise<string | undefined> {
    return this.#run<string | undefined>(undefined, async (db) => {
      const v = await request(
        db.transaction(META, "readonly").objectStore(META).get(this.#lastKey),
      );
      return typeof v === "string" && v.length > 0 ? v : undefined;
    });
  }

  load(userId: string): Promise<PersistedSnapshot | undefined> {
    return this.#run<PersistedSnapshot | undefined>(undefined, async (db) => {
      const key = this.#key(userId);
      const raw: unknown = await request(
        db.transaction(SNAPSHOTS, "readonly").objectStore(SNAPSHOTS).get(key),
      );
      if (raw === undefined) return undefined;
      const snapshot = isRecord(raw, this.#hub, userId)
        ? parseSnapshot(raw.snapshot)
        : undefined;
      if (!snapshot) {
        // Wipe on mismatch: a wrong version, corruption or tampering.
        const tx = db.transaction(SNAPSHOTS, "readwrite");
        tx.objectStore(SNAPSHOTS).delete(key);
        await complete(tx);
        return undefined;
      }
      return snapshot;
    });
  }

  save(userId: string, snapshot: PersistedSnapshot): Promise<boolean> {
    return this.#run(false, async (db) => {
      const tx = db.transaction([SNAPSHOTS, META], "readwrite");
      const record: CacheRecord = {
        v: CACHE_SCHEMA_VERSION,
        hub: this.#hub,
        user: userId,
        savedAt: Date.now(),
        snapshot,
      };
      tx.objectStore(SNAPSHOTS).put(record, this.#key(userId));
      tx.objectStore(META).put(userId, this.#lastKey);
      await complete(tx);
      return true;
    });
  }

  clear(userId: string): Promise<void> {
    return this.#run<void>(undefined, async (db) => {
      const tx = db.transaction([SNAPSHOTS, META], "readwrite");
      tx.objectStore(SNAPSHOTS).delete(this.#key(userId));
      const meta = tx.objectStore(META);
      const pointer = meta.get(this.#lastKey);
      pointer.onsuccess = () => {
        if (pointer.result === userId) meta.delete(this.#lastKey);
      };
      await complete(tx);
    });
  }

  clearHub(): Promise<void> {
    return this.#run<void>(undefined, async (db) => {
      const tx = db.transaction([SNAPSHOTS, META], "readwrite");
      tx.objectStore(META).delete(this.#lastKey);
      const prefix = `${this.#hub}|`;
      const cursor = tx.objectStore(SNAPSHOTS).openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return;
        if (typeof c.key === "string" && c.key.startsWith(prefix)) c.delete();
        c.continue();
      };
      await complete(tx);
    });
  }

  close(): void {
    const db = this.#db;
    this.#db = undefined;
    db?.then(
      (d) => d.close(),
      () => {},
    );
  }
}

/**
 * Opens (lazily) the IndexedDB cache for one Hub. With no IndexedDB available it returns a
 * cache that does nothing, so the client still works.
 */
export function createIdbCache(options: IdbCacheOptions): HubCache {
  let factory: IDBFactory | undefined;
  try {
    factory = options.indexedDB ?? globalThis.indexedDB;
  } catch {
    // Some sandboxes throw on the property access itself.
    factory = undefined;
  }
  if (!factory) return noopCache;
  return new IdbCache(
    factory,
    options.dbName ?? DEFAULT_DB_NAME,
    hubKey(options.hubUrl),
  );
}
