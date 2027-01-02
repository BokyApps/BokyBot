import {
  type BotBrain,
  type BotId,
  type ConversationId,
  type DeviceId,
  MAX_TASK_CHECKINS,
  type ProviderId,
  type RunId,
  type RunStatus,
  type Task,
  type TaskId,
  type TaskOutcome,
  type TaskProgress,
  type TaskState,
  type UserId,
} from "@bokybot/protocol";
import {
  brainDisplayLabel,
  isAutoRecoveryPrompt,
} from "../agent/error-recovery.ts";
import { stripInvisible } from "../tools/types.ts";
import { formatTaskProgressTag } from "./progress.ts";
import { effectiveTaskLane } from "./queue.ts";
import type { TasksRepo, TaskTraceStepRow } from "./repo.ts";

export const DEFAULT_TASK_STALL_INSPECT_MS = 5 * 60_000;
export const DEFAULT_TASK_TOOL_STALL_INSPECT_MS = 15 * 60_000;
export const DEFAULT_INSPECT_TRACE_LIMIT = 10;
export const MAX_INSPECT_TRACE_LIMIT = 30;

export type TaskLiveState =
  | "running"
  | "queued"
  | "waiting_approval"
  | "waiting_person"
  | "stalled"
  | "waiting_checkin"
  | "scheduled"
  | "failed"
  | "idle"
  | "settled";

export interface TaskPendingApproval {
  tool: string;
  risk: string;
  summary: string;
  reason: string;
  deviceId?: DeviceId;
  waitingSeconds: number;
  expiresAt: string;
}

export interface TaskPendingPrompt {
  kind: "desktop_help" | "browser_help" | "secret_request";
  summary: string;
  status: string;
  deviceId?: DeviceId;
  waitingSeconds: number;
  expiresAt: string;
}

export interface TaskRecentStep {
  index: number;
  kind: string;
  at: string;
  summary: string;
}

export interface TaskMessagePreview {
  role: string;
  at: string;
  text: string;
}

export interface TaskInspection {
  taskId: TaskId;
  conversationId: ConversationId;
  title: string;
  botId: BotId;
  botName: string;
  handedOffFromBotId?: BotId;
  state: TaskState;
  outcome?: TaskOutcome;
  liveState: TaskLiveState;
  statusSummary: string;
  idleSeconds: number;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
  scheduledAt?: string;
  stallRecoveries: number;
  crashRecoveries: number;
  errorRecoveries: number;
  brainOverride?: string;
  activeBackupBrain?: string;
  progress?: TaskProgress;
  run?: {
    runId: RunId;
    status: RunStatus;
    startedAt: string;
    finishedAt?: string;
    waitingUntil?: string;
    inFlightTool?: string;
    error?: string;
  };
  checkin?: {
    at: string;
    note?: string;
    count: number;
    maxCheckins: number;
  };
  pendingApprovals: TaskPendingApproval[];
  pendingPrompts: TaskPendingPrompt[];
  recentSteps: TaskRecentStep[];
  latestMessage?: TaskMessagePreview;
  latestAssistantMessage?: TaskMessagePreview;
}

export interface TaskListSummary {
  liveState: TaskLiveState;
  idleSeconds: number;
  pendingApprovalCount: number;
  pendingPromptCount: number;
  blockerSummary?: string;
  stallDetail?: string;
  brainOverride?: string;
  activeBackupBrain?: string;
  progressSummary?: string;
}

export interface DesktopHelpLookup {
  listForConversation(
    userId: UserId,
    conversationId: ConversationId,
  ): ReadonlyArray<{
    id: string;
    deviceId?: DeviceId | undefined;
    reason: string;
    status: string;
    createdAt: number;
    expiresAt: number;
  }>;
}

export interface BrowserHelpLookup {
  listForConversation(
    userId: UserId,
    conversationId: ConversationId,
  ): ReadonlyArray<{
    id: string;
    deviceId: DeviceId;
    host: string;
    reason: string;
    status: string;
    createdAt: number;
    expiresAt: number;
  }>;
}

export interface TaskInspectDeps {
  repo: Pick<
    TasksRepo,
    | "pendingApprovals"
    | "pendingSecretRequests"
    | "latestRun"
    | "recentTraceSteps"
    | "lastSubstantiveStepAt"
    | "recentMessages"
  >;
  hasActiveRun?: ((conversationId: ConversationId) => boolean) | undefined;
  desktopHelp?: DesktopHelpLookup | undefined;
  browserHelp?: BrowserHelpLookup | undefined;
  stallThresholdMs?: number | undefined;
  toolStallThresholdMs?: number | undefined;
  resolveProviderName?:
    | ((userId: UserId, providerId: ProviderId) => string | undefined)
    | undefined;
  now: number;
}

function formatTaskBrainLabel(
  userId: UserId,
  brain: BotBrain,
  resolveProviderName?: TaskInspectDeps["resolveProviderName"],
): string {
  const providerName =
    brain.kind === "api" && brain.providerId && resolveProviderName
      ? resolveProviderName(userId, brain.providerId)
      : undefined;
  return brainDisplayLabel(brain, {
    providerName,
    includeReasoning: true,
  });
}

const SINGLE_LINE_WS = /[\r\n\t\s]+/g;

function cleanLine(text: string, max: number): string {
  const cleaned = stripInvisible(text).replace(SINGLE_LINE_WS, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

export function formatDurationCompact(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) {
    return secs === 0 || mins >= 10 ? `${mins}m` : `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

const SAFE_TOOL_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function displayToolName(step: TaskTraceStepRow): string {
  const rawTool = typeof step.data.tool === "string" ? step.data.tool : "tool";
  if (rawTool === "runtime_other") {
    const args = step.data.args;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const inner = (args as Record<string, unknown>).name;
      if (typeof inner === "string" && SAFE_TOOL_ID_RE.test(inner)) {
        return inner;
      }
    }
  }
  return cleanLine(rawTool, 80) || "tool";
}

export function summarizeTraceStep(
  step: TaskTraceStepRow,
  completedCalls: ReadonlySet<string>,
): TaskRecentStep {
  const at = new Date(step.endedAt ?? step.startedAt).toISOString();
  if (step.kind === "tool_call") {
    const toolName = displayToolName(step);
    const risk = typeof step.data.risk === "string" ? step.data.risk : "";
    const device =
      typeof step.data.deviceId === "string"
        ? ` on ${cleanLine(step.data.deviceId, 40)}`
        : "";
    const callId = typeof step.data.callId === "string" ? step.data.callId : "";
    const inFlight =
      callId !== "" &&
      !completedCalls.has(callId) &&
      step.endedAt === undefined;
    const statusTag = inFlight ? " [in progress]" : "";
    return {
      index: step.index,
      kind: step.kind,
      at,
      summary: `Called ${toolName}${risk ? ` (${risk})` : ""}${device}${statusTag}`,
    };
  }
  if (step.kind === "tool_result") {
    const status =
      typeof step.data.status === "string" ? step.data.status : "done";
    const exitCode =
      typeof step.data.exitCode === "number" ? step.data.exitCode : undefined;
    const err =
      step.data.error &&
      typeof step.data.error === "object" &&
      !Array.isArray(step.data.error)
        ? (step.data.error as Record<string, unknown>)
        : undefined;
    const errCode = typeof err?.code === "string" ? err.code : undefined;
    const errMsg =
      typeof err?.message === "string"
        ? cleanLine(err.message, 180)
        : undefined;
    if (status === "ok") {
      return {
        index: step.index,
        kind: step.kind,
        at,
        summary:
          exitCode !== undefined
            ? `Tool succeeded (exit ${exitCode})`
            : "Tool succeeded",
      };
    }
    const detail = [errCode, errMsg].filter(Boolean).join(": ");
    return {
      index: step.index,
      kind: step.kind,
      at,
      summary: detail ? `Tool ${status}: ${detail}` : `Tool ${status}`,
    };
  }
  if (step.kind === "note") {
    const level =
      typeof step.data.level === "string" ? step.data.level : "info";
    const text =
      typeof step.data.text === "string"
        ? cleanLine(step.data.text, 220)
        : "Note";
    return {
      index: step.index,
      kind: step.kind,
      at,
      summary: level === "info" ? text : `[${level}] ${text}`,
    };
  }
  if (step.kind === "reasoning") {
    const text =
      typeof step.data.text === "string"
        ? cleanLine(step.data.text, 180)
        : "Reasoning";
    return { index: step.index, kind: step.kind, at, summary: text };
  }
  return {
    index: step.index,
    kind: step.kind,
    at,
    summary: cleanLine(step.kind, 80),
  };
}

function findInFlightTool(
  steps: readonly TaskTraceStepRow[],
): { name: string; startedAt: number } | undefined {
  const completed = new Set<string>();
  for (const s of steps) {
    if (s.kind === "tool_result" && typeof s.data.callId === "string") {
      completed.add(s.data.callId);
    }
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s?.kind !== "tool_call") continue;
    const callId = typeof s.data.callId === "string" ? s.data.callId : "";
    if (callId && !completed.has(callId) && s.endedAt === undefined) {
      return { name: displayToolName(s), startedAt: s.startedAt };
    }
  }
  return undefined;
}

export function inspectTaskSnapshot(
  task: Task,
  botName: string,
  deps: TaskInspectDeps,
  opts?: { traceLimit?: number; includeDetails?: boolean },
): { inspection: TaskInspection; summary: TaskListSummary } {
  const at = deps.now;
  const stallThresholdMs =
    deps.stallThresholdMs ?? DEFAULT_TASK_STALL_INSPECT_MS;
  const toolStallThresholdMs =
    deps.toolStallThresholdMs ?? DEFAULT_TASK_TOOL_STALL_INSPECT_MS;
  const includeDetails = opts?.includeDetails ?? true;
  const traceLimit = Math.max(
    1,
    Math.min(
      MAX_INSPECT_TRACE_LIMIT,
      opts?.traceLimit ?? DEFAULT_INSPECT_TRACE_LIMIT,
    ),
  );
  const skipSettledListQueries = task.state === "settled" && !includeDetails;

  const rawApprovals = skipSettledListQueries
    ? []
    : deps.repo.pendingApprovals(task.userId, task.conversationId);
  const pendingApprovals: TaskPendingApproval[] = rawApprovals.map((a) => ({
    tool: cleanLine(a.tool, 80),
    risk: cleanLine(a.risk, 32),
    summary: cleanLine(a.summary || `${a.tool} (${a.risk})`, 200),
    reason: cleanLine(a.reason, 120),
    ...(a.deviceId ? { deviceId: a.deviceId } : {}),
    waitingSeconds: Math.max(0, Math.floor((at - a.createdAt) / 1000)),
    expiresAt: new Date(a.expiresAt).toISOString(),
  }));

  const pendingPrompts: TaskPendingPrompt[] = [];
  if (!skipSettledListQueries) {
    for (const h of deps.desktopHelp?.listForConversation(
      task.userId,
      task.conversationId,
    ) ?? []) {
      pendingPrompts.push({
        kind: "desktop_help",
        summary: cleanLine(
          h.reason ||
            (h.deviceId
              ? `Desktop handoff on ${h.deviceId}`
              : "Sandbox desktop handoff"),
          200,
        ),
        status: cleanLine(h.status, 32),
        ...(h.deviceId !== undefined ? { deviceId: h.deviceId } : {}),
        waitingSeconds: Math.max(0, Math.floor((at - h.createdAt) / 1000)),
        expiresAt: new Date(h.expiresAt).toISOString(),
      });
    }
    for (const h of deps.browserHelp?.listForConversation(
      task.userId,
      task.conversationId,
    ) ?? []) {
      const label = h.host ? `${h.reason} (${h.host})` : h.reason;
      pendingPrompts.push({
        kind: "browser_help",
        summary: cleanLine(label || `Browser handoff on ${h.deviceId}`, 200),
        status: cleanLine(h.status, 32),
        deviceId: h.deviceId,
        waitingSeconds: Math.max(0, Math.floor((at - h.createdAt) / 1000)),
        expiresAt: new Date(h.expiresAt).toISOString(),
      });
    }
    for (const sr of deps.repo.pendingSecretRequests(
      task.userId,
      task.conversationId,
    )) {
      const desc = sr.purpose
        ? `${sr.label}: ${sr.purpose}`
        : sr.label || "Secret prompt";
      pendingPrompts.push({
        kind: "secret_request",
        summary: cleanLine(desc, 200),
        status: cleanLine(
          sr.delivery === "submitting" ? "submitting" : sr.status,
          32,
        ),
        waitingSeconds: Math.max(0, Math.floor((at - sr.createdAt) / 1000)),
        expiresAt: new Date(sr.expiresAt).toISOString(),
      });
    }
  }

  const latestRun = skipSettledListQueries
    ? null
    : deps.repo.latestRun(task.userId, task.conversationId, task.lastRunId);
  const effectiveRunStatus = latestRun?.status ?? task.lastRunStatus;

  const shouldLoadSteps =
    latestRun !== null &&
    (includeDetails ||
      (task.state === "working" && effectiveRunStatus === "running"));
  const rawSteps = shouldLoadSteps
    ? deps.repo.recentTraceSteps(
        task.userId,
        latestRun.id,
        Math.max(traceLimit, 40),
      )
    : [];
  const inFlight =
    effectiveRunStatus === "running" ? findInFlightTool(rawSteps) : undefined;

  const lastSubStepAt =
    latestRun !== null
      ? deps.repo.lastSubstantiveStepAt(task.userId, latestRun.id)
      : null;
  const lastActivityMs =
    Math.max(
      lastSubStepAt ?? 0,
      latestRun?.finishedAt ?? 0,
      latestRun?.startedAt ?? 0,
      task.state === "working" ? 0 : (task.settledAt ?? task.updatedAt),
    ) || task.updatedAt;
  const idleMs = Math.max(0, at - lastActivityMs);
  const idleSeconds = Math.floor(idleMs / 1000);
  const idleCompact = formatDurationCompact(idleSeconds);

  let liveState: TaskLiveState;
  let statusSummary: string;
  let stallDetail: string | undefined;

  if (task.state === "settled") {
    liveState = "settled";
    if (task.outcome === "not_completed") {
      statusSummary = "Task settled as not completed.";
    } else {
      const statusLabel = effectiveRunStatus
        ? `last run ${effectiveRunStatus}`
        : "settled";
      statusSummary = `Task is settled (${statusLabel}).`;
    }
  } else if (pendingApprovals.length > 0) {
    liveState = "waiting_approval";
    const first = pendingApprovals[0];
    statusSummary =
      pendingApprovals.length === 1 && first
        ? `Waiting on user approval (${formatDurationCompact(first.waitingSeconds)}): ${first.summary}.`
        : `Waiting on ${pendingApprovals.length} user approvals (oldest ${formatDurationCompact(first?.waitingSeconds ?? 0)}): ${first?.summary ?? ""}.`;
  } else if (pendingPrompts.length > 0) {
    liveState = "waiting_person";
    const first = pendingPrompts[0];
    statusSummary =
      pendingPrompts.length === 1 && first
        ? `Waiting on user action (${formatDurationCompact(first.waitingSeconds)}): ${first.summary}.`
        : `Waiting on ${pendingPrompts.length} user prompts (oldest ${formatDurationCompact(first?.waitingSeconds ?? 0)}): ${first?.summary ?? ""}.`;
  } else if (effectiveRunStatus === "awaiting_approval") {
    liveState = "waiting_approval";
    statusSummary = `Run is awaiting approval (idle ${idleCompact}).`;
  } else if (task.queuedAt !== undefined) {
    const lane = effectiveTaskLane(task);
    const pos =
      task.queuePosition !== undefined ? `#${task.queuePosition}` : "pending";
    liveState = "queued";
    statusSummary = `Queued in Hub task queue (${pos}, lane ${lane}, waiting ${idleCompact}).`;
  } else if (
    effectiveRunStatus === "queued" ||
    (effectiveRunStatus === "running" && latestRun?.waitingUntil !== undefined)
  ) {
    liveState = "queued";
    statusSummary = latestRun?.waitingUntil
      ? `Queued until ${new Date(latestRun.waitingUntil).toISOString()}.`
      : `Queued to start (waiting ${idleCompact}).`;
  } else if (effectiveRunStatus === "running") {
    const activeHandleMissing =
      deps.hasActiveRun !== undefined &&
      !deps.hasActiveRun(task.conversationId);
    if (activeHandleMissing) {
      liveState = "stalled";
      stallDetail = "no active worker";
      statusSummary = `Run is marked running but has no active worker (idle ${idleCompact}).`;
    } else if (!inFlight && idleMs >= stallThresholdMs) {
      liveState = "stalled";
      stallDetail = "no active tool call";
      statusSummary = `Running turn has been silent for ${idleCompact} with no active tool call or pending approval.`;
    } else if (inFlight && idleMs >= toolStallThresholdMs) {
      liveState = "stalled";
      stallDetail = `tool ${inFlight.name} stuck`;
      statusSummary = `Tool ${inFlight.name} has had no updates for ${idleCompact}.`;
    } else {
      liveState = "running";
      statusSummary = inFlight
        ? `Running tool ${inFlight.name} (started ${formatDurationCompact(Math.floor(Math.max(0, at - inFlight.startedAt) / 1000))} ago).`
        : `Actively running (last step ${idleCompact} ago).`;
    }
  } else if (task.checkinAt !== undefined) {
    liveState = "waiting_checkin";
    const iso = new Date(task.checkinAt).toISOString();
    if (isAutoRecoveryPrompt(task.checkinPrompt)) {
      const backupNote = task.activeBackupBrain
        ? ` on backup brain (${formatTaskBrainLabel(task.userId, task.activeBackupBrain, deps.resolveProviderName)})`
        : "";
      statusSummary = `Auto-recovering${backupNote} at ${iso} (attempt ${task.errorRecoveries ?? 1}).`;
    } else {
      statusSummary = task.checkinPrompt
        ? `Waiting for scheduled check-in at ${iso}: ${cleanLine(task.checkinPrompt, 160)}.`
        : `Waiting for scheduled check-in at ${iso}.`;
    }
  } else if (task.scheduledAt !== undefined) {
    liveState = "scheduled";
    statusSummary = `Scheduled to start at ${new Date(task.scheduledAt).toISOString()}.`;
  } else if (effectiveRunStatus === "failed") {
    liveState = "failed";
    const errText = latestRun?.error
      ? cleanLine(latestRun.error.message, 200)
      : "unknown error";
    statusSummary = `Last run failed (${idleCompact} ago): ${errText}`;
  } else {
    liveState = "idle";
    statusSummary = `Task is open and idle (last updated ${idleCompact} ago).`;
  }

  const completedCalls = new Set<string>();
  for (const s of rawSteps) {
    if (s.kind === "tool_result" && typeof s.data.callId === "string") {
      completedCalls.add(s.data.callId);
    }
  }
  const recentSteps: TaskRecentStep[] = includeDetails
    ? rawSteps
        .slice(-traceLimit)
        .map((s) => summarizeTraceStep(s, completedCalls))
    : [];

  let latestMessage: TaskMessagePreview | undefined;
  let latestAssistantMessage: TaskMessagePreview | undefined;
  if (includeDetails) {
    const msgs = deps.repo.recentMessages(task.userId, task.conversationId, 8);
    const firstMsg = msgs[0];
    if (firstMsg) {
      latestMessage = {
        role: firstMsg.role,
        at: new Date(firstMsg.createdAt).toISOString(),
        text: cleanLine(firstMsg.text, 500),
      };
    }
    const firstAssistant = msgs.find((m) => m.role === "assistant");
    if (firstAssistant && firstAssistant.id !== firstMsg?.id) {
      latestAssistantMessage = {
        role: firstAssistant.role,
        at: new Date(firstAssistant.createdAt).toISOString(),
        text: cleanLine(firstAssistant.text, 500),
      };
    }
  }

  const blockerSummary =
    pendingApprovals.length > 0
      ? `${pendingApprovals.length} approval${pendingApprovals.length === 1 ? "" : "s"}: ${pendingApprovals[0]?.summary ?? ""}`
      : pendingPrompts.length > 0
        ? `waiting on user: ${pendingPrompts[0]?.summary ?? ""}`
        : undefined;

  const brainOverrideLabel = task.brainOverride
    ? formatTaskBrainLabel(
        task.userId,
        task.brainOverride,
        deps.resolveProviderName,
      )
    : undefined;
  const activeBackupBrainLabel = task.activeBackupBrain
    ? formatTaskBrainLabel(
        task.userId,
        task.activeBackupBrain,
        deps.resolveProviderName,
      )
    : undefined;

  const inspection: TaskInspection = {
    taskId: task.id,
    conversationId: task.conversationId,
    title: cleanLine(task.title, 200),
    botId: task.botId,
    botName: cleanLine(botName, 80),
    ...(task.handedOffFromBotId
      ? { handedOffFromBotId: task.handedOffFromBotId }
      : {}),
    state: task.state,
    ...(task.state === "settled"
      ? { outcome: task.outcome ?? "completed" }
      : {}),
    liveState,
    statusSummary,
    idleSeconds,
    lastActivityAt: new Date(lastActivityMs).toISOString(),
    createdAt: new Date(task.createdAt).toISOString(),
    updatedAt: new Date(task.updatedAt).toISOString(),
    ...(task.settledAt !== undefined
      ? { settledAt: new Date(task.settledAt).toISOString() }
      : {}),
    ...(task.scheduledAt !== undefined
      ? { scheduledAt: new Date(task.scheduledAt).toISOString() }
      : {}),
    stallRecoveries: task.stallRecoveries ?? 0,
    crashRecoveries: task.crashRecoveries ?? 0,
    errorRecoveries: task.errorRecoveries ?? 0,
    ...(brainOverrideLabel ? { brainOverride: brainOverrideLabel } : {}),
    ...(activeBackupBrainLabel
      ? { activeBackupBrain: activeBackupBrainLabel }
      : {}),
    ...(task.progress ? { progress: task.progress } : {}),
    ...(latestRun
      ? {
          run: {
            runId: latestRun.id,
            status: latestRun.status,
            startedAt: new Date(latestRun.startedAt).toISOString(),
            ...(latestRun.finishedAt !== undefined
              ? { finishedAt: new Date(latestRun.finishedAt).toISOString() }
              : {}),
            ...(latestRun.waitingUntil !== undefined
              ? {
                  waitingUntil: new Date(latestRun.waitingUntil).toISOString(),
                }
              : {}),
            ...(inFlight ? { inFlightTool: inFlight.name } : {}),
            ...(latestRun.error
              ? {
                  error: cleanLine(
                    `${latestRun.error.code}: ${latestRun.error.message}`,
                    240,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(task.checkinAt !== undefined
      ? {
          checkin: {
            at: new Date(task.checkinAt).toISOString(),
            ...(task.checkinPrompt
              ? { note: cleanLine(task.checkinPrompt, 240) }
              : {}),
            count: task.checkinCount ?? 0,
            maxCheckins: MAX_TASK_CHECKINS,
          },
        }
      : {}),
    pendingApprovals,
    pendingPrompts,
    recentSteps,
    ...(latestMessage ? { latestMessage } : {}),
    ...(latestAssistantMessage ? { latestAssistantMessage } : {}),
  };

  const progressSummary = formatTaskProgressTag(task.progress);
  const summary: TaskListSummary = {
    liveState,
    idleSeconds,
    pendingApprovalCount: pendingApprovals.length,
    pendingPromptCount: pendingPrompts.length,
    ...(blockerSummary ? { blockerSummary } : {}),
    ...(stallDetail ? { stallDetail } : {}),
    ...(brainOverrideLabel ? { brainOverride: brainOverrideLabel } : {}),
    ...(activeBackupBrainLabel
      ? { activeBackupBrain: activeBackupBrainLabel }
      : {}),
    ...(progressSummary ? { progressSummary } : {}),
  };

  return { inspection, summary };
}

export function formatTaskListLine(
  task: Task,
  summary: TaskListSummary,
  botNames: ReadonlyMap<BotId, string>,
): string {
  const botLabel = stripInvisible(botNames.get(task.botId) ?? task.botId);
  const idle = `idle ${formatDurationCompact(summary.idleSeconds)}`;
  let statusTag: string;
  if (task.state === "settled") {
    statusTag =
      task.outcome === "not_completed"
        ? "not_completed"
        : task.lastRunStatus
          ? `run:${task.lastRunStatus}`
          : "settled";
  } else if (summary.liveState === "waiting_approval") {
    statusTag = summary.blockerSummary
      ? `waiting_approval, ${idle}; ${summary.blockerSummary}`
      : `waiting_approval, ${idle}`;
  } else if (summary.liveState === "waiting_person") {
    statusTag = summary.blockerSummary
      ? `waiting_person, ${idle}; ${summary.blockerSummary}`
      : `waiting_person, ${idle}`;
  } else if (summary.liveState === "stalled") {
    statusTag = summary.stallDetail
      ? `stalled, ${idle}; ${summary.stallDetail}`
      : `stalled, ${idle}`;
  } else if (task.queuedAt !== undefined) {
    const lane = effectiveTaskLane(task);
    statusTag = `queued:${task.queuePosition !== undefined ? `#${task.queuePosition}` : "pending"} lane:${lane}`;
  } else if (
    summary.liveState === "waiting_checkin" &&
    task.checkinAt !== undefined
  ) {
    statusTag = `checkin:${new Date(task.checkinAt).toISOString()}, ${idle}`;
  } else if (
    summary.liveState === "scheduled" &&
    task.scheduledAt !== undefined
  ) {
    statusTag = `scheduled:${new Date(task.scheduledAt).toISOString()}`;
  } else {
    statusTag = `${summary.liveState}, ${idle}`;
  }

  const from = task.handedOffFromBotId
    ? ` from:${stripInvisible(botNames.get(task.handedOffFromBotId) ?? task.handedOffFromBotId)}`
    : "";
  const brainParts: string[] = [];
  if (summary.brainOverride) brainParts.push(summary.brainOverride);
  if (summary.activeBackupBrain) {
    brainParts.push(`backup:${summary.activeBackupBrain}`);
  }
  const brainNote =
    brainParts.length > 0 ? ` | brain: ${brainParts.join(" ")}` : "";
  const progressNote = summary.progressSummary
    ? ` | progress: ${summary.progressSummary}`
    : "";
  return `- ${task.id} [${task.state}] (${statusTag}) ${stripInvisible(task.title)} | bot: ${botLabel} (${task.botId}) | thread: ${task.conversationId}${progressNote}${brainNote}${from}`;
}
