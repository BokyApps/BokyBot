/**
 * Routines in SQLite (H-30). Every statement is scoped by `user_id`, except `due`, which is
 * the scheduler's own sweep across users and returns only what it needs to look each one up
 * again by its owner.
 */
import type { Database } from "bun:sqlite";
import {
  Routine,
  type RoutineId,
  type RoutineRunStatus,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import {
  applyPatch,
  bit,
  compact,
  type Input,
  jsonOrNull,
  type Patch,
  parseInput,
  parseStored,
  readJson,
} from "../storage/util.ts";

interface RoutineRow {
  id: string;
  user_id: string;
  bot_id: string;
  conversation_id: string;
  title: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_status: string | null;
  created_in_run_id: string | null;
  tools: string | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS = `id, user_id, bot_id, conversation_id, title, prompt, cron, timezone, enabled,
  next_run_at, last_run_at, last_run_id, last_status, created_in_run_id, tools, created_at, updated_at`;

export type NewRoutine = Omit<Input<typeof Routine>, "userId" | "updatedAt">;
export type RoutinePatch = Patch<
  Routine,
  | "title"
  | "prompt"
  | "cron"
  | "timezone"
  | "enabled"
  | "nextRunAt"
  | "lastRunAt"
  | "lastRunId"
  | "lastStatus"
>;
const MUTABLE = [
  "title",
  "prompt",
  "cron",
  "timezone",
  "enabled",
  "nextRunAt",
  "lastRunAt",
  "lastRunId",
  "lastStatus",
];

export function routinesRepo(db: Database, now: () => number) {
  const fromRow = (r: RoutineRow): Routine =>
    parseStored(
      Routine,
      "routine",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        botId: r.bot_id,
        conversationId: r.conversation_id,
        title: r.title,
        prompt: r.prompt,
        cron: r.cron,
        timezone: r.timezone,
        enabled: r.enabled === 1,
        nextRunAt: r.next_run_at,
        lastRunAt: r.last_run_at,
        lastRunId: r.last_run_id,
        lastStatus: r.last_status,
        createdInRunId: r.created_in_run_id,
        tools: readJson(r.tools, "routine", r.id, "tools"),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }),
    );

  const get = (userId: UserId, id: RoutineId): Routine | null => {
    const row = db
      .query<RoutineRow, [string, string]>(
        `SELECT ${COLUMNS} FROM routines WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewRoutine): Routine {
      const r = parseInput(Routine, "routine", {
        ...input,
        userId,
        updatedAt: input.createdAt,
      });
      db.query(
        `INSERT INTO routines (${COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        r.id,
        r.userId,
        r.botId,
        r.conversationId,
        r.title,
        r.prompt,
        r.cron,
        r.timezone,
        bit(r.enabled),
        r.nextRunAt ?? null,
        r.lastRunAt ?? null,
        r.lastRunId ?? null,
        r.lastStatus ?? null,
        r.createdInRunId ?? null,
        jsonOrNull(r.tools),
        r.createdAt,
        r.updatedAt,
      );
      return get(userId, r.id) as Routine;
    },

    get,

    /** Soonest next run first; paused ones last, newest first. */
    list(userId: UserId): Routine[] {
      return db
        .query<RoutineRow, [string]>(
          `SELECT ${COLUMNS} FROM routines WHERE user_id = ?
           ORDER BY next_run_at IS NULL, next_run_at, created_at DESC, rowid`,
        )
        .all(userId)
        .map(fromRow);
    },

    count(userId: UserId): number {
      return (
        db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM routines WHERE user_id = ?",
          )
          .get(userId)?.n ?? 0
      );
    },

    /** The zone of the user's latest routine: the tool's default when the model names none. */
    lastTimezone(userId: UserId): string | null {
      return (
        db
          .query<{ timezone: string }, [string]>(
            `SELECT timezone FROM routines WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(userId)?.timezone ?? null
      );
    },

    /** Every enabled routine whose next run is at or before `at`, soonest first. */
    due(at: number, limit = 100): { id: RoutineId; userId: UserId }[] {
      return db
        .query<{ id: string; user_id: string }, [number, number]>(
          `SELECT id, user_id FROM routines
           WHERE next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at LIMIT ?`,
        )
        .all(at, limit)
        .map((r) => ({ id: r.id as RoutineId, userId: r.user_id as UserId }));
    },

    update(userId: UserId, id: RoutineId, patch: RoutinePatch): Routine | null {
      const current = get(userId, id);
      if (!current) return null;
      const next = parseInput(Routine, "routine", {
        ...applyPatch("routine", current, patch, MUTABLE),
        updatedAt: now(),
      });
      db.query(
        `UPDATE routines SET title = ?, prompt = ?, cron = ?, timezone = ?, enabled = ?,
           next_run_at = ?, last_run_at = ?, last_run_id = ?, last_status = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.title,
        next.prompt,
        next.cron,
        next.timezone,
        bit(next.enabled),
        next.nextRunAt ?? null,
        next.lastRunAt ?? null,
        next.lastRunId ?? null,
        next.lastStatus ?? null,
        next.updatedAt,
        id,
        userId,
      );
      return get(userId, id);
    },

    /** Records how a run ended, unless a later run has started since. */
    recordResult(
      userId: UserId,
      id: RoutineId,
      runId: RunId,
      status: RoutineRunStatus,
    ): void {
      db.query(
        `UPDATE routines SET last_status = ?
         WHERE id = ? AND user_id = ? AND last_run_id = ?`,
      ).run(status, id, userId, runId);
    },

    delete(userId: UserId, id: RoutineId): boolean {
      return (
        db
          .query("DELETE FROM routines WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
}

export type RoutinesRepo = ReturnType<typeof routinesRepo>;
