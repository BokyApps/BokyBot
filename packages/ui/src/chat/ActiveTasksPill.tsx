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
  useMemo,
  useRef,
  useState,
} from "react";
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
  switch (item.display.liveState) {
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
  return `${badge.count} ${noun}${scope}${attention} — open task list`;
}

export interface ActiveTasksPillSummary {
  readonly total: number;
  readonly approvalCount: number;
  readonly personCount: number;
  readonly stalledCount: number;
  readonly needsAttention: boolean;
  readonly tone: ProgressBarTone;
  readonly pulsing: boolean;
  readonly label: string;
}

export function summarizeActiveTasksPill(
  items: readonly ActiveBotTaskItem[],
): ActiveTasksPillSummary {
  const total = items.length;
  let approvalCount = 0;
  let personCount = 0;
  let stalledCount = 0;
  let runningCount = 0;

  for (const item of items) {
    switch (item.display.liveState) {
      case "waiting_approval":
        approvalCount++;
        break;
      case "waiting_person":
        personCount++;
        break;
      case "stalled":
        stalledCount++;
        break;
      case "running":
        runningCount++;
        break;
      default:
        break;
    }
  }

  const needsAttention = approvalCount + personCount + stalledCount > 0;
  const noun = total === 1 ? "task" : "tasks";

  let label: string;
  if (approvalCount > 0) {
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

  return {
    total,
    approvalCount,
    personCount,
    stalledCount,
    needsAttention,
    tone: needsAttention ? "warning" : "accent",
    pulsing: runningCount > 0 || needsAttention || total > 0,
    label,
  };
}

function rowBadge(
  liveState: TaskProgressLiveState,
  task: Task,
): { text: string; className: string } | undefined {
  switch (liveState) {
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
    case "stalled":
      return {
        text: "Stalled",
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
        className: "bg-surface-2 text-muted",
      };
    default:
      return undefined;
  }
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

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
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

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
            onKeyDown={handleListKeyDown}
            className="absolute start-0 bottom-full z-30 w-[min(22rem,calc(100vw-1.25rem))] pb-1.5"
          >
            <div
              data-testid="active-tasks-popover"
              className="active-tasks-popover flex flex-col rounded-card border border-border bg-surface p-1.5 shadow-lg"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/70 px-2 pt-1 pb-1.5">
                <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">
                  Background tasks
                </span>
                <span className="text-[11px] font-medium text-muted tabular-nums">
                  {items.length} active
                </span>
              </div>
              <ul
                aria-label="Running background tasks"
                className="mt-1 flex max-h-[min(18rem,45dvh)] flex-col gap-1 overflow-y-auto overscroll-contain"
              >
                {items.map((item) => {
                  const title = visible(item.task.title);
                  const badge = rowBadge(item.display.liveState, item.task);
                  const progressText =
                    item.display.mode === "determinate" &&
                    item.display.percent !== null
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
                        aria-label={rowAriaLabel}
                        onClick={() => {
                          closeAll();
                          onOpenTask?.(item.task.id);
                        }}
                        className={TASK_ROW_BUTTON_CLASS}
                      >
                        <div className="flex w-full min-w-0 items-center gap-2">
                          <ProgressLiveDot
                            tone={item.display.tone}
                            pulsing={item.display.moving}
                            size="sm"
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
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </section>
        ) : null}

        <button
          ref={triggerRef}
          type="button"
          data-testid="active-tasks-pill"
          data-attention={summary.needsAttention ? "true" : "false"}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={handleTriggerClick}
          className={`${PILL_BUTTON_BASE_CLASS} ${
            summary.needsAttention
              ? "border-warning/50 bg-warning/10 text-fg hover:border-warning/70 hover:bg-warning/15"
              : "border-border bg-surface-2/85 text-fg hover:border-accent/45 hover:bg-surface-2"
          }`}
        >
          <ProgressLiveDot
            tone={summary.tone}
            pulsing={summary.pulsing}
            size="sm"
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
