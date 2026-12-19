import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ConversationId,
  type ErrorInfo,
  type RoutineId,
  Run,
  type RunId,
  type RunStatus,
  TERMINAL_RUN_STATUSES,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  atomically,
  type Bind,
  bit,
  compact,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  pageSize,
  parseInput,
  patchEntity,
  rowMapper,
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

export function runsRepo(db: Database) {
  const fromRow = rowMapper<RunRow, Run>(
    Run,
    "run",
    (r) => r.id,
    (r, j) => ({
      id: r.id,
      userId: r.user_id,
      conversationId: r.conversation_id,
      botId: r.bot_id,
      triggerMessageId: r.trigger_message_id,
      status: r.status,
      model: j("model", r.model),
      trigger: r.trigger_kind,
      parentRunId: r.parent_run_id,
      routineId: r.routine_id,
      originDeviceId: r.origin_device_id,
      tainted: r.tainted === 1,
      taintSources: j("taint_sources", r.taint_sources),
      usage: j("usage", r.usage),
      reasoningEffort: r.reasoning_effort,
      error: j("error", r.error),
      waiting: j("waiting", r.waiting),
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }),
  );

  const qGet = db.query<RunRow, [string, string]>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO runs
       (id, user_id, conversation_id, bot_id, trigger_message_id, trigger_kind, parent_run_id, routine_id, origin_device_id, started_at,
        status, model, usage, reasoning_effort, error, finished_at, tainted, taint_sources, waiting)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qList = db.query<RunRow, Bind[]>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE user_id = ?
       AND (? IS NULL OR conversation_id = ?)
       AND (? IS NULL OR routine_id = ?)
       AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
     ORDER BY started_at DESC, rowid DESC LIMIT ?`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE runs SET status = ?, model = ?, usage = ?, reasoning_effort = ?, error = ?,
       finished_at = ?, tainted = ?, taint_sources = ?, waiting = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qListUnfinished = db.query<RunRow, [number]>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE status IN ('queued', 'running', 'awaiting_approval')
     ORDER BY started_at ASC, rowid ASC LIMIT ?`,
  );
  const qListAllUnfinished = db.query<RunRow, []>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE status IN ('queued', 'running', 'awaiting_approval')
     ORDER BY started_at ASC, rowid ASC`,
  );
  const qAbort = db.query<void, [string | null, number, string, string]>(
    `UPDATE runs SET status = 'cancelled', error = ?, finished_at = ?, waiting = NULL
     WHERE id = ? AND user_id = ? AND status IN ('queued', 'running', 'awaiting_approval')`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM runs WHERE id = ? AND user_id = ?",
  );
  const qDeleteForBot = db.query<void, [string]>(
    "DELETE FROM runs WHERE bot_id = ?",
  );

  const runArgs = (r: Run): Bind[] => [
    r.status,
    jsonOrNull(r.model),
    jsonOrNull(r.usage),
    r.reasoningEffort ?? null,
    jsonOrNull(r.error),
    r.finishedAt ?? null,
    bit(r.tainted),
    json(r.taintSources),
    jsonOrNull(r.waiting),
  ];

  const get = (userId: UserId, id: RunId): Run | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewRun): Run {
      const r = parseInput(Run, "run", { ...input, userId });
      qInsert.run(
        r.id,
        r.userId,
        r.conversationId,
        r.botId,
        r.triggerMessageId ?? null,
        r.trigger,
        r.parentRunId ?? null,
        r.routineId ?? null,
        r.originDeviceId ?? null,
        r.startedAt,
        ...runArgs(r),
      );
      return r;
    },

    get,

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
      return qList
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
      const next = patchEntity("run", Run, current, patch, MUTABLE);
      if (!current || !next) return null;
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
      qUpdate.run(...runArgs(next), id, userId);
      return next;
    },

    listUnfinished(limit = 500): Run[] {
      return qListUnfinished.all(pageSize(limit, 500, 5000)).map(fromRow);
    },

    abortOrphaned(
      at: number,
      error: ErrorInfo,
      shouldAbort?: (run: Run) => boolean,
      userStoppedErrorCode = "user_stopped",
    ): Run[] {
      const errorJson = json(error);
      const ended: Run[] = [];
      atomically(db, () => {
        for (const r of qListAllUnfinished.all()) {
          const parsed = fromRow(r);
          if (shouldAbort && !shouldAbort(parsed)) continue;
          const keepClean = parsed.error?.code === userStoppedErrorCode;
          if (
            qAbort.run(
              keepClean ? null : errorJson,
              at,
              parsed.id,
              parsed.userId,
            ).changes === 0
          ) {
            continue;
          }
          ended.push(
            compact({
              ...parsed,
              status: "cancelled",
              error: keepClean ? undefined : error,
              finishedAt: at,
              waiting: undefined,
            }) as Run,
          );
        }
      });
      return ended;
    },

    delete(userId: UserId, id: RunId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },

    deleteForBot(botId: BotId): number {
      return qDeleteForBot.run(botId).changes;
    },
  };
}

export type RunsRepo = ReturnType<typeof runsRepo>;
