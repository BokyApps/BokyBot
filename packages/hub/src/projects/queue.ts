import type { Task, TaskId, TaskLane } from "@bokybot/protocol";
import { DEFAULT_MAX_ACTIVE_TASKS_PER_USER } from "../agent/runs/types.ts";

export const DEFAULT_MAX_CONCURRENT_TASKS = DEFAULT_MAX_ACTIVE_TASKS_PER_USER;
export const MAX_CONCURRENT_TASKS_LIMIT = 32;
export const TASK_QUEUE_AGING_STEP_MS = 60_000;
export const TASK_QUEUE_AGING_POINTS_PER_STEP = 10;
export const TASK_QUEUE_RETRY_BASE_MS = 2_000;
export const TASK_QUEUE_RETRY_MAX_MS = 30_000;

export interface TaskLaneCaps {
  /** Hub-wide maximum number of active background tasks across all bots. */
  readonly maxConcurrent: number;
  /** Dedicated slot(s) reserved for waking coordinator tasks so worker saturation never deadlocks child orchestration. */
  readonly coordinatorReserve: number;
  /** Maximum number of active non-coordinator worker tasks (`maxConcurrent - coordinatorReserve`). */
  readonly maxWorkers: number;
  /** Maximum number of active non-quick (`normal` + `long`) worker tasks so quick wins keep reserved fast-lane slots. */
  readonly maxNonQuick: number;
  /** Maximum number of active `long` worker tasks so slow long-horizon work never starves quick or normal tasks. */
  readonly maxLong: number;
  /** Dedicated fast-lane slots reserved for `quick` worker tasks (`maxWorkers - maxNonQuick`). */
  readonly quickReserve: number;
}

export interface ActiveSlotCounts {
  total: number;
  workers: number;
  coordinators: number;
  nonQuick: number;
  long: number;
}

export interface QueuedRankable {
  readonly id: TaskId;
  readonly lane?: TaskLane | undefined;
  readonly isCoordinator: boolean;
  readonly queuedAt: number;
  readonly createdAt: number;
}

const COORDINATOR_BASE_PRIORITY = 150;

const LANE_BASE_PRIORITY: Readonly<Record<TaskLane, number>> = {
  quick: 100,
  normal: 50,
  long: 0,
};

const EXPLICIT_QUICK_RE = /(?:\[(?:quick|fast)\]|quick[- ]win\b)/i;
const EXPLICIT_LONG_RE = /(?:\[long\]|\blong[- ]horizon\b)/i;
const STRONG_LONG_RE =
  /\b(?:swarm|council|dual[- ]review|committee|overhaul|refactor|benchmark|overnight|end[- ]to[- ]end|e2e|full audit|deep audit|gamut|release pipeline|github releases?|android apk|t3code|t3 thread|worktree|migration|rewrite|architecture|multi[- ]file|multi[- ]agent|parallel subagents?)\b/i;
const BUILD_FLOW_RE =
  /\b(?:build\b.*\b(?:deploy|release|merge|review|test)|plan\b.*\bbuild\b.*\breview)\b/i;
const QUICK_ACTION_RE =
  /\b(?:quick|fast[- ]lane|brief|short|check|verify|status|healthz|health check|ping|lookup|look up|list|show|read|fetch|sign in|login|log in|toggle|rename|delete|remove|clean ?up|prune|commit|push|merge|rebase|cherry[- ]pick|typo|small fix|one[- ]line|bump|restart|reload|reminder|follow[- ]up)\b/i;

const LONG_PROMPT_CHAR_THRESHOLD = 1_200;
const QUICK_PROMPT_MAX_CHARS = 600;

export function effectiveTaskLane(task: Pick<Task, "lane">): TaskLane {
  return task.lane ?? "normal";
}

export function resolveMaxConcurrentTasks(
  explicit?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
    return Math.min(MAX_CONCURRENT_TASKS_LIMIT, Math.trunc(explicit));
  }
  const raw = env.BOKY_MAX_CONCURRENT_TASKS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MAX_CONCURRENT_TASKS;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 1
    ? Math.min(MAX_CONCURRENT_TASKS_LIMIT, parsed)
    : DEFAULT_MAX_CONCURRENT_TASKS;
}

export function computeLaneCaps(
  maxConcurrent: number,
  overrides?: {
    maxLong?: number | undefined;
    quickReserve?: number | undefined;
  },
): TaskLaneCaps {
  const total = Math.max(
    1,
    Math.min(MAX_CONCURRENT_TASKS_LIMIT, Math.trunc(maxConcurrent)),
  );
  const coordinatorReserve = total >= 2 ? 1 : 0;
  const maxWorkers = total - coordinatorReserve;
  const defaultReserve =
    maxWorkers >= 5
      ? Math.max(1, Math.floor(maxWorkers / 4))
      : maxWorkers >= 3
        ? 1
        : 0;
  const rawReserve =
    overrides?.quickReserve !== undefined &&
    Number.isFinite(overrides.quickReserve)
      ? Math.trunc(overrides.quickReserve)
      : defaultReserve;
  const quickReserve = Math.max(0, Math.min(maxWorkers - 1, rawReserve));
  const maxNonQuick = Math.max(1, maxWorkers - quickReserve);
  const defaultMaxLong =
    maxWorkers <= 1
      ? 1
      : maxWorkers <= 3
        ? 1
        : Math.max(1, Math.floor(maxWorkers / 2));
  const rawMaxLong =
    overrides?.maxLong !== undefined && Number.isFinite(overrides.maxLong)
      ? Math.trunc(overrides.maxLong)
      : defaultMaxLong;
  const maxLong = Math.max(1, Math.min(maxNonQuick, rawMaxLong));
  return {
    maxConcurrent: total,
    coordinatorReserve,
    maxWorkers,
    maxNonQuick,
    maxLong,
    quickReserve,
  };
}

/**
 * Classifies a background task into a Hub-wide scheduling lane when the caller
 * did not specify an explicit `lane`.
 */
export function classifyTaskLane(input: {
  title?: string | undefined;
  prompt: string;
}): TaskLane {
  const combined = `${input.title ?? ""}\n${input.prompt}`.trim();
  if (EXPLICIT_LONG_RE.test(combined)) return "long";
  if (
    STRONG_LONG_RE.test(combined) ||
    BUILD_FLOW_RE.test(combined) ||
    input.prompt.trim().length >= LONG_PROMPT_CHAR_THRESHOLD
  ) {
    return "long";
  }
  if (EXPLICIT_QUICK_RE.test(combined)) return "quick";
  if (
    input.prompt.trim().length <= QUICK_PROMPT_MAX_CHARS &&
    QUICK_ACTION_RE.test(combined)
  ) {
    return "quick";
  }
  return "normal";
}

export function createActiveSlotCounts(): ActiveSlotCounts {
  return {
    total: 0,
    workers: 0,
    coordinators: 0,
    nonQuick: 0,
    long: 0,
  };
}

export function canLaneStart(
  lane: TaskLane,
  active: Readonly<ActiveSlotCounts>,
  caps: Readonly<TaskLaneCaps>,
  isCoordinator: boolean,
): boolean {
  if (active.total >= caps.maxConcurrent) return false;
  if (isCoordinator) return true;
  if (active.workers >= caps.maxWorkers) return false;
  if (lane === "quick") return true;
  if (active.nonQuick >= caps.maxNonQuick) return false;
  if (lane === "normal") return true;
  return active.long < caps.maxLong;
}

export function recordActiveLane(
  active: ActiveSlotCounts,
  lane: TaskLane,
  isCoordinator: boolean,
): void {
  active.total += 1;
  if (isCoordinator) {
    active.coordinators += 1;
    return;
  }
  active.workers += 1;
  if (lane !== "quick") active.nonQuick += 1;
  if (lane === "long") active.long += 1;
}

/**
 * Exact integer-scaled priority (`base * step + waitedMs * TASK_QUEUE_AGING_POINTS_PER_STEP`)
 * so `compareQueuedTasks` defines a strict weak ordering without float rounding or epsilon drift.
 */
function scaledQueuePriority(
  item: QueuedRankable,
  now: number,
  agingStepMs = TASK_QUEUE_AGING_STEP_MS,
): bigint {
  const base = BigInt(
    item.isCoordinator
      ? COORDINATOR_BASE_PRIORITY
      : LANE_BASE_PRIORITY[effectiveTaskLane(item)],
  );
  const safeNow = Number.isFinite(now) ? Math.trunc(now) : 0;
  const safeQueuedAt = Number.isFinite(item.queuedAt)
    ? Math.trunc(item.queuedAt)
    : 0;
  const waitedMs = BigInt(Math.max(0, safeNow - safeQueuedAt));
  const step = BigInt(
    Number.isFinite(agingStepMs)
      ? Math.max(1, Math.trunc(agingStepMs))
      : TASK_QUEUE_AGING_STEP_MS,
  );
  return base * step + waitedMs * BigInt(TASK_QUEUE_AGING_POINTS_PER_STEP);
}

/**
 * Effective dispatch priority with linear wait-time aging for starvation prevention:
 * - `quick` starts at 100, `normal` at 50, `long` at 0.
 * - Each `agingStepMs` (default 60s) waited adds +10 points, so a `normal` task
 *   waiting 5m catches fresh `quick` tasks and a `long` task waiting 5m/10m catches
 *   fresh `normal`/`quick` tasks while still respecting lane slot caps.
 */
export function effectiveQueuePriority(
  item: QueuedRankable,
  now: number,
  agingStepMs = TASK_QUEUE_AGING_STEP_MS,
): number {
  const base = item.isCoordinator
    ? COORDINATOR_BASE_PRIORITY
    : LANE_BASE_PRIORITY[effectiveTaskLane(item)];
  const waitedMs = Math.max(0, now - item.queuedAt);
  const step = Math.max(1, agingStepMs);
  return base + (waitedMs / step) * TASK_QUEUE_AGING_POINTS_PER_STEP;
}

export function compareQueuedTasks(
  a: QueuedRankable,
  b: QueuedRankable,
  now: number,
  agingStepMs = TASK_QUEUE_AGING_STEP_MS,
): number {
  const prioA = scaledQueuePriority(a, now, agingStepMs);
  const prioB = scaledQueuePriority(b, now, agingStepMs);
  if (prioA !== prioB) return prioB > prioA ? 1 : -1;
  if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function rankQueuedTasks<T extends QueuedRankable>(
  items: readonly T[],
  now: number,
  agingStepMs = TASK_QUEUE_AGING_STEP_MS,
): T[] {
  return [...items].sort((a, b) => compareQueuedTasks(a, b, now, agingStepMs));
}

export function queuePositions(
  items: readonly QueuedRankable[],
  now: number,
  agingStepMs = TASK_QUEUE_AGING_STEP_MS,
): Map<TaskId, number> {
  const ranked = rankQueuedTasks(items, now, agingStepMs);
  const map = new Map<TaskId, number>();
  for (let i = 0; i < ranked.length; i++) {
    const item = ranked[i];
    if (item) map.set(item.id, i + 1);
  }
  return map;
}

export function pickNextDispatchable<T extends QueuedRankable>(
  items: readonly T[],
  active: Readonly<ActiveSlotCounts>,
  caps: Readonly<TaskLaneCaps>,
  now: number,
  opts?: {
    agingStepMs?: number | undefined;
    isBlocked?: ((item: T) => boolean) | undefined;
  },
): T | undefined {
  if (active.total >= caps.maxConcurrent) return undefined;
  const ranked = rankQueuedTasks(
    items,
    now,
    opts?.agingStepMs ?? TASK_QUEUE_AGING_STEP_MS,
  );
  for (const item of ranked) {
    if (opts?.isBlocked?.(item)) continue;
    if (
      canLaneStart(effectiveTaskLane(item), active, caps, item.isCoordinator)
    ) {
      return item;
    }
  }
  return undefined;
}

export function queueRetryBackoffMs(attempt: number): number {
  return Math.min(
    TASK_QUEUE_RETRY_BASE_MS * 2 ** Math.min(Math.max(0, attempt), 10),
    TASK_QUEUE_RETRY_MAX_MS,
  );
}
