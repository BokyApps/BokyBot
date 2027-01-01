/**
 * Symlink-safe Antigravity per-turn transcript usage reader & reconciliation helpers.
 *
 * Antigravity writes every completed `PLANNER_RESPONSE` model turn to:
 *   `<profileRoot>/antigravity-acp/brain/<sessionId>/.system_generated/logs/transcript.jsonl`
 * with `step_index`, `created_at`, `input_tokens` (uncached), `cache_read_tokens`,
 * and `output_tokens`.
 *
 * Reading this incrementally lets BokyBot persist token spend per completed model turn
 * during long sessions and reconcile interrupted/crashed runs on Hub restart so runs
 * never log $0 / hidden spend.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeUpstreamModelId, type Usage } from "@bokybot/protocol";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "./antigravity-paths.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

export interface TranscriptUsageDelta {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheWriteInputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export interface AntigravityTranscriptSnapshot {
  readonly maxStepIndex: number;
  readonly turns: number;
  readonly usage: TranscriptUsageDelta;
  /** Latest executed upstream model ID recorded on a completed `PLANNER_RESPONSE` turn. */
  readonly model?: string | undefined;
}

export interface ReadTranscriptUsageOptions {
  /** Only include completed turns with `step_index > afterStepIndex`. */
  readonly afterStepIndex?: number | undefined;
  /** Optional inclusive lower bound on turn `created_at` (epoch ms). */
  readonly minCreatedAtMs?: number | undefined;
  /** Optional inclusive upper bound on turn `created_at` (epoch ms). */
  readonly maxCreatedAtMs?: number | undefined;
}

const nonNegInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;

function transcriptSegments(sessionId: string): readonly string[] | undefined {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  return [
    "antigravity-acp",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  ];
}

/**
 * Parses Antigravity `transcript.jsonl` text into cumulative per-turn token totals
 * matching BokyBot's `Usage` semantics (`inputTokens` = total input including cache).
 * Tolerates truncated trailing lines written concurrently by `agy`.
 */
export function parseAntigravityTranscriptUsage(
  raw: string,
  options: ReadTranscriptUsageOptions = {},
): AntigravityTranscriptSnapshot {
  const afterStepIndex = options.afterStepIndex ?? -1;
  const minCreatedAtMs = options.minCreatedAtMs;
  const maxCreatedAtMs = options.maxCreatedAtMs;

  let maxStepIndex = afterStepIndex;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let reasoningTokens = 0;
  let model: string | undefined;
  const seenSteps = new Set<number>();

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const stepIndex =
      typeof entry.step_index === "number" &&
      Number.isInteger(entry.step_index) &&
      entry.step_index >= 0
        ? entry.step_index
        : -1;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;

    if (entry.type !== "PLANNER_RESPONSE") continue;
    const status = typeof entry.status === "string" ? entry.status : "";
    if (status && status !== "DONE") continue;
    if (stepIndex >= 0) {
      if (stepIndex <= afterStepIndex || seenSteps.has(stepIndex)) continue;
      seenSteps.add(stepIndex);
    }

    if (minCreatedAtMs !== undefined || maxCreatedAtMs !== undefined) {
      const createdRaw =
        typeof entry.created_at === "string" ? entry.created_at : "";
      const createdAtMs = createdRaw ? Date.parse(createdRaw) : Number.NaN;
      if (Number.isFinite(createdAtMs)) {
        if (minCreatedAtMs !== undefined && createdAtMs < minCreatedAtMs)
          continue;
        if (maxCreatedAtMs !== undefined && createdAtMs > maxCreatedAtMs)
          continue;
      }
    }

    const entryModel = sanitizeUpstreamModelId(entry.model);
    if (entryModel) model = entryModel;

    const uncached = nonNegInt(entry.input_tokens);
    const cacheRead = nonNegInt(entry.cache_read_tokens);
    const cacheWrite = nonNegInt(entry.cache_write_tokens);
    const out = nonNegInt(entry.output_tokens);
    const reasoning = nonNegInt(entry.reasoning_tokens);
    const totalIn = uncached + cacheRead + cacheWrite;
    if (totalIn === 0 && out === 0) continue;

    turns++;
    inputTokens += totalIn;
    outputTokens += out;
    cachedInputTokens += cacheRead;
    cacheWriteInputTokens += cacheWrite;
    reasoningTokens += reasoning;
  }

  return {
    maxStepIndex,
    turns,
    usage: {
      inputTokens,
      outputTokens,
      ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      ...(cacheWriteInputTokens > 0 ? { cacheWriteInputTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    },
    ...(model !== undefined ? { model } : {}),
  };
}

/** Async symlink-safe read of an Antigravity session's `transcript.jsonl` usage. */
export async function readAntigravityTranscriptUsage(
  home: string,
  sessionId: string,
  options: ReadTranscriptUsageOptions = {},
): Promise<AntigravityTranscriptSnapshot | null> {
  const segments = transcriptSegments(sessionId);
  if (!segments) return null;
  const root = await antigravityProfileRoot(home);
  if (!root) return null;
  const entry = await antigravityManagedPath(root, segments, "file");
  if (!entry || entry.info.size === 0 || entry.info.size > MAX_TRANSCRIPT_BYTES)
    return null;
  try {
    const raw = await readFile(entry.path, "utf8");
    return parseAntigravityTranscriptUsage(raw, options);
  } catch {
    return null;
  }
}

/** Synchronous symlink-safe read for Hub startup/orphan SQLite transaction reconciliation. */
export function readAntigravityTranscriptUsageSync(
  home: string,
  sessionId: string,
  options: ReadTranscriptUsageOptions = {},
): AntigravityTranscriptSnapshot | null {
  const segments = transcriptSegments(sessionId);
  if (!segments) return null;
  let root: string;
  try {
    root = realpathSync(home);
  } catch {
    return null;
  }
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) return null;
    current = join(current, seg);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(current);
    } catch {
      return null;
    }
    const expectFile = i === segments.length - 1;
    if (
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return null;
    }
    if (expectFile && (info.size === 0 || info.size > MAX_TRANSCRIPT_BYTES)) {
      return null;
    }
  }
  try {
    if (realpathSync(current) !== current) return null;
    const raw = readFileSync(current, "utf8");
    return parseAntigravityTranscriptUsage(raw, options);
  } catch {
    return null;
  }
}

/**
 * Merges recorded run usage with a reconciled transcript/runtime snapshot monotonically
 * so interrupted runs never regress or double-count tokens, while preserving auxiliary
 * breakdowns (`computerUse`, `approvalJudge`, `watchdog`).
 */
export function mergeMonotonicUsage(
  existing: Usage | undefined,
  incoming: Usage | undefined,
): Usage | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const inputTokens = Math.max(existing.inputTokens, incoming.inputTokens);
  const outputTokens = Math.max(existing.outputTokens, incoming.outputTokens);
  const cachedInputTokens = Math.max(
    existing.cachedInputTokens ?? 0,
    incoming.cachedInputTokens ?? 0,
  );
  const cacheWriteInputTokens = Math.max(
    existing.cacheWriteInputTokens ?? 0,
    incoming.cacheWriteInputTokens ?? 0,
  );
  const reasoningTokens = Math.max(
    existing.reasoningTokens ?? 0,
    incoming.reasoningTokens ?? 0,
  );
  const costUsd =
    existing.costUsd !== undefined || incoming.costUsd !== undefined
      ? Math.max(existing.costUsd ?? 0, incoming.costUsd ?? 0)
      : undefined;
  const computerUse = incoming.computerUse ?? existing.computerUse;
  const approvalJudge = existing.approvalJudge ?? incoming.approvalJudge;
  const watchdog = existing.watchdog ?? incoming.watchdog;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0
      ? { cachedInputTokens: Math.min(cachedInputTokens, inputTokens) }
      : {}),
    ...(cacheWriteInputTokens > 0
      ? { cacheWriteInputTokens: Math.min(cacheWriteInputTokens, inputTokens) }
      : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(computerUse ? { computerUse } : {}),
    ...(approvalJudge ? { approvalJudge } : {}),
    ...(watchdog ? { watchdog } : {}),
  };
}
