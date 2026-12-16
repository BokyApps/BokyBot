/**
 * The agent loop (H-05, RF-11): thin coordinator wiring run-origin strategies (`./runs/`),
 * managed runtime harnesses (`./harness/`), cost & budget tracking (`./cost/`), and the
 * single authorized tool dispatch boundary (`./dispatch/`).
 *
 *   const agent = createAgentLoop({ storage, stream, router: nodes.router,
 *     devices: (u) => nodes.deviceDirectory(u), provider, tools, authorize, logger });
 *   startHub(config, { handler: composeHandlers(stream.handler, nodes.handler, agent.handler) });
 *
 * What it guarantees:
 *
 * - **Final output stays apart from the trace (INV-06).** Only the last assistant turn — the
 *   one that ends without tool calls — becomes a `message`. Reasoning, narration between tool
 *   calls, every tool call and every result are `trace.step`s.
 * - **One path for every call (INV-11).** Every tool call goes through `ToolExecutionPipeline`
 *   in `./dispatch/`, sharing `TurnState` for sticky taint (INV-10, OB-68) and provenance.
 * - **Identity comes from the connection.** `chat.send` runs as the connection's user; the
 *   model never names a user, a callId or a device id.
 * - **Bounded.** At most `maxSteps` model turns and `maxCallsPerTurn` calls per turn;
 *   subagents/delegations and handoffs are bounded and none outlives the run. A chat run has
 *   no wall-clock limit unless `maxRunMs` sets one (OB-102), nor does a card run unless its
 *   spec does (OB-103): the progress check looks in on a long run instead, and never stops it.
 * - **State and events move together.** Every write goes through `stream.commit`.
 */

import type {
  Bot,
  BotId,
  ConversationId,
  Run,
  RunId,
  TraceStep,
  UserId,
} from "@bokybot/protocol";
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
import { createToolCatalogue, prepareRunTools } from "./runs/tools.ts";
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
  /** OB-63: a shutdown stops follow-ups; the stored messages stay and nothing answers them. */
  let closing = false;
  /**
   * Runs an explicit Stop aborted while they still go (see `ChatCoordinatorDeps`). Anything
   * else cancelled once `closing` is set was interrupted by the Hub's shutdown.
   */
  const explicitlyCancelled = new Set<RunId>();
  /**
   * OB-32: how many times each conversation was restarted. A turn notes it when it opens its
   * runtime session and saves the session only if it hasn't changed, so a turn a restart
   * stopped can't write back the session the restart dropped.
   */
  const restarts = new Map<ConversationId, number>();
  /** DF-15: the requester of each ordered run, for its answer's attribution. */
  const orderedBy = new Map<RunId, { botId: BotId; name: string }>();
  /** OB-99: chat runs a program started (`SendParams.automated`), while they run. */
  const automatedRuns = new Set<RunId>();
  /** External Bot Bridge: chat runs an external app started (`SendParams.external`). */
  const externalRuns = new Map<
    RunId,
    readonly import("@bokybot/protocol").BridgeReadScope[]
  >();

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
    externalReadScopes?: readonly import("@bokybot/protocol").BridgeReadScope[],
  ): Promise<Run> {
    const signal = controller.signal;
    // OB-99: read by `executeTurnLoop` for this run's `personTyped`; gone when it ends.
    if (automated) automatedRuns.add(run.id);
    if (external) externalRuns.set(run.id, externalReadScopes ?? []);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      // DF-38: the wait comes before the run's clock starts, so a reset hours away isn't a
      // timeout. Inside the `try`, so a run cancelled while it waits still drops its marks.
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
      // OB-102: no deadline unless one is configured; `setTimeout` can't wait forever.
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
      // Nothing outlives its run: a subagent still going when the run failed stops here
      // (H-40 review 1).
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
    /** Where a find in this run came from (H-64): the run's user owns it unless a device's owner does. */
    const foundIn = (
      source: HoldContext["source"],
      more: { ownerId?: UserId; exposed?: boolean } = {},
    ): HoldContext => ({
      ownerId: more.ownerId ?? userId,
      runId,
      // A device's owner is not this run's owner: the hold is theirs, not a channel back
      // to the member's bot (INV-04), so it carries no `botId` and can only be discarded.
      ...(more.ownerId && more.ownerId !== userId ? {} : { botId: bot.id }),
      source,
      ...(more.exposed ? { exposed: true } : {}),
    });

    // A delegated run spends its parent's budget (H-40 review M1, H-41).
    const helperTurns = delegation?.turns ?? { used: 0 };
    // Only the run a person started can ask them; its delegations and handoffs ask the
    // same person (SEC-33). A handoff carries the root's `unattended` (review 90 #6).
    const unattended =
      run.trigger === "order" || run.trigger === "task"
        ? // DF-15 / Tasks: the target answers in the user's own chat or task thread, so asks reach them.
          false
        : (delegation?.unattended ??
          fromHandoff?.unattended ??
          run.trigger !== "user");
    const emailRun =
      isEmailRun(run) ||
      emailDescended(storage.runs, userId, run) ||
      delegation?.emailRun === true ||
      fromHandoff?.emailRun === true;
    // RA-24 review, RA-25: an `order` run is attended, but it still came from wherever its
    // parent did; the auto-granted device tools must not reach a routine's child by that
    // route, and neither may a screen-control grant (provenance.ts).
    const fromRoutine =
      run.trigger === "task"
        ? run.parentRunId !== undefined &&
          routineDescended(storage.runs, userId, run)
        : routineDescended(storage.runs, userId, run);
    // OB-99: only a turn a person typed here counts; anything another bot, a schedule, mail,
    // or a program started does not. From the run's own record, never the wire.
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
          if (updated) {
            emit(userId, { type: "run.updated", data: { run: updated } });
          }
        });
      },
    });

    const convTask = !delegation
      ? (options.taskForConversation?.(userId, conversationId) ?? undefined)
      : undefined;
    const taskInfo = delegation
      ? undefined
      : fromTask
        ? { taskId: fromTask.taskId }
        : convTask
          ? { taskId: convTask.id }
          : undefined;
    const taskContext: TaskExecutionContext | undefined = taskInfo
      ? {
          taskId: taskInfo.taskId,
          allowSwarm: resolveBrainSwarm(storage, bot),
        }
      : undefined;
    const effectiveLimits: LoopLimits =
      taskContext === undefined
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

    // A handoff can only narrow the devices the run that handed over could reach (INV-16).
    const allowedDevices = fromHandoff
      ? intersectDevices(fromHandoff.allowedDevices, bot.allowedDevices)
      : (delegation?.allowedDevices ?? bot.allowedDevices);
    const ceiling = delegation?.ceiling;
    // T4.09: the whole handoff chain shares one model-turn budget. A handoff run spends
    // what its parent left, never a fresh `maxSteps` (review 90 #3).
    const stepBudget = fromHandoff
      ? Math.min(limits.maxSteps, Math.max(1, fromHandoff.remainingTurns))
      : limits.maxSteps;

    const costTracker = cost.createRunTracker(
      userId,
      conversationId,
      delegation?.spend,
    );
    const runtimeBrain = harnessOf(bot);

    const prepared = prepareRunTools({
      options,
      tools: toolCatalogue,
      userId,
      bot,
      conversationId,
      allowedDevices,
      unattended,
      fromRoutine,
      delegation,
      fromHandoff,
      handoffDepth,
      maxHandoffs: limits.maxHandoffs,
      runtimeBrain,
      taskContext,
      external: state.provenance.externalApp === true,
      ...(state.provenance.externalReadScopes
        ? { externalReadScopes: state.provenance.externalReadScopes }
        : {}),
    });

    // A delegated bot sees its task, never the conversation it was delegated from.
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
    // OB-47: the trigger message is the one this run is answering. Its attachments are
    // rendered in full (text fenced after the credential hold, a note for other files, image
    // bytes); history above named the older ones. A runtime gets the same render later for
    // its own turn, so doing it here too would hold one credential twice.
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
                  images: rendered.images.map((image) => ({
                    mediaType: image.mediaType,
                    data: image.bytes,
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
    // H-44: one request carries at most `DEFAULT_MAX_IMAGES`, oldest dropped first.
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

    // Sticky taint from history, untrusted skills (non-bundled or modified), MCP schemas,
    // and shared bots (INV-10). Unmodified bundled skills verified against BUNDLED_DIR do not taint.
    state.markTainted(past.taint);
    if (prepared.skillsUntrusted) state.markTainted(["skill"]);
    if (prepared.mcpOffered) state.markTainted(["mcp"]);
    if (bot.userId !== userId) state.markTainted(["other_user"]);

    let apiCtx: { system: string; converse: ConverseFn } | undefined;
    let modelInUse: () => string = () =>
      runtimeBrain ? (runtimeBrain.model ?? "runtime default") : "";

    // Created after `delegationHandlers` and accessed lazily through `() => pipeline`.
    const delegationHandlers = createDelegationHandlers({
      userId,
      bot,
      run,
      signal,
      timedOut,
      runtimeMode: runtimeBrain !== undefined,
      allowedDevices,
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

    /**
     * RF-10: every tool call of this run, its subagents' and a harness's included, takes
     * this one round trip (INV-11): validate, policy, dispatch, sanitize, audit, fence.
     */
    const pipeline = createToolExecutionPipeline({
      userId,
      bot,
      run,
      state,
      signal,
      storage,
      logger,
      now,
      authorize: (call) => options.authorize(call),
      router: options.router,
      browserHelp: options.browserHelp,
      desktopHelp: options.desktopHelp,
      terminalSessions: options.terminalSessions,
      runSudo: options.runSudo,
      sandboxCeiling: options.sandboxCeiling
        ? (deviceId) => options.sandboxCeiling?.(deviceId)
        : undefined,
      modelInUse: () => modelInUse(),
      ceiling,
      allowedDevices,
      directory: prepared.directory,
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

    // OB-102: a run's progress check. Only the top run is checked (a chat or a schedule):
    // its subagents and delegations share its trace.
    let stuckNudge = false;
    const watchdog =
      options.progressJudge && !delegation
        ? watchRun({
            judge: options.progressJudge,
            userId,
            bot,
            run,
            note,
            // A harness runs its own turn: there is no next model call to nudge.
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
        // DF-64 review: a shared bot's name, written by another user, reaches the harness in
        // its instructions before any call, so the run is tainted from the start (INV-10).
        if (bots.some((b) => b.shared)) state.markTainted(["other_user"]);
        // DF-64b: so is a shared peer's name in `handoff`'s description, which the bridge's
        // tool list hands the harness whole.
        if (
          prepared.groupHandoff &&
          prepared.peers.some((p) => p.userId !== userId)
        )
          state.markTainted(["other_user"]);
        // T4.09: one harness turn is one Hub turn of the handoff chain's budget.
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
          bot,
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
            devices: prepared.handles,
            allowedDevices,
            roster: bots,
            devicePrompt: {
              list: prepared.devicePrompt,
              reach: prepared.reach,
            },
            skillsSection: prepared.skillsSection,
            call: buildHarnessCallBridge({
              userId,
              bot,
              runId,
              enabled: prepared.enabled,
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
        options:
          taskContext === undefined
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
        bot,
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
          // OB-102: a stuck verdict reaches the model once, as fixed text, before the
          // user's own follow-ups.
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
        ownOnline: prepared.ownOnline,
        devicePrompt: prepared.devicePrompt,
        reach: prepared.reach,
        skillsSection: prepared.skillsSection,
        groupHandoff: prepared.groupHandoff,
        pastMessages: past.messages,
        now,
      });
    } finally {
      watchdog?.stop();
    }
  }

  /**
   * OB-102: checks `run` every `progressCheckMs` while it goes. Progress is an info line in
   * the trace; stuck is a warning with the judge's reason (untrusted, shown to the person
   * only) and `onStuck`; anything else is a log line. It never ends the run.
   */
  function hasInFlightToolCall(steps: readonly TraceStep[]): boolean {
    const finished = new Set<string>();
    for (const s of steps) {
      if (s.kind === "tool_result") finished.add(s.callId);
    }
    return steps.some((s) => s.kind === "tool_call" && !finished.has(s.callId));
  }

  function workStepCount(steps: readonly TraceStep[]): number {
    let count = 0;
    for (const s of steps) {
      if (s.kind === "note" && s.text.startsWith("Progress check after ")) {
        continue;
      }
      count += 1;
    }
    return count;
  }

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
        if (verdict.kind === "progress") {
          lastProgressSteps = workSteps;
        } else if (verdict.kind === "stuck") {
          lastProgressSteps = -1;
        }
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
