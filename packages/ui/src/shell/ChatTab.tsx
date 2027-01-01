import {
  type HubClient,
  initialState,
  type ScreenSessionGrant,
  selectTaskTargetConversationId,
} from "@bokybot/client";
import {
  useActiveRun,
  useChatApprovals,
  useChatBrowserHelps,
  useChatQuarantines,
  useChatScreenSessions,
  useChatSecretRequests,
  useConnection,
  useConnectionState,
  useConversation,
  useConversations,
  useDesktops,
  useDevices,
  useHubClient,
  useHubSelector,
  useLiveText,
  useMessages,
  useRun,
  useTasks,
  useTrace,
  useWaitingApprovals,
} from "@bokybot/client/react";
import type {
  Attachment,
  Bot,
  BrowserHelp,
  Conversation,
  ConversationId,
  EmbedXPostResult,
  ProviderView,
  SecretRequest,
  Task,
  TaskId,
} from "@bokybot/protocol";
import { RunId, TERMINAL_RUN_STATUSES } from "@bokybot/protocol";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { scheduleBotsToNative } from "../android/android-bots.ts";
import { useAndroidBridge } from "../android/android-bridge.ts";
import type { PendingChatShare } from "../android/android-share.ts";
import {
  BOSS_CHAT_REQUESTED,
  takeBossChatRequest,
} from "../bots/boss-chat-request.ts";
import { userAvatar } from "../bots/pixel-avatar.ts";
import { useGuardedBrainChange } from "../bots/TosSharingWarning.tsx";
import { ApprovalCard } from "../chat/ApprovalCard";
import {
  useApprovalConfirm,
  useApprovalResponder,
} from "../chat/approval-confirm.ts";
import { useChatVoice } from "../chat/ChatVoice.tsx";
import { clearDraft } from "../chat/drafts.ts";
import {
  ChatView,
  type ComposerSeed,
  failedSinceSuccess,
  latestBotConversation,
  selectActiveTasksByBot,
  summarizeBotTaskBadges,
} from "../chat/index";
import { TakeoverOverlay } from "../devices/BrowserTakeover.tsx";
import { CONNECTION_NOTE } from "../devices/DevicesView";
import { screenSessionKey } from "../devices/ScreenSessionNotice.tsx";
import { isPendingScheduledTask } from "../projects/task-state.ts";
import {
  KEEP_REAUTH_REASON,
  useQuarantineActions,
} from "../quarantine/QuarantinePanel.tsx";
import { Reauth } from "../settings/AccountPanel";
import { useFeature } from "../shared/features.tsx";
import { useReportActiveConversation } from "../shared/notification-sync.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
import { readSeenRuns, writeSeenRuns } from "../shared/seen-runs.ts";
import {
  type SecretAnswer,
  secretAnswerText,
  secretErrorText,
} from "../vault/SecretCard.tsx";
import { conversationActivity } from "./activity.ts";
import { useDesktopHandoffs } from "./desktop-handoff.ts";
import { BarFooter } from "./NavBar";
import { useNav } from "./nav-history.ts";
import { useNavLayer } from "./nav-layer.ts";
import type { Tab } from "./tabs";
import { usePublishTaskBadges } from "./task-badges.tsx";
import type { OpenRequest, ShellAuth } from "./types.ts";

/** What a failed stop says (U-30): the Hub's own error text may quote the run. */
const STOP_FAILED = "Could not stop the run. It may have already finished.";

/**
 * The chat container: reads conversations, messages and the connection from the client SDK, and
 * sends through `chatSend`. OB-81: the open conversation and the picked bot live in the nav
 * state (`useNav`), so Back and Forward restore a chat without a second copy of the truth.
 */
export function ChatTab({
  initialTraceRunId,
  initialBots,
  initialProviders,
  initialComposer,
  initialTopicForm,
  initialBotsWidth,
  initialXPosts,
  xPostImage,
  auth,
  clock,
  activeTab,
  openRequest,
  share,
  onShareApplied,
  onBossDraft,
  pane,
  onClosePane,
  mobileNav,
  onOpenSettings,
  onOpenUpdates,
  onOpenRoutines,
  onOpenTasks,
  onOpenTask,
  onOpenBotTasks,
  onOpenWiki,
  onOpenRooms,
}: {
  initialTraceRunId: string | undefined;
  initialBots: readonly Bot[] | undefined;
  initialProviders: readonly ProviderView[] | undefined;
  initialComposer: ComposerSeed | undefined;
  initialTopicForm: boolean | undefined;
  initialBotsWidth: number | undefined;
  initialXPosts?: Readonly<Record<string, EmbedXPostResult>> | undefined;
  xPostImage?: ((attachment: Attachment) => string) | undefined;
  auth: ShellAuth;
  clock: (() => number) | undefined;
  /** OB-44: the screen the bar is beside (Settings, Routines, Tasks, Wiki, Chats). */
  activeTab: Tab;
  /** AA-02: a conversation or bot to open, from native or a deep link. */
  openRequest?: OpenRequest | undefined;
  /** AA-02: a share waiting for a chat. */
  share?: PendingChatShare | undefined;
  onShareApplied?: ((nonce: number) => void) | undefined;
  /** OB-78d: a message for Boss, prefilled into the primary bot's main chat. */
  onBossDraft?: ((text: string) => void) | undefined;
  /** A screen shown where the conversation normally is (OB-44). */
  pane?: ReactNode | undefined;
  /** The pane's phone back button: the chat list. */
  onClosePane?: (() => void) | undefined;
  /** Mobile overhaul: the phone's bottom tab bar, shown on the list and the panes. */
  mobileNav?: ReactNode | undefined;
  onOpenSettings: () => void;
  onOpenUpdates?: (() => void) | undefined;
  onOpenRoutines: () => void;
  onOpenTasks: () => void;
  onOpenTask?: ((taskId: TaskId) => void) | undefined;
  onOpenBotTasks?: ((botId: Bot["id"], topTaskId?: TaskId) => void) | undefined;
  /** OB-55: the wiki, which every signed-in person has. */
  onOpenWiki: () => void;
  /** Multi-user Rooms: its button in the bar's foot. */
  onOpenRooms?: (() => void) | undefined;
}) {
  const client = useHubClient();
  const nav = useNav();
  const currentUser = useConnection().user;
  const me = currentUser?.id;
  // OB-80: one stable embeds object for every bot message's cards.
  const xPostEmbeds = useMemo(
    () => ({
      ...(initialXPosts === undefined ? {} : { initial: initialXPosts }),
      ...(xPostImage === undefined ? {} : { srcFor: xPostImage }),
      load: (url: string) => client.embedXPost(url),
    }),
    [client, initialXPosts, xPostImage],
  );
  // OB-44: the bar's footer is the owner's usage, then Settings, then the areas that keep a
  // screen of their own: Wiki for everyone, and Routines and Tasks while their switches are
  // on.
  const isOwner = currentUser?.role === "owner";
  const routinesOn = useFeature("routines");
  const projectsOn = useFeature("projects");
  const sharingOn = useFeature("sharing");
  // OB-66: a deleted bot and its chats are gone, and an expired topic is deleted, so the
  // live set is everything the sidebar can show. Card-run conversations are archived and
  // never chats.
  const conversations = useConversations();
  const tasks = useTasks();
  const [bots, setBots] = useState<readonly Bot[]>(initialBots ?? []);
  const [botsLoaded, setBotsLoaded] = useState(initialBots !== undefined);
  const { changeBrain: guardedChangeBrain, dialog: tosBrainDialog } =
    useGuardedBrainChange({
      client,
      bots,
      onUpdated: (updated) => {
        setBots((current) =>
          current.map((b) => (b.id === updated.id ? updated : b)),
        );
      },
    });
  /**
   * OB-81: the open chat comes from the address bar's state. A bot pick is the bot's main
   * chat when it has one (`#chats&bot=…` is that screen), and a draft waiting for its first
   * message when it does not — exactly what picking the row did before, now restorable.
   */
  const navBot = nav?.state.botId as Bot["id"] | undefined;
  const mainOfNavBot = navBot
    ? conversations.find(
        (c) =>
          c.botId === navBot && c.kind === "main" && c.archivedAt === undefined,
      )
    : undefined;
  const openId =
    (nav?.state.conversationId as ConversationId | undefined) ??
    mainOfNavBot?.id;
  const picked =
    navBot !== undefined && mainOfNavBot === undefined ? navBot : undefined;
  const [seededTraceRunId, setSeededTraceRunId] = useState(initialTraceRunId);
  const traceLayer = useNavLayer("trace");
  const traceRunId =
    pane === undefined
      ? traceLayer.open
        ? traceLayer.key
        : seededTraceRunId
      : undefined;
  const handleTrace = useCallback(
    (runId: string | undefined) => {
      setSeededTraceRunId(undefined);
      if (runId === undefined) traceLayer.close();
      else traceLayer.show(runId);
    },
    [traceLayer.close, traceLayer.show],
  );
  const clearTraceBeforeNav = useCallback(() => {
    setSeededTraceRunId(undefined);
    if (!nav) traceLayer.close();
  }, [nav, traceLayer.close]);
  const selected = useConversation(openId);
  const chatVisible =
    pane === undefined &&
    activeTab === "chats" &&
    nav?.state.overlay !== "settings" &&
    nav?.state.overlay !== "chats";
  useReportActiveConversation("chats", chatVisible ? selected?.id : undefined);
  const messages = useMessages(selected?.id);
  const activeRun = useActiveRun(selected?.id);
  const liveText = useLiveText(activeRun?.id);
  // F1: failed runs say why, live and after a reload (the store caches runs too).
  const runIds = useHubSelector((s) =>
    selected ? s.runIds[selected.id] : undefined,
  );
  const runs = useHubSelector((s) => s.runs);
  const failedRuns = useMemo(
    () => failedSinceSuccess((runIds ?? []).map((id) => runs[id])),
    [runIds, runs],
  );
  const lastId = runIds?.at(-1);
  const lastRun = lastId === undefined ? undefined : runs[lastId];
  const devicesOn = useFeature("devices");
  const allDevices = useDevices();
  const devices = devicesOn ? allDevices : [];
  const allDesktops = useDesktops();
  const desktops = devicesOn ? allDesktops : {};
  const traceRun = useRun(traceRunId);
  const traceSteps = useTrace(traceRunId);
  // Every run's steps, so each reply can show the devices it touched (U-15).
  const stepsByRun = useHubSelector((s) => s.steps);
  const connection = useConnectionState();
  const fetchedDesktopsRef = useRef<{ client: HubClient; ids: Set<string> }>({
    client,
    ids: new Set(),
  });
  useEffect(() => {
    if (connection !== "live") {
      fetchedDesktopsRef.current.ids.clear();
      return;
    }
    if (!devicesOn || !me || typeof client.desktopList !== "function") return;
    if (fetchedDesktopsRef.current.client !== client) {
      fetchedDesktopsRef.current = { client, ids: new Set() };
    }
    const onlineOwned = devices.filter(
      (d) =>
        d.userId === me &&
        d.revokedAt === undefined &&
        d.kind !== "mobile" &&
        d.status === "online",
    );
    const onlineIds = new Set<string>(onlineOwned.map((d) => d.id));
    for (const id of [...fetchedDesktopsRef.current.ids]) {
      if (!onlineIds.has(id)) fetchedDesktopsRef.current.ids.delete(id);
    }
    for (const d of onlineOwned) {
      if (fetchedDesktopsRef.current.ids.has(d.id)) continue;
      fetchedDesktopsRef.current.ids.add(d.id);
      void client.desktopList(d.id).catch(() => {
        if (fetchedDesktopsRef.current.client === client) {
          fetchedDesktopsRef.current.ids.delete(d.id);
        }
      });
    }
  }, [client, connection, devices, devicesOn, me]);
  const fetchedTracesRef = useRef<{ client: HubClient; ids: Set<string> }>({
    client,
    ids: new Set(),
  });
  useEffect(() => {
    if (connection !== "live" || !traceRunId || traceSteps.length > 0) return;
    if (typeof client.runTraceSteps !== "function") return;
    const parsed = RunId.safeParse(traceRunId);
    if (!parsed.success) return;
    if (fetchedTracesRef.current.client !== client) {
      fetchedTracesRef.current = { client, ids: new Set() };
    }
    if (fetchedTracesRef.current.ids.has(parsed.data)) return;
    fetchedTracesRef.current.ids.add(parsed.data);
    void client.runTraceSteps(parsed.data).catch(() => {
      if (fetchedTracesRef.current.client === client) {
        fetchedTracesRef.current.ids.delete(parsed.data);
      }
    });
  }, [client, connection, traceRunId, traceSteps.length]);
  const fetchedTasksFor = useRef<HubClient | undefined>(undefined);
  useEffect(() => {
    if (connection !== "live" || !isOwner || !projectsOn) return;
    if (fetchedTasksFor.current === client) return;
    if (typeof client.taskList !== "function") return;
    fetchedTasksFor.current = client;
    void client.taskList({}).catch(() => {
      if (fetchedTasksFor.current === client)
        fetchedTasksFor.current = undefined;
    });
  }, [client, connection, isOwner, projectsOn]);
  const taskConversationIds = useMemo(
    () => new Set<string>(tasks.map((t) => t.conversationId)),
    [tasks],
  );
  const chatConversations = useMemo(
    () =>
      taskConversationIds.size === 0
        ? conversations
        : conversations.filter((c) => !taskConversationIds.has(c.id)),
    [conversations, taskConversationIds],
  );
  const starting = selected ? undefined : bots.find((b) => b.id === picked);
  const fallbackBotId = selected === undefined ? starting?.id : undefined;

  // The conversation's approvals (U-14) merged with pending approvals from background
  // tasks routed to it (or unattached tasks in draft state). An approval only reaches
  // this connection if this user decides it (H-13).
  const approvals = useChatApprovals(selected?.id, fallbackBotId);
  // The approvals this user must decide that are in no conversation of theirs (U-14,
  // OQ-01): a call on a device shared with the run's user is decided by the device's
  // owner, whose chat never shows the sharee's conversation. Without a surface for them
  // the ask sits unseen and expires to deny.
  const waiting = useWaitingApprovals();
  // RA-25: the open conversation's live screen-control grants (plus routed task grants).
  const screenSessions = useChatScreenSessions(selected?.id, fallbackBotId);
  // RD-01: the bot's browser pages waiting for this owner (plus routed task handovers).
  const browserHelps = useChatBrowserHelps(selected?.id, fallbackBotId);
  const takeoverLayer = useNavLayer("takeover");
  const takeover =
    pane === undefined && takeoverLayer.open && takeoverLayer.key !== undefined
      ? browserHelps.find((help) => help.id === takeoverLayer.key)
      : undefined;
  const openTakeover = useCallback(
    (help: BrowserHelp) => {
      takeoverLayer.show(help.id);
    },
    [takeoverLayer.show],
  );
  const takeoverKeyRef = useRef<string | undefined>(undefined);
  takeoverKeyRef.current = takeoverLayer.key;
  const closeTakeover = useCallback(() => {
    takeoverLayer.close(takeoverKeyRef.current);
  }, [takeoverLayer.close]);
  // A help that ended elsewhere (another tab drove it, or its time ran out) closes here.
  useEffect(() => {
    if (pane !== undefined) return;
    if (!takeoverLayer.open || takeoverLayer.key === undefined) return;
    if (browserHelps.some((help) => help.id === takeoverLayer.key)) return;
    takeoverLayer.close(takeoverLayer.key);
  }, [
    browserHelps,
    pane,
    takeoverLayer.close,
    takeoverLayer.key,
    takeoverLayer.open,
  ]);
  // RD-05: the desktop boxes waiting for this owner (plus routed task hand-offs).
  const desktopHandoffs = useDesktopHandoffs(client, selected?.id, {
    includeRoutedTasks: true,
    fallbackBotId,
  });
  const [busyScreenSessionKey, setBusyScreenSessionKey] = useState<string>();
  const [screenSessionError, setScreenSessionError] = useState<
    { key: string; message: string } | undefined
  >();
  const confirm = useApprovalConfirm();
  const { busyApprovalId, approvalError, respond } = useApprovalResponder({
    client,
    hasSession: auth !== undefined,
    confirm,
  });
  // U-30: stopping a run from its live view. The failure stays a fixed sentence: the Hub's
  // error text can quote the run, and none of it belongs in the DOM.
  const [stoppingRunId, setStoppingRunId] = useState<string>();
  const [stopError, setStopError] = useState<
    { runId: string; message: string } | undefined
  >();

  const stopRun = async (runId: string) => {
    setStoppingRunId(runId);
    setStopError(undefined);
    try {
      await client.runCancel(RunId.parse(runId));
    } catch {
      setStopError({ runId, message: STOP_FAILED });
    } finally {
      // Only this run's own wait ends here: another stop started meanwhile keeps its.
      setStoppingRunId((busy) => (busy === runId ? undefined : busy));
    }
  };

  /**
   * RA-25: Stop on a screen-control notice. The failure is a fixed sentence: the Hub's
   * error text can name the device, and none of it belongs in the DOM.
   */
  const endScreenSession = async (session: ScreenSessionGrant) => {
    const key = screenSessionKey(session);
    setBusyScreenSessionKey(key);
    setScreenSessionError(undefined);
    try {
      await client.screenSessionEnd({
        deviceId: session.deviceId,
        conversationId: session.conversationId,
      });
    } catch {
      setScreenSessionError({
        key,
        message: "Screen control wasn't stopped. Try again.",
      });
    } finally {
      // Only this notice's own wait ends here: another Stop started meanwhile keeps its.
      setBusyScreenSessionKey((busy) => (busy === key ? undefined : busy));
    }
  };

  // U-33: the conversation's secret requests (plus pending routed task requests). Only
  // the run's own user gets the event (P-08), so a card here is this user's to answer.
  const secretRequests = useChatSecretRequests(selected?.id, fallbackBotId);
  const [busySecretId, setBusySecretId] = useState<SecretRequest["id"]>();
  const [secretError, setSecretError] = useState<
    { id: SecretRequest["id"]; message: string } | undefined
  >();

  /**
   * Submits or cancels a secret request. `answer` is an argument and nothing else: it goes
   * into `secret.submit` and is not stored anywhere on the way (U-33, SV-04).
   */
  const answerSecret = async (
    request: SecretRequest,
    answer: SecretAnswer | undefined,
  ) => {
    setBusySecretId(request.id);
    setSecretError(undefined);
    try {
      // An answered or expired request takes nothing and doesn't throw: its status says so
      // (P-08). The fields are already empty, so say it, or the user thinks it was saved.
      const result =
        answer === undefined
          ? await client.secretCancel(request.id)
          : "secret" in answer
            ? await client.secretSubmit({
                requestId: request.id,
                secret: answer.secret,
              })
            : await client.secretSubmit({
                requestId: request.id,
                values: answer.values,
                ...(answer.name !== undefined ? { name: answer.name } : {}),
                ...(answer.expiresIn !== undefined
                  ? { expiresIn: answer.expiresIn }
                  : {}),
              });
      const message = secretAnswerText(
        request,
        answer === undefined ? "cancel" : "submit",
        result,
      );
      if (message !== undefined) setSecretError({ id: request.id, message });
    } catch (e) {
      setSecretError({ id: request.id, message: secretErrorText(e) });
    } finally {
      setBusySecretId((busy) => (busy === request.id ? undefined : busy));
    }
  };

  // U-34: the held secrets a run of this conversation (or routed tasks) found. Only
  // their owner gets the events (P-09); Keep's step-up parks the call below.
  const quarantines = useChatQuarantines(selected?.id, fallbackBotId);
  const quarantine = useQuarantineActions(client, auth !== undefined, clock);

  // The bots, for the switcher (U-11). Asked again whenever the set of bots this user
  // has conversations with changes (sharing a bot gives each member one, deleting a bot
  // deletes its chats and sends `bot.changed`), and when the page comes back into view, so
  // a bot made, renamed or removed in Settings or on another device is not left stale in the
  // switcher.
  const botKey = useHubSelector((s) => conversationBotKey(s.conversations));
  // OB-03: a bot Boss made or changed reaches the switcher at once.
  const botsVersion = useHubSelector((s) => s.botsVersion);
  const [seen, setSeen] = useState(0);
  const lastSeenAt = useRef(0);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const again = () => {
      if (document.visibilityState === "hidden") return;
      const nowMs = Date.now();
      if (nowMs - lastSeenAt.current < 5_000) return;
      lastSeenAt.current = nowMs;
      setSeen((n) => n + 1);
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
    };
  }, []);
  useEffect(() => {
    // Read for its change only: each new value is a reason to ask again.
    void botKey;
    void seen;
    void botsVersion;
    if (initialBots) return;
    let live = true;
    void (async () => {
      try {
        const r = await client.botList();
        if (live) {
          setBots(r.bots);
          setBotsLoaded(true);
        }
      } catch {
        // No switcher then: the conversations this user already has still work.
      }
    })();
    return () => {
      live = false;
    };
  }, [client, initialBots, botKey, seen, botsVersion]);

  /**
   * OB-86: a dragged bot moves at once; the Hub stores the order for this user, so the
   * phone and the desktop agree. A refused save reads the list again, putting the rows back
   * where the Hub has them.
   */
  const reorderBots = useCallback(
    (botIds: Bot["id"][]) => {
      const place = new Map<string, number>(botIds.map((id, i) => [id, i]));
      const at = (bot: Bot) => place.get(bot.id) ?? Number.MAX_SAFE_INTEGER;
      setBots((current) => [...current].sort((a, b) => at(a) - at(b)));
      void Promise.resolve()
        .then(() => client.botReorder(botIds))
        .catch(() => setSeen((n) => n + 1));
    },
    [client],
  );

  // AA-02: native caches the bot list for its widget picker and shortcuts. It is
  // posted once after the list settles, and again on any change; hello must have
  // answered (native caches it after any successful hello, widget or not).
  const android = useAndroidBridge();
  useEffect(() => {
    if (!android?.helloed || !botsLoaded) return;
    return scheduleBotsToNative(android.bridge, bots, chatConversations);
  }, [android, bots, botsLoaded, chatConversations]);

  /**
   * OB-81: a chat this app just opened may not be in the store for a moment: a create's
   * answer arrives before its event. Only an id the store never had is a correction, so an
   * id this app opened is marked until the store carries it.
   */
  const fresh = useRef(new Set<string>());
  const openedHere = useCallback((id: string | undefined) => {
    if (id !== undefined) fresh.current.add(id);
    return id;
  }, []);

  /**
   * OB-61/OB-81: opens a bot's main chat (or fresh main-chat draft when it has none yet).
   * Used when clicking an already-expanded bot header while viewing a topical chat, when
   * main chat is the bot's newest chat, or for Settings "Ask Boss" prompts.
   */
  const openBotMain = useCallback(
    (botId: Bot["id"]) => {
      // Picking the bot whose main chat is already open is not a move: a push here would
      // make Back show the same chat twice (OB-81).
      const main = chatConversations.find(
        (c) =>
          c.botId === botId && c.kind === "main" && c.archivedAt === undefined,
      );
      const onChatScreen =
        pane === undefined &&
        nav?.state.screen === "chats" &&
        nav?.state.overlay === undefined;
      if (
        onChatScreen &&
        ((main !== undefined && nav?.state.conversationId === main.id) ||
          (nav?.state.conversationId === undefined &&
            nav?.state.botId === botId))
      ) {
        return;
      }
      clearTraceBeforeNav();
      nav?.push({
        screen: "chats",
        botId,
        conversationId: undefined,
        overlay: undefined,
        page: undefined,
      });
    },
    [chatConversations, clearTraceBeforeNav, nav, pane],
  );

  /**
   * Clicking a bot card opens its most recently active chat (topical or main, matching the
   * preview snippet under the bot's name). When the bot is already open and expanded in the
   * sidebar or mobile drawer (`toggleToMainIfActive`), clicking its header switches to its
   * main chat so main chat always remains one click away.
   */
  const openBot = useCallback(
    (botId: Bot["id"], options?: { toggleToMainIfActive?: boolean }) => {
      const currentBotId = selected?.botId ?? starting?.id;
      if (
        options?.toggleToMainIfActive &&
        pane === undefined &&
        botId === currentBotId
      ) {
        openBotMain(botId);
        return;
      }
      const latest = latestBotConversation(chatConversations, botId);
      if (latest !== undefined && latest.kind !== "main") {
        const onChatScreen =
          pane === undefined &&
          nav?.state.screen === "chats" &&
          nav?.state.overlay === undefined;
        if (onChatScreen && nav?.state.conversationId === latest.id) return;
        clearTraceBeforeNav();
        nav?.push({
          screen: "chats",
          conversationId: openedHere(latest.id),
          botId: undefined,
          overlay: undefined,
          page: undefined,
        });
        return;
      }
      openBotMain(botId);
    },
    [
      chatConversations,
      clearTraceBeforeNav,
      nav,
      openBotMain,
      openedHere,
      pane,
      selected?.botId,
      starting?.id,
    ],
  );

  // AA-02: native's `open` and the fragment deep links both land here. A bot with
  // no history opens a new chat exactly as picking it in the list does.
  const handledOpen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!openRequest || handledOpen.current === openRequest.nonce) return;
    // A bot link resolves to that bot's newest conversation, so it waits for the synced
    // store (Sol, AA-02 review): consumed on a cold start, it opened a fresh chat and the
    // history that arrived a moment later was never looked at again.
    if (
      openRequest.conversationId === undefined &&
      (connection !== "live" || !botsLoaded)
    )
      return;
    handledOpen.current = openRequest.nonce;
    if (openRequest.conversationId !== undefined) {
      // The bridge and `fragmentDeepLink` validated the design doc's id shape.
      clearTraceBeforeNav();
      nav?.push({
        screen: "chats",
        overlay: undefined,
        conversationId: openedHere(openRequest.conversationId),
        botId: undefined,
        page: undefined,
      });
      return;
    }
    if (openRequest.botId !== undefined)
      openBot(openRequest.botId as Bot["id"]);
  }, [
    botsLoaded,
    clearTraceBeforeNav,
    connection,
    nav,
    openBot,
    openedHere,
    openRequest,
  ]);

  // OB-78d: a "Set up…" entry in Settings asked Boss. Once the bot list is here, open the
  // primary bot's main chat (a bot with no history opens the new-chat draft) and let App
  // close Settings and prefill the composer. A request that arrived before the list did
  // stays pending until this effect runs with `botsLoaded`.
  useEffect(() => {
    // Wait for the replay: `openBot` picks the bot's main chat only once the conversations
    // are here, and a request taken before then would open a fresh draft instead.
    if (!botsLoaded || connection !== "live") return;
    const ask = () => {
      const text = takeBossChatRequest();
      if (text === undefined) return;
      const primary = bots.find((bot) => bot.primary) ?? bots[0];
      if (!primary) return;
      openBotMain(primary.id);
      onBossDraft?.(text);
    };
    ask();
    window.addEventListener(BOSS_CHAT_REQUESTED, ask);
    return () => window.removeEventListener(BOSS_CHAT_REQUESTED, ask);
  }, [bots, botsLoaded, connection, onBossDraft, openBotMain]);

  // OB-81: an id the store does not know is not a chat. It is a state correction, so the
  // entry is replaced rather than pushed, and the list shows as the design asks. A chat this
  // app just opened is exempt until its event lands (see `fresh`).
  useEffect(() => {
    const id = nav?.state.conversationId;
    if (id === undefined || connection !== "live") return;
    if (conversations.some((conversation) => conversation.id === id)) {
      fresh.current.delete(id);
      return;
    }
    if (fresh.current.has(id)) return;
    nav?.replace({ conversationId: undefined });
  }, [connection, conversations, nav]);
  const voiceBotId = selected?.botId ?? starting?.id;
  const voiceBot = voiceBotId
    ? bots.find((b) => b.id === voiceBotId)
    : undefined;
  const voiceTask = selected
    ? tasks.find((t) => t.conversationId === selected.id)
    : undefined;
  const voiceRefreshKey = voiceBot
    ? JSON.stringify([
        voiceBot.brain ?? null,
        voiceBot.modelPresetId ?? null,
        voiceBot.updatedAt ?? null,
        voiceTask?.brainOverride ?? null,
        voiceTask?.activeBackupBrain ?? null,
      ])
    : undefined;
  const voice = useChatVoice(voiceBotId, connection === "live", {
    conversationId: selected?.id,
    refreshKey: voiceRefreshKey,
  });

  // U-12: the avatars' states. Closed chats keep their done badge until opened (OB-U3).
  const allConversations = useHubSelector((s) => s.conversations);
  const allRunIds = useHubSelector((s) => s.runIds);
  const allMessages = useHubSelector((s) => s.messages);
  const allSteps = useHubSelector((s) => s.steps);
  const allApprovals = useHubSelector((s) => s.approvals);
  const allBrowserHelps = useHubSelector((s) => s.browserHelps);
  const allDesktopHelps = useHubSelector((s) => s.desktopHelps);
  const allSecretRequests = useHubSelector((s) => s.secretRequests);
  const allQuarantines = useHubSelector((s) => s.quarantines);
  const allTasksMap = useHubSelector((s) => s.tasks);
  const taskByConversation = useMemo(() => {
    const map: Record<string, Task> = {};
    for (const t of tasks) map[t.conversationId] = t;
    return map;
  }, [tasks]);
  const activityNow = clock?.();

  // DF-15: a reply another bot asked for shows an unread dot until its chat is opened.
  // Pending routed task interactive cards also show an unread dot when their target
  // chat is not visible (different chat, or Wiki/Tasks/Settings pane open).
  const seenRequested = useRef<Set<string> | null>(null);
  const [unreadMessages, setUnreadMessages] = useState<
    Readonly<Record<string, true>>
  >({});
  const viewedTaskCardKeys = useRef<Set<string>>(new Set());
  const [unreadTaskCards, setUnreadTaskCards] = useState<
    Readonly<Record<string, true>>
  >({});
  const selectedId = selected?.id;
  const visibleTargetId: string | undefined =
    pane === undefined && activeTab === "chats"
      ? (selectedId ?? starting?.id)
      : undefined;

  useEffect(() => {
    const current = new Map<string, string>();
    for (const [conversationId, convMessages] of Object.entries(allMessages)) {
      const last = convMessages.all.findLast(
        (m) => m.requestedBy !== undefined,
      );
      if (last) current.set(conversationId, last.id);
    }
    const ids = [...current.values()];
    if (seenRequested.current === null) {
      seenRequested.current = new Set(ids);
      return;
    }
    const fresh: Record<string, true> = {};
    for (const [conversationId, id] of current) {
      if (!seenRequested.current.has(id) && conversationId !== selectedId)
        fresh[conversationId] = true;
    }
    seenRequested.current = new Set([...seenRequested.current, ...ids]);
    if (Object.keys(fresh).length > 0) {
      setUnreadMessages((u) => ({ ...u, ...fresh }));
    }
  }, [allMessages, selectedId]);
  useEffect(() => {
    if (!selectedId) return;
    setUnreadMessages((u) => {
      if (!u[selectedId]) return u;
      const next = { ...u };
      delete next[selectedId];
      return next;
    });
  }, [selectedId]);

  const { pendingKeysByTarget, taskReviewBotIds } = useMemo(() => {
    const byTarget = new Map<string, Set<string>>();
    const reviewBots = new Set<string>();
    const routingState = {
      ...initialState,
      conversations: allConversations,
      tasks: allTasksMap,
    };

    const addTaskCard = (
      taskConvId: string | undefined,
      cardKey: string,
    ): void => {
      if (!taskConvId || !Object.hasOwn(taskByConversation, taskConvId)) return;
      const task = taskByConversation[taskConvId];
      if (!task) return;
      const targetId = selectTaskTargetConversationId(routingState, task.id);
      const bucketKey = targetId ?? (task.botId as string);
      if (!targetId) reviewBots.add(task.botId);
      let keys = byTarget.get(bucketKey);
      if (!keys) {
        keys = new Set();
        byTarget.set(bucketKey, keys);
      }
      keys.add(cardKey);
    };

    for (const a of Object.values(allApprovals)) {
      if (
        a.status === "pending" &&
        !(a.deciderId !== undefined && a.deciderId !== a.userId)
      ) {
        addTaskCard(a.conversationId, `a:${a.id}`);
      }
    }
    for (const r of Object.values(allSecretRequests)) {
      if (r.status === "pending") {
        addTaskCard(r.conversationId, `s:${r.id}`);
      }
    }
    for (const h of Object.values(allBrowserHelps)) {
      if (
        (h.status === "waiting" || h.status === "watching") &&
        (activityNow === undefined || h.expiresAt > activityNow)
      ) {
        addTaskCard(h.conversationId, `b:${h.id}`);
      }
    }
    for (const h of Object.values(allDesktopHelps)) {
      if (
        h.status === "waiting" &&
        (activityNow === undefined || h.expiresAt > activityNow)
      ) {
        addTaskCard(h.conversationId, `d:${h.id}`);
      }
    }
    for (const q of Object.values(allQuarantines)) {
      if (
        q.status !== "pending" ||
        (activityNow !== undefined && q.expiresAt <= activityNow)
      ) {
        continue;
      }
      const run =
        q.runId && Object.hasOwn(runs, q.runId) ? runs[q.runId] : undefined;
      if (run) addTaskCard(run.conversationId, `q:${q.id}`);
    }

    return { pendingKeysByTarget: byTarget, taskReviewBotIds: reviewBots };
  }, [
    allConversations,
    allTasksMap,
    taskByConversation,
    allApprovals,
    allSecretRequests,
    allBrowserHelps,
    allDesktopHelps,
    allQuarantines,
    runs,
    activityNow,
  ]);

  useEffect(() => {
    if (visibleTargetId) {
      const openKeys = pendingKeysByTarget.get(visibleTargetId);
      if (openKeys) {
        for (const k of openKeys) viewedTaskCardKeys.current.add(k);
      }
    }
    setUnreadTaskCards((prev) => {
      const next: Record<string, true> = {};
      for (const [targetId, keys] of pendingKeysByTarget) {
        if (targetId === visibleTargetId) continue;
        let hasUnviewed = false;
        for (const k of keys) {
          if (!viewedTaskCardKeys.current.has(k)) {
            hasUnviewed = true;
            break;
          }
        }
        if (hasUnviewed) next[targetId] = true;
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (
        prevKeys.length === nextKeys.length &&
        prevKeys.every((k) => next[k] === true)
      ) {
        return prev;
      }
      return next;
    });
  }, [pendingKeysByTarget, visibleTargetId]);

  const unread = useMemo(
    () =>
      Object.keys(unreadTaskCards).length === 0
        ? unreadMessages
        : { ...unreadMessages, ...unreadTaskCards },
    [unreadMessages, unreadTaskCards],
  );
  // OB-U3: the injected clock, and the seen record kept across reloads (`seen-runs.ts`).
  const [initialSeen] = useState(() => readSeenRuns((clock ?? Date.now)()));
  const since = initialSeen.since;
  const [left, setLeft] = useState<Readonly<Record<string, string>>>(
    initialSeen.left,
  );
  useEffect(() => {
    writeSeenRuns({ since, left });
  }, [since, left]);
  const wasOpen = useRef(selected?.id);
  useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = selected?.id;
    const state = client.store.getState();
    const last = was ? state.runIds[was]?.at(-1) : undefined;
    const lastRun = last ? state.runs[last] : undefined;
    if (
      was &&
      was !== selected?.id &&
      last &&
      lastRun !== undefined &&
      TERMINAL_RUN_STATUSES.includes(lastRun.status)
    ) {
      setLeft((m) => (m[was] === last ? m : { ...m, [was]: last }));
    }
  }, [client, selected?.id]);
  const activity = useMemo(
    () =>
      conversationActivity(
        {
          conversations: allConversations,
          runIds: allRunIds,
          runs,
          messages: allMessages,
          steps: allSteps,
          secretRequests: allSecretRequests,
          approvals: allApprovals,
          browserHelps: allBrowserHelps,
          desktopHelps: allDesktopHelps,
          quarantines: allQuarantines,
          tasks: allTasksMap,
        },
        since,
        left,
        activityNow,
      ),
    [
      allConversations,
      allRunIds,
      runs,
      allMessages,
      allSteps,
      allSecretRequests,
      allApprovals,
      allBrowserHelps,
      allDesktopHelps,
      allQuarantines,
      allTasksMap,
      since,
      left,
      activityNow,
    ],
  );
  const doneAnimationRunId = selected
    ? activity[selected.id]?.run?.status === "succeeded" &&
      !activity[selected.id]?.seen
      ? activity[selected.id]?.run?.id
      : undefined
    : undefined;
  const { workingTaskCount, taskNeedsAttention } = useMemo(() => {
    let working = 0;
    let attention = false;
    for (const t of tasks) {
      if (t.state !== "working") continue;
      const latestRunId = allRunIds[t.conversationId]?.at(-1);
      const latestStatus =
        latestRunId !== undefined ? runs[latestRunId]?.status : undefined;
      if (
        t.lastRunStatus === "awaiting_approval" ||
        latestStatus === "awaiting_approval"
      ) {
        attention = true;
      }
      if (!isPendingScheduledTask(t, latestStatus)) {
        working++;
      }
    }
    if (!attention && taskConversationIds.size > 0) {
      for (const a of Object.values(allApprovals)) {
        if (
          a.status === "pending" &&
          !(a.deciderId !== undefined && a.deciderId !== a.userId) &&
          taskConversationIds.has(a.conversationId)
        ) {
          attention = true;
          break;
        }
      }
    }
    if (!attention && taskConversationIds.size > 0) {
      for (const req of Object.values(allSecretRequests)) {
        if (
          req.status === "pending" &&
          taskConversationIds.has(req.conversationId)
        ) {
          attention = true;
          break;
        }
      }
    }
    if (!attention && taskConversationIds.size > 0) {
      for (const help of Object.values(allBrowserHelps)) {
        if (
          (help.status === "waiting" || help.status === "watching") &&
          (activityNow === undefined || help.expiresAt > activityNow) &&
          taskConversationIds.has(help.conversationId)
        ) {
          attention = true;
          break;
        }
      }
    }
    if (!attention && taskConversationIds.size > 0) {
      for (const help of Object.values(allDesktopHelps)) {
        if (
          help.status === "waiting" &&
          (activityNow === undefined || help.expiresAt > activityNow) &&
          taskConversationIds.has(help.conversationId)
        ) {
          attention = true;
          break;
        }
      }
    }
    if (!attention && taskConversationIds.size > 0) {
      for (const q of Object.values(allQuarantines)) {
        if (
          q.status !== "pending" ||
          (activityNow !== undefined && q.expiresAt <= activityNow)
        ) {
          continue;
        }
        const run =
          q.runId && Object.hasOwn(runs, q.runId) ? runs[q.runId] : undefined;
        if (run && taskConversationIds.has(run.conversationId)) {
          attention = true;
          break;
        }
      }
    }
    return { workingTaskCount: working, taskNeedsAttention: attention };
  }, [
    tasks,
    taskConversationIds,
    allRunIds,
    runs,
    allApprovals,
    allSecretRequests,
    allBrowserHelps,
    allDesktopHelps,
    allQuarantines,
    activityNow,
  ]);
  // Mobile overhaul: the phone tab bar shows the same Tasks badge as the bar's foot.
  usePublishTaskBadges(workingTaskCount, taskNeedsAttention);
  const activeBotId = selected?.botId ?? starting?.id;
  const activeTasksByBot = useMemo(
    () =>
      selectActiveTasksByBot({
        tasks,
        currentUserId: isOwner && projectsOn ? me : undefined,
        runs,
        runIdsByConv: allRunIds,
        approvals: allApprovals,
        secretRequests: allSecretRequests,
        browserHelps: allBrowserHelps,
        desktopHelps: allDesktopHelps,
        quarantines: allQuarantines,
        now: activityNow ?? Date.now(),
      }),
    [
      tasks,
      isOwner,
      projectsOn,
      me,
      runs,
      allRunIds,
      allApprovals,
      allSecretRequests,
      allBrowserHelps,
      allDesktopHelps,
      allQuarantines,
      activityNow,
    ],
  );
  const activeBotTasks = useMemo(
    () => (activeBotId ? (activeTasksByBot[activeBotId] ?? []) : []),
    [activeTasksByBot, activeBotId],
  );
  const botTaskBadges = useMemo(
    () => summarizeBotTaskBadges(activeTasksByBot),
    [activeTasksByBot],
  );
  const desktop = useIsDesktop();

  // Confirming identity for a policy change (H-13): the conversation comes back after,
  // with the approved decision retried exactly once. SEC-30 (T3.09): the same screen is
  // the app's confirmation for a destructive approval, and the passkey path of it is the
  // operating system's own check ("userVerification: required").
  if (confirm.asking && auth) {
    return (
      <Reauth
        api={auth.api}
        totp={auth.totp}
        {...(confirm.reason !== undefined ? { reason: confirm.reason } : {})}
        onDone={confirm.done}
      />
    );
  }

  if (quarantine.stepUp && auth) {
    return (
      <Reauth
        api={auth.api}
        totp={auth.totp}
        reason={KEEP_REAUTH_REASON}
        onDone={quarantine.confirmed}
      />
    );
  }

  return (
    <>
      {/* U-14: the asks that are in no conversation of this user's (a call on a device
          shared with the run's user, decided by the device's owner). They are answered
          here, or they expire to deny. */}
      {pane === undefined && waiting.length > 0 ? (
        <section
          aria-label="Waiting for you"
          // `shrink-0`: the chat below scrolls, the waiting cards keep their height.
          className="shrink-0 border-b border-border bg-surface px-4 py-3"
        >
          <h2 className="text-sm font-semibold">Waiting for you</h2>
          <p className="text-xs text-muted">
            A call on a device you own needs your decision.
          </p>
          <div className="mt-2 flex flex-col gap-2">
            {waiting.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                deviceName={
                  approval.deviceId
                    ? devices.find((d) => d.id === approval.deviceId)?.name
                    : undefined
                }
                busy={approval.id === busyApprovalId}
                error={
                  approvalError?.id === approval.id
                    ? approvalError.message
                    : undefined
                }
                onRespond={(a, decision, scope) => respond(a, decision, scope)}
              />
            ))}
          </div>
        </section>
      ) : null}
      <ChatView
        client={client}
        providers={initialProviders}
        voice={voice}
        conversations={chatConversations}
        selected={selected}
        messages={messages}
        bots={bots}
        activeBotId={activeBotId}
        // OB-44/OB-81: picking a bot leaves the pane and opens its latest chat (or switches
        // to its main chat when clicking an already-expanded bot card).
        onSelectBot={(botId) => openBot(botId, { toggleToMainIfActive: true })}
        starting={starting}
        activity={activity}
        initialComposer={initialComposer}
        initialTopicForm={initialTopicForm}
        initialBotsWidth={initialBotsWidth}
        onReorderBots={reorderBots}
        xPosts={xPostEmbeds}
        doneAnimationRunId={doneAnimationRunId}
        onDoneAnimationComplete={(runId) => {
          if (selected?.id)
            setLeft((current) =>
              current[selected.id] === runId
                ? current
                : { ...current, [selected.id]: runId },
            );
        }}
        unread={unread}
        taskByConversation={taskByConversation}
        runs={runs}
        activeBotTasks={activeBotTasks}
        botTaskBadges={botTaskBadges}
        onOpenTask={onOpenTask}
        onOpenBotTasks={onOpenBotTasks ?? (() => onOpenTasks())}
        taskReviewBotIds={taskReviewBotIds}
        userAvatar={currentUser?.avatar ?? (me ? userAvatar(me) : undefined)}
        clock={clock}
        // A trace belongs to the conversation it was opened from, so switching closes it.
        // Opening one from the list, or going back to it, ends any new chat with a bot.
        // OB-81: a chat pick is one entry. From a phone's drawer the drawer entry stays
        // beneath it, so Back shows the list again; the header's back goes back instead of
        // pushing a second list.
        onSelect={(id) => {
          clearTraceBeforeNav();
          if (id === undefined) {
            onClosePane?.();
            return;
          }
          nav?.push({
            screen: "chats" as const,
            conversationId: openedHere(id),
            botId: undefined,
            overlay: undefined,
            page: undefined,
          });
        }}
        pane={pane}
        onClosePane={onClosePane}
        mobileNav={mobileNav}
        share={share}
        onShareApplied={onShareApplied}
        barFooter={(rail) => (
          <BarFooter
            client={client}
            isOwner={isOwner}
            rail={rail}
            phone={!desktop}
            activeTab={activeTab}
            routinesOn={routinesOn}
            projectsOn={projectsOn}
            workingTaskCount={workingTaskCount}
            taskNeedsAttention={taskNeedsAttention}
            auth={auth}
            onOpenWiki={onOpenWiki}
            onOpenRooms={sharingOn ? onOpenRooms : undefined}
            onOpenRoutines={onOpenRoutines}
            onOpenTasks={onOpenTasks}
            onOpenSettings={onOpenSettings}
            onOpenUpdates={onOpenUpdates}
          />
        )}
        note={CONNECTION_NOTE[connection]}
        activeRun={activeRun}
        liveText={liveText}
        failedRuns={failedRuns}
        lastRun={lastRun}
        approvals={approvals}
        onApproval={(approval, decision, scope) =>
          respond(approval, decision, scope)
        }
        busyApprovalId={busyApprovalId}
        approvalError={approvalError}
        browserHelps={browserHelps}
        onTakeOver={openTakeover}
        desktopHelps={desktopHandoffs.helps}
        onDesktopOpen={desktopHandoffs.open}
        onDesktopDone={(help) => desktopHandoffs.finish(help, "done")}
        openedDesktopHelpId={desktopHandoffs.openedId}
        busyDesktopHelpId={desktopHandoffs.busyId}
        desktopHelpError={desktopHandoffs.error}
        screenSessions={screenSessions}
        onEndScreenSession={endScreenSession}
        busyScreenSessionKey={busyScreenSessionKey}
        screenSessionError={screenSessionError}
        secretRequests={secretRequests}
        onSecretSubmit={answerSecret}
        onSecretCancel={(request) => answerSecret(request, undefined)}
        busySecretId={busySecretId}
        secretError={secretError}
        quarantines={quarantines}
        onQuarantineKeep={quarantine.keep}
        onQuarantineDiscard={quarantine.discard}
        busyQuarantineId={quarantine.busyId}
        quarantineError={quarantine.error}
        devices={devices}
        desktops={desktops}
        onDesktopStart={
          devicesOn && typeof client.desktopStart === "function"
            ? async (deviceId) => {
                await client.desktopStart(deviceId);
              }
            : undefined
        }
        onDesktopStop={
          devicesOn && typeof client.desktopStop === "function"
            ? async (deviceId, boxId) => {
                await client.desktopStop(deviceId, boxId);
              }
            : undefined
        }
        onDesktopRefresh={
          devicesOn && typeof client.desktopList === "function"
            ? async (deviceId) => {
                await client.desktopList(deviceId);
              }
            : undefined
        }
        stepsByRun={stepsByRun}
        trace={
          traceRunId
            ? { runId: traceRunId, run: traceRun, steps: traceSteps }
            : undefined
        }
        onOpenTrace={handleTrace}
        onStopRun={stopRun}
        stoppingRunId={stoppingRunId}
        stopError={
          stopError && stopError.runId === traceRunId
            ? stopError.message
            : undefined
        }
        onOpenSettings={onOpenSettings}
        // OB-61: a topical chat is a separate conversation, so it opens with fresh context.
        // The Hub's event fills the store; setting its id here opens it at once.
        onCreateTopic={async (botId, input) => {
          const created = await client.conversationCreateTopic({
            botId,
            ...input,
          });
          clearTraceBeforeNav();
          nav?.push({
            screen: "chats" as const,
            conversationId: openedHere(created.conversation.id as string),
            botId: undefined,
            overlay: undefined,
            page: undefined,
          });
          return created.conversation.id;
        }}
        // OB-61: the title and expiry are the user's; the Hub refuses a main chat here.
        onUpdateTopic={async (conversationId, input) => {
          await client.conversationUpdate({ conversationId, ...input });
        }}
        // OB-66: a deleted chat is gone for good. When it was the open one, open the bot's
        // main chat (or its fresh-chat draft when it has none yet). OB-81: the gone chat's
        // entry is replaced, so Back never lands on a conversation that no longer exists.
        onDeleteTopic={async (conversationId) => {
          const gone = conversations.find((c) => c.id === conversationId);
          await client.conversationDelete(conversationId);
          clearDraft(conversationId, (clock ?? Date.now)());
          if (openId !== conversationId) return;
          clearTraceBeforeNav();
          nav?.replace({
            screen: "chats",
            overlay: undefined,
            conversationId: undefined,
            botId: gone?.botId,
            page: undefined,
            layers: undefined,
          });
        }}
        onRestart={(conversationId) =>
          client.conversationRestart(conversationId)
        }
        // OB-50: the header's Brain button saves through `bot.update`; the picker reads the
        // Hub's brain list from the same client. Only the caller's own bots show it.
        me={me}
        brainClient={client}
        onChangeBrain={guardedChangeBrain}
        onSend={async (
          text,
          attachmentIds,
          clientMessageId,
          replyToMessageId,
        ) => {
          // A conversation that is already open gets the message; otherwise the bot the
          // caller switched to starts a new one, which then opens, so the reply lands in
          // view and the next message goes to the same conversation instead of a new one.
          // OB-48: the ids are uploads this client posted; the Hub claims them with the send.
          // Sol, #461: a manual retry passes the same idempotency key, so a send the Hub
          // accepted with a lost answer is not posted twice.
          const attachments =
            attachmentIds !== undefined && attachmentIds.length > 0
              ? [...attachmentIds]
              : undefined;
          const key = clientMessageId !== undefined ? { clientMessageId } : {};
          const reply =
            replyToMessageId !== undefined ? { replyToMessageId } : {};
          if (selected) {
            await client.chatSend({
              conversationId: selected.id,
              text,
              ...(attachments ? { attachments } : {}),
              ...key,
              ...reply,
            });
            return;
          }
          if (!starting) throw new Error("no conversation is open");
          const sent = await client.chatSend({
            botId: starting.id,
            text,
            ...(attachments ? { attachments } : {}),
            ...key,
          });
          // OB-81: the first message turns the draft into a chat; one entry, so a message
          // never adds a Back step of its own.
          nav?.push({
            screen: "chats",
            overlay: undefined,
            conversationId: openedHere(sent.conversationId),
            botId: undefined,
            page: undefined,
          });
        }}
      />
      {/* RD-01: the live view of a page the bot asked about. It opens the node's
          screencast and closes when the person is done, could not help, or stops watching. */}
      {takeover ? (
        <TakeoverOverlay
          client={client}
          help={takeover}
          botName={bots.find((b) => b.id === takeover.botId)?.name}
          onClose={closeTakeover}
        />
      ) : null}
      {tosBrainDialog}
    </>
  );
}

/**
 * The bots this user has live conversations with, as one string that changes only when that
 * set does (U-11): the switcher asks for the bot list again on each change.
 */
function conversationBotKey(
  conversations: Readonly<Record<string, Conversation>>,
): string {
  const ids = new Set<string>();
  for (const c of Object.values(conversations)) {
    if (c.archivedAt === undefined) ids.add(c.botId);
  }
  return [...ids].sort().join(",");
}
