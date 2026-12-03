/**
 * The memory store (M-01): read and write entries, always inside one user's rows.
 *
 * Every statement is scoped by `user_id`, like every other repository here, so a caller cannot
 * read or write somebody else's memory by passing a different key. The table itself refuses a
 * row naming a bot the user cannot see, or a device they do not own.
 *
 * `bot` and `bot_user` both concern one bot and differ in audience, and that difference is
 * enforced: a `bot` entry is the bot's own shared memory and only its owner may write it, while
 * a `bot_user` entry is one user's private memory and anyone who can see the bot may write
 * theirs (migration 3). Which rows a *run* may read — the owner's shared entries as well as the
 * run user's own, for a shared bot — is still the audience question M-02 and M-04 answer.
 *
 * Each query is a literal, with no fragment composed from variables: that is the rule this
 * package's `schema.test.ts` enforces over every SQL-owning module, and it is why the column
 * list repeats.
 */
import type { Database } from "bun:sqlite";
import {
  BotId,
  type DeviceId,
  type MemoryWriteId,
  newId,
  PendingMemoryWrite,
  UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { StorageError } from "../storage/errors.ts";
import {
  type Clock,
  compact,
  pageSize,
  parseInput,
  parseStored,
} from "../storage/util.ts";
import {
  MAX_KEY,
  type MemoryEntry,
  MemoryEntry as MemoryEntrySchema,
  type MemoryScope,
  MemoryScope as MemoryScopeSchema,
  type NewMemoryEntry,
  NewMemoryEntry as NewMemoryEntrySchema,
  scopeProblem,
} from "./schema.ts";

interface MemoryRow {
  user_id: string;
  scope: string;
  entry_key: string;
  bot_id: string | null;
  device_id: string | null;
  content: string;
  source: string;
  created_at: number;
  updated_at: number;
  run_id: string | null;
  via_bot_id: string | null;
  taint_sources: string | null;
  approved_at: number | null;
}

/** Which entry to address: the scope plus the reference that scope requires. */
export interface MemoryRef {
  scope: MemoryScope;
  key: string;
  botId?: BotId;
  deviceId?: DeviceId;
}

export interface ListOptions {
  /** Only this scope. Absent lists every scope. */
  scope?: MemoryScope;
  botId?: BotId;
  deviceId?: DeviceId;
  limit?: number;
}

/** A staged write as the store keeps it: the wire shape plus the note and audience it pins. */
const StagedWriteSchema = PendingMemoryWrite.extend({
  entryKey: z.string().max(MAX_KEY).optional(),
  /** The document's scope and whose rows hold it, as fixed at staging (SEC-25 review). */
  scope: MemoryScopeSchema,
  holder: UserId,
});
export type StagedWrite = z.infer<typeof StagedWriteSchema>;

interface PendingRow {
  id: string;
  bot_id: string;
  run_id: string | null;
  target: string;
  scope: string;
  holder: string;
  action: string;
  text: string | null;
  entry_key: string | null;
  entry_text: string | null;
  reason: string;
  taint_sources: string;
  created_at: number;
}

export function memoriesRepo(db: Database, now: Clock) {
  const fromPending = (r: PendingRow): StagedWrite =>
    parseStored(
      StagedWriteSchema,
      "pending memory write",
      r.id,
      compact({
        id: r.id,
        botId: r.bot_id,
        runId: r.run_id ?? undefined,
        target: r.target,
        scope: r.scope,
        holder: r.holder,
        action: r.action,
        text: r.text ?? undefined,
        current: r.entry_text ?? undefined,
        entryKey: r.entry_key ?? undefined,
        reason: r.reason,
        taintSources: JSON.parse(r.taint_sources),
        createdAt: r.created_at,
      }),
    );

  const fromRow = (r: MemoryRow): MemoryEntry =>
    parseStored(
      MemoryEntrySchema,
      "memory entry",
      `${r.scope}:${r.entry_key}`,
      compact({
        userId: r.user_id,
        scope: r.scope,
        key: r.entry_key,
        botId: r.bot_id ?? undefined,
        deviceId: r.device_id ?? undefined,
        content: r.content,
        source: r.source,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        runId: r.run_id ?? undefined,
        viaBotId: r.via_bot_id ?? undefined,
        taintSources:
          r.taint_sources !== null ? JSON.parse(r.taint_sources) : undefined,
        approvedAt: r.approved_at ?? undefined,
      }),
    );

  /**
   * One place that decides what a key is, so `get` and `delete` address what `write` stored.
   * A key is trimmed on the way in (the schema does it) and therefore has to be trimmed on the
   * way in to an address too, or `" x "` would write `x` and then never find it.
   */
  const keyOf = (key: string): string => key.trim();

  /** Addresses exactly one entry: `bot_id IS ?` makes the NULL cases match as well. */
  const address = (
    userId: UserId,
    ref: MemoryRef,
  ): [string, string, string, string | null, string | null] => [
    userId,
    ref.scope,
    keyOf(ref.key),
    ref.botId ?? null,
    ref.deviceId ?? null,
  ];

  const get = (userId: UserId, ref: MemoryRef): MemoryEntry | null => {
    const row = db
      .query<MemoryRow, (string | null)[]>(
        `SELECT user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at,
                run_id, via_bot_id, taint_sources, approved_at
         FROM memories
         WHERE user_id = ? AND scope = ? AND entry_key = ? AND bot_id IS ? AND device_id IS ?`,
      )
      .get(...address(userId, ref));
    return row ? fromRow(row) : null;
  };

  return {
    /**
     * Writes an entry, replacing the content of one already stored under the same scope and
     * key. Identity (user, scope, key, references) is the table's to fix, so this is an upsert
     * by identity and never a move.
     */
    write(userId: UserId, input: NewMemoryEntry): MemoryEntry {
      const candidate = parseInput(NewMemoryEntrySchema, "memory entry", {
        ...input,
        userId,
      });
      const problem = scopeProblem(candidate);
      if (problem !== null) {
        throw new StorageError(
          "invalid_input",
          `invalid memory entry: ${problem}`,
        );
      }
      const ref: MemoryRef = {
        scope: candidate.scope,
        key: candidate.key,
        ...(candidate.botId !== undefined ? { botId: candidate.botId } : {}),
        ...(candidate.deviceId !== undefined
          ? { deviceId: candidate.deviceId }
          : {}),
      };
      const stamp = now();
      // Provenance is the latest writer's, whole: an edit doesn't inherit an older run's.
      const provenance = [
        candidate.runId ?? null,
        candidate.viaBotId ?? null,
        candidate.taintSources !== undefined
          ? JSON.stringify(candidate.taintSources)
          : null,
        candidate.approvedAt ?? null,
      ] as const;
      if (get(userId, ref) !== null) {
        db.query(
          `UPDATE memories SET content = ?, source = ?, updated_at = ?,
             run_id = ?, via_bot_id = ?, taint_sources = ?, approved_at = ?
           WHERE user_id = ? AND scope = ? AND entry_key = ? AND bot_id IS ? AND device_id IS ?`,
        ).run(
          candidate.content,
          candidate.source,
          stamp,
          ...provenance,
          ...address(userId, ref),
        );
      } else {
        db.query(
          `INSERT INTO memories
             (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at,
              run_id, via_bot_id, taint_sources, approved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          userId,
          candidate.scope,
          candidate.key,
          candidate.botId ?? null,
          candidate.deviceId ?? null,
          candidate.content,
          candidate.source,
          stamp,
          stamp,
          ...provenance,
        );
      }
      return get(userId, ref) as MemoryEntry;
    },

    get,

    /**
     * The user's entries, in scope then key order, so a prompt built from them is stable.
     * Optional filters are null-guarded inside one literal statement, the way
     * `conversations.list` handles `includeArchived`, rather than composed from fragments.
     */
    list(userId: UserId, opts: ListOptions = {}): MemoryEntry[] {
      const all = opts.scope === undefined ? 1 : 0;
      const anyBot = opts.botId === undefined ? 1 : 0;
      const anyDevice = opts.deviceId === undefined ? 1 : 0;
      return db
        .query<MemoryRow, (string | number | null)[]>(
          `SELECT user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at,
                  run_id, via_bot_id, taint_sources, approved_at
           FROM memories
           WHERE user_id = ?
             AND (? = 1 OR scope = ?)
             AND (? = 1 OR bot_id = ?)
             AND (? = 1 OR device_id = ?)
           ORDER BY CASE scope
                      WHEN 'user' THEN 0 WHEN 'bot' THEN 1 WHEN 'bot_user' THEN 2 ELSE 3
                    END,
                    entry_key, bot_id, device_id
           LIMIT ?`,
        )
        .all(
          userId,
          all,
          opts.scope ?? null,
          anyBot,
          opts.botId ?? null,
          anyDevice,
          opts.deviceId ?? null,
          pageSize(opts.limit),
        )
        .map(fromRow);
    },

    /**
     * Every entry this user has for that bot — their `bot` rows and their `bot_user` rows.
     *
     * Not "the bot's memory": a row records who wrote it, so another user's entries for the same
     * bot are not here. Which of those a *run* may read for a shared bot is the audience question
     * M-02 and M-04 answer; this is the caller's own view.
     */
    listForBot(userId: UserId, botId: BotId): MemoryEntry[] {
      return db
        .query<MemoryRow, [string, string]>(
          `SELECT user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at,
                  run_id, via_bot_id, taint_sources, approved_at
           FROM memories
           WHERE user_id = ? AND bot_id = ?
           ORDER BY scope, entry_key`,
        )
        .all(userId, botId)
        .map(fromRow);
    },

    /**
     * OB-59: the bots this user has profile notes on, in id order. The migration walks these
     * instead of a capped page of rows, so no bot's notes are left behind past a read limit.
     */
    botIdsWithNotes(userId: UserId): BotId[] {
      return db
        .query<{ bot_id: string }, [string]>(
          `SELECT DISTINCT bot_id
           FROM memories
           WHERE user_id = ? AND bot_id IS NOT NULL AND entry_key LIKE 'note:%'
           ORDER BY bot_id`,
        )
        .all(userId)
        .map((r) => BotId.parse(r.bot_id));
    },

    delete(userId: UserId, ref: MemoryRef): boolean {
      return (
        db
          .query(
            `DELETE FROM memories
             WHERE user_id = ? AND scope = ? AND entry_key = ? AND bot_id IS ? AND device_id IS ?`,
          )
          .run(...address(userId, ref)).changes > 0
      );
    },

    /**
     * OB-66: every memory entry written about `botId`, including other users' `bot_user`
     * notes on a shared bot. They name a bot that no longer exists; the entry has no value
     * without it. Crosses users like the other `deleteForBot`s: the caller checks the bot is
     * the owner's first.
     */
    deleteForBot(botId: BotId): number {
      return db.query("DELETE FROM memories WHERE bot_id = ?").run(botId)
        .changes;
    },

    /** Stages a write for its user's approval (SEC-25); nothing in `memories` changes. */
    stage(
      userId: UserId,
      w: Omit<StagedWrite, "id" | "createdAt">,
    ): StagedWrite {
      const staged = parseInput(StagedWriteSchema, "pending memory write", {
        ...w,
        id: newId("memoryWrite"),
        createdAt: now(),
      });
      db.query(
        `INSERT INTO memory_pending
           (id, user_id, bot_id, run_id, target, scope, holder, action, text, entry_key, entry_text,
            reason, taint_sources, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        staged.id,
        userId,
        staged.botId,
        staged.runId ?? null,
        staged.target,
        staged.scope,
        staged.holder,
        staged.action,
        staged.text ?? null,
        staged.entryKey ?? null,
        staged.current ?? null,
        staged.reason,
        JSON.stringify(staged.taintSources),
        staged.createdAt,
      );
      return staged;
    },

    /** The user's pending writes, oldest first. */
    pending(userId: UserId, limit?: number): StagedWrite[] {
      return db
        .query<PendingRow, [string, number]>(
          `SELECT id, bot_id, run_id, target, scope, holder, action, text, entry_key, entry_text,
                  reason, taint_sources, created_at
           FROM memory_pending WHERE user_id = ?
           ORDER BY created_at, id LIMIT ?`,
        )
        .all(userId, pageSize(limit))
        .map(fromPending);
    },

    pendingCount(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM memory_pending WHERE user_id = ?",
          )
          .get(userId)?.n ?? 0
      );
    },

    getPending(userId: UserId, id: MemoryWriteId): StagedWrite | null {
      const row = db
        .query<PendingRow, [string, string]>(
          `SELECT id, bot_id, run_id, target, scope, holder, action, text, entry_key, entry_text,
                  reason, taint_sources, created_at
           FROM memory_pending WHERE id = ? AND user_id = ?`,
        )
        .get(id, userId);
      return row ? fromPending(row) : null;
    },

    dropPending(userId: UserId, id: MemoryWriteId): boolean {
      return (
        db
          .query("DELETE FROM memory_pending WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
}

export type MemoriesRepo = ReturnType<typeof memoriesRepo>;
