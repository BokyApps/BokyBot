/**
 * RF-11: Subagent (H-40, DA-03), Delegation (H-41, DA-08, DF-64), and Order (DF-15)
 * strategies extracted from `loop.ts`.
 *
 * Enforces one-level-deep nesting, device intersection (INV-16), live parent safety preset
 * ceiling (DA-08), shared session token spend (H-41 review 1), sticky taint propagation
 * (INV-10), and fenced model-facing results.
 */

import {
  type Bot,
  type ErrorInfo,
  LIMITS,
  newId,
  type Run,
  type ToolCallId,
  type ToolSpec,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { BOSS_CONFIG_TOOLS } from "../../bots/config-tools.ts";
import { BOSS_RECIPE_TOOLS } from "../../capabilities/recipes/boss.ts";
import type { Logger } from "../../log.ts";
import type { LlmMessage, LlmToolDef } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";
import { clipForModel } from "../context.ts";
import type { RunCostTracker } from "../cost/tracker.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type {
  AuditBase,
  StepInput,
  ToolExecutionPipeline,
} from "../dispatch/pipeline.ts";
import {
  type FencedToolContent,
  fenceForModel,
  refusal,
} from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { ORDER_TOOL } from "../order.ts";
import {
  findSpecialist,
  HANDOFF_TOOL,
  type Specialist,
} from "../specialists.ts";
import { SUBAGENT_PROMPT, SUBAGENT_TOOL } from "../subagent.ts";
import { intersectDevices } from "./shared.ts";
import type {
  AgentLoop,
  Delegation,
  FinishRunFn,
  Outcome,
  RunLoopFn,
} from "./types.ts";

/**
 * The tools a child may use: the bot's own, one level deep (so never `subagent`,
 * `delegate`, `handoff`, or `order`), narrowed to a specialist's list when it names one.
 * A specialist can only lose tools this way, never gain one the bot lacks (PLAN §7.2).
 */
export function childToolsFor(
  enabled: readonly ToolSpec[],
  specialist?: Specialist,
): ToolSpec[] {
  const wanted = specialist?.tools;
  const base = wanted
    ? enabled.filter((s) => wanted.includes(s.name))
    : enabled;
  return base.filter(
    (s) =>
      s.name !== SUBAGENT_TOOL &&
      s.name !== DELEGATE_TOOL &&
      s.name !== HANDOFF_TOOL &&
      s.name !== ORDER_TOOL &&
      // OB-52: a subagent acts for the run, but the settings tools are the primary
      // bot's own: no child gets to make a setting change the parent didn't ask for.
      !BOSS_CONFIG_TOOLS.has(s.name) &&
      // OB-78c: a recipe save asks the owner; a child does not speak for them.
      !BOSS_RECIPE_TOOLS.has(s.name),
  );
}

export function createTooManyHelpers(deps: {
  maxCallsPerTurn: number;
  maxSubagentsPerTurn: number;
  maxSubagentsPerRun: number;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
  pipeline: Pick<ToolExecutionPipeline, "refusedRow">;
}): {
  tooManySubagents: () => FencedToolContent;
  tooMany: (tool?: string) => FencedToolContent;
} {
  const {
    maxCallsPerTurn,
    maxSubagentsPerTurn,
    maxSubagentsPerRun,
    note,
    pipeline,
  } = deps;

  function tooManySubagents(): FencedToolContent {
    const why = `at most ${maxSubagentsPerTurn} subagents or delegations per turn and ${maxSubagentsPerRun} per run`;
    note("warn", `a helper was not started: ${why}`);
    return refusal("too_many_calls", why);
  }

  function tooMany(tool?: string): FencedToolContent {
    const why = `at most ${maxCallsPerTurn} tool calls per turn`;
    note("warn", `a tool call was not run: ${why}`);
    pipeline.refusedRow("too_many_calls", tool);
    return refusal("too_many_calls", why);
  }

  return { tooManySubagents, tooMany };
}

export type ConverseFn = (
  msgs: LlmMessage[],
  tools: LlmToolDef[],
  allowed: readonly ToolSpec[],
  o: { maxTurns: number; runStart: number; depth: number },
) => Promise<Outcome>;

export interface DelegationContext {
  userId: UserId;
  bot: Bot;
  run: Run;
  signal: AbortSignal;
  timedOut: () => boolean;
  runtimeMode: boolean;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  helperTurns: { used: number };
  subagentSteps: number;
  toolOutputChars: number;
  specialists: readonly Specialist[];
  enabled: readonly ToolSpec[];
  llmTools: readonly LlmToolDef[];
  state: TurnState;
  costTracker: RunCostTracker;
  storage: Pick<
    Storage,
    "audit" | "bots" | "conversations" | "messages" | "runs"
  >;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  now: () => number;
  pipeline: () => Pick<ToolExecutionPipeline, "refusedRow">;
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
  foundIn: (
    source: HoldContext["source"],
    more?: { ownerId?: UserId; exposed?: boolean },
  ) => HoldContext;
  untrustedText: (text: string, found: HoldContext) => string;
  untrustedError: (e: ErrorInfo, found: HoldContext) => ErrorInfo;
  finish: FinishRunFn;
  send: AgentLoop["send"];
  executeLoop: RunLoopFn;
  /** Lazily bound once the API conversation loop has built its system prompt and `converse`. */
  getApiContext: () => { system: string; converse: ConverseFn };
}

export interface DelegationHandlers {
  executeChildConversation: (o: {
    tool: string;
    args: Record<string, unknown>;
    auditBase: AuditBase;
    specialist?: Specialist;
    messages: LlmMessage[];
    maxTurns: number;
    runStart: number;
  }) => Promise<{ text: FencedToolContent; answer?: string }>;
  executeSubagent: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
  executeDelegation: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
  executeOrder: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
}

export function createDelegationHandlers(
  ctx: DelegationContext,
): DelegationHandlers {
  const {
    userId,
    bot,
    run,
    signal,
    timedOut,
    runtimeMode,
    allowedDevices,
    unattended,
    helperTurns,
    subagentSteps,
    toolOutputChars,
    specialists,
    enabled,
    llmTools,
    state,
    costTracker,
    storage,
    stream,
    logger,
    now,
    pipeline,
    putStep,
    note,
    foundIn,
    untrustedText,
    untrustedError,
    finish,
    send,
    executeLoop,
    getApiContext,
  } = ctx;
  const { id: runId, conversationId } = run;

  /**
   * A child conversation for a `subagent` (H-40) or a `handoff` (DA-03): the bot's tools
   * (narrowed for a specialist), the run's signal, deadline, policy, audit, trace and
   * taint, and only its final answer coming back. Recorded like a Hub tool: an audit row,
   * a call and result step. Returns the model-facing result and, on success, the answer.
   */
  async function executeChildConversation(o: {
    tool: string;
    args: Record<string, unknown>;
    auditBase: AuditBase;
    specialist?: Specialist;
    messages: LlmMessage[];
    maxTurns: number;
    runStart: number;
  }): Promise<{ text: FencedToolContent; answer?: string }> {
    const { tool, args, auditBase, specialist } = o;
    const { converse } = getApiContext();
    const found = foundIn({ kind: "tool", tool });
    const label =
      specialist?.name ??
      (typeof args.label === "string" && args.label.trim() !== ""
        ? args.label.trim()
        : "subagent");
    const handoff = tool === HANDOFF_TOOL;
    const callId = newId("toolCall") as ToolCallId;
    const auditId = storage.audit.open({
      ...auditBase,
      ts: now(),
      kind: "tool.call",
      callId,
    });
    const step = putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call",
      callId,
      tool,
      args,
      risk: "read",
      startedAt: now(),
    });
    note(
      "info",
      handoff
        ? `handed off to "${clip(label, 80)}"`
        : `subagent "${clip(label, 80)}" started`,
    );
    const childAllowed = childToolsFor(enabled, specialist);
    const childLlmTools = llmTools.filter((t) =>
      childAllowed.some((s) => s.name === t.name),
    );
    // A throw inside the child becomes its failure, with its rows closed (H-40 review 1).
    const outcome: Outcome = await converse(
      o.messages,
      childLlmTools,
      childAllowed,
      { maxTurns: o.maxTurns, runStart: o.runStart, depth: 1 },
    ).catch((e): Outcome => {
      logger.error("a subagent failed", { runId, error: errorName(e) });
      return {
        kind: "failed",
        error: { code: "internal", message: "the subagent failed" },
      };
    });
    const status =
      outcome.kind === "answer"
        ? "ok"
        : outcome.kind === "stopped"
          ? "cancelled"
          : "error";
    note(
      status === "ok" ? "info" : "warn",
      `${handoff ? "the specialist" : "the subagent"} "${clip(label, 80)}" ${status === "ok" ? "finished" : "did not finish"}`,
    );
    storage.audit.close(userId, auditId, { status, closedAt: now() });
    putStep({ ...step, endedAt: now() });
    const output =
      outcome.kind === "answer"
        ? clip(untrustedText(outcome.text, found), LIMITS.toolOutput)
        : "";
    const error =
      outcome.kind === "failed"
        ? untrustedError(outcome.error, found)
        : outcome.kind === "stopped"
          ? { code: "cancelled", message: "the run was stopped" }
          : undefined;
    putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId,
      status,
      output,
      truncated: false,
      ...(error ? { error } : {}),
      // A child's answer may carry what it read; its reads already tainted the run.
      trust: "untrusted",
      source: "model",
      startedAt: now(),
      endedAt: now(),
    });
    const forModel = clipForModel(output, toolOutputChars);
    return {
      text: fenceForModel({
        source: "model",
        status,
        ...(error ? { error } : {}),
        truncated: forModel.length < output.length,
        output: forModel,
      }),
      // The handoff's answer is written as the run's message by `loop`; keep it whole
      // (cleaned), not clipped to the tool-output cap.
      ...(outcome.kind === "answer"
        ? { answer: untrustedText(outcome.text, found) }
        : {}),
    };
  }

  /** H-40: a `subagent` call the policy allowed; DA-03's specialist when it names one. */
  async function executeSubagent(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const { system } = getApiContext();
    // DA-03: a named specialist adds its instructions and narrows the child's tools.
    const specialist = findSpecialist(specialists, args.agent);
    const task = String(args.task ?? "");
    const text = specialist
      ? `${system}\n\n${specialist.instructions}\n\n${SUBAGENT_PROMPT}`
      : `${system}\n\n${SUBAGENT_PROMPT}`;
    const child = await executeChildConversation({
      tool: SUBAGENT_TOOL,
      args,
      auditBase,
      ...(specialist ? { specialist } : {}),
      messages: [
        { role: "system", content: text },
        { role: "user", content: task },
      ],
      maxTurns: subagentSteps,
      runStart: 1,
    });
    return child.text;
  }

  /**
   * Delegation (H-41): another of the user's bots does one task as a child run in this
   * conversation (`trigger: "delegation"`, `parentRunId`) with its own model, instructions,
   * tools and trace, but at most this run's devices and this run's taint, and no way to hand
   * work on (INV-16, INV-10). Only its report comes back, and what it read taints this run.
   */
  async function executeDelegation(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const wanted = String(args.bot ?? "").trim();
    const visible = storage.bots.listVisible(userId);
    // D-03: by id; a name only when one bot has it, never a guess between namesakes. The
    // user's own bots first: a shared bot can't stand in for theirs by taking its name.
    const own = visible.filter((b) => b.name === wanted && b.userId === userId);
    const byName =
      own.length > 0 ? own : visible.filter((b) => b.name === wanted);
    const target =
      visible.find((b) => b.id === wanted) ??
      (byName.length === 1 ? byName[0] : undefined);
    if (!target) {
      const ambiguous = byName.length > 1;
      pipeline().refusedRow(
        ambiguous ? "ambiguous_bot" : "unknown_bot",
        DELEGATE_TOOL,
      );
      note(
        "warn",
        ambiguous
          ? "delegate was not run: more than one bot has that name"
          : "delegate was not run: no bot by that name",
      );
      return ambiguous
        ? refusal(
            "ambiguous_bot",
            "more than one bot has that name; name it by id",
          )
        : refusal("unknown_bot", "no bot by that name");
    }
    // DF-64: a harness bot's child would resume the very session its turn is running in.
    if (runtimeMode && target.id === bot.id) {
      pipeline().refusedRow("unknown_bot", DELEGATE_TOOL);
      note("warn", "delegate was not run: a bot can't hand a task to itself");
      return refusal("unknown_bot", "name another bot, not yourself");
    }
    const callId = newId("toolCall") as ToolCallId;
    const auditId = storage.audit.open({
      ...auditBase,
      ts: now(),
      kind: "tool.call",
      callId,
    });
    const step = putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call",
      callId,
      tool: DELEGATE_TOOL,
      args,
      risk: "read",
      startedAt: now(),
    });
    const child = stream.commit((emit) => {
      const started = storage.runs.create(userId, {
        id: newId("run"),
        conversationId,
        botId: target.id,
        // The user's own words, for the approval model to judge the child's calls by.
        ...(run.triggerMessageId
          ? { triggerMessageId: run.triggerMessageId }
          : {}),
        status: "running",
        startedAt: now(),
        trigger: "delegation",
        parentRunId: runId,
        ...(run.originDeviceId ? { originDeviceId: run.originDeviceId } : {}),
      });
      emit(userId, { type: "run.started", data: { run: started } });
      return started;
    });
    note("info", `handed to ${clip(target.name, 80)}`);
    // DA-08: the child inherits this run's own preset as a ceiling. It is re-read now,
    // not taken from the run's start, so a preset the owner tightens mid-run bounds the
    // delegation too (INV-16, review #1).
    const parentPreset =
      storage.bots.getVisible(userId, bot.id)?.safetyPreset ?? bot.safetyPreset;
    const delegation: Delegation = {
      task: String(args.task ?? ""),
      allowedDevices: intersectDevices(allowedDevices, target.allowedDevices),
      ...(parentPreset ? { ceiling: parentPreset } : {}),
      taint: state.taintSources,
      unattended,
      ...(state.provenance.servedProxy ? { servedProxy: true } : {}),
      ...(state.provenance.emailRun ? { emailRun: true } : {}),
      ...(state.provenance.externalApp ? { externalApp: true } : {}),
      ...(state.provenance.externalReadScopes
        ? { externalReadScopes: state.provenance.externalReadScopes }
        : {}),
      turns: helperTurns,
      spend: costTracker.spend,
    };
    const ended = await executeLoop(
      userId,
      target,
      child,
      signal,
      timedOut,
      delegation,
    ).catch((e: unknown): Run => {
      logger.error("a delegated run crashed", {
        runId,
        error: errorName(e),
      });
      const crashed: ErrorInfo = {
        code: "internal",
        message: "the delegated run failed",
      };
      try {
        return finish(userId, child.id, "failed", crashed);
      } catch (again) {
        // Recording the end failed too (the conversation was deleted, or the database
        // is failing). Report a failed run; storage keeps what it has (H-41 review 6).
        logger.error("could not record the end of a delegated run", {
          runId: child.id,
          error: errorName(again),
        });
        return {
          ...child,
          status: "failed",
          error: crashed,
          finishedAt: now(),
        };
      }
    });
    // A delegated run's spend joins its parent's session, so the budget covers both
    // (H-41 review 1).
    costTracker.recordChildUsage(ended.usage);
    // Its report may carry what it read (INV-10).
    state.markTainted(
      ended.tainted && ended.taintSources.length === 0
        ? ["model"]
        : ended.taintSources,
    );
    const status =
      ended.status === "succeeded"
        ? "ok"
        : ended.status === "cancelled"
          ? "cancelled"
          : "error";
    note(
      status === "ok" ? "info" : "warn",
      `${clip(target.name, 80)} ${status === "ok" ? "reported back" : "did not finish"}`,
    );
    storage.audit.close(userId, auditId, { status, closedAt: now() });
    putStep({ ...step, endedAt: now() });
    const output =
      delegation.report !== undefined
        ? clip(
            untrustedText(
              delegation.report,
              foundIn({ kind: "tool", tool: DELEGATE_TOOL }),
            ),
            LIMITS.toolOutput,
          )
        : "";
    const error =
      status === "cancelled"
        ? { code: "cancelled", message: "the run was stopped" }
        : status === "error"
          ? ended.error
            ? untrustedError(
                ended.error,
                foundIn({ kind: "tool", tool: DELEGATE_TOOL }),
              )
            : { code: "internal", message: "the delegated run failed" }
          : undefined;
    putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId,
      status,
      output,
      truncated: false,
      ...(error ? { error } : {}),
      trust: "untrusted",
      source: "model",
      startedAt: now(),
      endedAt: now(),
    });
    const forModel = clipForModel(output, toolOutputChars);
    return fenceForModel({
      source: "model",
      status,
      ...(error ? { error } : {}),
      truncated: forModel.length < output.length,
      output: forModel,
    });
  }

  /**
   * DF-15: ask another bot to act in its own chat with this user. The target runs as a
   * separate run (trigger `order`) in its own conversation, which is created when the
   * user has none with it yet. Only bots this user can see may be ordered, and a shared
   * bot's target conversation is this user's own, never another member's.
   */
  async function executeOrder(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const wanted = String(args.bot ?? "");
    const instruction = String(args.instruction ?? "");
    const wait = args.wait === true;
    const visible = storage.bots.listVisible(userId);
    const matches = (b: Bot) => b.id === wanted || b.name === wanted;
    const target =
      visible.find((b) => b.userId === userId && matches(b)) ??
      visible.find(matches);
    if (!target || target.id === bot.id) {
      pipeline().refusedRow("unknown_bot", ORDER_TOOL);
      note("warn", "order was not run: no other bot by that name");
      return refusal("unknown_bot", "no other bot by that name");
    }
    const callId = newId("toolCall") as ToolCallId;
    const auditId = storage.audit.open({
      ...auditBase,
      ts: now(),
      kind: "tool.call",
      callId,
    });
    const step = putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call",
      callId,
      tool: ORDER_TOOL,
      args,
      risk: "read",
      startedAt: now(),
    });
    // Reuse the target bot's own conversation with this user; `send` creates one when
    // there is none yet, titled from the instruction.
    const conversation = storage.conversations
      .list(userId, { limit: 1000 })
      .find((c) => c.botId === target.id);
    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      sent = await send(
        userId,
        {
          ...(conversation
            ? { conversationId: conversation.id }
            : { botId: target.id }),
          text: instruction,
          ...(run.originDeviceId ? { originDeviceId: run.originDeviceId } : {}),
        },
        {
          order: {
            parentRunId: runId,
            requester: { botId: bot.id, name: bot.name },
            tainted: state.tainted,
            taintSources: state.taintSources,
            ...(run.originDeviceId
              ? { originDeviceId: run.originDeviceId }
              : {}),
          },
        },
      );
    } catch (e) {
      logger.warn("an ordered run could not start", {
        runId,
        error: errorName(e),
      });
      note("warn", `could not ask ${clip(target.name, 80)}`);
      storage.audit.close(userId, auditId, {
        status: "error",
        closedAt: now(),
      });
      putStep({ ...step, endedAt: now() });
      putStep({
        id: newId("traceStep"),
        index: state.nextStepIndex(),
        kind: "tool_result",
        callId,
        status: "error",
        output: "",
        truncated: false,
        error: {
          code: "order_failed",
          message: "the ordered run did not start",
        },
        trust: "untrusted",
        source: "model",
        startedAt: now(),
        endedAt: now(),
      });
      return refusal("order_failed", "the ordered run did not start");
    }
    note("info", `asked ${clip(target.name, 80)}`);
    let output = `Asked ${clip(target.name, 80)} to act in your chat with it. Its reply will appear there.`;
    let status: "ok" | "error" | "cancelled" = "ok";
    let error: ErrorInfo | undefined;
    if (wait) {
      const ended = await sent.done;
      const answer = storage.messages
        .listByConversation(userId, sent.conversationId, { limit: 100 })
        .findLast((m) => m.role === "assistant" && m.runId === sent.runId);
      // DF-15: a result the parent asked for is another bot's model output (INV-10).
      state.markTainted(
        ended.tainted && ended.taintSources.length === 0
          ? ["model"]
          : ended.taintSources,
      );
      status =
        ended.status === "succeeded"
          ? "ok"
          : ended.status === "cancelled"
            ? "cancelled"
            : "error";
      if (ended.status === "succeeded" && answer) {
        output = clip(
          untrustedText(
            answer.text,
            foundIn({ kind: "tool", tool: ORDER_TOOL }),
          ),
          LIMITS.toolOutput,
        );
      } else {
        error =
          status === "cancelled"
            ? { code: "cancelled", message: "the ordered run was stopped" }
            : ended.error
              ? untrustedError(
                  ended.error,
                  foundIn({ kind: "tool", tool: ORDER_TOOL }),
                )
              : {
                  code: "order_failed",
                  message: "the ordered run did not answer",
                };
      }
    }
    storage.audit.close(userId, auditId, {
      status: status === "ok" ? "ok" : status,
      closedAt: now(),
    });
    putStep({ ...step, endedAt: now() });
    putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId,
      status,
      output,
      truncated: false,
      ...(error ? { error } : {}),
      trust: "untrusted",
      source: "model",
      startedAt: now(),
      endedAt: now(),
    });
    const forModel = clipForModel(output, toolOutputChars);
    return fenceForModel({
      source: "model",
      status,
      ...(error ? { error } : {}),
      truncated: forModel.length < output.length,
      output: forModel,
    });
  }

  return {
    executeChildConversation,
    executeSubagent,
    executeDelegation,
    executeOrder,
  };
}
