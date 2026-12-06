/**
 * RF-11: Card run-origin strategy (H-67, H-76, H-77, H-79, H-80).
 *
 * A card run is an archived, fixed-tool, initially tainted run whose model is its tier's
 * model (never the placeholder bot's). It supports checkpointing after every model turn
 * and tool batch, parking on shutdown, and resuming under the same run/conversation/callIds
 * so pending approvals are met rather than re-asked.
 */

import {
  type Bot,
  newId,
  type Run,
  type RunId,
  type ToolSpec,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { BOSS_CONFIG_TOOLS } from "../../bots/config-tools.ts";
import { BOSS_RECIPE_TOOLS } from "../../capabilities/recipes/boss.ts";
import type { Logger } from "../../log.ts";
import type { LlmMessage } from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";
import type { HubTool } from "../../tools/types.ts";
import { appendToolResults } from "../dispatch/messages.ts";
import type { ToolExecutionPipeline } from "../dispatch/pipeline.ts";
import { type FencedToolContent, hubAuthored } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import { harnessOf } from "../harness/helpers.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { MESSAGE_TEXT, titleFrom } from "./shared.ts";
import {
  type ActiveRun,
  type CardContext,
  type CardRunSpec,
  type CardRunStarted,
  type FinishRunFn,
  type ResolvedModel,
  type RunLoopFn,
  UNFINISHED,
} from "./types.ts";

/**
 * H-67 / OB-52: returns the fixed tool specs a card run may use, stripping any settings
 * or recipe tools even if a caller's spec somehow included one.
 */
export function cardEnabledTools(tools: readonly HubTool[]): ToolSpec[] {
  return tools
    .map((t) => t.def.spec)
    .filter(
      (s) =>
        !["subagent", "delegate", "handoff", "order"].includes(s.name) &&
        !BOSS_CONFIG_TOOLS.has(s.name) &&
        !BOSS_RECIPE_TOOLS.has(s.name),
    );
}

/**
 * H-67 / INV-15: builds a card run's opening messages and initial taint. A fresh run sees
 * its card text fenced as untrusted model content; a resumed run restores its checkpoint.
 */
export function cardInitialMessages(card: CardContext): {
  messages: LlmMessage[];
  taint: TrustSource[];
} {
  return {
    messages: card.spec.resume?.messages ?? [
      {
        role: "user",
        content: fenceUntrusted("model", cleanUntrusted(card.task)),
      } as LlmMessage,
    ],
    taint: ["model"],
  };
}

/** H-67: saves a card run's conversation checkpoint, tolerating checkpoint callback errors. */
export function checkpointCardRun(params: {
  card: CardContext | undefined;
  messages: LlmMessage[];
  turnsUsed: number;
  runId: RunId;
  logger: Logger;
}): void {
  const { card, messages, turnsUsed, runId, logger } = params;
  if (!card?.spec.checkpoint) return;
  try {
    card.spec.checkpoint({
      messages: messages.slice(1),
      turns: turnsUsed,
    });
  } catch (e) {
    // The run goes on: only a restart in the meantime would lose its place.
    logger.warn("a card run's checkpoint failed", {
      runId,
      error: errorName(e),
    });
  }
}

/**
 * H-67 / H-77: when a card run resumes from a checkpoint whose last message is an
 * assistant turn with tool calls, executes those pending calls under their original
 * callIds before taking another model turn so an approval one raised is met, not re-asked.
 * Returns `false` if the run aborted while executing them.
 */
export async function resumePendingCardToolCalls(params: {
  card: CardContext | undefined;
  messages: LlmMessage[];
  enabled: readonly ToolSpec[];
  maxCallsPerTurn: number;
  signal: AbortSignal;
  pipeline: Pick<ToolExecutionPipeline, "dispatchCall">;
  tooMany: (tool?: string) => FencedToolContent;
  scrub: (text: string) => string;
}): Promise<boolean> {
  const {
    card,
    messages,
    enabled,
    maxCallsPerTurn,
    signal,
    pipeline,
    tooMany,
    scrub,
  } = params;
  const last = messages.at(-1);
  if (!card?.spec.resume || last?.role !== "assistant" || !last.toolCalls) {
    return true;
  }
  const results: FencedToolContent[] = [];
  for (const [i, call] of last.toolCalls.entries()) {
    if (signal.aborted) break;
    results.push(
      i >= maxCallsPerTurn
        ? tooMany(call.name)
        : await pipeline.dispatchCall(call, enabled, 0),
    );
  }
  if (signal.aborted) return false;
  appendToolResults(messages, last.toolCalls, results, {
    scrub,
    missing: () => hubAuthored(""),
  });
  return true;
}

/** Remaining turn budget for a card run (H-67), subtracting turns taken before parking. */
export function cardRemainingTurns(
  card: CardContext,
  state: TurnState,
  defaultMaxSteps: number,
): number {
  return Math.max(0, (card.spec.maxTurns ?? defaultMaxSteps) - state.turnsUsed);
}

export interface CardRunnerDeps {
  storage: Pick<Storage, "conversations" | "messages" | "runs">;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  now: () => number;
  /** OB-103: undefined for no wall-clock limit, the default. */
  maxRunMs: number | undefined;
  active: Map<RunId, ActiveRun>;
  held: (text: string, found: HoldContext) => string;
  finish: FinishRunFn;
  executeLoop: RunLoopFn;
}

/**
 * H-67: validates and returns the run a parked card run resumes. Only an unfinished run
 * belonging to this user and worn by the card run's own archived bot may be resumed.
 */
export function resumableCardRun(params: {
  storage: Pick<Storage, "runs">;
  active: ReadonlyMap<RunId, ActiveRun>;
  userId: UserId;
  runId: RunId;
  bot: Bot;
}): Run {
  const { storage, active, userId, runId, bot } = params;
  const run = storage.runs.get(userId, runId);
  if (
    !run ||
    !UNFINISHED.includes(run.status) ||
    active.has(runId) ||
    run.botId !== bot.id ||
    bot.archivedAt === undefined
  ) {
    throw new Error("card run: nothing to resume");
  }
  // A Hub that died mid-ask left the run waiting: it runs again, and asks again.
  return run.status === "running"
    ? run
    : (storage.runs.update(userId, runId, { status: "running" }) ?? run);
}

/**
 * H-67: starts (or resumes) a card run. Registers it in `active` with `card: true` and a
 * `park` hook so shutdown pauses it without cancelling.
 */
export function startCardRun(
  deps: CardRunnerDeps,
  userId: UserId,
  spec: CardRunSpec,
): CardRunStarted {
  const {
    storage,
    stream,
    logger,
    now,
    maxRunMs,
    active,
    held,
    finish,
    executeLoop,
  } = deps;
  const bot = spec.bot;
  // H-64: a credential a planner wrote into the card is held before it is stored or sent:
  // the run, the model and the record get the placeholder.
  const task = held(spec.task, {
    ownerId: userId,
    runId: spec.runId,
    botId: bot.id,
    source: { kind: "message" },
  });
  const run = spec.resume
    ? resumableCardRun({ storage, active, userId, runId: spec.runId, bot })
    : createCardRun();

  function createCardRun(): Run {
    const at = now();
    const conversationId = newId("conversation");
    const messageId = newId("message");
    return stream.commit((emit) => {
      // Archived from the start: a card's conversation is its run's record, not a chat the
      // owner types into. `runRecord` keeps OB-66's purge and expiry sweep off it.
      const conversation = storage.conversations.create(
        userId,
        {
          id: conversationId,
          botId: bot.id,
          title: titleFrom(spec.title),
          createdAt: at,
          updatedAt: at,
          archivedAt: at,
        },
        { runRecord: true },
      );
      emit(userId, { type: "conversation.created", data: { conversation } });
      const message = storage.messages.create(userId, {
        id: messageId,
        conversationId,
        role: "user",
        text: clip(task, MESSAGE_TEXT),
        final: true,
        createdAt: at,
      });
      emit(userId, { type: "message.created", data: { message } });
      // INV-10: a card run starts tainted.
      const started = storage.runs.create(userId, {
        id: spec.runId,
        conversationId,
        botId: bot.id,
        triggerMessageId: messageId,
        status: "running",
        startedAt: at,
        tainted: true,
        taintSources: ["model"],
      });
      emit(userId, { type: "run.started", data: { run: started } });
      return started;
    });
  }

  const conversationId = run.conversationId;
  const controller = new AbortController();
  let timedOut = false;
  // OB-103: no deadline unless the spec or the loop sets one; the progress check looks in.
  const limit = spec.maxRunMs ?? maxRunMs;
  const deadline =
    limit === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, limit);
  let turns = 0;
  let parked = false;
  // H-79: zero-result detection needs to know whether any call ever worked.
  let modelCalls = 0;
  let sharedTurns = spec.resume?.turns ?? 0;
  const budgetModel = (model: ResolvedModel): ResolvedModel => ({
    ...model,
    llm: {
      async *stream(request) {
        if (sharedTurns >= (spec.maxTurns ?? 16)) {
          yield {
            type: "error",
            message: "The card used its model turn budget",
          };
          return;
        }
        sharedTurns += 1;
        yield* model.llm.stream(request);
      },
    },
    ...(model.fallbacks
      ? { fallbacks: () => model.fallbacks?.().map(budgetModel) ?? [] }
      : {}),
  });
  let modelErrors = 0;
  // H-80: the run's final text, for the outcome contract.
  let answer: string | undefined;
  const usesApiBudget =
    spec.allowSubagent === true &&
    spec.model !== null &&
    !(spec.workerBot && harnessOf(spec.workerBot));
  const card: CardContext = {
    spec:
      usesApiBudget && spec.model
        ? {
            ...spec,
            model: budgetModel(spec.model),
            ...(spec.checkpoint
              ? {
                  checkpoint: (state) =>
                    spec.checkpoint?.({ ...state, turns: sharedTurns }),
                }
              : {}),
          }
        : spec,
    task,
    // A resumed run reports only the turns it takes now: the rest were counted before.
    onTurn: (n) => {
      turns = n - (spec.resume?.turns ?? 0);
    },
    parked: () => parked,
    onAnswer: (text) => {
      answer = text;
    },
    onModelCall: (errored) => {
      modelCalls += 1;
      if (errored) modelErrors += 1;
    },
  };
  const ran = (async () => {
    try {
      return await executeLoop(
        userId,
        bot,
        run,
        controller.signal,
        () => timedOut,
        undefined,
        0,
        undefined,
        card,
      );
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      // Nothing outlives its run.
      controller.abort();
    }
  })().catch((e: unknown) => {
    logger.error("a card run crashed", {
      runId: run.id,
      error: errorName(e),
    });
    try {
      return finish(userId, run.id, "failed", {
        code: "internal",
        message: "the run failed unexpectedly",
      });
    } catch {
      return { ...run, status: "failed" as const, finishedAt: now() };
    }
  });
  active.set(run.id, {
    card: true,
    park: () => {
      parked = true;
    },
    userId,
    conversationId,
    botId: bot.id,
    controller,
    done: ran,
  });
  void ran.finally(() => active.delete(run.id));
  return {
    runId: run.id,
    conversationId,
    cancel: () => controller.abort(),
    done: ran.then((ended) => ({
      run: ended,
      turns: usesApiBudget ? sharedTurns - (spec.resume?.turns ?? 0) : turns,
      ...(answer === undefined ? {} : { answer }),
      modelCalls,
      modelErrors,
    })),
  };
}
