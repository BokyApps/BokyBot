/**
 * RF-11: API-brain model conversation driver (H-05, H-23, F2, SB-09, H-67, DA-03).
 *
 * Resolves the run's model, wraps fallbacks (F2), fits context with optional summarization (H-23), streams model
 * turns, dispatches tool calls strictly through `ToolExecutionPipeline` (INV-11), handles
 * group/specialist handoffs, and finishes the run with cost notes and `afterRun`.
 */

import {
  type Bot,
  MAX_ATTACHMENTS,
  type ModelRef,
  newId,
  type ReasoningEffort,
  type Run,
  type ToolSpec,
  type TraceStep,
  type TraceStepId,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import type { DeviceHandle } from "../../nodes/prompt.ts";
import type {
  LlmEvent,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import { accessSection } from "../access.ts";
import { DEFAULT_CONTEXT_TOKENS, fitContext } from "../context.ts";
import type { RunCostTracker } from "../cost/tracker.ts";
import { DELEGATE_PROMPT, DELEGATE_TOOL } from "../delegate.ts";
import { appendToolResults } from "../dispatch/messages.ts";
import type {
  AuditBase,
  StepInput,
  ToolExecutionPipeline,
} from "../dispatch/pipeline.ts";
import { type FencedToolContent, refusal } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { fallbackReason, withFallback } from "../fallback.ts";
import { ORDER_PROMPT } from "../order.ts";
import { buildModelIdentity, buildSystemPrompt } from "../prompt.ts";
import {
  findSpecialist,
  HANDOFF_PROMPT,
  HANDOFF_TOOL,
  type Specialist,
} from "../specialists.ts";
import { SUBAGENT_TOOL } from "../subagent.ts";
import {
  cardRemainingTurns,
  checkpointCardRun,
  resumePendingCardToolCalls,
} from "./card.ts";
import type { ConverseFn, DelegationHandlers } from "./delegation.ts";
import type { HandoffCoordinator } from "./handoff.ts";
import {
  MESSAGE_TEXT,
  notFound,
  type TextSanitizers,
  TRACE_TEXT,
} from "./shared.ts";
import {
  type AgentLoopOptions,
  type CardContext,
  type Delegation,
  type FinishRunFn,
  HandoffInitiated,
  type LoopLimits,
  type Outcome,
  type ResolvedModel,
} from "./types.ts";

export interface ExecuteApiConversationParams {
  options: AgentLoopOptions;
  limits: LoopLimits;
  specialists: readonly Specialist[];
  sanitizers: TextSanitizers;
  userId: UserId;
  bot: Bot;
  run: Run;
  signal: AbortSignal;
  timedOut: () => boolean;
  unattended: boolean;
  stepBudget: number;
  delegation: Delegation | undefined;
  card: CardContext | undefined;
  helperTurns: { used: number };
  state: TurnState;
  costTracker: RunCostTracker;
  pipeline: ToolExecutionPipeline;
  handoffs: HandoffCoordinator;
  delegationHandlers: DelegationHandlers;
  bindApiContext: (ctx: { system: string; converse: ConverseFn }) => void;
  setModelInUse: (getter: () => string) => void;
  tooMany: (tool?: string) => FencedToolContent;
  tooManySubagents: () => FencedToolContent;
  executeGroupHandoff: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
  takeSteering: (msgs: LlmMessage[]) => Promise<void>;
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
  foundIn: (
    source: HoldContext["source"],
    more?: { ownerId?: UserId; exposed?: boolean },
  ) => HoldContext;
  finish: FinishRunFn;
  enabled: ToolSpec[];
  llmTools: LlmToolDef[];
  ownOnline: DeviceHandle[];
  devicePrompt: string;
  reach: string;
  skillsSection: string;
  groupHandoff: boolean;
  pastMessages: LlmMessage[];
  now: () => number;
}

export async function executeApiConversation(
  params: ExecuteApiConversationParams,
): Promise<Run> {
  const {
    options,
    limits,
    specialists,
    sanitizers,
    userId,
    bot,
    run,
    signal,
    timedOut,
    stepBudget,
    delegation,
    card,
    helperTurns,
    state,
    costTracker,
    pipeline,
    handoffs,
    delegationHandlers,
    bindApiContext,
    setModelInUse,
    tooMany,
    tooManySubagents,
    executeGroupHandoff,
    takeSteering,
    putStep,
    note,
    foundIn,
    finish,
    enabled,
    llmTools,
    ownOnline,
    devicePrompt,
    reach,
    skillsSection,
    groupHandoff,
    pastMessages,
    now,
  } = params;
  const { storage, stream, logger } = options;
  const { scrub, held } = sanitizers;
  const {
    maxSteps,
    maxCallsPerTurn,
    maxSubagentsPerTurn,
    subagentSteps,
    maxSubagentsPerRun,
    subagentTurnsPerRun,
    maxRunMs,
    flushMs,
    sessionBudget,
  } = limits;
  const { id: runId, conversationId } = run;

  // DF-12: the run records the effort its answering model ran at, the provider's word
  // first, so the chat shows the level actually used (a fallback may differ).
  let recordedEffort: ReasoningEffort | undefined;
  const recordEffort = (effort: ReasoningEffort | undefined) => {
    if (effort === recordedEffort) return;
    recordedEffort = effort;
    stream.commit((emit) => {
      const updated = storage.runs.update(userId, runId, {
        reasoningEffort: effort ?? null,
      });
      if (updated) {
        emit(userId, { type: "run.updated", data: { run: updated } });
      }
    });
  };
  let recordedModel: string | undefined;
  const recordModel = (model: ModelRef) => {
    if (model.model === recordedModel) return;
    recordedModel = model.model;
    stream.commit((emit) => {
      const updated = storage.runs.update(userId, runId, { model });
      if (updated) {
        emit(userId, { type: "run.updated", data: { run: updated } });
      }
    });
  };

  // H-67: a card run talks to its tier's model, never to the placeholder bot's.
  const found = card ? card.spec.model : options.provider(bot, userId);
  if (!found) {
    // BUG-02: a misconfigured bot must not fail silently. The run's error carries the
    // code; this line puts the same fact in the Hub log.
    logger.warn("a run was refused: its bot has no model", {
      runId,
      botId: bot.id,
    });
    return finish(userId, runId, "failed", {
      code: "no_model",
      // H-67: a card run's model is its tier's, so the bot's provider is not the answer.
      // OB-89: with no Hub default, a brainless bot (often reached by a routine or a
      // hand-off) needs its own brain picked, even when a usable one is connected.
      message: card
        ? "this card's tier has no model; give the project a team with one"
        : "this bot has no brain; pick one for it in Settings → Bots",
    });
  }
  const resolved: ResolvedModel = found;

  // A bot deleted mid-run moves to no fallback (OB-96 removed SB-11's model trust: any model
  // the owner added is trusted, so this is the only check left).
  const mayUse = (_m: ResolvedModel): Promise<boolean> =>
    Promise.resolve(
      card !== undefined || !!storage.bots.getVisible(userId, bot.id),
    );
  const primaryAllowed = await mayUse(resolved).catch((e: unknown) => {
    if (signal.aborted) return false;
    throw e;
  });
  if (signal.aborted) {
    // H-67: a shutdown while the run waited parks a card run; it does not cancel it.
    if (card?.parked()) return storage.runs.get(userId, runId) ?? run;
    return timedOut()
      ? finish(userId, runId, "failed", {
          code: "timeout",
          message: `the run took longer than ${maxRunMs} ms`,
        })
      : finish(userId, runId, "cancelled");
  }
  if (!primaryAllowed) {
    return finish(userId, runId, "failed", {
      code: "no_bot",
      message: "the bot is no longer available",
    });
  }

  const contextOf = (model: string): number =>
    typeof options.contextTokens === "function"
      ? options.contextTokens(model)
      : (options.contextTokens ?? DEFAULT_CONTEXT_TOKENS);
  // The run fits its context to the primary's window (H-23), once.
  const budgetTokens = contextOf(resolved.model);
  // F2: a model that fails before any output hands the request to another configured one,
  // and the trace says so. A smaller window than the one the context was fitted to would
  // overflow, so such a model is never a fallback.
  const llm = withFallback(
    resolved,
    () =>
      (resolved.fallbacks?.() ?? []).filter(
        (c) => contextOf(c.model) >= budgetTokens,
      ),
    (from, reason, to, answered) =>
      note(
        "warn",
        `${from} was ${reason}; ${answered ? "answered with" : "tried"} ${to}`,
      ),
    mayUse,
    (model) =>
      [
        buildModelIdentity(bot.name, model),
        options.capabilityContext?.(bot) ?? "",
      ]
        .filter(Boolean)
        .join("\n\n"),
  );
  setModelInUse(() => llm.model);
  const priced = () => costTracker.pricedFor(llm.model);

  // SB-09: the prompt names what this bot may really reach, per device, so the model
  // stops guessing. The mode is the effective one (SB-03), the same the dispatch uses.
  const access = card
    ? ""
    : accessSection({
        bot,
        userId,
        devices: ownOnline.map((h) => ({
          handle: h.handle,
          id: h.device.id,
          ownerId: h.device.userId,
          botOnly: h.device.botOnly === true,
        })),
        ceiling: options.sandboxCeiling,
      });
  // OB-51: the primary bot's name for a non-primary bot's settings rule.
  const primaryBotName = options.primaryBotName?.(userId)?.trim() ?? "";
  const system = card
    ? card.spec.system
    : (options.systemPrompt ?? buildSystemPrompt)({
        bot,
        devices: devicePrompt,
        access,
        reach,
        skills: skillsSection,
        repos: options.gitRepoContext?.(userId, bot) ?? "",
        tools: enabled.map((s) => s.name),
        ...(primaryBotName ? { primaryBotName } : {}),
      });
  const messages: LlmMessage[] = [
    {
      role: "system",
      content: delegation
        ? `${system}\n\n${DELEGATE_PROMPT}`
        : run.trigger === "order"
          ? `${system}\n\n${ORDER_PROMPT}`
          : system,
    },
    ...pastMessages,
  ];
  // This run starts at the user's message that triggered it: the last one in history. It
  // and everything after it are never left out (H-23).
  const runStart = Math.max(
    1,
    messages.findLastIndex((m) => m.role === "user"),
  );

  // One summary per distinct cut, not one per step, and never past the run's own deadline
  // or cancel: a summarizer that hangs must not hold the conversation (H-23 review H2).
  let summarized: { dropped: number; text: Promise<string | null> } | undefined;
  const summaryFor = (dropped: LlmMessage[]): Promise<string | null> => {
    const summarize = options.summarize;
    if (!summarize) return Promise.resolve(null);
    if (summarized?.dropped !== dropped.length) {
      const text = new Promise<string | null>((resolve) => {
        if (signal.aborted) return resolve(null);
        signal.addEventListener("abort", () => resolve(null), { once: true });
        summarize(conversationId, dropped, signal).then(resolve, () =>
          resolve(null),
        );
      });
      summarized = { dropped: dropped.length, text };
    }
    return summarized.text;
  };

  const stopped = (): Run =>
    // H-67: a parked card run ends unfinished, for a restart to resume.
    card?.parked()
      ? (storage.runs.get(userId, runId) ?? run)
      : timedOut()
        ? finish(
            userId,
            runId,
            "failed",
            {
              code: "timeout",
              message: `the run took longer than ${maxRunMs} ms`,
            },
            costTracker.usage,
            undefined,
            costTracker.sessionTokens(),
            priced(),
          )
        : finish(
            userId,
            runId,
            "cancelled",
            undefined,
            costTracker.usage,
            undefined,
            costTracker.sessionTokens(),
            priced(),
          );

  const checkpoint = (msgs: LlmMessage[]): void =>
    checkpointCardRun({
      card,
      messages: msgs,
      turnsUsed: state.turnsUsed,
      runId,
      logger,
    });

  /**
   * Model turns and tool calls until an answer: the run's own conversation (`depth` 0), or a
   * subagent's fresh one (`depth` 1, H-40). Both share the run's signal, deadline, policy,
   * audit, trace and taint, so a subagent can do nothing its parent couldn't.
   */
  async function converse(
    msgs: LlmMessage[],
    tools: LlmToolDef[],
    allowed: readonly ToolSpec[],
    o: { maxTurns: number; runStart: number; depth: number },
  ): Promise<Outcome> {
    // Per conversation: a subagent's trimmed context must not hide the run's own note.
    let trimNoted = false;
    // DA-03: set when a `handoff` call produced the run's final answer.
    let handoffAnswer: string | undefined;
    for (let turn = 0; turn < o.maxTurns; turn++) {
      if (signal.aborted) return { kind: "stopped" };
      // OB-63: a message the user sent while this run was going becomes a user turn
      // before the next model call, after the previous turn's tool results are in.
      if (o.depth === 0) await takeSteering(msgs);
      if (signal.aborted) return { kind: "stopped" };
      // T4.09: count this run's own model turns, so a handoff passes on what is left.
      // `depth` is the subagent depth, not the handoff hop: every hop converses at 0, and
      // a subagent's turns are capped by `helperTurns` instead.
      if (o.depth === 0) state.countTurn();
      // H-67: the card run's scheduler counts the turns it took.
      card?.onTurn(state.turnsUsed);
      // DA-06: a conversation past its token budget stops here, before it asks the model
      // for anything else. It covers a subagent's turns too, which spend the same budget.
      const budgetError = costTracker.checkBudget();
      if (budgetError) {
        note(
          "warn",
          `the run stopped: this conversation has used its ${sessionBudget}-token budget`,
        );
        return { kind: "failed", error: budgetError };
      }
      // One budget for every subagent of the run together (H-40 review M1).
      if (o.depth > 0 && helperTurns.used++ >= subagentTurnsPerRun) {
        note(
          "warn",
          `a subagent stopped: the run's subagents used their ${subagentTurnsPerRun} model turns`,
        );
        return {
          kind: "failed",
          error: {
            code: "max_steps",
            message: "the run's subagents used their model turns",
          },
        };
      }

      // ── One model turn ──
      let text = "";
      const calls: LlmToolCall[] = [];
      /**
       * OB-92 (Sol's final review of #556): the model that emitted each call, read off the
       * event itself. `llm.model` is shared with this run's parallel subagents, whose
       * fallback can move it while a call (a secure card) waits.
       */
      const emittedBy = new WeakMap<LlmToolCall, string>();
      let reportedEffort: ReasoningEffort | undefined;
      let reasoning:
        | {
            id: TraceStepId;
            index: number;
            text: string;
            startedAt: number;
            sent: number;
          }
        | undefined;
      const flushReasoning = (end: boolean) => {
        if (!reasoning) return;
        if (!end && now() - reasoning.sent < flushMs) return;
        reasoning.sent = now();
        putStep({
          id: reasoning.id,
          index: reasoning.index,
          kind: "reasoning",
          text: clip(reasoning.text, TRACE_TEXT),
          startedAt: reasoning.startedAt,
          ...(end ? { endedAt: now() } : {}),
        });
      };

      let terminal: LlmEvent | undefined;
      let broken = false;
      const fitted = await fitContext(msgs, {
        budgetTokens,
        runStart: o.runStart,
        // Only the run's own conversation has earlier history to summarize.
        summarize: options.summarize && o.depth === 0 ? summaryFor : undefined,
      });
      if (!trimNoted && (fitted.dropped > 0 || fitted.elided > 0)) {
        trimNoted = true;
        note(
          "info",
          `to fit the context: ${fitted.dropped} earlier messages left out, ${fitted.elided} tool outputs elided`,
        );
      }
      if (!card && !storage.bots.getVisible(userId, bot.id)) throw notFound();
      const iterator = llm
        .stream({
          model: llm.model,
          messages: fitted.messages,
          ...(tools.length > 0 ? { tools } : {}),
          // The answering model's temperature and thinking budget: `withFallback` sets them.
          signal,
        })
        [Symbol.asyncIterator]();
      // Raced against the abort, so a provider that ignores `signal` can't hold the run
      // (and its conversation) open past a cancel or the wall-clock limit (review L1).
      const aborted = new Promise<"aborted">((resolve) => {
        if (signal.aborted) resolve("aborted");
        signal.addEventListener("abort", () => resolve("aborted"), {
          once: true,
        });
      });
      for (;;) {
        let next: IteratorResult<LlmEvent> | "aborted";
        try {
          next = await Promise.race([iterator.next(), aborted]);
        } catch {
          // The contract says `stream()` never throws; a provider that does is broken.
          broken = true;
          break;
        }
        if (next === "aborted" || next.done) break;
        const event = next.value;
        if (event.type === "reasoning") {
          if (!reasoning) {
            reasoning = {
              id: newId("traceStep"),
              index: state.nextStepIndex(),
              text: "",
              startedAt: now(),
              sent: 0,
            };
          }
          reasoning.text += event.text;
          flushReasoning(false);
        } else if (event.type === "text") {
          text += event.text;
        } else if (event.type === "tool_call") {
          // H-67: a card run's call gets the Hub's id as it arrives, so its checkpoint
          // carries it and a resumed run makes the same call: an approval it raised is met,
          // not asked again (H-77). Providers treat the id as opaque.
          const call = card ? { ...event, callId: newId("toolCall") } : event;
          const model = llm.modelOf(event);
          if (model !== undefined) emittedBy.set(call, model);
          calls.push(call);
        } else if (event.type === "usage") {
          costTracker.addUsage(event.inputTokens, event.outputTokens);
          reportedEffort = event.reasoningEffort;
        } else {
          terminal = event;
          break;
        }
      }
      void Promise.resolve(iterator.return?.()).catch(() => {});
      flushReasoning(true);

      if (signal.aborted) return { kind: "stopped" };
      if (!terminal || broken) {
        // Ended without `done` or `error`, or threw: a provider failure, not a cancel (L2).
        card?.onModelCall(true);
        note("error", "the model's stream ended without finishing");
        return {
          kind: "failed",
          error: {
            code: "provider_error",
            message: "the model's stream ended early",
          },
        };
      }
      if (terminal.type === "error") {
        card?.onModelCall(true);
        note("error", `the model failed: ${terminal.message}`);
        return {
          kind: "failed",
          error: {
            // H-80: keep hard errors distinct so a new card run cannot hide a bad key
            // or invalid request by switching models (H-83).
            code:
              card && terminal.code && !fallbackReason(terminal)
                ? terminal.code
                : "provider_error",
            message: clip(terminal.message, 500),
          },
        };
      }
      if (terminal.type === "done" && terminal.reason === "cancelled") {
        return { kind: "stopped" };
      }
      card?.onModelCall(false);
      if (o.depth === 0) {
        recordEffort(reportedEffort ?? llm.reasoningEffort);
        // OB-57: and the model that answered (a fallback's, after one), so the chat
        // header names it beside the level it ran at.
        if (resolved.providerId)
          recordModel({ providerId: resolved.providerId, model: llm.model });
      }

      // ── No tool calls: this is the answer ──
      if (calls.length === 0) {
        const answer = text.trim();
        if (answer === "") {
          return {
            kind: "failed",
            error: {
              code: "empty_answer",
              message: "the model ended without an answer",
            },
          };
        }
        if (terminal.type === "done" && terminal.reason === "length") {
          note("warn", "the answer was cut off at the model's output limit");
        }
        return { kind: "answer", text: answer };
      }

      // ── Tool calls: narration goes to the trace, never the conversation ──
      if (text.trim() !== "") note("info", text.trim());
      // DA-03: a handoff starts from the conversation before this turn, so the specialist
      // sees the history and not a dangling tool call of its own.
      const beforeTurn = msgs.slice();
      msgs.push({ role: "assistant", content: text, toolCalls: calls });
      if (o.depth === 0) checkpoint(msgs);

      // Calls run one after another, in order, except subagents (H-40): those start at
      // once and run side by side, and every result goes back in the order asked.
      const results: (FencedToolContent | Promise<FencedToolContent>)[] = [];
      let subagents = 0;
      for (const [i, call] of calls.entries()) {
        if (signal.aborted) break;
        if (i >= maxCallsPerTurn) {
          results.push(tooMany(call.name));
        } else if (
          (call.name === SUBAGENT_TOOL || call.name === DELEGATE_TOOL) &&
          o.depth === 0
        ) {
          if (
            ++subagents > maxSubagentsPerTurn ||
            state.subagentsStarted >= maxSubagentsPerRun
          ) {
            results.push(tooManySubagents());
            pipeline.refusedRow("too_many_calls", call.name);
          } else {
            state.startSubagent();
            // Handled from the start: a child that fails while the parent awaits a later
            // call must not become an unhandled rejection (H-40 review 2).
            results.push(
              pipeline
                .dispatchCall(call, allowed, o.depth, emittedBy.get(call))
                .catch((e) => {
                  logger.error("a subagent failed", {
                    runId,
                    error: errorName(e),
                  });
                  return refusal("subagent_failed", "the subagent failed");
                }),
            );
          }
        } else if (call.name === HANDOFF_TOOL && o.depth === 0) {
          const spec = allowed.find((s) => s.name === HANDOFF_TOOL);
          const valid = spec ? validateArgs(spec, call.args) : undefined;
          // H-51: in a group, `handoff` names a participant bot; otherwise it names a
          // specialist (DA-03). The schema is built for whichever applies this run.
          const specialist =
            !groupHandoff && valid?.ok
              ? findSpecialist(specialists, valid.args.agent)
              : undefined;
          const ok = valid?.ok && (groupHandoff || specialist);
          if (!spec || !ok) {
            // The schema refuses an unknown name; this is the belt-and-braces path, with
            // a closed audit row and no echo of the value (INV-20).
            pipeline.refusedRow("invalid_args", HANDOFF_TOOL);
            results.push(
              refusal(
                "invalid_args",
                groupHandoff
                  ? "no such bot in this group"
                  : "no such specialist",
              ),
            );
          } else if (state.handoffStarted) {
            // One handoff per run: the conversation is handed over once, so a turn with
            // several `handoff` calls starts only one, not one per call.
            pipeline.refusedRow("too_many_calls", HANDOFF_TOOL);
            note(
              "warn",
              "a handoff was not started: the run's one handoff already happened",
            );
            results.push(
              refusal(
                "too_many_calls",
                "the conversation was already handed off",
              ),
            );
          } else if (groupHandoff) {
            state.startHandoff();
            const output = await executeGroupHandoff(valid.args, {
              userId,
              botId: bot.id,
              runId,
              tool: HANDOFF_TOOL,
            });
            // Ends the run now, rather than returning a tool result the model could act on.
            if (handoffs.hasQueued(runId)) throw new HandoffInitiated(output);
            results.push(output);
          } else if (specialist) {
            state.startHandoff();
            const child = await delegationHandlers.executeChildConversation({
              tool: HANDOFF_TOOL,
              args: valid.args,
              auditBase: { userId, botId: bot.id, runId, tool: HANDOFF_TOOL },
              specialist,
              messages: [
                {
                  role: "system",
                  content: `${system}\n\n${specialist.instructions}\n\n${HANDOFF_PROMPT}`,
                },
                ...beforeTurn.slice(1),
              ],
              maxTurns: subagentSteps,
              runStart: o.runStart,
            });
            results.push(child.text);
            if (child.answer !== undefined) handoffAnswer = child.answer;
          }
        } else {
          results.push(
            await pipeline.dispatchCall(
              call,
              allowed,
              o.depth,
              emittedBy.get(call),
            ),
          );
        }
      }
      const settled = await Promise.all(results);
      if (signal.aborted) return { kind: "stopped" };
      appendToolResults(msgs, calls, settled, {
        scrub,
        missing: (call) => tooMany(call.name),
      });
      if (o.depth === 0) checkpoint(msgs);
      // DA-03: the specialist's answer is the run's answer; the parent doesn't continue.
      if (handoffAnswer !== undefined) {
        return { kind: "answer", text: handoffAnswer };
      }
    }

    note("error", `stopped after ${o.maxTurns} steps without an answer`);
    return {
      kind: "failed",
      error: {
        code: "max_steps",
        message: `no answer after ${o.maxTurns} steps`,
      },
    };
  }

  bindApiContext({ system, converse });

  // H-67: a card run parked mid-turn first finishes that turn's calls, under the same call
  // ids, so an approval one of them raised is met rather than asked again (H-77).
  const resumedOk = await resumePendingCardToolCalls({
    card,
    messages,
    enabled,
    maxCallsPerTurn,
    signal,
    pipeline,
    tooMany,
    scrub,
  });
  if (!resumedOk) return stopped();
  // A card run is resumable from its very start.
  checkpoint(messages);

  // A delegated run is a helper of its parent: depth 1, like a subagent.
  let outcome: Outcome;
  try {
    outcome = await converse(messages, llmTools, enabled, {
      // H-67: a card run's own budget: the turns its project gave it, less any it took
      // before it was parked.
      maxTurns: card
        ? cardRemainingTurns(card, state, maxSteps)
        : delegation
          ? subagentSteps
          : stepBudget,
      runStart,
      depth: delegation ? 1 : 0,
    });
  } catch (e) {
    if (signal.aborted) return stopped();
    // H-51 review 1: a handoff ends this run at once, so the model can neither make
    // more tool calls nor write an answer after handing the conversation over. The
    // peer's run (already queued in `handoffs`) is what answers the user.
    if (!(e instanceof HandoffInitiated)) throw e;
    return finish(
      userId,
      runId,
      "succeeded",
      undefined,
      costTracker.usage,
      undefined,
      costTracker.sessionTokens(),
      priced(),
    );
  }
  if (outcome.kind === "stopped") return stopped();
  if (outcome.kind === "failed") {
    return finish(
      userId,
      runId,
      "failed",
      outcome.error,
      costTracker.usage,
      undefined,
      costTracker.sessionTokens(),
      priced(),
    );
  }
  // H-64: the answer has already reached the provider; holding a credential in it keeps it
  // out of the chat and the history (it limits retention, not exposure).
  const heldText = held(
    outcome.text,
    foundIn({ kind: "message" }, { exposed: true }),
  );
  const finalText = clip(heldText, MESSAGE_TEXT);
  // H-80: a card run's outcome is read out of this text, so it is handed over as it
  // reaches the chat: the same held text, never the raw answer. It is handed over
  // unclipped, so a long answer cannot lose its outcome line.
  card?.onAnswer(heldText);
  if (delegation) {
    // The report goes to the parent run, never into the chat as a reply (INV-06).
    delegation.report = finalText;
    return finish(
      userId,
      runId,
      "succeeded",
      undefined,
      costTracker.usage,
      undefined,
      costTracker.sessionTokens(),
      priced(),
    );
  }
  // A message carries at most `MAX_ATTACHMENTS` (protocol), so a long run that screenshots
  // more than that keeps its newest answer images rather than failing on the insert
  // (U-23 review 1).
  const answerImages = state.attachments.slice(-MAX_ATTACHMENTS);
  const ended = finish(
    userId,
    runId,
    "succeeded",
    undefined,
    costTracker.usage,
    {
      text: finalText,
      conversationId,
      ...(answerImages.length > 0 ? { attachments: answerImages } : {}),
    },
    costTracker.sessionTokens(),
    priced(),
  );
  if (ended.status === "succeeded" && options.afterRun && !card) {
    // A card run (H-67) keeps nothing in memory: what it read stays in its own
    // conversation, and a project is not the owner's chat.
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
