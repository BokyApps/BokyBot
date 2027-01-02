import type { ScreenSessionGrant } from "@bokybot/client";
import type {
  Approval,
  Bot,
  BotId,
  BrowserHelp,
  ConversationId,
  DesktopHelp,
  Device,
  Message,
  Routine,
  RoutineId,
  Run,
  SecretQuarantine,
  SecretRequest,
  SecretUse,
  Task,
  TaskId,
  TraceStep,
} from "@bokybot/protocol";
import { useMemo, useState } from "react";
import type { BrainSourceProvider } from "../chat/brain-label.ts";
import type { Upload } from "../chat/ComposerAttachments.tsx";
import type { TraceView } from "../chat/TracePanel.tsx";
import type { ChatViewProps } from "../chat/types.ts";
import { describeSchedule } from "../connectors/RoutinesPanel.tsx";
import { visible } from "../shared/text.ts";
import { useImmersivePane } from "../shell/immersive-pane.tsx";
import { useNav } from "../shell/nav-history.ts";
import type { SecretAnswer } from "../vault/SecretCard.tsx";
import { TaskAgentsBadge } from "./TaskAgentsSummary.tsx";
import { TaskCreateDialog, type TaskCreateInput } from "./TaskCreateDialog.tsx";
import { TaskProgressBar } from "./TaskProgressBar.tsx";
import { TaskThreadPane } from "./TaskThreadPane.tsx";
import {
  compareScheduled,
  formatScheduledTime,
  isPendingScheduledTask,
  isQueuedTask,
  taskBrainLabel,
  taskLaneLabel,
} from "./task-state.ts";

const SETTLED_PAGE_SIZE = 50;

export type TaskStatusKind =
  | "attention"
  | "running"
  | "queued"
  | "scheduled"
  | "succeeded"
  | "not_completed"
  | "failed"
  | "idle";

export function formatRelativeTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function formatNextRun(ts: number, now: number): string {
  const diff = ts - now;
  if (diff <= 60_000) return "soon";
  if (diff < 3_600_000) return `in ${Math.round(diff / 60_000)}m`;
  if (diff < 86_400_000) return `in ${Math.round(diff / 3_600_000)}h`;
  return `in ${Math.round(diff / 86_400_000)}d`;
}

export function taskStatusKind(
  task: Task,
  options: {
    now: number;
    latestRun?: Run | undefined;
    needsAttention?: boolean;
  },
): TaskStatusKind {
  const runStatus = options.latestRun?.status ?? task.lastRunStatus;
  if (options.needsAttention || runStatus === "awaiting_approval") {
    return "attention";
  }
  if (isQueuedTask(task, options.latestRun?.status)) {
    return "queued";
  }
  if (runStatus === "running" || runStatus === "queued") {
    return "running";
  }
  if (
    isPendingScheduledTask(task, options.latestRun?.status) ||
    (task.checkinAt !== undefined && task.checkinAt > options.now)
  ) {
    return "scheduled";
  }
  if (task.state === "settled" && task.outcome === "not_completed") {
    return "not_completed";
  }
  if (runStatus === "succeeded") return "succeeded";
  if (runStatus === "failed" || runStatus === "cancelled") return "failed";
  return "idle";
}

function StatusIndicator({ kind }: { kind: TaskStatusKind }) {
  switch (kind) {
    case "running":
      return (
        <span
          role="img"
          aria-label="Running"
          title="Running"
          data-status="running"
          className="size-2 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
        />
      );
    case "queued":
      return (
        <span
          role="img"
          aria-label="Queued"
          title="Queued in Hub scheduler"
          data-status="queued"
          className="size-2 shrink-0 rounded-full border border-warning bg-warning/25"
        />
      );
    case "attention":
      return (
        <span
          role="img"
          aria-label="Needs attention"
          title="Needs your attention"
          data-status="attention"
          className="size-2 shrink-0 rounded-full bg-warning"
        />
      );
    case "succeeded":
      return (
        <span
          role="img"
          aria-label="Succeeded"
          title="Succeeded"
          data-status="succeeded"
          className="size-2 shrink-0 rounded-full bg-ok"
        />
      );
    case "not_completed":
      return (
        <span
          role="img"
          aria-label="Not completed"
          title="Could not be completed"
          data-status="not_completed"
          className="size-2 shrink-0 rounded-full bg-warning"
        />
      );
    case "failed":
      return (
        <span
          role="img"
          aria-label="Failed or cancelled"
          title="Failed or cancelled"
          data-status="failed"
          className="size-2 shrink-0 rounded-full bg-danger"
        />
      );
    case "scheduled":
      return (
        <span
          role="img"
          aria-label="Scheduled"
          title="Scheduled"
          data-status="scheduled"
          className="shrink-0 text-xs leading-none text-muted"
        >
          ⏱
        </span>
      );
    case "idle":
      return (
        <span
          role="img"
          aria-label="Idle"
          title="Idle"
          data-status="idle"
          className="size-2 shrink-0 rounded-full bg-muted"
        />
      );
  }
}

export interface TasksPanelProps {
  tasks: readonly Task[];
  selectedTaskId?: TaskId | undefined;
  onSelectTask: (taskId: TaskId | undefined) => void;
  routines?: readonly Routine[] | undefined;
  routinesOn?: boolean | undefined;
  selectedRoutineId?: RoutineId | undefined;
  onSelectRoutine?: ((routineId: RoutineId | undefined) => void) | undefined;
  bots: readonly Bot[];
  providers?: readonly BrainSourceProvider[] | undefined;
  swarmByBot?: Readonly<Record<string, boolean>> | undefined;
  messages?: readonly Message[] | undefined;
  activeRun?: Run | undefined;
  runs?: Readonly<Record<string, Run>> | undefined;
  runIdsByConv?: Readonly<Record<string, readonly string[]>> | undefined;
  stepsByRun?: Readonly<Record<string, readonly TraceStep[]>> | undefined;
  devices?: readonly Device[] | undefined;
  allApprovals?: readonly Approval[] | undefined;
  approvals?: readonly Approval[] | undefined;
  onApproval?: ChatViewProps["onApproval"];
  busyApprovalId?: Approval["id"] | undefined;
  approvalError?: { id: Approval["id"]; message: string } | undefined;
  allBrowserHelps?: readonly BrowserHelp[] | undefined;
  browserHelps?: readonly BrowserHelp[] | undefined;
  onTakeOver?: ChatViewProps["onTakeOver"];
  busyBrowserHelpId?: BrowserHelp["id"] | undefined;
  browserHelpError?: { id: BrowserHelp["id"]; message: string } | undefined;
  allDesktopHelps?: readonly DesktopHelp[] | undefined;
  desktopHelps?: readonly DesktopHelp[] | undefined;
  onDesktopOpen?: ChatViewProps["onDesktopOpen"];
  onDesktopDone?: ChatViewProps["onDesktopDone"];
  openedDesktopHelpId?: DesktopHelp["id"] | undefined;
  busyDesktopHelpId?: DesktopHelp["id"] | undefined;
  desktopHelpError?: { id: DesktopHelp["id"]; message: string } | undefined;
  screenSessions?: readonly ScreenSessionGrant[] | undefined;
  onEndScreenSession?: ChatViewProps["onEndScreenSession"];
  busyScreenSessionKey?: string | undefined;
  screenSessionError?: { key: string; message: string } | undefined;
  allSecretRequests?: readonly SecretRequest[] | undefined;
  secretRequests?: readonly SecretRequest[] | undefined;
  onSecretSubmit?:
    | ((request: SecretRequest, answer: SecretAnswer) => Promise<void>)
    | undefined;
  onSecretCancel?: ((request: SecretRequest) => Promise<void>) | undefined;
  busySecretId?: SecretRequest["id"] | undefined;
  secretError?: { id: SecretRequest["id"]; message: string } | undefined;
  quarantines?: readonly SecretQuarantine[] | undefined;
  onQuarantineKeep?:
    | ((
        quarantine: SecretQuarantine,
        label: string,
        use: SecretUse,
      ) => Promise<void>)
    | undefined;
  onQuarantineDiscard?:
    | ((quarantine: SecretQuarantine) => Promise<void>)
    | undefined;
  busyQuarantineId?: string | undefined;
  quarantineError?: { id: string; message: string } | undefined;
  trace?: TraceView | undefined;
  onOpenTrace?: ((runId: string | undefined) => void) | undefined;
  onStopRun?: ((runId: string) => void) | undefined;
  stoppingRunId?: string | undefined;
  stopError?: string | undefined;
  userAvatar?: string | undefined;
  clock?: (() => number) | undefined;
  upload?: Upload | undefined;
  loading?: boolean;
  error?: string | undefined;
  onCreateTask?:
    | ((input: TaskCreateInput) => Promise<Task | undefined>)
    | ((input: TaskCreateInput) => Promise<void>)
    | undefined;
  onUpdateTask?:
    | ((input: {
        taskId: TaskId;
        title?: string;
        state?: Task["state"];
        scheduledAt?: number | null;
      }) => Promise<void> | void)
    | undefined;
  onHandoffTask?:
    | ((input: {
        taskId: TaskId;
        botId: BotId;
        note?: string;
      }) => Promise<void> | void)
    | undefined;
  onRunTask?: ((taskId: TaskId) => Promise<void> | void) | undefined;
  onDeleteTask?: ((taskId: TaskId) => Promise<void> | void) | undefined;
  onToggleRoutine?: ((routine: Routine) => Promise<void> | void) | undefined;
  onOpenSourceChat?: ((conversationId: ConversationId) => void) | undefined;
  onOpenRoutines?: (() => void) | undefined;
  onSend?: ChatViewProps["onSend"] | undefined;
  defaultActivityOpen?: boolean | undefined;
  /**
   * Mobile overhaul (phase D): below `md` the list and the thread are two screens. `true`
   * shows the thread with a "‹ Tasks" back row, `false` the list. Undefined keeps the old
   * stacked layout (a bare panel in a test or the proof). Desktop always shows both.
   */
  detailOpen?: boolean | undefined;
  /** The thread's phone back row, for a task; a routine just clears its selection. */
  onBack?: (() => void) | undefined;
  /** Optional Hub client for subscribing to ephemeral live screen preview frames in TracePanel. */
  client?: ChatViewProps["client"];
}

export function TasksPanel({
  client,
  tasks,
  selectedTaskId,
  onSelectTask,
  routines = [],
  routinesOn = false,
  selectedRoutineId,
  onSelectRoutine,
  bots,
  providers,
  swarmByBot = {},
  messages = [],
  activeRun,
  runs = {},
  runIdsByConv = {},
  stepsByRun = {},
  devices = [],
  allApprovals = [],
  approvals = [],
  onApproval,
  busyApprovalId,
  approvalError,
  allBrowserHelps = [],
  browserHelps = [],
  onTakeOver,
  busyBrowserHelpId,
  browserHelpError,
  allDesktopHelps = [],
  desktopHelps = [],
  onDesktopOpen,
  onDesktopDone,
  openedDesktopHelpId,
  busyDesktopHelpId,
  desktopHelpError,
  screenSessions = [],
  onEndScreenSession,
  busyScreenSessionKey,
  screenSessionError,
  allSecretRequests = [],
  secretRequests = [],
  onSecretSubmit,
  onSecretCancel,
  busySecretId,
  secretError,
  quarantines = [],
  onQuarantineKeep,
  onQuarantineDiscard,
  busyQuarantineId,
  quarantineError,
  trace,
  onOpenTrace,
  onStopRun,
  stoppingRunId,
  stopError,
  userAvatar,
  clock,
  upload,
  loading = false,
  error,
  onCreateTask,
  onUpdateTask,
  onHandoffTask,
  onRunTask,
  onDeleteTask,
  onToggleRoutine,
  onOpenSourceChat,
  onOpenRoutines,
  onSend,
  defaultActivityOpen = false,
  detailOpen,
  onBack,
}: TasksPanelProps) {
  const now = (clock ?? Date.now)();
  const nav = useNav();
  const masterDetail = detailOpen !== undefined;
  useImmersivePane(masterDetail && detailOpen === true);
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [settledOverride, setSettledOverride] = useState<boolean>();
  const [settledVisibleCount, setSettledVisibleCount] =
    useState(SETTLED_PAGE_SIZE);
  const [scheduledOverride, setScheduledOverride] = useState<boolean>();
  const [confirmCancelTaskId, setConfirmCancelTaskId] = useState<TaskId>();
  const [routinesOpen, setRoutinesOpen] = useState(true);

  const botNameOf = (id: BotId) => bots.find((b) => b.id === id)?.name;

  const { attentionConvs, approvalConvs, personConvs } = useMemo(() => {
    const attention = new Set<string>();
    const approvals = new Set<string>();
    const person = new Set<string>();
    for (const a of allApprovals) {
      if (a.status === "pending") {
        attention.add(a.conversationId);
        approvals.add(a.conversationId);
      }
    }
    for (const r of allSecretRequests) {
      if (r.status === "pending") {
        attention.add(r.conversationId);
        person.add(r.conversationId);
      }
    }
    for (const h of allBrowserHelps) {
      if (h.status === "waiting" || h.status === "watching") {
        attention.add(h.conversationId);
        person.add(h.conversationId);
      }
    }
    for (const h of allDesktopHelps) {
      if (h.status === "waiting") {
        attention.add(h.conversationId);
        person.add(h.conversationId);
      }
    }
    return {
      attentionConvs: attention,
      approvalConvs: approvals,
      personConvs: person,
    };
  }, [allApprovals, allSecretRequests, allBrowserHelps, allDesktopHelps]);

  const latestRunForTask = (t: Task): Run | undefined => {
    const convRunId = runIdsByConv[t.conversationId]?.at(-1);
    if (convRunId !== undefined && runs[convRunId]) return runs[convRunId];
    return t.lastRunId ? runs[t.lastRunId] : undefined;
  };

  const { workingTasks, scheduledTasks, settledTasks } = useMemo(() => {
    const working: Task[] = [];
    const scheduled: Task[] = [];
    const settled: Task[] = [];
    const latestRun = (t: Task): Run | undefined => {
      const convRunId = runIdsByConv[t.conversationId]?.at(-1);
      if (convRunId !== undefined && runs[convRunId]) return runs[convRunId];
      return t.lastRunId ? runs[t.lastRunId] : undefined;
    };
    for (const t of tasks) {
      if (t.state !== "working") {
        settled.push(t);
      } else if (
        !attentionConvs.has(t.conversationId) &&
        isPendingScheduledTask(t, latestRun(t)?.status)
      ) {
        scheduled.push(t);
      } else {
        working.push(t);
      }
    }
    const tier = (t: Task): number => {
      const latest = latestRun(t);
      const status = latest?.status ?? t.lastRunStatus;
      if (
        attentionConvs.has(t.conversationId) ||
        status === "awaiting_approval"
      ) {
        return 0;
      }
      if (isQueuedTask(t, latest?.status)) return 2;
      if (status === "running" || status === "queued") return 1;
      return 3;
    };
    working.sort((a, b) => {
      const tierDiff = tier(a) - tier(b);
      if (tierDiff !== 0) return tierDiff;
      if (tier(a) === 2) {
        const posDiff =
          (a.queuePosition ?? Number.MAX_SAFE_INTEGER) -
          (b.queuePosition ?? Number.MAX_SAFE_INTEGER);
        if (posDiff !== 0) return posDiff;
        const qDiff = (a.queuedAt ?? a.createdAt) - (b.queuedAt ?? b.createdAt);
        if (qDiff !== 0) return qDiff;
      }
      return (
        b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    });
    scheduled.sort(compareScheduled);
    settled.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return {
      workingTasks: working,
      scheduledTasks: scheduled,
      settledTasks: settled,
    };
  }, [tasks, runs, runIdsByConv, attentionConvs]);

  const scheduledOpen = scheduledOverride ?? scheduledTasks.length > 0;
  const settledOpen =
    settledOverride ??
    (workingTasks.length === 0 &&
      scheduledTasks.length === 0 &&
      settledTasks.length > 0);

  const selectedRoutine = selectedRoutineId
    ? routines.find((r) => r.id === selectedRoutineId)
    : undefined;
  const selectedTask = selectedRoutine
    ? undefined
    : ((selectedTaskId
        ? tasks.find((t) => t.id === selectedTaskId)
        : undefined) ??
      workingTasks[0] ??
      scheduledTasks[0] ??
      settledTasks[0]);

  const selectedSettledIndex = selectedTask
    ? settledTasks.findIndex((t) => t.id === selectedTask.id)
    : -1;
  const effectiveSettledLimit = Math.max(
    settledVisibleCount,
    selectedSettledIndex >= 0 ? selectedSettledIndex + 1 : 0,
  );
  const visibleSettledTasks =
    settledTasks.length > effectiveSettledLimit
      ? settledTasks.slice(0, effectiveSettledLimit)
      : settledTasks;
  const remainingSettledCount =
    settledTasks.length - visibleSettledTasks.length;

  const activeConvId =
    selectedRoutine?.conversationId ?? selectedTask?.conversationId;
  const activeRunIds = activeConvId ? (runIdsByConv[activeConvId] ?? []) : [];

  const runAction = async <T,>(
    fn: () => Promise<T> | T,
  ): Promise<{ ok: true; value: T } | { ok: false }> => {
    setBusy(true);
    setActionError(undefined);
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (e) {
      setActionError(
        e instanceof Error && e.message.trim() !== ""
          ? e.message
          : "Request failed. Please try again.",
      );
      return { ok: false };
    } finally {
      setBusy(false);
    }
  };

  const shownError = actionError ?? error;

  const renderTaskRow = (
    t: Task,
    variant: "working" | "scheduled" | "settled",
  ) => {
    const isSelected = selectedTask?.id === t.id && !selectedRoutine;
    const latestRun = latestRunForTask(t);
    const kind = taskStatusKind(t, {
      now,
      latestRun,
      needsAttention: attentionConvs.has(t.conversationId),
    });
    const botLabel = visible(botNameOf(t.botId) ?? t.botId);
    const isSwarm = swarmByBot[t.botId] === true;
    const isQueued = kind === "queued";
    const laneLabel = taskLaneLabel(t.lane);
    const brainOverrideLabel = taskBrainLabel(t.brainOverride, providers);
    const backupBrainLabel = taskBrainLabel(t.activeBackupBrain, providers);
    const isScheduled = variant === "scheduled";
    const isWorking = t.state === "working";
    const rowTitle = visible(t.title);
    const scheduledDate =
      isScheduled && t.scheduledAt !== undefined
        ? new Date(t.scheduledAt)
        : undefined;
    const scheduledIso =
      scheduledDate !== undefined && !Number.isNaN(scheduledDate.getTime())
        ? scheduledDate.toISOString()
        : undefined;

    return (
      <li key={t.id}>
        <div
          className={`flex items-center gap-1 rounded-card border px-2 py-1.5 transition-colors ${
            isSelected
              ? "border-accent bg-accent/10"
              : "border-transparent bg-bg hover:border-border hover:bg-surface-2"
          }`}
        >
          <button
            type="button"
            aria-current={isSelected ? "true" : undefined}
            onClick={() => {
              setConfirmCancelTaskId(undefined);
              onSelectRoutine?.(undefined);
              onSelectTask(t.id);
            }}
            className="flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-1 text-left md:min-h-0"
          >
            <div className="flex items-center gap-2">
              <StatusIndicator kind={kind} />
              <span
                className={`min-w-0 flex-1 truncate text-sm font-medium ${
                  isWorking ? "text-fg" : "text-muted"
                }`}
                dir="auto"
              >
                {rowTitle}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pl-4 text-[11px] text-muted">
              <span className="min-w-0 truncate">{botLabel}</span>
              <span
                className={`shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  isSwarm
                    ? "bg-accent/15 text-accent"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {isSwarm ? "Swarm" : "Single"}
              </span>
              <TaskAgentsBadge agents={t.agents} taskId={t.id} showModels />
              {isQueued ? (
                <span
                  data-testid={`task-queued-badge-${t.id}`}
                  className="shrink-0 whitespace-nowrap rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning"
                >
                  {t.queuePosition !== undefined
                    ? `Queued #${t.queuePosition}`
                    : "Queued"}
                </span>
              ) : null}
              {kind === "not_completed" ? (
                <span
                  data-testid={`task-not-completed-badge-${t.id}`}
                  className="shrink-0 whitespace-nowrap rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning"
                >
                  Not completed
                </span>
              ) : null}
              {laneLabel ? (
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                    t.lane === "quick"
                      ? "bg-ok/15 text-ok"
                      : "bg-surface-2 text-muted"
                  }`}
                >
                  {laneLabel}
                </span>
              ) : null}
              {brainOverrideLabel ? (
                <span
                  data-testid={`task-brain-override-badge-${t.id}`}
                  title={`Task brain override: ${visible(brainOverrideLabel)}`}
                  className="max-w-[14rem] shrink-0 truncate whitespace-nowrap rounded-full bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent"
                >
                  {visible(brainOverrideLabel)}
                </span>
              ) : null}
              {backupBrainLabel ? (
                <span
                  data-testid={`task-backup-brain-badge-${t.id}`}
                  title={`Active backup brain: ${visible(backupBrainLabel)}`}
                  className="max-w-[14rem] shrink-0 truncate whitespace-nowrap rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning"
                >
                  Backup: {visible(backupBrainLabel)}
                </span>
              ) : null}
              {isScheduled && t.scheduledAt !== undefined ? (
                <time
                  dateTime={scheduledIso}
                  title={formatScheduledTime(t.scheduledAt)}
                  className="ml-auto shrink-0 whitespace-nowrap"
                >
                  {formatScheduledTime(t.scheduledAt, { now, compact: true })}
                </time>
              ) : (
                <span className="ml-auto shrink-0 whitespace-nowrap">
                  {formatRelativeTime(t.updatedAt, now)}
                </span>
              )}
            </div>
            {isWorking && !isScheduled ? (
              <div className="w-full min-w-0 ps-4">
                <TaskProgressBar
                  task={t}
                  latestRun={latestRun}
                  needsApproval={approvalConvs.has(t.conversationId)}
                  needsPerson={personConvs.has(t.conversationId)}
                  variant="compact"
                  decorative
                  clock={clock}
                />
              </div>
            ) : null}
          </button>

          {onUpdateTask ? (
            isScheduled && confirmCancelTaskId === t.id ? (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Confirm cancel ${rowTitle}`}
                  title="Confirm cancel scheduled task"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmCancelTaskId(undefined);
                    void runAction(() =>
                      onUpdateTask({
                        taskId: t.id,
                        state: "settled",
                      }),
                    );
                  }}
                  className="min-h-11 shrink-0 whitespace-nowrap rounded-card border border-danger/40 bg-danger/10 px-2 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50 md:min-h-8"
                >
                  Cancel?
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Keep ${rowTitle}`}
                  title="Keep scheduled task"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmCancelTaskId(undefined);
                  }}
                  className="min-h-11 min-w-11 shrink-0 rounded-card border border-transparent text-xs text-muted hover:border-border hover:bg-surface hover:text-fg disabled:opacity-50 md:min-h-8 md:min-w-8"
                >
                  ↩
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                aria-label={
                  isScheduled
                    ? `Cancel scheduled task ${rowTitle}`
                    : isWorking
                      ? `Settle ${rowTitle}`
                      : `Reopen ${rowTitle}`
                }
                title={
                  isScheduled
                    ? "Cancel scheduled task"
                    : isWorking
                      ? "Settle"
                      : "Reopen"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  if (isScheduled) {
                    setConfirmCancelTaskId(t.id);
                    return;
                  }
                  setConfirmCancelTaskId(undefined);
                  void runAction(() =>
                    onUpdateTask({
                      taskId: t.id,
                      state: isWorking ? "settled" : "working",
                    }),
                  );
                }}
                className="min-h-11 min-w-11 shrink-0 rounded-card border border-transparent text-xs text-muted hover:border-border hover:bg-surface hover:text-fg disabled:opacity-50 md:min-h-8 md:min-w-8"
              >
                {isScheduled ? "×" : isWorking ? "✓" : "↺"}
              </button>
            )
          ) : null}
        </div>
      </li>
    );
  };

  const thread = (
    <TaskThreadPane
      client={client}
      paneVisible={!masterDetail || Boolean(detailOpen)}
      task={selectedTask}
      routine={selectedRoutine}
      bots={bots}
      providers={providers}
      swarmByBot={swarmByBot}
      onSelectTask={onSelectTask}
      messages={messages}
      activeRun={activeRun}
      runs={runs}
      runIds={activeRunIds}
      stepsByRun={stepsByRun}
      devices={devices}
      approvals={approvals}
      onApproval={onApproval}
      busyApprovalId={busyApprovalId}
      approvalError={approvalError}
      browserHelps={browserHelps}
      onTakeOver={onTakeOver}
      busyBrowserHelpId={busyBrowserHelpId}
      browserHelpError={browserHelpError}
      desktopHelps={desktopHelps}
      onDesktopOpen={onDesktopOpen}
      onDesktopDone={onDesktopDone}
      openedDesktopHelpId={openedDesktopHelpId}
      busyDesktopHelpId={busyDesktopHelpId}
      desktopHelpError={desktopHelpError}
      screenSessions={screenSessions}
      onEndScreenSession={onEndScreenSession}
      busyScreenSessionKey={busyScreenSessionKey}
      screenSessionError={screenSessionError}
      secretRequests={secretRequests}
      onSecretSubmit={onSecretSubmit}
      onSecretCancel={onSecretCancel}
      busySecretId={busySecretId}
      secretError={secretError}
      quarantines={quarantines}
      onQuarantineKeep={onQuarantineKeep}
      onQuarantineDiscard={onQuarantineDiscard}
      busyQuarantineId={busyQuarantineId}
      quarantineError={quarantineError}
      trace={trace}
      onOpenTrace={onOpenTrace}
      onStopRun={onStopRun}
      stoppingRunId={stoppingRunId}
      stopError={stopError}
      userAvatar={userAvatar}
      clock={clock}
      upload={upload}
      busy={busy}
      onNewTask={onCreateTask ? () => setCreateOpen(true) : undefined}
      onUpdateTask={
        onUpdateTask
          ? async (input) => {
              await runAction(() => onUpdateTask(input));
            }
          : undefined
      }
      onHandoffTask={
        onHandoffTask
          ? async (input) => {
              await runAction(() => onHandoffTask(input));
            }
          : undefined
      }
      onRunTask={
        onRunTask
          ? async (taskId) => {
              await runAction(() => onRunTask(taskId));
            }
          : undefined
      }
      onDeleteTask={
        onDeleteTask
          ? async (taskId) => {
              await runAction(() => onDeleteTask(taskId));
            }
          : undefined
      }
      onToggleRoutine={
        onToggleRoutine
          ? async (routine) => {
              await runAction(() => onToggleRoutine(routine));
            }
          : undefined
      }
      onOpenSourceChat={onOpenSourceChat}
      onOpenRoutines={onOpenRoutines}
      onBack={
        masterDetail
          ? () => {
              if (selectedRoutine) onSelectRoutine?.(undefined);
              else onBack?.();
            }
          : undefined
      }
      onSend={onSend}
      defaultActivityOpen={defaultActivityOpen}
    />
  );

  return (
    <section
      aria-label="Tasks"
      className={`flex h-full min-h-0 flex-col overflow-hidden rounded-card border border-border bg-bg md:flex-row${
        masterDetail && detailOpen ? " max-md:rounded-none max-md:border-0" : ""
      }`}
    >
      {/* Left sidebar */}
      <aside
        aria-label="Tasks list"
        className={
          masterDetail
            ? `${detailOpen ? "hidden" : "flex"} min-h-0 w-full flex-1 flex-col gap-3 overflow-y-auto bg-surface p-3 md:flex md:w-72 md:flex-none md:shrink-0 md:border-r md:border-border`
            : "flex max-h-72 w-full shrink-0 flex-col gap-3 overflow-y-auto border-b border-border bg-surface p-3 md:max-h-none md:w-72 md:border-r md:border-b-0"
        }
      >
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-base font-semibold text-fg">Tasks</h1>
          {onCreateTask ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setCreateOpen(true)}
              className="min-h-11 shrink-0 whitespace-nowrap rounded-card bg-accent px-3 py-1 text-xs font-medium text-accent-fg disabled:opacity-60 md:min-h-9 md:px-2.5"
            >
              + New task
            </button>
          ) : null}
        </div>

        {shownError ? (
          <p
            role="alert"
            className="rounded-card border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-xs text-danger"
          >
            {visible(shownError)}
          </p>
        ) : null}

        {loading && tasks.length === 0 ? (
          <p className="text-xs text-muted">Loading tasks…</p>
        ) : null}

        {/* Working list */}
        <div className="flex flex-col gap-1.5">
          <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted">
            Working ({workingTasks.length})
          </h2>
          {workingTasks.length === 0 ? (
            <p className="px-1 py-1 text-xs text-muted">
              {scheduledTasks.length === 0 && settledTasks.length === 0
                ? "No tasks yet."
                : "No working tasks."}
            </p>
          ) : (
            <ul aria-label="Working tasks" className="flex flex-col gap-1">
              {workingTasks.map((t) => renderTaskRow(t, "working"))}
            </ul>
          )}
        </div>

        {/* Settled collapsible section */}
        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          <button
            type="button"
            aria-expanded={settledOpen}
            onClick={() => setSettledOverride(!settledOpen)}
            className="flex min-h-11 items-center justify-between rounded-card px-1 text-xs font-semibold uppercase tracking-wide text-muted hover:bg-surface-2 hover:text-fg md:min-h-8"
          >
            <span>Settled ({settledTasks.length})</span>
            <span aria-hidden="true">{settledOpen ? "▾" : "▸"}</span>
          </button>
          {settledOpen ? (
            <>
              <p className="px-1 text-[11px] text-muted">
                Settled tasks are kept for 180 days by default unless reopened.
              </p>
              {settledTasks.length === 0 ? (
                <p className="px-1 py-1 text-xs text-muted">
                  No settled tasks.
                </p>
              ) : (
                <>
                  <ul
                    aria-label="Settled tasks"
                    className="flex flex-col gap-1"
                  >
                    {visibleSettledTasks.map((t) =>
                      renderTaskRow(t, "settled"),
                    )}
                  </ul>
                  {remainingSettledCount > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setSettledVisibleCount(
                          (n) =>
                            Math.max(n, effectiveSettledLimit) +
                            SETTLED_PAGE_SIZE,
                        )
                      }
                      className="min-h-11 rounded-card border border-border bg-bg px-2 py-1.5 text-xs font-medium text-muted hover:border-accent/50 hover:bg-surface-2 hover:text-fg md:min-h-8"
                    >
                      Show more ({remainingSettledCount} remaining)
                    </button>
                  ) : null}
                </>
              )}
            </>
          ) : null}
        </div>

        {/* Scheduled collapsible section */}
        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          <button
            type="button"
            aria-expanded={scheduledOpen}
            onClick={() => setScheduledOverride(!scheduledOpen)}
            className="flex min-h-11 items-center justify-between rounded-card px-1 text-xs font-semibold uppercase tracking-wide text-muted hover:bg-surface-2 hover:text-fg md:min-h-8"
          >
            <span>Scheduled ({scheduledTasks.length})</span>
            <span aria-hidden="true">{scheduledOpen ? "▾" : "▸"}</span>
          </button>
          {scheduledOpen ? (
            scheduledTasks.length === 0 ? (
              <p className="px-1 py-1 text-xs text-muted">
                No scheduled tasks.
              </p>
            ) : (
              <ul aria-label="Scheduled tasks" className="flex flex-col gap-1">
                {scheduledTasks.map((t) => renderTaskRow(t, "scheduled"))}
              </ul>
            )
          ) : null}
        </div>

        {/* Routines collapsible section */}
        {routinesOn ? (
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-expanded={routinesOpen}
                onClick={() => setRoutinesOpen((o) => !o)}
                className="flex min-h-11 min-w-0 flex-1 items-center justify-between rounded-card px-1 text-xs font-semibold uppercase tracking-wide text-muted hover:bg-surface-2 hover:text-fg md:min-h-8"
              >
                <span>Routines ({routines.length})</span>
                <span aria-hidden="true">{routinesOpen ? "▾" : "▸"}</span>
              </button>
              {onOpenRoutines ? (
                <button
                  type="button"
                  aria-label="Manage routines"
                  title="Open full Routines manager"
                  onClick={onOpenRoutines}
                  className="min-h-11 shrink-0 whitespace-nowrap rounded-card border border-border bg-bg px-2 text-xs font-medium text-muted hover:border-accent/50 hover:bg-surface-2 hover:text-fg md:min-h-7"
                >
                  Manage
                </button>
              ) : null}
            </div>
            {routinesOpen ? (
              routines.length === 0 ? (
                <p className="px-1 py-1 text-xs text-muted">No routines yet.</p>
              ) : (
                <ul aria-label="Routines" className="flex flex-col gap-1">
                  {routines.map((r) => {
                    const isSelected = selectedRoutine?.id === r.id;
                    const botLabel = visible(botNameOf(r.botId) ?? r.botId);
                    return (
                      <li key={r.id}>
                        <button
                          type="button"
                          aria-current={isSelected ? "true" : undefined}
                          onClick={() => {
                            onSelectTask(undefined);
                            onSelectRoutine?.(r.id);
                          }}
                          className={`flex min-h-11 w-full flex-col justify-center gap-0.5 rounded-card border px-2 py-1.5 text-left transition-colors md:min-h-0 ${
                            isSelected
                              ? "border-accent bg-accent/10"
                              : "border-transparent bg-bg hover:border-border hover:bg-surface-2"
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <span
                              role="img"
                              aria-label={r.enabled ? "Active" : "Paused"}
                              title={r.enabled ? "Active" : "Paused"}
                              className={`size-2 shrink-0 rounded-full ${
                                r.enabled ? "bg-ok" : "bg-muted"
                              }`}
                            />
                            <span
                              className="min-w-0 flex-1 truncate text-sm font-medium text-fg"
                              dir="auto"
                            >
                              {visible(r.title)}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pl-4 text-[11px] text-muted">
                            <span className="min-w-0 truncate">{botLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span
                              className="min-w-0 truncate"
                              title={visible(r.cron)}
                            >
                              {describeSchedule(r.cron)}
                            </span>
                            {r.enabled && r.nextRunAt !== undefined ? (
                              <span className="ml-auto shrink-0 whitespace-nowrap">
                                {formatNextRun(r.nextRunAt, now)}
                              </span>
                            ) : null}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
        ) : null}
      </aside>

      {/* Right thread pane */}
      {masterDetail ? (
        <div
          data-testid="task-detail"
          className={`${detailOpen ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 flex-col md:flex`}
        >
          {thread}
        </div>
      ) : (
        thread
      )}

      {onCreateTask ? (
        <TaskCreateDialog
          open={createOpen}
          bots={bots}
          swarmByBot={swarmByBot}
          busy={busy}
          error={actionError}
          clock={clock}
          onClose={() => setCreateOpen(false)}
          onSubmit={async (input) => {
            const res = await runAction<Task | undefined>(
              async () =>
                ((await onCreateTask(input)) as Task | undefined) ?? undefined,
            );
            if (res.ok) {
              setCreateOpen(false);
              if (res.value) {
                const createdId = res.value.id;
                const selectCreated = () => {
                  onSelectRoutine?.(undefined);
                  onSelectTask(createdId);
                };
                if (nav) nav.consumeLayer("dialog", selectCreated);
                else selectCreated();
              }
            }
          }}
        />
      ) : null}
    </section>
  );
}
