/**
 * Agent loop coordinator (H-05, RF-11).
 * Keeps final answers separate from trace (INV-06), routes every call through
 * `ToolExecutionPipeline` (INV-11), and binds all writes through `stream.commit`.
 */

import type {
  Bot,
  BotId,
  BridgeReadScope,
  ConversationId,
  Run,
  RunId,
  TraceStep,
  UserId,
} from "@bokybot/protocol";
import { isExternalPrivateReadDenied } from "../approvals/external-scopes.ts";
import { renderPinnedWikiPrompt } from "../memory/wiki/hot-cache.ts";
import { resolveBrainSwarm } from "../projects/service.ts";
import { DEFAULT_MAX_IMAGES } from "../providers/images.ts";
import type { LlmMessage } from "../providers/index.ts";
import type { HoldContext } from "../quarantine/index.ts";
import { DEFAULT_TOOL_OUTPUT_CHARS } from "./context.ts";
import { createCostAccounting } from "./cost/tracker.ts";
import {
  type AuditBase,
  createToolExecutionPipeline,
} from "./dispatch/pipeline.ts";
import { TurnState } from "./dispatch/turn-state.ts";
import { DEFAULT_MAX_HANDOFFS } from "./handoff.ts";
import { harnessOf, waitForRuntimeLimit } from "./harness/helpers.ts";
import { buildHarnessCallBridge, executeRuntime } from "./harness/runner.ts";
import { LIST_BOTS_TOOL } from "./list-bots.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { emailDescended, routineDescended } from "./provenance.ts";
import { createRunAccess } from "./runs/access.ts";
import { createChatCoordinator } from "./runs/chat.ts";
import { executeApiConversation } from "./runs/converse.ts";
import {
  type ConverseFn,
  createDelegationHandlers,
  createTooManyHelpers,
} from "./runs/delegation.ts";
import { isEmailRun } from "./runs/email.ts";
import { createHandoffCoordinator } from "./runs/handoff.ts";
import { createHistoryLoader, trimImages } from "./runs/history.ts";
import {
  ABORT_REASON_SHUTDOWN,
  createRunFinisher,
  createRunTraceWriters,
  createTextSanitizers,
  intersectDevices,
  notFound,
} from "./runs/shared.ts";
import { createToolCatalogue } from "./runs/tools.ts";
import {
  type ActiveRun,
  type AgentLoop,
  type AgentLoopOptions,
  DEFAULT_HISTORY_MESSAGES,
  DEFAULT_MAX_ACTIVE_PER_USER,
  DEFAULT_MAX_ACTIVE_TASKS_PER_USER,
  DEFAULT_MAX_CALLS_PER_TURN,
  DEFAULT_MAX_STEPS,
  DEFAULT_REASONING_FLUSH_MS,
  type Delegation,
  type HandoffContext,
  type LoopLimits,
  type ProactiveRunContext,
  type TaskExecutionContext,
  type TaskRunContext,
} from "./runs/types.ts";
import {
  DEFAULT_SUBAGENT_STEPS,
  DEFAULT_SUBAGENTS_PER_RUN,
  DEFAULT_SUBAGENTS_PER_TURN,
} from "./subagent.ts";
import {
  DEFAULT_PROGRESS_CHECK_MS,
  formatMinutes,
  type ProgressJudge,
  STUCK_NUDGE,
  startRunWatchdog,
} from "./watchdog.ts";

export {
  type AgentLoop,
  type AgentLoopOptions,
  type Authorization,
  type CallToAuthorize,
  DEFAULT_HISTORY_MESSAGES,
  DEFAULT_MAX_ACTIVE_PER_USER,
  DEFAULT_MAX_ACTIVE_TASKS_PER_USER,
  DEFAULT_MAX_CALLS_PER_TURN,
  DEFAULT_MAX_STEPS,
  DEFAULT_REASONING_FLUSH_MS,
  type EmailRunContext,
  type HandoffContext,
  type OrderContext,
  type ProactiveRunContext,
  type ResolvedModel,
  type RunOrigin,
  type SendParams,
  type TaskExecutionContext,
  type TaskRunContext,
} from "./runs/types.ts";

function hasInFlightToolCall(steps: readonly TraceStep[]): boolean {
  const finished = new Set<string>();
  for (const s of steps) if (s.kind === "tool_result") finished.add(s.callId);
  return steps.some((s) => s.kind === "tool_call" && !finished.has(s.callId));
}

function workStepCount(steps: readonly TraceStep[]): number {
  let count = 0;
  for (const s of steps) {
    if (s.kind === "note" && s.text.startsWith("Progress check after "))
      continue;
    count++;
  }
  return count;
}

export function createAgentLoop(options: AgentLoopOptions): AgentLoop {
  const { storage, stream, logger } = options;
  const now = options.now ?? Date.now;
  const specialists = options.specialists ?? [];
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const limits: LoopLimits = {
    maxSteps,
    maxCallsPerTurn: options.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN,
    maxSubagentsPerTurn:
      options.subagents?.perTurn ?? DEFAULT_SUBAGENTS_PER_TURN,
    subagentSteps: options.subagents?.maxSteps ?? DEFAULT_SUBAGENT_STEPS,
    maxSubagentsPerRun: options.subagents?.perRun ?? DEFAULT_SUBAGENTS_PER_RUN,
    subagentTurnsPerRun: options.subagents?.turnsPerRun ?? maxSteps * 2,
    maxHandoffs: options.handoffs?.maxPerChain ?? DEFAULT_MAX_HANDOFFS,
    maxRunMs: options.maxRunMs,
    flushMs: options.reasoningFlushMs ?? DEFAULT_REASONING_FLUSH_MS,
    historyLimit: options.historyMessages ?? DEFAULT_HISTORY_MESSAGES,
    toolOutputChars: options.toolOutputChars ?? DEFAULT_TOOL_OUTPUT_CHARS,
    maxActivePerUser: options.maxActivePerUser ?? DEFAULT_MAX_ACTIVE_PER_USER,
    maxActiveTasksPerUser:
      options.maxActiveTasksPerUser ?? DEFAULT_MAX_ACTIVE_TASKS_PER_USER,
    sessionBudget: options.sessionTokenBudget ?? 0,
  };

  const sanitizers = createTextSanitizers({
    logger,
    quarantine: options.quarantine,
  });
  const toolCatalogue = createToolCatalogue(options, specialists);

  const active = new Map<RunId, ActiveRun>();
  let closing = false;
  const explicitlyCancelled = new Set<RunId>();
  const restarts = new Map<ConversationId, number>();
  const orderedBy = new Map<RunId, { botId: BotId; name: string }>();
  const automatedRuns = new Set<RunId>();
  const externalRuns = new Map<RunId, readonly BridgeReadScope[]>();

  const cost = createCostAccounting({
    storage,
    stream,
    logger,
    now,
    sessionBudget: limits.sessionBudget,
    prices: options.prices,
  });

  const finish = createRunFinisher({
    storage,
    stream,
    now,
    scrubFit: sanitizers.scrubFit,
    cost,
    orderedBy,
    isShutdownInterrupt: (runId, parentRunId) => {
      const own = active.get(runId);
      if (own?.controller.signal.aborted) {
        return own.controller.signal.reason === ABORT_REASON_SHUTDOWN;
      }
      if (parentRunId) {
        const parent = active.get(parentRunId);
        if (parent?.controller.signal.aborted) {
          return parent.controller.signal.reason === ABORT_REASON_SHUTDOWN;
        }
      }
      return closing && !explicitlyCancelled.has(runId);
    },
  });

  const historyLoader = createHistoryLoader({
    storage,
    attachments: options.attachments,
    historyLimit: limits.historyLimit,
    held: sanitizers.held,
    waitingMessageIds: (conversationId) =>
      chat.waitingMessageIds(conversationId),
  });

  const handoffs = createHandoffCoordinator({
    storage,
    stream,
    logger,
    now,
    maxHandoffs: limits.maxHandoffs,
  });

  async function executeChatRun(
    userId: UserId,
    bot: Bot,
    run: Run,
    controller: AbortController,
    handoffDepth: number,
    fromHandoff?: HandoffContext,
    automated = false,
    fromTask?: TaskRunContext,
    fromProactive?: ProactiveRunContext,
    external = false,
    externalReadScopes?: readonly BridgeReadScope[],
  ): Promise<Run> {
    const signal = controller.signal;
    if (automated) automatedRuns.add(run.id);
    if (external) externalRuns.set(run.id, externalReadScopes ?? []);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const heldRun = await waitForRuntimeLimit({
        storage,
        stream,
        limits: options.runtimes?.limits,
        userId,
        bot,
        run,
        signal,
      });
      if (signal.aborted) return finish(userId, run.id, "cancelled");
      let timedOut = false;
      deadline =
        limits.maxRunMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, limits.maxRunMs);
      return await executeTurnLoop(
        userId,
        bot,
        heldRun,
        signal,
        () => timedOut,
        undefined,
        handoffDepth,
        fromHandoff,
        fromTask,
        fromProactive,
      );
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      // Ensure subagents/children never outlive their parent run (H-40).
      controller.abort();
      automatedRuns.delete(run.id);
      externalRuns.delete(run.id);
    }
  }

  const chat = createChatCoordinator({
    options,
    sanitizers,
    historyLoader,
    handoffs,
    active,
    restarts,
    orderedBy,
    isClosing: () => closing,
    explicitlyCancelled,
    maxActivePerUser: limits.maxActivePerUser,
    maxActiveTasksPerUser: limits.maxActiveTasksPerUser,
    now,
    finish,
    executeChatRun,
  });

  function watchRun(o: {
    judge: ProgressJudge;
    userId: UserId;
    bot: Bot;
    run: Run;
    note: (level: "info" | "warn" | "error", text: string) => unknown;
    nudges: boolean;
    onStuck: () => void;
  }) {
    const startedAt = now();
    const request = o.run.triggerMessageId
      ? (storage.messages.get(o.userId, o.run.triggerMessageId)?.text ?? "")
      : "";
    let lastProgressSteps = -1;
    let skipped = false;
    return startRunWatchdog({
      everyMs: options.progressCheckMs ?? DEFAULT_PROGRESS_CHECK_MS,
      check: async (signal) => {
        skipped = false;
        if (storage.runs.get(o.userId, o.run.id)?.waiting !== undefined) {
          skipped = true;
          return { kind: "unknown" };
        }
        const steps = storage.traceSteps.listForRun(o.userId, o.run.id);
        const workSteps = workStepCount(steps);
        if (lastProgressSteps === workSteps && hasInFlightToolCall(steps)) {
          skipped = true;
          return { kind: "unknown" };
        }
        const verdict = await o.judge({
          userId: o.userId,
          bot: o.bot,
          request,
          elapsedMs: now() - startedAt,
          steps,
          now: now(),
          signal,
        });
        lastProgressSteps =
          verdict.kind === "progress"
            ? workSteps
            : verdict.kind === "stuck"
              ? -1
              : lastProgressSteps;
        return verdict;
      },
      onVerdict: (verdict) => {
        if (skipped) return;
        const after = `Progress check after ${formatMinutes(now() - startedAt)}`;
        if (verdict.kind === "progress") {
          o.note("info", `${after}: still getting somewhere.`);
        } else if (verdict.kind === "stuck") {
          o.note(
            "warn",
            `${after}: this run looks stuck${verdict.reason ? ` (${verdict.reason})` : ""}. It keeps going${o.nudges ? " and the bot was asked to change approach" : ""}; press Stop to end it.`,
          );
          o.onStuck();
        } else {
          logger.info("a progress check gave no verdict", { runId: o.run.id });
        }
      },
      onError: (error) =>
        logger.warn("a progress check failed", {
          runId: o.run.id,
          error: error instanceof Error ? error.name : "unknown",
        }),
    });
  }

  async function executeTurnLoop(
    userId: UserId,
    bot: Bot,
    run: Run,
    signal: AbortSignal,
    timedOut: () => boolean,
    delegation?: Delegation,
    handoffDepth = 0,
    fromHandoff?: HandoffContext,
    fromTask?: TaskRunContext,
    fromProactive?: ProactiveRunContext,
  ): Promise<Run> {
    const { id: runId, conversationId } = run;
    const foundIn = (
      source: HoldContext["source"],
      more: { ownerId?: UserId; exposed?: boolean; sourceDetail?: string } = {},
    ): HoldContext => {
      const sameOwner = !more.ownerId || more.ownerId === userId;
      return {
        ownerId: more.ownerId ?? userId,
        runId,
        // Omit botId, conversationId, and sourceDetail on another owner's device hold (INV-04).
        ...(sameOwner
          ? {
              botId: bot.id,
              conversationId,
              ...(more.sourceDetail ? { sourceDetail: more.sourceDetail } : {}),
            }
          : {}),
        source,
        ...(more.exposed ? { exposed: true } : {}),
      };
    };

    const helperTurns = delegation?.turns ?? { used: 0 };
    const unattended =
      run.trigger === "order" || run.trigger === "task"
        ? false
        : (delegation?.unattended ??
          fromHandoff?.unattended ??
          run.trigger !== "user");
    const emailRun =
      isEmailRun(run) ||
      emailDescended(storage.runs, userId, run) ||
      delegation?.emailRun === true ||
      fromHandoff?.emailRun === true;
    const fromRoutine =
      run.trigger === "task"
        ? run.parentRunId !== undefined &&
          routineDescended(storage.runs, userId, run)
        : routineDescended(storage.runs, userId, run);
    const personTyped =
      run.trigger === "user" &&
      !unattended &&
      !emailRun &&
      !fromRoutine &&
      delegation === undefined &&
      fromHandoff === undefined &&
      !automatedRuns.has(runId) &&
      !externalRuns.has(runId);

    const state = new TurnState({
      taintSources: run.taintSources,
      turnsUsed: 0,
      provenance: {
        trigger: run.trigger,
        unattended,
        emailRun,
        fromRoutine,
        delegated: delegation !== undefined,
        fromHandoff: fromHandoff !== undefined,
        personTyped,
        servedProxy:
          automatedRuns.has(runId) || delegation?.servedProxy === true,
        externalApp:
          externalRuns.has(runId) || delegation?.externalApp === true,
        ...(externalRuns.get(runId) !== undefined
          ? { externalReadScopes: externalRuns.get(runId) }
          : delegation?.externalReadScopes !== undefined
            ? { externalReadScopes: delegation.externalReadScopes }
            : {}),
      },
      onTaint: (sources) => {
        stream.commit((emit) => {
          const updated = storage.runs.update(userId, runId, {
            tainted: true,
            taintSources: sources.slice(0, 16),
          });
          if (updated)
            emit(userId, { type: "run.updated", data: { run: updated } });
        });
      },
    });

    const convTask = !delegation
      ? (options.taskForConversation?.(userId, conversationId) ?? undefined)
      : undefined;
    const taskId = delegation ? undefined : (fromTask?.taskId ?? convTask?.id);
    const taskContext: TaskExecutionContext | undefined = taskId
      ? { taskId, allowSwarm: resolveBrainSwarm(storage, bot) }
      : undefined;
    const effectiveLimits: LoopLimits = !taskContext
      ? limits
      : taskContext.allowSwarm
        ? {
            ...limits,
            maxSubagentsPerTurn: Math.max(limits.maxSubagentsPerTurn, 6),
            maxSubagentsPerRun: Math.max(limits.maxSubagentsPerRun, 16),
            subagentTurnsPerRun: Math.max(limits.subagentTurnsPerRun, 48),
          }
        : {
            ...limits,
            maxSubagentsPerTurn: 1,
            maxSubagentsPerRun: 1,
            subagentTurnsPerRun: limits.subagentSteps,
          };

    if (fromTask?.tainted && fromTask.taintSources?.length) {
      state.markTainted(fromTask.taintSources);
    }

    // INV-16/T4.09: handoffs and delegations can only narrow devices and turn budgets.
    const allowedDevices = fromHandoff
      ? intersectDevices(fromHandoff.allowedDevices, bot.allowedDevices)
      : (delegation?.allowedDevices ?? bot.allowedDevices);
    const ceiling = delegation?.ceiling;
    const stepBudget = fromHandoff
      ? Math.min(limits.maxSteps, Math.max(1, fromHandoff.remainingTurns))
      : limits.maxSteps;

    const costTracker = cost.createRunTracker(
      userId,
      conversationId,
      delegation?.spend,
    );
    const runtimeBrain = harnessOf(bot);
    const access = createRunAccess({
      options,
      tools: toolCatalogue,
      userId,
      bot,
      run,
      conversationId,
      ...(taskId ? { taskId } : {}),
      allowedDevices,
      unattended,
      fromRoutine,
      emailRun,
      externalApp: state.provenance.externalApp === true,
      servedProxy: state.provenance.servedProxy === true,
      ...(state.provenance.externalReadScopes
        ? { externalReadScopes: state.provenance.externalReadScopes }
        : {}),
      delegation,
      fromHandoff,
      handoffDepth,
      maxHandoffs: limits.maxHandoffs,
      runtimeBrain,
      taskContext,
    });
    const prepared = access.prepared();
    const effectiveBot = access.bot();
    const effectiveAllowedDevices = access.allowedDevices();

    const past = delegation
      ? {
          messages: [{ role: "user", content: delegation.task } as LlmMessage],
          taint: delegation.taint,
        }
      : await historyLoader.loadHistory(
          userId,
          conversationId,
          run.triggerMessageId,
        );

    if (!delegation && !runtimeBrain && run.triggerMessageId) {
      const trigger = storage.messages.get(userId, run.triggerMessageId);
      if (trigger?.role === "user" && (trigger.attachments?.length ?? 0) > 0) {
        const rendered = await historyLoader.renderModelUserTurn(
          userId,
          trigger,
          foundIn({ kind: "message" }),
        );
        state.markTainted(rendered.taint);
        const index = past.messages.findLastIndex((m) => m.role === "user");
        if (index >= 0) {
          past.messages[index] = {
            role: "user",
            content: rendered.content,
            ...(rendered.images.length > 0
              ? {
                  images: rendered.images.map((img) => ({
                    mediaType: img.mediaType,
                    data: img.bytes,
                  })),
                }
              : {}),
          };
        }
      }
    }
    if (!delegation && !runtimeBrain && fromProactive) {
      past.messages.push({ role: "user", content: fromProactive.prompt });
    }
    trimImages(past.messages, DEFAULT_MAX_IMAGES);

    const { putStep, note } = createRunTraceWriters({
      storage,
      stream,
      scrubStep: sanitizers.scrubStep,
      now,
      userId,
      runId,
      conversationId,
      state,
    });

    state.markTainted(past.taint);
    if (prepared.skillsUntrusted) state.markTainted(["skill"]);
    if (prepared.mcpOffered) state.markTainted(["mcp"]);
    if (bot.userId !== userId) state.markTainted(["other_user"]);

    const canLoadPinnedWiki =
      options.pinnedWiki !== undefined &&
      bot.userId === userId &&
      delegation === undefined &&
      prepared.enabled.some(
        (s) => s.name === "wiki_read" || s.name === "wiki_search",
      ) &&
      !(
        state.provenance.externalApp === true &&
        isExternalPrivateReadDenied(
          "wiki_read",
          state.provenance.externalReadScopes,
        )
      );
    let pinnedWikiPrompt = "";
    if (canLoadPinnedWiki && options.pinnedWiki) {
      try {
        const pinnedPages = await options.pinnedWiki(userId);
        pinnedWikiPrompt = renderPinnedWikiPrompt(pinnedPages, {
          scrub: sanitizers.scrub,
        });
      } catch (e) {
        logger.warn("failed to load pinned wiki pages", {
          runId,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }
    if (pinnedWikiPrompt) state.markTainted(["memory"], { fromConfig: true });

    let apiCtx: { system: string; converse: ConverseFn } | undefined;
    let modelInUse: () => string = () =>
      runtimeBrain ? (runtimeBrain.model ?? "runtime default") : "";

    const delegationHandlers = createDelegationHandlers({
      userId,
      bot: effectiveBot,
      run,
      signal,
      timedOut,
      runtimeMode: runtimeBrain !== undefined,
      allowedDevices: effectiveAllowedDevices,
      unattended,
      helperTurns,
      subagentSteps: limits.subagentSteps,
      toolOutputChars: limits.toolOutputChars,
      specialists,
      enabled: prepared.enabled,
      llmTools: prepared.llmTools,
      state,
      costTracker,
      storage,
      stream,
      logger,
      now,
      pipeline: () => pipeline,
      putStep,
      note,
      foundIn,
      untrustedText: sanitizers.untrustedText,
      untrustedError: sanitizers.untrustedError,
      finish,
      send: chat.send,
      executeLoop: executeTurnLoop,
      getApiContext: () => {
        if (!apiCtx) throw new Error("API conversation context not bound");
        return apiCtx;
      },
    });

    const pipeline = createToolExecutionPipeline({
      userId,
      bot: effectiveBot,
      run,
      state,
      signal,
      storage,
      logger,
      now,
      authorize: (call) => options.authorize(call),
      ...(options.requestPermission
        ? { requestPermission: options.requestPermission }
        : {}),
      access,
      ...(taskId ? { taskId } : {}),
      router: options.router,
      browserHelp: options.browserHelp,
      desktopHelp: options.desktopHelp,
      ...(options.computerUse ? { computerUse: options.computerUse } : {}),
      ...(options.screenPreview
        ? { screenPreview: options.screenPreview }
        : {}),
      ...(options.hasActiveScreenSession
        ? { hasActiveScreenSession: options.hasActiveScreenSession }
        : {}),
      ...(options.attachments ? { attachments: options.attachments } : {}),
      terminalSessions: options.terminalSessions,
      runSudo: options.runSudo,
      sandboxCeiling: options.sandboxCeiling
        ? (deviceId) => options.sandboxCeiling?.(deviceId)
        : undefined,
      modelInUse: () => modelInUse(),
      ceiling,
      allowedDevices: effectiveAllowedDevices,
      directory: prepared.directory,
      ...(prepared.defaultDeviceId
        ? { defaultDeviceId: prepared.defaultDeviceId }
        : {}),
      enabled: prepared.enabled,
      runTools: prepared.runTools,
      deviceToolNames: toolCatalogue.deviceToolNames,
      presetTools: toolCatalogue.presetTools,
      toolOutputChars: limits.toolOutputChars,
      putStep,
      note,
      foundIn,
      untrustedText: sanitizers.untrustedText,
      untrustedError: sanitizers.untrustedError,
      held: sanitizers.held,
      scrub: sanitizers.scrub,
      notFound,
      special: {
        subagent: delegationHandlers.executeSubagent,
        delegate: delegationHandlers.executeDelegation,
        order: delegationHandlers.executeOrder,
      },
    });

    const { tooMany, tooManySubagents } = createTooManyHelpers({
      maxCallsPerTurn: effectiveLimits.maxCallsPerTurn,
      maxSubagentsPerTurn: effectiveLimits.maxSubagentsPerTurn,
      maxSubagentsPerRun: effectiveLimits.maxSubagentsPerRun,
      note,
      pipeline,
    });

    const executeGroupHandoff = (
      args: Record<string, unknown>,
      auditBase: AuditBase,
    ) =>
      handoffs.executeGroupHandoff({
        userId,
        runId,
        handoffDepth,
        stepBudget,
        allowedDevices,
        unattended,
        runtimeMode: runtimeBrain !== undefined,
        peers: prepared.peers,
        state,
        pipeline,
        putStep,
        note,
        args,
        auditBase,
      });

    let stuckNudge = false;
    const watchdog =
      options.progressJudge && !delegation
        ? watchRun({
            judge: options.progressJudge,
            userId,
            bot,
            run,
            note,
            nudges: !runtimeBrain,
            onStuck: () => {
              stuckNudge = true;
            },
          })
        : undefined;
    try {
      if (runtimeBrain) {
        const bots = prepared.enabled.some((s) => s.name === LIST_BOTS_TOOL)
          ? toolCatalogue.roster(userId, bot)
          : [];
        if (bots.some((b) => b.shared)) state.markTainted(["other_user"]);
        if (
          prepared.groupHandoff &&
          prepared.peers.some((p) => p.userId !== userId)
        ) {
          state.markTainted(["other_user"]);
        }
        state.countTurn();
        return await executeRuntime(
          {
            options,
            sanitizers,
            historyLoader,
            restarts,
            hasQueuedHandoff: handoffs.hasQueued,
            maxRunMs: limits.maxRunMs,
            flushMs: limits.flushMs,
            now,
            finish,
          },
          userId,
          effectiveBot,
          runtimeBrain,
          run,
          signal,
          timedOut,
          {
            unattended,
            state,
            ...(delegation ? { delegation } : {}),
            ...(taskContext ? { taskContext } : {}),
            ...(fromProactive ? { proactivePrompt: fromProactive.prompt } : {}),
            specs: prepared.enabled,
            onAddedSpecs: access.onAdded,
            devices: prepared.handles,
            allowedDevices: effectiveAllowedDevices,
            roster: bots,
            devicePrompt: {
              list: prepared.devicePrompt,
              reach: prepared.reach,
            },
            skillsSection: prepared.skillsSection,
            ...(pinnedWikiPrompt ? { pinnedWiki: pinnedWikiPrompt } : {}),
            call: buildHarnessCallBridge({
              userId,
              bot: effectiveBot,
              runId,
              enabled: () => access.enabled(),
              state,
              pipeline,
              maxSubagentsPerTurn: effectiveLimits.maxSubagentsPerTurn,
              maxSubagentsPerRun: effectiveLimits.maxSubagentsPerRun,
              taskContext,
              hasQueuedHandoff: () => handoffs.hasQueued(runId),
              executeGroupHandoff,
              tooManySubagents,
              note,
            }),
          },
        );
      }

      return await executeApiConversation({
        options: !taskContext
          ? options
          : {
              ...options,
              systemPrompt: (ctx) =>
                (options.systemPrompt ?? buildSystemPrompt)({
                  ...ctx,
                  taskContext,
                }),
            },
        limits: effectiveLimits,
        specialists,
        sanitizers,
        userId,
        bot: effectiveBot,
        run,
        signal,
        timedOut,
        unattended,
        stepBudget,
        delegation,
        helperTurns,
        state,
        costTracker,
        pipeline,
        handoffs,
        delegationHandlers,
        bindApiContext: (ctx) => {
          apiCtx = ctx;
        },
        setModelInUse: (getter) => {
          modelInUse = getter;
        },
        tooMany,
        tooManySubagents,
        executeGroupHandoff,
        takeSteering: (msgs) => {
          if (delegation) return Promise.resolve();
          if (stuckNudge) {
            stuckNudge = false;
            msgs.push({ role: "user", content: STUCK_NUDGE });
          }
          return chat.takeSteering({
            userId,
            conversationId,
            runId,
            state,
            foundIn,
            msgs,
          });
        },
        putStep,
        note,
        foundIn,
        finish,
        enabled: prepared.enabled,
        llmTools: prepared.llmTools,
        access,
        ownOnline: prepared.ownOnline,
        devicePrompt: prepared.devicePrompt,
        reach: prepared.reach,
        skillsSection: prepared.skillsSection,
        ...(pinnedWikiPrompt ? { pinnedWiki: pinnedWikiPrompt } : {}),
        groupHandoff: prepared.groupHandoff,
        pastMessages: past.messages,
        now,
      });
    } finally {
      watchdog?.stop();
    }
  }

  return {
    handler: chat.handler,
    send: chat.send,
    cancel: chat.cancel,
    cancelAllFor: chat.cancelAllFor,
    stopConversation: chat.stopConversation,
    stopBot: chat.stopBot,
    get active() {
      return active.size;
    },
    hasActiveRun(conversationId) {
      for (const run of active.values()) {
        if (run.conversationId === conversationId) return true;
      }
      return false;
    },
    activeTaskConversations() {
      const convs = new Set<ConversationId>();
      for (const run of active.values()) {
        if (run.isTask) convs.add(run.conversationId);
      }
      return convs;
    },
    async close() {
      closing = true;
      while (active.size > 0) {
        const pending = [...active.values()];
        for (const run of pending) {
          if (!run.controller.signal.aborted) {
            run.controller.abort(ABORT_REASON_SHUTDOWN);
          }
        }
        await Promise.allSettled(pending.map((r) => r.done));
      }
    },
  };
}
