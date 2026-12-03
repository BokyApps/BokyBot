import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ConversationId,
  type RoutineId,
  Run,
  type RunId,
  type RunStatus,
  TERMINAL_RUN_STATUSES,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  applyPatch,
  bit,
  compact,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  pageSize,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

interface RunRow {
  id: string;
  user_id: string;
  conversation_id: string;
  bot_id: string;
  trigger_message_id: string | null;
  status: string;
  model: string | null;
  trigger_kind: string;
  parent_run_id: string | null;
  routine_id: string | null;
  origin_device_id: string | null;
  tainted: number;
  taint_sources: string;
  usage: string | null;
  reasoning_effort: string | null;
  error: string | null;
  waiting: string | null;
  started_at: number;
  finished_at: number | null;
}

export type NewRun = Omit<Input<typeof Run>, "id" | "userId"> & { id: RunId };
export type RunPatch = Patch<
  Run,
  | "status"
  | "model"
  | "usage"
  | "reasoningEffort"
  | "error"
  | "finishedAt"
  | "tainted"
  | "taintSources"
  | "waiting"
>;
const MUTABLE = [
  "status",
  "model",
  "usage",
  "reasoningEffort",
  "error",
  "finishedAt",
  "tainted",
  "taintSources",
  "waiting",
];

/**
 * Runs. The conversation must belong to the same user (composite foreign key) and the bot
 * must be visible to them (trigger). A new run is untainted, trigger `user`, with no taint
 * sources, because the protocol schema says so.
 *
 * Two rules from the protocol are enforced on `update`, so no caller can break them:
 *  - taint is sticky (INV-10): `tainted` never goes back to false and `taintSources` never
 *    loses an entry;
 *  - a finished run stays finished: once the status is terminal it can't change.
 */
export function runsRepo(db: Database) {
  const fromRow = (r: RunRow): Run =>
    parseStored(
      Run,
      "run",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        conversationId: r.conversation_id,
        botId: r.bot_id,
        triggerMessageId: r.trigger_message_id,
        status: r.status,
        model: readJson(r.model, "run", r.id, "model"),
        trigger: r.trigger_kind,
        parentRunId: r.parent_run_id,
        routineId: r.routine_id,
        originDeviceId: r.origin_device_id,
        tainted: r.tainted === 1,
        taintSources: readJson(r.taint_sources, "run", r.id, "taint_sources"),
        usage: readJson(r.usage, "run", r.id, "usage"),
        reasoningEffort: r.reasoning_effort,
        error: readJson(r.error, "run", r.id, "error"),
        waiting: readJson(r.waiting, "run", r.id, "waiting"),
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }),
    );

  const get = (userId: UserId, id: RunId): Run | null => {
    const row = db
      .query<RunRow, [string, string]>(
        `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model,
                trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources,
                usage, reasoning_effort, error, waiting, started_at, finished_at
         FROM runs WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewRun): Run {
      const r = parseInput(Run, "run", { ...input, userId });
      db.query(
        `INSERT INTO runs
           (id, user_id, conversation_id, bot_id, trigger_message_id, status, model, trigger_kind,
            parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage,
            reasoning_effort, error, waiting, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        r.id,
        r.userId,
        r.conversationId,
        r.botId,
        r.triggerMessageId ?? null,
        r.status,
        jsonOrNull(r.model),
        r.trigger,
        r.parentRunId ?? null,
        r.routineId ?? null,
        r.originDeviceId ?? null,
        bit(r.tainted),
        json(r.taintSources),
        jsonOrNull(r.usage),
        r.reasoningEffort ?? null,
        jsonOrNull(r.error),
        jsonOrNull(r.waiting),
        r.startedAt,
        r.finishedAt ?? null,
      );
      return get(userId, r.id) as Run;
    },

    get,

    /** The user's runs, newest first, optionally of one conversation and/or some statuses. */
    list(
      userId: UserId,
      opts: {
        conversationId?: ConversationId;
        routineId?: RoutineId;
        statuses?: readonly RunStatus[];
        limit?: number;
      } = {},
    ): Run[] {
      const conversationId = opts.conversationId ?? null;
      const routineId = opts.routineId ?? null;
      const statuses = opts.statuses ? json(opts.statuses) : null;
      return db
        .query<
          RunRow,
          [
            string,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
            number,
          ]
        >(
          `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model,
                  trigger_kind, parent_run_id, routine_id, origin_device_id, tainted,
                  taint_sources, usage, reasoning_effort, error, waiting, started_at,
                  finished_at
           FROM runs
           WHERE user_id = ?
             AND (? IS NULL OR conversation_id = ?)
             AND (? IS NULL OR routine_id = ?)
             AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
           ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        )
        .all(
          userId,
          conversationId,
          conversationId,
          routineId,
          routineId,
          statuses,
          statuses,
          pageSize(opts.limit),
        )
        .map(fromRow);
    },

    update(userId: UserId, id: RunId, patch: RunPatch): Run | null {
      const current = get(userId, id);
      if (!current) return null;
      const next = parseInput(
        Run,
        "run",
        applyPatch("run", current, patch, MUTABLE),
      );
      if (current.tainted && !next.tainted) {
        throw new StorageError(
          "invariant",
          `run ${id}: taint can't be cleared once set`,
        );
      }
      const lost = current.taintSources.filter(
        (s) => !next.taintSources.includes(s),
      );
      if (lost.length > 0) {
        throw new StorageError(
          "invariant",
          `run ${id}: taint sources can't be removed (${lost.join(", ")})`,
        );
      }
      if (
        TERMINAL_RUN_STATUSES.includes(current.status) &&
        next.status !== current.status
      ) {
        throw new StorageError(
          "invariant",
          `run ${id}: a ${current.status} run can't change status`,
        );
      }
      db.query(
        `UPDATE runs SET status = ?, model = ?, usage = ?, reasoning_effort = ?, error = ?,
           finished_at = ?, tainted = ?, taint_sources = ?, waiting = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.status,
        jsonOrNull(next.model),
        jsonOrNull(next.usage),
        next.reasoningEffort ?? null,
        jsonOrNull(next.error),
        next.finishedAt ?? null,
        bit(next.tainted),
        json(next.taintSources),
        jsonOrNull(next.waiting),
        id,
        userId,
      );
      return get(userId, id);
    },

    delete(userId: UserId, id: RunId): boolean {
      return (
        db
          .query("DELETE FROM runs WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /**
     * OB-66: every run `botId` made anywhere, whoever's conversation it was in, and its trace
     * steps and approvals with it (their foreign keys cascade). The one write here that
     * crosses users: it is for the bot's owner deleting the bot, so the caller checks the bot
     * is theirs first. A run in one of the bot's own chats is already gone with that chat.
     */
    deleteForBot(botId: BotId): number {
      return db.query("DELETE FROM runs WHERE bot_id = ?").run(botId).changes;
    },
  };
}

export type RunsRepo = ReturnType<typeof runsRepo>;
