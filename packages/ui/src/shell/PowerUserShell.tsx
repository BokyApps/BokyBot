/**
 * Power-User Shell Coordinator (`packages/ui/src/shell/PowerUserShell.tsx`).
 *
 * Connects the global `Cmd+K` Command Palette, Unified "Needs You" Inbox, and
 * Desktop Split-Pane & Worktree Diff Supervision Drawer to live Hub state while
 * keeping `App.tsx` and `ShellFrame.tsx` clean and conflict-free.
 */
import {
  useActiveRun,
  useConnection,
  useConnectionState,
  useConversations,
  useDevices,
  useHubClient,
  useHubSelector,
  useTasks,
} from "@bokybot/client/react";
import type {
  Bot,
  BrainView,
  ConversationId,
  ProviderView,
  Routine,
  TaskId,
} from "@bokybot/protocol";
import { RunId } from "@bokybot/protocol";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useGuardedBrainChange } from "../bots/TosSharingWarning.tsx";
import { latestBotConversation } from "../chat/activity.ts";
import {
  useApprovalConfirm,
  useApprovalResponder,
} from "../chat/approval-confirm.ts";
import { DEFAULT_TOPIC_DAYS } from "../chat/topics.ts";
import {
  selectNeedsYouItems,
  selectPendingQuarantines,
} from "../inbox/needs-you.ts";
import { CommandPalette } from "../palette/CommandPalette.tsx";
import { buildPaletteCommands, useUiMode } from "../palette/commands.ts";
import {
  KEEP_REAUTH_REASON,
  useQuarantineActions,
} from "../quarantine/QuarantinePanel.tsx";
import { Reauth } from "../settings/AccountPanel.tsx";
import { useFeature } from "../shared/features.tsx";
import {
  DOCKED_SPLIT_QUERY,
  useMediaQuery,
} from "../shared/ResizableColumn.tsx";
import { useTheme } from "../theme.ts";
import { type NavLayer, useNav } from "./nav-history.ts";
import { useNavLayer } from "./nav-layer.ts";
import {
  PowerUserContext,
  type PowerUserController,
  type SplitPaneTab,
} from "./power-user-context.tsx";
import { SplitSupervisionDrawer } from "./SplitSupervisionDrawer.tsx";
import type { FragmentDeepLink } from "./tabs.ts";
import type { ShellAuth } from "./types.ts";

const SPLIT_LAYER_KINDS: readonly SplitPaneTab[] = [
  "needs_you",
  "supervision",
  "worktree_diff",
];

function findSplitLayer(
  layers: readonly NavLayer[] | undefined,
): SplitPaneTab | undefined {
  if (!layers) return undefined;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const kind = layers[i]?.kind;
    if (kind && (SPLIT_LAYER_KINDS as readonly string[]).includes(kind)) {
      return kind as SplitPaneTab;
    }
  }
  return undefined;
}

export function PowerUserShell({
  auth,
  clock,
  initialBots,
  initialProviders,
  initialRoutines,
  onRequestOpen,
  children,
}: {
  auth: ShellAuth;
  clock?: (() => number) | undefined;
  initialBots?: readonly Bot[] | undefined;
  initialProviders?: readonly ProviderView[] | undefined;
  initialRoutines?: readonly Routine[] | undefined;
  onRequestOpen: (target: FragmentDeepLink) => void;
  children: (props: { splitPane: ReactNode | undefined }) => ReactNode;
}) {
  const client = useHubClient();
  const nav = useNav();
  const connection = useConnectionState();
  const currentUser = useConnection().user;
  const isOwner = currentUser?.role === "owner";
  const routinesOn = useFeature("routines");
  const projectsOn = useFeature("projects");
  const devicesOn = useFeature("devices");
  const { mode: uiMode, toggle: toggleUiMode } = useUiMode();
  const { theme, setTheme, scheme, setScheme } = useTheme();

  const docked = useMediaQuery(DOCKED_SPLIT_QUERY);
  const paletteLayer = useNavLayer("palette");
  const paletteOpen = paletteLayer.open;
  const [localSplitOpen, setLocalSplitOpen] = useState(false);
  const [localSplitTab, setLocalSplitTab] =
    useState<SplitPaneTab>("supervision");
  const navSplitTab = findSplitLayer(nav?.state.layers);
  const useNavSplit = !docked && nav !== undefined;
  const splitOpen = useNavSplit ? navSplitTab !== undefined : localSplitOpen;
  const splitTab: SplitPaneTab = useNavSplit
    ? (navSplitTab ?? localSplitTab)
    : localSplitTab;

  // Reconcile drawer state when crossing the 1024px breakpoint so mobile split layers
  // are never stranded in history on desktop and desktop localOpen never resurrects on mobile.
  const prevDockedRef = useRef(docked);
  useEffect(() => {
    const wasDocked = prevDockedRef.current;
    prevDockedRef.current = docked;
    if (!nav) return;
    if (docked) {
      if (navSplitTab !== undefined) {
        setLocalSplitTab(navSplitTab);
        setLocalSplitOpen(true);
        nav.closeLayer(navSplitTab);
      }
    } else if (wasDocked && localSplitOpen) {
      setLocalSplitOpen(false);
      if (navSplitTab === undefined) {
        const cur = nav.state.layers;
        if (cur && cur.length > 0) {
          nav.replace({ layers: [{ kind: localSplitTab }, ...cur] });
        } else {
          nav.openLayer({ kind: localSplitTab });
        }
      }
    }
  }, [docked, localSplitOpen, localSplitTab, nav, navSplitTab]);

  const conversations = useConversations();
  const tasks = useTasks();
  const allDevices = useDevices();
  const devices = devicesOn ? allDevices : [];

  const botsVersion = useHubSelector((s) => s.botsVersion);
  const [bots, setBots] = useState<readonly Bot[]>(initialBots ?? []);
  useEffect(() => {
    void botsVersion;
    if (initialBots) {
      setBots(initialBots);
      return;
    }
    if (typeof client.botList !== "function") return;
    let alive = true;
    void client
      .botList()
      .then((r) => {
        if (alive) setBots(r.bots);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [botsVersion, client, initialBots]);

  const [routines, setRoutines] = useState<readonly Routine[]>(
    initialRoutines ?? [],
  );
  const refreshRoutines = useCallback(async () => {
    if (
      initialRoutines ||
      !routinesOn ||
      typeof client.routineList !== "function"
    )
      return;
    try {
      const r = await client.routineList();
      setRoutines(r.routines);
    } catch {
      // Ignore transient disconnects.
    }
  }, [client, initialRoutines, routinesOn]);

  useEffect(() => {
    if (connection !== "live") return;
    void refreshRoutines();
  }, [connection, refreshRoutines]);

  const [brains, setBrains] = useState<readonly BrainView[]>([]);
  const [providers, setProviders] = useState<readonly ProviderView[]>(
    initialProviders ?? [],
  );
  useEffect(() => {
    if (!paletteOpen) return;
    let alive = true;
    if (typeof client.request === "function") {
      void Promise.resolve(
        client.request("brain.list", {}) as Promise<{ brains?: BrainView[] }>,
      )
        .then((r) => {
          if (alive && Array.isArray(r?.brains)) setBrains(r.brains);
        })
        .catch(() => {});
    }
    if (!initialProviders && typeof client.providerList === "function") {
      void client
        .providerList()
        .then((r) => {
          if (alive) setProviders(r.providers);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [client, initialProviders, paletteOpen]);

  // Active conversation & bot resolution
  const navBotId = nav?.state.botId as Bot["id"] | undefined;
  const navConvId = nav?.state.conversationId as ConversationId | undefined;
  const mainOfNavBot = navBotId
    ? conversations.find(
        (c) =>
          c.botId === navBotId &&
          c.kind === "main" &&
          c.archivedAt === undefined,
      )
    : undefined;
  const openConvId = navConvId ?? mainOfNavBot?.id;
  const selectedConversation = conversations.find((c) => c.id === openConvId);
  const activeBotId = selectedConversation?.botId ?? navBotId ?? bots[0]?.id;
  const activeBot = bots.find((b) => b.id === activeBotId);
  const canEditActiveBot =
    activeBot !== undefined &&
    currentUser !== undefined &&
    activeBot.userId === currentUser.id;

  const activeRun = useActiveRun(selectedConversation?.id);
  const runs = useHubSelector((s) => s.runs);
  const runIds = useHubSelector((s) => s.runIds);
  const stepsByRun = useHubSelector((s) => s.steps);
  const allApprovals = useHubSelector((s) => s.approvals);
  const allSecretRequests = useHubSelector((s) => s.secretRequests);
  const allBrowserHelps = useHubSelector((s) => s.browserHelps);
  const allDesktopHelps = useHubSelector((s) => s.desktopHelps);
  const allQuarantines = useHubSelector((s) => s.quarantines);
  const allMessages = useHubSelector((s) => s.messages);

  const latestRunId = selectedConversation
    ? runIds[selectedConversation.id]?.at(-1)
    : undefined;
  const latestRun = latestRunId ? runs[latestRunId] : undefined;

  const now = clock?.() ?? Date.now();

  const pendingQuarantines = useMemo(
    () => selectPendingQuarantines(allQuarantines, now),
    [allQuarantines, now],
  );

  const needsYouItems = useMemo(
    () =>
      selectNeedsYouItems({
        approvals: allApprovals,
        secretRequests: allSecretRequests,
        browserHelps: allBrowserHelps,
        desktopHelps: allDesktopHelps,
        tasks: projectsOn && isOwner ? tasks : [],
        conversations,
        messages: allMessages,
        runs,
        runIds,
        routines: routinesOn ? routines : [],
        bots,
        devices,
        currentUserId: currentUser?.id,
        now,
      }),
    [
      allApprovals,
      allBrowserHelps,
      allDesktopHelps,
      allMessages,
      allSecretRequests,
      bots,
      conversations,
      currentUser?.id,
      devices,
      isOwner,
      now,
      projectsOn,
      routines,
      routinesOn,
      runIds,
      runs,
      tasks,
    ],
  );

  // Inline approval responder for Needs You inbox
  const confirm = useApprovalConfirm();
  const { busyApprovalId, approvalError, respond } = useApprovalResponder({
    client,
    hasSession: auth !== undefined,
    confirm,
  });

  // Inline held-secret actions for Needs You inbox (Save to Vault, Dismiss, Dismiss all)
  const quarantineActions = useQuarantineActions(
    client,
    auth !== undefined,
    clock,
  );

  const [stoppingRunId, setStoppingRunId] = useState<string | undefined>(
    undefined,
  );
  const stopRun = useCallback(
    async (runId: string) => {
      setStoppingRunId(runId);
      try {
        await client.runCancel(RunId.parse(runId));
      } catch {
        // Ignore already-finished runs.
      } finally {
        setStoppingRunId((curr) => (curr === runId ? undefined : curr));
      }
    },
    [client],
  );

  const [retryingRoutineId, setRetryingRoutineId] = useState<
    Routine["id"] | undefined
  >(undefined);
  const retryRoutine = useCallback(
    async (routine: Routine) => {
      setRetryingRoutineId(routine.id);
      try {
        const maybeRunNow = (
          client as unknown as {
            routineRunNow?: (id: Routine["id"]) => Promise<unknown>;
          }
        ).routineRunNow;
        if (typeof maybeRunNow === "function") {
          await maybeRunNow.call(client, routine.id);
          await refreshRoutines();
          return;
        }
        nav?.push({
          screen: "routines",
          overlay: undefined,
          page: undefined,
        });
      } catch {
        nav?.push({
          screen: "routines",
          overlay: undefined,
          page: undefined,
        });
      } finally {
        setRetryingRoutineId((curr) =>
          curr === routine.id ? undefined : curr,
        );
      }
    },
    [client, nav, refreshRoutines],
  );

  const { changeBrain, dialog: tosBrainDialog } = useGuardedBrainChange({
    client,
    bots,
    providers,
    brains,
    onUpdated: (updated) => {
      setBots((curr) => curr.map((b) => (b.id === updated.id ? updated : b)));
    },
  });

  const openSplitTab = useCallback(
    (tab: SplitPaneTab) => {
      setLocalSplitTab(tab);
      if (!docked && nav) {
        nav.openLayer({ kind: tab });
      } else {
        setLocalSplitOpen(true);
      }
    },
    [docked, nav],
  );

  const changeSplitTab = useCallback(
    (tab: SplitPaneTab) => {
      setLocalSplitTab(tab);
      if (!docked && nav && navSplitTab !== undefined) {
        nav.replaceTopLayer({ kind: tab });
      }
    },
    [docked, nav, navSplitTab],
  );

  const closeSplitPane = useCallback(() => {
    if (!docked && nav) {
      if (navSplitTab !== undefined) nav.closeLayer(navSplitTab);
    } else {
      setLocalSplitOpen(false);
    }
  }, [docked, nav, navSplitTab]);

  const toggleSplitPane = useCallback(() => {
    if (!docked && nav) {
      if (navSplitTab !== undefined) nav.closeLayer(navSplitTab);
      else nav.openLayer({ kind: localSplitTab });
    } else {
      setLocalSplitOpen((v) => !v);
    }
  }, [docked, localSplitTab, nav, navSplitTab]);

  // Escape closes the mobile slide-over drawer through the same nav layer path as × and backdrop.
  useEffect(() => {
    if (!splitOpen || docked || paletteOpen || typeof document === "undefined")
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        ) !== null ||
        document.querySelector("dialog[open]") !== null
      ) {
        return;
      }
      event.preventDefault();
      closeSplitPane();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [closeSplitPane, docked, paletteOpen, splitOpen]);

  const controller = useMemo<PowerUserController>(
    () => ({
      paletteOpen,
      splitOpen,
      splitTab,
      needsYouCount: needsYouItems.length,
      openPalette: () => paletteLayer.show(),
      closePalette: () => paletteLayer.close(),
      openNeedsYou: () => {
        openSplitTab("needs_you");
        void refreshRoutines();
      },
      openSupervision: () => {
        openSplitTab("supervision");
      },
      openWorktreeDiff: () => {
        openSplitTab("worktree_diff");
      },
      toggleSplitPane,
      closeSplitPane,
      setSplitTab: changeSplitTab,
    }),
    [
      changeSplitTab,
      closeSplitPane,
      needsYouItems.length,
      openSplitTab,
      paletteLayer,
      paletteOpen,
      refreshRoutines,
      splitOpen,
      splitTab,
      toggleSplitPane,
    ],
  );

  const jumpToConversation = useCallback(
    (conversationId: string, botId?: string) => {
      onRequestOpen({
        conversationId: conversationId as ConversationId,
        ...(botId ? { botId: botId as Bot["id"] } : {}),
      });
      nav?.push({
        screen: "chats",
        conversationId,
        botId: undefined,
        overlay: undefined,
        page: undefined,
      });
    },
    [nav, onRequestOpen],
  );

  const jumpToTask = useCallback(
    (taskId: TaskId) => {
      onRequestOpen({ taskId });
    },
    [onRequestOpen],
  );

  const commands = useMemo(
    () =>
      buildPaletteCommands({
        bots,
        activeBot,
        canEditActiveBot,
        conversations,
        selectedConversation,
        tasks: projectsOn && isOwner ? tasks : [],
        routines: routinesOn ? routines : [],
        brains,
        providers,
        needsYouCount: needsYouItems.length,
        splitOpen,
        activeRunId: activeRun?.id,
        uiMode,
        theme,
        scheme,
        routinesEnabled: routinesOn,
        tasksEnabled: projectsOn,
        isOwner,
        onSelectBot: (botId) => {
          const taskConvIds = new Set<string>(
            tasks.map((t) => t.conversationId),
          );
          const chatConvs =
            taskConvIds.size === 0
              ? conversations
              : conversations.filter((c) => !taskConvIds.has(c.id));
          const latest = latestBotConversation(chatConvs, botId);
          if (latest !== undefined && latest.kind !== "main") {
            jumpToConversation(latest.id, botId);
            return;
          }
          onRequestOpen({ botId });
          nav?.push({
            screen: "chats",
            botId,
            conversationId: undefined,
            overlay: undefined,
            page: undefined,
          });
        },
        onSelectConversation: (conversationId) => {
          jumpToConversation(conversationId);
        },
        onCreateTopic: async (botId) => {
          try {
            const created = await client.conversationCreateTopic({
              botId,
              expiryDays: DEFAULT_TOPIC_DAYS,
            });
            jumpToConversation(created.conversation.id, botId);
          } catch {
            // Ignore transient create failure.
          }
        },
        onRestartConversation: async (conversationId) => {
          try {
            await client.conversationRestart(conversationId);
          } catch {
            // Ignore transient restart failure.
          }
        },
        onStopRun: stopRun,
        onChangeBrain: changeBrain,
        onOpenNeedsYou: controller.openNeedsYou,
        onToggleSplitPane: controller.toggleSplitPane,
        onOpenWorktreeDiff: controller.openWorktreeDiff,
        onOpenSupervision: controller.openSupervision,
        onOpenTasks:
          projectsOn && isOwner
            ? () =>
                nav?.push({
                  screen: "tasks",
                  overlay: undefined,
                  page: undefined,
                })
            : undefined,
        onSelectTask: projectsOn && isOwner ? jumpToTask : undefined,
        onOpenRoutines: routinesOn
          ? () =>
              nav?.push({
                screen: "routines",
                overlay: undefined,
                page: undefined,
              })
          : undefined,
        onOpenWiki: () =>
          nav?.push({ screen: "wiki", overlay: undefined, page: undefined }),
        onOpenSettingsSection: (section) =>
          nav?.push({ overlay: "settings", section }),
        onToggleUiMode: () => {
          toggleUiMode();
        },
        onSetTheme: setTheme,
        onSetScheme: setScheme,
      }),
    [
      activeBot,
      activeRun?.id,
      bots,
      brains,
      canEditActiveBot,
      changeBrain,
      client,
      controller.openNeedsYou,
      controller.openSupervision,
      controller.openWorktreeDiff,
      controller.toggleSplitPane,
      conversations,
      isOwner,
      jumpToConversation,
      jumpToTask,
      nav,
      needsYouItems.length,
      onRequestOpen,
      projectsOn,
      providers,
      routines,
      routinesOn,
      scheme,
      selectedConversation,
      setScheme,
      setTheme,
      splitOpen,
      stopRun,
      tasks,
      theme,
      toggleUiMode,
      uiMode,
    ],
  );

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

  if (quarantineActions.stepUp && auth) {
    return (
      <Reauth
        api={auth.api}
        totp={auth.totp}
        reason={KEEP_REAUTH_REASON}
        onDone={quarantineActions.confirmed}
      />
    );
  }

  const splitPaneNode = splitOpen ? (
    <SplitSupervisionDrawer
      client={client}
      tab={splitTab}
      onTabChange={changeSplitTab}
      onClose={closeSplitPane}
      activeBot={activeBot}
      isActiveBotOwned={canEditActiveBot}
      activeRun={activeRun}
      latestRun={latestRun}
      stepsByRun={stepsByRun}
      devices={devices}
      stoppingRunId={stoppingRunId}
      onStopRun={stopRun}
      needsYouItems={needsYouItems}
      pendingQuarantinesCount={pendingQuarantines.length}
      now={now}
      busyApprovalId={busyApprovalId}
      approvalError={approvalError}
      discardingAllQuarantines={quarantineActions.discardingAll}
      quarantineBulkError={quarantineActions.bulkError}
      retryingRoutineId={retryingRoutineId}
      onRespondApproval={(a, decision, scope) => respond(a, decision, scope)}
      onDiscardAllQuarantines={
        typeof client.secretDiscardAll === "function"
          ? quarantineActions.discardAll
          : undefined
      }
      onOpenVault={() => {
        if (docked || !nav) setLocalSplitOpen(false);
        nav?.push({ overlay: "settings", section: "vault" });
      }}
      onJumpToConversation={jumpToConversation}
      onJumpToTask={jumpToTask}
      onOpenRoutines={
        routinesOn
          ? () =>
              nav?.push({
                screen: "routines",
                overlay: undefined,
                page: undefined,
              })
          : undefined
      }
      onRetryRoutine={routinesOn ? retryRoutine : undefined}
    />
  ) : undefined;

  return (
    <PowerUserContext.Provider value={controller}>
      {children({ splitPane: splitPaneNode })}
      <CommandPalette
        open={paletteOpen}
        onOpenChange={(next) => {
          if (next) paletteLayer.show();
          else paletteLayer.close();
        }}
        onExecute={(cmd) => {
          if (nav) {
            nav.consumeLayer("palette", () => {
              void cmd.run();
            });
          } else {
            paletteLayer.close();
            void cmd.run();
          }
        }}
        commands={commands}
      />
      {tosBrainDialog}
    </PowerUserContext.Provider>
  );
}
