import type { ScreenSessionGrant } from "@bokybot/client";
import {
  type Approval,
  type Attachment,
  type Bot,
  type BotId,
  type BrowserHelp,
  type ConversationId,
  type DesktopHelp,
  type Device,
  type Message,
  type Routine,
  type Run,
  type SecretQuarantine,
  type SecretRequest,
  type SecretUse,
  TASK_NOTE_MAX,
  TASK_TITLE_MAX,
  type Task,
  type TaskId,
  type TraceStep,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { attachmentUrl } from "../chat/AttachmentList.tsx";
import { avatarState, failedSinceSuccess } from "../chat/activity.ts";
import { Composer } from "../chat/Composer.tsx";
import type { Upload } from "../chat/ComposerAttachments.tsx";
import { ContextDivider } from "../chat/ContextDivider.tsx";
import { FlowCards } from "../chat/FlowCards.tsx";
import { RunErrorRow } from "../chat/header-parts.tsx";
import { ImageLightbox } from "../chat/ImageLightbox.tsx";
import { MessageRow } from "../chat/MessageRow.tsx";
import { isBoundaryMessage, visibleMessages } from "../chat/messages.ts";
import { isBubbleRun, ThoughtBubble } from "../chat/ThoughtBubble.tsx";
import {
  TracePanel,
  TraceStepList,
  type TraceView,
} from "../chat/TracePanel.tsx";
import { messageDayLabels } from "../chat/timestamp.ts";
import type { ChatViewProps } from "../chat/types.ts";
import { visible } from "../shared/text.ts";
import { type SecretAnswer, sudoCardCleared } from "../vault/SecretCard.tsx";
import {
  formatScheduledTime,
  isOverdueScheduled,
  isPendingScheduledTask,
} from "./task-state.ts";

const COMPACT_BTN =
  "min-h-9 rounded-card border border-border bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50";
const PRIMARY_SMALL =
  "min-h-9 rounded-card bg-accent px-3 py-1 text-xs font-medium text-accent-fg disabled:opacity-50";
const DANGER_SMALL =
  "min-h-9 rounded-card border border-danger/40 bg-danger/10 px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50";

const NOOP_TYPING = () => {};

function visibleProse(text: string): string {
  return text
    .split("\n")
    .map((line) => visible(line.replace(/\t/g, "  ")))
    .join("\n");
}

export interface TaskThreadPaneProps {
  task?: Task | undefined;
  routine?: Routine | undefined;
  bots: readonly Bot[];
  swarmByBot?: Readonly<Record<string, boolean>> | undefined;
  messages: readonly Message[];
  activeRun?: Run | undefined;
  runs?: Readonly<Record<string, Run>> | undefined;
  runIds?: readonly string[] | undefined;
  stepsByRun?: Readonly<Record<string, readonly TraceStep[]>> | undefined;
  devices?: readonly Device[] | undefined;
  approvals?: readonly Approval[] | undefined;
  onApproval?: ChatViewProps["onApproval"];
  busyApprovalId?: Approval["id"] | undefined;
  approvalError?: { id: Approval["id"]; message: string } | undefined;
  browserHelps?: readonly BrowserHelp[] | undefined;
  onTakeOver?: ChatViewProps["onTakeOver"];
  busyBrowserHelpId?: BrowserHelp["id"] | undefined;
  browserHelpError?: { id: BrowserHelp["id"]; message: string } | undefined;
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
  busy?: boolean;
  onNewTask?: (() => void) | undefined;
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
  /** Optional override for expanding inline activity by default in tests. */
  defaultActivityOpen?: boolean | undefined;
}

export function TaskThreadPane({
  task,
  routine,
  bots,
  swarmByBot = {},
  messages,
  activeRun,
  runs = {},
  runIds = [],
  stepsByRun = {},
  devices = [],
  approvals = [],
  onApproval,
  busyApprovalId,
  approvalError,
  browserHelps = [],
  onTakeOver,
  busyBrowserHelpId,
  browserHelpError,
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
  busy = false,
  onNewTask,
  onUpdateTask,
  onHandoffTask,
  onRunTask,
  onDeleteTask,
  onToggleRoutine,
  onOpenSourceChat,
  onOpenRoutines,
  onSend,
  defaultActivityOpen = false,
}: TaskThreadPaneProps) {
  const idBase = useId();
  const now = (clock ?? Date.now)();

  const activeConvId = task?.conversationId ?? routine?.conversationId;
  const activeBotId = task?.botId ?? routine?.botId;
  const bot = activeBotId ? bots.find((b) => b.id === activeBotId) : undefined;
  const activeBots = bots.filter((b) => b.archivedAt === undefined);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffBotId, setHandoffBotId] = useState<string>("");
  const [handoffNote, setHandoffNote] = useState("");
  const [confirmCancelSchedule, setConfirmCancelSchedule] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [activityOpen, setActivityOpen] = useState(defaultActivityOpen);
  const [lightbox, setLightbox] = useState<
    { src: string; name: string } | undefined
  >();

  const selectedKey = task?.id ?? routine?.id;
  const prevSelectedKey = useRef<string | undefined>(selectedKey);
  if (prevSelectedKey.current !== selectedKey) {
    prevSelectedKey.current = selectedKey;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset transient pane controls when selected thread changes
  useEffect(() => {
    setEditingTitle(false);
    setHandoffOpen(false);
    setHandoffNote("");
    setConfirmCancelSchedule(false);
    setConfirmDelete(false);
    setActivityOpen(defaultActivityOpen);
  }, [selectedKey, defaultActivityOpen]);

  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const shown = visibleMessages(messages);
  const dayDividers = messageDayLabels(shown, now);
  const lastUserMessageAt = messages.findLast(
    (m) => m.role === "user",
  )?.createdAt;
  const flowSecretRequests = secretRequests.filter(
    (r) => !sudoCardCleared(r, lastUserMessageAt),
  );
  const lastReply = shown.findLastIndex((m) => m.role === "assistant");
  const shownById = new Map(shown.map((m) => [m.id, m]));

  const convRuns = runIds.map((id) => runs[id]);
  const failedRuns = failedSinceSuccess(convRuns);
  const lastRunId = runIds.at(-1) ?? task?.lastRunId ?? routine?.lastRunId;
  const lastRun = lastRunId !== undefined ? runs[lastRunId] : undefined;
  const latestRun = activeRun ?? lastRun;
  const latestSteps = latestRun ? (stepsByRun[latestRun.id] ?? []) : [];

  const running =
    activeRun !== undefined &&
    (activeRun.status === "running" ||
      activeRun.status === "awaiting_approval" ||
      activeRun.status === "queued");
  const streaming =
    latestRun !== undefined &&
    messages.some((m) => !m.final && m.runId === latestRun.id);
  const asking = secretRequests.some((r) => r.status === "pending");
  const liveAvatarState = avatarState(
    {
      run: latestRun,
      steps: latestSteps,
      streaming,
      asking,
      seen: false,
    },
    false,
  );

  const scrollerRef = useRef<HTMLDivElement>(null);
  const prevShownLen = useRef(shown.length);
  const prevStepLen = useRef(latestSteps.length);
  useEffect(() => {
    if (
      shown.length === prevShownLen.current &&
      latestSteps.length === prevStepLen.current &&
      !running
    ) {
      return;
    }
    prevShownLen.current = shown.length;
    prevStepLen.current = latestSteps.length;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shown.length, latestSteps.length, running]);

  if (!task && !routine) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-base font-medium text-fg">No task selected</p>
        <p className="max-w-sm text-sm text-muted">
          Choose a background task on the left or create a new one to watch its
          progress and steer it live.
        </p>
        {onNewTask ? (
          <button
            type="button"
            onClick={onNewTask}
            className="min-h-10 rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg"
          >
            + New task
          </button>
        ) : null}
      </div>
    );
  }

  const swarmEnabled = activeBotId ? swarmByBot[activeBotId] === true : false;
  const botDisplay = bot ? visible(bot.name) : (activeBotId ?? "Bot");
  const isPendingScheduled =
    task !== undefined && isPendingScheduledTask(task, latestRun?.status);
  const isCheckinFuture = task?.checkinAt !== undefined && task.checkinAt > now;

  const creatorBotId =
    task?.createdBy.kind === "bot" ? task.createdBy.botId : undefined;
  const creatorLabel = creatorBotId
    ? `from ${visible(bots.find((b) => b.id === creatorBotId)?.name ?? "bot")}`
    : undefined;
  const handedOffLabel = task?.handedOffFromBotId
    ? `handed off from ${visible(bots.find((b) => b.id === task.handedOffFromBotId)?.name ?? "bot")}`
    : undefined;

  const showLiveActivity = running || activityOpen;
  const latestRunIdForTrace =
    latestRun?.id ?? task?.lastRunId ?? routine?.lastRunId;
  const stopRunId = activeRun?.id;

  const openHandoff = () => {
    if (!task) return;
    const alternate = activeBots.find((b) => b.id !== task.botId);
    setHandoffBotId((alternate ?? activeBots[0])?.id ?? task.botId);
    setHandoffNote("");
    setHandoffOpen(true);
  };

  const saveTitle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task || !onUpdateTask) return;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === task.title) {
      setEditingTitle(false);
      return;
    }
    await onUpdateTask({ taskId: task.id, title: trimmed });
    setEditingTitle(false);
  };

  const submitHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task || !onHandoffTask || !handoffBotId) return;
    const trimmedNote = handoffNote.trim();
    await onHandoffTask({
      taskId: task.id,
      botId: handoffBotId as BotId,
      ...(trimmedNote !== "" ? { note: trimmedNote } : {}),
    });
    setHandoffOpen(false);
    setHandoffNote("");
  };

  const showAttachment = (attachment: Attachment) => {
    setLightbox({
      src: attachmentUrl(attachment.id),
      name:
        attachment.name ??
        (attachment.mediaType.startsWith("image/") ? "Image" : "Attachment"),
    });
  };

  const failuresAt = (messageId: string | undefined) =>
    failedRuns
      .filter((r) =>
        messageId === undefined
          ? !r.triggerMessageId || !shownById.has(r.triggerMessageId)
          : r.triggerMessageId === messageId,
      )
      .map((r) => (
        <RunErrorRow
          key={`error:${r.id}`}
          run={r}
          {...(task && onRunTask && !running
            ? { onRetry: () => void onRunTask(task.id) }
            : {})}
        />
      ));

  const effectiveSend: ChatViewProps["onSend"] =
    onSend ?? (async () => undefined);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      {/* Thread Header */}
      <header className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {task ? (
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    isPendingScheduled
                      ? "border border-border bg-surface-2 text-fg"
                      : task.state === "working"
                        ? "bg-accent/15 text-accent"
                        : "bg-ok/15 text-ok"
                  }`}
                >
                  {isPendingScheduled
                    ? "Scheduled"
                    : task.state === "working"
                      ? "Working"
                      : "Settled"}
                </span>
              ) : routine ? (
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    routine.enabled
                      ? "bg-ok/15 text-ok"
                      : "bg-surface-2 text-muted"
                  }`}
                >
                  {routine.enabled ? "Routine · Active" : "Routine · Paused"}
                </span>
              ) : null}

              <span className="rounded-full border border-border bg-bg px-2 py-0.5 text-[11px] text-fg">
                {botDisplay}
              </span>

              <span
                className={`rounded-full px-2 py-0.5 text-[11px] ${
                  swarmEnabled
                    ? "bg-accent/15 text-accent"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {swarmEnabled ? "Swarm" : "Single agent"}
              </span>

              {creatorLabel ? (
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                  {creatorLabel}
                </span>
              ) : null}

              {handedOffLabel ? (
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                  {handedOffLabel}
                </span>
              ) : null}

              {isPendingScheduled && task.scheduledAt !== undefined ? (
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                  {isOverdueScheduled(task.scheduledAt, now)
                    ? `Overdue · ${formatScheduledTime(task.scheduledAt)}`
                    : task.scheduledAt <= now
                      ? "Starting soon"
                      : `Starts ${formatScheduledTime(task.scheduledAt)}`}
                </span>
              ) : null}

              {isCheckinFuture && task?.checkinAt !== undefined ? (
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                  Next check-in {formatScheduledTime(task.checkinAt)}
                </span>
              ) : null}
            </div>

            {task && editingTitle ? (
              <form
                onSubmit={(e) => void saveTitle(e)}
                className="mt-2 flex flex-wrap items-center gap-2"
              >
                <label htmlFor={`${idBase}-title-edit`} className="sr-only">
                  Task title
                </label>
                <input
                  ref={titleInputRef}
                  id={`${idBase}-title-edit`}
                  type="text"
                  maxLength={TASK_TITLE_MAX}
                  value={titleDraft}
                  disabled={busy}
                  onChange={(e) => setTitleDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingTitle(false);
                  }}
                  className="min-h-11 min-w-0 flex-1 basis-full rounded-card border border-border bg-bg px-2.5 py-1 text-sm font-semibold text-fg sm:min-h-9 sm:basis-auto sm:min-w-[12rem]"
                />
                <button
                  type="submit"
                  disabled={busy || titleDraft.trim() === ""}
                  className={PRIMARY_SMALL}
                >
                  Save
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setEditingTitle(false)}
                  className={COMPACT_BTN}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <div className="mt-1 flex items-center gap-2">
                <h2
                  className="min-w-0 truncate text-base font-semibold text-fg"
                  dir="auto"
                >
                  {visible(task?.title ?? routine?.title ?? "")}
                </h2>
                {task && onUpdateTask ? (
                  <button
                    type="button"
                    aria-label="Rename task"
                    disabled={busy}
                    onClick={() => {
                      setTitleDraft(task.title);
                      setEditingTitle(true);
                    }}
                    className="min-h-7 shrink-0 rounded-card px-1.5 text-xs text-muted hover:bg-surface-2 hover:text-fg"
                  >
                    Edit
                  </button>
                ) : null}
              </div>
            )}

            {routine ? (
              <p className="mt-0.5 text-xs text-muted" dir="auto">
                {visible(routine.cron)} · {visible(routine.timezone)}
                {routine.enabled && routine.nextRunAt !== undefined
                  ? ` · Next: ${formatScheduledTime(routine.nextRunAt)}`
                  : ""}
              </p>
            ) : null}
          </div>

          {/* Action buttons */}
          <div className="flex flex-wrap items-center gap-1.5">
            {task?.sourceConversationId && onOpenSourceChat ? (
              <button
                type="button"
                onClick={() =>
                  onOpenSourceChat(task.sourceConversationId as ConversationId)
                }
                className={COMPACT_BTN}
              >
                ← Source chat
              </button>
            ) : null}

            {task && onHandoffTask && activeBots.length > 0 ? (
              <button
                type="button"
                aria-expanded={handoffOpen}
                disabled={busy}
                onClick={() =>
                  handoffOpen ? setHandoffOpen(false) : openHandoff()
                }
                className={COMPACT_BTN}
              >
                Hand off
              </button>
            ) : null}

            {task && onRunTask && !running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRunTask(task.id)}
                className={COMPACT_BTN}
              >
                Run now
              </button>
            ) : null}

            {running && stopRunId && onStopRun ? (
              <button
                type="button"
                disabled={stoppingRunId === stopRunId}
                onClick={() => onStopRun(stopRunId)}
                className={DANGER_SMALL}
              >
                {stoppingRunId === stopRunId ? "Stopping…" : "Stop"}
              </button>
            ) : null}

            {task && onUpdateTask ? (
              isPendingScheduled ? (
                confirmCancelSchedule ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setConfirmCancelSchedule(false);
                        void onUpdateTask({
                          taskId: task.id,
                          state: "settled",
                        });
                      }}
                      className={DANGER_SMALL}
                    >
                      Confirm cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmCancelSchedule(false)}
                      className={COMPACT_BTN}
                    >
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmCancelSchedule(true)}
                    className={COMPACT_BTN}
                  >
                    Cancel scheduled task
                  </button>
                )
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void onUpdateTask({
                      taskId: task.id,
                      state: task.state === "working" ? "settled" : "working",
                    })
                  }
                  className={COMPACT_BTN}
                >
                  {task.state === "working" ? "Settle" : "Reopen"}
                </button>
              )
            ) : null}

            {task && onDeleteTask ? (
              confirmDelete ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onDeleteTask(task.id)}
                    className={DANGER_SMALL}
                  >
                    Confirm delete
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDelete(false)}
                    className={COMPACT_BTN}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                  className={DANGER_SMALL}
                >
                  Delete
                </button>
              )
            ) : null}

            {routine && onToggleRoutine ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onToggleRoutine(routine)}
                className={COMPACT_BTN}
              >
                {routine.enabled ? "Pause" : "Resume"}
              </button>
            ) : null}

            {routine && onOpenRoutines ? (
              <button
                type="button"
                onClick={onOpenRoutines}
                className={COMPACT_BTN}
              >
                Open Routines
              </button>
            ) : null}
          </div>
        </div>

        {stopError && stopRunId ? (
          <p role="alert" className="text-xs text-danger">
            {stopError}
          </p>
        ) : null}

        {/* Inline Hand off popover/form */}
        {task && handoffOpen ? (
          <form
            aria-label="Hand off task"
            onSubmit={(e) => void submitHandoff(e)}
            className="mt-1 flex flex-col gap-2 rounded-card border border-border bg-bg p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor={`${idBase}-handoff-bot`}
                className="text-xs font-medium text-muted"
              >
                Hand off to
              </label>
              <select
                id={`${idBase}-handoff-bot`}
                aria-label="Hand off to bot"
                value={handoffBotId}
                disabled={busy}
                onChange={(e) => setHandoffBotId(e.currentTarget.value)}
                className="min-h-9 flex-1 rounded-card border border-border bg-surface px-2.5 text-sm text-fg"
              >
                {activeBots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {visible(b.name)}
                    {b.id === task.botId ? " (current)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <label htmlFor={`${idBase}-handoff-note`} className="sr-only">
              Handoff note
            </label>
            <textarea
              id={`${idBase}-handoff-note`}
              rows={2}
              maxLength={TASK_NOTE_MAX}
              value={handoffNote}
              disabled={busy}
              placeholder="Optional note or instructions for the receiving bot…"
              onChange={(e) => setHandoffNote(e.currentTarget.value)}
              className="w-full rounded-card border border-border bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setHandoffOpen(false)}
                className={COMPACT_BTN}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || !handoffBotId}
                className={PRIMARY_SMALL}
              >
                Send handoff
              </button>
            </div>
          </form>
        ) : null}
      </header>

      {/* Scrollable Thread Transcript + Live Activity + FlowCards */}
      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {shown.length === 0 ? (
            <div className="rounded-card border border-border bg-surface p-4 text-sm">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {task
                  ? isPendingScheduled && task.scheduledAt !== undefined
                    ? isOverdueScheduled(task.scheduledAt, now)
                      ? `Overdue · scheduled for ${formatScheduledTime(task.scheduledAt)}`
                      : `Scheduled for ${formatScheduledTime(task.scheduledAt)}`
                    : "Task prompt"
                  : "Routine prompt"}
              </p>
              <p
                className="mt-2 whitespace-pre-wrap break-words text-fg"
                dir="auto"
              >
                {visibleProse(task?.prompt ?? routine?.prompt ?? "")}
              </p>
            </div>
          ) : (
            <ol
              aria-label="Task thread messages"
              className="flex flex-col gap-3"
            >
              {shown.map((message, index) => (
                <div key={message.id} className="contents">
                  {isBoundaryMessage(message) ? (
                    <ContextDivider
                      boundary={
                        message.boundary as NonNullable<Message["boundary"]>
                      }
                      at={message.createdAt}
                    />
                  ) : (
                    <MessageRow
                      message={message}
                      last={index === lastReply}
                      live={isBubbleRun(activeRun) ? "idle" : liveAvatarState}
                      bot={bot}
                      userAvatar={userAvatar}
                      devices={devices}
                      stepsByRun={stepsByRun}
                      voiceTts={false}
                      xPosts={undefined}
                      doneAnimationRunId={undefined}
                      onDone={undefined}
                      onOpenTrace={onOpenTrace}
                      showAttachment={showAttachment}
                      dayDivider={dayDividers.get(message.id)}
                    />
                  )}
                  {failuresAt(message.id)}
                </div>
              ))}
              {failuresAt(undefined)}
            </ol>
          )}

          {shown.length === 0 && failedRuns.length > 0 ? (
            <ol aria-label="Run failures" className="flex flex-col gap-3">
              {failuresAt(undefined)}
            </ol>
          ) : null}

          {isBubbleRun(activeRun) ? (
            <div className="flex justify-start">
              <ThoughtBubble onOpen={() => onOpenTrace?.(activeRun.id)} />
            </div>
          ) : null}

          {/* Inline Live Activity / Trace Stream */}
          {latestRun || latestSteps.length > 0 ? (
            <section
              aria-label="Live activity"
              className="rounded-card border border-border bg-surface p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {running ? (
                    <span
                      aria-hidden="true"
                      className="size-2 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
                    />
                  ) : null}
                  <span className="text-xs font-semibold text-fg">
                    {running
                      ? "Live activity"
                      : `Latest run activity (${latestSteps.length} step${latestSteps.length === 1 ? "" : "s"})`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {!running ? (
                    <button
                      type="button"
                      aria-expanded={activityOpen}
                      onClick={() => setActivityOpen((o) => !o)}
                      className={COMPACT_BTN}
                    >
                      {activityOpen ? "Hide activity" : "Show activity"}
                    </button>
                  ) : null}
                  {latestRunIdForTrace && onOpenTrace ? (
                    <button
                      type="button"
                      onClick={() => onOpenTrace(latestRunIdForTrace)}
                      className={COMPACT_BTN}
                    >
                      Full trace
                    </button>
                  ) : null}
                </div>
              </div>
              {showLiveActivity ? (
                <div className="mt-3 text-sm">
                  <TraceStepList
                    steps={latestSteps}
                    devices={devices}
                    approvals={approvals}
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Inline Approvals / Secrets / Browser & Desktop Help / Quarantine */}
          <ul
            aria-label="Task interactions"
            className="flex flex-col gap-3 empty:hidden"
          >
            <FlowCards
              approvals={approvals}
              onApproval={onApproval}
              busyApprovalId={busyApprovalId}
              approvalError={approvalError}
              devices={devices}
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
              bots={bots}
              now={now}
              screenSessions={screenSessions}
              onEndScreenSession={onEndScreenSession}
              busyScreenSessionKey={busyScreenSessionKey}
              screenSessionError={screenSessionError}
              secretRequests={flowSecretRequests}
              onSecretSubmit={onSecretSubmit}
              onSecretCancel={onSecretCancel}
              busySecretId={busySecretId}
              secretError={secretError}
              quarantines={quarantines}
              onQuarantineKeep={onQuarantineKeep}
              onQuarantineDiscard={onQuarantineDiscard}
              busyQuarantineId={busyQuarantineId}
              quarantineError={quarantineError}
            />
          </ul>
        </div>
      </div>

      {/* Bottom Composer for mid-run steering & follow-ups */}
      <Composer
        voice={undefined}
        enabled={activeConvId !== undefined}
        onSend={effectiveSend}
        {...(upload !== undefined ? { upload } : {})}
        draftKey={activeConvId ? `task:${activeConvId}` : undefined}
        clock={clock}
        devices={devices}
        onTyping={NOOP_TYPING}
        share={undefined}
        onShareApplied={undefined}
        steering={running}
        steerTo={bot?.name}
      />

      {trace && onOpenTrace ? (
        <TracePanel
          trace={trace}
          devices={devices}
          approvals={approvals}
          onClose={() => onOpenTrace(undefined)}
          onStop={onStopRun}
          stopping={stoppingRunId === trace.runId}
          stopError={stopError}
        />
      ) : null}

      {lightbox ? (
        <ImageLightbox
          src={lightbox.src}
          name={lightbox.name}
          onClose={() => setLightbox(undefined)}
        />
      ) : null}
    </div>
  );
}
