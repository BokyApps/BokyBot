import { type HubClient, RpcError } from "@bokybot/client";
import {
  useActiveRun,
  useConnection,
  useConnectionState,
  useConversationApprovals,
  useConversationBrowserHelps,
  useConversationQuarantines,
  useConversationScreenSessions,
  useConversationSecretRequests,
  useDevices,
  useHubClient,
  useHubSelector,
  useMessages,
  useRun,
  useTasks,
  useTrace,
} from "@bokybot/client/react";
import {
  type Approval,
  type Bot,
  type BrowserHelp,
  type HarnessView,
  normalizeBrain,
  type ProviderView,
  type Routine,
  type RoutineId,
  RunId,
  type SecretRequest,
  type TaskId,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { userAvatar } from "../bots/pixel-avatar.ts";
import {
  useApprovalConfirm,
  useApprovalResponder,
} from "../chat/approval-confirm.ts";
import { TakeoverOverlay } from "../devices/BrowserTakeover.tsx";
import { screenSessionKey } from "../devices/ScreenSessionNotice.tsx";
import { TasksPanel } from "../projects/TasksPanel.tsx";
import {
  compareScheduled,
  isPendingScheduledTask,
} from "../projects/task-state.ts";
import {
  KEEP_REAUTH_REASON,
  useQuarantineActions,
} from "../quarantine/QuarantinePanel.tsx";
import { Reauth } from "../settings/AccountPanel";
import { SCOPE_CUT_NOTE, useFeature } from "../shared/features.tsx";
import { useReportActiveConversation } from "../shared/notification-sync.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
import {
  type SecretAnswer,
  secretAnswerText,
  secretErrorText,
} from "../vault/SecretCard.tsx";
import { useDesktopHandoffs } from "./desktop-handoff.ts";
import { useNav } from "./nav-history.ts";
import { useNavLayer } from "./nav-layer.ts";
import type { ShellAuth } from "./types.ts";

const STOP_FAILED = "Could not stop the run. It may have already finished.";

export interface TasksTabProps {
  selectedId?: string | undefined;
  onSelect?: ((id: string | undefined) => void) | undefined;
  /**
   * Mobile overhaul (phase D): below `md`, whether the thread (not the list) is on screen.
   * `App` derives it from `nav.state.taskId`, so Back walks thread → list.
   */
  detailOpen?: boolean | undefined;
  /** The thread's phone "‹ Tasks" back row. */
  onCloseDetail?: (() => void) | undefined;
  auth?: ShellAuth | undefined;
  clock?: (() => number) | undefined;
}

function errorText(e: unknown): string {
  if (e instanceof RpcError) return e.message;
  if (e instanceof Error && e.message.trim() !== "") return e.message;
  return "Request failed. Please try again.";
}

/**
 * Resolves whether Swarm mode is enabled for a bot's configured brain against
 * `provider.list` and `runtime.scan` (plus optional `modelPreset.list`).
 */
export function swarmEnabledForBot(
  bot: Bot,
  providers: readonly ProviderView[],
  harnesses: readonly HarnessView[],
  presetProviders: Readonly<Record<string, string>> = {},
): boolean {
  if (bot.brain && bot.brain.kind !== "api") {
    const normalized = normalizeBrain(bot.brain);
    if (normalized.kind === "harness") {
      const harness = harnesses.find((h) => h.id === normalized.runtimeId);
      const account = harness?.accounts?.find(
        (a) => a.id === normalized.accountId,
      );
      return account?.allowSwarm === true;
    }
  }
  const providerId =
    bot.model?.providerId ??
    (bot.modelPresetId ? presetProviders[bot.modelPresetId] : undefined) ??
    (bot.brain?.kind === "api" ? bot.brain.providerId : undefined);
  if (!providerId) return false;
  return providers.find((p) => p.id === providerId)?.allowSwarm === true;
}

export function TasksTab({
  selectedId,
  onSelect,
  detailOpen,
  onCloseDetail,
  auth,
  clock,
}: TasksTabProps) {
  const client = useHubClient();
  const nav = useNav();
  const user = useConnection().user;
  const connection = useConnectionState();
  const isOwner = user?.role === "owner";
  const projectsOn = useFeature("projects");
  const routinesOn = useFeature("routines");
  const devicesOn = useFeature("devices");

  const tasks = useTasks();
  const botsVersion = useHubSelector((s) => s.botsVersion);
  const runs = useHubSelector((s) => s.runs);
  const runIdsByConv = useHubSelector((s) => s.runIds);
  const stepsByRun = useHubSelector((s) => s.steps);
  const allApprovalsMap = useHubSelector((s) => s.approvals);
  const allBrowserHelpsMap = useHubSelector((s) => s.browserHelps);
  const allDesktopHelpsMap = useHubSelector((s) => s.desktopHelps);
  const allSecretRequestsMap = useHubSelector((s) => s.secretRequests);
  const allDevices = useDevices();
  const devices = devicesOn ? allDevices : [];

  const [bots, setBots] = useState<Bot[]>([]);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessView[]>([]);
  const [presetProviders, setPresetProviders] = useState<
    Record<string, string>
  >({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const [localSelectedTaskId, setLocalSelectedTaskId] = useState<
    string | undefined
  >(selectedId);
  const [selectedRoutineId, setSelectedRoutineId] = useState<
    RoutineId | undefined
  >();
  const traceLayer = useNavLayer("trace");
  const traceRunId = traceLayer.open ? traceLayer.key : undefined;
  const handleTrace = useCallback(
    (runId: string | undefined) => {
      if (runId === undefined) traceLayer.close();
      else traceLayer.show(runId);
    },
    [traceLayer.close, traceLayer.show],
  );

  const effectiveTaskId = selectedId ?? localSelectedTaskId;
  const activeRoutine =
    routinesOn && selectedRoutineId
      ? routines.find((r) => r.id === selectedRoutineId)
      : undefined;
  const activeTask = useMemo(() => {
    if (activeRoutine) return undefined;
    if (effectiveTaskId) {
      const explicit = tasks.find((t) => t.id === effectiveTaskId);
      if (explicit) return explicit;
    }
    const latestStatusFor = (t: (typeof tasks)[number]) => {
      const latestRunId = runIdsByConv[t.conversationId]?.at(-1) ?? t.lastRunId;
      return latestRunId !== undefined ? runs[latestRunId]?.status : undefined;
    };
    const activeWorking = tasks.find(
      (t) =>
        t.state === "working" && !isPendingScheduledTask(t, latestStatusFor(t)),
    );
    if (activeWorking) return activeWorking;
    const pendingScheduled = tasks
      .filter((t) => isPendingScheduledTask(t, latestStatusFor(t)))
      .sort(compareScheduled)[0];
    return pendingScheduled ?? tasks[0];
  }, [activeRoutine, effectiveTaskId, tasks, runIdsByConv, runs]);

  const selectTask = useCallback(
    (id: string | undefined) => {
      setLocalSelectedTaskId(id);
      onSelect?.(id);
      traceLayer.close();
    },
    [onSelect, traceLayer.close],
  );

  const selectRoutine = useCallback(
    (id: RoutineId | undefined) => {
      setSelectedRoutineId(id);
      traceLayer.close();
    },
    [traceLayer.close],
  );

  const activeConvId =
    activeRoutine?.conversationId ?? activeTask?.conversationId;
  const isDesktop = useIsDesktop();
  const taskThreadVisible =
    nav?.state.overlay !== "settings" && (isDesktop || detailOpen === true);
  useReportActiveConversation(
    "tasks",
    taskThreadVisible ? activeConvId : undefined,
    taskThreadVisible ? activeTask?.id : undefined,
  );

  const messages = useMessages(activeConvId);
  const fetchedConvMessagesRef = useRef<{
    client: HubClient;
    ids: Set<string>;
  }>({
    client,
    ids: new Set(),
  });
  useEffect(() => {
    if (connection !== "live" || !activeConvId || messages.length > 0) return;
    if (typeof client.conversationMessages !== "function") return;
    if (fetchedConvMessagesRef.current.client !== client) {
      fetchedConvMessagesRef.current = { client, ids: new Set() };
    }
    if (fetchedConvMessagesRef.current.ids.has(activeConvId)) return;
    fetchedConvMessagesRef.current.ids.add(activeConvId);
    void client
      .conversationMessages({ conversationId: activeConvId })
      .catch(() => {
        if (fetchedConvMessagesRef.current.client === client) {
          fetchedConvMessagesRef.current.ids.delete(activeConvId);
        }
      });
  }, [client, connection, activeConvId, messages.length]);
  const activeRun = useActiveRun(activeConvId);
  const traceRun = useRun(traceRunId);
  const traceSteps = useTrace(traceRunId);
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

  const approvals = useConversationApprovals(activeConvId);
  const browserHelps = useConversationBrowserHelps(activeConvId);
  const desktopHandoffs = useDesktopHandoffs(client, activeConvId);
  const screenSessions = useConversationScreenSessions(activeConvId);
  const secretRequests = useConversationSecretRequests(activeConvId);
  const quarantines = useConversationQuarantines(activeConvId);
  const quarantine = useQuarantineActions(client, auth !== undefined, clock);
  const confirm = useApprovalConfirm();
  const {
    busyApprovalId,
    approvalError,
    respond: respondApproval,
  } = useApprovalResponder({
    client,
    hasSession: auth !== undefined,
    confirm,
  });

  const takeoverLayer = useNavLayer("takeover");
  const takeover =
    takeoverLayer.open && takeoverLayer.key !== undefined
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
  useEffect(() => {
    if (!takeoverLayer.open || takeoverLayer.key === undefined) return;
    if (browserHelps.some((help) => help.id === takeoverLayer.key)) return;
    takeoverLayer.close(takeoverLayer.key);
  }, [
    browserHelps,
    takeoverLayer.close,
    takeoverLayer.key,
    takeoverLayer.open,
  ]);

  const [busyScreenSessionKey, setBusyScreenSessionKey] = useState<string>();
  const [screenSessionError, setScreenSessionError] = useState<
    { key: string; message: string } | undefined
  >();
  const [busySecretId, setBusySecretId] = useState<SecretRequest["id"]>();
  const [secretError, setSecretError] = useState<
    { id: SecretRequest["id"]; message: string } | undefined
  >();
  const [stoppingRunId, setStoppingRunId] = useState<string>();
  const [stopError, setStopError] = useState<
    { runId: string; message: string } | undefined
  >();

  // Load tasks when live and owner
  useEffect(() => {
    if (!isOwner || !projectsOn || connection !== "live") return;
    let alive = true;
    const loadTasks = async () => {
      if (typeof client.taskList !== "function") return;
      setLoading(true);
      try {
        await client.taskList({});
        if (alive) setError(undefined);
      } catch (e) {
        if (alive) setError(errorText(e));
      } finally {
        if (alive) setLoading(false);
      }
    };
    void loadTasks();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, connection]);

  // Load bots (and re-read when botsVersion bumps)
  useEffect(() => {
    if (!isOwner || !projectsOn || botsVersion < 0) return;
    let alive = true;
    const loadBots = async () => {
      if (typeof client.botList !== "function") return;
      try {
        const r = await client.botList();
        if (alive) setBots(r.bots);
      } catch (e) {
        if (alive) setError(errorText(e));
      }
    };
    void loadBots();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, botsVersion]);

  // Load routines when enabled
  useEffect(() => {
    if (!isOwner || !projectsOn || !routinesOn) {
      setRoutines([]);
      return;
    }
    let alive = true;
    const loadRoutines = async () => {
      if (typeof client.routineList !== "function") return;
      try {
        const r = await client.routineList();
        if (alive) setRoutines(r.routines);
      } catch {
        // Non-fatal: tasks remain usable if routine.list isn't available
      }
    };
    void loadRoutines();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, routinesOn]);

  // Load lightweight swarm flags via provider.list + runtime.scan({ fresh: false })
  // (and optional modelPreset.list for preset-based bots). Never calls brain.list.
  useEffect(() => {
    if (!isOwner || !projectsOn) return;
    if (typeof client.request !== "function") return;
    let alive = true;
    void client
      .request("provider.list", {})
      .then((r) => {
        if (alive && Array.isArray(r?.providers)) setProviders(r.providers);
      })
      .catch(() => {});
    void client
      .request("runtime.scan", { fresh: false })
      .then((r) => {
        if (alive && Array.isArray(r?.harnesses)) setHarnesses(r.harnesses);
      })
      .catch(() => {});
    void client
      .request("modelPreset.list", {})
      .then((r) => {
        if (alive && Array.isArray(r?.modelPresets)) {
          const map: Record<string, string> = {};
          for (const p of r.modelPresets) map[p.id] = p.providerId;
          setPresetProviders(map);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn]);

  const swarmByBot = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const bot of bots) {
      map[bot.id] = swarmEnabledForBot(
        bot,
        providers,
        harnesses,
        presetProviders,
      );
    }
    return map;
  }, [bots, providers, harnesses, presetProviders]);

  const allApprovals = useMemo(
    () => Object.values(allApprovalsMap),
    [allApprovalsMap],
  );
  const allBrowserHelps = useMemo(
    () => Object.values(allBrowserHelpsMap),
    [allBrowserHelpsMap],
  );
  const allDesktopHelps = useMemo(
    () => Object.values(allDesktopHelpsMap),
    [allDesktopHelpsMap],
  );
  const allSecretRequests = useMemo(
    () => Object.values(allSecretRequestsMap),
    [allSecretRequestsMap],
  );

  const stopRun = async (runId: string) => {
    setStoppingRunId(runId);
    setStopError(undefined);
    try {
      await client.runCancel(RunId.parse(runId));
    } catch {
      setStopError({ runId, message: STOP_FAILED });
    } finally {
      setStoppingRunId((busy) => (busy === runId ? undefined : busy));
    }
  };

  const endScreenSession = async (session: {
    deviceId: Approval["deviceId"] & string;
    botId: Bot["id"];
    conversationId: Approval["conversationId"];
    expiresAt: number;
  }) => {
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
      setBusyScreenSessionKey((busy) => (busy === key ? undefined : busy));
    }
  };

  const answerSecret = async (
    request: SecretRequest,
    answer: SecretAnswer | undefined,
  ) => {
    setBusySecretId(request.id);
    setSecretError(undefined);
    try {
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

  if (!isOwner) {
    return (
      <section aria-label="Tasks" className="mx-auto max-w-xl p-6">
        <h1 className="text-lg font-semibold text-fg">Tasks</h1>
        <p className="mt-2 text-sm text-muted">
          Tasks are available to the Hub owner.
        </p>
      </section>
    );
  }

  if (!projectsOn) {
    return (
      <section aria-label="Tasks" className="mx-auto max-w-xl p-6">
        <h1 className="text-lg font-semibold text-fg">Tasks</h1>
        <p className="mt-2 text-sm text-muted">Tasks are {SCOPE_CUT_NOTE}.</p>
      </section>
    );
  }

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
      <TasksPanel
        client={client}
        tasks={tasks}
        selectedTaskId={activeTask?.id}
        onSelectTask={(id) => selectTask(id)}
        routines={routines}
        routinesOn={routinesOn}
        selectedRoutineId={activeRoutine?.id}
        onSelectRoutine={selectRoutine}
        {...(detailOpen === undefined
          ? {}
          : { detailOpen: detailOpen || activeRoutine !== undefined })}
        onBack={onCloseDetail}
        bots={bots}
        providers={providers}
        swarmByBot={swarmByBot}
        messages={messages}
        activeRun={activeRun}
        runs={runs}
        runIdsByConv={runIdsByConv}
        stepsByRun={stepsByRun}
        devices={devices}
        allApprovals={allApprovals}
        approvals={approvals}
        onApproval={(approval, decision, scope) =>
          respondApproval(approval, decision, scope)
        }
        busyApprovalId={busyApprovalId}
        approvalError={approvalError}
        allBrowserHelps={allBrowserHelps}
        browserHelps={browserHelps}
        onTakeOver={openTakeover}
        allDesktopHelps={allDesktopHelps}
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
        allSecretRequests={allSecretRequests}
        secretRequests={secretRequests}
        onSecretSubmit={answerSecret}
        onSecretCancel={(req) => answerSecret(req, undefined)}
        busySecretId={busySecretId}
        secretError={secretError}
        quarantines={quarantines}
        onQuarantineKeep={quarantine.keep}
        onQuarantineDiscard={quarantine.discard}
        busyQuarantineId={quarantine.busyId}
        quarantineError={quarantine.error}
        trace={
          traceRunId
            ? { runId: traceRunId, run: traceRun, steps: traceSteps }
            : undefined
        }
        onOpenTrace={handleTrace}
        onStopRun={stopRun}
        stoppingRunId={stoppingRunId}
        stopError={
          stopError &&
          (stopError.runId === activeRun?.id || stopError.runId === traceRunId)
            ? stopError.message
            : undefined
        }
        userAvatar={
          user?.avatar ?? (user?.id ? userAvatar(user.id) : undefined)
        }
        clock={clock}
        loading={loading}
        error={error}
        onCreateTask={async (input) => {
          const { task } = await client.taskCreate(input);
          const selectCreated = () => {
            selectRoutine(undefined);
            selectTask(task.id);
          };
          if (nav) nav.consumeLayer("dialog", selectCreated);
          else selectCreated();
          return task;
        }}
        onUpdateTask={async (input) => {
          await client.taskUpdate(input);
        }}
        onHandoffTask={async (input) => {
          await client.taskHandoff(input);
        }}
        onRunTask={async (taskId) => {
          await client.taskRun({ taskId });
        }}
        onDeleteTask={async (taskId) => {
          await client.taskDelete(taskId);
          if (activeTask?.id === taskId) selectTask(undefined);
        }}
        onToggleRoutine={async (routine) => {
          const { routine: saved } = await client.routineUpdate({
            routineId: routine.id,
            enabled: !routine.enabled,
          });
          setRoutines((current) =>
            current.map((r) => (r.id === saved.id ? saved : r)),
          );
        }}
        onOpenSourceChat={(conversationId) => {
          nav?.push({
            screen: "chats",
            conversationId,
            botId: undefined,
            overlay: undefined,
            page: undefined,
          });
        }}
        onOpenRoutines={() => {
          nav?.push({
            screen: "routines",
            overlay: undefined,
            page: undefined,
          });
        }}
        onSend={async (text, attachmentIds, clientMessageId) => {
          if (!activeConvId) throw new Error("no task conversation selected");
          if (
            activeTask?.state === "settled" &&
            typeof client.taskUpdate === "function"
          ) {
            await client.taskUpdate({
              taskId: activeTask.id as TaskId,
              state: "working",
            });
          }
          const attachments =
            attachmentIds !== undefined && attachmentIds.length > 0
              ? [...attachmentIds]
              : undefined;
          await client.chatSend({
            conversationId: activeConvId,
            text,
            ...(attachments ? { attachments } : {}),
            ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          });
        }}
      />
      {takeover ? (
        <TakeoverOverlay
          client={client}
          help={takeover}
          botName={bots.find((b) => b.id === takeover.botId)?.name}
          onClose={closeTakeover}
        />
      ) : null}
    </>
  );
}
