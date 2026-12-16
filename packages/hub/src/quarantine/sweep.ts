/**
 * Redact what is already stored (H-65): a one-off sweep, started when the Hub boots, and an
 * owner-run "scan again" (`secret.scan`), over the credentials that reached the database
 * before H-64's detector ran. Each found value goes through H-64's `hold` (the same detector,
 * vault slot, caps and `secret.quarantined` event as a run's find), logged as already
 * exposed, and the row is rewritten with its placeholder.
 *
 * - **Stores**: `messages.text`, `trace_steps.data`, `memories.content`,
 *   `memory_pending.text`/`entry_text` (a note staged before H-64 still holds its plaintext),
 *   `audit_log.detail`, and `events.data`, the log that replays messages and trace steps to a
 *   client: without it the value would come back on the next full replay. Events go last, so a
 *   value held from its message is already known to the vault and reads `[redacted]` there, not
 *   a second hold. JSON columns are redacted string by string, keys included; a row with no
 *   hit is left exactly as it was, so a non-canonical JSON is not rewritten for nothing.
 * - **Whose**: the row's user is asked; the bot a kept value is bound to is the stored
 *   conversation's or memory note's, none for a user-wide note, an audit detail or an event
 *   (discard-only, P-09).
 * - **Batched and resumable**: one batch per tick, a rowid cursor per store in
 *   `secret_sweep`, saved with each batch. `hold` commits its own event, so a row's holds and
 *   its rewrite can't share a transaction: a crash between them leaves the row to be swept
 *   again on resume (a second hold for it, the first expires), never a value marked removed.
 * - **Compare-and-set rewrite**: a row changed since it was read is left to the live path,
 *   which H-64 already scans.
 * - **Counts only** in the log and the result.
 */
import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  ErrorCode,
  MAX_REPLY_TEXT,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { detectSecrets } from "./detect.ts";
import type { HoldContext } from "./service.ts";

export const SWEEP_STORES = [
  "messages",
  "trace_steps",
  "memories",
  "memory_pending",
  "audit",
  "events",
] as const;
type SweepStore = (typeof SWEEP_STORES)[number];

/** Rows per batch: small, so a tick never holds the event loop for long. */
const SWEEP_BATCH_SIZE = 50;
/** Pause between batches while work is left. */
const SWEEP_TICK_MS = 250;

interface StoredSweepOptions {
  db: Database;
  hold: (text: string, ctx: HoldContext) => string;
  logger: Logger;
  /** Only the Hub's owner may run "scan again". */
  isOwner: (userId: UserId) => boolean;
  batchSize?: number;
}

interface SweepState {
  store: SweepStore;
  cursor: number;
  done: boolean;
  scanned: number;
  redacted: number;
  failed: number;
}

interface Row {
  rid: number;
  user_id: string;
  text: string | null;
  /** The second column: `messages.reply_to` (JSON) or `memory_pending.entry_text` (plain text); null elsewhere. */
  entry_text: string | null;
  bot_id: string | null;
}

/** Plain-text stores; the others are JSON. `memory_pending` is two plain-text columns. */
const PLAIN: ReadonlySet<SweepStore> = new Set([
  "messages",
  "memories",
  "memory_pending",
]);

/** What H-64 puts in place of a value it cannot hold (a cap reached, the vault refuses). */
const REDACTED = "[redacted]";

export function createStoredSweep(options: StoredSweepOptions) {
  const { db, hold, logger } = options;
  const batchSize = options.batchSize ?? SWEEP_BATCH_SIZE;

  const read = (store: SweepStore, after: number): Row[] => {
    switch (store) {
      case "messages":
        return db
          .query<Row, [number, number]>(
            `SELECT m.rowid AS rid, m.user_id, m.text, m.reply_to AS entry_text, c.bot_id FROM messages m
             JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
             WHERE m.rowid > ? ORDER BY m.rowid LIMIT ?`,
          )
          .all(after, batchSize);
      case "trace_steps":
        return db
          .query<Row, [number, number]>(
            `SELECT t.rowid AS rid, t.user_id, t.data AS text, NULL AS entry_text, c.bot_id FROM trace_steps t
             JOIN conversations c ON c.id = t.conversation_id AND c.user_id = t.user_id
             WHERE t.rowid > ? ORDER BY t.rowid LIMIT ?`,
          )
          .all(after, batchSize);
      case "memories":
        return db
          .query<Row, [number, number]>(
            `SELECT rowid AS rid, user_id, content AS text, NULL AS entry_text, bot_id FROM memories
             WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          )
          .all(after, batchSize);
      case "memory_pending":
        // A note staged for the user's own document (`scope = 'user'`) lands in `memories`
        // with no bot once approved, so its hold has none either — discard-only, like the
        // memory store's own user rows (H-65's done-when). `bot_id` is NOT NULL here.
        return db
          .query<Row, [number, number]>(
            `SELECT rowid AS rid, user_id, text, entry_text,
                    CASE WHEN scope = 'user' THEN NULL ELSE bot_id END AS bot_id
             FROM memory_pending
             WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          )
          .all(after, batchSize);
      case "audit":
        return db
          .query<Row, [number, number]>(
            `SELECT id AS rid, user_id, detail AS text, NULL AS entry_text, NULL AS bot_id FROM audit_log
             WHERE id > ? ORDER BY id LIMIT ?`,
          )
          .all(after, batchSize);
      case "events":
        return db
          .query<Row, [number, number]>(
            `SELECT rowid AS rid, user_id, data AS text, NULL AS entry_text, NULL AS bot_id FROM events
             WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          )
          .all(after, batchSize);
    }
  };

  /** Rewrites one row if it still holds `old`. False when it changed under the sweep. */
  const write = (
    store: SweepStore,
    rid: number,
    old: Row,
    next: { text: string | null; entry_text: string | null },
  ): boolean => {
    if (store === "messages") {
      // Both columns (`text` + `reply_to`), compare-and-set: `IS` matches NULL as well as a value.
      return (
        db
          .query(
            `UPDATE messages SET text = ?, reply_to = ?
             WHERE rowid = ? AND text IS ? AND reply_to IS ?`,
          )
          .run(next.text, next.entry_text, rid, old.text, old.entry_text)
          .changes > 0
      );
    }
    if (store === "memory_pending") {
      // Both columns, compare-and-set: `IS` matches NULL as well as a value.
      return (
        db
          .query(
            `UPDATE memory_pending SET text = ?, entry_text = ?
             WHERE rowid = ? AND text IS ? AND entry_text IS ?`,
          )
          .run(next.text, next.entry_text, rid, old.text, old.entry_text)
          .changes > 0
      );
    }
    const sql = {
      trace_steps:
        "UPDATE trace_steps SET data = ? WHERE rowid = ? AND data = ?",
      memories:
        "UPDATE memories SET content = ? WHERE rowid = ? AND content = ?",
      // A closed row's detail may change only to text with a placeholder (migration 34).
      audit: "UPDATE audit_log SET detail = ? WHERE id = ? AND detail = ?",
      events: "UPDATE events SET data = ? WHERE rowid = ? AND data = ?",
    }[store];
    return db.query(sql).run(next.text, rid, old.text).changes > 0;
  };

  /**
   * One string value, redacted with its key in view (H-65 review): the assignment rules read
   * `"password": "…"`, so a value scanned on its own carries no context and a credential
   * stored under a key name is missed.
   *
   * Scan the raw value first: the value-only rules (a PEM, a `Bearer` token) need no key, and
   * wrapping it as JSON escapes every newline, quote and backslash, so a held value would be
   * stored (and later `secret.keep`d) in its escaped form. Fall back to the keyed wrap only
   * when the raw scan finds nothing — only the JSON assignment rule needs the key. A value
   * JSON writes differently (a `\\`, a `"`, a tab or another control character) would be
   * held escaped or cut at the quote, a wrong credential to keep: it is removed as
   * `[redacted]` instead, with no hold.
   */
  const redactKeyed = (
    key: string,
    value: string,
    redact: (s: string) => string,
    changed: { any: boolean },
  ): string => {
    const direct = redact(value);
    if (direct !== value) {
      changed.any = true;
      return direct;
    }
    const wrapped = JSON.stringify({ [key]: value });
    if (JSON.stringify(value) !== `"${value}"`) {
      if (detectSecrets(wrapped).length === 0) return value;
      changed.any = true;
      return REDACTED;
    }
    const redacted = redact(wrapped);
    if (redacted === wrapped) return value;
    let back: unknown;
    try {
      back = (JSON.parse(redacted) as Record<string, unknown>)[key];
    } catch {
      back = undefined;
    }
    // Fail-safe only: keys are redacted before they get here, so a hit that left the value
    // as it was is not expected; if one does, there is nothing in the value to replace.
    if (back === value) return value;
    changed.any = true;
    return typeof back === "string" ? back : REDACTED;
  };

  const redactJson = (
    value: unknown,
    redact: (s: string) => string,
    changed: { any: boolean },
  ): unknown => {
    if (typeof value === "string") {
      const out = redact(value);
      if (out !== value) changed.any = true;
      return out;
    }
    if (Array.isArray(value))
      return value.map((v) => redactJson(v, redact, changed));
    if (value !== null && typeof value === "object") {
      // Seeded with the original keys, so numbering a redacted key never takes, or renames,
      // an ordinary key such as a literal `[redacted]#2` (H-65 review).
      const used = new Set(Object.keys(value));
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
          // A credential used as a key is replaced too (H-65 review), or the row would count
          // as redacted with the value still in it.
          const base = redact(k);
          let key = k;
          if (base !== k) {
            changed.any = true;
            // Two credential keys can both come back `[redacted]` (a cap, or values already
            // held): number the later ones so no entry is silently dropped (H-65 review).
            key = base;
            for (let n = 2; used.has(key); n++) key = `${base}#${n}`;
            used.add(key);
          }
          return [
            key,
            typeof v === "string"
              ? redactKeyed(key, v, redact, changed)
              : redactJson(v, redact, changed),
          ];
        }),
      );
    }
    return value;
  };

  /** The row's text with every credential held or redacted; the same text if none. */
  const redactRow = (
    store: SweepStore,
    row: Row,
    text: string,
    asJson = !PLAIN.has(store),
  ): string => {
    const ctx: HoldContext = {
      ownerId: row.user_id as UserId,
      botId: (row.bot_id ?? undefined) as BotId | undefined,
      source:
        store === "memories" || store === "memory_pending"
          ? { kind: "tool", tool: "memory_update" }
          : { kind: "message" },
      exposed: true,
    };
    const redact = (s: string) => hold(s, ctx);
    if (!asJson) return redact(text);
    // JSON: leave the row byte-for-byte alone when no string hit, so a round-trip that only
    // reformats (whitespace, `\u` escapes, a big integer) is not a rewrite with no credential.
    const changed = { any: false };
    const redacted = redactJson(JSON.parse(text), redact, changed);
    if (!changed.any) return text;
    // `messages.reply_to` enforces `text.length <= MAX_REPLY_TEXT`: keep redacted text
    // within the schema bound without splitting surrogate pairs.
    if (
      store === "messages" &&
      redacted !== null &&
      typeof redacted === "object" &&
      !Array.isArray(redacted)
    ) {
      const obj = redacted as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.length > MAX_REPLY_TEXT) {
        obj.text = obj.text
          .slice(0, MAX_REPLY_TEXT)
          .replace(/[\uD800-\uDBFF]$/, "");
      }
    }
    return JSON.stringify(redacted);
  };

  const zero = (store: SweepStore): SweepState => ({
    store,
    cursor: 0,
    done: false,
    scanned: 0,
    redacted: 0,
    failed: 0,
  });

  const load = (): Map<SweepStore, SweepState> => {
    const rows = db
      .query<Omit<SweepState, "done"> & { done: number }, []>(
        "SELECT store, cursor, done, scanned, redacted, failed FROM secret_sweep",
      )
      .all();
    const out = new Map(SWEEP_STORES.map((s) => [s, zero(s)]));
    for (const r of rows) {
      if (out.has(r.store)) out.set(r.store, { ...r, done: r.done === 1 });
    }
    return out;
  };
  let states = load();

  const save = (st: SweepState): void => {
    db.query(
      `INSERT INTO secret_sweep (store, cursor, done, scanned, redacted, failed)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (store) DO UPDATE SET cursor = excluded.cursor, done = excluded.done,
         scanned = excluded.scanned, redacted = excluded.redacted,
         failed = excluded.failed`,
    ).run(
      st.store,
      st.cursor,
      st.done ? 1 : 0,
      st.scanned,
      st.redacted,
      st.failed,
    );
  };

  /** One batch of the first unfinished store. Returns whether work is left. */
  const tick = (): boolean => {
    const st = SWEEP_STORES.map((s) => states.get(s) ?? zero(s)).find(
      (s) => !s.done,
    );
    if (!st) return false;
    const rows = read(st.store, st.cursor);
    const next = { ...st, done: rows.length < batchSize };
    for (const row of rows) {
      next.cursor = row.rid;
      next.scanned++;
      if (row.text === null && row.entry_text === null) continue;
      try {
        const text =
          row.text === null ? null : redactRow(st.store, row, row.text);
        const entryText =
          row.entry_text === null
            ? null
            : redactRow(
                st.store,
                row,
                row.entry_text,
                st.store === "messages" ? true : !PLAIN.has(st.store),
              );
        if (text === row.text && entryText === row.entry_text) continue;
        if (write(st.store, row.rid, row, { text, entry_text: entryText })) {
          next.redacted++;
        } else {
          // The row changed since it was read: the live path already scans it, and the
          // cursor leaves it behind, so report it failed rather than done (a scan retries).
          next.failed++;
        }
      } catch (e) {
        // Unreadable JSON, a refused write: the row is counted, the sweep goes on, and a
        // "scan again" retries it.
        next.failed++;
        logger.warn("a stored row could not be swept", {
          store: st.store,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }
    states.set(st.store, next);
    save(next);
    if (next.done) {
      logger.info("stored-secrets sweep finished a store", {
        store: next.store,
        scanned: next.scanned,
        redacted: next.redacted,
        failed: next.failed,
      });
    }
    return SWEEP_STORES.some((s) => !states.get(s)?.done);
  };

  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  /** Runs batches in the background until every store is done. Never throws. */
  const start = (): void => {
    if (timer !== undefined) return;
    timer = setInterval(() => {
      let more = false;
      try {
        more = tick();
      } catch (e) {
        logger.error("the stored-secrets sweep stopped", {
          error: e instanceof Error ? e.name : "unknown",
        });
      }
      if (!more) stop();
    }, SWEEP_TICK_MS);
    timer.unref?.();
  };

  const status = () => {
    const list = SWEEP_STORES.map((s) => states.get(s) ?? zero(s));
    return {
      stores: list.map(({ cursor: _, ...s }) => s),
      done: list.every((s) => s.done),
    };
  };

  const handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  } = {
    client: {
      methods: {
        "secret.scan": (conn, p) => {
          // Before anything runs or is read (INV-03).
          if (!options.isOwner(conn.identity.userId)) {
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the Hub owner scans stored data",
            );
          }
          if (p.restart) {
            db.query("DELETE FROM secret_sweep").run();
            states = load();
          }
          start();
          return status();
        },
      },
    },
  };

  return { handler, start, tick, status, close: stop };
}

export type StoredSweep = ReturnType<typeof createStoredSweep>;
