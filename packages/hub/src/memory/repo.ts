/**
 * Memory store (M-01): user-scoped `memories` and `memory_pending` repositories.
 * Note: all SQL queries are static literals to satisfy `schema.test.ts`.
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

export interface MemoryRef {
  scope: MemoryScope;
  key: string;
  botId?: BotId;
  deviceId?: DeviceId;
}

export interface ListOptions {
  scope?: MemoryScope;
  botId?: BotId;
  deviceId?: DeviceId;
  limit?: number;
}

const StagedWriteSchema = PendingMemoryWrite.extend({
  entryKey: z.string().max(MAX_KEY).optional(),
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

  const address = (
    userId: UserId,
    ref: MemoryRef,
  ): [string, string, string, string | null, string | null] => [
    userId,
    ref.scope,
    ref.key.trim(),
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

    list(userId: UserId, opts: ListOptions = {}): MemoryEntry[] {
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
          opts.scope === undefined ? 1 : 0,
          opts.scope ?? null,
          opts.botId === undefined ? 1 : 0,
          opts.botId ?? null,
          opts.deviceId === undefined ? 1 : 0,
          opts.deviceId ?? null,
          pageSize(opts.limit),
        )
        .map(fromRow);
    },

    listForBot: (userId: UserId, botId: BotId): MemoryEntry[] =>
      db
        .query<MemoryRow, [string, string]>(
          `SELECT user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at,
                  run_id, via_bot_id, taint_sources, approved_at
           FROM memories
           WHERE user_id = ? AND bot_id = ?
           ORDER BY scope, entry_key`,
        )
        .all(userId, botId)
        .map(fromRow),

    botIdsWithNotes: (userId: UserId): BotId[] =>
      db
        .query<{ bot_id: string }, [string]>(
          `SELECT DISTINCT bot_id
           FROM memories
           WHERE user_id = ? AND bot_id IS NOT NULL AND entry_key LIKE 'note:%'
           ORDER BY bot_id`,
        )
        .all(userId)
        .map((r) => BotId.parse(r.bot_id)),

    delete: (userId: UserId, ref: MemoryRef): boolean =>
      db
        .query(
          `DELETE FROM memories
           WHERE user_id = ? AND scope = ? AND entry_key = ? AND bot_id IS ? AND device_id IS ?`,
        )
        .run(...address(userId, ref)).changes > 0,

    deleteForBot: (botId: BotId): number =>
      db.query("DELETE FROM memories WHERE bot_id = ?").run(botId).changes,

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

    pending: (userId: UserId, limit?: number): StagedWrite[] =>
      db
        .query<PendingRow, [string, number]>(
          `SELECT id, bot_id, run_id, target, scope, holder, action, text, entry_key, entry_text,
                  reason, taint_sources, created_at
           FROM memory_pending WHERE user_id = ?
           ORDER BY created_at, id LIMIT ?`,
        )
        .all(userId, pageSize(limit))
        .map(fromPending),

    pendingCount: (userId: UserId): number =>
      db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM memory_pending WHERE user_id = ?",
        )
        .get(userId)?.n ?? 0,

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

    dropPending: (userId: UserId, id: MemoryWriteId): boolean =>
      db
        .query("DELETE FROM memory_pending WHERE id = ? AND user_id = ?")
        .run(id, userId).changes > 0,
  };
}

export type MemoriesRepo = ReturnType<typeof memoriesRepo>;
