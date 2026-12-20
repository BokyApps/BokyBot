/** Subagent (H-40, DA-03), delegation (H-41, DA-08, DF-64), and order (DF-15) handlers. */

import {
  type Bot,
  type ErrorInfo,
  LIMITS,
  newId,
  type Run,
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
import type { RunCostTracker } from "../cost/tracker.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type {
  AuditBase,
  StepInput,
  ToolExecutionPipeline,
} from "../dispatch/pipeline.ts";
import { type FencedToolContent, refusal } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { ORDER_TOOL } from "../order.ts";
import {
  findSpecialist,
  HANDOFF_TOOL,
  type Specialist,
} from "../specialists.ts";
import { SUBAGENT_PROMPT, SUBAGENT_TOOL } from "../subagent.ts";
import {
  beginTrackedToolCall,
  intersectDevices,
  resolveTargetBot,
  statusFromRun,
} from "./shared.ts";
import type {
  AgentLoop,
  Delegation,
  FinishRunFn,
  Outcome,
  RunLoopFn,
} from "./types.ts";

const CHILD_EXCLUDED_TOOLS = new Set([
  SUBAGENT_TOOL,
  DELEGATE_TOOL,
  HANDOFF_TOOL,
  ORDER_TOOL,
]);

/** Narrow a child's tools: one level deep, never boss config/recipe tools. */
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
      !CHILD_EXCLUDED_TOOLS.has(s.name) &&
      !BOSS_CONFIG_TOOLS.has(s.name) &&
      !BOSS_RECIPE_TOOLS.has(s.name),
  );
}

export function createTooManyHelpers(deps: {
  maxCallsPerTurn: number;
  maxSubagentsPerTurn: number;
  maxSubagentsPerRun: number;
  note: (level: "info" | "warn" | "error", text: string) => TraceStep;
  pipeline: Pick<ToolExecutionPipeline, "refusedRow">;
}) {
  const {
    maxCallsPerTurn,
    maxSubagentsPerTurn,
    maxSubagentsPerRun,
    note,
    pipeline,
  } = deps;
  return {
    tooManySubagents(): FencedToolContent {
      const why = `at most ${maxSubagentsPerTurn} subagents or delegations per turn and ${maxSubagentsPerRun} per run`;
      note("warn", `a helper was not started: ${why}`);
      return refusal("too_many_calls", why);
    },
    tooMany(tool?: string): FencedToolContent {
      const why = `at most ${maxCallsPerTurn} tool calls per turn`;
      note("warn", `a tool call was not run: ${why}`);
      pipeline.refusedRow("too_many_calls", tool);
      return refusal("too_many_calls", why);
    },
  };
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

  const track = (
    tool: string,
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) =>
    beginTrackedToolCall({
      storage,
      putStep,
      state,
      now,
      userId,
      auditBase,
      tool,
      args,
      toolOutputChars,
    });

  const childTaintFrom = (ended: Run) =>
    ended.tainted && ended.taintSources.length === 0
      ? (["model"] as const)
      : ended.taintSources;

  const childErrorFrom = (
    status: "ok" | "error" | "cancelled",
    raw: ErrorInfo | undefined,
    tool: string,
    fallbackMsg: string,
    fallbackCode: string,
  ): ErrorInfo | undefined =>
    status === "cancelled"
      ? { code: "cancelled", message: "the run was stopped" }
      : status === "error"
        ? raw
          ? untrustedError(raw, foundIn({ kind: "tool", tool }))
          : { code: fallbackCode, message: fallbackMsg }
        : undefined;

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
      (typeof args.label === "string" && args.label.trim()
        ? args.label.trim()
        : "subagent");
    const handoff = tool === HANDOFF_TOOL;
    const tracked = track(tool, args, auditBase);
    note(
      "info",
      handoff
        ? `handed off to "${clip(label, 80)}"`
        : `subagent "${clip(label, 80)}" started`,
    );
    const childAllowed = childToolsFor(enabled, specialist);
    const childNames = new Set(childAllowed.map((s) => s.name));
    const childLlmTools = llmTools.filter((t) => childNames.has(t.name));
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
    return {
      text: tracked.finish({ status, output, error, source: "model" }),
      ...(outcome.kind === "answer"
        ? { answer: untrustedText(outcome.text, found) }
        : {}),
    };
  }

  async function executeSubagent(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const { system } = getApiContext();
    const specialist = findSpecialist(specialists, args.agent);
    const sys = specialist
      ? `${system}\n\n${specialist.instructions}\n\n${SUBAGENT_PROMPT}`
      : `${system}\n\n${SUBAGENT_PROMPT}`;
    return (
      await executeChildConversation({
        tool: SUBAGENT_TOOL,
        args,
        auditBase,
        ...(specialist ? { specialist } : {}),
        messages: [
          { role: "system", content: sys },
          { role: "user", content: String(args.task ?? "") },
        ],
        maxTurns: subagentSteps,
        runStart: 1,
      })
    ).text;
  }

  async function executeDelegation(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const wanted = String(args.bot ?? "").trim();
    const resolved = resolveTargetBot(
      storage.bots.listVisible(userId),
      wanted,
      userId,
      {
        preferOwn: true,
      },
    );
    if (!("target" in resolved)) {
      const code = resolved.ambiguous ? "ambiguous_bot" : "unknown_bot";
      pipeline().refusedRow(code, DELEGATE_TOOL);
      note(
        "warn",
        resolved.ambiguous
          ? "delegate was not run: more than one bot has that name"
          : "delegate was not run: no bot by that name",
      );
      return refusal(
        code,
        resolved.ambiguous
          ? "more than one bot has that name; name it by id"
          : "no bot by that name",
      );
    }
    const { target } = resolved;
    // DF-64: a harness bot delegating to itself would collide with its own live session.
    if (runtimeMode && target.id === bot.id) {
      pipeline().refusedRow("unknown_bot", DELEGATE_TOOL);
      note("warn", "delegate was not run: a bot can't hand a task to itself");
      return refusal("unknown_bot", "name another bot, not yourself");
    }
    const tracked = track(DELEGATE_TOOL, args, auditBase);
    const child = stream.commit((emit) => {
      const started = storage.runs.create(userId, {
        id: newId("run"),
        conversationId,
        botId: target.id,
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
    // DA-08/INV-16: re-read parent preset live so mid-run tightening bounds the child.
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
      logger.error("a delegated run crashed", { runId, error: errorName(e) });
      const crashed: ErrorInfo = {
        code: "internal",
        message: "the delegated run failed",
      };
      try {
        return finish(userId, child.id, "failed", crashed);
      } catch (again) {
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
    costTracker.recordChildUsage(ended.usage);
    state.markTainted(childTaintFrom(ended));
    const status = statusFromRun(ended.status);
    note(
      status === "ok" ? "info" : "warn",
      `${clip(target.name, 80)} ${status === "ok" ? "reported back" : "did not finish"}`,
    );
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
    const error = childErrorFrom(
      status,
      ended.error,
      DELEGATE_TOOL,
      "the delegated run failed",
      "internal",
    );
    return tracked.finish({ status, output, error, source: "model" });
  }

  async function executeOrder(
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ): Promise<FencedToolContent> {
    const wanted = String(args.bot ?? "");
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
    const tracked = track(ORDER_TOOL, args, auditBase);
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
          text: String(args.instruction ?? ""),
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
      const err = {
        code: "order_failed",
        message: "the ordered run did not start",
      };
      return tracked.finish({
        status: "error",
        output: "",
        error: err,
        source: "model",
        fenced: refusal(err.code, err.message),
      });
    }
    note("info", `asked ${clip(target.name, 80)}`);
    let output = `Asked ${clip(target.name, 80)} to act in your chat with it. Its reply will appear there.`;
    let status: "ok" | "error" | "cancelled" = "ok";
    let error: ErrorInfo | undefined;
    if (args.wait === true) {
      const ended = await sent.done;
      const answer = storage.messages
        .listByConversation(userId, sent.conversationId, { limit: 100 })
        .findLast((m) => m.role === "assistant" && m.runId === sent.runId);
      state.markTainted(childTaintFrom(ended));
      status = statusFromRun(ended.status);
      if (ended.status === "succeeded" && answer) {
        output = clip(
          untrustedText(
            answer.text,
            foundIn({ kind: "tool", tool: ORDER_TOOL }),
          ),
          LIMITS.toolOutput,
        );
      } else {
        error = childErrorFrom(
          status,
          ended.error,
          ORDER_TOOL,
          "the ordered run did not answer",
          "order_failed",
        );
        if (status === "cancelled") {
          error = { code: "cancelled", message: "the ordered run was stopped" };
        }
      }
    }
    return tracked.finish({ status, output, error, source: "model" });
  }

  return {
    executeChildConversation,
    executeSubagent,
    executeDelegation,
    executeOrder,
  };
}
