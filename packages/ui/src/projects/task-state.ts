import {
  type BotBrain,
  type HarnessId,
  normalizeBrain,
  type RunStatus,
  type Task,
  type TaskLane,
} from "@bokybot/protocol";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import {
  type BrainSourceProvider,
  providerSource,
} from "../chat/brain-label.ts";

/**
 * True when a working task is waiting in the Hub-wide durable dispatch queue
 * (as opposed to actively running or scheduled for a future time).
 */
export function isQueuedTask(task: Task, latestRunStatus?: RunStatus): boolean {
  return (
    task.state === "working" &&
    task.queuedAt !== undefined &&
    latestRunStatus !== "running" &&
    latestRunStatus !== "awaiting_approval"
  );
}

export function taskLaneLabel(lane?: TaskLane): string | undefined {
  if (lane === "quick") return "Quick";
  if (lane === "long") return "Long";
  return undefined;
}

/**
 * Compact display label for a per-task brain override or active Backup Brain
 * (never leaks raw credentials or URLs; names provider only when known).
 */
export function taskBrainLabel(
  brain: BotBrain | undefined,
  providers?: readonly BrainSourceProvider[],
): string | undefined {
  if (!brain) return undefined;
  const norm = normalizeBrain(brain);
  if (norm.kind === "harness" || norm.kind === "runtime") {
    const harnessName =
      HARNESS_NAMES[norm.runtimeId as HarnessId] ?? norm.runtimeId;
    if (norm.model) {
      const modelPart = norm.reasoning
        ? `${norm.model}:${norm.reasoning}`
        : norm.model;
      return `${modelPart} · ${harnessName}`;
    }
    return norm.reasoning ? `${harnessName}:${norm.reasoning}` : harnessName;
  }
  const provider = norm.providerId
    ? providers?.find((p) => p.id === norm.providerId)
    : undefined;
  const source = provider ? providerSource(provider) : undefined;
  if (!norm.model) {
    return source ?? "API brain";
  }
  const modelPart = norm.reasoning
    ? `${norm.model}:${norm.reasoning}`
    : norm.model;
  return source ? `${modelPart} · ${source}` : modelPart;
}

/**
 * Matches the Hub scheduler invariant (`packages/hub/src/projects/repo.ts` + `service.ts`):
 * a pending scheduled task is in `working` state with `scheduledAt` set and has not started
 * running yet (`lastRunId === undefined`, `lastRunStatus === undefined`, not queued, and no live run).
 */
export function isPendingScheduledTask(
  task: Task,
  latestRunStatus?: RunStatus,
): boolean {
  return (
    task.state === "working" &&
    task.scheduledAt !== undefined &&
    task.queuedAt === undefined &&
    task.lastRunId === undefined &&
    task.lastRunStatus === undefined &&
    latestRunStatus === undefined
  );
}

/**
 * Orders pending scheduled tasks soonest `scheduledAt` first, then `createdAt`, then `id`.
 */
export function compareScheduled(a: Task, b: Task): number {
  return (
    (a.scheduledAt ?? 0) - (b.scheduledAt ?? 0) ||
    a.createdAt - b.createdAt ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export const SCHEDULED_OVERDUE_GRACE_MS = 2 * 60_000;

export function isOverdueScheduled(ts: number, now: number): boolean {
  return Number.isFinite(ts) && now - ts > SCHEDULED_OVERDUE_GRACE_MS;
}

export interface FormatScheduledTimeOptions {
  now?: number | undefined;
  compact?: boolean | undefined;
}

/**
 * Formats a scheduled timestamp consistently across the task list and thread pane.
 *
 * When `compact` is true and `now` is provided:
 * - Recently due timestamps (`ts <= now` within `SCHEDULED_OVERDUE_GRACE_MS`) format as `"Starting soon"`.
 * - Overdue timestamps past the grace window format as `"Overdue · <time>"` so blocked/skipped tasks never stall on `"Starting soon"`.
 * - Same-year timestamps omit the year (e.g. `20 Jan, 09:00`) so narrow viewports do not clip.
 * - Different-year timestamps include the year (e.g. `20 Jan 2027, 09:00`).
 */
export function formatScheduledTime(
  ts: number,
  options?: FormatScheduledTimeOptions,
): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "an unreadable time";

  const now = options?.now;
  const compact = options?.compact === true && now !== undefined;
  if (compact && ts <= now && !isOverdueScheduled(ts, now)) {
    return "Starting soon";
  }

  const nowDate = now !== undefined ? new Date(now) : undefined;
  const omitYear =
    compact &&
    nowDate !== undefined &&
    !Number.isNaN(nowDate.getTime()) &&
    date.getFullYear() === nowDate.getFullYear();

  let formatted: string;
  try {
    formatted = new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "short",
      ...(omitYear ? {} : { year: "numeric" }),
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    formatted = `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }

  if (compact && isOverdueScheduled(ts, now)) {
    return `Overdue · ${formatted}`;
  }
  return formatted;
}
