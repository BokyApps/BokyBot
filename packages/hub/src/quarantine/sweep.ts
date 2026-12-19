/**
 * Stored-secrets background sweep (H-65): scans historical DB stores in batches,
 * routing hits through `hold` and rewriting rows compare-and-set.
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

const SWEEP_BATCH_SIZE = 50;
const SWEEP_TICK_MS = 250;
const REDACTED = "[redacted]";

interface StoredSweepOptions {
  db: Database;
  hold: (text: string, ctx: HoldContext) => string;
  logger: Logger;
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
  entry_text: string | null;
  bot_id: string | null;
}

const PLAIN: ReadonlySet<SweepStore> = new Set([
  "messages",
  "memories",
  "memory_pending",
]);

const READ_SQL: Record<SweepStore, string> = {
  messages: `SELECT m.rowid AS rid, m.user_id, m.text, m.reply_to AS entry_text, c.bot_id FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
     WHERE m.rowid > ? ORDER BY m.rowid LIMIT ?`,
  trace_steps: `SELECT t.rowid AS rid, t.user_id, t.data AS text, NULL AS entry_text, c.bot_id FROM trace_steps t
     JOIN conversations c ON c.id = t.conversation_id AND c.user_id = t.user_id
     WHERE t.rowid > ? ORDER BY t.rowid LIMIT ?`,
  memories: `SELECT rowid AS rid, user_id, content AS text, NULL AS entry_text, bot_id FROM memories
     WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  memory_pending: `SELECT rowid AS rid, user_id, text, entry_text,
       CASE WHEN scope = 'user' THEN NULL ELSE bot_id END AS bot_id
     FROM memory_pending WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  audit: `SELECT id AS rid, user_id, detail AS text, NULL AS entry_text, NULL AS bot_id FROM audit_log
     WHERE id > ? ORDER BY id LIMIT ?`,
  events: `SELECT rowid AS rid, user_id, data AS text, NULL AS entry_text, NULL AS bot_id FROM events
     WHERE rowid > ? ORDER BY rowid LIMIT ?`,
};

const DUAL_WRITE_SQL: Partial<Record<SweepStore, string>> = {
  messages:
    "UPDATE messages SET text = ?, reply_to = ? WHERE rowid = ? AND text IS ? AND reply_to IS ?",
  memory_pending:
    "UPDATE memory_pending SET text = ?, entry_text = ? WHERE rowid = ? AND text IS ? AND entry_text IS ?",
};

const SINGLE_WRITE_SQL: Partial<Record<SweepStore, string>> = {
  trace_steps: "UPDATE trace_steps SET data = ? WHERE rowid = ? AND data = ?",
  memories: "UPDATE memories SET content = ? WHERE rowid = ? AND content = ?",
  audit: "UPDATE audit_log SET detail = ? WHERE id = ? AND detail = ?",
  events: "UPDATE events SET data = ? WHERE rowid = ? AND data = ?",
};

export function createStoredSweep(options: StoredSweepOptions) {
  const { db, hold, logger } = options;
  const batchSize = options.batchSize ?? SWEEP_BATCH_SIZE;

  const read = (store: SweepStore, after: number): Row[] =>
    db.query<Row, [number, number]>(READ_SQL[store]).all(after, batchSize);

  const write = (
    store: SweepStore,
    rid: number,
    old: Row,
    next: { text: string | null; entry_text: string | null },
  ): boolean => {
    const dual = DUAL_WRITE_SQL[store];
    if (dual) {
      return (
        db
          .query(dual)
          .run(next.text, next.entry_text, rid, old.text, old.entry_text)
          .changes > 0
      );
    }
    const single = SINGLE_WRITE_SQL[store];
    return single
      ? db.query(single).run(next.text, rid, old.text).changes > 0
      : false;
  };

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
      const used = new Set(Object.keys(value));
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
          const base = redact(k);
          let key = k;
          if (base !== k) {
            changed.any = true;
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
    const changed = { any: false };
    const redacted = redactJson(JSON.parse(text), redact, changed);
    if (!changed.any) return text;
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
          next.failed++;
        }
      } catch (e) {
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
