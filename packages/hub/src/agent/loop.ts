/**
 * Agent loop coordinator (H-05, RF-11).
 * Keeps final answers separate from trace (INV-06), routes every call through
 * `ToolExecutionPipeline` (INV-11), and binds all writes through `stream.commit`.
 */

import {
  type Bot,
  type BotBrain,
  type BotId,
  type BridgeReadScope,
  type ConversationId,
  type ErrorInfo,
  type MessageId,
  normalizeBrain,
  type Run,
  type RunId,
  type TraceStep,
  type TrustSource,
  taskBrainModelRejectionReason,
  type Usage,
  type UserId,
} from "@bokybot/protocol";
import { isExternalPrivateReadDenied } from "../approvals/external-scopes.ts";
import { renderPinnedWikiPrompt } from "../memory/wiki/hot-cache.ts";
import { resolveBrainSwarm } from "../projects/service.ts";
import { DEFAULT_MAX_AUDIO, NO_AUDIO_INPUT } from "../providers/audio.ts";
import { DEFAULT_MAX_IMAGES } from "../providers/images.ts";
import type { LlmMessage } from "../providers/index.ts";
import type { HoldContext } from "../quarantine/index.ts";
import { sleepAbortable } from "../runtimes/stdio-rpc.ts";
import type { ConversationCompaction } from "../storage/index.ts";
import {
  type AudioAttachmentRouting,
  createAudioAttachmentRouting,
  createAudioTranscriptCache,
} from "./attachments.ts";
import { storeCompactionBoundary } from "./boundary.ts";
import {
  containsUntrustedFence,
  generateCompactionSummary,
  SUMMARY_TIMEOUT_MS,
} from "./compaction.ts";
import {
  DEFAULT_TOOL_OUTPUT_CHARS,
  formatCompactedSummaryPrefix,
} from "./context.ts";
import { createCostAccounting } from "./cost/tracker.ts";
import {
  type AuditBase,
  createToolExecutionPipeline,
} from "./dispatch/pipeline.ts";
import { TurnState } from "./dispatch/turn-state.ts";
import {
  applyBrainOverride,
  brainDisplayLabel,
  buildRecoveryContinuationPrompt,
  classifyRunError,
  detectRunBloatSignals,
  effectivePrimaryBrain,
  IN_RUN_RECOVERY_DELAY_MS,
  isQuotaError,
  sameBotBrain,
} from "./error-recovery.ts";
import { DEFAULT_MAX_HANDOFFS } from "./handoff.ts";
import { harnessOf, waitForRuntimeLimit } from "./harness/helpers.ts";
import { buildHarnessCallBridge, executeRuntime } from "./harness/runner.ts";
import { LIST_BOTS_TOOL } from "./list-bots.ts";
import { buildSystemPrompt } from "./prompt.ts";
import {
  emailDescended,
  isRoutineOriginatedRun,
  recordRunTaintProvenance,
} from "./provenance.ts";
import { createQuotaNoticePoster } from "./quota-notice.ts";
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
import {
  createHistoryLoader,
  type HistoryMessageAnchor,
  trimAudio,
  trimImages,
} from "./runs/history.ts";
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
  DEFAULT_TASK_MAX_STEPS,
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
  createDeterministicWatchdogState,
  DEFAULT_PROGRESS_CHECK_MS,
  evaluateDeterministicProgress,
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

function addUsage(target: Usage, extra: Usage | undefined): Usage {
  if (!extra) return target;
  target.inputTokens += extra.inputTokens;
  target.outputTokens += extra.outputTokens;
  if (extra.cachedInputTokens) {
    target.cachedInputTokens =
      (target.cachedInputTokens ?? 0) + extra.cachedInputTokens;
  }
  if (extra.computerUse) {
    if (target.computerUse) {
      target.computerUse = {
        model: extra.computerUse.model || target.computerUse.model,
        calls: target.computerUse.calls + extra.computerUse.calls,
        inputTokens:
          target.computerUse.inputTokens + extra.computerUse.inputTokens,
        outputTokens:
          target.computerUse.outputTokens + extra.computerUse.outputTokens,
        ...(target.computerUse.cachedInputTokens != null ||
        extra.computerUse.cachedInputTokens != null
          ? {
              cachedInputTokens:
                (target.computerUse.cachedInputTokens ?? 0) +
                (extra.computerUse.cachedInputTokens ?? 0),
            }
          : {}),
        ...(target.computerUse.costUsd != null ||
        extra.computerUse.costUsd != null
          ? {
              costUsd:
                (target.computerUse.costUsd ?? 0) +
                (extra.computerUse.costUsd ?? 0),
            }
          : {}),
      };
    } else {
      target.computerUse = { ...extra.computerUse };
    }
  }
  return target;
}

function summarizeRunStepsForRecovery(
  steps: readonly TraceStep[],
  scrub: (text: string) => string = (t) => t,
): string[] {
  const out: string[] = [];
  for (const s of steps) {
    if (s.kind === "tool_call") {
      let argSummary = "";
      try {
        const raw = scrub(JSON.stringify(s.args));
        argSummary = raw.length > 100 ? `${raw.slice(0, 100)}…` : raw;
      } catch {
        argSummary = "";
      }
      out.push(
        argSummary && argSummary !== "{}"
          ? `Called ${s.tool}(${argSummary})`
          : `Called ${s.tool}`,
      );
    } else if (s.kind === "tool_result") {
      out.push(
        s.status === "ok"
          ? "Tool succeeded"
          : `Tool ${s.status}${s.error?.code ? ` (${s.error.code})` : ""}`,
      );
    }
  }
  return out.slice(-12);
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
    toolOutputChars: limits.toolOutputChars,
    held: sanitizers.held,
    scrub: sanitizers.scrub,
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

  const quotaNotice =
    options.quotaNotice ??
    createQuotaNoticePoster({
      storage,
      stream,
      logger,
      now,
    });

  function pickReadyBackupBrain(
    userId: UserId,
    bot: Bot,
    currentBrain: BotBrain | undefined,
    initialTried?: readonly BotBrain[],
  ): BotBrain | null {
    if (!options.resolveBackupBrain) return null;
    const tried: BotBrain[] = [...(initialTried ?? [])];
    if (currentBrain && !tried.some((b) => sameBotBrain(b, currentBrain))) {
      tried.push(currentBrain);
    }
    for (let i = 0; i < 4; i++) {
      const candidate = options.resolveBackupBrain(
        userId,
        bot,
        currentBrain,
        tried,
      );
      if (!candidate) return null;
      const norm = normalizeBrain(candidate);
      if (tried.some((b) => sameBotBrain(b, norm))) return null;
      tried.push(norm);
      if (norm.kind === "harness") {
        const heldUntil = options.runtimes?.limits?.until(
          norm.runtimeId,
          norm.accountId,
        );
        if (heldUntil !== undefined) continue;
        return norm;
      }
      if (norm.kind === "api") {
        const apiUsable =
          !options.providerForBrain ||
          options.providerForBrain(bot, userId, norm) !== null;
        if (!apiUsable) continue;
        return norm;
      }
    }
    return null;
  }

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
      const preConvTask = options.taskForConversation?.(
        userId,
        run.conversationId,
      );
      const preCandidate =
        fromTask?.brainOverride ??
        (run.trigger !== "user" ? preConvTask?.activeBackupBrain : undefined) ??
        preConvTask?.brainOverride;
      const startOverride =
        fromTask?.brainOverride ??
        (preCandidate &&
        (!options.validateTaskBrainOverride ||
          options.validateTaskBrainOverride(userId, bot, preCandidate).ok)
          ? preCandidate
          : undefined);
      const effectiveStartBot = startOverride
        ? applyBrainOverride(bot, startOverride)
        : bot;
      const startHarness = harnessOf(effectiveStartBot);
      const startHeldUntil = startHarness
        ? options.runtimes?.limits?.until(
            startHarness.runtimeId,
            startHarness.accountId,
          )
        : undefined;
      const preemptiveBackup =
        startHarness && startHeldUntil !== undefined
          ? pickReadyBackupBrain(userId, bot, startHarness)
          : null;
      const startTaskId = fromTask?.taskId ?? preConvTask?.id;
      if (startHarness && startHeldUntil !== undefined) {
        if (preemptiveBackup) {
          quotaNotice.post({
            userId,
            conversationId: run.conversationId,
            bot,
            kind: "failover",
            primaryBrain: startHarness,
            backupBrain: preemptiveBackup,
            resetsAt: startHeldUntil,
          });
          if (startTaskId) {
            options.onTaskQuotaNotice?.({
              userId,
              taskId: startTaskId,
              bot,
              kind: "failover",
              primaryBrain: startHarness,
              backupBrain: preemptiveBackup,
              resetsAt: startHeldUntil,
            });
          }
        } else {
          quotaNotice.post({
            userId,
            conversationId: run.conversationId,
            bot,
            kind: "queued",
            primaryBrain: startHarness,
            resetsAt: startHeldUntil,
          });
          if (startTaskId) {
            options.onTaskQuotaNotice?.({
              userId,
              taskId: startTaskId,
              bot,
              kind: "queued",
              primaryBrain: startHarness,
              resetsAt: startHeldUntil,
            });
          }
        }
      }
      const heldRun = preemptiveBackup
        ? run
        : await waitForRuntimeLimit({
            storage,
            stream,
            limits: options.runtimes?.limits,
            userId,
            bot: effectiveStartBot,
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
        preemptiveBackup ?? undefined,
      );
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      // Ensure subagents/children never outlive their parent run (H-40).
      controller.abort();
      automatedRuns.delete(run.id);
      externalRuns.delete(run.id);
    }
  }

  async function compactConversation(
    userId: UserId,
    conversationId: ConversationId,
  ) {
    const conversation = storage.conversations.get(userId, conversationId);
    if (!conversation) throw notFound();
    const bot = storage.bots.getVisible(userId, conversation.botId);
    if (!bot) throw notFound();
    if (harnessOf(bot)) {
      return {
        compacted: false,
        reason: "harness_managed" as const,
        message:
          "This bot uses a harness brain that manages its own compaction.",
      };
    }
    const resolved = options.provider(bot, userId);
    if (!resolved) {
      return {
        compacted: false,
        reason: "no_model" as const,
        message: "This bot has no API model configured.",
      };
    }
    const loaded = await historyLoader.loadHistory(
      userId,
      conversationId,
      undefined,
      undefined,
      bot.id,
    );
    const hasCompletedTurn = loaded.messages.some(
      (m) => m.role === "assistant",
    );
    let latestAnchor: HistoryMessageAnchor | undefined;
    const uniqueIds = new Set<string>();
    for (const a of loaded.anchors ?? []) {
      if (!a) continue;
      uniqueIds.add(a.messageId);
      if (!latestAnchor || a.rowId > latestAnchor.rowId) {
        latestAnchor = a;
      }
    }
    const prevRowId = loaded.activeCompaction?.upToRowId ?? 0;
    if (
      !hasCompletedTurn ||
      !latestAnchor ||
      latestAnchor.rowId <= prevRowId ||
      loaded.messages.length === 0
    ) {
      return {
        compacted: false,
        reason: "nothing_to_compact" as const,
        message: "Nothing to compact yet.",
      };
    }

    const controller = new AbortController();
    const outcome = await generateCompactionSummary({
      model: resolved,
      dropped: loaded.messages,
      previousSummary: loaded.activeCompaction?.summaryText,
      enforceShrink: false,
      timeoutMs: options.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS,
      signal: controller.signal,
      scrub: sanitizers.scrub,
      held: (text) =>
        sanitizers.held(text, {
          ownerId: userId,
          botId: bot.id,
          conversationId,
          source: { kind: "message" },
          exposed: true,
        }),
    });
    if (!outcome.ok) {
      return {
        compacted: false,
        reason: "failed" as const,
        message:
          "Could not compact right now; your conversation was left unchanged.",
      };
    }

    const taintSet = new Set<TrustSource>([
      ...(loaded.activeCompaction?.taintSources ?? []),
      ...loaded.taint,
    ]);
    if (containsUntrustedFence(loaded.messages) && taintSet.size === 0) {
      taintSet.add("model");
    }
    const isTainted =
      Boolean(loaded.activeCompaction?.tainted) || taintSet.size > 0;
    storage.compactions?.put(userId, {
      conversationId,
      summaryText: outcome.summary,
      upToMessageId: latestAnchor.messageId,
      upToRowId: latestAnchor.rowId,
      compactedCount:
        (loaded.activeCompaction?.compactedCount ?? 0) + uniqueIds.size,
      tainted: isTainted,
      taintSources: [...taintSet],
      model: outcome.model,
    });
    stream.commit((emit) => {
      storeCompactionBoundary({
        storage,
        emit,
        userId,
        conversationId,
        at: now(),
      });
    });
    return {
      compacted: true,
      reason: "compacted" as const,
      compactedMessages: uniqueIds.size,
      message: "Compacted earlier context into a summary.",
    };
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
    compactConversation,
    executeChatRun,
  });

  function watchRun(o: {
    judge?: ProgressJudge | undefined;
    userId: UserId;
    bot: Bot;
    run: Run;
    note: (level: "info" | "warn" | "error", text: string) => unknown;
    nudges: boolean;
    onStuck: (prompt?: string) => void;
  }) {
    const startedAt = now();
    const request = o.run.triggerMessageId
      ? (storage.messages.get(o.userId, o.run.triggerMessageId)?.text ?? "")
      : "";
    let detState = createDeterministicWatchdogState(startedAt);
    return startRunWatchdog({
      everyMs: options.progressCheckMs ?? DEFAULT_PROGRESS_CHECK_MS,
      check: async (signal) => {
        if (storage.runs.get(o.userId, o.run.id)?.waiting !== undefined) {
          return { kind: "progress", source: "deterministic" };
        }
        const steps = storage.traceSteps.listForRun(o.userId, o.run.id);
        const evaluated = evaluateDeterministicProgress({
          steps,
          startedAt,
          now: now(),
          state: detState,
          supportsNudge: o.nudges,
          ...(options.progressStallMs !== undefined
            ? { stallMs: options.progressStallMs }
            : {}),
          ...(options.progressNudgeCooldownMs !== undefined
            ? { nudgeCooldownMs: options.progressNudgeCooldownMs }
            : {}),
          ...(options.progressMaxStaticNudges !== undefined
            ? { maxStaticNudges: options.progressMaxStaticNudges }
            : {}),
        });
        detState = evaluated.state;
        if (evaluated.decision === "healthy") {
          return { kind: "progress", source: "deterministic" };
        }
        if (evaluated.decision === "nudge") {
          return {
            kind: "nudge",
            reason: evaluated.reason,
            nudgeNumber: evaluated.nudgeNumber,
            maxNudges: evaluated.maxNudges,
            prompt: evaluated.prompt,
          };
        }
        if (!o.judge) {
          return {
            kind: "stuck",
            reason: evaluated.reason,
            source: "deterministic",
          };
        }
        return o.judge({
          userId: o.userId,
          runId: o.run.id,
          bot: o.bot,
          request,
          elapsedMs: now() - startedAt,
          steps,
          now: now(),
          signal,
        });
      },
      onVerdict: (verdict) => {
        if (verdict.kind === "progress" && verdict.source === "deterministic") {
          return;
        }
        const after = `Progress check after ${formatMinutes(now() - startedAt)}`;
        if (verdict.kind === "progress") {
          o.note("info", `${after}: still getting somewhere.`);
        } else if (verdict.kind === "nudge") {
          o.note(
            "warn",
            `${after}: automated static nudge ${verdict.nudgeNumber}/${verdict.maxNudges} (${verdict.reason}).`,
          );
          o.onStuck(verdict.prompt);
        } else if (verdict.kind === "stuck") {
          o.note(
            "warn",
            `${after}: this run looks stuck${verdict.reason ? ` (${verdict.reason})` : ""}. It keeps going${o.nudges ? " and the bot was asked to change approach" : ""}; press Stop to end it.`,
          );
          o.onStuck(STUCK_NUDGE);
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
    preemptiveBackup?: BotBrain,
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
    const fromRoutine = isRoutineOriginatedRun(storage.runs, userId, run);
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
        recordRunTaintProvenance(runId, {
          origin: state.taintOrigin,
          sources,
          tainted: state.tainted,
          externalTaint: state.externalTaint,
          active: true,
        });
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
    if (state.tainted) {
      recordRunTaintProvenance(runId, {
        origin: state.taintOrigin,
        sources: state.taintSources,
        tainted: state.tainted,
        externalTaint: state.externalTaint,
        active: true,
      });
    }

    const convTask = !delegation
      ? (options.taskForConversation?.(userId, conversationId) ?? undefined)
      : undefined;
    try {
      const enqueuedAt =
        run.trigger === "task"
          ? (fromTask?.queuedAt ?? convTask?.queuedAt)
          : run.triggerMessageId
            ? storage.messages.get(userId, run.triggerMessageId)?.createdAt
            : undefined;
      const queueWaitMs =
        enqueuedAt !== undefined ? Math.max(0, run.startedAt - enqueuedAt) : 0;
      storage.telemetry?.recordRunStart({
        runId,
        userId,
        botId: bot.id,
        conversationId,
        trigger: run.trigger,
        queueWaitMs,
        status: run.status,
        startedAt: run.startedAt,
      });
    } catch {
      // Best-effort run timing telemetry.
    }
    let directTaskBrain: BotBrain | undefined;
    if (!fromTask?.brainOverride && convTask) {
      const candidate =
        (run.trigger !== "user" ? convTask.activeBackupBrain : undefined) ??
        convTask.brainOverride;
      if (candidate) {
        const norm = normalizeBrain(candidate);
        if (norm.model !== undefined) {
          const reject = taskBrainModelRejectionReason(norm.model);
          if (reject) {
            return finish(userId, runId, "failed", {
              code: "invalid_brain_override",
              message: `Task brain override is invalid: ${reject}`,
            });
          }
        }
        const botPrimary = effectivePrimaryBrain(
          bot,
          options.resolvePresetBrain,
        );
        if (
          norm.kind === "harness" &&
          (botPrimary === undefined ||
            normalizeBrain(botPrimary).kind !== "harness")
        ) {
          return finish(userId, runId, "failed", {
            code: "invalid_brain_override",
            message:
              "Task brain override cannot escalate an API bot to a harness runtime brain",
          });
        }
        if (options.validateTaskBrainOverride) {
          const checked = options.validateTaskBrainOverride(userId, bot, norm);
          if (!checked.ok) {
            return finish(userId, runId, "failed", {
              code: "invalid_brain_override",
              message: checked.error,
            });
          }
          directTaskBrain = checked.brain;
        } else {
          directTaskBrain = norm;
        }
      }
    }
    const effectiveTaskBrainOverride =
      preemptiveBackup ?? fromTask?.brainOverride ?? directTaskBrain;
    const initialBot = effectiveTaskBrainOverride
      ? applyBrainOverride(bot, effectiveTaskBrainOverride)
      : bot;
    const taskId = delegation ? undefined : (fromTask?.taskId ?? convTask?.id);
    const taskContext: TaskExecutionContext | undefined = taskId
      ? {
          taskId,
          allowSwarm: resolveBrainSwarm(storage, initialBot),
          ...(fromTask?.isCoordinator ? { isCoordinator: true } : {}),
        }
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
    const baseStepBudget =
      taskContext && options.maxSteps === undefined
        ? DEFAULT_TASK_MAX_STEPS
        : limits.maxSteps;
    const stepBudget = fromHandoff
      ? Math.min(baseStepBudget, Math.max(1, fromHandoff.remainingTurns))
      : baseStepBudget;

    const localTranscriptCache = createAudioTranscriptCache(32);
    const buildAudioRouting = (
      attemptBot: Bot,
      capability: AudioAttachmentRouting["capability"],
    ): AudioAttachmentRouting =>
      createAudioAttachmentRouting({
        bot: attemptBot,
        capability,
        transcribeAudio: options.transcribeAudio,
        cachedAudioTranscript: options.cachedAudioTranscript,
        isInlinedAudioTranscript: options.isInlinedAudioTranscript,
        localCache: localTranscriptCache,
        signal,
      });

    const steeredEntries: {
      messageId: MessageId;
      taintSources?: readonly TrustSource[];
    }[] = [];

    const prepareApiHistory = async (
      attemptBot: Bot,
      audioRouting: AudioAttachmentRouting,
    ): Promise<{
      messages: LlmMessage[];
      anchors: Array<HistoryMessageAnchor | undefined>;
      activeCompaction?: ConversationCompaction | undefined;
      historyTaint: TrustSource[];
    }> => {
      const loaded = delegation
        ? {
            messages: [
              { role: "user", content: delegation.task } as LlmMessage,
            ],
            taint: [...delegation.taint],
            anchors: [undefined] as Array<HistoryMessageAnchor | undefined>,
            activeCompaction: undefined as ConversationCompaction | undefined,
          }
        : await historyLoader.loadHistory(
            userId,
            conversationId,
            run.triggerMessageId,
            undefined,
            attemptBot.id,
            audioRouting,
          );
      const anchors: Array<HistoryMessageAnchor | undefined> = [
        ...(loaded.anchors ?? loaded.messages.map(() => undefined)),
      ];
      state.markTainted(loaded.taint);
      if (!delegation && run.triggerMessageId) {
        const trigger = storage.messages.get(userId, run.triggerMessageId);
        if (
          trigger?.role === "user" &&
          (trigger.attachments?.length ?? 0) > 0
        ) {
          const rendered = await historyLoader.renderModelUserTurn(
            userId,
            trigger,
            foundIn({ kind: "message" }),
            audioRouting,
          );
          state.markTainted(rendered.taint);
          const index = loaded.messages.findLastIndex((m) => m.role === "user");
          if (index >= 0) {
            loaded.messages[index] = {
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
              ...(rendered.audio.length > 0
                ? {
                    audio: rendered.audio.map((clip) => ({
                      mediaType: clip.mediaType,
                      data: clip.bytes,
                    })),
                  }
                : {}),
            };
          }
        }
      }
      if (!delegation && fromProactive) {
        loaded.messages.push({ role: "user", content: fromProactive.prompt });
        anchors.push(undefined);
      }
      // Re-render any messages steered during an earlier attempt using this attempt's audio capability
      // so failover to a non-audio Backup Brain never forwards raw audio bytes.
      for (const entry of steeredEntries) {
        const steeredMessage = storage.messages.get(userId, entry.messageId);
        if (steeredMessage?.role !== "user") continue;
        const rendered = await historyLoader.renderModelUserTurn(
          userId,
          steeredMessage,
          foundIn({ kind: "message" }),
          audioRouting,
        );
        state.markTainted([...rendered.taint, ...(entry.taintSources ?? [])]);
        loaded.messages.push({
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
          ...(rendered.audio.length > 0
            ? {
                audio: rendered.audio.map((clip) => ({
                  mediaType: clip.mediaType,
                  data: clip.bytes,
                })),
              }
            : {}),
        });
        const steerRowId = storage.messages
          .rowIdsFor?.(userId, conversationId, [steeredMessage.id])
          .get(steeredMessage.id);
        anchors.push(
          steerRowId !== undefined
            ? { messageId: steeredMessage.id, rowId: steerRowId }
            : undefined,
        );
      }
      trimImages(loaded.messages, DEFAULT_MAX_IMAGES);
      trimAudio(loaded.messages, DEFAULT_MAX_AUDIO);
      // Inject persisted compaction summary prefix AFTER trigger/attachment rendering so it
      // is never overwritten and stays byte-for-byte identical across turns for KV prompt caching.
      if (
        !delegation &&
        loaded.activeCompaction &&
        loaded.messages[0]?.role === "user"
      ) {
        const firstMsg = loaded.messages[0];
        loaded.messages[0] = {
          ...firstMsg,
          content: `${formatCompactedSummaryPrefix(loaded.activeCompaction.summaryText)}\n\n${firstMsg.content}`,
        };
      }
      return {
        messages: loaded.messages,
        anchors,
        ...(loaded.activeCompaction
          ? { activeCompaction: loaded.activeCompaction }
          : {}),
        historyTaint: loaded.taint,
      };
    };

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

    if (delegation) state.markTainted(delegation.taint);
    // S3: a run on someone else's shared bot is always externally tainted, so it can never
    // auto-allow a tainted call or touch pinned wiki pages.
    if (bot.userId !== userId) state.markTainted(["other_user", "shared_bot"]);

    const accumulatedUsage: Usage = { inputTokens: 0, outputTokens: 0 };

    type AttemptResult =
      | { kind: "done"; run: Run }
      | { kind: "failed"; error: ErrorInfo; usage?: Usage | undefined };

    const executeAttempt = async (
      attemptBot: Bot,
      opts: {
        brainOverride?: BotBrain | undefined;
        resetSession?: boolean | undefined;
        continuationPrompt?: string | undefined;
        captureFailure: boolean;
      },
    ): Promise<AttemptResult> => {
      const runtimeBrain = harnessOf(attemptBot);
      // Fresh per-attempt costTracker prevents double-counting usage across retries/failover (Carbon C4).
      const costTracker = cost.createRunTracker(
        userId,
        conversationId,
        delegation?.spend,
      );
      const access = createRunAccess({
        options,
        tools: toolCatalogue,
        userId,
        bot: attemptBot,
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

      if (prepared.skillsUntrusted) state.markTainted(["skill"]);
      if (prepared.mcpOffered) state.markTainted(["mcp"]);

      const canLoadPinnedWiki =
        options.pinnedWiki !== undefined &&
        attemptBot.userId === userId &&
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

      let capturedFailure:
        | { error: ErrorInfo; usage?: Usage | undefined }
        | undefined;
      const attemptFinish: typeof finish = (
        u,
        id,
        status,
        error,
        usage,
        answer,
        sessionTokens,
        priced,
      ) => {
        if (
          opts.captureFailure &&
          id === runId &&
          status === "failed" &&
          error
        ) {
          capturedFailure = { error, usage };
          return storage.runs.get(u, id) ?? run;
        }
        const hasPriorUsage =
          accumulatedUsage.inputTokens > 0 ||
          accumulatedUsage.outputTokens > 0 ||
          accumulatedUsage.computerUse !== undefined;
        const mergedUsage =
          id !== runId || !hasPriorUsage
            ? usage
            : usage
              ? addUsage(
                  {
                    ...accumulatedUsage,
                    ...(accumulatedUsage.computerUse
                      ? { computerUse: { ...accumulatedUsage.computerUse } }
                      : {}),
                  },
                  usage,
                )
              : {
                  ...accumulatedUsage,
                  ...(accumulatedUsage.computerUse
                    ? { computerUse: { ...accumulatedUsage.computerUse } }
                    : {}),
                };
        return finish(
          u,
          id,
          status,
          error,
          mergedUsage,
          answer,
          sessionTokens,
          priced,
        );
      };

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
        finish: attemptFinish,
        send: chat.send,
        executeLoop: executeTurnLoop,
        getApiContext: () => {
          if (!apiCtx) throw new Error("API conversation context not bound");
          return apiCtx;
        },
      });

      let toolProgressHandler: (() => void) | undefined;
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
        onToolProgress: () => {
          toolProgressHandler?.();
        },
        router: options.router,
        browserHelp: options.browserHelp,
        desktopHelp: options.desktopHelp,
        ...(options.resolveSandboxHost
          ? { resolveSandboxHost: options.resolveSandboxHost }
          : {}),
        ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
        ...(options.registerSandboxDesktop
          ? { registerSandboxDesktop: options.registerSandboxDesktop }
          : {}),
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

      let stuckNudgePrompt: string | null = null;
      const watchdog =
        (options.progressJudge || options.progressCheckMs !== undefined) &&
        !delegation
          ? watchRun({
              judge: options.progressJudge,
              userId,
              bot: attemptBot,
              run,
              note,
              nudges: !runtimeBrain,
              onStuck: (prompt) => {
                stuckNudgePrompt = prompt ?? STUCK_NUDGE;
              },
            })
          : undefined;
      try {
        let finished: Run;
        if (runtimeBrain) {
          const bots = prepared.enabled.some((s) => s.name === LIST_BOTS_TOOL)
            ? toolCatalogue.roster(userId, attemptBot)
            : [];
          if (bots.some((b) => b.shared)) state.markTainted(["other_user"]);
          if (
            prepared.groupHandoff &&
            prepared.peers.some((p) => p.userId !== userId)
          ) {
            state.markTainted(["other_user"]);
          }
          state.countTurn();
          finished = await executeRuntime(
            {
              options,
              sanitizers,
              historyLoader,
              restarts,
              hasQueuedHandoff: handoffs.hasQueued,
              onToolProgressRegister: (fn) => {
                toolProgressHandler = fn;
              },
              maxRunMs: limits.maxRunMs,
              flushMs: limits.flushMs,
              now,
              finish: attemptFinish,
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
              ...(!taskContext &&
              prepared.enabled.some((s) => s.name === "task_spawn") &&
              options.taskBrainsPrompt
                ? {
                    taskBrains: options.taskBrainsPrompt(userId, effectiveBot),
                  }
                : {}),
              ...(fromProactive
                ? { proactivePrompt: fromProactive.prompt }
                : {}),
              ...(opts.resetSession ? { resetSession: true } : {}),
              ...(opts.continuationPrompt
                ? { continuationPrompt: opts.continuationPrompt }
                : {}),
              specs: prepared.enabled,
              onAddedSpecs: access.onAdded,
              devices: prepared.handles,
              allowedDevices: effectiveAllowedDevices,
              roster: bots,
              devicePrompt: {
                list: prepared.devicePrompt,
                reach: prepared.reach,
              },
              sandboxAvailable: prepared.sandboxAvailable,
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
        } else {
          const apiOverride =
            opts.brainOverride?.kind === "api"
              ? (options.providerForBrain?.(
                  effectiveBot,
                  userId,
                  opts.brainOverride,
                ) ?? undefined)
              : undefined;
          if (opts.brainOverride?.kind === "api" && !apiOverride) {
            finished = attemptFinish(userId, runId, "failed", {
              code: "no_model",
              message: "The task's overridden API brain is no longer available",
            });
          } else {
            const audioCap = options.resolveAudioCapability
              ? await options.resolveAudioCapability(
                  userId,
                  effectiveBot,
                  opts.brainOverride,
                )
              : ((apiOverride ?? options.provider(effectiveBot, userId))
                  ?.audioInput ?? NO_AUDIO_INPUT);
            const audioRouting = buildAudioRouting(effectiveBot, audioCap);
            const apiHistory = await prepareApiHistory(
              effectiveBot,
              audioRouting,
            );
            const taskBrainsForPrompt =
              !taskContext &&
              prepared.enabled.some((s) => s.name === "task_spawn") &&
              options.taskBrainsPrompt
                ? options.taskBrainsPrompt(userId, effectiveBot)
                : "";
            finished = await executeApiConversation({
              options:
                !taskContext && !taskBrainsForPrompt
                  ? options
                  : {
                      ...options,
                      systemPrompt: (ctx) =>
                        (options.systemPrompt ?? buildSystemPrompt)({
                          ...ctx,
                          ...(taskContext ? { taskContext } : {}),
                          ...(taskBrainsForPrompt
                            ? { taskBrains: taskBrainsForPrompt }
                            : {}),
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
              isTask: Boolean(taskContext),
              isHandoff: Boolean(fromHandoff),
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
              takeSteering: async (msgs) => {
                if (delegation) return;
                if (stuckNudgePrompt) {
                  const nudgeText = stuckNudgePrompt;
                  stuckNudgePrompt = null;
                  msgs.push({ role: "user", content: nudgeText });
                }
                await chat.takeSteering({
                  userId,
                  conversationId,
                  runId,
                  state,
                  foundIn,
                  msgs,
                  audioRouting,
                  onSteered: (entry) => {
                    steeredEntries.push(entry);
                  },
                });
              },
              putStep,
              note,
              foundIn,
              finish: attemptFinish,
              enabled: prepared.enabled,
              llmTools: prepared.llmTools,
              access,
              ownOnline: prepared.ownOnline,
              devicePrompt: prepared.devicePrompt,
              sandboxAvailable: prepared.sandboxAvailable,
              reach: prepared.reach,
              skillsSection: prepared.skillsSection,
              ...(pinnedWikiPrompt ? { pinnedWiki: pinnedWikiPrompt } : {}),
              groupHandoff: prepared.groupHandoff,
              pastMessages: apiHistory.messages,
              pastMessageAnchors: apiHistory.anchors,
              ...(apiHistory.activeCompaction
                ? { activeCompaction: apiHistory.activeCompaction }
                : {}),
              historyTaint: apiHistory.historyTaint,
              ...(apiOverride ? { modelOverride: apiOverride } : {}),
              ...(opts.continuationPrompt
                ? { continuationPrompt: opts.continuationPrompt }
                : {}),
              now,
            });
          }
        }
        if (capturedFailure) {
          return {
            kind: "failed",
            error: capturedFailure.error,
            usage: capturedFailure.usage,
          };
        }
        return { kind: "done", run: finished };
      } finally {
        watchdog?.stop();
      }
    };

    // Background tasks handle durable backoff recovery & failover via ProjectService;
    // delegations are bounded sub-runs managed by their parent run.
    if (taskContext || delegation) {
      if (preemptiveBackup) {
        note(
          "warn",
          `Primary brain is rate-limited; using backup brain: ${brainDisplayLabel(preemptiveBackup)}.`,
        );
      }
      const res = await executeAttempt(initialBot, {
        brainOverride: effectiveTaskBrainOverride,
        resetSession: fromTask?.resetRuntimeSession,
        captureFailure: false,
      });
      if (res.kind === "done") return res.run;
      return finish(userId, runId, "failed", res.error, res.usage);
    }

    // Interactive / non-task runs: bounded in-run self-healing retry (max 1) + automatic Backup Brain failover (max 1).
    let currentBot = preemptiveBackup
      ? applyBrainOverride(bot, preemptiveBackup)
      : initialBot;
    let currentBrainOverride: BotBrain | undefined = preemptiveBackup;
    const primaryBrain = effectivePrimaryBrain(bot, options.resolvePresetBrain);
    let currentBrain =
      preemptiveBackup ??
      effectivePrimaryBrain(currentBot, options.resolvePresetBrain);
    const triedBrains: BotBrain[] =
      preemptiveBackup && primaryBrain ? [primaryBrain] : [];
    let primaryRetries = 0;
    let usedBackup = Boolean(preemptiveBackup);
    let inRunBackupSwitched = false;
    let resetSession = false;
    let continuationPrompt: string | undefined;

    if (preemptiveBackup) {
      note(
        "warn",
        `Primary brain is rate-limited; using backup brain: ${brainDisplayLabel(preemptiveBackup)}.`,
      );
    }

    for (;;) {
      const res = await executeAttempt(currentBot, {
        brainOverride: currentBrainOverride,
        resetSession,
        continuationPrompt,
        captureFailure: true,
      });
      if (res.kind === "done") return res.run;

      addUsage(accumulatedUsage, res.usage);
      if (signal.aborted) {
        return timedOut()
          ? finish(
              userId,
              runId,
              "failed",
              {
                code: "timeout",
                message: `the run took longer than ${limits.maxRunMs} ms`,
              },
              accumulatedUsage,
            )
          : finish(userId, runId, "cancelled", undefined, accumulatedUsage);
      }

      const steps = storage.traceSteps.listForRun(userId, runId);
      const bloat = detectRunBloatSignals({ usage: accumulatedUsage }, steps);
      const classification = classifyRunError({
        status: "failed",
        error: res.error,
        stepCount: bloat.stepCount,
        inputTokens: bloat.inputTokens,
        hadImageRead: bloat.hadImageRead,
        attempt: primaryRetries,
      });

      if (classification.category === "non_retryable") {
        return finish(userId, runId, "failed", res.error, accumulatedUsage);
      }

      const recentSteps = summarizeRunStepsForRecovery(steps, sanitizers.scrub);

      const canRetryInRun =
        classification.category === "session_poisoned" ||
        (classification.category === "transient" && bloat.stepCount > 0);

      if (
        !usedBackup &&
        !classification.immediateBackupFailover &&
        canRetryInRun &&
        primaryRetries < 1
      ) {
        primaryRetries += 1;
        resetSession = classification.shouldResetSession;
        note(
          "warn",
          `Auto-retrying after ${classification.reason}${resetSession ? " (starting fresh session)" : ""}.`,
        );
        const delayMs =
          options.inRunRecoveryDelayMs ?? IN_RUN_RECOVERY_DELAY_MS;
        if (delayMs > 0) {
          const ok = await sleepAbortable(delayMs, signal);
          if (!ok || signal.aborted) {
            return timedOut()
              ? finish(
                  userId,
                  runId,
                  "failed",
                  {
                    code: "timeout",
                    message: `the run took longer than ${limits.maxRunMs} ms`,
                  },
                  accumulatedUsage,
                )
              : finish(userId, runId, "cancelled", undefined, accumulatedUsage);
          }
        }
        continuationPrompt = buildRecoveryContinuationPrompt({
          errorReason: classification.reason,
          sessionReset: resetSession,
          recentSteps,
          isTask: false,
        });
        continue;
      }

      const quotaHit =
        classification.isQuota === true || isQuotaError(res.error);
      const currentResetsAt =
        currentBrain?.kind === "harness"
          ? options.runtimes?.limits?.until(
              currentBrain.runtimeId,
              currentBrain.accountId,
            )
          : undefined;

      const canSwitchBackup =
        !usedBackup ||
        (Boolean(preemptiveBackup) &&
          !inRunBackupSwitched &&
          classification.immediateBackupFailover);
      if (canSwitchBackup && options.resolveBackupBrain) {
        if (currentBrain) triedBrains.push(currentBrain);
        const backup = pickReadyBackupBrain(
          userId,
          bot,
          currentBrain,
          triedBrains,
        );
        if (backup) {
          const failedBrain = currentBrain;
          usedBackup = true;
          inRunBackupSwitched = true;
          resetSession = true;
          currentBrainOverride = backup;
          currentBot = applyBrainOverride(bot, backup);
          currentBrain = backup;
          note(
            "warn",
            `Primary brain failed (${classification.reason}); switching to backup brain: ${brainDisplayLabel(backup)}.`,
          );
          if (quotaHit) {
            quotaNotice.post({
              userId,
              conversationId,
              bot,
              kind: "failover",
              primaryBrain: failedBrain,
              backupBrain: backup,
              resetsAt: currentResetsAt,
              errorMessage: res.error.message,
            });
          }
          continuationPrompt = buildRecoveryContinuationPrompt({
            errorReason: classification.reason,
            sessionReset: true,
            switchedToBackup: backup,
            recentSteps,
            isTask: false,
          });
          continue;
        }
      }

      if (quotaHit) {
        quotaNotice.post({
          userId,
          conversationId,
          bot,
          kind: "failed",
          primaryBrain: currentBrain,
          resetsAt: currentResetsAt,
          errorMessage: res.error.message,
          subject: "request",
        });
      }

      return finish(userId, runId, "failed", res.error, accumulatedUsage);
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
