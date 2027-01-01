import type { HubClient } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import type {
  Attachment,
  Bot,
  ConversationId,
  EmbedXPostResult,
  ProviderView,
  Routine,
} from "@bokybot/protocol";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  hasAndroidFeature,
  useAndroidBridge,
} from "./android/android-bridge.ts";
import {
  decodeAndroidShare,
  type PendingChatShare,
} from "./android/android-share.ts";
import type { ComposerSeed } from "./chat/index";
import { RoutinesPanel } from "./connectors/RoutinesPanel";
import { RoomsPanel } from "./rooms/RoomsPanel.tsx";
import type { DirectoryEntry } from "./rooms/rooms-model.ts";
import type { AuthApi } from "./settings/auth-api";
import { HubKeyGuard } from "./settings/HubKeyWarning";
import { HubSettingsProvider } from "./shared/features.tsx";
import { NotificationSyncProvider } from "./shared/notification-sync.tsx";
import { useIsDesktop } from "./shared/ResizableColumn.tsx";
import { ChatTab } from "./shell/ChatTab.tsx";
import { FirstRunTab } from "./shell/FirstRunTab.tsx";
import {
  type HubNoticeReason,
  hubNoticeFor,
  screenTab,
} from "./shell/hub-notice.tsx";
import {
  ImmersivePaneProvider,
  useImmersivePaneActive,
} from "./shell/immersive-pane.tsx";
import { MobileTabBar } from "./shell/MobileTabBar.tsx";
import { shellMoves } from "./shell/moves.ts";
import {
  initialNavState,
  leaveSettingsForChats,
  NavContext,
  type NavScreen,
  useNavHistory,
} from "./shell/nav-history.ts";
import { PowerUserShell } from "./shell/PowerUserShell.tsx";
import { ShellFrame } from "./shell/ShellFrame.tsx";
import { NO_TABS, ShellOwner } from "./shell/ShellOwner.tsx";
import { TasksTab } from "./shell/TasksTab.tsx";
import {
  type FragmentDeepLink,
  notificationOpenTarget,
  type Tab,
} from "./shell/tabs";
import { TaskBadgesProvider } from "./shell/task-badges.tsx";
import type { OpenRequest } from "./shell/types.ts";
import { requestSoftwareUpdatesScroll } from "./updates/HubVersionIndicator.tsx";
import { WikiScreen, type WikiSeed } from "./wiki/WikiScreen.tsx";

/**
 * RF-17: the tab containers and shell chrome live in `./shell/`; `App` is the composition
 * root (routing, auth gating, providers) and keeps the module's public surface unchanged —
 * `boot.tsx`, the visual proof and the tests import all of this from `./App` as before.
 */
export { conversationActivity } from "./shell/activity.ts";
export { DevicesTab } from "./shell/DevicesTab.tsx";
export type { HubNoticeReason } from "./shell/hub-notice.tsx";
export { RegistryTab } from "./shell/RegistryTab.tsx";
export type { OpenRequest } from "./shell/types.ts";

export interface AppProps {
  /** The Hub client, once a token was found. Without one the app renders, but has no Hub. */
  client?: HubClient;
  /**
   * Why there is no client. Deliberately a reason rather than the whole configuration: the
   * configuration carries the token when it is `ok`, and the app only has to explain itself.
   */
  hubReason?: HubNoticeReason;
  /** Which screen to open on. `boot.tsx` reads it from the fragment (`#devices`). */
  initialTab?: Tab;
  /**
   * AA-02: a conversation or bot native opened the page for
   * (`#chats&conversation=…` / `#chats&bot=…`). A bridge `open` message does the
   * same after load.
   */
  initialDeepLink?: FragmentDeepLink;
  /** The conversation open on the chat screen. Lets a proof render a conversation without a click. */
  initialConversationId?: ConversationId;
  /** The run whose trace opens on load. Used by the visual proof, like `initialConversationId`. */
  initialTraceRunId?: string;
  /** The bots the chat screen starts with. Used by the visual proof, like `initialConversationId`. */
  initialBots?: readonly Bot[];
  /**
   * OB-67: the providers the chat header names a brain's source from. Used by the visual
   * proof, like `initialBots`; the live app reads `provider.list` itself.
   */
  initialProviders?: readonly ProviderView[];
  /**
   * OB-48: the text and files the chat box starts with. Used by the visual proof, like
   * `initialBots`: a draft with previews only exists after clicks otherwise.
   */
  initialComposer?: ComposerSeed;
  /** OB-61: the phone chats drawer starts open. Used by the visual proof. */
  initialChatsOpen?: boolean;
  /** OB-61: the New topical chat form starts open. Used by the visual proof. */
  initialTopicForm?: boolean;
  /** OB-70: the chat header's "…" menu starts open. Used by the visual proof. */
  initialMoreOpen?: boolean;
  /** OB-71: the bot column's width on first paint. Used by the visual proof. */
  initialBotsWidth?: number;
  /**
   * OB-80: X post cards the visual proof starts with, by URL. The live app asks the Hub
   * (`embed.xPost`); a still page has no JavaScript, so its cards are seeded.
   */
  initialXPosts?: Readonly<Record<string, EmbedXPostResult>>;
  /** OB-80: where a seeded card's image comes from. Default: the Hub's attachment route. */
  xPostImage?: (attachment: Attachment) => string;
  /** The routines the Routines screen starts with. Used by the visual proof, like `initialBots`. */
  initialRoutines?: readonly Routine[];
  /** OB-55: the wiki screen's seed. Used by the visual proof, like `initialRoutines`. */
  initialWiki?: WikiSeed;
  /**
   * The clock the chat screen's held-secret card reads (U-34). A function, not a value, so
   * an injected test clock (or `Date.now`) is read at each chat render rather than frozen
   * when `App` first mounts — `App` has no Hub subscription, so the chat re-renders long
   * after it does.
   */
  clock?: (() => number) | undefined;
  /**
   * The bot the chat screen starts a new conversation with, when no conversation is open.
   * Used by the visual proof, like `initialConversationId`.
   */
  initialBotId?: Bot["id"];
  /** What the Settings dialog shows: the account panel when signed in with a session (H-10). */
  settings?: ReactNode;
  /**
   * Sign-in actions for confirming it's you before revoking a device (H-12) and before
   * "Always for this device" on an approval card (U-14, which changes a device's policy).
   */
  auth?: { api: AuthApi; totp: boolean };
  /**
   * The signed-in user is the Hub's owner, so the first-run wizard (U-10) may open here. The
   * wizard still decides for itself whether this Hub needs it.
   */
  firstRun?: boolean;
}

export function App(props: AppProps = {}) {
  return (
    <ImmersivePaneProvider>
      <AppInner {...props} />
    </ImmersivePaneProvider>
  );
}

function AppInner({
  client,
  hubReason,
  initialTab,
  initialDeepLink,
  initialConversationId,
  initialTraceRunId,
  initialBots,
  initialProviders,
  initialBotId,
  initialComposer,
  initialChatsOpen,
  initialTopicForm,
  initialMoreOpen,
  initialBotsWidth,
  initialXPosts,
  xPostImage,
  initialRoutines,
  initialWiki,
  clock,
  settings,
  auth,
  firstRun,
}: AppProps = {}) {
  /**
   * OB-81: the address bar, and one state the whole app restores from. Every meaningful move
   * pushes an entry (`nav.push`), a correction replaces one (`nav.replace`), and Back offers
   * the previous state to the screens below rather than leaving BokyBot.
   */
  const [initialNav] = useState(() =>
    initialNavState({
      initialTab,
      initialConversationId: initialConversationId as string | undefined,
      initialBotId: initialBotId as string | undefined,
      ...(initialDeepLink?.taskId !== undefined
        ? { initialTaskId: initialDeepLink.taskId }
        : {}),
      ...(initialChatsOpen
        ? { overlay: "chats" as const }
        : initialMoreOpen
          ? { overlay: "more" as const }
          : {}),
      hash: typeof window === "undefined" ? "" : window.location.hash,
    }),
  );
  const nav = useNavHistory(initialNav);
  /** The screen behind any overlay: Settings opens over it and closes back onto it. */
  const screen: NavScreen = nav.state.screen;
  const tab: Tab =
    nav.state.overlay === "settings" ? "settings" : screenTab(screen);
  const [openRequest, setOpenRequest] = useState<OpenRequest | undefined>(() =>
    initialDeepLink === undefined ||
    (initialDeepLink.conversationId === undefined &&
      initialDeepLink.botId === undefined)
      ? undefined
      : {
          ...(initialDeepLink.conversationId !== undefined
            ? { conversationId: initialDeepLink.conversationId }
            : {}),
          ...(initialDeepLink.botId !== undefined
            ? { botId: initialDeepLink.botId }
            : {}),
          nonce: 0,
        },
  );
  const [share, setShare] = useState<PendingChatShare>();
  const shareNonce = useRef(0);
  const shareReadySent = useRef(false);
  const android = useAndroidBridge();
  // The task the Tasks screen shows, so switching away and back preserves selection.
  const [openTaskId, setOpenTaskId] = useState<string | undefined>(
    () => initialDeepLink?.taskId ?? initialNav.taskId,
  );
  useEffect(() => {
    if (nav.state.screen === "tasks" && nav.state.taskId !== undefined) {
      setOpenTaskId(nav.state.taskId);
    }
  }, [nav.state.screen, nav.state.taskId]);

  /**
   * AA-02: open a chat or task target without reloading. The nonce makes the same target
   * twice still a new request (a notification tapped again after going back). The chat
   * screen itself writes the matching history entry.
   */
  const requestOpen = useCallback(
    (target: FragmentDeepLink) => {
      if (target.taskId !== undefined) {
        setOpenTaskId(target.taskId);
        nav.push({
          screen: "tasks",
          taskId: target.taskId,
          overlay: undefined,
          page: undefined,
        });
        return;
      }
      if (target.conversationId === undefined && target.botId === undefined) {
        return;
      }
      setOpenRequest((previous) => ({
        ...(target.conversationId !== undefined
          ? { conversationId: target.conversationId }
          : {}),
        ...(target.botId !== undefined ? { botId: target.botId } : {}),
        nonce: (previous?.nonce ?? 0) + 1,
      }));
    },
    [nav],
  );

  // AA-02: a notification or widget tap while the page is loaded.
  useEffect(() => {
    if (!android || !hasAndroidFeature(android, "open")) return;
    return android.bridge.onOpen((target) => requestOpen(target));
  }, [android, requestOpen]);

  // Web Push notification click while an app window is already open.
  useEffect(() => {
    if (
      typeof navigator === "undefined" ||
      !("serviceWorker" in navigator) ||
      typeof navigator.serviceWorker?.addEventListener !== "function"
    ) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const target = notificationOpenTarget(event.data);
      if (target) requestOpen(target);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () =>
      navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [requestOpen]);

  // AA-02: native holds a share until the page says the chat UI can take it. The
  // listener goes first, so a share delivered after `share.ready` is never missed.
  useEffect(() => {
    if (!android || !hasAndroidFeature(android, "share")) return;
    return android.bridge.onShare((incoming) => {
      const decoded = decodeAndroidShare(incoming);
      if (!decoded) return;
      // A share belongs to the chat list; the same open chat stays open under it.
      nav.push({ screen: "chats", overlay: undefined });
      const nonce = ++shareNonce.current;
      setShare({ ...decoded, nonce });
    });
  }, [android, nav]);

  useEffect(() => {
    if (shareReadySent.current) return;
    if (!android || !hasAndroidFeature(android, "share")) return;
    // A token-only tab is not a session: native's share belongs to a signed-in chat.
    if (!client || !auth) return;
    shareReadySent.current = true;
    android.bridge.post({ type: "share.ready" });
  }, [android, client, auth]);

  // W-05: every owner session checks Hub facts, including after claim and sign-in.
  const [wizard, setWizard] = useState(firstRun === true && auth !== undefined);
  const notNeeded = useCallback(() => setWizard(false), []);

  // OB-44/OB-81: the app's moves over the one address bar (RF-17: `shell/moves.ts`).
  const { show, backToChats, openSettings, closeSettings, tabTap } =
    shellMoves(nav);
  /**
   * Mobile overhaul: below `md` a task opens as a screen of its own (a pushed entry, so Back
   * returns to the list); desktop keeps OB-81's replace, the list and thread side by side.
   */
  const desktop = useIsDesktop();
  const taskFromList = useRef(false);
  useEffect(() => {
    if (nav.state.taskId === undefined) taskFromList.current = false;
  }, [nav.state.taskId]);
  const closeTaskDetail = () => {
    if (taskFromList.current && nav.back()) return;
    nav.replace({ taskId: undefined });
  };

  /**
   * OB-78d: the Capabilities screen's "Set up…" entries ask Boss. Settings closes, the chat
   * screen opens the owner's primary bot's main chat (ChatTab's listener does that), and the
   * text lands in the composer through the same path an Android share uses. It is never sent.
   */
  const askBoss = useCallback(
    (text: string) => {
      leaveSettingsForChats(nav);
      const nonce = ++shareNonce.current;
      setShare({ text, files: [], nonce });
    },
    [nav],
  );

  const reason = hubReason ?? "no-token";
  // Rooms (P1-6): use `bot.shareTargets` so EVERY enabled Hub user (owner and members) can
  // pick room invitees by display name, falling back to `auth.api.members()` when unavailable.
  const roomsAuthApi = auth?.api;
  const loadRoomDirectory = useMemo(() => {
    if (client === undefined && roomsAuthApi === undefined) return undefined;
    return async (): Promise<DirectoryEntry[]> => {
      if (client) {
        try {
          const res = await client.request("bot.shareTargets", {});
          return res.people.map((u) => ({
            userId: u.userId,
            name: u.displayName,
          }));
        } catch {
          // Fall through to owner-only members API when shareTargets is unavailable.
        }
      }
      if (!roomsAuthApi) return [];
      const members = await roomsAuthApi.members();
      return members
        .filter((member) => !member.disabled)
        .map((member) => ({ userId: member.userId, name: member.loginName }));
    };
  }, [client, roomsAuthApi]);
  // OB-44: Routines, Tasks and Wiki share the pane beside the one bot bar, so the bar
  // never disappears and there is always a way back. OB-77: Settings is an overlay now, so
  // the chat stays in the pane and is dimmed behind it instead of being replaced. OB-81: the
  // screen behind the overlay is still the one `nav.state.screen` names, so the pane stays
  // mounted under Settings and Forward brings it back.
  const pane =
    client && screen === "routines" ? (
      // Routines arrive over `routine.list` rather than as events — the protocol has none
      // for them — so the screen asks when it is opened, and each change is answered with
      // the routine the Hub saved.
      <RoutinesPanel client={client} initialRoutines={initialRoutines} />
    ) : client && screen === "tasks" ? (
      // Background tasks (Mini T3 Code): owner-only view over the client store.
      <TasksTab
        selectedId={openTaskId}
        onSelect={(id) => {
          setOpenTaskId(id);
          if (!desktop && id !== undefined) {
            taskFromList.current = nav.state.taskId === undefined;
            nav.push({ taskId: id });
            return;
          }
          nav.replace({ taskId: id });
        }}
        {...(desktop
          ? {}
          : {
              detailOpen: nav.state.taskId !== undefined,
              onCloseDetail: closeTaskDetail,
            })}
        auth={auth}
        clock={clock}
      />
    ) : client && screen === "wiki" ? (
      // OB-55: Sarel's vault. The screen asks the Hub for its pages itself (wiki.list has
      // no event), so the tab only decides when it is on.
      <WikiScreen client={client} {...(initialWiki ?? {})} />
    ) : client && screen === "rooms" ? (
      // Multi-user Rooms: rooms, members and bots arrive over `room.*` calls and events.
      <RoomsPanel client={client} loadDirectory={loadRoomDirectory} />
    ) : undefined;
  // The chat screen fills the column (its message list scrolls, its composer stays put), so it
  // skips the padded, scrolling wrapper the other screens use.
  const fills = client !== undefined;
  const settingsScreen =
    nav.state.overlay === "settings" && settings !== undefined && !client;
  // Mobile overhaul: the phone's bottom tab bar (it renders nothing at desktop width).
  const mobileNav = client ? (
    <MobileTabBar active={tab} onSelect={(next) => tabTap(next, tab)} />
  ) : undefined;
  const body = settingsScreen ? (
    // No Hub, but a screen to draw: the visual proof renders the panels this way.
    settings
  ) : client ? (
    <ChatTab
      initialTraceRunId={initialTraceRunId}
      initialBots={initialBots}
      initialProviders={initialProviders}
      initialComposer={initialComposer}
      initialTopicForm={initialTopicForm}
      initialBotsWidth={initialBotsWidth}
      {...(initialXPosts === undefined ? {} : { initialXPosts })}
      {...(xPostImage === undefined ? {} : { xPostImage })}
      auth={auth}
      clock={clock}
      activeTab={tab}
      openRequest={openRequest}
      {...(share === undefined ? {} : { share })}
      onShareApplied={(nonce) =>
        setShare((current) => (current?.nonce === nonce ? undefined : current))
      }
      onBossDraft={askBoss}
      pane={pane}
      onClosePane={backToChats}
      mobileNav={tab === "settings" ? undefined : mobileNav}
      onOpenSettings={() => openSettings()}
      onOpenUpdates={() => {
        requestSoftwareUpdatesScroll();
        openSettings("advanced");
      }}
      onOpenRoutines={() => show("routines")}
      onOpenTasks={() => show("tasks")}
      onOpenTask={(taskId) => {
        setOpenTaskId(taskId);
        nav.push({
          screen: "tasks",
          taskId,
          overlay: undefined,
          page: undefined,
        });
      }}
      onOpenBotTasks={(_botId, topTaskId) => {
        if (desktop && topTaskId !== undefined) {
          setOpenTaskId(topTaskId);
          if (nav.state.screen === "tasks") {
            nav.replace({ taskId: topTaskId });
            return;
          }
          nav.push({
            screen: "tasks",
            taskId: topTaskId,
            overlay: undefined,
            page: undefined,
          });
          return;
        }
        if (nav.state.screen === "tasks") {
          if (nav.state.taskId !== undefined) {
            nav.push({ taskId: undefined });
          }
          return;
        }
        nav.push({
          screen: "tasks",
          taskId: undefined,
          overlay: undefined,
          page: undefined,
        });
      }}
      onOpenWiki={() => show("wiki")}
      onOpenRooms={() => show("rooms")}
    />
  ) : (
    hubNoticeFor(reason, tab)
  );

  // OB-77: Settings is a dialog over the app. The chat below stays mounted (so closing lands
  // on the same conversation) but is inert while the dialog is up.
  const settingsOpen = client !== undefined && nav.state.overlay === "settings";
  // Mobile overhaul: a phone conversation or immersive detail pane has its own
  // header; the brand line steps aside so the thread gets the height.
  const immersive = useImmersivePaneActive();
  const conversationForeground =
    client !== undefined &&
    screen === "chats" &&
    nav.state.overlay !== "chats" &&
    (nav.state.conversationId ?? nav.state.botId) !== undefined;

  const frame = (
    off: ReadonlySet<Tab> = NO_TABS,
    splitPane?: ReactNode | undefined,
  ) => (
    <ShellFrame
      tab={tab}
      fills={fills}
      off={off}
      body={body}
      splitPane={splitPane}
      settingsOpen={settingsOpen}
      {...(settings === undefined ? {} : { settings })}
      settingsFooter={nav.state.section === undefined ? mobileNav : undefined}
      hideBrandHeader={conversationForeground || immersive}
      onCloseSettings={closeSettings}
    />
  );

  // The first-run wizard (U-10) takes the whole page while it is open: there are no tabs to
  // switch to in the middle of setup. It sits behind the same key gate as the app (W-06,
  // SEC-30): a Hub whose key changed is explained, never hidden behind "Connecting…".
  if (wizard && client && auth) {
    return (
      <NavContext.Provider value={nav}>
        <HubProvider client={client}>
          <HubKeyGuard>
            <FirstRunTab
              api={auth.api}
              totp={auth.totp}
              origin={globalThis.location?.origin ?? ""}
              onFinish={(conversationId, botId) => {
                setWizard(false);
                // OB-81: the conversation the wizard made is a move like any other, so the
                // chat opens as a history entry instead of being forced into the address.
                nav.push({
                  screen: "chats",
                  overlay: undefined,
                  conversationId: conversationId,
                  botId: botId,
                  page: undefined,
                });
              }}
              onNotNeeded={notNeeded}
            />
          </HubKeyGuard>
        </HubProvider>
      </NavContext.Provider>
    );
  }

  // The Hub hooks need a provider; without a client there is nothing to provide. The bar's
  // owner flag and the feature switches are read inside the provider. The gate on a Hub whose
  // key changed is inside it too (SEC-30): the app is not shown at all while the client
  // refuses that Hub.
  const shell = client ? (
    <HubProvider client={client}>
      <HubKeyGuard>
        <NotificationSyncProvider>
          <HubSettingsProvider>
            <TaskBadgesProvider>
              <PowerUserShell
                auth={auth}
                clock={clock}
                initialBots={initialBots}
                initialProviders={initialProviders}
                initialRoutines={initialRoutines}
                onRequestOpen={requestOpen}
              >
                {({ splitPane }) => (
                  <ShellOwner
                    render={(off) => frame(off, splitPane)}
                    tab={screen}
                    onTabOff={() =>
                      nav.replace({
                        screen: "chats",
                        overlay: undefined,
                        page: undefined,
                      })
                    }
                  />
                )}
              </PowerUserShell>
            </TaskBadgesProvider>
          </HubSettingsProvider>
        </NotificationSyncProvider>
      </HubKeyGuard>
    </HubProvider>
  ) : (
    frame()
  );
  return <NavContext.Provider value={nav}>{shell}</NavContext.Provider>;
}
