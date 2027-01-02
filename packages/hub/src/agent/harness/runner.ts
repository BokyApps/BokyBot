/**
 * Managed runtime harness execution (`executeRuntime`, DF-32..DF-64b).
 * Native tool approvals serialize through `oneAtATime` so sticky taint (INV-10, OB-23)
 * propagates before subsequent asks; Hub-bridged calls route through `ToolExecutionPipeline` (INV-11).
 */

import {
  type Bot,
  type ConversationId,
  compareRequestedVsResolvedModel,
  type HarnessBrain,
  hashArgs,
  LIMITS,
  MAX_ATTACHMENTS,
  ManagedRuntimeId,
  newId,
  ReasoningEffort,
  type Risk,
  type Run,
  type RuntimeId,
  sanitizeUpstreamModelId,
  TASK_CHECKIN_MAX_SECONDS,
  TASK_CHECKIN_MIN_SECONDS,
  type ToolCallId,
  type ToolSpec,
  type TraceStepId,
  type TrustSource,
  type Usage,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import {
  isOwnerRequest,
  resolveEffectiveApprovalMode,
} from "../../approvals/effective-mode.ts";
import { attachmentMediaType } from "../../attachments/store.ts";
import { DEFAULT_MAX_AUDIO, NO_AUDIO_INPUT } from "../../providers/audio.ts";
import { safeCommandHint } from "../../quarantine/index.ts";
import { ownsAccount } from "../../runtimes/account-access.ts";
import { isolatedSocketParent } from "../../runtimes/account-isolation.ts";
import {
  runtimeApprovalPolicy,
  runtimeSandbox,
} from "../../runtimes/approval.ts";
import { botWorkspace } from "../../runtimes/folders.ts";
import { runtimeHandoff } from "../../runtimes/history.ts";
import type { RuntimeEvent } from "../../runtimes/index.ts";
import { RuntimeVerificationError } from "../../runtimes/manager.ts";
import { createHubMcp } from "../../runtimes/mcp.ts";
import { rulesFolderPath, writeRulesFolder } from "../../runtimes/rules.ts";
import {
  type HarnessApprovals,
  type RuntimeApproval,
  RuntimeRefused,
} from "../../runtimes/types.ts";
import { createAudioAttachmentRouting } from "../attachments.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type { AuditBase, ToolExecutionPipeline } from "../dispatch/pipeline.ts";
import { type FencedToolContent, refusal } from "../dispatch/tainted.ts";
import {
  annotateToolImages,
  loadToolImagesForModel,
  openRunMedia,
  type RunMedia,
} from "../dispatch/tool-images.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { classifyRunError, detectRunBloatSignals } from "../error-recovery.ts";
import type { RosterEntry } from "../list-bots.ts";
import { buildRuntimeInstructions } from "../prompt.ts";
import type { HistoryLoader } from "../runs/history.ts";
import {
  createReasoningFlusher,
  createReplyStreamer,
  createRunTraceWriters,
  finalizeRunAnswer,
  isSilentReply,
  raceAbort,
  type TextSanitizers,
} from "../runs/shared.ts";
import {
  type AgentLoopOptions,
  DEFAULT_HISTORY_MESSAGES,
  DEFAULT_REASONING_FLUSH_MS,
  type Delegation,
  type FinishRunFn,
  type TaskExecutionContext,
} from "../runs/types.ts";
import { resolveSandboxMode } from "../sandbox.ts";
import { HANDOFF_TOOL } from "../specialists.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { runtimeSourceOf, runtimeToolName } from "./helpers.ts";

const SAFE_HARNESS_REASONING_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const normalizeHarnessReasoning = (
  raw: string | undefined,
): string | undefined => {
  if (!raw) return undefined;
  const lowered = raw.trim().toLowerCase();
  return SAFE_HARNESS_REASONING_RE.test(lowered) ? lowered : undefined;
};
const RISKS = ["read", "write", "exec", "destructive"] as const;
const VALID_RISKS = new Set<string>(RISKS);
const NATIVE_SWARM_TOOLS = new Set(["swarm", "teamcreate"]);
const NATIVE_SUBAGENT_TOOLS = new Set([
  "agent",
  "task",
  "invoke_subagent",
  "spawn_agent",
  "subagent",
]);
const TRACKABLE_AGENT_RUNTIME_TOOLS = new Set([
  "runtime_agent",
  "runtime_task",
  "runtime_invoke_subagent",
  "runtime_swarm",
  "runtime_teamcreate",
  "runtime_spawn_agent",
  "runtime_spawn_subagent",
  "runtime_collab_agent",
  "runtime_subagent",
  "runtime_subagent_activity",
  "runtime_other",
]);
const MAX_TRACKED_SUBAGENT_STEPS = 64;
const WRITE_TOOL_RE = /^(write|edit|create|patch|multiedit)/i;
const HUB_UNTRUSTED_FENCE_RE = /(?:<<<)?UNTRUSTED-[0-9a-f]{8,32}/i;

/** Runtimes that drop MCP `image` blocks, so tool screenshots reach them as files. */
const FILE_IMAGE_RUNTIMES: ReadonlySet<RuntimeId> = new Set(["antigravity"]);

/** Reads of this run's screenshots are `"screen"` data, whichever tool reads them (OB-23). */
const nativeTaintSources = (
  tool: string,
  runMedia: "only" | "mixed" | undefined,
): TrustSource[] =>
  runMedia === "only"
    ? ["screen"]
    : [runtimeSourceOf(tool), ...(runMedia ? (["screen"] as const) : [])];

const HUB_MCP_TOOL_RE = /^mcp_+(?:hub|boky)_+/i;

function isHubMcpRuntimeCall(
  tool: string,
  args: Record<string, unknown> | undefined,
): boolean {
  if (HUB_MCP_TOOL_RE.test(tool)) return true;
  if (typeof args?.name === "string" && HUB_MCP_TOOL_RE.test(args.name)) {
    return true;
  }
  return typeof args?.title === "string" && HUB_MCP_TOOL_RE.test(args.title);
}

export const DEFAULT_TASK_SILENT_STALL_MS = 5 * 60_000;

function extractNativeRuntimeTimer(
  tool: string,
  args: Record<string, unknown>,
): { delaySeconds: number; note?: string } | null {
  if (tool.startsWith("mcp_hub_")) return null;
  if (typeof args.name === "string" && args.name.startsWith("mcp_hub_")) {
    return null;
  }
  const nested = args.args;
  const raw =
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : args;
  if (raw.CronExpression !== undefined || raw.cronExpression !== undefined) {
    return null;
  }
  const rawDuration = raw.DurationSeconds ?? raw.durationSeconds;
  if (
    typeof rawDuration !== "number" ||
    !Number.isFinite(rawDuration) ||
    rawDuration <= 0
  ) {
    return null;
  }
  const delaySeconds = Math.min(
    TASK_CHECKIN_MAX_SECONDS,
    Math.max(TASK_CHECKIN_MIN_SECONDS, Math.round(rawDuration)),
  );
  const rawPrompt = raw.Prompt ?? raw.prompt;
  const note =
    typeof rawPrompt === "string" && rawPrompt.trim()
      ? rawPrompt.trim()
      : undefined;
  return { delaySeconds, ...(note ? { note } : {}) };
}

export interface HarnessBridgeParams {
  userId: UserId;
  bot: Bot;
  runId: Run["id"];
  enabled: readonly ToolSpec[] | (() => readonly ToolSpec[]);
  state: TurnState;
  pipeline: Pick<ToolExecutionPipeline, "dispatchCall" | "refusedRow">;
  maxSubagentsPerTurn: number;
  maxSubagentsPerRun: number;
  taskContext?: TaskExecutionContext | undefined;
  hasQueuedHandoff: () => boolean;
  executeGroupHandoff: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
  tooManySubagents: () => FencedToolContent;
  note: (level: "info" | "warn" | "error", text: string) => void;
}

export function buildHarnessCallBridge(
  params: HarnessBridgeParams,
): (
  name: string,
  args: Record<string, unknown>,
  callId?: ToolCallId,
) => Promise<FencedToolContent> {
  const {
    userId,
    bot,
    runId,
    enabled,
    state,
    pipeline,
    maxSubagentsPerTurn,
    maxSubagentsPerRun,
    hasQueuedHandoff,
    executeGroupHandoff,
    tooManySubagents,
    note,
  } = params;

  const liveEnabled = (): readonly ToolSpec[] =>
    typeof enabled === "function" ? enabled() : enabled;

  return async (name, args, providedCallId) => {
    const currentEnabled = liveEnabled();
    const call = { name, args, callId: providedCallId ?? newId("toolCall") };
    if (name === HANDOFF_TOOL) {
      const spec = currentEnabled.find((s) => s.name === HANDOFF_TOOL);
      const valid = spec ? validateArgs(spec, args) : undefined;
      if (!valid?.ok) {
        pipeline.refusedRow("invalid_args", name);
        return refusal("invalid_args", "no such bot in this group");
      }
      if (hasQueuedHandoff()) {
        pipeline.refusedRow("too_many_calls", name);
        note(
          "warn",
          "a handoff was not started: the run's one handoff already happened",
        );
        return refusal(
          "too_many_calls",
          "the conversation was already handed off",
        );
      }
      return executeGroupHandoff(valid.args, {
        userId,
        botId: bot.id,
        runId,
        tool: name,
      });
    }
    if (name !== DELEGATE_TOOL)
      return pipeline.dispatchCall(call, currentEnabled, 0);
    if (
      state.delegating >= maxSubagentsPerTurn ||
      state.subagentsStarted >= maxSubagentsPerRun
    ) {
      pipeline.refusedRow("too_many_calls", name);
      return tooManySubagents();
    }
    state.startSubagent();
    state.beginDelegation();
    try {
      return await pipeline.dispatchCall(call, currentEnabled, 0);
    } finally {
      state.endDelegation();
    }
  };
}

export interface ExecuteRuntimeDeps {
  options: AgentLoopOptions;
  sanitizers: TextSanitizers;
  historyLoader: HistoryLoader;
  restarts: ReadonlyMap<ConversationId, number>;
  hasQueuedHandoff: (runId: Run["id"]) => boolean;
  onToolProgressRegister?: (handler: (() => void) | undefined) => void;
  maxRunMs: number | undefined;
  flushMs?: number;
  now: () => number;
  finish: FinishRunFn;
}

export interface ExecuteRuntimeContext {
  unattended: boolean;
  state: TurnState;
  delegation?: Delegation;
  specs: ToolSpec[];
  onAddedSpecs?:
    | ((cb: (added: readonly ToolSpec[]) => void) => () => void)
    | undefined;
  call: (
    name: string,
    args: Record<string, unknown>,
    callId?: ToolCallId,
  ) => Promise<FencedToolContent>;
  devices: string[];
  roster: RosterEntry[];
  devicePrompt: { list: string; reach: string };
  sandboxAvailable?: boolean | undefined;
  skillsSection?: string;
  pinnedWiki?: string;
  allowedDevices: Bot["allowedDevices"];
  taskContext?: TaskExecutionContext | undefined;
  taskBrains?: string | undefined;
  proactivePrompt?: string | undefined;
  /** Hub-internal: drop stored runtime session before opening a fresh session. */
  resetSession?: boolean | undefined;
  /** Hub-internal: continuation handoff injected on in-run self-healing retry / failover. */
  continuationPrompt?: string | undefined;
}

export async function executeRuntime(
  deps: ExecuteRuntimeDeps,
  userId: UserId,
  bot: Bot,
  brain: HarnessBrain,
  run: Run,
  signal: AbortSignal,
  timedOut: () => boolean,
  ctx: ExecuteRuntimeContext,
): Promise<Run> {
  const {
    options,
    sanitizers,
    historyLoader,
    restarts,
    hasQueuedHandoff,
    maxRunMs,
    flushMs = DEFAULT_REASONING_FLUSH_MS,
    now,
    finish,
  } = deps;
  const { storage, stream, logger } = options;
  const { scrub, scrubStep, held, untrustedText } = sanitizers;
  const { id: runId, conversationId } = run;
  const { runtimeId } = brain;
  const { state, delegation } = ctx;
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const runUsage = (): Usage =>
    state.computerUseUsage
      ? { ...usage, computerUse: state.computerUseUsage }
      : usage;
  const { putStep: put, note } = createRunTraceWriters({
    storage,
    stream,
    scrubStep,
    now,
    userId,
    runId,
    conversationId,
    state,
  });

  const markTainted = (sources: Iterable<TrustSource>) => {
    state.markTainted(sources);
  };
  const fail = (code: string, message: string) => {
    note("error", message);
    return finish(userId, runId, "failed", { code, message }, runUsage());
  };
  const stopped = () =>
    timedOut()
      ? finish(
          userId,
          runId,
          "failed",
          {
            code: "timeout",
            message: `the run took longer than ${maxRunMs} ms`,
          },
          runUsage(),
        )
      : finish(userId, runId, "cancelled", undefined, runUsage());

  const runtimeOptions = options.runtimes;
  const adapter = runtimeOptions?.registry.get(runtimeId);
  const folders = adapter
    ? runtimeOptions?.folders(userId, bot, ctx.allowedDevices)
    : null;
  if (!adapter || !runtimeOptions || !folders) {
    logger.warn("a run was refused: its runtime is not available", {
      runId,
      botId: bot.id,
    });
    return fail(
      "runtime_unavailable",
      adapter
        ? "this bot has no folder for its runtime to work in"
        : "this bot's runtime is not installed on this Hub",
    );
  }

  const audioCap = options.resolveAudioCapability
    ? await options.resolveAudioCapability(userId, bot, brain)
    : ((await adapter.audioInput?.(brain.model, brain.accountId)) ??
      NO_AUDIO_INPUT);
  const audioRouting = createAudioAttachmentRouting({
    bot,
    capability: audioCap,
    transcribeAudio: options.transcribeAudio,
    cachedAudioTranscript: options.cachedAudioTranscript,
    isInlinedAudioTranscript: options.isInlinedAudioTranscript,
    signal,
  });
  // Harness history handoff is text-only: never load historical audio bytes from disk,
  // and surface any cached fallback transcripts cleanly in handoff text.
  const historyAudioRouting = { ...audioRouting, capability: NO_AUDIO_INPUT };

  const past = delegation
    ? null
    : await historyLoader.loadHistory(
        userId,
        conversationId,
        run.triggerMessageId,
        undefined,
        bot.id,
        historyAudioRouting,
      );
  markTainted(delegation ? delegation.taint : (past?.taint ?? []));
  // S3: a run on someone else's shared bot is always externally tainted.
  if (bot.userId !== userId) markTainted(["other_user", "shared_bot"]);
  const lastUser = past
    ? past.messages.findLastIndex((m) => m.role === "user")
    : -1;
  const trigger =
    !delegation && run.triggerMessageId
      ? storage.messages.get(userId, run.triggerMessageId)
      : null;
  const turn = trigger
    ? await historyLoader.renderModelUserTurn(
        userId,
        trigger,
        {
          ownerId: userId,
          runId,
          botId: bot.id,
          source: { kind: "message" },
        },
        audioRouting,
      )
    : null;
  if (turn) markTainted(turn.taint);
  const baseInput = delegation
    ? delegation.task
    : (ctx.proactivePrompt ??
      turn?.content ??
      past?.messages[lastUser]?.content ??
      "");
  const handoff =
    ctx.proactivePrompt !== undefined
      ? past?.messages.length
        ? scrub(cleanUntrusted(runtimeHandoff(past.messages)))
        : ""
      : past && lastUser > 0
        ? scrub(
            cleanUntrusted(runtimeHandoff(past.messages.slice(0, lastUser))),
          )
        : "";

  const sessionKey =
    `${runtimeId}:${brain.accountId}:${bot.id}` as typeof runtimeId;
  if (ctx.resetSession) {
    storage.runtimeSessions.clear(userId, conversationId);
  }
  const resumeId = ctx.resetSession
    ? undefined
    : (storage.runtimeSessions.get(userId, conversationId, sessionKey) ??
      (brain.accountId === "default"
        ? storage.runtimeSessions.claimLegacy(
            userId,
            conversationId,
            runtimeId,
            bot.id,
            sessionKey,
          )
        : null) ??
      undefined);

  let input = ctx.continuationPrompt
    ? baseInput
      ? `${baseInput}\n\n${ctx.continuationPrompt}`
      : ctx.continuationPrompt
    : baseInput;
  if (!delegation && resumeId && trigger) {
    const rawHistory = storage.messages.historySince(userId, conversationId, {
      limit: options.historyMessages ?? DEFAULT_HISTORY_MESSAGES,
    });
    const triggerIdx = rawHistory.findLastIndex((m) => m.id === trigger.id);
    if (triggerIdx > 0) {
      const missedReports: string[] = [];
      for (let i = triggerIdx - 1; i >= 0; i--) {
        const m = rawHistory[i];
        if (!m || m.boundary) continue;
        if (m.role === "user") break;
        if (m.role === "assistant") {
          if (!m.runId) break;
          const runRecord = storage.runs.get(userId, m.runId);
          if (!runRecord || runRecord.conversationId === conversationId) break;
          if (m.final) {
            missedReports.push(
              fenceUntrusted("model", scrub(cleanUntrusted(m.text))),
            );
          }
        }
      }
      if (missedReports.length > 0) {
        missedReports.reverse();
        input = `[Background task report(s) delivered in this chat since your last turn — already shown to the user:]\n${missedReports.join("\n\n")}\n\n${input}`;
      }
    }
  }

  const restartsSeen = restarts.get(conversationId) ?? 0;
  // OB-50: don't persist session ids from a pre-switch brain generation.
  const brainGenerationSeen = storage.runtimeSessions.brainGeneration(bot.id);
  const keep = (id: string | undefined) => {
    if ((restarts.get(conversationId) ?? 0) !== restartsSeen) return;
    if (storage.runtimeSessions.brainGeneration(bot.id) !== brainGenerationSeen)
      return;
    if (id && id !== resumeId) {
      storage.runtimeSessions.put(userId, conversationId, sessionKey, id);
    } else if (!id && resumeId) {
      storage.runtimeSessions.drop(
        userId,
        conversationId,
        sessionKey,
        resumeId,
      );
    }
  };

  const primaryBotName = options.primaryBotName?.(userId)?.trim() ?? "";
  let lastActivityAt = now();
  let inFlightHubMcpCalls = 0;
  let runMedia: RunMedia | undefined;
  deps.onToolProgressRegister?.(() => {
    lastActivityAt = now();
  });
  const hubOwnersBot = storage.users.get(bot.userId)?.role === "owner";
  const mcp = createHubMcp({
    // A member's harness is isolated from the shared temp folder, so its socket goes in the bot's.
    ...(hubOwnersBot
      ? {}
      : {
          socketParent: isolatedSocketParent(runtimeOptions.dataDir, bot.id),
        }),
    specs: ctx.specs,
    devices: ctx.devices,
    ...(ctx.sandboxAvailable ? { sandboxDefault: true } : {}),
    addSecret: (value) => logger.addSecret(value),
    call: async (name, args) => {
      inFlightHubMcpCalls++;
      lastActivityAt = now();
      const callId = newId("toolCall");
      try {
        const text = await ctx.call(name, args, callId);
        const callAtts = state.takeCallAttachments(callId);
        if (callAtts.length > 0 && options.attachments) {
          const images = await loadToolImagesForModel(
            options.attachments,
            userId,
            callAtts,
          );
          if (images.length > 0) {
            const paths = (await runMedia?.save(callId, images)) ?? [];
            return {
              text: annotateToolImages(text, images, paths),
              images: images.map((img) => ({
                data: img.base64,
                mimeType: img.mediaType,
              })),
            };
          }
        }
        return text;
      } finally {
        inFlightHubMcpCalls--;
        lastActivityAt = now();
      }
    },
    signal,
    expiresAt: Number.POSITIVE_INFINITY,
    now,
    logger,
  });
  const unsubAddedSpecs = ctx.onAddedSpecs?.((added) => {
    mcp.addSpecs(added);
  });

  let sessionEnded = false;
  let session: Awaited<ReturnType<typeof adapter.openSession>>;
  let release: (() => void) | undefined;
  let rulesDir = "";
  // Security boundary (INV-26): shared bots NEVER get host access.
  const ownerUnshared =
    bot.userId === userId &&
    storage.users.get(userId)?.role === "owner" &&
    (options.sharing?.() === false ||
      (bot.visibility !== "shared" && !bot.sharedWith?.length));
  // A subscription harness serves bots of the person who signed in to the account. Only the Hub
  // owner's bots may be shared on one, after they confirm the ToS account-ban warning.
  const managedRuntime = ManagedRuntimeId.safeParse(runtimeId);
  const { runtimeAccounts, users } = storage;
  const ownsBrainAccount =
    managedRuntime.success && runtimeAccounts
      ? ownsAccount(
          { runtimeAccounts, users },
          bot.userId,
          managedRuntime.data,
          brain.accountId ?? "default",
        )
      : hubOwnersBot;
  const ownerManagedBot =
    ownsBrainAccount &&
    (bot.userId === userId ||
      (bot.visibility === "shared" &&
        (bot.sharedWith?.includes(userId) ?? false)));
  const fallbackWorkspace = botWorkspace(runtimeOptions.dataDir, bot.id);
  const effectiveFolders: NonNullable<typeof folders> = folders ?? {
    cwd: fallbackWorkspace,
    roots: [fallbackWorkspace],
    workspace: fallbackWorkspace,
  };
  let nativeSubagentsAllowed = 0;
  const rulesScope = ctx.taskContext
    ? (ctx.taskContext.taskId ?? conversationId)
    : undefined;
  const external = state.provenance.externalApp === true;
  let decisions: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(decide: () => Promise<T>): Promise<T> => {
    const next = decisions.then(decide, decide);
    decisions = next.catch(() => undefined);
    return next;
  };
  const hubDeviceId = folders.deviceId;
  const hubDevice = hubDeviceId
    ? storage.devices.getAccessible(userId, hubDeviceId)
    : null;
  const hubOwner =
    storage.users.get(userId)?.role === "owner" &&
    (hubDeviceId === undefined || hubDevice?.userId === userId)
      ? userId
      : null;
  const hubCeiling = hubDeviceId
    ? options.sandboxCeiling?.(hubDeviceId)
    : undefined;
  const onHost = (b: Bot) =>
    resolveSandboxMode({
      bot: b,
      userId,
      deviceOwnerId: hubOwner,
      ceiling: hubCeiling,
    }).mode === "host";
  const storedBot = storage.bots.getVisible(userId, bot.id);
  const hostAccess =
    !external &&
    ownerUnshared &&
    onHost(bot) &&
    storedBot !== null &&
    onHost(storedBot);

  const approvalsNow = (): HarnessApprovals => {
    const current = storage.bots.getVisible(userId, bot.id);
    if (!current || current.userId !== userId || external) return "hub";
    const device = folders.deviceId
      ? storage.devices.getAccessible(userId, folders.deviceId)
      : null;
    if (folders.deviceId && !device) return "hub";
    if (device && RISKS.some((r) => device.policy[r] === "deny")) return "hub";
    const ownerRequest = isOwnerRequest({
      userId,
      bot: current,
      device,
      emailRun: state.provenance.emailRun === true,
    });
    if (!ownerRequest) return "hub";
    const mode = resolveEffectiveApprovalMode(storage, {
      userId,
      bot: current,
      deviceId: device?.id ?? null,
      ownerRequest,
    });
    return mode === "yolo" ? "yolo" : mode === "paranoid" ? "hub" : "auto";
  };

  const approveNative = async (
    req: RuntimeApproval,
  ): Promise<"allow" | "deny"> => {
    if (
      signal.aborted ||
      sessionEnded ||
      !req ||
      typeof req.tool !== "string" ||
      req.tool.length > 128 ||
      (req.ask !== undefined && req.ask !== "person" && req.ask !== "hub") ||
      !VALID_RISKS.has(req.risk) ||
      !req.args ||
      typeof req.args !== "object" ||
      Array.isArray(req.args)
    ) {
      return "deny";
    }
    const tool = runtimeToolName(req.tool);
    const callId = newId("toolCall");
    let argsHash: Awaited<ReturnType<typeof hashArgs>> | undefined;
    try {
      if (Buffer.byteLength(JSON.stringify(req.args)) <= LIMITS.frameBytes) {
        argsHash = await hashArgs(req.args);
      }
    } catch {
      // Non-JSON args fail closed below while still audited.
    }
    const auditId = storage.audit.open({
      userId,
      botId: bot.id,
      runId,
      callId,
      tool,
      ...(argsHash ? { argsHash } : {}),
      ts: now(),
      kind: "runtime.approval",
    });
    let outcome: "allow" | "deny" = "deny";
    let approvalId: string | undefined;
    let mode: HarnessApprovals = "hub";
    try {
      if (!argsHash) return "deny";
      const scope = await runtimeApprovalPolicy(req, {
        ...effectiveFolders,
        cwd: rulesDir,
        rules: rulesDir,
        ...(runMedia ? { runMedia: runMedia.dir } : {}),
        dataDir: runtimeOptions.dataDir,
        hostAccess,
      });
      if (scope.denied || signal.aborted || sessionEnded) return "deny";
      mode = approvalsNow();
      const ownWorkspaceYolo =
        scope.inOwnWorkspace === true &&
        bot.userId === userId &&
        !external &&
        state.provenance.emailRun !== true;
      if (
        scope.runMedia === "only" ||
        ownWorkspaceYolo ||
        mode === "yolo" ||
        (mode === "auto" && req.ask === undefined) ||
        (external &&
          scope.risk === "read" &&
          scope.readInsideRoots &&
          !folders.deviceId)
      ) {
        outcome = "allow";
        if (!scope.ownFiles && !isHubMcpRuntimeCall(req.tool, req.args)) {
          markTainted(nativeTaintSources(req.tool, scope.runMedia));
        }
        return "allow";
      }
      const verdict = await options.authorize({
        userId,
        bot,
        runId,
        tool: {
          name: tool,
          description: `${runtimeId} runs ${req.tool} itself`,
          params: { type: "object", properties: {} },
          targetable: false,
          risk: scope.risk,
          egress: true,
        },
        args: req.args,
        deviceId: folders.deviceId,
        risk: scope.risk,
        tainted: state.tainted,
        unattended: ctx.unattended,
        callId,
        runtime: { readInsideRoots: scope.readInsideRoots },
        ...(delegation?.ceiling ? { ceiling: delegation.ceiling } : {}),
        ...(state.provenance.emailRun ? { emailRun: true } : {}),
        ...(external && !(scope.risk === "read" && scope.readInsideRoots)
          ? { externalApp: true, alwaysAsk: true }
          : {}),
        ...(mode === "auto" && req.ask === "person"
          ? { harnessAsked: true }
          : {}),
        signal,
        ...(req.summary
          ? { summary: clip(scrub(cleanUntrusted(req.summary)), 500) }
          : {}),
      });
      approvalId = verdict.approvalId;
      if (verdict.decision !== "allow") return "deny";
      outcome = "allow";
      if (!scope.ownFiles && !isHubMcpRuntimeCall(req.tool, req.args)) {
        markTainted(nativeTaintSources(req.tool, scope.runMedia));
      }
      return "allow";
    } catch (e) {
      if (!signal.aborted) {
        logger.error("a runtime approval failed", {
          runId,
          error: errorName(e),
        });
      }
      return "deny";
    } finally {
      storage.audit.close(userId, auditId, {
        status: outcome,
        closedAt: now(),
        detail: {
          decision: outcome,
          approvals: mode,
          ...(external ? { external: true } : {}),
          ...(approvalId ? { approvalId, approverUserId: userId } : {}),
        },
      });
    }
  };

  try {
    rulesDir = rulesFolderPath(
      runtimeOptions.dataDir,
      bot.id,
      userId,
      rulesScope,
    );
    release = await options.runtimes?.registry.acquire?.(runtimeId, signal);
    signal.throwIfAborted();
    if (bot.userId === userId && (bot.repos?.length ?? 0) > 0) {
      await options.prepareRepos?.(userId, bot, signal);
      signal.throwIfAborted();
    }
    const instructions = scrub(
      buildRuntimeInstructions({
        bot,
        runtime: runtimeId,
        cwd: folders.cwd ?? "",
        roots: folders.roots ?? [],
        rules: rulesDir,
        ...(brain.model ? { model: brain.model } : {}),
        ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
        capabilities: options.capabilityContext?.(bot) ?? "",
        repos: options.gitRepoContext?.(userId, bot) ?? "",
        externalApps:
          options.externalAppContext?.(userId, bot, conversationId, external) ??
          "",
        ...(ctx.pinnedWiki ? { pinnedWiki: ctx.pinnedWiki } : {}),
        ...(ctx.skillsSection ? { skills: ctx.skillsSection } : {}),
        tools: mcp.catalog(),
        bots: ctx.roster,
        devices: ctx.devicePrompt,
        ...(primaryBotName ? { primaryBotName } : {}),
        isPrimaryForUser:
          !external &&
          bot.primary === true &&
          bot.userId === userId &&
          bot.visibility === "personal" &&
          (bot.sharedWith?.length ?? 0) === 0,
        isOwner: options.isOwner
          ? options.isOwner(userId)
          : storage.users.get(userId)?.role === "owner",
        ...(ctx.taskContext ? { taskContext: ctx.taskContext } : {}),
        ...(ctx.taskBrains ? { taskBrains: ctx.taskBrains } : {}),
      }),
    );
    await writeRulesFolder(
      runtimeOptions.dataDir,
      bot.id,
      userId,
      instructions,
      now,
      rulesScope,
    );
    if (FILE_IMAGE_RUNTIMES.has(runtimeId) && options.attachments) {
      try {
        runMedia = await openRunMedia({
          dataDir: runtimeOptions.dataDir,
          botId: bot.id,
          runId,
          logger,
        });
      } catch (e) {
        logger.warn("a run has no folder for its screenshots", {
          runId,
          error: errorName(e),
        });
      }
      signal.throwIfAborted();
    }
    session = await adapter.openSession({
      accountId: brain.accountId,
      botId: bot.id,
      conversationId,
      ...(resumeId ? { resumeId } : {}),
      cwd: rulesDir,
      roots: effectiveFolders.roots,
      sandbox: await runtimeSandbox({
        roots: effectiveFolders.roots,
        dataDir: runtimeOptions.dataDir,
        ...(effectiveFolders.workspace
          ? { workspace: effectiveFolders.workspace }
          : {}),
        rules: rulesDir,
        ...(runMedia ? { runMedia: runMedia.dir } : {}),
      }),
      ...(hostAccess ? { hostAccess: true } : {}),
      mcp,
      signal,
      instructions,
      ...(handoff ? { handoff } : {}),
      ...(brain.model ? { model: brain.model } : {}),
      ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
      personTyped: state.provenance.personTyped === true,
      servedProxy: state.provenance.servedProxy === true,
      ...(ctx.taskContext !== undefined
        ? {
            isTaskRun: true,
            allowSwarm: ctx.taskContext.allowSwarm,
            ...(ctx.taskContext.isCoordinator ? { isCoordinator: true } : {}),
          }
        : {}),
      ...(delegation !== undefined ? { isDelegation: true } : {}),
      ...(adapter.nativeWebSearch === true &&
      mcp.catalog().some((t) => t.target === "web_search")
        ? { disableNativeWebSearch: true }
        : {}),
      ...(external ? { disableNativeTools: true } : {}),
      approvals: approvalsNow,
      ownerOnly: ownerManagedBot,
      approve: async (req) => {
        if (signal.aborted || sessionEnded) return "deny";
        if (ctx.taskContext !== undefined && !ctx.taskContext.allowSwarm) {
          const nativeName = (req?.tool ?? "").trim().toLowerCase();
          if (NATIVE_SWARM_TOOLS.has(nativeName)) {
            note(
              "warn",
              `denied native swarm tool "${clip(cleanUntrusted(req?.tool ?? ""), 64)}": Swarm mode is disabled for this brain`,
            );
            return "deny";
          }
          if (NATIVE_SUBAGENT_TOOLS.has(nativeName)) {
            if (nativeSubagentsAllowed >= 1) {
              note(
                "warn",
                `denied native subagent tool "${clip(cleanUntrusted(req?.tool ?? ""), 64)}": single-subagent mode allows at most 1 subagent per task run`,
              );
              return "deny";
            }
            nativeSubagentsAllowed++;
          }
        }
        return oneAtATime(() => approveNative(req));
      },
    });
    if (maxRunMs !== undefined) mcp.setExpiresAt(now() + maxRunMs);
  } catch (e) {
    sessionEnded = true;
    unsubAddedSpecs?.();
    mcp.close();
    void runMedia?.dispose();
    release?.();
    if (signal.aborted) return stopped();
    const reason =
      e instanceof RuntimeVerificationError
        ? e.reason
        : e instanceof RuntimeRefused
          ? e.message
          : undefined;
    logger.warn("a runtime session failed to open", {
      runId,
      runtimeId,
      error: errorName(e),
      ...(reason ? { reason } : {}),
    });
    return fail(
      "runtime_error",
      e instanceof RuntimeRefused
        ? e.message
        : e instanceof RuntimeVerificationError
          ? `${runtimeId} did not start a session (${e.reason})`
          : `${runtimeId} did not start a session`,
    );
  }

  let text = "";
  let terminal: Extract<RuntimeEvent, { type: "done" | "error" }> | undefined;
  let broken = false;
  let rejectedRateLimit = false;
  let effectiveReasoning: string | undefined = normalizeHarnessReasoning(
    brain.reasoning,
  );
  let resolvedModel: string | undefined;
  let modelMismatch = false;
  const warnedMismatches = new Set<string>();
  const syncHarnessRunModel = () => {
    if (delegation) return;
    const parsedEffort = effectiveReasoning
      ? ReasoningEffort.safeParse(effectiveReasoning)
      : undefined;
    const answeringBrain: HarnessBrain = {
      kind: "harness",
      runtimeId: brain.runtimeId,
      accountId: brain.accountId,
      ...(brain.model ? { model: brain.model } : {}),
      ...(effectiveReasoning ? { reasoning: effectiveReasoning } : {}),
    };
    stream.commit((emit) => {
      const updated = storage.runs.update(userId, runId, {
        model: null,
        brain: answeringBrain,
        reasoningEffort: parsedEffort?.success ? parsedEffort.data : null,
        resolvedModel: resolvedModel ?? null,
        modelMismatch: modelMismatch ? true : null,
      });
      if (updated) {
        emit(userId, { type: "run.updated", data: { run: updated } });
      }
    });
  };
  syncHarnessRunModel();
  const reasoning = createReasoningFlusher({
    putStep: put,
    state,
    now,
    flushMs,
    onBusyError: (e) =>
      logger.warn(
        "deferred reasoning trace flush due to sqlite lock contention",
        {
          runId,
          error: errorName(e),
        },
      ),
  });
  const calls = new Map<
    string,
    {
      callId: ToolCallId;
      tool: string;
      source: TrustSource;
      taint: TrustSource[];
      ownFiles: boolean;
      isHubMcp: boolean;
      startedAt: number;
      sourceDetail?: string;
    }
  >();
  const subagentSteps = new Map<
    string,
    {
      stepId: TraceStepId;
      stepIndex: number;
      callId: ToolCallId;
      tool: string;
      args: Record<string, unknown>;
      risk: Risk;
      startedAt: number;
    }
  >();
  const subagentExternalIds = new Map<string, string>();
  const turnController = new AbortController();
  const turnSignal = AbortSignal.any([signal, turnController.signal]);
  lastActivityAt = now();
  const inFlightCalls = new Set<string>();
  let stalledSilently = false;
  let capturedRuntimeTimer: { delaySeconds: number; note?: string } | undefined;
  const silentStallMs =
    !delegation && ctx.taskContext !== undefined
      ? (options.taskSilentStallMs ?? DEFAULT_TASK_SILENT_STALL_MS)
      : 0;
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  if (silentStallMs > 0) {
    const tickMs = Math.min(
      15_000,
      Math.max(10, Math.floor(silentStallMs / 3)),
    );
    stallTimer = setInterval(() => {
      if (turnSignal.aborted) return;
      const liveRun = storage.runs.get(userId, runId);
      if (
        inFlightCalls.size > 0 ||
        inFlightHubMcpCalls > 0 ||
        liveRun?.waiting !== undefined ||
        liveRun?.status === "awaiting_approval"
      ) {
        lastActivityAt = now();
        return;
      }
      if (now() - lastActivityAt >= silentStallMs) {
        stalledSilently = true;
        turnController.abort();
      }
    }, tickMs);
    stallTimer.unref?.();
  }

  const turnAudio = turn?.audio.slice(0, DEFAULT_MAX_AUDIO);
  const iterator = session
    .turn(
      {
        text: input,
        ...(turn?.images.length ? { images: turn.images } : {}),
        ...(turnAudio?.length ? { audio: turnAudio } : {}),
      },
      turnSignal,
    )
    [Symbol.asyncIterator]();
  const abortRace = raceAbort(turnSignal);
  const replyStreamer = !delegation
    ? createReplyStreamer({
        stream: options.stream,
        scrub,
        now,
        userId,
        runId,
        conversationId,
      })
    : undefined;
  try {
    for (;;) {
      let next: IteratorResult<RuntimeEvent> | "aborted";
      try {
        next = await Promise.race([iterator.next(), abortRace.aborted]);
      } catch {
        broken = true;
        break;
      }
      if (next === "aborted" || next.done) break;
      const event = next.value;
      lastActivityAt = now();
      if (event.type !== "reasoning") reasoning.flush(true);
      if (event.type === "text") {
        text += event.text;
        replyStreamer?.append(event.text);
      } else if (event.type === "reset_text") {
        text = "";
        replyStreamer?.reset();
      } else if (event.type === "narration") {
        if (text.trim()) note("info", text.trim());
        text = "";
        replyStreamer?.reset();
        if (event.text.trim()) note("info", event.text.trim());
      } else if (event.type === "reasoning") {
        reasoning.append(event.text);
      } else if (event.type === "tool_call") {
        inFlightCalls.add(event.id);
        if (ctx.taskContext?.taskId) {
          const timer = extractNativeRuntimeTimer(event.tool, event.args);
          if (timer) capturedRuntimeTimer = timer;
        }
        if (text.trim()) note("info", text.trim());
        text = "";
        replyStreamer?.reset();
        const callId = newId("toolCall") as ToolCallId;
        const tool = runtimeToolName(event.tool);
        const callRisk = WRITE_TOOL_RE.test(event.tool) ? "write" : "read";
        const scope = await runtimeApprovalPolicy(
          { tool: event.tool, args: event.args, risk: callRisk },
          {
            ...effectiveFolders,
            cwd: rulesDir,
            rules: rulesDir,
            ...(runMedia ? { runMedia: runMedia.dir } : {}),
            dataDir: runtimeOptions.dataDir,
            hostAccess,
          },
        );
        const taint = nativeTaintSources(event.tool, scope.runMedia);
        const isHubMcp = isHubMcpRuntimeCall(event.tool, event.args);
        const sourceDetail = safeCommandHint(event.args.command);
        const callStartedAt = now();
        calls.set(event.id, {
          callId,
          tool,
          source: taint[0] ?? runtimeSourceOf(event.tool),
          taint,
          ownFiles: scope.ownFiles,
          isHubMcp,
          startedAt: callStartedAt,
          ...(sourceDetail ? { sourceDetail } : {}),
        });
        const stepId = newId("traceStep") as TraceStepId;
        const stepIndex = state.nextStepIndex();
        if (TRACKABLE_AGENT_RUNTIME_TOOLS.has(tool)) {
          if (
            !subagentSteps.has(event.id) &&
            subagentSteps.size >= MAX_TRACKED_SUBAGENT_STEPS
          ) {
            const oldest = subagentSteps.keys().next().value;
            if (oldest !== undefined) subagentSteps.delete(oldest);
          }
          subagentSteps.set(event.id, {
            stepId,
            stepIndex,
            callId,
            tool,
            args: { ...event.args },
            risk: event.risk,
            startedAt: callStartedAt,
          });
        }
        put({
          id: stepId,
          index: stepIndex,
          kind: "tool_call",
          callId,
          tool,
          args: event.args,
          risk: event.risk,
          runtime: runtimeId,
          startedAt: callStartedAt,
        });
      } else if (event.type === "subagent_update") {
        const mappedKey =
          (subagentSteps.has(event.agentId) ? event.agentId : undefined) ??
          (event.externalTaskId
            ? subagentExternalIds.get(event.externalTaskId)
            : undefined);
        const existing = mappedKey ? subagentSteps.get(mappedKey) : undefined;
        const cleanModel = sanitizeUpstreamModelId(event.model);
        const cleanReasoning = normalizeHarnessReasoning(event.reasoning);
        const updatedAt = now();
        const patch: Record<string, unknown> = {
          ...(cleanModel ? { _agentModel: cleanModel } : {}),
          ...(cleanReasoning ? { _agentReasoning: cleanReasoning } : {}),
          ...(event.status ? { _agentStatus: event.status } : {}),
          ...(event.name
            ? { _agentName: clip(cleanUntrusted(event.name), 120) }
            : {}),
          ...(event.role
            ? { _agentRole: clip(cleanUntrusted(event.role), 120) }
            : {}),
          ...(event.background === true ? { _agentBackground: true } : {}),
          ...(event.externalTaskId
            ? { _externalTaskId: event.externalTaskId.slice(0, 128) }
            : {}),
          ...(event.receiverThreadIds?.length
            ? {
                receiverThreadIds: event.receiverThreadIds.slice(0, 32),
              }
            : {}),
          ...(event.agentsStates ? { agentsStates: event.agentsStates } : {}),
        };
        const terminal =
          event.status === "completed" ||
          event.status === "failed" ||
          event.status === "cancelled";
        if (existing) {
          if (event.externalTaskId && mappedKey) {
            subagentExternalIds.set(event.externalTaskId, mappedKey);
          }
          existing.args = { ...existing.args, ...patch };
          put({
            id: existing.stepId,
            index: existing.stepIndex,
            kind: "tool_call",
            callId: existing.callId,
            tool: existing.tool,
            args: existing.args,
            risk: existing.risk,
            runtime: runtimeId,
            startedAt: existing.startedAt,
            ...(terminal ? { endedAt: updatedAt } : {}),
          });
        } else if (Object.keys(patch).length > 0) {
          if (subagentSteps.size >= MAX_TRACKED_SUBAGENT_STEPS) {
            const oldest = subagentSteps.keys().next().value;
            if (oldest !== undefined) subagentSteps.delete(oldest);
          }
          const stepId = newId("traceStep") as TraceStepId;
          const stepIndex = state.nextStepIndex();
          const callId = newId("toolCall") as ToolCallId;
          const stepArgs: Record<string, unknown> = {
            agentThreadId: event.agentId.slice(0, 160),
            ...patch,
          };
          subagentSteps.set(event.agentId, {
            stepId,
            stepIndex,
            callId,
            tool: "runtime_subagent_activity",
            args: stepArgs,
            risk: "read",
            startedAt: updatedAt,
          });
          if (event.externalTaskId) {
            subagentExternalIds.set(event.externalTaskId, event.agentId);
          }
          put({
            id: stepId,
            index: stepIndex,
            kind: "tool_call",
            callId,
            tool: "runtime_subagent_activity",
            args: stepArgs,
            risk: "read",
            runtime: runtimeId,
            startedAt: updatedAt,
            ...(terminal ? { endedAt: updatedAt } : {}),
          });
        }
      } else if (event.type === "tool_result") {
        inFlightCalls.delete(event.id);
        const call = calls.get(event.id);
        if (!call) continue;
        calls.delete(event.id);
        // OB-23: denied calls never ran; own-file reads don't taint.
        // Hub MCP calls (tool_search, tool_describe, tool_call) manage their own exact
        // taint inside the Hub tool pipeline; don't double-taint clean schema lookups.
        if (!call.ownFiles && !call.isHubMcp && event.status !== "denied")
          markTainted(call.taint);
        // Hub MCP tools are already scanned & quarantined by the Hub MCP dispatcher under
        // their real device/file/tool source; never double-quarantine their JSON-escaped
        // envelope under `runtime_other`, while still defensively scrubbing every byte.
        const output =
          call.isHubMcp || HUB_UNTRUSTED_FENCE_RE.test(event.output)
            ? scrub(cleanUntrusted(event.output))
            : untrustedText(event.output, {
                ownerId: userId,
                runId,
                botId: bot.id,
                conversationId: run.conversationId,
                ...(call.sourceDetail
                  ? { sourceDetail: call.sourceDetail }
                  : {}),
                source: { kind: "tool", tool: call.tool },
                exposed: true,
              });
        const resultAt = now();
        if (!call.isHubMcp) {
          try {
            storage.telemetry?.recordToolCall({
              userId,
              botId: bot.id,
              runId,
              conversationId: run.conversationId,
              tool: call.tool,
              source: "runtime",
              outcome: event.status,
              errorCategory: event.status === "ok" ? null : event.status,
              durationMs: Math.max(0, resultAt - call.startedAt),
              startedAt: call.startedAt,
              endedAt: resultAt,
            });
          } catch {
            // Best-effort timing telemetry.
          }
        }
        put({
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          kind: "tool_result",
          callId: call.callId,
          status: event.status,
          output: clip(output, LIMITS.toolOutput),
          truncated: output.length > LIMITS.toolOutput,
          trust: "untrusted",
          source: call.source,
          startedAt: resultAt,
          endedAt: resultAt,
        });
      } else if (event.type === "usage") {
        usage.inputTokens += event.inputTokens;
        usage.outputTokens += event.outputTokens;
        if (event.cachedInputTokens) {
          usage.cachedInputTokens =
            (usage.cachedInputTokens ?? 0) + event.cachedInputTokens;
        }
        if (event.cacheWriteInputTokens) {
          usage.cacheWriteInputTokens =
            (usage.cacheWriteInputTokens ?? 0) + event.cacheWriteInputTokens;
        }
        if (event.reasoningTokens) {
          usage.reasoningTokens =
            (usage.reasoningTokens ?? 0) + event.reasoningTokens;
        }
        if (
          typeof event.costUsd === "number" &&
          Number.isFinite(event.costUsd) &&
          event.costUsd >= 0
        ) {
          usage.costUsd = (usage.costUsd ?? 0) + event.costUsd;
        }
        if (usage.inputTokens > 0 || usage.outputTokens > 0) {
          try {
            storage.runs.recordUsage?.(userId, runId, runUsage());
          } catch {
            // Best-effort incremental telemetry; final usage is still persisted on finish.
          }
        }
      } else if (event.type === "image") {
        const mediaType = attachmentMediaType(event.bytes);
        const save = runtimeOptions.saveImage;
        if (
          save &&
          mediaType?.startsWith("image/") &&
          state.attachments.length < MAX_ATTACHMENTS
        ) {
          try {
            state.attachments.push(
              await save(userId, newId("toolCall") as ToolCallId, {
                bytes: event.bytes,
                mediaType,
              }),
            );
            note("info", "Made an image.");
          } catch (e) {
            logger.warn("a runtime image could not be kept", {
              runId,
              error: errorName(e),
            });
          }
        }
      } else if (event.type === "warning") {
        if (event.message.trim()) note("warn", event.message.trim());
      } else if (event.type === "model_info") {
        let changed = false;
        if (event.effectiveReasoning !== undefined) {
          const nextEffort =
            event.effectiveReasoning === null
              ? undefined
              : normalizeHarnessReasoning(event.effectiveReasoning);
          if (nextEffort !== effectiveReasoning) {
            effectiveReasoning = nextEffort;
            changed = true;
          }
        }
        if (event.resolvedModel !== undefined) {
          const clean = sanitizeUpstreamModelId(event.resolvedModel);
          if (clean && clean !== resolvedModel) {
            resolvedModel = clean;
            const cmp = compareRequestedVsResolvedModel({
              requestedModel: brain.model,
              resolvedModel: clean,
              requestedReasoning: effectiveReasoning,
              runtimeId: brain.runtimeId,
            });
            modelMismatch = cmp.mismatch;
            if (cmp.mismatch && brain.model) {
              const key = `${brain.model}\0${clean}`;
              if (!warnedMismatches.has(key)) {
                warnedMismatches.add(key);
                note(
                  "warn",
                  `Upstream model mismatch: requested "${brain.model}", but ${runtimeId} answered with "${clean}".`,
                );
              }
            }
            changed = true;
          }
        }
        if (changed) syncHarnessRunModel();
      } else if (event.type === "rate_limit") {
        if (event.status === "rejected") {
          rejectedRateLimit = true;
          if (event.resetsAt !== undefined) {
            runtimeOptions.limits?.hit(
              runtimeId,
              event.resetsAt,
              brain.accountId,
            );
          }
        }
      } else {
        terminal = event;
        break;
      }
    }
  } finally {
    abortRace.dispose();
    const erroredOrAborted =
      signal.aborted ||
      stalledSilently ||
      broken ||
      !terminal ||
      terminal.type === "error";
    if (erroredOrAborted) {
      replyStreamer?.reset();
    } else {
      replyStreamer?.flush();
    }
    if (stallTimer) clearInterval(stallTimer);
    void Promise.resolve(iterator.return?.()).catch(() => {});
    let dropPoisonedSession = false;
    try {
      reasoning.flush(true);
      const bloat =
        terminal?.type === "error"
          ? detectRunBloatSignals(
              { usage },
              storage.traceSteps.listForRun(userId, runId),
            )
          : undefined;
      const shouldDrop =
        stalledSilently ||
        broken ||
        !terminal ||
        (terminal.type === "error" &&
          classifyRunError({
            error: {
              code: rejectedRateLimit ? "rate_limited" : "runtime_error",
              message: terminal.message,
            },
            ...(bloat
              ? {
                  stepCount: bloat.stepCount,
                  inputTokens: bloat.inputTokens,
                  hadImageRead: bloat.hadImageRead,
                }
              : {}),
          }).shouldResetSession);
      dropPoisonedSession = shouldDrop;
      keep(shouldDrop ? undefined : session.resumeId);
    } finally {
      sessionEnded = true;
      deps.onToolProgressRegister?.(undefined);
      unsubAddedSpecs?.();
      mcp.close();
      const closed = session.close().catch(() => {});
      void closed.finally(() => release?.());
      void runMedia?.dispose(closed);
      if (dropPoisonedSession || terminal?.type === "error") {
        // Ensure wedged harness subprocesses & session locks settle before any retry/failover opens a new session.
        await Promise.race([
          closed,
          new Promise<void>((r) => {
            const t = setTimeout(r, 5_000);
            t.unref?.();
          }),
        ]);
      }
    }
  }

  if (signal.aborted) return stopped();
  if (stalledSilently) {
    return fail(
      "stall_timeout",
      "no runtime activity for too long; restarting turn",
    );
  }
  if (!terminal || broken) {
    return fail("runtime_error", `${runtimeId} ended without finishing`);
  }
  if (terminal.type === "error") {
    return fail(
      rejectedRateLimit ? "rate_limited" : "runtime_error",
      `${runtimeId} failed: ${clip(cleanUntrusted(terminal.message), 500)}`,
    );
  }
  if (!delegation && ctx.taskContext?.taskId && capturedRuntimeTimer) {
    options.onTaskRuntimeTimer?.(
      userId,
      ctx.taskContext.taskId,
      capturedRuntimeTimer,
    );
  }
  const rawAnswer = text.trim();
  if (rawAnswer === "" && hasQueuedHandoff(runId)) {
    return finish(userId, runId, "succeeded", undefined, runUsage());
  }
  if (
    !delegation &&
    (run.trigger === "proactive" || run.trigger === "routine") &&
    isSilentReply(rawAnswer)
  ) {
    return finish(userId, runId, "succeeded", undefined, runUsage());
  }
  const hasScheduledCheckin =
    !delegation &&
    ctx.taskContext?.taskId !== undefined &&
    (capturedRuntimeTimer !== undefined ||
      options.hasPendingTaskCheckin?.(userId, ctx.taskContext.taskId) === true);
  const answer =
    rawAnswer === "" && hasScheduledCheckin
      ? "Waiting for scheduled check-in."
      : rawAnswer;
  if (!answer) {
    return fail("empty_answer", `${runtimeId} ended without an answer`);
  }
  return finalizeRunAnswer({
    rawAnswer: answer,
    userId,
    bot,
    run,
    delegation,
    held,
    foundIn: (source, more) => ({
      ownerId: more?.ownerId ?? userId,
      runId,
      botId: bot.id,
      conversationId: run.conversationId,
      source,
      ...(more?.exposed ? { exposed: true } : {}),
    }),
    state,
    maxAttachments: MAX_ATTACHMENTS,
    finishOk: (ans) =>
      finish(userId, runId, "succeeded", undefined, runUsage(), ans),
  });
}
