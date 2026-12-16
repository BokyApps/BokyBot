/**
 * RF-11: Managed runtime harness execution (`executeRuntime`, DF-32..DF-64b).
 *
 * Extracted from `packages/hub/src/agent/loop.ts` while sharing `TurnState` and
 * `ToolExecutionPipeline` from `../dispatch/`. Every native tool approval is serialized
 * through `oneAtATime` so sticky taint (INV-10, OB-23) is visible to subsequent asks,
 * and every Hub-bridged tool call routes through `ToolExecutionPipeline` (INV-11).
 */

import {
  type Bot,
  type ConversationId,
  type HarnessBrain,
  hashArgs,
  LIMITS,
  MAX_ATTACHMENTS,
  newId,
  type Run,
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
import { DELEGATE_TOOL } from "../delegate.ts";
import type { AuditBase, ToolExecutionPipeline } from "../dispatch/pipeline.ts";
import { type FencedToolContent, refusal } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import type { RosterEntry } from "../list-bots.ts";
import { buildRuntimeInstructions } from "../prompt.ts";
import type { HistoryLoader } from "../runs/history.ts";
import {
  createReplyStreamer,
  createRunTraceWriters,
  isSilentReply,
  MESSAGE_TEXT,
  type TextSanitizers,
  TRACE_TEXT,
} from "../runs/shared.ts";
import {
  type AgentLoopOptions,
  DEFAULT_HISTORY_MESSAGES,
  DEFAULT_REASONING_FLUSH_MS,
  type Delegation,
  type FinishRunFn,
  type TaskExecutionContext,
} from "../runs/types.ts";
import { HANDOFF_TOOL } from "../specialists.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { runtimeSourceOf, runtimeToolName } from "./helpers.ts";

/** The four risk levels a device policy sets, for its explicit `deny`s. */
const RISKS = ["read", "write", "exec", "destructive"] as const;

const NATIVE_SWARM_TOOLS = new Set(["swarm", "teamcreate"]);
const NATIVE_SUBAGENT_TOOLS = new Set([
  "agent",
  "task",
  "invoke_subagent",
  "spawn_agent",
  "subagent",
]);

/** How long a background task harness may emit zero events (without waiting on a tool or user) before restarting. */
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
    typeof rawPrompt === "string" && rawPrompt.trim() !== ""
      ? rawPrompt.trim()
      : undefined;
  return { delaySeconds, ...(note ? { note } : {}) };
}

export interface HarnessBridgeParams {
  userId: UserId;
  bot: Bot;
  runId: Run["id"];
  enabled: readonly ToolSpec[];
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

/**
 * Builds the Hub-MCP call bridge passed to `executeRuntime`: enforces the single-handoff
 * rule (DF-64b) and delegation concurrency/per-run caps (DF-64), and sends every other
 * tool call through `ToolExecutionPipeline.dispatchCall` (INV-11).
 */
export function buildHarnessCallBridge(
  params: HarnessBridgeParams,
): (name: string, args: Record<string, unknown>) => Promise<FencedToolContent> {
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

  return async (name, args) => {
    const call = { name, args, callId: newId("toolCall") };
    // DF-64b: a harness turn can't end mid-call, so the handoff is recorded and the
    // peer's run starts once this turn has ended (`done` in `sendOnce`), one per run.
    if (name === HANDOFF_TOOL) {
      const spec = enabled.find((s) => s.name === HANDOFF_TOOL);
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
    if (name !== DELEGATE_TOOL) return pipeline.dispatchCall(call, enabled, 0);
    // DF-64: the loop's caps, for a harness that may call in parallel. A harness turn
    // is one Hub turn, so the per-turn cap bounds the delegations running at once.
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
      return await pipeline.dispatchCall(call, enabled, 0);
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
  /** OB-102: undefined when the run has no wall-clock limit. */
  maxRunMs: number | undefined;
  flushMs?: number;
  now: () => number;
  finish: FinishRunFn;
}

export interface ExecuteRuntimeContext {
  unattended: boolean;
  /** RF-10: the run's own state: its taint (INV-10, OB-68) and its step counter. */
  state: TurnState;
  delegation?: Delegation;
  specs: ToolSpec[];
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<FencedToolContent>;
  devices: string[];
  /** DF-64: the bots `list_bots` returns, named in the instructions; empty without it. */
  roster: RosterEntry[];
  /** RA-16: the device list and reach section, as an API run's prompt has them. */
  devicePrompt: { list: string; reach: string };
  /** Enabled skills prompt block (`skillsPrompt`), passed so harnesses see active skills. */
  skillsSection?: string;
  allowedDevices: Bot["allowedDevices"];
  taskContext?: TaskExecutionContext | undefined;
  proactivePrompt?: string | undefined;
}

/**
 * DF-32: one turn of a `runtime` brain. The run stays the loop's: its rows, events, cancel
 * and answer. The runtime thinks and runs its own tools; what it reports becomes the same
 * trace an API run writes, its tools marked with the runtime, and only the turn's last text
 * becomes the answer (INV-06). Every tool the runtime asks about goes to `authorize`, so
 * the Hub decides, never the runtime. The conversation's native session id is kept, and
 * the next turn resumes it.
 */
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

  // INV-10: sticky, and written with its event, as in `loop`. OB-68: a runtime's native
  // read is device or file output, never the owner's config.
  const markTainted = (sources: Iterable<TrustSource>) => {
    state.markTainted(sources);
  };
  const fail = (code: string, message: string) => {
    note("error", message);
    return finish(userId, runId, "failed", { code, message }, usage);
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
          usage,
        )
      : finish(userId, runId, "cancelled", undefined, usage);

  const runtimeOptions = options.runtimes;
  const adapter = runtimeOptions?.registry.get(runtimeId);
  const folders = adapter
    ? options.runtimes?.folders(userId, bot, ctx.allowedDevices)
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

  // The runtime's session holds the conversation, so only this turn's words are sent. A
  // delegated run sends its task, never the conversation it came from (H-41).
  const past = delegation
    ? null
    : await historyLoader.loadHistory(
        userId,
        conversationId,
        run.triggerMessageId,
      );
  markTainted(delegation ? delegation.taint : (past?.taint ?? []));
  if (bot.userId !== userId) markTainted(["other_user"]);
  const lastUser = past
    ? past.messages.findLastIndex((m) => m.role === "user")
    : -1;
  // OB-47: a runtime gets this turn's attachments whole — text fenced, a note for files it
  // cannot open, images as bytes — because its own session was not told about them.
  const trigger = delegation
    ? null
    : run.triggerMessageId
      ? storage.messages.get(userId, run.triggerMessageId)
      : null;
  const turn = trigger
    ? await historyLoader.renderModelUserTurn(userId, trigger, {
        ownerId: userId,
        runId,
        botId: bot.id,
        // OB-47: the file came in the user's own message; a credential in it is theirs.
        source: { kind: "message" },
      })
    : null;
  const baseInput = delegation
    ? delegation.task
    : (ctx.proactivePrompt ??
      turn?.content ??
      past?.messages[lastUser]?.content ??
      "");
  // DF-39: a runtime that can't resume (or a switched one) starts from this, not from nothing.
  const handoff =
    ctx.proactivePrompt !== undefined
      ? past && past.messages.length > 0
        ? scrub(cleanUntrusted(runtimeHandoff(past.messages)))
        : ""
      : past && lastUser > 0
        ? scrub(
            cleanUntrusted(runtimeHandoff(past.messages.slice(0, lastUser))),
          )
        : "";

  // PR-355: a session belongs to one bot, so a group's other runtime bot never resumes it.
  const sessionKey =
    `${runtimeId}:${brain.accountId}:${bot.id}` as typeof runtimeId;
  // DF-51: a session from before PR-355 is claimed only where it was this bot's alone.
  const resumeId =
    storage.runtimeSessions.get(userId, conversationId, sessionKey) ??
    (brain.accountId === "default"
      ? storage.runtimeSessions.claimLegacy(
          userId,
          conversationId,
          runtimeId,
          bot.id,
          sessionKey,
        )
      : null) ??
    undefined;
  let input = baseInput;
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
        input = `[Background task report(s) delivered in this chat since your last turn — already shown to the user:]\n${missedReports.join("\n\n")}\n\n${baseInput}`;
      }
    }
  }
  const restartsSeen = restarts.get(conversationId) ?? 0;
  // OB-50: a brain change bumps this bot's generation and drops its sessions. A turn
  // that started on the old brain finishes on it, but must not write its session back,
  // or switching back would resume one that missed the turns in between.
  const brainGenerationSeen = storage.runtimeSessions.brainGeneration(bot.id);
  const keep = (id: string | undefined) => {
    if ((restarts.get(conversationId) ?? 0) !== restartsSeen) return;
    if (storage.runtimeSessions.brainGeneration(bot.id) !== brainGenerationSeen)
      return;
    if (id && id !== resumeId) {
      storage.runtimeSessions.put(userId, conversationId, sessionKey, id);
    } else if (!id && resumeId) {
      // The turn resumed a stored session, and the adapter now reports none: it invalidated
      // that session (Antigravity `INVALID_ARGUMENT` / invalid thinking signature with no
      // fresh replacement, a Claude Code or Command Code session the CLI could not find,
      // ...). Evict the stale row so the next turn opens a fresh session instead of
      // resuming the broken one again. A turn whose session stayed valid still reports its
      // id, so this never drops a working session.
      storage.runtimeSessions.drop(
        userId,
        conversationId,
        sessionKey,
        resumeId,
      );
    }
  };
  // OB-51: the user's primary bot, read once for this run's prompt.
  const primaryBotName = options.primaryBotName?.(userId)?.trim() ?? "";
  let lastActivityAt = now();
  let inFlightHubMcpCalls = 0;
  const mcp = createHubMcp({
    specs: ctx.specs,
    devices: ctx.devices,
    addSecret: (value) => logger.addSecret(value),
    call: async (name, args) => {
      inFlightHubMcpCalls++;
      lastActivityAt = now();
      try {
        return await ctx.call(name, args);
      } finally {
        inFlightHubMcpCalls--;
        lastActivityAt = now();
      }
    },
    signal,
    // OB-102: without a limit the bridge lives as long as the run (its signal closes it);
    // bounded runs start the MCP expiration clock once session setup completes.
    expiresAt: Number.POSITIVE_INFINITY,
    now,
    logger,
  });
  let sessionEnded = false;
  let session: Awaited<ReturnType<typeof adapter.openSession>>;
  let release: (() => void) | undefined;
  // OB-98: the harness starts in this (bot, user)'s rules folder; the run's own user, never
  // the bot's owner, so a shared bot's rules for one user never open in another's session.
  let rulesDir = "";
  const ownerUnshared =
    bot.userId === userId &&
    storage.users.get(userId)?.role === "owner" &&
    (options.sharing?.() === false ||
      (bot.visibility !== "shared" && !bot.sharedWith?.length));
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
  // External Bot Bridge (B1): from the run's own provenance, which only the loop sets.
  const external = state.provenance.externalApp === true;
  // Always check the sandbox, including in Yolo. Serialize overlapping callbacks so the
  // next call sees the taint from the preceding one before its output arrives.
  let decisions: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(decide: () => Promise<T>): Promise<T> => {
    const next = decisions.then(decide, decide);
    decisions = next.catch(() => undefined);
    return next;
  };
  const hostAccess = !external && ownerUnshared && bot.sandbox.mode === "host";
  // Security and Approvals (decisions.md 2026-12-16): the same resolution as the Hub's own
  // tool calls (`approvals/effective-mode.ts`), re-read at every call. A scoped-folder or
  // sandboxed bot runs in Yolo; a bot on full system access uses its (bot, device) override,
  // else the user's default. A device's leftover risk-by-risk `ask` never forces "hub"; an
  // explicit `deny` its owner set does, so the Hub enforces it on every call.
  const approvalsNow = (): HarnessApprovals => {
    const current = storage.bots.getVisible(userId, bot.id);
    if (!current || current.userId !== userId || external) return "hub";
    const device = folders.deviceId
      ? storage.devices.getAccessible(userId, folders.deviceId)
      : null;
    if (folders.deviceId && !device) return "hub";
    if (device && RISKS.some((risk) => device.policy[risk] === "deny"))
      return "hub";
    const ownerRequest = isOwnerRequest({
      userId,
      bot: current,
      device,
      emailRun: state.provenance.emailRun === true,
    });
    // A mail run, or a device someone shared with this user: every call is the Hub's.
    if (!ownerRequest) return "hub";
    const mode = resolveEffectiveApprovalMode(storage, {
      userId,
      bot: current,
      deviceId: device?.id ?? null,
      ownerRequest,
    });
    if (mode === "yolo") return "yolo";
    if (mode === "paranoid" || delegation?.ceiling === "cautious") return "hub";
    return "auto";
  };
  const approveNative = async (
    req: RuntimeApproval,
  ): Promise<"allow" | "deny"> => {
    if (signal.aborted || sessionEnded) return "deny";
    if (
      !req ||
      typeof req.tool !== "string" ||
      req.tool.length > 128 ||
      (req.ask !== undefined && req.ask !== "person" && req.ask !== "hub") ||
      !["read", "write", "exec", "destructive"].includes(req.risk) ||
      !req.args ||
      typeof req.args !== "object" ||
      Array.isArray(req.args)
    )
      return "deny";
    const tool = runtimeToolName(req.tool);
    const callId = newId("toolCall");
    let argsHash: Awaited<ReturnType<typeof hashArgs>> | undefined;
    try {
      if (Buffer.byteLength(JSON.stringify(req.args)) <= LIMITS.frameBytes)
        argsHash = await hashArgs(req.args);
    } catch {
      // A non-JSON argument is refused, and still audited.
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
        dataDir: runtimeOptions.dataDir,
        hostAccess,
      });
      if (scope.denied || signal.aborted || sessionEnded) return "deny";
      mode = approvalsNow();
      if (
        mode === "yolo" ||
        (mode === "auto" && req.ask === undefined) ||
        (external &&
          scope.risk === "read" &&
          scope.readInsideRoots &&
          !folders.deviceId)
      ) {
        outcome = "allow";
        if (!scope.ownFiles) markTainted([runtimeSourceOf(req.tool)]);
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
          // A runtime's tool can reach anything its process can.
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
      if (!scope.ownFiles) markTainted([runtimeSourceOf(req.tool)]);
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
        cwd: folders?.cwd ?? "",
        roots: folders?.roots ?? [],
        rules: rulesDir,
        ...(brain.model ? { model: brain.model } : {}),
        ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
        capabilities: options.capabilityContext?.(bot) ?? "",
        repos: options.gitRepoContext?.(userId, bot) ?? "",
        externalApps:
          options.externalAppContext?.(userId, bot, conversationId, external) ??
          "",
        ...(ctx.skillsSection ? { skills: ctx.skillsSection } : {}),
        tools: mcp.catalog(),
        bots: ctx.roster,
        devices: ctx.devicePrompt,
        ...(primaryBotName ? { primaryBotName } : {}),
        ...(ctx.taskContext ? { taskContext: ctx.taskContext } : {}),
      }),
    );
    // Written before the harness starts, at every open: what it loads is this run's rules.
    await writeRulesFolder(
      runtimeOptions.dataDir,
      bot.id,
      userId,
      instructions,
      now,
      rulesScope,
    );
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
      }),
      hostAccess,
      mcp,
      signal,
      instructions,
      ...(handoff ? { handoff } : {}),
      ...(brain.model ? { model: brain.model } : {}),
      ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
      // OB-99: from the run's provenance, which only the loop sets.
      personTyped: state.provenance.personTyped === true,
      servedProxy: state.provenance.servedProxy === true,
      ...(ctx.taskContext !== undefined
        ? { isTaskRun: true, allowSwarm: ctx.taskContext.allowSwarm }
        : {}),
      ...(delegation !== undefined ? { isDelegation: true } : {}),
      approvals: approvalsNow,
      ownerOnly: ownerUnshared,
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
    if (maxRunMs !== undefined) {
      mcp.setExpiresAt(now() + maxRunMs);
    }
  } catch (e) {
    sessionEnded = true;
    mcp.close();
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
    // The adapter's own refusal and manager's verification error are Hub-authored for the user;
    // anything else may echo the child.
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
  let reasoning:
    | {
        id: TraceStepId;
        index: number;
        text: string;
        startedAt: number;
        sent: number;
      }
    | undefined;
  const isTransientSqliteBusyError = (e: unknown): boolean => {
    if (!(e instanceof Error)) return false;
    const code = (e as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)
    ) {
      return true;
    }
    return /\b(?:database (?:is|table is) locked|SQLITE_BUSY|SQLITE_LOCKED)\b/i.test(
      e.message,
    );
  };
  const flushReasoning = (end: boolean) => {
    if (!reasoning) return;
    if (!end && now() - reasoning.sent < flushMs) return;
    reasoning.sent = now();
    try {
      put({
        id: reasoning.id,
        index: reasoning.index,
        kind: "reasoning",
        text: clip(reasoning.text, TRACE_TEXT),
        startedAt: reasoning.startedAt,
        ...(end ? { endedAt: now() } : {}),
      });
      if (end) reasoning = undefined;
    } catch (e) {
      if (!end && isTransientSqliteBusyError(e)) {
        logger.warn(
          "deferred reasoning trace flush due to sqlite lock contention",
          {
            runId,
            error: errorName(e),
          },
        );
        return;
      }
      throw e;
    }
  };
  const endReasoning = () => flushReasoning(true);
  /** The runtime's call ids, to the Hub's id and tool name for its result. */
  const calls = new Map<
    string,
    {
      callId: ToolCallId;
      tool: string;
      source: TrustSource;
      ownFiles: boolean;
    }
  >();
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
  const iterator = session
    .turn(
      {
        text: input,
        ...(turn && turn.images.length > 0 ? { images: turn.images } : {}),
      },
      turnSignal,
    )
    [Symbol.asyncIterator]();
  // Raced against the abort, as a provider stream is: a runtime that ignores `signal`
  // can't hold the run past a cancel or the wall-clock limit.
  const aborted = new Promise<"aborted">((resolve) => {
    if (turnSignal.aborted) resolve("aborted");
    turnSignal.addEventListener("abort", () => resolve("aborted"), {
      once: true,
    });
  });
  const replyStreamer = !delegation
    ? createReplyStreamer({
        stream: options.stream,
        scrub: sanitizers.scrub,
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
        next = await Promise.race([iterator.next(), aborted]);
      } catch {
        broken = true;
        break;
      }
      if (next === "aborted" || next.done) break;
      const event = next.value;
      lastActivityAt = now();
      if (event.type !== "reasoning") endReasoning();
      if (event.type === "text") {
        text += event.text;
        replyStreamer?.append(event.text);
      } else if (event.type === "reset_text") {
        // Adapter discarded buffered text from a failed attempt before retrying.
        text = "";
        replyStreamer?.reset();
      } else if (event.type === "narration") {
        // Not the answer (INV-06): the trace's, with any text before it.
        if (text.trim() !== "") note("info", text.trim());
        text = "";
        replyStreamer?.reset();
        if (event.text.trim() !== "") note("info", event.text.trim());
      } else if (event.type === "reasoning") {
        reasoning ??= {
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          text: "",
          startedAt: now(),
          sent: 0,
        };
        reasoning.text += event.text;
        flushReasoning(false);
      } else if (event.type === "tool_call") {
        inFlightCalls.add(event.id);
        if (ctx.taskContext?.taskId) {
          const timer = extractNativeRuntimeTimer(event.tool, event.args);
          if (timer) capturedRuntimeTimer = timer;
        }
        // Text before a tool call is narration: the trace's, never the answer.
        if (text.trim() !== "") note("info", text.trim());
        text = "";
        replyStreamer?.reset();
        const callId = newId("toolCall") as ToolCallId;
        const tool = runtimeToolName(event.tool);
        const callRisk = /^(write|edit|create|patch|multiedit)/i.test(
          event.tool,
        )
          ? "write"
          : "read";
        const ownFiles = (
          await runtimeApprovalPolicy(
            { tool: event.tool, args: event.args, risk: callRisk },
            {
              ...effectiveFolders,
              cwd: rulesDir,
              rules: rulesDir,
              dataDir: runtimeOptions.dataDir,
              hostAccess,
            },
          )
        ).ownFiles;
        calls.set(event.id, {
          callId,
          tool,
          source: runtimeSourceOf(event.tool),
          ownFiles,
        });
        put({
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          kind: "tool_call",
          callId,
          tool,
          args: event.args,
          risk: event.risk,
          runtime: runtimeId,
          startedAt: now(),
        });
      } else if (event.type === "tool_result") {
        inFlightCalls.delete(event.id);
        const call = calls.get(event.id);
        if (!call) continue;
        const { callId, tool, source } = call;
        // Whatever a runtime's tool read is untrusted, and its model has already seen it;
        // only a read or edit of the bot's own files is the owner's, and a call the Hub
        // denied never ran (OB-23).
        if (!call.ownFiles && event.status !== "denied") markTainted([source]);
        const output = untrustedText(event.output, {
          ownerId: userId,
          runId,
          botId: bot.id,
          source: { kind: "tool", tool },
          exposed: true,
        });
        put({
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          kind: "tool_result",
          callId,
          status: event.status,
          output: clip(output, LIMITS.toolOutput),
          truncated: output.length > LIMITS.toolOutput,
          trust: "untrusted",
          source,
          startedAt: now(),
          endedAt: now(),
        });
      } else if (event.type === "usage") {
        usage.inputTokens += event.inputTokens;
        usage.outputTokens += event.outputTokens;
        if (event.cachedInputTokens) {
          usage.cachedInputTokens =
            (usage.cachedInputTokens ?? 0) + event.cachedInputTokens;
        }
      } else if (event.type === "image") {
        // OB-14: an image the runtime made goes into the answer, stored and type-checked
        // by the attachment store like a node's upload; anything that isn't one is dropped.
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
      } else if (event.type === "rate_limit") {
        // DF-35: the adapter keeps it for `usage()`; the run itself goes on. DF-38: a
        // rejected window holds the runtime's next runs until it resets.
        if (event.status === "rejected" && event.resetsAt !== undefined)
          runtimeOptions.limits?.hit(
            runtimeId,
            event.resetsAt,
            brain.accountId,
          );
      } else {
        terminal = event;
        break;
      }
    }
  } finally {
    replyStreamer?.flush();
    if (stallTimer) clearInterval(stallTimer);
    void Promise.resolve(iterator.return?.()).catch(() => {});
    try {
      endReasoning();
      // Kept even when the turn failed: the runtime's session still holds what was said.
      keep(session.resumeId);
    } finally {
      sessionEnded = true;
      mcp.close();
      // A hung runtime must not hold cancellation open, and must always release its update lease.
      void session
        .close()
        .catch(() => {})
        .finally(() => {
          release?.();
        });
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
      "runtime_error",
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
  // DF-64b: a turn that handed the conversation on needs no answer of its own; the
  // peer's run answers.
  if (rawAnswer === "" && hasQueuedHandoff(runId)) {
    return finish(userId, runId, "succeeded", undefined, usage);
  }
  if (
    !delegation &&
    (run.trigger === "proactive" || run.trigger === "routine") &&
    isSilentReply(rawAnswer)
  ) {
    return finish(userId, runId, "succeeded", undefined, usage);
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
  if (answer === "") {
    return fail("empty_answer", `${runtimeId} ended without an answer`);
  }
  const heldText = held(answer, {
    ownerId: userId,
    runId,
    botId: bot.id,
    source: { kind: "message" },
    exposed: true,
  });
  const finalText = clip(heldText, MESSAGE_TEXT);
  if (delegation) {
    // The report goes to the parent run, never into the chat as a reply (INV-06).
    delegation.report = finalText;
    return finish(userId, runId, "succeeded", undefined, usage);
  }
  const ended = finish(userId, runId, "succeeded", undefined, usage, {
    text: finalText,
    conversationId,
    ...(state.attachments.length
      ? { attachments: state.attachments.slice(0, MAX_ATTACHMENTS) }
      : {}),
  });
  if (ended.status === "succeeded" && options.afterRun) {
    try {
      options.afterRun(userId, bot, ended, finalText);
    } catch (e) {
      logger.warn("an after-run hook failed", {
        runId,
        error: errorName(e),
      });
    }
  }
  return ended;
}
