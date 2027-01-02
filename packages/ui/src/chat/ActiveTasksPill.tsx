/**
 * Compact live indicator right above the chat composer whenever the currently viewed
 * bot has active background tasks owned by the signed-in user.
 *
 * - Hovering on desktop (with a seamless hover-bridge + short close delay) or tapping on
 *   mobile/keyboard expands a popover listing each active task with its shared live
 *   `TaskProgressBar` (updated in real time via SSE store state, zero extra polling).
 * - Clicking any task jumps straight to that exact task in the Tasks screen.
 * - Pure HTML/CSS controls (zero `<svg>` tags) so the chat XSS corpus invariant stays clean.
 */
import type {
  Approval,
  Bot,
  BrowserHelp,
  DesktopHelp,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  TaskId,
  TaskProgressLiveState,
  UserId,
} from "@bokybot/protocol";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { TaskAgentsBadge } from "../projects/TaskAgentsSummary.tsx";
import {
  type DisplayTaskProgress,
  deriveDisplayTaskProgress,
  TaskProgressBar,
} from "../projects/TaskProgressBar.tsx";
import {
  isPendingScheduledTask,
  isQueuedTask,
} from "../projects/task-state.ts";
import {
  type ProgressBarTone,
  ProgressLiveDot,
} from "../shared/ProgressBarTrack.tsx";
import { visible } from "../shared/text.ts";

export const ACTIVE_TASKS_HOVER_CLOSE_DELAY_MS = 140;
const TOUCH_MOUSE_GUARD_MS = 600;

const TASK_ROW_BUTTON_CLASS = [
  "flex min-h-11 w-full min-w-0 flex-col gap-1 rounded-[8px]",
  "border border-transparent px-2.5 py-2 text-start transition-colors",
  "hover:border-border/80 hover:bg-surface-2",
  "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
  "active:scale-[0.99] motion-reduce:transition-none md:min-h-0",
].join(" ");

const PILL_BUTTON_BASE_CLASS = [
  "inline-flex min-h-11 max-w-full items-center gap-2 rounded-full border",
  "px-3 py-1 text-xs font-medium transition-colors",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
  "active:scale-[0.98] motion-reduce:transition-none md:min-h-7 md:px-2.5",
].join(" ");

const PILL_CHEVRON_BASE_CLASS = [
  "ms-0.5 inline-block size-1.5 shrink-0 border-e-[1.5px] border-b-[1.5px]",
  "border-current text-muted transition-transform duration-150 motion-reduce:transition-none",
].join(" ");

export interface ActiveBotTaskItem {
  readonly task: Task;
  readonly latestRun: Run | undefined;
  readonly needsApproval: boolean;
  readonly needsPerson: boolean;
  readonly display: DisplayTaskProgress;
}

export interface SelectActiveBotTasksParams {
  readonly tasks: readonly Task[];
  readonly botId: Bot["id"] | undefined;
  readonly currentUserId: UserId | undefined;
  readonly runs?: Readonly<Record<string, Run>> | undefined;
  readonly runIdsByConv?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly approvals?:
    | readonly Approval[]
    | Readonly<Record<string, Approval>>
    | undefined;
  readonly secretRequests?:
    | readonly SecretRequest[]
    | Readonly<Record<string, SecretRequest>>
    | undefined;
  readonly browserHelps?:
    | readonly BrowserHelp[]
    | Readonly<Record<string, BrowserHelp>>
    | undefined;
  readonly desktopHelps?:
    | readonly DesktopHelp[]
    | Readonly<Record<string, DesktopHelp>>
    | undefined;
  readonly quarantines?:
    | readonly SecretQuarantine[]
    | Readonly<Record<string, SecretQuarantine>>
    | undefined;
  readonly now: number;
}

function toList<T>(
  input: readonly T[] | Readonly<Record<string, T>> | undefined,
): readonly T[] {
  if (!input) return [];
  return Array.isArray(input) ? input : Object.values(input);
}

function priorityTier(item: ActiveBotTaskItem): number {
  if (item.display.stalled) return 0;
  switch (item.display.liveState) {
    case "failed":
    case "not_completed":
    case "waiting_approval":
    case "waiting_person":
    case "stalled":
      return 0;
    case "running":
      return 1;
    case "queued":
      return 2;
    default:
      return 3;
  }
}

export type SelectActiveTasksByBotParams = Omit<
  SelectActiveBotTasksParams,
  "botId"
>;

export interface BotActiveTaskBadge {
  readonly count: number;
  readonly needsAttention: boolean;
  readonly topTaskId: TaskId;
}

function compareActiveBotTaskItems(
  a: ActiveBotTaskItem,
  b: ActiveBotTaskItem,
): number {
  const tierDiff = priorityTier(a) - priorityTier(b);
  if (tierDiff !== 0) return tierDiff;
  if (
    priorityTier(a) === 2 &&
    isQueuedTask(a.task, a.latestRun?.status) &&
    isQueuedTask(b.task, b.latestRun?.status)
  ) {
    const posDiff =
      (a.task.queuePosition ?? Number.MAX_SAFE_INTEGER) -
      (b.task.queuePosition ?? Number.MAX_SAFE_INTEGER);
    if (posDiff !== 0) return posDiff;
    const queuedDiff =
      (a.task.queuedAt ?? a.task.createdAt) -
      (b.task.queuedAt ?? b.task.createdAt);
    if (queuedDiff !== 0) return queuedDiff;
  }
  return (
    b.task.updatedAt - a.task.updatedAt ||
    (a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0)
  );
}

/**
 * Selects active/working background tasks for every bot in one pass, strictly scoped
 * to `currentUserId` (fail-closed multi-user isolation) and excluding settled and
 * far-future pending scheduled tasks. Powers both the chatbox active-tasks pill and
 * the sidebar avatar count badges so their counts never disagree.
 */
export function selectActiveTasksByBot({
  tasks,
  currentUserId,
  runs = {},
  runIdsByConv = {},
  approvals,
  secretRequests,
  browserHelps,
  desktopHelps,
  quarantines,
  now,
}: SelectActiveTasksByBotParams): Readonly<
  Record<string, ActiveBotTaskItem[]>
> {
  if (!currentUserId || tasks.length === 0) return {};

  const approvalConvs = new Set<string>();
  const personConvs = new Set<string>();

  for (const approval of toList(approvals)) {
    if (
      approval.status === "pending" &&
      !(
        approval.deciderId !== undefined &&
        approval.deciderId !== approval.userId
      )
    ) {
      approvalConvs.add(approval.conversationId);
    }
  }
  for (const request of toList(secretRequests)) {
    if (request.status === "pending") {
      personConvs.add(request.conversationId);
    }
  }
  for (const help of toList(browserHelps)) {
    if (
      (help.status === "waiting" || help.status === "watching") &&
      help.expiresAt > now
    ) {
      personConvs.add(help.conversationId);
    }
  }
  for (const help of toList(desktopHelps)) {
    if (help.status === "waiting" && help.expiresAt > now) {
      personConvs.add(help.conversationId);
    }
  }
  for (const quarantine of toList(quarantines)) {
    if (quarantine.status !== "pending" || quarantine.expiresAt <= now) {
      continue;
    }
    const run =
      quarantine.runId && Object.hasOwn(runs, quarantine.runId)
        ? runs[quarantine.runId]
        : undefined;
    if (run) {
      personConvs.add(run.conversationId);
    }
  }

  const byBot: Record<string, ActiveBotTaskItem[]> = {};
  for (const task of tasks) {
    if (task.userId !== currentUserId) continue;
    if (task.state !== "working") continue;

    const convRunId = runIdsByConv[task.conversationId]?.at(-1);
    const latestRun =
      convRunId !== undefined && Object.hasOwn(runs, convRunId)
        ? runs[convRunId]
        : task.lastRunId !== undefined && Object.hasOwn(runs, task.lastRunId)
          ? runs[task.lastRunId]
          : undefined;

    const needsApproval = approvalConvs.has(task.conversationId);
    const needsPerson = personConvs.has(task.conversationId);
    const hasAttention =
      needsApproval ||
      needsPerson ||
      latestRun?.status === "awaiting_approval" ||
      task.lastRunStatus === "awaiting_approval";

    if (!hasAttention && isPendingScheduledTask(task, latestRun?.status)) {
      continue;
    }

    const display = deriveDisplayTaskProgress({
      task,
      latestRun,
      needsApproval,
      needsPerson,
      now,
    });

    if (!hasAttention && display.liveState === "scheduled") {
      continue;
    }

    const list = byBot[task.botId] ?? [];
    list.push({
      task,
      latestRun,
      needsApproval,
      needsPerson,
      display,
    });
    byBot[task.botId] = list;
  }

  for (const list of Object.values(byBot)) {
    list.sort(compareActiveBotTaskItems);
  }

  return byBot;
}

/**
 * Selects active/working background tasks for the currently open bot, strictly scoped
 * to `currentUserId` (fail-closed multi-user isolation) and excluding settled and
 * far-future pending scheduled tasks.
 */
export function selectActiveBotTasks({
  botId,
  ...rest
}: SelectActiveBotTasksParams): ActiveBotTaskItem[] {
  if (!botId) return [];
  const byBot = selectActiveTasksByBot(rest);
  return byBot[botId] ?? [];
}

/**
 * Derives compact per-bot sidebar badge metadata from `selectActiveTasksByBot` so
 * every sidebar avatar icon stays in exact lockstep with the chatbox active-tasks pill.
 */
export function summarizeBotTaskBadges(
  byBot: Readonly<Record<string, readonly ActiveBotTaskItem[]>>,
): Readonly<Record<string, BotActiveTaskBadge>> {
  const badges: Record<string, BotActiveTaskBadge> = {};
  for (const [botId, items] of Object.entries(byBot)) {
    const first = items[0];
    if (!first) continue;
    const summary = summarizeActiveTasksPill(items);
    badges[botId] = {
      count: summary.total,
      needsAttention: summary.needsAttention,
      topTaskId: first.task.id,
    };
  }
  return badges;
}

/** Formats the numeric count shown in the top-left avatar badge (caps huge counts at `99+`). */
export function formatBotTaskBadgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** Accessible label and tooltip for a bot's sidebar running-tasks badge. */
export function botTaskBadgeLabel(
  botName: string,
  badge: Pick<BotActiveTaskBadge, "count" | "needsAttention">,
): string {
  const noun = badge.count === 1 ? "running task" : "running tasks";
  const attention = badge.needsAttention ? " (needs attention)" : "";
  const trimmedName = visible(botName).trim();
  const scope = trimmedName ? ` for ${trimmedName}` : "";
  return `${badge.count} ${noun}${scope}${attention} — view active tasks`;
}

export type ActiveTaskHealth = "running" | "idle" | "problem";
export type ActiveTaskDotTone = Extract<
  ProgressBarTone,
  "ok" | "warning" | "danger"
>;

/**
 * Maps one task's live state onto the 3-color live health model shared by the
 * composer pill and every row inside its popover:
 * - `"problem"` (red / `"danger"`): failed, stalled, or not completed
 * - `"idle"` (yellow-amber / `"warning"`): idle, queued, waiting on check-in /
 *   approval / user input, scheduled, or cancelled
 * - `"running"` (green / `"ok"`): actively running full steam ahead
 */
export function classifyTaskHealth(
  liveState: TaskProgressLiveState,
  stalled = false,
): ActiveTaskHealth {
  if (stalled) return "problem";
  switch (liveState) {
    case "failed":
    case "stalled":
    case "not_completed":
      return "problem";
    case "running":
      return "running";
    case "idle":
    case "queued":
    case "waiting_checkin":
    case "waiting_approval":
    case "waiting_person":
    case "scheduled":
    case "cancelled":
    case "completed":
      return "idle";
  }
}

export function dotToneForTaskHealth(
  health: ActiveTaskHealth,
): ActiveTaskDotTone {
  switch (health) {
    case "problem":
      return "danger";
    case "idle":
      return "warning";
    case "running":
      return "ok";
  }
}

export function activeTaskItemHealth(
  item: ActiveBotTaskItem,
): ActiveTaskHealth {
  return classifyTaskHealth(item.display.liveState, item.display.stalled);
}

export interface ActiveTasksPillSummary {
  readonly total: number;
  readonly approvalCount: number;
  readonly personCount: number;
  readonly stalledCount: number;
  readonly failedCount: number;
  readonly problemCount: number;
  readonly idleCount: number;
  readonly runningCount: number;
  readonly needsAttention: boolean;
  readonly health: ActiveTaskHealth;
  readonly tone: ActiveTaskDotTone;
  readonly pulsing: boolean;
  readonly label: string;
  readonly statusLabel: string;
  readonly ariaLabel: string;
}

export function summarizeActiveTasksPill(
  items: readonly ActiveBotTaskItem[],
): ActiveTasksPillSummary {
  const total = items.length;
  let approvalCount = 0;
  let personCount = 0;
  let stalledCount = 0;
  let failedCount = 0;
  let problemCount = 0;
  let idleCount = 0;
  let runningCount = 0;

  for (const item of items) {
    const itemHealth = activeTaskItemHealth(item);
    if (itemHealth === "problem") {
      problemCount++;
    } else if (itemHealth === "running") {
      runningCount++;
    } else {
      idleCount++;
    }

    if (item.display.liveState === "waiting_approval") {
      approvalCount++;
    } else if (item.display.liveState === "waiting_person") {
      personCount++;
    } else if (item.display.liveState === "stalled" || item.display.stalled) {
      stalledCount++;
    } else if (
      item.display.liveState === "failed" ||
      item.display.liveState === "not_completed"
    ) {
      failedCount++;
    }
  }

  // Strict precedence: red (problem) > yellow (idle/waiting) > green (all running).
  const health: ActiveTaskHealth =
    problemCount > 0
      ? "problem"
      : total > 0 && runningCount === total
        ? "running"
        : "idle";
  const tone = dotToneForTaskHealth(health);
  const pulsing = health === "running";
  const needsAttention =
    approvalCount + personCount + stalledCount + failedCount > 0;
  const noun = total === 1 ? "task" : "tasks";

  let label: string;
  if (failedCount > 0) {
    label =
      total === 1
        ? "1 task · failed"
        : `${total} tasks · ${failedCount} failed`;
  } else if (approvalCount > 0) {
    label =
      total === 1
        ? "1 task · needs approval"
        : `${total} tasks · ${approvalCount} ${approvalCount === 1 ? "needs" : "need"} approval`;
  } else if (personCount > 0) {
    label =
      total === 1
        ? "1 task · waiting on you"
        : `${total} tasks · ${personCount} waiting on you`;
  } else if (stalledCount > 0) {
    label =
      total === 1
        ? "1 task · stalled"
        : `${total} tasks · ${stalledCount} stalled`;
  } else {
    label = `${total} ${noun} running`;
  }

  const statusLabel =
    health === "problem"
      ? "problem detected"
      : health === "running"
        ? total === 1
          ? "actively running"
          : "all actively running"
        : runningCount > 0
          ? "some idle or waiting"
          : "idle or waiting";

  return {
    total,
    approvalCount,
    personCount,
    stalledCount,
    failedCount,
    problemCount,
    idleCount,
    runningCount,
    needsAttention,
    health,
    tone,
    pulsing,
    label,
    statusLabel,
    ariaLabel: `${label} — ${statusLabel}`,
  };
}

function pillSurfaceClass(summary: ActiveTasksPillSummary): string {
  if (summary.health === "problem") {
    return "border-danger/50 bg-danger/10 text-fg hover:border-danger/70 hover:bg-danger/15";
  }
  if (summary.needsAttention) {
    return "border-warning/50 bg-warning/10 text-fg hover:border-warning/70 hover:bg-warning/15";
  }
  if (summary.health === "idle") {
    return "border-border bg-surface-2/85 text-fg hover:border-warning/50 hover:bg-surface-2";
  }
  return "border-border bg-surface-2/85 text-fg hover:border-ok/45 hover:bg-surface-2";
}

function rowBadge(
  liveState: TaskProgressLiveState,
  task: Task,
  stalled = false,
): { text: string; className: string } | undefined {
  if (stalled || liveState === "stalled") {
    return {
      text: "Stalled",
      className: "bg-danger/15 text-danger",
    };
  }
  switch (liveState) {
    case "failed":
      return {
        text: "Failed",
        className: "bg-danger/15 text-danger",
      };
    case "not_completed":
      return {
        text: "Not completed",
        className: "bg-danger/15 text-danger",
      };
    case "waiting_approval":
      return {
        text: "Needs approval",
        className: "bg-warning/15 text-warning",
      };
    case "waiting_person":
      return {
        text: "Waiting on you",
        className: "bg-warning/15 text-warning",
      };
    case "queued":
      return {
        text:
          task.queuePosition !== undefined
            ? `Queued #${task.queuePosition}`
            : "Queued",
        className: "bg-warning/15 text-warning",
      };
    case "waiting_checkin":
      return {
        text: "Check-in",
        className: "bg-warning/15 text-warning",
      };
    case "scheduled":
      return {
        text: "Scheduled",
        className: "bg-warning/15 text-warning",
      };
    case "idle":
      return {
        text: "Idle",
        className: "bg-warning/15 text-warning",
      };
    case "cancelled":
      return {
        text: "Cancelled",
        className: "bg-warning/15 text-warning",
      };
    default:
      return undefined;
  }
}

export type SidebarTasksPopoverPlacement = "right" | "left" | "bottom" | "top";

export interface RectLike {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SidebarTasksPopoverPosition {
  readonly top: number;
  readonly left: number;
  readonly placement: SidebarTasksPopoverPlacement;
}

const POPOVER_VIEWPORT_MARGIN = 10;
const POPOVER_ANCHOR_GAP = 8;
const POPOVER_MAX_WIDTH_PX = 352;
const POPOVER_FALLBACK_HEIGHT_PX = 240;

const ZERO_RECT: RectLike = {
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
};

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function clampCoord(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes viewport-clamped `position: fixed` coordinates for the sidebar bot-avatar
 * tasks popover across expanded desktop sidebar, compact-height desktop sidebar,
 * collapsed desktop icon rail, RTL desktop, and mobile chats list/drawer.
 *
 * - On desktop layouts (where horizontal space exists beside the sidebar/rail), places
 *   the popover beside the sidebar column so every bot avatar and badge stays uncovered.
 * - On mobile / full-width chats lists, places the popover below the badge and flips
 *   above when closer to the bottom edge.
 */
export function computeSidebarTasksPopoverPosition({
  badgeRect,
  rowRect,
  popoverWidth,
  popoverHeight,
  viewportWidth,
  viewportHeight,
  margin = POPOVER_VIEWPORT_MARGIN,
  gap = POPOVER_ANCHOR_GAP,
}: {
  readonly badgeRect: RectLike;
  readonly rowRect: RectLike;
  readonly popoverWidth: number;
  readonly popoverHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly margin?: number | undefined;
  readonly gap?: number | undefined;
}): SidebarTasksPopoverPosition {
  const safeWidth = Math.min(
    popoverWidth,
    Math.max(0, viewportWidth - margin * 2),
  );
  const safeHeight = Math.min(
    popoverHeight,
    Math.max(0, viewportHeight - margin * 2),
  );
  const maxLeft = Math.max(margin, viewportWidth - safeWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - safeHeight - margin);

  const availableRight = viewportWidth - rowRect.right - gap - margin;
  const availableLeft = rowRect.left - gap - margin;

  if (rowRect.width > 0 && availableRight >= safeWidth) {
    return {
      placement: "right",
      left: clampCoord(rowRect.right + gap, margin, maxLeft),
      top: clampCoord(badgeRect.top, margin, maxTop),
    };
  }
  if (rowRect.width > 0 && availableLeft >= safeWidth) {
    return {
      placement: "left",
      left: clampCoord(rowRect.left - gap - safeWidth, margin, maxLeft),
      top: clampCoord(badgeRect.top, margin, maxTop),
    };
  }

  const availableBelow = viewportHeight - badgeRect.bottom - gap - margin;
  const availableAbove = badgeRect.top - gap - margin;
  if (availableBelow >= safeHeight || availableBelow >= availableAbove) {
    return {
      placement: "bottom",
      left: clampCoord(badgeRect.left, margin, maxLeft),
      top: clampCoord(badgeRect.bottom + gap, margin, maxTop),
    };
  }

  return {
    placement: "top",
    left: clampCoord(badgeRect.left, margin, maxLeft),
    top: clampCoord(badgeRect.top - gap - safeHeight, margin, maxTop),
  };
}

export function handleActiveTasksListKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
): void {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }
  const buttons = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[data-active-task-row="true"]',
    ),
  ];
  if (buttons.length === 0) return;
  event.preventDefault();
  if (event.key === "Home") {
    buttons[0]?.focus();
    return;
  }
  if (event.key === "End") {
    buttons[buttons.length - 1]?.focus();
    return;
  }
  const currentIndex = buttons.indexOf(
    document.activeElement as HTMLButtonElement,
  );
  const nextIndex =
    event.key === "ArrowDown"
      ? (currentIndex + 1) % buttons.length
      : (currentIndex - 1 + buttons.length) % buttons.length;
  buttons[nextIndex]?.focus();
}

export interface ActiveTasksPopoverPanelProps {
  readonly items: readonly ActiveBotTaskItem[];
  readonly botName?: string | undefined;
  readonly onSelectTask: (taskId: TaskId) => void;
  readonly clock?: (() => number) | undefined;
  readonly placement?: SidebarTasksPopoverPlacement | undefined;
}

/**
 * Shared compact active-tasks popover body used by both the chatbox `ActiveTasksPill`
 * and the sidebar bot-avatar task count badge so task rows, progress bars, status
 * badges, and click actions stay 100% identical.
 */
export function ActiveTasksPopoverPanel({
  items,
  botName,
  onSelectTask,
  clock,
  placement,
}: ActiveTasksPopoverPanelProps) {
  const trimmedBotName = botName ? visible(botName).trim() : "";

  return (
    <div
      data-testid="active-tasks-popover"
      data-placement={placement}
      className="active-tasks-popover flex flex-col rounded-card border border-border bg-surface p-1.5 shadow-lg"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-2 pt-1 pb-1.5">
        {trimmedBotName ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              dir="auto"
              title={trimmedBotName}
              className="min-w-0 truncate text-[11px] font-semibold tracking-wide text-fg [unicode-bidi:isolate]"
            >
              {trimmedBotName}
            </span>
            <span
              aria-hidden="true"
              className="shrink-0 text-[11px] text-muted"
            >
              ·
            </span>
            <span className="shrink-0 text-[11px] font-semibold tracking-wide text-muted uppercase">
              Background tasks
            </span>
          </div>
        ) : (
          <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">
            Background tasks
          </span>
        )}
        <span className="shrink-0 text-[11px] font-medium text-muted tabular-nums">
          {items.length} active
        </span>
      </div>
      <ul
        aria-label="Running background tasks"
        className="mt-1 flex max-h-[min(18rem,45dvh)] flex-col gap-1 overflow-y-auto overscroll-contain"
      >
        {items.map((item) => {
          const title = visible(item.task.title);
          const rowHealth = activeTaskItemHealth(item);
          const rowTone = dotToneForTaskHealth(rowHealth);
          const rowPulsing = rowHealth === "running";
          const badge = rowBadge(
            item.display.liveState,
            item.task,
            item.display.stalled,
          );
          const progressText =
            item.display.mode === "determinate" && item.display.percent !== null
              ? `${item.display.percent}%`
              : item.display.detail;
          const rowAriaLabel = [
            title,
            badge?.text ?? item.display.headline,
            progressText,
            "Open in Tasks",
          ]
            .filter(Boolean)
            .join(", ");

          return (
            <li key={item.task.id}>
              <button
                type="button"
                data-active-task-row="true"
                data-testid={`active-task-row-${item.task.id}`}
                data-health={rowHealth}
                data-tone={rowTone}
                aria-label={rowAriaLabel}
                onClick={() => onSelectTask(item.task.id)}
                className={TASK_ROW_BUTTON_CLASS}
              >
                <div className="flex w-full min-w-0 items-center gap-2">
                  <ProgressLiveDot
                    tone={rowTone}
                    pulsing={rowPulsing}
                    size="sm"
                    testId={`active-task-row-dot-${item.task.id}`}
                  />
                  <span
                    dir="auto"
                    title={title}
                    className="min-w-0 flex-1 truncate text-xs font-medium text-fg [unicode-bidi:isolate]"
                  >
                    {title}
                  </span>
                  {badge ? (
                    <span
                      className={`shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${badge.className}`}
                    >
                      {badge.text}
                    </span>
                  ) : null}
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-xs leading-none text-muted rtl:rotate-180"
                  >
                    ›
                  </span>
                </div>
                <TaskProgressBar
                  task={item.task}
                  latestRun={item.latestRun}
                  needsApproval={item.needsApproval}
                  needsPerson={item.needsPerson}
                  variant="compact"
                  decorative
                  clock={clock}
                />
                {item.task.agents && item.task.agents.totalCount > 0 ? (
                  <div className="flex w-full min-w-0 items-center pt-0.5">
                    <TaskAgentsBadge
                      agents={item.task.agents}
                      taskId={item.task.id}
                      showModels
                      compact
                    />
                  </div>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export interface SidebarActiveTasksPopoverProps {
  readonly id: string;
  readonly botId: Bot["id"];
  readonly botName: string;
  readonly items: readonly ActiveBotTaskItem[];
  readonly getAnchorEl: () => HTMLButtonElement | null;
  readonly layoutKey?: string | undefined;
  readonly onClose: () => void;
  readonly onOpenTask?: ((taskId: TaskId) => void) | undefined;
  readonly clock?: (() => number) | undefined;
}

/**
 * Portal-rendered, viewport-clamped active-tasks popover anchored to a sidebar bot
 * avatar's top-left running-tasks badge. Never clipped by sidebar scroll containers
 * or collapsed icon-rail boundaries.
 */
export function SidebarActiveTasksPopover({
  id,
  botId,
  botName,
  items,
  getAnchorEl,
  layoutKey,
  onClose,
  onOpenTask,
  clock,
}: SidebarActiveTasksPopoverProps) {
  const popoverRef = useRef<HTMLElement>(null);

  const measurePosition = useCallback((): SidebarTasksPopoverPosition => {
    if (typeof window === "undefined") {
      return {
        top: POPOVER_VIEWPORT_MARGIN,
        left: POPOVER_VIEWPORT_MARGIN,
        placement: "bottom",
      };
    }
    const anchorEl = getAnchorEl();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const fallbackWidth = Math.min(
      POPOVER_MAX_WIDTH_PX,
      Math.max(0, vw - POPOVER_VIEWPORT_MARGIN * 2),
    );
    const popoverRect = popoverRef.current?.getBoundingClientRect();
    const popoverWidth =
      popoverRect && popoverRect.width > 0 ? popoverRect.width : fallbackWidth;
    const popoverHeight =
      popoverRect && popoverRect.height > 0
        ? popoverRect.height
        : POPOVER_FALLBACK_HEIGHT_PX;
    const badgeRect = anchorEl?.getBoundingClientRect() ?? ZERO_RECT;
    const containerEl =
      anchorEl?.closest("aside") ??
      anchorEl?.closest("[data-bot-row]") ??
      anchorEl;
    const rowRect = containerEl?.getBoundingClientRect() ?? badgeRect;

    return computeSidebarTasksPopoverPosition({
      badgeRect,
      rowRect,
      popoverWidth,
      popoverHeight,
      viewportWidth: vw,
      viewportHeight: vh,
    });
  }, [getAnchorEl]);

  const [position, setPosition] =
    useState<SidebarTasksPopoverPosition>(measurePosition);

  const syncPosition = useCallback(() => {
    const next = measurePosition();
    setPosition((prev) =>
      prev.top === next.top &&
      prev.left === next.left &&
      prev.placement === next.placement
        ? prev
        : next,
    );
  }, [measurePosition]);

  useIsomorphicLayoutEffect(() => {
    void botId;
    void items.length;
    void layoutKey;
    syncPosition();
  }, [botId, items.length, layoutKey, syncPosition]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const onResize = () => syncPosition();
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      const anchorEl = getAnchorEl();
      const scrollParent = anchorEl?.closest(".overflow-y-auto");
      if (anchorEl && scrollParent) {
        const badgeRect = anchorEl.getBoundingClientRect();
        const scrollRect = scrollParent.getBoundingClientRect();
        if (
          scrollRect.height > 0 &&
          (badgeRect.bottom < scrollRect.top ||
            badgeRect.top > scrollRect.bottom)
        ) {
          onClose();
          return;
        }
      }
      syncPosition();
    };

    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && popoverRef.current) {
      observer = new ResizeObserver(() => syncPosition());
      observer.observe(popoverRef.current);
      const asideEl = getAnchorEl()?.closest("aside");
      if (asideEl) observer.observe(asideEl);
    }

    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      observer?.disconnect();
    };
  }, [getAnchorEl, onClose, syncPosition]);

  useEffect(() => {
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest("[data-bot-task-badge]")
      ) {
        return;
      }
      onClose();
    };

    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const anchorEl = getAnchorEl();
      const activeEl = document.activeElement;
      const shouldRestoreFocus =
        activeEl !== null &&
        (Boolean(popoverRef.current?.contains(activeEl)) ||
          activeEl === anchorEl);
      onClose();
      if (shouldRestoreFocus) {
        anchorEl?.focus();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [getAnchorEl, onClose]);

  if (items.length === 0 || typeof document === "undefined") return null;

  const trimmedName = visible(botName).trim();
  const ariaLabel = trimmedName
    ? `Active background tasks for ${trimmedName}`
    : "Active background tasks";

  return createPortal(
    <section
      ref={popoverRef}
      id={id}
      aria-label={ariaLabel}
      data-testid="sidebar-active-tasks-popover"
      data-bot-id={botId}
      data-placement={position.placement}
      onKeyDown={handleActiveTasksListKeyDown}
      style={{
        top: `${position.top}px`,
        left: `${position.left}px`,
      }}
      className="fixed z-40 w-[min(22rem,calc(100vw-1.25rem))]"
    >
      <ActiveTasksPopoverPanel
        items={items}
        botName={botName}
        onSelectTask={(taskId) => {
          onClose();
          onOpenTask?.(taskId);
        }}
        clock={clock}
        placement={position.placement}
      />
    </section>,
    document.body,
  );
}

export interface ActiveTasksPillProps {
  readonly items: readonly ActiveBotTaskItem[];
  readonly botId?: Bot["id"] | undefined;
  readonly onOpenTask?: ((taskId: TaskId) => void) | undefined;
  readonly clock?: (() => number) | undefined;
  readonly closeDelayMs?: number | undefined;
}

export function ActiveTasksPill({
  items,
  botId,
  onOpenTask,
  clock,
  closeDelayMs = ACTIVE_TASKS_HOVER_CLOSE_DELAY_MS,
}: ActiveTasksPillProps) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const open = items.length > 0 && (hoverOpen || pinnedOpen);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastTouchAtRef = useRef<number>(0);
  const listId = useId();

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const closeAll = useCallback(() => {
    cancelClose();
    setHoverOpen(false);
    setPinnedOpen(false);
  }, [cancelClose]);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined;
      if (
        document.activeElement !== null &&
        containerRef.current?.contains(document.activeElement)
      ) {
        return;
      }
      setHoverOpen(false);
    }, closeDelayMs);
  }, [cancelClose, closeDelayMs]);

  useEffect(() => {
    return () => cancelClose();
  }, [cancelClose]);

  // Reset popover whenever the user switches to a different bot or all tasks finish.
  useEffect(() => {
    void botId;
    closeAll();
  }, [botId, closeAll]);

  useEffect(() => {
    if (items.length === 0) closeAll();
  }, [items.length, closeAll]);

  // Dismiss on outside tap/click and capture-phase Escape (so pressing Escape closes this
  // popover without propagating to the composer textarea and stopping an active chat stream).
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && containerRef.current?.contains(target)) return;
      closeAll();
    };

    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const focusInside =
        document.activeElement !== null &&
        Boolean(containerRef.current?.contains(document.activeElement));
      closeAll();
      if (focusInside) {
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [open, closeAll]);

  const summary = useMemo(() => summarizeActiveTasksPill(items), [items]);

  if (items.length === 0) return null;

  const isRecentTouch = () =>
    lastTouchAtRef.current > 0 &&
    Date.now() - lastTouchAtRef.current < TOUCH_MOUSE_GUARD_MS;

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") {
      lastTouchAtRef.current = Date.now();
    }
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" || isRecentTouch()) return;
    cancelClose();
    setHoverOpen(true);
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (!pinnedOpen) scheduleClose();
  };

  const handleMouseEnter = () => {
    if (isRecentTouch()) return;
    cancelClose();
    setHoverOpen(true);
  };

  const handleMouseLeave = () => {
    if (isRecentTouch()) return;
    if (!pinnedOpen) scheduleClose();
  };

  const handleTriggerClick = () => {
    cancelClose();
    if (pinnedOpen || hoverOpen) {
      setPinnedOpen(false);
      setHoverOpen(false);
    } else {
      setPinnedOpen(true);
    }
  };

  return (
    <div
      data-testid="active-tasks-pill-bar"
      className="relative z-20 shrink-0 border-t border-border bg-surface px-2.5 pt-1.5 pb-1 md:px-3.5"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: hover-bridge wrapper grouping the native disclosure button and its popover */}
      <div
        ref={containerRef}
        data-testid="active-tasks-pill-anchor"
        className="relative inline-flex max-w-full"
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        {open ? (
          <section
            id={listId}
            aria-label="Active background tasks"
            data-testid="active-tasks-popover-bridge"
            onKeyDown={handleActiveTasksListKeyDown}
            className="absolute start-0 bottom-full z-30 w-[min(22rem,calc(100vw-1.25rem))] pb-1.5"
          >
            <ActiveTasksPopoverPanel
              items={items}
              onSelectTask={(taskId) => {
                closeAll();
                onOpenTask?.(taskId);
              }}
              clock={clock}
            />
          </section>
        ) : null}

        <button
          ref={triggerRef}
          type="button"
          data-testid="active-tasks-pill"
          data-health={summary.health}
          data-tone={summary.tone}
          data-attention={summary.needsAttention ? "true" : "false"}
          aria-label={summary.ariaLabel}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={handleTriggerClick}
          className={`${PILL_BUTTON_BASE_CLASS} ${pillSurfaceClass(summary)}`}
        >
          <ProgressLiveDot
            tone={summary.tone}
            pulsing={summary.pulsing}
            size="sm"
            testId="active-tasks-pill-dot"
          />
          <span className="min-w-0 truncate tabular-nums">{summary.label}</span>
          <span
            aria-hidden="true"
            className={`${PILL_CHEVRON_BASE_CLASS} ${
              open
                ? "translate-y-[1px] rotate-[225deg]"
                : "-translate-y-[1px] rotate-45"
            }`}
          />
        </button>
      </div>
    </div>
  );
}
