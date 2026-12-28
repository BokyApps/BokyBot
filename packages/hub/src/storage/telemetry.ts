import type { Database } from "bun:sqlite";
import type { BotId, ConversationId, RunId, UserId } from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import type { Bind } from "./util.ts";

export type ToolTelemetrySource = "hub" | "device" | "runtime" | "special";
export type ToolTelemetryOutcome =
  | "ok"
  | "error"
  | "cancelled"
  | "timeout"
  | "denied";
export type TelemetrySortBy =
  | "total_duration"
  | "avg_duration"
  | "p95_duration"
  | "calls"
  | "errors";

export interface NewToolTelemetry {
  userId: UserId;
  botId?: BotId | undefined;
  runId?: RunId | undefined;
  conversationId?: ConversationId | undefined;
  tool: string;
  source: ToolTelemetrySource;
  outcome: ToolTelemetryOutcome;
  errorCategory?: string | null | undefined;
  durationMs: number;
  queueWaitMs?: number | undefined;
  startedAt: number;
  endedAt: number;
}

export interface NewRunTelemetry {
  runId: RunId;
  userId: UserId;
  botId: BotId;
  conversationId: ConversationId;
  trigger: string;
  queueWaitMs: number;
  status: string;
  startedAt: number;
}

export interface FinishRunTelemetry {
  runId: RunId;
  userId: UserId;
  status: string;
  errorCategory?: string | null | undefined;
  durationMs: number;
  finishedAt: number;
}

export interface TelemetrySummaryOptions {
  botId?: BotId | undefined;
  tool?: string | undefined;
  sinceMs?: number | undefined;
  untilMs?: number | undefined;
  sortBy?: TelemetrySortBy | undefined;
  limit?: number | undefined;
}

export interface ErrorCategoryCount {
  category: string;
  count: number;
}

export interface ToolTelemetryStats {
  tool: string;
  source: ToolTelemetrySource;
  calls: number;
  okCalls: number;
  errorCalls: number;
  timeoutCalls: number;
  deniedCalls: number;
  cancelledCalls: number;
  totalDurationMs: number;
  avgDurationMs: number;
  p95DurationMs: number;
  maxDurationMs: number;
  avgQueueWaitMs: number;
  maxQueueWaitMs: number;
  topErrorCategories: ErrorCategoryCount[];
}

export interface FailureHotspot {
  tool: string;
  source: ToolTelemetrySource;
  outcome: ToolTelemetryOutcome;
  errorCategory: string | null;
  count: number;
  lastSeenAt: number;
}

export interface RunWaitStats {
  totalRuns: number;
  queuedRuns: number;
  avgQueueWaitMs: number;
  p95QueueWaitMs: number;
  maxQueueWaitMs: number;
  avgDurationMs: number;
  maxDurationMs: number;
  byStatus: Record<string, number>;
  topErrorCategories: ErrorCategoryCount[];
}

export interface TelemetrySummary {
  totals: {
    totalCalls: number;
    okCalls: number;
    errorCalls: number;
    timeoutCalls: number;
    deniedCalls: number;
    cancelledCalls: number;
    totalDurationMs: number;
    avgDurationMs: number;
    maxDurationMs: number;
    totalQueueWaitMs: number;
  };
  runWait: RunWaitStats;
  tools: ToolTelemetryStats[];
  failureHotspots: FailureHotspot[];
}

const VALID_SOURCES = new Set<ToolTelemetrySource>([
  "hub",
  "device",
  "runtime",
  "special",
]);
const VALID_OUTCOMES = new Set<ToolTelemetryOutcome>([
  "ok",
  "error",
  "cancelled",
  "timeout",
  "denied",
]);
const SAFE_CATEGORY_RE = /^[a-z][a-z0-9_.-]{0,47}$/;
const SECRET_CATEGORY_PREFIX_RE =
  /^(?:sk-|gh[pousr]_|glpat-|aiza|xox[a-z]-|vlt_|akia|asia|bearer|eyj)/i;
const SAFE_TRIGGER_RE = /^[a-zA-Z0-9_.-]{1,32}$/;
const SAFE_STATUS_RE = /^[a-zA-Z0-9_.-]{1,32}$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_P95_SAMPLES_PER_TOOL = 2000;
const MAX_RUN_P95_SAMPLES = 5000;
const DEFAULT_PRUNE_BATCH = 1000;
const DEFAULT_PRUNE_MAX_BATCHES = 20;

/**
 * Normalizes a tool identifier for telemetry storage so raw arguments, URLs,
 * control characters, or secrets can never be written into the `tool` column.
 */
export function sanitizeTelemetryToolName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("://")) return "unknown";
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : "unknown";
}

/**
 * Accepts only short, code-like error categories (e.g. `timeout`, `invalid_args`,
 * `sandbox_confined`). Free-text messages, URLs, credentials, or secret-shaped tokens
 * are collapsed to `"error"` so raw secrets can never enter telemetry storage.
 */
export function sanitizeErrorCategory(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const lowered = trimmed.toLowerCase();
  if (SECRET_CATEGORY_PREFIX_RE.test(lowered)) return "error";
  if (!SAFE_CATEGORY_RE.test(lowered)) return "error";
  return lowered;
}

function sanitizeNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function sanitizeCode(raw: string, pattern: RegExp, fallback: string): string {
  const trimmed = raw.trim();
  return pattern.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

function percentile95(sortedAsc: readonly number[]): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(sortedAsc.length * 0.95) - 1),
  );
  return sortedAsc[idx] ?? 0;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isFinite(limit)) {
    throw new StorageError("invalid_input", "limit must be a number");
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

interface ToolAggRow {
  tool: string;
  source: ToolTelemetrySource;
  calls: number;
  ok_calls: number;
  error_calls: number;
  timeout_calls: number;
  denied_calls: number;
  cancelled_calls: number;
  total_duration_ms: number;
  max_duration_ms: number;
  total_queue_wait_ms: number;
  queue_wait_count: number;
  max_queue_wait_ms: number;
}

interface TotalsRow {
  total_calls: number;
  ok_calls: number;
  error_calls: number;
  timeout_calls: number;
  denied_calls: number;
  cancelled_calls: number;
  total_duration_ms: number;
  max_duration_ms: number;
  total_queue_wait_ms: number;
}

interface HotspotRow {
  tool: string;
  source: ToolTelemetrySource;
  outcome: ToolTelemetryOutcome;
  error_category: string | null;
  count: number;
  last_seen_at: number;
}

interface ToolErrorCatRow {
  tool: string;
  source: ToolTelemetrySource;
  error_category: string;
  count: number;
}

interface DurationRow {
  duration_ms: number;
}

interface RunTotalsRow {
  total_runs: number;
  queued_runs: number;
  total_queue_wait_ms: number;
  max_queue_wait_ms: number;
  total_duration_ms: number;
  duration_count: number;
  max_duration_ms: number;
}

interface RunStatusRow {
  status: string;
  count: number;
}

interface RunErrorRow {
  error_category: string;
  count: number;
}

interface QueueWaitRow {
  queue_wait_ms: number;
}

export function telemetryRepo(db: Database) {
  const qInsertTool = db.query<void, Bind[]>(
    `INSERT INTO tool_telemetry
       (user_id, bot_id, run_id, conversation_id, tool, source, outcome,
        error_category, duration_ms, queue_wait_ms, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const qUpsertRunStart = db.query<void, Bind[]>(
    `INSERT INTO run_telemetry
       (run_id, user_id, bot_id, conversation_id, trigger_kind, queue_wait_ms,
        duration_ms, status, error_category, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL)
     ON CONFLICT (run_id) DO UPDATE SET
       queue_wait_ms = excluded.queue_wait_ms,
       status = excluded.status
     WHERE run_telemetry.user_id = excluded.user_id`,
  );

  const qUpdateRunFinish = db.query<void, Bind[]>(
    `UPDATE run_telemetry
     SET status = ?,
         error_category = ?,
         duration_ms = ?,
         finished_at = ?
     WHERE run_id = ? AND user_id = ?`,
  );

  const qTotals = db.query<TotalsRow, (string | number | null)[]>(
    `SELECT
       COUNT(*) AS total_calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)`,
  );

  const qByToolByTotal = db.query<ToolAggRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms,
       COALESCE(SUM(CASE WHEN queue_wait_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS queue_wait_count,
       COALESCE(MAX(COALESCE(queue_wait_ms, 0)), 0) AS max_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source
     ORDER BY total_duration_ms DESC, calls DESC
     LIMIT ?`,
  );

  const qByToolByAvg = db.query<ToolAggRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms,
       COALESCE(SUM(CASE WHEN queue_wait_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS queue_wait_count,
       COALESCE(MAX(COALESCE(queue_wait_ms, 0)), 0) AS max_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source
     ORDER BY CAST(SUM(duration_ms) AS REAL) / COUNT(*) DESC, total_duration_ms DESC
     LIMIT ?`,
  );

  const qByToolByCalls = db.query<ToolAggRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms,
       COALESCE(SUM(CASE WHEN queue_wait_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS queue_wait_count,
       COALESCE(MAX(COALESCE(queue_wait_ms, 0)), 0) AS max_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source
     ORDER BY calls DESC, total_duration_ms DESC
     LIMIT ?`,
  );

  const qByToolByErrors = db.query<ToolAggRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms,
       COALESCE(SUM(CASE WHEN queue_wait_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS queue_wait_count,
       COALESCE(MAX(COALESCE(queue_wait_ms, 0)), 0) AS max_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source
     ORDER BY SUM(CASE WHEN outcome != 'ok' THEN 1 ELSE 0 END) DESC, total_duration_ms DESC
     LIMIT ?`,
  );

  const qByToolByMax = db.query<ToolAggRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       COUNT(*) AS calls,
       COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
       COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
       COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_calls,
       COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0) AS denied_calls,
       COALESCE(SUM(CASE WHEN outcome = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_calls,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
       COALESCE(MAX(duration_ms), 0) AS max_duration_ms,
       COALESCE(SUM(COALESCE(queue_wait_ms, 0)), 0) AS total_queue_wait_ms,
       COALESCE(SUM(CASE WHEN queue_wait_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS queue_wait_count,
       COALESCE(MAX(COALESCE(queue_wait_ms, 0)), 0) AS max_queue_wait_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source
     ORDER BY max_duration_ms DESC, total_duration_ms DESC
     LIMIT ?`,
  );

  const qToolDurations = db.query<DurationRow, (string | number | null)[]>(
    `SELECT duration_ms
     FROM tool_telemetry
     WHERE user_id = ?
       AND tool = ?
       AND source = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     ORDER BY started_at DESC
     LIMIT ?`,
  );

  const qToolErrorCats = db.query<ToolErrorCatRow, (string | number | null)[]>(
    `SELECT tool, source, error_category, COUNT(*) AS count
     FROM tool_telemetry
     WHERE user_id = ?
       AND outcome != 'ok'
       AND error_category IS NOT NULL
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source, error_category
     ORDER BY count DESC
     LIMIT 300`,
  );

  const qHotspots = db.query<HotspotRow, (string | number | null)[]>(
    `SELECT
       tool,
       source,
       outcome,
       error_category,
       COUNT(*) AS count,
       MAX(ended_at) AS last_seen_at
     FROM tool_telemetry
     WHERE user_id = ?
       AND outcome != 'ok'
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR tool = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY tool, source, outcome, error_category
     ORDER BY count DESC, last_seen_at DESC
     LIMIT ?`,
  );

  const qRunTotals = db.query<RunTotalsRow, (string | number | null)[]>(
    `SELECT
       COUNT(*) AS total_runs,
       COALESCE(SUM(CASE WHEN queue_wait_ms > 0 THEN 1 ELSE 0 END), 0) AS queued_runs,
       COALESCE(SUM(queue_wait_ms), 0) AS total_queue_wait_ms,
       COALESCE(MAX(queue_wait_ms), 0) AS max_queue_wait_ms,
       COALESCE(SUM(COALESCE(duration_ms, 0)), 0) AS total_duration_ms,
       COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS duration_count,
       COALESCE(MAX(COALESCE(duration_ms, 0)), 0) AS max_duration_ms
     FROM run_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)`,
  );

  const qRunStatuses = db.query<RunStatusRow, (string | number | null)[]>(
    `SELECT status, COUNT(*) AS count
     FROM run_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY status
     ORDER BY count DESC
     LIMIT 32`,
  );

  const qRunErrors = db.query<RunErrorRow, (string | number | null)[]>(
    `SELECT error_category, COUNT(*) AS count
     FROM run_telemetry
     WHERE user_id = ?
       AND error_category IS NOT NULL
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     GROUP BY error_category
     ORDER BY count DESC
     LIMIT 10`,
  );

  const qRunQueueWaits = db.query<QueueWaitRow, (string | number | null)[]>(
    `SELECT queue_wait_ms
     FROM run_telemetry
     WHERE user_id = ?
       AND (? IS NULL OR bot_id = ?)
       AND (? IS NULL OR started_at >= ?)
       AND (? IS NULL OR started_at <= ?)
     ORDER BY started_at DESC
     LIMIT ?`,
  );

  const qPruneTools = db.query<void, [number, number]>(
    `DELETE FROM tool_telemetry
     WHERE id IN (
       SELECT id FROM tool_telemetry
       WHERE ended_at < ?
       LIMIT ?
     )`,
  );

  const qPruneRuns = db.query<void, [number, number, number]>(
    `DELETE FROM run_telemetry
     WHERE run_id IN (
       SELECT run_id FROM run_telemetry
       WHERE started_at < ?
         AND COALESCE(finished_at, started_at) < ?
       LIMIT ?
     )`,
  );

  return {
    recordToolCall(input: NewToolTelemetry): void {
      const source = VALID_SOURCES.has(input.source) ? input.source : "hub";
      const outcome = VALID_OUTCOMES.has(input.outcome)
        ? input.outcome
        : "error";
      const tool = sanitizeTelemetryToolName(input.tool);
      const startedAt = sanitizeNonNegInt(input.startedAt);
      const endedAt = Math.max(startedAt, sanitizeNonNegInt(input.endedAt));
      const durationMs = sanitizeNonNegInt(input.durationMs);
      const queueWaitMs =
        input.queueWaitMs === undefined
          ? null
          : sanitizeNonNegInt(input.queueWaitMs);
      const errorCategory =
        outcome === "ok" ? null : sanitizeErrorCategory(input.errorCategory);
      qInsertTool.run(
        input.userId,
        input.botId ?? null,
        input.runId ?? null,
        input.conversationId ?? null,
        tool,
        source,
        outcome,
        errorCategory,
        durationMs,
        queueWaitMs,
        startedAt,
        endedAt,
      );
    },

    recordRunStart(input: NewRunTelemetry): void {
      qUpsertRunStart.run(
        input.runId,
        input.userId,
        input.botId,
        input.conversationId,
        sanitizeCode(input.trigger, SAFE_TRIGGER_RE, "user"),
        sanitizeNonNegInt(input.queueWaitMs),
        sanitizeCode(input.status, SAFE_STATUS_RE, "running"),
        sanitizeNonNegInt(input.startedAt),
      );
    },

    recordRunFinish(input: FinishRunTelemetry): void {
      const status = sanitizeCode(input.status, SAFE_STATUS_RE, "failed");
      const errorCategory =
        status === "succeeded"
          ? null
          : sanitizeErrorCategory(input.errorCategory);
      qUpdateRunFinish.run(
        status,
        errorCategory,
        sanitizeNonNegInt(input.durationMs),
        sanitizeNonNegInt(input.finishedAt),
        input.runId,
        input.userId,
      );
    },

    summarize(
      userId: UserId,
      options: TelemetrySummaryOptions = {},
    ): TelemetrySummary {
      const botId = options.botId ?? null;
      const toolFilter =
        options.tool !== undefined
          ? sanitizeTelemetryToolName(options.tool)
          : null;
      const sinceMs = options.sinceMs ?? null;
      const untilMs = options.untilMs ?? null;
      const sortBy = options.sortBy ?? "total_duration";
      const limit = clampLimit(options.limit);

      const totalsRow = qTotals.get(
        userId,
        botId,
        botId,
        toolFilter,
        toolFilter,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
      );
      const totalCalls = totalsRow?.total_calls ?? 0;
      const totalDurationMs = totalsRow?.total_duration_ms ?? 0;

      const queryLimit = sortBy === "p95_duration" ? 200 : limit;
      const byToolQuery =
        sortBy === "avg_duration"
          ? qByToolByAvg
          : sortBy === "calls"
            ? qByToolByCalls
            : sortBy === "errors"
              ? qByToolByErrors
              : sortBy === "p95_duration"
                ? qByToolByMax
                : qByToolByTotal;
      const byToolRows = byToolQuery.all(
        userId,
        botId,
        botId,
        toolFilter,
        toolFilter,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
        queryLimit,
      );

      const errCatsByKey = new Map<string, ErrorCategoryCount[]>();
      for (const row of qToolErrorCats.all(
        userId,
        botId,
        botId,
        toolFilter,
        toolFilter,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
      )) {
        const key = `${row.source}:${row.tool}`;
        const list = errCatsByKey.get(key) ?? [];
        if (list.length < 5) {
          list.push({ category: row.error_category, count: row.count });
          errCatsByKey.set(key, list);
        }
      }

      const enriched: ToolTelemetryStats[] = byToolRows.map((row) => {
        const samples = qToolDurations
          .all(
            userId,
            row.tool,
            row.source,
            botId,
            botId,
            sinceMs,
            sinceMs,
            untilMs,
            untilMs,
            MAX_P95_SAMPLES_PER_TOOL,
          )
          .map((d) => d.duration_ms)
          .sort((a, b) => a - b);
        const key = `${row.source}:${row.tool}`;
        return {
          tool: row.tool,
          source: row.source,
          calls: row.calls,
          okCalls: row.ok_calls,
          errorCalls: row.error_calls,
          timeoutCalls: row.timeout_calls,
          deniedCalls: row.denied_calls,
          cancelledCalls: row.cancelled_calls,
          totalDurationMs: row.total_duration_ms,
          avgDurationMs:
            row.calls > 0 ? Math.round(row.total_duration_ms / row.calls) : 0,
          p95DurationMs: percentile95(samples),
          maxDurationMs: row.max_duration_ms,
          avgQueueWaitMs:
            row.queue_wait_count > 0
              ? Math.round(row.total_queue_wait_ms / row.queue_wait_count)
              : 0,
          maxQueueWaitMs: row.max_queue_wait_ms,
          topErrorCategories: errCatsByKey.get(key) ?? [],
        };
      });

      const nonOk = (t: ToolTelemetryStats) =>
        t.errorCalls + t.timeoutCalls + t.deniedCalls + t.cancelledCalls;
      enriched.sort((a, b) => {
        switch (sortBy) {
          case "avg_duration":
            return (
              b.avgDurationMs - a.avgDurationMs ||
              b.totalDurationMs - a.totalDurationMs
            );
          case "p95_duration":
            return (
              b.p95DurationMs - a.p95DurationMs ||
              b.totalDurationMs - a.totalDurationMs
            );
          case "calls":
            return b.calls - a.calls || b.totalDurationMs - a.totalDurationMs;
          case "errors":
            return nonOk(b) - nonOk(a) || b.totalDurationMs - a.totalDurationMs;
          default:
            return b.totalDurationMs - a.totalDurationMs || b.calls - a.calls;
        }
      });

      const failureHotspots: FailureHotspot[] = qHotspots
        .all(
          userId,
          botId,
          botId,
          toolFilter,
          toolFilter,
          sinceMs,
          sinceMs,
          untilMs,
          untilMs,
          limit,
        )
        .map((r) => ({
          tool: r.tool,
          source: r.source,
          outcome: r.outcome,
          errorCategory: r.error_category,
          count: r.count,
          lastSeenAt: r.last_seen_at,
        }));

      const runTotals = qRunTotals.get(
        userId,
        botId,
        botId,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
      );
      const totalRuns = runTotals?.total_runs ?? 0;
      const runQueueSamples = qRunQueueWaits
        .all(
          userId,
          botId,
          botId,
          sinceMs,
          sinceMs,
          untilMs,
          untilMs,
          MAX_RUN_P95_SAMPLES,
        )
        .map((r) => r.queue_wait_ms)
        .sort((a, b) => a - b);
      const byStatus: Record<string, number> = {};
      for (const row of qRunStatuses.all(
        userId,
        botId,
        botId,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
      )) {
        byStatus[row.status] = row.count;
      }
      const runErrors: ErrorCategoryCount[] = qRunErrors
        .all(userId, botId, botId, sinceMs, sinceMs, untilMs, untilMs)
        .map((r) => ({ category: r.error_category, count: r.count }));

      return {
        totals: {
          totalCalls,
          okCalls: totalsRow?.ok_calls ?? 0,
          errorCalls: totalsRow?.error_calls ?? 0,
          timeoutCalls: totalsRow?.timeout_calls ?? 0,
          deniedCalls: totalsRow?.denied_calls ?? 0,
          cancelledCalls: totalsRow?.cancelled_calls ?? 0,
          totalDurationMs,
          avgDurationMs:
            totalCalls > 0 ? Math.round(totalDurationMs / totalCalls) : 0,
          maxDurationMs: totalsRow?.max_duration_ms ?? 0,
          totalQueueWaitMs: totalsRow?.total_queue_wait_ms ?? 0,
        },
        runWait: {
          totalRuns,
          queuedRuns: runTotals?.queued_runs ?? 0,
          avgQueueWaitMs:
            totalRuns > 0
              ? Math.round((runTotals?.total_queue_wait_ms ?? 0) / totalRuns)
              : 0,
          p95QueueWaitMs: percentile95(runQueueSamples),
          maxQueueWaitMs: runTotals?.max_queue_wait_ms ?? 0,
          avgDurationMs:
            (runTotals?.duration_count ?? 0) > 0
              ? Math.round(
                  (runTotals?.total_duration_ms ?? 0) /
                    (runTotals?.duration_count ?? 1),
                )
              : 0,
          maxDurationMs: runTotals?.max_duration_ms ?? 0,
          byStatus,
          topErrorCategories: runErrors,
        },
        tools: enriched.slice(0, limit),
        failureHotspots,
      };
    },

    pruneOlderThan(
      cutoffMs: number,
      opts: { batchSize?: number; maxBatches?: number } = {},
    ): { toolRows: number; runRows: number } {
      const cutoff = sanitizeNonNegInt(cutoffMs);
      const batchSize = Math.max(
        1,
        Math.min(10_000, Math.trunc(opts.batchSize ?? DEFAULT_PRUNE_BATCH)),
      );
      const maxBatches = Math.max(
        1,
        Math.min(200, Math.trunc(opts.maxBatches ?? DEFAULT_PRUNE_MAX_BATCHES)),
      );
      let toolRows = 0;
      for (let i = 0; i < maxBatches; i++) {
        const deleted = qPruneTools.run(cutoff, batchSize).changes;
        toolRows += deleted;
        if (deleted < batchSize) break;
      }
      let runRows = 0;
      for (let i = 0; i < maxBatches; i++) {
        const deleted = qPruneRuns.run(cutoff, cutoff, batchSize).changes;
        runRows += deleted;
        if (deleted < batchSize) break;
      }
      return { toolRows, runRows };
    },
  };
}

export type TelemetryRepo = ReturnType<typeof telemetryRepo>;
