import type { Database } from "bun:sqlite";
import {
  type ApiBrainUsageWindow,
  type BotId,
  type ConversationId,
  type ErrorInfo,
  type ProviderId,
  type RoutineId,
  Run,
  type RunId,
  type RunStatus,
  TERMINAL_RUN_STATUSES,
  type Usage,
  type UserId,
  type UtilityUsage,
} from "@bokybot/protocol";
import { mergeMonotonicUsage } from "../runtimes/antigravity-transcript.ts";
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
  brain: string | null;
  resolved_model: string | null;
  model_mismatch: number | null;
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

export interface ConversationUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  hasCostUsd: boolean;
  hasUnpriced: boolean;
}

interface ConversationUsageRow {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  has_cost_usd: number | null;
  has_unpriced: number | null;
}

export interface ApiBrainUsageWindowCutoffs {
  daySince: number;
  weekSince: number;
  monthSince: number;
  yearSince: number;
}

export interface ApiBrainUsageSummary {
  day: ApiBrainUsageWindow;
  week: ApiBrainUsageWindow;
  month: ApiBrainUsageWindow;
  year: ApiBrainUsageWindow;
}

interface ApiBrainUsageSqlRow {
  provider_id: string;
  day_runs: number;
  day_input: number;
  day_cached: number;
  day_output: number;
  day_cost: number;
  day_has_cost: number;
  day_has_unpriced: number;
  week_runs: number;
  week_input: number;
  week_cached: number;
  week_output: number;
  week_cost: number;
  week_has_cost: number;
  week_has_unpriced: number;
  month_runs: number;
  month_input: number;
  month_cached: number;
  month_output: number;
  month_cost: number;
  month_has_cost: number;
  month_has_unpriced: number;
  year_runs: number;
  year_input: number;
  year_cached: number;
  year_output: number;
  year_cost: number;
  year_has_cost: number;
  year_has_unpriced: number;
}

function buildApiBrainWindow(
  runCount: number,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  costSum: number,
  hasCost: number,
  hasUnpriced: number,
): ApiBrainUsageWindow {
  const input = Math.max(0, Math.trunc(inputTokens));
  const cached = Math.min(input, Math.max(0, Math.trunc(cachedInputTokens)));
  const output = Math.max(0, Math.trunc(outputTokens));
  let cacheHitPct: number | null = null;
  if (input > 0) {
    if (cached >= input) {
      cacheHitPct = 100;
    } else if (cached > 0) {
      const rounded = Math.round((cached / input) * 1000) / 10;
      cacheHitPct = Math.min(99.9, Math.max(0.1, rounded));
    } else {
      cacheHitPct = 0;
    }
  }
  const costUsd =
    hasCost === 1
      ? Math.round(Math.max(0, costSum) * 1_000_000) / 1_000_000
      : null;
  return {
    runCount: Math.max(0, Math.trunc(runCount)),
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    totalTokens: input + output,
    costUsd,
    hasUnpriced: hasUnpriced === 1,
    cacheHitPct,
  };
}

export type NewRun = Omit<Input<typeof Run>, "id" | "userId"> & { id: RunId };
export type RunPatch = Patch<
  Run,
  | "status"
  | "model"
  | "brain"
  | "resolvedModel"
  | "modelMismatch"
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
  "brain",
  "resolvedModel",
  "modelMismatch",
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
      brain: j("brain", r.brain),
      resolvedModel: r.resolved_model,
      modelMismatch: r.model_mismatch === 1 ? true : undefined,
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
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, brain, resolved_model, model_mismatch, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO runs
       (id, user_id, conversation_id, bot_id, trigger_message_id, trigger_kind, parent_run_id, routine_id, origin_device_id, started_at,
        status, model, brain, resolved_model, model_mismatch, usage, reasoning_effort, error, finished_at, tainted, taint_sources, waiting)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qList = db.query<RunRow, Bind[]>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, brain, resolved_model, model_mismatch, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE user_id = ?
       AND (? IS NULL OR conversation_id = ?)
       AND (? IS NULL OR routine_id = ?)
       AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
     ORDER BY started_at DESC, rowid DESC LIMIT ?`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE runs SET status = ?, model = ?, brain = ?, resolved_model = ?, model_mismatch = ?, usage = ?, reasoning_effort = ?, error = ?,
       finished_at = ?, tainted = ?, taint_sources = ?, waiting = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qListUnfinished = db.query<RunRow, [number]>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, brain, resolved_model, model_mismatch, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE status IN ('queued', 'running', 'awaiting_approval')
     ORDER BY started_at ASC, rowid ASC LIMIT ?`,
  );
  const qListAllUnfinished = db.query<RunRow, []>(
    `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model, brain, resolved_model, model_mismatch, trigger_kind, parent_run_id, routine_id, origin_device_id, tainted, taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at FROM runs
     WHERE status IN ('queued', 'running', 'awaiting_approval')
     ORDER BY started_at ASC, rowid ASC`,
  );
  const qAbort = db.query<void, [string | null, number, string, string]>(
    `UPDATE runs SET status = 'cancelled', error = ?, finished_at = ?, waiting = NULL
     WHERE id = ? AND user_id = ? AND status IN ('queued', 'running', 'awaiting_approval')`,
  );
  const qAbortWithUsage = db.query<
    void,
    [string | null, string, number, string, string]
  >(
    `UPDATE runs SET status = 'cancelled', error = ?, usage = ?, finished_at = ?, waiting = NULL
     WHERE id = ? AND user_id = ? AND status IN ('queued', 'running', 'awaiting_approval')`,
  );
  const qUpdateUsage = db.query<void, [string, string, string]>(
    `UPDATE runs SET usage = ? WHERE id = ? AND user_id = ?`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM runs WHERE id = ? AND user_id = ?",
  );
  const qDeleteForBot = db.query<void, [string]>(
    "DELETE FROM runs WHERE bot_id = ?",
  );
  const qConversationUsage = db.query<ConversationUsageRow, [string, string]>(
    `SELECT
       COALESCE(SUM(CAST(COALESCE(json_extract(usage, '$.inputTokens'), 0) AS INTEGER)), 0) AS input_tokens,
       COALESCE(SUM(CAST(COALESCE(json_extract(usage, '$.outputTokens'), 0) AS INTEGER)), 0) AS output_tokens,
       COALESCE(SUM(CAST(COALESCE(json_extract(usage, '$.cachedInputTokens'), 0) AS INTEGER)), 0) AS cached_input_tokens,
       COALESCE(SUM(CAST(COALESCE(json_extract(usage, '$.cacheWriteInputTokens'), 0) AS INTEGER)), 0) AS cache_write_input_tokens,
       COALESCE(SUM(CAST(COALESCE(json_extract(usage, '$.reasoningTokens'), 0) AS INTEGER)), 0) AS reasoning_tokens,
       COALESCE(SUM(
         CASE
           WHEN json_type(usage, '$.costUsd') IN ('integer', 'real')
             AND CAST(json_extract(usage, '$.costUsd') AS REAL) >= 0
           THEN CAST(json_extract(usage, '$.costUsd') AS REAL)
           ELSE 0
         END
       ), 0) AS cost_usd,
       MAX(
         CASE
           WHEN json_type(usage, '$.costUsd') IN ('integer', 'real')
             AND CAST(json_extract(usage, '$.costUsd') AS REAL) >= 0
           THEN 1
           ELSE 0
         END
       ) AS has_cost_usd,
       MAX(
         CASE
           WHEN (
             CAST(COALESCE(json_extract(usage, '$.inputTokens'), 0) AS INTEGER) +
             CAST(COALESCE(json_extract(usage, '$.outputTokens'), 0) AS INTEGER)
           ) > 0
             AND NOT (
               json_type(usage, '$.costUsd') IN ('integer', 'real')
               AND CAST(json_extract(usage, '$.costUsd') AS REAL) >= 0
             )
           THEN 1
           ELSE 0
         END
       ) AS has_unpriced
     FROM runs
     WHERE user_id = ?
       AND conversation_id = ?
       AND usage IS NOT NULL`,
  );

  const qApiBrainUsage = db.query<
    ApiBrainUsageSqlRow,
    [string, number, number, number, number]
  >(
    `WITH api_runs AS (
       SELECT
         r.user_id AS run_user_id,
         CASE
           WHEN r.brain IS NOT NULL AND json_extract(r.brain, '$.kind') = 'api'
             THEN COALESCE(
               json_extract(r.brain, '$.providerId'),
               json_extract(r.model, '$.providerId')
             )
           WHEN r.brain IS NULL
             THEN json_extract(r.model, '$.providerId')
           ELSE NULL
         END AS provider_id,
         r.started_at,
         CASE
           WHEN json_type(r.usage, '$.inputTokens') IN ('integer', 'real')
             AND CAST(json_extract(r.usage, '$.inputTokens') AS INTEGER) > 0
           THEN CAST(json_extract(r.usage, '$.inputTokens') AS INTEGER)
           ELSE 0
         END AS input_tokens,
         CASE
           WHEN json_type(r.usage, '$.outputTokens') IN ('integer', 'real')
             AND CAST(json_extract(r.usage, '$.outputTokens') AS INTEGER) > 0
           THEN CAST(json_extract(r.usage, '$.outputTokens') AS INTEGER)
           ELSE 0
         END AS output_tokens,
         CASE
           WHEN json_type(r.usage, '$.cachedInputTokens') IN ('integer', 'real')
             AND CAST(json_extract(r.usage, '$.cachedInputTokens') AS INTEGER) > 0
           THEN CAST(json_extract(r.usage, '$.cachedInputTokens') AS INTEGER)
           ELSE 0
         END AS raw_cached_tokens,
         CASE
           WHEN json_type(r.usage, '$.costUsd') IN ('integer', 'real')
             AND CAST(json_extract(r.usage, '$.costUsd') AS REAL) >= 0
           THEN CAST(json_extract(r.usage, '$.costUsd') AS REAL)
           ELSE NULL
         END AS cost_usd
       FROM runs r
       WHERE r.usage IS NOT NULL
         AND r.started_at >= ?2
     ),
     normalized AS (
       SELECT
         a.provider_id,
         a.started_at,
         a.input_tokens,
         a.output_tokens,
         MIN(a.raw_cached_tokens, a.input_tokens) AS cached_input_tokens,
         a.cost_usd
       FROM api_runs a
       LEFT JOIN providers p ON p.id = a.provider_id
       WHERE a.provider_id IS NOT NULL
         AND a.provider_id != ''
         AND ((a.input_tokens + a.output_tokens) > 0 OR a.cost_usd IS NOT NULL)
         AND (p.user_id = ?1 OR a.run_user_id = ?1)
     )
     SELECT
       provider_id,
       COALESCE(SUM(CASE WHEN started_at >= ?5 THEN 1 ELSE 0 END), 0) AS day_runs,
       COALESCE(SUM(CASE WHEN started_at >= ?5 THEN input_tokens ELSE 0 END), 0) AS day_input,
       COALESCE(SUM(CASE WHEN started_at >= ?5 THEN cached_input_tokens ELSE 0 END), 0) AS day_cached,
       COALESCE(SUM(CASE WHEN started_at >= ?5 THEN output_tokens ELSE 0 END), 0) AS day_output,
       COALESCE(SUM(CASE WHEN started_at >= ?5 AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS day_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?5 AND cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS day_has_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?5 AND (input_tokens + output_tokens) > 0 AND cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS day_has_unpriced,
       COALESCE(SUM(CASE WHEN started_at >= ?4 THEN 1 ELSE 0 END), 0) AS week_runs,
       COALESCE(SUM(CASE WHEN started_at >= ?4 THEN input_tokens ELSE 0 END), 0) AS week_input,
       COALESCE(SUM(CASE WHEN started_at >= ?4 THEN cached_input_tokens ELSE 0 END), 0) AS week_cached,
       COALESCE(SUM(CASE WHEN started_at >= ?4 THEN output_tokens ELSE 0 END), 0) AS week_output,
       COALESCE(SUM(CASE WHEN started_at >= ?4 AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS week_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?4 AND cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS week_has_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?4 AND (input_tokens + output_tokens) > 0 AND cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS week_has_unpriced,
       COALESCE(SUM(CASE WHEN started_at >= ?3 THEN 1 ELSE 0 END), 0) AS month_runs,
       COALESCE(SUM(CASE WHEN started_at >= ?3 THEN input_tokens ELSE 0 END), 0) AS month_input,
       COALESCE(SUM(CASE WHEN started_at >= ?3 THEN cached_input_tokens ELSE 0 END), 0) AS month_cached,
       COALESCE(SUM(CASE WHEN started_at >= ?3 THEN output_tokens ELSE 0 END), 0) AS month_output,
       COALESCE(SUM(CASE WHEN started_at >= ?3 AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS month_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?3 AND cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS month_has_cost,
       COALESCE(MAX(CASE WHEN started_at >= ?3 AND (input_tokens + output_tokens) > 0 AND cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS month_has_unpriced,
       COUNT(*) AS year_runs,
       COALESCE(SUM(input_tokens), 0) AS year_input,
       COALESCE(SUM(cached_input_tokens), 0) AS year_cached,
       COALESCE(SUM(output_tokens), 0) AS year_output,
       COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS year_cost,
       COALESCE(MAX(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS year_has_cost,
       COALESCE(MAX(CASE WHEN (input_tokens + output_tokens) > 0 AND cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS year_has_unpriced
     FROM normalized
     GROUP BY provider_id`,
  );

  const runArgs = (r: Run): Bind[] => [
    r.status,
    jsonOrNull(r.model),
    jsonOrNull(r.brain),
    r.resolvedModel ?? null,
    bit(r.modelMismatch === true),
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

    recordUsage(userId: UserId, id: RunId, usage: Usage): Run | null {
      const row = qGet.get(id, userId);
      if (!row) return null;
      const current = fromRow(row);
      const merged = mergeMonotonicUsage(current.usage, usage);
      if (!merged) return current;
      const validated = Run.shape.usage.parse(merged);
      if (!validated) return current;
      qUpdateUsage.run(json(validated), id, userId);
      return { ...current, usage: validated };
    },

    recordUtilityUsage(
      userId: UserId,
      id: RunId,
      kind: "approvalJudge" | "watchdog",
      delta: {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens?: number | undefined;
        costUsd?: number | undefined;
      },
    ): Run | null {
      const row = qGet.get(id, userId);
      if (!row) return null;
      const current = fromRow(row);
      const base: Usage = current.usage ?? { inputTokens: 0, outputTokens: 0 };
      const prev = base[kind];
      const nextUtil: UtilityUsage = {
        calls: (prev?.calls ?? 0) + 1,
        inputTokens:
          (prev?.inputTokens ?? 0) + Math.max(0, Math.trunc(delta.inputTokens)),
        outputTokens:
          (prev?.outputTokens ?? 0) +
          Math.max(0, Math.trunc(delta.outputTokens)),
        ...((prev?.cachedInputTokens ?? 0) +
          Math.max(0, Math.trunc(delta.cachedInputTokens ?? 0)) >
        0
          ? {
              cachedInputTokens:
                (prev?.cachedInputTokens ?? 0) +
                Math.max(0, Math.trunc(delta.cachedInputTokens ?? 0)),
            }
          : {}),
        ...(prev?.costUsd !== undefined ||
        (delta.costUsd !== undefined &&
          Number.isFinite(delta.costUsd) &&
          delta.costUsd >= 0)
          ? {
              costUsd: (prev?.costUsd ?? 0) + (delta.costUsd ?? 0),
            }
          : {}),
      };
      const nextUsage = Run.shape.usage.parse({
        ...base,
        [kind]: nextUtil,
      });
      if (!nextUsage) return current;
      qUpdateUsage.run(json(nextUsage), id, userId);
      return { ...current, usage: nextUsage };
    },

    abortOrphaned(
      at: number,
      error: ErrorInfo,
      shouldAbort?: (run: Run) => boolean,
      userStoppedErrorCode = "user_stopped",
      reconcileUsage?: (run: Run) => Usage | undefined,
    ): Run[] {
      const errorJson = json(error);
      const ended: Run[] = [];
      atomically(db, () => {
        for (const r of qListAllUnfinished.all()) {
          const parsed = fromRow(r);
          if (shouldAbort && !shouldAbort(parsed)) continue;
          const keepClean = parsed.error?.code === userStoppedErrorCode;
          let reconciled: Usage | undefined;
          if (reconcileUsage) {
            try {
              const candidate = reconcileUsage(parsed);
              if (candidate) {
                reconciled = Run.shape.usage.parse(
                  mergeMonotonicUsage(parsed.usage, candidate),
                );
              }
            } catch {
              reconciled = undefined;
            }
          }
          const changes =
            reconciled !== undefined
              ? qAbortWithUsage.run(
                  keepClean ? null : errorJson,
                  json(reconciled),
                  at,
                  parsed.id,
                  parsed.userId,
                ).changes
              : qAbort.run(
                  keepClean ? null : errorJson,
                  at,
                  parsed.id,
                  parsed.userId,
                ).changes;
          if (changes === 0) {
            continue;
          }
          ended.push(
            compact({
              ...parsed,
              status: "cancelled",
              error: keepClean ? undefined : error,
              ...(reconciled !== undefined ? { usage: reconciled } : {}),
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

    summarizeConversationUsage(
      userId: UserId,
      conversationId: ConversationId,
    ): ConversationUsageSummary {
      const row = qConversationUsage.get(userId, conversationId);
      return {
        inputTokens: row?.input_tokens ?? 0,
        outputTokens: row?.output_tokens ?? 0,
        cachedInputTokens: row?.cached_input_tokens ?? 0,
        cacheWriteInputTokens: row?.cache_write_input_tokens ?? 0,
        reasoningTokens: row?.reasoning_tokens ?? 0,
        costUsd: row?.cost_usd ?? 0,
        hasCostUsd: row?.has_cost_usd === 1,
        hasUnpriced: row?.has_unpriced === 1,
      };
    },

    summarizeApiBrainUsage(
      userId: UserId,
      windows: ApiBrainUsageWindowCutoffs,
    ): Map<ProviderId, ApiBrainUsageSummary> {
      const rows = qApiBrainUsage.all(
        userId,
        windows.yearSince,
        windows.monthSince,
        windows.weekSince,
        windows.daySince,
      );
      const out = new Map<ProviderId, ApiBrainUsageSummary>();
      for (const row of rows) {
        out.set(row.provider_id as ProviderId, {
          day: buildApiBrainWindow(
            row.day_runs,
            row.day_input,
            row.day_cached,
            row.day_output,
            row.day_cost,
            row.day_has_cost,
            row.day_has_unpriced,
          ),
          week: buildApiBrainWindow(
            row.week_runs,
            row.week_input,
            row.week_cached,
            row.week_output,
            row.week_cost,
            row.week_has_cost,
            row.week_has_unpriced,
          ),
          month: buildApiBrainWindow(
            row.month_runs,
            row.month_input,
            row.month_cached,
            row.month_output,
            row.month_cost,
            row.month_has_cost,
            row.month_has_unpriced,
          ),
          year: buildApiBrainWindow(
            row.year_runs,
            row.year_input,
            row.year_cached,
            row.year_output,
            row.year_cost,
            row.year_has_cost,
            row.year_has_unpriced,
          ),
        });
      }
      return out;
    },
  };
}

export type RunsRepo = ReturnType<typeof runsRepo>;
