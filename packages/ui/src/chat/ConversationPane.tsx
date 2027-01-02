/**
 * The open conversation (U-03, U-14, OB-61): the header with its brain popout and "…"
 * menu, the transcript with its cards, and the composer, extracted from `ChatView.tsx`
 * (RF-16). It takes its data and send function as props, exactly as `ChatView` did.
 *
 * Titles and message text are untrusted (INV-21): rendered as text or through the
 * markdown subset, never as HTML.
 */
import type { ScreenSessionGrant } from "@bokybot/client";
import type {
  Approval,
  ApprovalScope,
  Attachment,
  Bot,
  BotBrain,
  BrowserHelp,
  Conversation,
  DesktopHelp,
  Device,
  Message,
  Run,
  SecretQuarantine,
  SecretRequest,
  SecretUse,
  TraceStep,
} from "@bokybot/protocol";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  hasAndroidFeature,
  useAndroidBridge,
} from "../android/android-bridge.ts";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { ExpirySelect } from "../bots/BotChats.tsx";
import type { State } from "../bots/pixel-avatar.ts";
import { isTosBanRiskCancelled } from "../bots/TosSharingWarning.tsx";
import { BrainPicker, brainOfBot, sameBrain } from "../brains/BrainPicker";
import { browserHelpMinutesLeft } from "../devices/BrowserHelpCard.tsx";
import { desktopHelpMinutesLeft } from "../devices/DesktopHelpCard.tsx";
import { screenSessionMinutesLeft } from "../devices/ScreenSessionNotice.tsx";
import { isPending } from "../quarantine/quarantine.ts";
import { Markdown } from "../shared/markdown.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
import { useNav } from "../shell/nav-history.ts";
import { usePowerUser } from "../shell/power-user-context.tsx";
import { type SecretAnswer, sudoCardCleared } from "../vault/SecretCard.tsx";
import { ActiveTasksPill } from "./ActiveTasksPill.tsx";
import { attachmentUrl } from "./AttachmentList.tsx";
import { BotSwitcherMenu } from "./BotSwitcherMenu.tsx";
import { brainLabel, runModelInfo } from "./brain-label.ts";
import { ChatDesktopControl } from "./ChatDesktopControl.tsx";
import type { ChatVoice } from "./ChatVoice.tsx";
import { Composer } from "./Composer.tsx";
import type { Upload } from "./ComposerAttachments.tsx";
import { ComposerBrainPill } from "./ComposerBrainPill.tsx";
import { ContextDivider } from "./ContextDivider.tsx";
import { ExternalAppBadge } from "./ExternalAppBadge.tsx";
import { FlowCards } from "./FlowCards.tsx";
import {
  BRAIN_ICON,
  brainSummary,
  ChatThreadBadge,
  HeaderButton,
  MenuItem,
  RestartNote,
  RunErrorRow,
  resolveChatThread,
} from "./header-parts.tsx";
import { useHistoryLightbox } from "./history-lightbox.ts";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { JumpToLatestButton } from "./JumpToLatestButton.tsx";
import { LiveSupervisionBar } from "./LiveSupervisionBar.tsx";
import { MessageRow } from "./MessageRow.tsx";
import { visibleMessages } from "./messages.ts";
import { type ReplyTarget, toReplyTarget } from "./reply.ts";
import { isBubbleRun, ThoughtBubble } from "./ThoughtBubble.tsx";
import { TracePanel, type TraceView } from "./TracePanel.tsx";
import { messageDayLabels } from "./timestamp.ts";
import { DEFAULT_TOPIC_DAYS, topicExpiryDays, topicTitle } from "./topics.ts";
import type { ChatViewProps, ComposerSeed } from "./types.ts";
import { useChatScroll } from "./use-chat-scroll.ts";

const WELCOME_STARTERS = [
  "What can you help me with?",
  "Show me what tools and skills you have",
  "Help me summarize or organize a task",
] as const;

export function ConversationPane({
  voice,
  selected,
  starting,
  headerBot,
  messages,
  onBack,
  onSend,
  upload,
  initialComposer,
  activeRun,
  liveText,
  headerExtras,
  composerAccessory,
  failedRuns,
  lastRun,
  approvals,
  onApproval,
  busyApprovalId,
  approvalError,
  browserHelps,
  onTakeOver,
  busyBrowserHelpId,
  browserHelpError,
  desktopHelps,
  onDesktopOpen,
  onDesktopDone,
  openedDesktopHelpId,
  busyDesktopHelpId,
  desktopHelpError,
  screenSessions,
  onEndScreenSession,
  busyScreenSessionKey,
  screenSessionError,
  secretRequests,
  onSecretSubmit,
  onSecretCancel,
  busySecretId,
  secretError,
  quarantines,
  onQuarantineKeep,
  onQuarantineDiscard,
  busyQuarantineId,
  quarantineError,
  devices,
  desktops,
  onDesktopStart,
  onDesktopStop,
  onDesktopRefresh,
  onDesktopOpenBox,
  openDesktopWindow,
  initialDesktopOpen,
  stepsByRun,
  trace,
  onOpenTrace,
  onStopRun,
  stoppingRunId,
  stopError,
  onOpenSettings,
  bots,
  doneAnimationRunId,
  onDoneAnimationComplete,
  live,
  userAvatar,
  now,
  clock,
  draftKey,
  onTyping,
  providers,
  onNewTopic,
  onOpenChats,
  botTopics = [],
  mainChat,
  mainSelected,
  mainState = "idle",
  topicStateOf,
  unread,
  onSelectMain,
  onSelectTopic,
  initialMoreOpen,
  autoEditTopic,
  onAutoEditHandled,
  onUpdateTopic,
  onDeleteTopic,
  onRestart,
  onCompact,
  share,
  onShareApplied,
  onChangeBrain,
  brainClient,
  client,
  me,
  xPosts,
  taskByConversation,
  runs,
  activeBotTasks,
  onOpenTask,
  visible = true,
}: {
  providers: ChatViewProps["providers"];
  /** OB-61: opens the "New topical chat" form for the bot in view. */
  onNewTopic: (() => void) | undefined;
  /** OB-61: opens the chats drawer from the phone header. */
  onOpenChats: (() => void) | undefined;
  /** Active bot's live topical chats (newest first), for the bot-name header switcher. */
  botTopics?: readonly Conversation[] | undefined;
  /** Active bot's live main conversation, if created yet. */
  mainChat?: Conversation | undefined;
  /** Whether the currently open pane is the bot's main chat (or fresh main draft). */
  mainSelected?: boolean | undefined;
  /** Live avatar state for the bot's main chat row in the switcher dropdown. */
  mainState?: State | undefined;
  /** Per-topic live state for rows in the switcher dropdown. */
  topicStateOf?: ((id: Conversation["id"]) => State) | undefined;
  /** Unread indicators keyed by conversation id. */
  unread?: Readonly<Record<string, true>> | undefined;
  /** Switches immediately to the active bot's main chat. */
  onSelectMain?: (() => void) | undefined;
  /** Switches to one of the active bot's topical chats. */
  onSelectTopic?: ((id: Conversation["id"]) => void) | undefined;
  /** OB-70: opens the header's "…" menu on the first paint (the visual proof). */
  initialMoreOpen: boolean | undefined;
  /** Opens the header's topic editor right away (mobile after creating a new topical chat). */
  autoEditTopic?: boolean | undefined;
  onAutoEditHandled?: (() => void) | undefined;
  /** Injected clock for the composer's 10-minute draft TTL. */
  clock?: (() => number) | undefined;
  /** Storage key for the composer's unsent draft. */
  draftKey?: string | undefined;
  onUpdateTopic: ChatViewProps["onUpdateTopic"];
  onDeleteTopic: ChatViewProps["onDeleteTopic"];
  onRestart: ChatViewProps["onRestart"];
  onCompact?: ChatViewProps["onCompact"];
  share: ChatViewProps["share"];
  onShareApplied: ChatViewProps["onShareApplied"];
  onChangeBrain: ChatViewProps["onChangeBrain"];
  brainClient: ChatViewProps["brainClient"];
  client?: ChatViewProps["client"];
  me: ChatViewProps["me"];
  xPosts: ChatViewProps["xPosts"];
  taskByConversation?: ChatViewProps["taskByConversation"];
  runs?: ChatViewProps["runs"];
  activeBotTasks?: ChatViewProps["activeBotTasks"];
  onOpenTask?: ChatViewProps["onOpenTask"];
  voice: ChatVoice | undefined;
  selected: Conversation | undefined;
  starting: Bot | undefined;
  /**
   * The active bot, named in the header when there is neither a conversation nor a new
   * chat. Undefined when `activeBotId` matches no listed bot: then there is no header.
   */
  headerBot: Bot | undefined;
  messages: readonly Message[];
  onBack: () => void;
  onSend: ChatViewProps["onSend"];
  upload: Upload | undefined;
  initialComposer: ComposerSeed | undefined;
  activeRun: Run | undefined;
  failedRuns: readonly Run[];
  lastRun: Run | undefined;
  approvals: readonly Approval[];
  /** RD-06: the decision union includes `self_entry` (a payment card's third choice). */
  onApproval:
    | ((
        approval: Approval,
        decision: "approve" | "deny" | "self_entry",
        scope: ApprovalScope,
      ) => Promise<void>)
    | undefined;
  busyApprovalId: Approval["id"] | undefined;
  approvalError: { id: Approval["id"]; message: string } | undefined;
  browserHelps: readonly BrowserHelp[];
  onTakeOver: ((help: BrowserHelp) => void) | undefined;
  busyBrowserHelpId: BrowserHelp["id"] | undefined;
  browserHelpError: { id: BrowserHelp["id"]; message: string } | undefined;
  desktopHelps: readonly DesktopHelp[];
  onDesktopOpen: ((help: DesktopHelp) => void) | undefined;
  onDesktopDone: ((help: DesktopHelp) => void) | undefined;
  openedDesktopHelpId: DesktopHelp["id"] | undefined;
  busyDesktopHelpId: DesktopHelp["id"] | undefined;
  desktopHelpError: { id: DesktopHelp["id"]; message: string } | undefined;
  screenSessions: readonly ScreenSessionGrant[];
  onEndScreenSession:
    | ((session: ScreenSessionGrant) => Promise<void>)
    | undefined;
  busyScreenSessionKey: string | undefined;
  screenSessionError: { key: string; message: string } | undefined;
  secretRequests: readonly SecretRequest[];
  onSecretSubmit:
    | ((request: SecretRequest, answer: SecretAnswer) => Promise<void>)
    | undefined;
  onSecretCancel: ((request: SecretRequest) => Promise<void>) | undefined;
  busySecretId: SecretRequest["id"] | undefined;
  secretError: { id: SecretRequest["id"]; message: string } | undefined;
  quarantines: readonly SecretQuarantine[];
  onQuarantineKeep:
    | ((
        quarantine: SecretQuarantine,
        label: string,
        use: SecretUse,
      ) => Promise<void>)
    | undefined;
  onQuarantineDiscard:
    | ((quarantine: SecretQuarantine) => Promise<void>)
    | undefined;
  busyQuarantineId: string | undefined;
  quarantineError: { id: string; message: string } | undefined;
  devices: readonly Device[];
  desktops?: ChatViewProps["desktops"];
  onDesktopStart?: ChatViewProps["onDesktopStart"];
  onDesktopStop?: ChatViewProps["onDesktopStop"];
  onDesktopRefresh?: ChatViewProps["onDesktopRefresh"];
  onDesktopOpenBox?: ChatViewProps["onDesktopOpenBox"];
  openDesktopWindow?: ChatViewProps["openDesktopWindow"];
  initialDesktopOpen?: ChatViewProps["initialDesktopOpen"];
  stepsByRun: Readonly<Record<string, readonly TraceStep[]>>;
  trace: TraceView | undefined;
  onOpenTrace: ((runId: string | undefined) => void) | undefined;
  onStopRun: ((runId: string) => void) | undefined;
  stoppingRunId: string | undefined;
  stopError: string | undefined;
  onOpenSettings: (() => void) | undefined;
  bots: readonly Bot[];
  doneAnimationRunId: string | undefined;
  onDoneAnimationComplete: ((runId: string) => void) | undefined;
  /** The open conversation's avatar state: on the thought bubble, or the latest reply. */
  live: State;
  userAvatar: string | undefined;
  /** The clock the held-secret card reads (U-34). */
  now: number;
  onTyping: (typing: boolean) => void;
  /** Live incremental reply text streaming for `activeRun`. */
  liveText?: string | undefined;
  /** Optional extra controls rendered in the conversation header (extension slot). */
  headerExtras?: ReactNode | undefined;
  /** Optional accessory rendered inside the composer toolbar (extension slot). */
  composerAccessory?: ReactNode | undefined;
  /** Whether this pane is currently visible (handles mobile `hidden -> flex` drawer transitions). */
  visible?: boolean | undefined;
}) {
  // OB-81: the header menu and an image both open as history entries, so Back closes them
  // before it leaves the chat. Undefined outside the app (a bare `ChatView` in a test).
  const nav = useNav();
  const desktop = useIsDesktop();
  const powerUser = usePowerUser();
  const shown = visibleMessages(messages);
  const dayDividers = messageDayLabels(shown, now);
  // OB-95: a resolved sudo card goes once the user writes again.
  // Never hide a pending mirrored task secret card due to unrelated chat messages, and
  // keep non-pending mirrored task secret cards out of the bot chat.
  const lastUserMessageAt = messages.findLast(
    (m) => m.role === "user",
  )?.createdAt;
  const flowSecretRequests = secretRequests.filter((r) => {
    if (r.status === "pending") return true;
    if (selected !== undefined && r.conversationId !== selected.id) {
      return false;
    }
    return !sudoCardCleared(r, lastUserMessageAt);
  });
  // OB-62: a divider at the end of the transcript is not the bot's latest reply.
  const lastReply = shown.findLastIndex((m) => m.role === "assistant");
  const bubble = isBubbleRun(activeRun);
  // F1: a failed run sits under the message that started it; one whose message isn't
  // shown (a routine's, or one not synced yet) goes after the last message instead.
  const shownById = new Map(shown.map((m) => [m.id, m]));
  const failuresAt = (messageId: string | undefined) =>
    failedRuns
      .filter((r) =>
        messageId === undefined
          ? !r.triggerMessageId || !shownById.has(r.triggerMessageId)
          : r.triggerMessageId === messageId,
      )
      .map((r) => {
        const trigger = r.triggerMessageId
          ? shownById.get(r.triggerMessageId)
          : undefined;
        const canRetry =
          !running &&
          !missingModel &&
          r.trigger === "user" &&
          trigger?.role === "user" &&
          trigger.text.trim().length > 0 &&
          (!trigger.attachments || trigger.attachments.length === 0);
        return (
          <RunErrorRow
            key={`error:${r.id}`}
            run={r}
            {...(canRetry ? { onRetry: () => void onSend(trigger.text) } : {})}
          />
        );
      });
  // U-12: whose face a reply carries. The conversation names its bot; a new chat has it
  // outright. A bot this session never listed (`bot.list` failed) gives no face at all.
  const bot = selected ? bots.find((b) => b.id === selected.botId) : starting;
  // AA-02: the Android shell's widget pin. A browser has no bridge, so no button.
  const android = useAndroidBridge();
  const widget = hasAndroidFeature(android, "widget");
  const [widgetNote, setWidgetNote] = useState<string>();
  const pinWidget = async (botId: Bot["id"]) => {
    if (!android) return;
    setWidgetNote(undefined);
    const ok = await android.bridge.widgetPin(botId);
    if (ok !== true)
      setWidgetNote(
        "Your launcher doesn't support adding widgets from apps — add the BokyBot widget from the home screen instead",
      );
  };
  const isTaskThread =
    selected !== undefined &&
    taskByConversation !== undefined &&
    Object.hasOwn(taskByConversation, selected.id);
  const currentBotId = selected?.botId ?? starting?.id ?? headerBot?.id;
  const visibleActiveTasks = useMemo(() => {
    if (
      isTaskThread ||
      !activeBotTasks ||
      activeBotTasks.length === 0 ||
      currentBotId === undefined
    ) {
      return [];
    }
    return activeBotTasks.filter(
      (item) =>
        item.task.botId === currentBotId &&
        (me === undefined || item.task.userId === me),
    );
  }, [activeBotTasks, currentBotId, isTaskThread, me]);

  // OB-50: the header's Brain button. Only the caller's own bot is theirs to change: a bot
  // shared with them belongs to its owner, and both a client and a save handler are needed.
  const editableBot =
    bot && me !== undefined && bot.userId === me ? bot : undefined;
  const canChangeBrain =
    editableBot !== undefined &&
    onChangeBrain !== undefined &&
    brainClient !== undefined;
  const [brainOpen, setBrainOpen] = useState(false);
  const [brainDraft, setBrainDraft] = useState<BotBrain | null>(null);
  // OB-50: the value the popout opened with, so Save on an untouched draft writes nothing.
  // A named-model bot has no inline model and reads as no brain here, as in Edit
  // bot; sending that would clear its preset (`bot.update` replaces model and preset).
  const [brainInitial, setBrainInitial] = useState<BotBrain | null>(null);
  const [brainSave, setBrainSave] = useState<"idle" | "busy" | "failed">(
    "idle",
  );
  const brainRef = useRef<HTMLDivElement>(null);
  // OB-50: Esc or a click outside closes the popout, as a small window should.
  useEffect(() => {
    if (!brainOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (brainRef.current?.contains(event.target as Node)) return;
      setBrainOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBrainOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [brainOpen]);
  const openBrain = () => {
    if (!editableBot) return;
    setSwitcherOpen(false);
    const initial = brainOfBot(editableBot);
    setBrainInitial(initial);
    setBrainDraft(initial);
    setBrainSave("idle");
    setBrainOpen(true);
  };
  const saveBrain = async () => {
    if (!editableBot || !onChangeBrain) return;
    // An untouched draft is no change: closing without a call keeps a named model (a
    // preset bot reads as no brain here and a `brain: null` would clear the preset).
    if (sameBrain(brainDraft, brainInitial)) {
      setBrainOpen(false);
      return;
    }
    setBrainSave("busy");
    try {
      await onChangeBrain(editableBot.id, brainDraft);
      setBrainOpen(false);
      setBrainSave("idle");
    } catch (err) {
      if (isTosBanRiskCancelled(err)) {
        setBrainDraft(brainInitial);
        setBrainSave("idle");
      } else {
        // The plain message, never the Hub's text.
        setBrainSave("failed");
      }
    }
  };
  // OB-32: what the last restart did, said under the header until the pane changes.
  const [restart, setRestart] = useState<
    | { state: "confirm" | "busy" | "failed" | "fresh" }
    | { state: "done"; stopped: number }
    | undefined
  >(undefined);
  const [compactNote, setCompactNote] = useState<
    { busy: boolean; text: string } | undefined
  >(undefined);
  const running = isBubbleRun(activeRun);
  // OB-61: a topical chat's title and expiry are editable from its header too.
  const [topicEdit, setTopicEdit] = useState(false);
  const [topicTitleDraft, setTopicTitleDraft] = useState("");
  const [topicDaysDraft, setTopicDaysDraft] = useState<number | null>(
    DEFAULT_TOPIC_DAYS,
  );
  const [topicBusy, setTopicBusy] = useState(false);
  const [topicError, setTopicError] = useState(false);
  const topicEditInput = useRef<HTMLInputElement>(null);
  const openTopicEdit = () => {
    if (!selected) return;
    setTopicTitleDraft(topicTitle(selected));
    setTopicDaysDraft(topicExpiryDays(selected));
    setTopicError(false);
    setTopicEdit(true);
  };
  useEffect(() => {
    if (!autoEditTopic || !selected) return;
    setTopicTitleDraft(topicTitle(selected));
    setTopicDaysDraft(topicExpiryDays(selected));
    setTopicError(false);
    setTopicEdit(true);
    onAutoEditHandled?.();
  }, [autoEditTopic, onAutoEditHandled, selected]);
  useEffect(() => {
    if (!topicEdit) return;
    const input = topicEditInput.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [topicEdit]);
  const saveTopic = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !onUpdateTopic || topicBusy) return;
    setTopicBusy(true);
    setTopicError(false);
    try {
      const trimmed = topicTitleDraft.trim();
      await onUpdateTopic(selected.id, {
        ...(trimmed === "" ? {} : { title: trimmed }),
        expiryDays: topicDaysDraft,
      });
      setTopicEdit(false);
    } catch {
      setTopicError(true);
    } finally {
      setTopicBusy(false);
    }
  };
  // A main chat's title is its bot's name and it never expires, so no editor shows.
  const canEditTopic =
    selected !== undefined &&
    (selected.kind ?? "topic") === "topic" &&
    onUpdateTopic !== undefined;
  // OB-66: the same rule for deleting — a main chat is never deleted, only a topic or group.
  const canDeleteTopic =
    selected !== undefined &&
    (selected.kind ?? "topic") === "topic" &&
    onDeleteTopic !== undefined;
  const [topicDeleting, setTopicDeleting] = useState(false);
  const [topicDeleteError, setTopicDeleteError] = useState(false);
  // OB-70: Edit topic and Delete chat live in a "…" menu, so a topical chat's header keeps
  // room for the brain line. A menu is a small window: Esc closes it, a click outside
  // closes it, and the trigger says it opens one. OB-81: it is a history entry too, so Back
  // closes the menu rather than leaving the chat.
  const [menuOpen, setMenuOpen] = useState(initialMoreOpen ?? false);
  const moreOpen = nav ? nav.state.overlay === "more" : menuOpen;
  const navRef = useRef(nav);
  navRef.current = nav;
  const closeMore = useCallback(() => {
    const controller = navRef.current;
    if (controller) controller.closeOverlay();
    else setMenuOpen(false);
  }, []);
  const openMore = () => {
    setSwitcherOpen(false);
    if (nav) nav.push({ overlay: "more" });
    else setMenuOpen(true);
  };
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherButtonRef = useRef<HTMLButtonElement>(null);
  const switcherMenuRef = useRef<HTMLDivElement>(null);
  const switcherMenuId = useId();
  const focusSwitcherOnOpen = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: close switcher on conversation or bot change
  useEffect(() => {
    setSwitcherOpen(false);
  }, [selected?.id, draftKey, bot?.id, headerBot?.id]);
  useEffect(() => {
    if (!switcherOpen) return;
    if (focusSwitcherOnOpen.current) {
      focusSwitcherOnOpen.current = false;
      switcherMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]')
        ?.focus();
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (switcherButtonRef.current?.contains(target) ||
          switcherMenuRef.current?.contains(target))
      ) {
        return;
      }
      setSwitcherOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setSwitcherOpen(false);
      switcherButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [switcherOpen]);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const moreMenu = useRef<HTMLDivElement>(null);
  const visibleMenuItems = useCallback(
    (): HTMLElement[] =>
      [
        ...(moreMenu.current?.querySelectorAll<HTMLElement>(
          '[role="menuitem"]',
        ) ?? []),
      ].filter((el) => window.getComputedStyle(el).display !== "none"),
    [],
  );
  useEffect(() => {
    if (!moreOpen) return;
    visibleMenuItems()[0]?.focus();
    const onPointer = (event: MouseEvent) => {
      if (moreRef.current?.contains(event.target as Node)) return;
      closeMore();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeMore();
      moreButton.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [closeMore, moreOpen, visibleMenuItems]);
  // Global Escape stops an active run when no modal, menu, or inline editor consumes it first.
  useEffect(() => {
    if (!running || !activeRun || !onStopRun || typeof document === "undefined")
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (brainOpen || moreOpen || topicEdit || switcherOpen) return;
      if (
        document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        ) !== null ||
        document.querySelector("dialog[open]") !== null ||
        document.querySelector('[data-testid="composer-brain-popover"]') !==
          null ||
        document.querySelector('[data-testid="chat-desktop-popover"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      onStopRun(activeRun.id);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    activeRun,
    brainOpen,
    moreOpen,
    onStopRun,
    running,
    switcherOpen,
    topicEdit,
  ]);
  /** Arrow keys move between the menu's visible items, wrapping like a menu should. */
  const menuKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = visibleMenuItems();
    if (items.length === 0) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "ArrowDown"
        ? (at + 1) % items.length
        : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };
  const deleteTopic = async () => {
    if (!selected || !onDeleteTopic || topicDeleting) return;
    if (!window.confirm("Delete this chat? This can't be undone.")) return;
    setTopicDeleting(true);
    setTopicDeleteError(false);
    try {
      await onDeleteTopic(selected.id);
    } catch {
      setTopicDeleteError(true);
    } finally {
      setTopicDeleting(false);
    }
  };
  // OB-48/OB-81: a sent message's image, opened full size. The composer keeps its own
  // lightbox for files that are still a draft. Opening one is a history entry, so Back
  // closes the image before it leaves the chat.
  // Sol's review of #499: the entry names the image, so Forward reopens it.
  const {
    shown: lightbox,
    open: openLightbox,
    close: closeLightbox,
  } = useHistoryLightbox("message");
  // OB-80 needs a stable opener for its cards.
  const showAttachment = useCallback(
    (attachment: Attachment) =>
      openLightbox(attachment.id, {
        src: attachmentUrl(attachment.id),
        name:
          attachment.name ??
          (attachment.mediaType.startsWith("image/") ? "Image" : "Attachment"),
      }),
    [openLightbox],
  );
  // OB-80: a stable embeds object, so a card does not refetch on every chat re-render while
  // a run streams.
  const xPostEmbeds = useMemo(
    () =>
      xPosts === undefined
        ? undefined
        : { ...xPosts, onOpenImage: showAttachment },
    [xPosts, showAttachment],
  );
  const restartNow = async () => {
    if (!selected || !onRestart) return;
    setRestart({ state: "busy" });
    try {
      const r = await onRestart(selected.id);
      setRestart({ state: "done", stopped: r.stopped });
    } catch {
      setRestart({ state: "failed" });
    }
  };
  // A running turn would be lost, so that one restart asks first.
  const askRestart = () => {
    if (running) setRestart({ state: "confirm" });
    else void restartNow();
  };
  const compactNow = async () => {
    if (!selected || !onCompact) {
      setCompactNote({
        busy: false,
        text: "Nothing to compact yet.",
      });
      return;
    }
    if (running) {
      setCompactNote({
        busy: false,
        text: "Wait for the current turn to finish before compacting.",
      });
      return;
    }
    setCompactNote({ busy: true, text: "Compacting earlier context…" });
    try {
      const r = await onCompact(selected.id);
      setCompactNote({
        busy: false,
        text:
          r.message ??
          (r.compacted
            ? "Compacted earlier context into a summary."
            : "Nothing to compact yet."),
      });
    } catch {
      setCompactNote({
        busy: false,
        text: "Could not compact right now. Try again.",
      });
    }
  };
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | undefined>(
    undefined,
  );
  const [replyFocusNonce, setReplyFocusNonce] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    Message["id"] | undefined
  >(undefined);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  // Reset active reply target and jump highlight whenever switching conversations/bots.
  const conversationSwitchKey = selected?.id ?? draftKey;
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally reset on conversation switch
  useEffect(() => {
    setReplyTarget(undefined);
    setHighlightedMessageId(undefined);
    setCompactNote(undefined);
    if (highlightTimer.current !== undefined) {
      clearTimeout(highlightTimer.current);
      highlightTimer.current = undefined;
    }
  }, [conversationSwitchKey]);
  useEffect(
    () => () => {
      if (highlightTimer.current !== undefined) {
        clearTimeout(highlightTimer.current);
      }
    },
    [],
  );
  const handleReply = useCallback(
    (message: Message) => {
      setReplyTarget(toReplyTarget(message, bot?.name));
      setReplyFocusNonce((n) => n + 1);
    },
    [bot?.name],
  );
  const clearReply = useCallback(() => setReplyTarget(undefined), []);
  const liveScreenSessions = screenSessions.filter(
    (s) => screenSessionMinutesLeft(s.expiresAt, now) > 0,
  );
  // A card that just started waiting is the thing the user must see (U-14).
  const asking =
    approvals.filter((a) => a.status === "pending").length +
    browserHelps.filter(
      (h) =>
        (h.status === "waiting" || h.status === "watching") &&
        browserHelpMinutesLeft(h.expiresAt, now) > 0,
    ).length +
    desktopHelps.filter(
      (h) =>
        h.status === "waiting" && desktopHelpMinutesLeft(h.expiresAt, now) > 0,
    ).length +
    secretRequests.filter((r) => r.status === "pending").length +
    // U-34 review #2: an expired hold is not an open ask any more, even before the Hub
    // sends its resolve event.
    quarantines.filter((q) => isPending(q, now)).length;
  const liveLen = liveText?.length ?? 0;
  const hasLiveText = Boolean(bubble && activeRun && liveLen > 0);
  const lastShown = shown.at(-1);
  const lastShownKey = lastShown
    ? `${lastShown.id}:${lastShown.text.length}:${lastShown.attachments?.length ?? 0}:${lastShown.desktops?.length ?? 0}:${lastShown.final ? 1 : 0}`
    : undefined;
  const scroll = useChatScroll({
    resetKey: conversationSwitchKey,
    visible,
    itemCount: shown.length,
    firstItemKey: shown[0]?.id,
    lastItemKey: lastShownKey,
    contentSignal: `${bubble ? 1 : 0}:${asking}:${liveLen}:${failedRuns.length}:${liveScreenSessions.length}`,
  });
  const scroller = scroll.scrollerRef;
  const handleJumpToMessage = useCallback(
    (messageId: Message["id"]) => {
      const container = scroller.current;
      if (!container) return;
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(messageId)
          : messageId.replace(/["\\]/g, "\\$&");
      const target = container.querySelector<HTMLElement>(
        `[data-message-id="${escaped}"]`,
      );
      if (!target) return;
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroll.unpin();
      target.scrollIntoView?.({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
      });
      if (highlightTimer.current !== undefined) {
        clearTimeout(highlightTimer.current);
      }
      setHighlightedMessageId(messageId);
      highlightTimer.current = setTimeout(() => {
        setHighlightedMessageId((cur) => (cur === messageId ? undefined : cur));
        highlightTimer.current = undefined;
      }, 1400);
    },
    [scroll.unpin, scroller],
  );
  // OB-32: `/new` and `/restart` in the box act here; they are never sent to the bot, even
  // where they have nothing to do (a new chat has no session to restart yet) (Sol, #426).
  const send = async (
    text: string,
    attachmentIds?: readonly Attachment["id"][],
    clientMessageId?: string,
    replyToMessageId?: Message["id"],
  ) => {
    const command = text.trim().toLowerCase();
    if (command === "/new") {
      // OB-61: a one-off chat is a topic now, so `/new` opens its form (title and expiry).
      if (onNewTopic && bot) onNewTopic();
      return;
    }
    if (command === "/restart") {
      if (selected && onRestart) askRestart();
      else setRestart({ state: "fresh" });
      return;
    }
    if (command === "/compact") {
      void compactNow();
      return;
    }
    scroll.pinToLatest();
    if (replyToMessageId !== undefined) {
      await onSend(text, attachmentIds, clientMessageId, replyToMessageId);
    } else {
      await onSend(text, attachmentIds, clientMessageId);
    }
  };
  // BUG-02: a missing model is said up front rather than after a send that fails the run.
  // DF-57: a bot on a harness brain has something to think with. OB-89: one with no brain of
  // its own has nothing, whatever other bots use; there is no Hub default to borrow.
  const missingModel =
    bot !== undefined &&
    bot.model === undefined &&
    bot.modelPresetId === undefined &&
    (bot.brain === undefined || bot.brain.kind === "api");
  const headerFor = bot ?? headerBot;
  // Multi-user S3: a bot shared with the caller that reaches some of its owner's devices.
  const sharedView = starting ?? headerBot;
  const inheritedDeviceCount =
    sharedView !== undefined && me !== undefined && sharedView.userId !== me
      ? (sharedView.sharedDevices?.length ?? 0)
      : 0;
  const headerRun =
    selected && lastRun && headerFor && lastRun.botId === headerFor.id
      ? lastRun
      : undefined;
  const modelMeta =
    brainLabel(selected ? lastRun : undefined, headerFor, { providers }) ?? "";
  const headerMismatch = headerRun?.modelMismatch
    ? runModelInfo(headerRun, { providers })?.mismatchLabel
    : undefined;
  const hasFlowCards = asking > 0 || liveScreenSessions.length > 0;
  const flowCardsNode = (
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
      selectedConversationId={selected?.id}
      currentBotId={selected?.botId ?? starting?.id}
      taskByConversation={taskByConversation}
      runs={runs}
      onOpenTask={onOpenTask}
    />
  );

  const headingText =
    headerFor?.name ??
    (selected
      ? selected.title || "Untitled conversation"
      : ((starting ?? headerBot)?.name ?? "New chat"));
  const thread = resolveChatThread(selected, taskByConversation);
  const convText =
    thread.title ??
    (selected ? selected.title || "Untitled conversation" : "New chat");
  const isNamedThread = thread.kind !== "main";
  const distinctTitle = convText !== headingText;
  const showMobileThreadStrip =
    !desktop && isNamedThread && headerFor !== undefined;
  const showMobileBotAvatar = !desktop && headerFor !== undefined;
  const isMainThread = mainSelected ?? !isNamedThread;
  const canSwitchChats =
    headerFor !== undefined &&
    (onSelectMain !== undefined ||
      onSelectTopic !== undefined ||
      onNewTopic !== undefined);
  const handleBotNameClick = () => {
    if (switcherOpen) {
      setSwitcherOpen(false);
      if (!isMainThread && onSelectMain) {
        onSelectMain();
      }
      return;
    }
    setBrainOpen(false);
    if (moreOpen) closeMore();
    setSwitcherOpen(true);
  };
  const handleBotNameKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    if (switcherOpen) {
      switcherMenuRef.current
        ?.querySelector<HTMLElement>('[role="menuitem"]')
        ?.focus();
      return;
    }
    focusSwitcherOnOpen.current = true;
    setBrainOpen(false);
    if (moreOpen) closeMore();
    setSwitcherOpen(true);
  };
  const switcherTitle = switcherOpen
    ? isMainThread
      ? "Close chat switcher"
      : `Tap again for ${headingText} main chat`
    : isMainThread
      ? `${headingText} — switch chats`
      : `${headingText} — switch chats (tap twice for main chat)`;

  return (
    <>
      {selected || starting || headerBot ? (
        <header className="chat-header @container/chathead relative z-20 flex shrink-0 flex-col flex-nowrap border-b border-border bg-surface pt-[max(0.375rem,env(safe-area-inset-top))] md:px-3 md:py-1.5">
          <div className="flex w-full min-w-0 flex-nowrap items-center gap-1 px-1.5 pb-1.5 md:gap-2 md:px-0 md:pb-0">
            {/* OB-70: the chats drawer is the phone header's one way into the chats list. Its
                own "All bots" button goes back to the bot list; two "Chats" buttons crowded
                the bot name and the brain line. Without a drawer (a bare ChatView), keep the
                old back button so a phone still has a way out. */}
            {onOpenChats ? (
              <button
                type="button"
                onClick={onOpenChats}
                aria-label="Chats"
                title="This bot's main chat and topical chats"
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-card text-accent hover:bg-surface-2 md:hidden"
              >
                <span
                  aria-hidden="true"
                  className="icon-mask icon-home size-5"
                />
              </button>
            ) : (
              <button
                type="button"
                onClick={onBack}
                aria-label="Back to conversations"
                title="Back to conversations"
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-card text-accent hover:bg-surface-2 md:hidden"
              >
                <span
                  aria-hidden="true"
                  className="icon-mask icon-home size-5"
                />
              </button>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5 md:gap-2">
                {canSwitchChats ? (
                  <h1
                    data-testid={
                      (!isNamedThread || !headerFor) && !distinctTitle
                        ? "chat-conversation"
                        : undefined
                    }
                    className={`flex min-w-0 items-center -ms-1.5${
                      showMobileBotAvatar
                        ? " shrink-0"
                        : desktop && isNamedThread
                          ? " shrink-0 max-w-[55%]"
                          : ""
                    }`}
                    dir="auto"
                  >
                    <button
                      ref={switcherButtonRef}
                      type="button"
                      data-testid="bot-switcher-trigger"
                      aria-haspopup="menu"
                      aria-expanded={switcherOpen}
                      aria-controls={switcherOpen ? switcherMenuId : undefined}
                      aria-label={showMobileBotAvatar ? headingText : undefined}
                      title={switcherTitle}
                      onClick={handleBotNameClick}
                      onKeyDown={handleBotNameKeyDown}
                      className={`group relative inline-flex min-h-11 min-w-11 max-w-full rounded-card px-1.5 text-start text-fg transition-[background-color,transform] duration-150 [-webkit-tap-highlight-color:transparent] hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent active:scale-[0.98] motion-reduce:transition-none md:min-h-8 md:min-w-0 md:items-center md:py-0.5 ${
                        modelMeta !== ""
                          ? showMobileBotAvatar
                            ? "-mt-1.5 items-end pb-1 md:mt-0 md:pb-0.5"
                            : "-mt-1.5 items-end pb-0.5 md:mt-0"
                          : "items-center"
                      } ${switcherOpen ? "bg-surface-2" : ""}`}
                    >
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                        {showMobileBotAvatar && headerFor ? (
                          <>
                            <span
                              data-testid="bot-switcher-avatar"
                              className="inline-flex shrink-0"
                            >
                              <BotAvatar
                                avatar={headerFor.avatar}
                                state={live}
                                className="size-7 ring-1 ring-border/60"
                              />
                            </span>
                            <span className="sr-only">{headingText}</span>
                          </>
                        ) : (
                          <span className="chat-header-title min-w-0 flex-1 truncate text-base font-semibold leading-5">
                            {headingText}
                          </span>
                        )}
                        <svg
                          viewBox="0 0 16 16"
                          aria-hidden="true"
                          className={`size-3.5 shrink-0 text-muted transition-transform duration-150 ease-out group-hover:text-fg motion-reduce:transition-none ${
                            switcherOpen ? "rotate-180 text-fg" : ""
                          }`}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="m4 6 4 4 4-4" />
                        </svg>
                      </span>
                    </button>
                  </h1>
                ) : showMobileBotAvatar && headerFor ? (
                  <h1
                    data-testid={
                      (!isNamedThread || !headerFor) && !distinctTitle
                        ? "chat-conversation"
                        : undefined
                    }
                    className="flex shrink-0 items-center"
                    dir="auto"
                    title={headingText}
                  >
                    <span
                      data-testid="bot-switcher-avatar"
                      className="inline-flex shrink-0"
                    >
                      <BotAvatar
                        avatar={headerFor.avatar}
                        state={live}
                        className="size-7 ring-1 ring-border/60"
                      />
                    </span>
                    <span className="sr-only">{headingText}</span>
                  </h1>
                ) : (
                  <h1
                    data-testid={
                      (!isNamedThread || !headerFor) && !distinctTitle
                        ? "chat-conversation"
                        : undefined
                    }
                    className={`chat-header-title min-w-0 truncate text-base font-semibold leading-5${
                      desktop && isNamedThread && headerFor !== undefined
                        ? " shrink-0 max-w-[55%]"
                        : ""
                    }`}
                    dir="auto"
                    title={headingText}
                  >
                    {headingText}
                  </h1>
                )}
                {!desktop && !showMobileThreadStrip ? (
                  selected?.externalApp ? (
                    <ExternalAppBadge app={selected.externalApp} />
                  ) : thread.kind !== "bridge" ? (
                    <ChatThreadBadge
                      kind={thread.kind}
                      label={thread.label}
                      title={thread.tooltip}
                      className={`md:hidden${
                        canSwitchChats && modelMeta !== ""
                          ? showMobileBotAvatar
                            ? " self-end mb-2"
                            : " self-end mb-0.5"
                          : ""
                      }`}
                    />
                  ) : null
                ) : null}
                {desktop && isNamedThread && headerFor !== undefined ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-sm text-muted"
                    >
                      ·
                    </span>
                    {thread.kind === "task" || thread.kind === "group" ? (
                      <ChatThreadBadge
                        kind={thread.kind}
                        label={thread.label}
                        title={thread.tooltip}
                      />
                    ) : null}
                    <span
                      data-testid="chat-conversation"
                      title={convText}
                      className="min-w-0 flex-1 truncate text-sm text-muted"
                      dir="auto"
                    >
                      {convText}
                    </span>
                  </>
                ) : null}
                {/* External Bot Bridge: this chat is an external app's thread, not the
                    owner's own, so the header says so where the eye lands first. */}
                {desktop && selected?.externalApp ? (
                  <ExternalAppBadge app={selected.externalApp} />
                ) : null}
              </div>
              {(!isNamedThread || !headerFor) && distinctTitle ? (
                <p data-testid="chat-conversation" className="sr-only">
                  {convText}
                </p>
              ) : null}
              {modelMeta !== "" ? (
                <div className="flex min-w-0 items-center gap-1.5">
                  <p
                    data-testid="chat-model-meta"
                    title={modelMeta}
                    className="min-w-0 truncate text-xs leading-4 text-muted @2xl/chathead:line-clamp-2 @2xl/chathead:whitespace-normal"
                  >
                    {modelMeta}
                  </p>
                  {headerMismatch ? (
                    <span
                      role="status"
                      data-testid="chat-header-model-mismatch"
                      title={headerMismatch}
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning"
                    >
                      <span aria-hidden="true">⚠</span>
                      <span>Swapped</span>
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            {headerExtras || (headerFor && (widget || bot)) ? (
              <div className="flex shrink-0 flex-nowrap items-center gap-0.5 md:gap-1">
                {headerExtras}
                {bot && onNewTopic ? (
                  <HeaderButton
                    label="New chat"
                    title={`Start a new chat with ${bot.name}`}
                    onClick={onNewTopic}
                    icon={<path d="M8 3v10M3 8h10" />}
                  />
                ) : null}
                {selected && bot && onRestart ? (
                  <HeaderButton
                    label="Restart"
                    title="Start a fresh session — keeps chat history"
                    disabled={restart?.state === "busy"}
                    desktopOnly
                    onClick={askRestart}
                    icon={
                      <>
                        <path d="M13 8a5 5 0 1 1-1.5-3.5" />
                        <path d="M12 2v3h-3" />
                      </>
                    }
                  />
                ) : null}
                {widget && headerFor ? (
                  <HeaderButton
                    label="Add to home screen"
                    title={`Pin ${headerFor.name} to your home screen`}
                    desktopOnly
                    onClick={() => void pinWidget(headerFor.id)}
                    icon={
                      <>
                        <path d="M2.5 7.5 8 2.5l5.5 5v6h-11z" />
                        <path d="M6 13.5V9.5h4v4" />
                      </>
                    }
                  />
                ) : null}
                {bot && onDesktopStart && onDesktopStop ? (
                  <ChatDesktopControl
                    bot={bot}
                    me={me}
                    devices={devices}
                    desktops={desktops ?? {}}
                    onStart={onDesktopStart}
                    onStop={onDesktopStop}
                    onRefresh={onDesktopRefresh}
                    openBox={onDesktopOpenBox}
                    openWindow={openDesktopWindow}
                    resetKey={conversationSwitchKey}
                    initialOpen={initialDesktopOpen}
                  />
                ) : null}
                {bot && canChangeBrain ? (
                  <div ref={brainRef} className="relative">
                    <HeaderButton
                      label="Brain"
                      title={`Change ${bot.name}'s brain — now ${brainSummary(bot)}`}
                      onClick={openBrain}
                      icon={BRAIN_ICON}
                    />
                    {brainOpen && brainClient ? (
                      <div
                        role="dialog"
                        aria-label={`Change ${bot.name}'s brain`}
                        className="fixed inset-x-3 top-[max(1rem,env(safe-area-inset-top))] z-20 mt-1 flex max-h-[calc(100dvh-2rem)] overflow-y-auto md:absolute md:inset-x-auto md:top-full md:end-0 md:w-[22rem] flex-col gap-3 rounded-card border border-border bg-surface p-3 shadow-lg"
                      >
                        <BrainPicker
                          client={brainClient}
                          value={brainDraft}
                          onChange={setBrainDraft}
                          initialProviders={providers}
                          explicitReasoning
                        />
                        {brainSave === "failed" ? (
                          <p role="alert" className="text-sm text-danger">
                            Couldn't change the brain. Try again.
                          </p>
                        ) : null}
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setBrainOpen(false)}
                            className="min-h-11 rounded-card border border-border px-3 text-sm"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={brainSave === "busy"}
                            onClick={() => void saveBrain()}
                            className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-60"
                          >
                            {brainSave === "busy" ? "Saving…" : "Save"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {(selected &&
                  (canEditTopic || canDeleteTopic || (bot && onRestart))) ||
                (widget && headerFor) ? (
                  <div
                    ref={moreRef}
                    className={
                      canEditTopic || canDeleteTopic
                        ? "relative"
                        : "relative @md/chathead:hidden"
                    }
                  >
                    <HeaderButton
                      label="More"
                      title="More actions for this chat"
                      onClick={() => (moreOpen ? closeMore() : openMore())}
                      expanded={moreOpen}
                      hasPopup
                      buttonRef={moreButton}
                      icon={
                        <>
                          <circle cx="3" cy="8" r="1.1" fill="currentColor" />
                          <circle cx="8" cy="8" r="1.1" fill="currentColor" />
                          <circle cx="13" cy="8" r="1.1" fill="currentColor" />
                        </>
                      }
                    />
                    {moreOpen ? (
                      <div
                        ref={moreMenu}
                        role="menu"
                        aria-label="More actions"
                        onKeyDown={menuKeys}
                        className="absolute end-0 top-full z-20 mt-1 flex w-48 flex-col gap-0.5 rounded-card border border-border bg-surface p-1 shadow-lg"
                      >
                        {selected && bot && onRestart ? (
                          <MenuItem
                            mobileOnly
                            disabled={restart?.state === "busy"}
                            onClick={() => {
                              closeMore();
                              askRestart();
                            }}
                            icon={
                              <>
                                <path d="M13 8a5 5 0 1 1-1.5-3.5" />
                                <path d="M12 2v3h-3" />
                              </>
                            }
                          >
                            Restart
                          </MenuItem>
                        ) : null}
                        {widget && headerFor ? (
                          <MenuItem
                            mobileOnly
                            onClick={() => {
                              closeMore();
                              void pinWidget(headerFor.id);
                            }}
                            icon={
                              <>
                                <path d="M2.5 7.5 8 2.5l5.5 5v6h-11z" />
                                <path d="M6 13.5V9.5h4v4" />
                              </>
                            }
                          >
                            Add to home screen
                          </MenuItem>
                        ) : null}
                        {canEditTopic ? (
                          <MenuItem
                            onClick={() => {
                              closeMore();
                              openTopicEdit();
                            }}
                            icon={<path d="M10.5 2.5l3 3-8 8H2.5v-3z" />}
                          >
                            Edit topic
                          </MenuItem>
                        ) : null}
                        {canDeleteTopic ? (
                          <MenuItem
                            danger
                            disabled={topicDeleting}
                            onClick={() => {
                              closeMore();
                              void deleteTopic();
                            }}
                            icon={
                              <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.5h6.6l.7-8.5" />
                            }
                          >
                            Delete chat
                          </MenuItem>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          {showMobileThreadStrip ? (
            <div
              data-testid="chat-thread-bar"
              data-thread-kind={thread.kind}
              className="flex min-w-0 items-center gap-1.5 border-t border-border bg-surface px-3 py-1.5 md:hidden"
            >
              {selected?.externalApp ? (
                <ExternalAppBadge app={selected.externalApp} />
              ) : thread.kind !== "bridge" ? (
                <ChatThreadBadge
                  kind={thread.kind}
                  label={thread.label}
                  title={thread.tooltip}
                />
              ) : null}
              <span
                data-testid="chat-conversation"
                title={convText}
                className="min-w-0 flex-1 truncate text-xs font-medium leading-4 text-fg"
                dir="auto"
              >
                {convText}
              </span>
            </div>
          ) : null}
          {switcherOpen && canSwitchChats && headerFor ? (
            <BotSwitcherMenu
              id={switcherMenuId}
              menuRef={switcherMenuRef}
              bot={headerFor}
              mainChat={mainChat}
              mainSelected={isMainThread}
              mainState={mainState}
              topics={botTopics}
              selectedId={selected?.id}
              topicStateOf={topicStateOf}
              unread={unread}
              now={now}
              onSelectMain={() => {
                setSwitcherOpen(false);
                if (!isMainThread) onSelectMain?.();
              }}
              onSelectTopic={(id) => {
                setSwitcherOpen(false);
                onSelectTopic?.(id);
              }}
              onNewTopic={
                onNewTopic
                  ? () => {
                      setSwitcherOpen(false);
                      onNewTopic();
                    }
                  : undefined
              }
              onClose={() => setSwitcherOpen(false)}
            />
          ) : null}
        </header>
      ) : null}
      {/* OB-61: the open topic's title and expiry, edited where the chat is. */}
      {selected && topicEdit ? (
        <form
          aria-label={`Edit ${topicTitle(selected)}`}
          onSubmit={saveTopic}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setTopicEdit(false);
            }
          }}
          className="flex flex-col gap-2 border-b border-border bg-surface p-3"
        >
          <label className="flex flex-col gap-1 text-xs text-muted">
            Title
            <input
              ref={topicEditInput}
              value={topicTitleDraft}
              maxLength={200}
              onChange={(e) => setTopicTitleDraft(e.target.value)}
              className="min-h-11 rounded-card border border-border bg-bg px-2 text-sm text-fg"
            />
          </label>
          <ExpirySelect value={topicDaysDraft} onChange={setTopicDaysDraft} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setTopicEdit(false)}
              className="min-h-11 rounded-card px-3 text-sm text-muted hover:bg-surface-2"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={topicBusy}
              className="min-h-11 rounded-card bg-accent px-3 text-sm text-accent-fg disabled:opacity-50"
            >
              {topicBusy ? "Saving…" : "Save"}
            </button>
          </div>
          {topicError ? (
            <p role="alert" className="text-xs text-danger">
              Couldn't save the chat. Try again.
            </p>
          ) : null}
        </form>
      ) : null}
      {topicDeleteError ? (
        <p
          role="alert"
          className="border-b border-border px-3 py-2 text-sm text-danger"
        >
          Couldn't delete the chat. Try again.
        </p>
      ) : null}
      {widgetNote ? (
        <p
          role="status"
          className="border-b border-border bg-surface-2 px-3 py-2 text-sm"
        >
          {widgetNote}
        </p>
      ) : null}
      {restart && bot ? (
        <RestartNote
          state={restart}
          botName={bot.name}
          onConfirm={() => void restartNow()}
          onDismiss={() => setRestart(undefined)}
        />
      ) : null}
      {compactNote ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 text-sm"
        >
          <p className="min-w-0 flex-1">{compactNote.text}</p>
          {!compactNote.busy ? (
            <button
              type="button"
              onClick={() => setCompactNote(undefined)}
              aria-label="Dismiss"
              className="min-h-11 min-w-11 rounded-card text-muted"
            >
              ✕
            </button>
          ) : null}
        </div>
      ) : null}

      {inheritedDeviceCount > 0 ? (
        <p
          role="note"
          className="flex items-start gap-2 border-b border-border bg-surface-2 px-4 py-2 text-xs text-muted"
        >
          <span aria-hidden="true">🖥️</span>
          <span>
            This bot can work on{" "}
            {inheritedDeviceCount === 1
              ? "one of its owner's devices"
              : `${inheritedDeviceCount} of its owner's devices`}{" "}
            for you, only inside its sandbox. Risky actions there wait for the
            owner's approval, and the owner can see what ran.
          </span>
        </p>
      ) : null}
      {(starting ?? headerBot)?.visibility === "shared" ? (
        <p className="border-b border-border px-4 py-2 text-xs text-muted">
          This bot uses its owner's provider and model; the owner pays. Your
          conversation is separate.
          {(starting ?? headerBot)?.ownerReadSince !== undefined
            ? " The owner can read new messages in chats started since reading was enabled."
            : " Members' chats are private in the app."}
          {(starting ?? headerBot)?.sharedMemory
            ? " This bot shares memory between everyone using it."
            : " Your memory stays private."}
        </p>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={scroller}
          style={scroll.pinned ? { overflowAnchor: "none" } : undefined}
          className="chat-scroller min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-3 md:p-4"
        >
          <div ref={scroll.contentRef}>
            {!selected && starting ? (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-muted wrap-anywhere" dir="auto">
                  No messages with {starting.name} yet. Send one below to start.
                </p>
                {!missingModel ? (
                  <div className="flex flex-wrap gap-2">
                    {WELCOME_STARTERS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void send(prompt)}
                        className="rounded-card border border-border bg-surface-2 px-3 py-1.5 text-left text-xs text-fg hover:bg-surface"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                ) : null}
                {hasFlowCards ? (
                  <ul
                    aria-label="Messages"
                    className="mt-2 flex flex-col gap-3"
                  >
                    {flowCardsNode}
                  </ul>
                ) : null}
              </div>
            ) : !selected ? (
              <p className="m-auto max-w-sm text-center text-sm text-muted">
                Choose a conversation to read it.
              </p>
            ) : shown.length === 0 &&
              !bubble &&
              !hasFlowCards &&
              failedRuns.length === 0 ? (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-muted">
                  No messages yet. Send one below.
                </p>
                {!missingModel ? (
                  <div className="flex flex-wrap gap-2">
                    {WELCOME_STARTERS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void send(prompt)}
                        className="rounded-card border border-border bg-surface-2 px-3 py-1.5 text-left text-xs text-fg hover:bg-surface"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <ul
                aria-label="Messages"
                className="chat-message-list flex flex-col gap-3"
              >
                {shown.map((message, i) => {
                  if (message.boundary)
                    return (
                      <ContextDivider
                        key={message.id}
                        boundary={message.boundary}
                        at={message.createdAt}
                      />
                    );
                  return [
                    <MessageRow
                      key={message.id}
                      message={message}
                      last={i === lastReply && !bubble}
                      live={live}
                      bot={bot}
                      userAvatar={userAvatar}
                      devices={devices}
                      run={
                        message.runId &&
                        runs &&
                        Object.hasOwn(runs, message.runId)
                          ? runs[message.runId]
                          : undefined
                      }
                      stepsByRun={stepsByRun}
                      voiceTts={voice?.tts === true}
                      xPosts={xPostEmbeds}
                      doneAnimationRunId={doneAnimationRunId}
                      onDone={onDoneAnimationComplete}
                      onOpenTrace={onOpenTrace}
                      showAttachment={showAttachment}
                      dayDivider={dayDividers.get(message.id)}
                      messagesById={shownById}
                      onReply={handleReply}
                      onJumpToMessage={handleJumpToMessage}
                      highlighted={highlightedMessageId === message.id}
                    />,
                    ...failuresAt(message.id),
                  ];
                })}
                {failuresAt(undefined)}
                {bubble && activeRun ? (
                  hasLiveText && liveText ? (
                    <li
                      data-testid="live-streaming-reply"
                      className="flex min-w-0 items-end gap-2 justify-start"
                    >
                      {bot ? (
                        <BotAvatar
                          avatar={bot.avatar}
                          state={live}
                          className="chat-msg-avatar size-12"
                          {...(doneAnimationRunId
                            ? {
                                doneRunId: doneAnimationRunId,
                                onDone: onDoneAnimationComplete,
                              }
                            : {})}
                        />
                      ) : null}
                      <div className="pixel-bubble pixel-bubble-bot min-w-0 max-w-[calc(100%-4rem)] px-3.5 py-2.5 md:max-w-[72%]">
                        <span className="sr-only">Assistant: </span>
                        <div
                          dir="auto"
                          className="min-w-0 break-words text-sm leading-relaxed"
                        >
                          <Markdown text={liveText} />
                          <span
                            aria-hidden="true"
                            className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-current align-middle opacity-60"
                          />
                        </div>
                      </div>
                    </li>
                  ) : (
                    // U-12: the bot is at work, so its avatar is in the run's state.
                    <li className="flex items-center gap-2">
                      {bot ? (
                        <BotAvatar
                          avatar={bot.avatar}
                          state={live}
                          className="chat-msg-avatar size-12"
                          {...(doneAnimationRunId
                            ? {
                                doneRunId: doneAnimationRunId,
                                onDone: onDoneAnimationComplete,
                              }
                            : {})}
                        />
                      ) : null}
                      <ThoughtBubble
                        onOpen={() => onOpenTrace?.(activeRun.id)}
                      />
                    </li>
                  )
                ) : null}
                {/* The cards that ask in the flow (U-14, RD-01, RA-25, U-33, U-34, U-36),
                oldest first, after the messages and the thought bubble. */}
                {flowCardsNode}
              </ul>
            )}
          </div>
        </div>
        <JumpToLatestButton
          visible={scroll.showJumpToLatest}
          unseenCount={scroll.unseenCount}
          onClick={scroll.jumpToLatest}
        />
      </div>

      {bubble && activeRun ? (
        <LiveSupervisionBar
          run={activeRun}
          steps={stepsByRun[activeRun.id] ?? []}
          devices={devices}
          stopping={stoppingRunId === activeRun.id}
          onStopRun={missingModel ? onStopRun : undefined}
          onOpenTrace={onOpenTrace}
          onOpenSplitPane={powerUser?.openSupervision}
        />
      ) : null}

      {visibleActiveTasks.length > 0 ? (
        <ActiveTasksPill
          items={visibleActiveTasks}
          botId={currentBotId}
          onOpenTask={onOpenTask}
          clock={clock}
        />
      ) : null}

      {missingModel ? (
        // BUG-02: hide the composer so a send can't vanish into a failed run, and say
        // what to do about it. The Hub refuses the run anyway; this is the visible half.
        <p
          role="status"
          className="border-t border-border bg-surface px-3 py-3 text-sm text-muted"
        >
          This bot has no model yet.{" "}
          {onOpenSettings ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="min-h-11 text-accent underline"
            >
              Pick one in Settings
            </button>
          ) : (
            "Pick one in Settings."
          )}
        </p>
      ) : (
        <Composer
          key={draftKey ?? "none"}
          voice={voice}
          enabled={selected !== undefined || starting !== undefined}
          onSend={send}
          upload={upload}
          initial={initialComposer}
          draftKey={draftKey}
          clock={clock}
          devices={devices}
          onTyping={onTyping}
          share={share}
          onShareApplied={onShareApplied}
          steering={running}
          steerTo={bot?.name}
          onStop={
            activeRun && onStopRun ? () => onStopRun(activeRun.id) : undefined
          }
          stopping={activeRun !== undefined && stoppingRunId === activeRun.id}
          composerModelSwitcher={
            canChangeBrain && editableBot && brainClient && onChangeBrain ? (
              <ComposerBrainPill
                bot={editableBot}
                lastRun={selected ? lastRun : undefined}
                client={brainClient}
                providers={providers}
                onChangeBrain={onChangeBrain}
                onOpenFullPicker={openBrain}
                disabled={selected === undefined && starting === undefined}
              />
            ) : undefined
          }
          composerAccessory={composerAccessory}
          replyTo={replyTarget}
          onClearReply={clearReply}
          replyFocusNonce={replyFocusNonce}
        />
      )}
      {trace && onOpenTrace ? (
        <TracePanel
          trace={trace}
          devices={devices}
          providers={providers}
          approvals={approvals.filter((a) => a.runId === trace.runId)}
          onClose={() => onOpenTrace(undefined)}
          onStop={onStopRun}
          stopping={stoppingRunId === trace.runId}
          stopError={stopError}
          client={client}
          conversationId={selected?.id}
        />
      ) : null}
      {lightbox ? (
        <ImageLightbox
          src={lightbox.src}
          name={lightbox.name}
          onClose={closeLightbox}
        />
      ) : null}
    </>
  );
}
