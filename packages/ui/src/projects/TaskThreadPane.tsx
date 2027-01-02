import type { HubClient, ScreenSessionGrant } from "@bokybot/client";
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
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { attachmentUrl } from "../chat/AttachmentList.tsx";
import { avatarState, failedSinceSuccess } from "../chat/activity.ts";
import type { BrainSourceProvider } from "../chat/brain-label.ts";
import { Composer } from "../chat/Composer.tsx";
import type { Upload } from "../chat/ComposerAttachments.tsx";
import { ContextDivider } from "../chat/ContextDivider.tsx";
import { FlowCards } from "../chat/FlowCards.tsx";
import { MenuItem, RunErrorRow } from "../chat/header-parts.tsx";
import { ImageLightbox } from "../chat/ImageLightbox.tsx";
import { JumpToLatestButton } from "../chat/JumpToLatestButton.tsx";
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
import { useChatScroll } from "../chat/use-chat-scroll.ts";
import { describeSchedule } from "../connectors/RoutinesPanel.tsx";
import { visible } from "../shared/text.ts";
import { useBackDismiss } from "../shell/nav-layer.ts";
import { type SecretAnswer, sudoCardCleared } from "../vault/SecretCard.tsx";
import { TaskAgentsPanel } from "./TaskAgentsSummary.tsx";
import { TaskProgressBar } from "./TaskProgressBar.tsx";
import {
  formatScheduledTime,
  isOverdueScheduled,
  isPendingScheduledTask,
  isQueuedTask,
  taskBrainLabel,
  taskLaneLabel,
} from "./task-state.ts";

const PILL =
  "inline-block max-w-full shrink-0 truncate whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-4";
const COMPACT_BTN_BASE =
  "min-h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-card border border-border bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50 md:min-h-9";
const COMPACT_BTN = `inline-flex ${COMPACT_BTN_BASE}`;
const PRIMARY_SMALL =
  "inline-flex min-h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-card bg-accent px-3 py-1 text-xs font-medium text-accent-fg disabled:opacity-50 md:min-h-9";
const DANGER_SMALL_BASE =
  "min-h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-card border border-danger/40 bg-danger/10 px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50 md:min-h-9";
const DANGER_SMALL = `inline-flex ${DANGER_SMALL_BASE}`;
const WIDE = "hidden @2xl/taskhead:inline-flex";
const NARROW = "@2xl/taskhead:hidden";
const COMPACT_BTN_WIDE = `${WIDE} ${COMPACT_BTN_BASE}`;
const DANGER_SMALL_WIDE = `${WIDE} ${DANGER_SMALL_BASE}`;

const NOOP_TYPING = () => {};

function visibleProse(text: string): string {
  return text
    .split("\n")
    .map((line) => visible(line.replace(/\t/g, "  ")))
    .join("\n");
}

export interface TaskThreadPaneProps {
  client?: Pick<HubClient, "watchScreenPreview"> | undefined;
  task?: Task | undefined;
  routine?: Routine | undefined;
  bots: readonly Bot[];
  providers?: readonly BrainSourceProvider[] | undefined;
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
  onSelectTask?: ((taskId: TaskId) => void) | undefined;
  onOpenRoutines?: (() => void) | undefined;
  /** Mobile back action integrated into the thread header (and empty state). */
  onBack?: (() => void) | undefined;
  onSend?: ChatViewProps["onSend"] | undefined;
  /** Optional override for expanding inline activity by default in tests. */
  defaultActivityOpen?: boolean | undefined;
  /** Whether the task thread pane is currently visible (handles mobile `hidden -> flex`). */
  paneVisible?: boolean | undefined;
}

export function TaskThreadPane({
  task,
  routine,
  bots,
  providers,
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
  onSelectTask,
  onOpenRoutines,
  onBack,
  onSend,
  defaultActivityOpen = false,
  paneVisible = true,
  client,
}: TaskThreadPaneProps) {
  const idBase = useId();
  const menuId = `${idBase}-more-menu`;
  const now = (clock ?? Date.now)();

  const activeConvId = task?.conversationId ?? routine?.conversationId;
  const activeBotId = task?.botId ?? routine?.botId;
  const bot = activeBotId ? bots.find((b) => b.id === activeBotId) : undefined;
  const activeBots = bots.filter((b) => b.archivedAt === undefined);

  const [moreOpen, setMoreOpen] = useState(false);
  const closeMoreMenu = useCallback(() => setMoreOpen(false), []);
  useBackDismiss(moreOpen, closeMoreMenu, "task-more");
  useEffect(() => {
    if (busy) setMoreOpen(false);
  }, [busy]);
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
    setMoreOpen(false);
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

  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmDelete) {
      cancelDeleteRef.current?.focus();
    }
  }, [confirmDelete]);

  const moreContainerRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const visibleMenuItems = useCallback(
    (): HTMLElement[] =>
      [
        ...(moreMenuRef.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"]',
        ) ?? []),
      ].filter((el) => window.getComputedStyle(el).display !== "none"),
    [],
  );

  useEffect(() => {
    if (!moreOpen) return;
    visibleMenuItems()[0]?.focus();
    const onPointer = (event: MouseEvent) => {
      if (moreContainerRef.current?.contains(event.target as Node)) return;
      setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen, visibleMenuItems]);

  const onMoreMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      setMoreOpen(false);
      return;
    }
    const items = visibleMenuItems();
    if (items.length === 0) return;
    if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "ArrowDown"
        ? (at + 1) % items.length
        : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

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

  const lastShown = shown.at(-1);
  const lastShownKey = lastShown
    ? `${lastShown.id}:${lastShown.text.length}:${lastShown.attachments?.length ?? 0}:${lastShown.desktops?.length ?? 0}:${lastShown.final ? 1 : 0}`
    : undefined;
  const scroll = useChatScroll({
    resetKey: task?.id ?? routine?.id,
    visible: paneVisible,
    itemCount: shown.length,
    firstItemKey: shown[0]?.id,
    lastItemKey: lastShownKey,
    contentSignal: `${latestSteps.length}:${running ? 1 : 0}:${asking ? 1 : 0}:${failedRuns.length}`,
  });

  if (!task && !routine) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
        {onBack ? (
          <header className="flex shrink-0 items-center border-b border-border bg-surface px-3 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1.5 md:hidden">
            <button
              type="button"
              aria-label="Back to tasks"
              onClick={onBack}
              className="-ms-1.5 inline-flex min-h-11 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-card px-2 text-sm font-medium text-accent hover:bg-surface-2"
            >
              <span aria-hidden="true" className="rtl:rotate-180">
                ‹
              </span>
              <span>Tasks</span>
            </button>
          </header>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-base font-medium text-fg">No task selected</p>
          <p className="max-w-sm text-sm text-muted">
            Choose a background task on the left or create a new one to watch
            its progress and steer it live.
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
      </div>
    );
  }

  const swarmEnabled = activeBotId ? swarmByBot[activeBotId] === true : false;
  const botDisplay = bot ? visible(bot.name) : (activeBotId ?? "Bot");
  const isPendingScheduled =
    task !== undefined && isPendingScheduledTask(task, latestRun?.status);
  const isQueued = task !== undefined && isQueuedTask(task, latestRun?.status);
  const laneLabel = task ? taskLaneLabel(task.lane) : undefined;
  const isCheckinFuture = task?.checkinAt !== undefined && task.checkinAt > now;

  const creatorBotId =
    task?.createdBy.kind === "bot" ? task.createdBy.botId : undefined;
  const creatorLabel = creatorBotId
    ? `from ${visible(bots.find((b) => b.id === creatorBotId)?.name ?? "bot")}`
    : undefined;
  const handedOffLabel = task?.handedOffFromBotId
    ? `handed off from ${visible(bots.find((b) => b.id === task.handedOffFromBotId)?.name ?? "bot")}`
    : undefined;

  const hasPendingApproval = (approvals ?? []).some(
    (a) => a.status === "pending",
  );
  const hasPendingPerson =
    (secretRequests ?? []).some((r) => r.status === "pending") ||
    (browserHelps ?? []).some(
      (h) => h.status === "waiting" || h.status === "watching",
    ) ||
    (desktopHelps ?? []).some((h) => h.status === "waiting");

  const showLiveActivity = running || activityOpen;
  const latestRunIdForTrace =
    latestRun?.id ?? task?.lastRunId ?? routine?.lastRunId;
  const stopRunId = activeRun?.id;

  const titleText = visible(task?.title ?? routine?.title ?? "");
  const canRename = Boolean(task && onUpdateTask);
  const canHandoff = Boolean(task && onHandoffTask && activeBots.length > 0);
  const canDelete = Boolean(task && onDeleteTask);
  const hasOverflowActions = canRename || canHandoff || canDelete;

  const startRename = () => {
    if (!task) return;
    setMoreOpen(false);
    setHandoffOpen(false);
    setConfirmDelete(false);
    setConfirmCancelSchedule(false);
    setTitleDraft(task.title);
    setEditingTitle(true);
  };

  const openHandoff = () => {
    if (!task) return;
    setMoreOpen(false);
    setEditingTitle(false);
    setConfirmDelete(false);
    setConfirmCancelSchedule(false);
    const alternate = activeBots.find((b) => b.id !== task.botId);
    setHandoffBotId((alternate ?? activeBots[0])?.id ?? task.botId);
    setHandoffNote("");
    setHandoffOpen(true);
  };

  const startConfirmDelete = () => {
    setMoreOpen(false);
    setEditingTitle(false);
    setHandoffOpen(false);
    setConfirmCancelSchedule(false);
    setConfirmDelete(true);
  };

  const startConfirmCancelSchedule = () => {
    setMoreOpen(false);
    setEditingTitle(false);
    setHandoffOpen(false);
    setConfirmDelete(false);
    setConfirmCancelSchedule(true);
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

  const effectiveSend: ChatViewProps["onSend"] = async (
    text,
    attachmentIds,
    clientMessageId,
    replyToMessageId,
  ) => {
    scroll.pinToLatest();
    if (!onSend) return undefined;
    if (replyToMessageId !== undefined) {
      return await onSend(
        text,
        attachmentIds,
        clientMessageId,
        replyToMessageId,
      );
    }
    return await onSend(text, attachmentIds, clientMessageId);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      {/* Thread Header */}
      <header className="@container/taskhead relative z-20 shrink-0 border-b border-border bg-surface px-3 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1.5 md:px-4 md:py-3">
        <div className="grid grid-cols-1 gap-y-1 @2xl/taskhead:grid-cols-[minmax(0,1fr)_auto] @2xl/taskhead:gap-x-3">
          {/* Row 1: Navigation, Title, Wide Edit, and Narrow Overflow Menu */}
          <div className="flex min-w-0 items-center gap-1.5">
            {onBack ? (
              <button
                type="button"
                aria-label="Back to tasks"
                onClick={onBack}
                className="-ms-1.5 inline-flex min-h-11 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-card px-2 text-sm font-medium text-accent hover:bg-surface-2 md:hidden"
              >
                <span aria-hidden="true" className="rtl:rotate-180">
                  ‹
                </span>
                <span>Tasks</span>
              </button>
            ) : null}

            {task && editingTitle ? (
              <form
                onSubmit={(e) => void saveTitle(e)}
                className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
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
                  className="min-h-11 min-w-0 flex-1 rounded-card border border-border bg-bg px-2.5 py-1 text-sm font-semibold text-fg md:min-h-9"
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
              <>
                <h2
                  className="min-w-0 flex-1 line-clamp-2 text-[15px] leading-5 font-semibold text-fg md:truncate md:text-base"
                  dir="auto"
                  title={titleText}
                >
                  {titleText}
                </h2>
                {canRename ? (
                  <button
                    type="button"
                    aria-label="Rename task"
                    disabled={busy}
                    onClick={startRename}
                    className={`${WIDE} min-h-7 shrink-0 items-center rounded-card px-1.5 text-xs text-muted hover:bg-surface-2 hover:text-fg`}
                  >
                    Edit
                  </button>
                ) : null}
                {hasOverflowActions ? (
                  <div
                    ref={moreContainerRef}
                    className={`relative shrink-0 ${NARROW}`}
                  >
                    <button
                      ref={moreButtonRef}
                      type="button"
                      aria-label="More task actions"
                      aria-haspopup="menu"
                      aria-expanded={moreOpen}
                      aria-controls={menuId}
                      disabled={busy}
                      onClick={() => setMoreOpen((open) => !open)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-card border border-border bg-bg text-sm font-semibold text-fg hover:bg-surface-2 disabled:opacity-50"
                    >
                      <span aria-hidden="true">•••</span>
                    </button>
                    {moreOpen ? (
                      <div
                        ref={moreMenuRef}
                        id={menuId}
                        role="menu"
                        aria-label="More task actions"
                        onKeyDown={onMoreMenuKeyDown}
                        className="absolute end-0 top-full z-30 mt-1 flex w-56 max-w-[calc(100vw-1.5rem)] flex-col gap-0.5 rounded-card border border-border bg-surface p-1 shadow-lg"
                      >
                        {canRename ? (
                          <MenuItem
                            icon={
                              <path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.2 13l-2.7.7.7-2.7 8.1-8.3Z" />
                            }
                            disabled={busy}
                            className="whitespace-nowrap"
                            onClick={startRename}
                          >
                            Rename task
                          </MenuItem>
                        ) : null}
                        {canHandoff ? (
                          <MenuItem
                            icon={<path d="M3 8h10m-3.5-3.5L13 8l-3.5 3.5" />}
                            disabled={busy}
                            className="whitespace-nowrap"
                            onClick={openHandoff}
                          >
                            Hand off
                          </MenuItem>
                        ) : null}
                        {canDelete ? (
                          <MenuItem
                            icon={
                              <path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5" />
                            }
                            danger
                            disabled={busy}
                            className="whitespace-nowrap"
                            onClick={startConfirmDelete}
                          >
                            Delete
                          </MenuItem>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>

          {/* Row 2: Metadata pills (never wrap letter-by-letter) */}
          <ul
            aria-label="Task details"
            className="flex min-w-0 flex-wrap items-center gap-1"
          >
            {task ? (
              <li
                className={`${PILL} font-medium ${
                  isQueued
                    ? "bg-warning/15 text-warning"
                    : isPendingScheduled
                      ? "border border-border bg-surface-2 text-fg"
                      : task.state === "working"
                        ? "bg-accent/15 text-accent"
                        : task.outcome === "not_completed"
                          ? "bg-warning/15 text-warning"
                          : "bg-ok/15 text-ok"
                }`}
              >
                {isQueued
                  ? task.queuePosition !== undefined
                    ? `Queued #${task.queuePosition}`
                    : "Queued"
                  : isPendingScheduled
                    ? "Scheduled"
                    : task.state === "working"
                      ? "Working"
                      : task.outcome === "not_completed"
                        ? "Not completed"
                        : "Settled"}
              </li>
            ) : routine ? (
              <li
                className={`${PILL} font-medium ${
                  routine.enabled
                    ? "bg-ok/15 text-ok"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {routine.enabled ? "Routine · Active" : "Routine · Paused"}
              </li>
            ) : null}

            <li
              className={`${PILL} border border-border bg-bg text-fg`}
              title={botDisplay}
            >
              {botDisplay}
            </li>

            <li
              className={`${PILL} ${
                swarmEnabled
                  ? "bg-accent/15 text-accent"
                  : "bg-surface-2 text-muted"
              }`}
            >
              {swarmEnabled ? "Swarm" : "Single agent"}
            </li>

            {laneLabel ? (
              <li
                className={`${PILL} ${
                  task?.lane === "quick"
                    ? "bg-ok/15 text-ok"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {laneLabel} lane
              </li>
            ) : null}

            {task?.brainOverride ? (
              <li
                data-testid="task-thread-brain-override"
                className={`${PILL} bg-accent/15 text-accent`}
                title={`Task brain override (differs from bot default): ${visible(taskBrainLabel(task.brainOverride, providers) ?? "")}`}
              >
                Brain:{" "}
                {visible(taskBrainLabel(task.brainOverride, providers) ?? "")}
              </li>
            ) : null}

            {task?.activeBackupBrain ? (
              <li
                data-testid="task-thread-backup-brain"
                className={`${PILL} bg-warning/15 text-warning`}
                title={`Running on backup brain: ${visible(taskBrainLabel(task.activeBackupBrain, providers) ?? "")}`}
              >
                Backup:{" "}
                {visible(
                  taskBrainLabel(task.activeBackupBrain, providers) ?? "",
                )}
              </li>
            ) : null}

            {creatorLabel ? (
              <li
                className={`${PILL} bg-surface-2 text-muted`}
                title={creatorLabel}
              >
                {creatorLabel}
              </li>
            ) : null}

            {handedOffLabel ? (
              <li
                className={`${PILL} bg-surface-2 text-muted`}
                title={handedOffLabel}
              >
                {handedOffLabel}
              </li>
            ) : null}

            {isPendingScheduled && task.scheduledAt !== undefined ? (
              <li className={`${PILL} bg-surface-2 text-muted`}>
                {isOverdueScheduled(task.scheduledAt, now)
                  ? `Overdue · ${formatScheduledTime(task.scheduledAt)}`
                  : task.scheduledAt <= now
                    ? "Starting soon"
                    : `Starts ${formatScheduledTime(task.scheduledAt)}`}
              </li>
            ) : null}

            {isCheckinFuture && task?.checkinAt !== undefined ? (
              <li className={`${PILL} bg-surface-2 text-muted`}>
                Next check-in {formatScheduledTime(task.checkinAt)}
              </li>
            ) : null}

            {routine ? (
              <>
                <li
                  className={`${PILL} bg-surface-2 text-muted`}
                  dir="auto"
                  title={visible(routine.cron)}
                >
                  {describeSchedule(routine.cron)}
                </li>
                <li
                  className={`${PILL} bg-surface-2 text-muted`}
                  dir="auto"
                  title={visible(routine.timezone)}
                >
                  {visible(routine.timezone)}
                </li>
                {routine.enabled && routine.nextRunAt !== undefined ? (
                  <li className={`${PILL} bg-surface-2 text-muted`}>
                    Next: {formatScheduledTime(routine.nextRunAt)}
                  </li>
                ) : null}
              </>
            ) : null}
          </ul>

          {/* Row 3: Action buttons (right column at @2xl/taskhead, single compact row on narrow) */}
          {/* biome-ignore lint/a11y/useSemanticElements: header action bar is a button group, not a form fieldset */}
          <div
            role="group"
            aria-label="Task actions"
            className="flex flex-wrap items-center gap-1.5 empty:hidden @2xl/taskhead:col-start-2 @2xl/taskhead:row-start-1 @2xl/taskhead:row-span-2 @2xl/taskhead:self-start @2xl/taskhead:justify-end"
          >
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

            {canHandoff ? (
              <button
                type="button"
                aria-expanded={handoffOpen}
                disabled={busy}
                onClick={() =>
                  handoffOpen ? setHandoffOpen(false) : openHandoff()
                }
                className={COMPACT_BTN_WIDE}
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
                confirmCancelSchedule ? null : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={startConfirmCancelSchedule}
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

            {canDelete && !confirmDelete ? (
              <button
                type="button"
                disabled={busy}
                onClick={startConfirmDelete}
                className={DANGER_SMALL_WIDE}
              >
                Delete
              </button>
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

        {/* Live granular task progress bar (determinate checklist / indeterminate activity / state HUD) */}
        {task ? (
          <TaskProgressBar
            task={task}
            latestRun={latestRun}
            needsApproval={hasPendingApproval}
            needsPerson={hasPendingPerson}
            variant="detailed"
            clock={clock}
          />
        ) : null}

        {/* Live & persisted swarm / subagent breakdown (hidden on ordinary single-agent tasks) */}
        {task?.agents ? (
          <TaskAgentsPanel agents={task.agents} onSelectTask={onSelectTask} />
        ) : null}

        {/* Row 4: Active inline confirmations, errors, and handoff form */}
        {task && confirmDelete && onDeleteTask ? (
          // biome-ignore lint/a11y/useSemanticElements: inline delete confirmation strip is an action group, not a form fieldset
          <div
            role="group"
            aria-label="Confirm delete task"
            className="mt-1.5 flex flex-wrap items-center justify-end gap-2 rounded-card border border-danger/30 bg-danger/5 px-2.5 py-1.5"
          >
            <span className="min-w-0 flex-1 text-xs font-medium text-fg">
              Delete this task?
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onDeleteTask(task.id)}
              className={DANGER_SMALL}
            >
              Confirm delete
            </button>
            <button
              ref={cancelDeleteRef}
              type="button"
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
              className={COMPACT_BTN}
            >
              Cancel
            </button>
          </div>
        ) : null}

        {task && confirmCancelSchedule && onUpdateTask ? (
          // biome-ignore lint/a11y/useSemanticElements: inline schedule-cancel confirmation strip is an action group, not a form fieldset
          <div
            role="group"
            aria-label="Confirm cancel scheduled task"
            className="mt-1.5 flex flex-wrap items-center justify-end gap-2 rounded-card border border-danger/30 bg-danger/5 px-2.5 py-1.5"
          >
            <span className="min-w-0 flex-1 text-xs font-medium text-fg">
              Cancel this scheduled task?
            </span>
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
          </div>
        ) : null}

        {stopError && stopRunId ? (
          <p role="alert" className="mt-1.5 text-xs text-danger">
            {stopError}
          </p>
        ) : null}

        {/* Inline Hand off popover/form */}
        {task && handoffOpen ? (
          <form
            aria-label="Hand off task"
            onSubmit={(e) => void submitHandoff(e)}
            className="mt-1.5 flex max-h-[45dvh] flex-col gap-2 overflow-y-auto rounded-card border border-border bg-bg p-3"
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
                className="min-h-11 min-w-0 flex-1 rounded-card border border-border bg-surface px-2.5 text-sm text-fg md:min-h-9"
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
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scroll.scrollerRef}
          style={scroll.pinned ? { overflowAnchor: "none" } : undefined}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4"
        >
          <div
            ref={scroll.contentRef}
            className="mx-auto flex max-w-3xl flex-col gap-4"
          >
            {isQueued && task ? (
              <div
                data-testid="task-queued-banner"
                className="rounded-card border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-fg"
              >
                Waiting in the Hub queue
                {task.queuePosition !== undefined
                  ? ` (#${task.queuePosition}`
                  : ""}
                {task.queuePosition !== undefined
                  ? laneLabel
                    ? ` · ${laneLabel} lane)`
                    : ")"
                  : laneLabel
                    ? ` (${laneLabel} lane)`
                    : ""}{" "}
                — will start automatically as soon as a slot opens.
              </div>
            ) : null}

            {shown.length === 0 ? (
              <div className="rounded-card border border-border bg-surface p-4 text-sm">
                <p className="text-xs font-medium uppercase tracking-wide text-muted">
                  {task
                    ? isQueued
                      ? task.queuePosition !== undefined
                        ? `Queued #${task.queuePosition} in Hub scheduler`
                        : "Queued in Hub scheduler"
                      : isPendingScheduled && task.scheduledAt !== undefined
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
                        run={
                          message.runId && Object.hasOwn(runs, message.runId)
                            ? runs[message.runId]
                            : undefined
                        }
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
        <JumpToLatestButton
          visible={scroll.showJumpToLatest}
          unseenCount={scroll.unseenCount}
          onClick={scroll.jumpToLatest}
        />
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
          providers={providers}
          approvals={approvals}
          onClose={() => onOpenTrace(undefined)}
          onStop={onStopRun}
          stopping={stoppingRunId === trace.runId}
          stopError={stopError}
          client={client}
          conversationId={activeConvId}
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
