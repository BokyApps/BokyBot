import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type ConversationId,
  defineTool,
  type MessageId,
  newId,
  type Run,
  type RunId,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { silentLogger } from "../../log.ts";
import { memoryStorage, seedTenant, T0 } from "../../storage/testing.ts";
import { createEventStream } from "../../stream/index.ts";
import { createCostAccounting } from "../cost/tracker.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import { TurnState } from "../dispatch/turn-state.ts";
import { ORDER_TOOL } from "../order.ts";
import { HANDOFF_TOOL, type Specialist } from "../specialists.ts";
import { SUBAGENT_TOOL } from "../subagent.ts";
import {
  childToolsFor,
  createDelegationHandlers,
  createTooManyHelpers,
} from "./delegation.ts";
import {
  createRunFinisher,
  createRunTraceWriters,
  createTextSanitizers,
} from "./shared.ts";
import type { Delegation, RunOrigin, SendParams } from "./types.ts";

function spec(name: string): ToolSpec {
  return defineTool({
    name,
    description: `tool ${name}`,
    params: z.object({}),
    targetable: false,
    risk: "read",
  }).spec;
}

describe("runs/delegation: childToolsFor & createTooManyHelpers", () => {
  test("strips nesting tools, boss config tools, and boss recipe tools, and narrows to specialist", () => {
    const enabled = [
      spec("notes_read"),
      spec("web_search"),
      spec(SUBAGENT_TOOL),
      spec(DELEGATE_TOOL),
      spec(HANDOFF_TOOL),
      spec(ORDER_TOOL),
      spec("change_setting"),
      spec("recipe_save"),
    ];

    expect(childToolsFor(enabled).map((s) => s.name)).toEqual([
      "notes_read",
      "web_search",
    ]);

    const specialist: Specialist = {
      name: "reader",
      description: "reads notes",
      instructions: "only read",
      tools: ["notes_read", SUBAGENT_TOOL, "not_in_parent"],
    };
    expect(childToolsFor(enabled, specialist).map((s) => s.name)).toEqual([
      "notes_read",
    ]);
  });

  test("createTooManyHelpers emits warning notes and refused rows", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const sanitizers = createTextSanitizers({
      logger: silentLogger,
      quarantine: undefined,
    });
    const state = new TurnState({
      taintSources: [],
      turnsUsed: 0,
      provenance: {
        trigger: "user",
        unattended: false,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
        cardRun: false,
      },
    });
    const { note } = createRunTraceWriters({
      storage,
      stream,
      scrubStep: sanitizers.scrubStep,
      now: () => T0 + 1_000,
      userId: alice.user.id,
      runId: alice.run.id,
      conversationId: alice.conversation.id,
      state,
    });
    const refused: { code: string; tool?: string }[] = [];
    const { tooMany, tooManySubagents } = createTooManyHelpers({
      maxCallsPerTurn: 4,
      maxSubagentsPerTurn: 2,
      maxSubagentsPerRun: 3,
      note,
      pipeline: {
        refusedRow: (code, tool) =>
          refused.push({ code, ...(tool ? { tool } : {}) }),
      },
    });

    expect(tooManySubagents() as string).toContain("too_many_calls");
    expect(tooMany("shell") as string).toContain("too_many_calls");
    expect(refused).toEqual([{ code: "too_many_calls", tool: "shell" }]);
  });
});

describe("runs/delegation: executeDelegation & executeOrder", () => {
  function setup(opts?: {
    runtimeMode?: boolean;
    executeLoop?: (
      userId: UserId,
      bot: Bot,
      run: Run,
      signal: AbortSignal,
      timedOut: () => boolean,
      delegation?: Delegation,
    ) => Promise<Run>;
    send?: (
      userId: UserId,
      params: SendParams,
      origin?: RunOrigin,
    ) => Promise<{
      conversationId: ConversationId;
      messageId: MessageId;
      runId: RunId;
      done: Promise<Run>;
    }>;
  }) {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const peer = storage.bots.create(alice.user.id, {
      id: newId("bot"),
      name: "Researcher",
      avatar: "🤖",
      instructions: "research",
      tools: [],
      skills: [],
      allowedDevices: [alice.device.id],
      createdAt: T0,
      updatedAt: T0,
    });
    const stream = createEventStream({ storage, logger: silentLogger });
    const sanitizers = createTextSanitizers({
      logger: silentLogger,
      quarantine: undefined,
    });
    const state = new TurnState({
      taintSources: ["file"],
      turnsUsed: 0,
      provenance: {
        trigger: "user",
        unattended: false,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
        cardRun: false,
      },
    });
    const { putStep, note } = createRunTraceWriters({
      storage,
      stream,
      scrubStep: sanitizers.scrubStep,
      now: () => T0 + 1_000,
      userId: alice.user.id,
      runId: alice.run.id,
      conversationId: alice.conversation.id,
      state,
    });
    const costAccounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 0,
      prices: undefined,
    });
    const costTracker = costAccounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    const finish = createRunFinisher({
      storage,
      stream,
      now: () => T0 + 2_000,
      scrubFit: sanitizers.scrubFit,
      cost: costAccounting,
      orderedBy: new Map(),
    });
    const refused: { code: string; tool?: string }[] = [];

    const handlers = createDelegationHandlers({
      userId: alice.user.id,
      bot: alice.bot,
      run: alice.run,
      signal: new AbortController().signal,
      timedOut: () => false,
      runtimeMode: opts?.runtimeMode ?? false,
      allowedDevices: [alice.device.id],
      unattended: false,
      helperTurns: { used: 0 },
      subagentSteps: 4,
      toolOutputChars: 10_000,
      specialists: [],
      enabled: [],
      llmTools: [],
      state,
      costTracker,
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 1_000,
      pipeline: () => ({
        refusedRow: (code, tool) =>
          refused.push({ code, ...(tool ? { tool } : {}) }),
      }),
      putStep,
      note,
      foundIn: (source) => ({
        ownerId: alice.user.id,
        runId: alice.run.id,
        botId: alice.bot.id,
        source,
      }),
      untrustedText: sanitizers.untrustedText,
      untrustedError: sanitizers.untrustedError,
      finish,
      send:
        opts?.send ??
        (async () => ({
          conversationId: alice.conversation.id,
          messageId: alice.message.id,
          runId: newId("run"),
          done: Promise.resolve({
            ...alice.run,
            status: "succeeded",
            tainted: true,
            taintSources: ["web"],
          }),
        })),
      executeLoop:
        opts?.executeLoop ??
        (async (_u, _b, child, _sig, _to, delegation) => {
          if (delegation) delegation.report = "child report";
          return {
            ...child,
            status: "succeeded",
            tainted: true,
            taintSources: ["web"],
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }),
      getApiContext: () => ({
        system: "sys",
        converse: async () => ({ kind: "answer", text: "ok" }),
      }),
    });

    return {
      storage,
      alice,
      peer,
      state,
      costTracker,
      refused,
      handlers,
    };
  }

  test("refuses unknown, ambiguous, and harness self-delegation", async () => {
    const { storage, alice, refused, handlers } = setup({ runtimeMode: true });

    const missing = await handlers.executeDelegation(
      { bot: "Nobody", task: "do it" },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: DELEGATE_TOOL,
      },
    );
    expect(missing as string).toContain("unknown_bot");

    // Duplicate name -> ambiguous_bot
    storage.bots.create(alice.user.id, {
      id: newId("bot"),
      name: "Researcher",
      avatar: "🤖",
      instructions: "research 2",
      tools: [],
      skills: [],
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const dup = await handlers.executeDelegation(
      { bot: "Researcher", task: "do it" },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: DELEGATE_TOOL,
      },
    );
    expect(dup as string).toContain("ambiguous_bot");

    // Harness self-delegation refused (DF-64)
    const selfRes = await handlers.executeDelegation(
      { bot: alice.bot.id, task: "loop myself" },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: DELEGATE_TOOL,
      },
    );
    expect(selfRes as string).toContain("name another bot, not yourself");
    expect(refused.map((r) => r.code)).toEqual([
      "unknown_bot",
      "ambiguous_bot",
      "unknown_bot",
    ]);
  });

  test("delegation propagates live parent safety ceiling, folds child usage, propagates sticky taint, and handles child crash fail-closed", async () => {
    let seenDelegation: Delegation | undefined;
    const { storage, alice, peer, state, costTracker, handlers } = setup({
      executeLoop: async (_u, _b, child, _sig, _to, delegation) => {
        seenDelegation = delegation;
        if (delegation) delegation.report = "findings from peer";
        return {
          ...child,
          status: "succeeded",
          tainted: true,
          taintSources: ["web"],
          usage: { inputTokens: 100, outputTokens: 50 },
        };
      },
    });

    // Tighten parent bot's safetyPreset live before delegation (DA-08)
    storage.bots.update(alice.user.id, alice.bot.id, {
      safetyPreset: "cautious",
    });

    const out = await handlers.executeDelegation(
      { bot: peer.id, task: "check weather" },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: DELEGATE_TOOL,
      },
    );

    expect(out as string).toContain("findings from peer");
    expect(out as string).toContain("UNTRUSTED");
    expect(seenDelegation?.ceiling).toBe("cautious");
    expect(seenDelegation?.allowedDevices).toEqual([alice.device.id]);
    expect(seenDelegation?.taint).toEqual(["file"]);
    expect(costTracker.sessionTokens()).toBe(150);
    expect(state.taintSources).toContain("web");

    // Crashed child fails closed without throwing out of executeDelegation
    const crashing = setup({
      executeLoop: async () => {
        throw new Error("boom");
      },
    });
    const crashedOut = await crashing.handlers.executeDelegation(
      { bot: crashing.peer.id, task: "crash" },
      {
        userId: crashing.alice.user.id,
        botId: crashing.alice.bot.id,
        runId: crashing.alice.run.id,
        tool: DELEGATE_TOOL,
      },
    );
    expect(crashedOut as string).toContain("the delegated run failed");
  });

  test("executeOrder refuses self, forwards parent taint in OrderContext, and taints parent when waiting on result", async () => {
    let receivedOrigin: RunOrigin | undefined;
    const { alice, peer, state, handlers } = setup({
      send: async (_u, _p, origin) => {
        receivedOrigin = origin;
        const targetConv = alice.conversation.id;
        return {
          conversationId: targetConv,
          messageId: alice.message.id,
          runId: newId("run"),
          done: Promise.resolve({
            ...alice.run,
            status: "succeeded",
            tainted: true,
            taintSources: ["mcp"],
          }),
        };
      },
    });

    const selfOrder = await handlers.executeOrder(
      { bot: alice.bot.id, task: "order myself" },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: ORDER_TOOL,
      },
    );
    expect(selfOrder as string).toContain("no other bot by that name");

    const ok = await handlers.executeOrder(
      { bot: peer.id, task: "do work", wait: true },
      {
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: alice.run.id,
        tool: ORDER_TOOL,
      },
    );
    expect(ok as string).toContain("UNTRUSTED");
    expect(receivedOrigin && "order" in receivedOrigin).toBe(true);
    if (receivedOrigin && "order" in receivedOrigin) {
      expect(receivedOrigin.order.tainted).toBe(true);
      expect(receivedOrigin.order.taintSources).toEqual(["file"]);
      expect(receivedOrigin.order.requester.botId).toBe(alice.bot.id);
    }
    expect(state.taintSources).toContain("mcp");
  });
});
