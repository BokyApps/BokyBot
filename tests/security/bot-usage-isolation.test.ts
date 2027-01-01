/**
 * Multi-user, cross-bot, Room, and dispatch-pipeline security tests for `usage_summary`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type BotId,
  type ConversationId,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { createToolExecutionPipeline } from "../../packages/hub/src/agent/dispatch/pipeline.ts";
import { TurnState } from "../../packages/hub/src/agent/dispatch/turn-state.ts";
import {
  createToolCatalogue,
  prepareRunTools,
} from "../../packages/hub/src/agent/runs/tools.ts";
import type { AgentLoopOptions } from "../../packages/hub/src/agent/runs/types.ts";
import { isExternalPrivateReadDenied } from "../../packages/hub/src/approvals/external-scopes.ts";
import { createApprovals } from "../../packages/hub/src/approvals/service.ts";
import { silentLogger } from "../../packages/hub/src/log.ts";
import { tasksRepo } from "../../packages/hub/src/projects/repo.ts";
import { runtimeUsageTools } from "../../packages/hub/src/runtimes/bot-usage.ts";
import type { Storage } from "../../packages/hub/src/storage/index.ts";
import { createEventStream } from "../../packages/hub/src/stream/event-stream.ts";
import type { HubToolContext } from "../../packages/hub/src/tools/types.ts";
import {
  memoryStorage,
  seedTenant,
} from "../../packages/hub/testing/storage/testing.ts";

const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
});

const NOW = Date.parse("2027-01-01T12:00:00.000Z");

function ctxFor(
  userId: UserId,
  bot: HubToolContext["bot"],
  conversationId: ConversationId,
  extra: Partial<HubToolContext> = {},
): HubToolContext {
  return {
    userId,
    bot,
    allowedDevices: "all",
    runId: newId("run"),
    callId: newId("toolCall"),
    conversationId,
    tainted: false,
    signal: new AbortController().signal,
    progress: () => {},
    model: "test-model",
    ...extra,
  };
}

function seedTaskWithRun(
  storage: Storage,
  input: {
    userId: UserId;
    botId: BotId;
    title: string;
    sourceConversationId?: ConversationId;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
  },
) {
  const convId = newId("conversation");
  storage.conversations.create(input.userId, {
    id: convId,
    botId: input.botId,
    title: input.title,
    kind: "topic",
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
  });
  const taskId = newId("task");
  tasksRepo(storage.db).insert({
    id: taskId,
    userId: input.userId,
    botId: input.botId,
    conversationId: convId,
    ...(input.sourceConversationId
      ? { sourceConversationId: input.sourceConversationId }
      : {}),
    title: input.title,
    prompt: "TOP_SECRET_PROMPT_VALUE",
    state: "settled",
    createdBy: { kind: "user" },
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    settledAt: NOW - 30_000,
  });
  storage.runs.create(input.userId, {
    id: newId("run"),
    conversationId: convId,
    botId: input.botId,
    status: "succeeded",
    trigger: "task",
    tainted: false,
    taintSources: [],
    usage: {
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costUsd: input.costUsd,
    },
    startedAt: NOW - 50_000,
    finishedAt: NOW - 40_000,
  });
  return { taskId, conversationId: convId };
}

describe("usage_summary security & multi-tenant isolation", () => {
  test("strictly isolates users sharing the same bot (no cross-user chats, tasks, costs, or existence oracle)", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");

    // Alice shares her bot (Ogre) with Bob.
    const sharedOgre = storage.bots.update(alice.user.id, alice.bot.id, {
      name: "Ogre",
      visibility: "shared",
      sharedWith: [bob.user.id],
      updatedAt: NOW,
    });
    if (!sharedOgre) throw new Error("failed to share bot");

    // Alice has private chats, messages, and a private task on Ogre.
    storage.messages.create(alice.user.id, {
      id: newId("message"),
      conversationId: alice.conversation.id,
      role: "user",
      text: "ALICE_PRIVATE_MESSAGE_BODY",
      final: true,
      createdAt: NOW - 50_000,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: sharedOgre.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: { inputTokens: 90_000, outputTokens: 10_000, costUsd: 4.56 },
      startedAt: NOW - 40_000,
      finishedAt: NOW - 35_000,
    });
    const aliceTask = seedTaskWithRun(storage, {
      userId: alice.user.id,
      botId: sharedOgre.id,
      title: "Alice Private Payroll Audit",
      costUsd: 7.89,
      inputTokens: 80_000,
      outputTokens: 20_000,
    });

    // Bob chats with the SAME shared Ogre bot.
    const bobConvId = newId("conversation");
    storage.conversations.create(bob.user.id, {
      id: bobConvId,
      botId: sharedOgre.id,
      title: "Bob Chat",
      createdAt: NOW - 30_000,
      updatedAt: NOW - 20_000,
    });
    storage.runs.create(bob.user.id, {
      id: newId("run"),
      conversationId: bobConvId,
      botId: sharedOgre.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: { inputTokens: 1_000, outputTokens: 200, costUsd: 0.01 },
      startedAt: NOW - 20_000,
      finishedAt: NOW - 15_000,
    });

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary");

    // 1. Bob's summary only sees Bob's own $0.01 run, never Alice's $4.56 or $7.89.
    const bobSummary = await tool.run(
      { scope: "summary" },
      ctxFor(bob.user.id, sharedOgre, bobConvId),
    );
    expect(bobSummary.status).toBe("ok");
    expect(bobSummary.output).not.toContain("Alice");
    expect(bobSummary.output).not.toContain("Payroll");
    expect(bobSummary.output).not.toContain("4.56");
    expect(bobSummary.output).not.toContain("7.89");
    expect(bobSummary.output).not.toContain("ALICE_PRIVATE_MESSAGE_BODY");
    expect(bobSummary.output).not.toContain("TOP_SECRET_PROMPT_VALUE");
    const parsedSummary = JSON.parse(bobSummary.output);
    expect(parsedSummary.totals.costUsd).toBe(0.01);
    expect(parsedSummary.totals.totalTokens).toBe(1_200);
    expect(parsedSummary.taskCount).toBe(0);

    // 2. Bob probing Alice's exact taskId gets the exact same not-found response as a bogus ID.
    const probeReal = await tool.run(
      { scope: "task", taskId: aliceTask.taskId },
      ctxFor(bob.user.id, sharedOgre, bobConvId),
    );
    const probeFake = await tool.run(
      { scope: "task", taskId: newId("task") },
      ctxFor(bob.user.id, sharedOgre, bobConvId),
    );
    expect(probeReal.output).toBe(probeFake.output);
    expect(JSON.parse(probeReal.output).found).toBe(false);

    // 3. Bob searching Alice's task title returns found: false.
    const probeTitle = await tool.run(
      { scope: "task", query: "Payroll" },
      ctxFor(bob.user.id, sharedOgre, bobConvId),
    );
    expect(JSON.parse(probeTitle.output).found).toBe(false);

    // 4. Bob passing Alice's conversationId in context gets zero runs and no title.
    const probeConv = await tool.run(
      { scope: "current_chat" },
      ctxFor(bob.user.id, sharedOgre, alice.conversation.id),
    );
    expect(JSON.parse(probeConv.output).usage.runCount).toBe(0);
    expect(probeConv.output).not.toContain("4.56");
  });

  test("strictly isolates sibling bots owned by the same user (never leaks another bot's usage or child tasks)", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");

    const alfred = storage.bots.create(alice.user.id, {
      id: newId("bot"),
      name: "Alfred",
      avatar: "preset:boss",
      instructions: "Research.",
      tools: [],
      allowedDevices: "all",
      createdAt: NOW - 100_000,
      updatedAt: NOW - 100_000,
    });

    const ogreTask = seedTaskWithRun(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Ogre parent task",
      costUsd: 0.25,
      inputTokens: 5_000,
      outputTokens: 1_000,
    });
    // Alfred has a task whose sourceConversationId points to Ogre's task, plus its own chat.
    const alfredTask = seedTaskWithRun(storage, {
      userId: alice.user.id,
      botId: alfred.id,
      title: "Alfred Secret Research",
      sourceConversationId: ogreTask.conversationId,
      costUsd: 9.99,
      inputTokens: 200_000,
      outputTokens: 50_000,
    });

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary");

    // Ogre's task rollup excludes Alfred's child task completely.
    const ogreTaskRes = await tool.run(
      { scope: "task", taskId: ogreTask.taskId },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    const ogreTaskData = JSON.parse(ogreTaskRes.output);
    expect(ogreTaskData.usage.costUsd).toBe(0.25);
    expect(ogreTaskData.childTaskCount).toBe(0);
    expect(ogreTaskRes.output).not.toContain("Alfred");
    expect(ogreTaskRes.output).not.toContain("9.99");

    // Ogre cannot inspect Alfred's task by ID or title.
    const crossTask = await tool.run(
      { scope: "task", taskId: alfredTask.taskId },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(JSON.parse(crossTask.output).found).toBe(false);

    // Ogre's bot-wide summary never includes Alfred's $9.99.
    const ogreSummary = await tool.run(
      { scope: "summary" },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(JSON.parse(ogreSummary.output).totals.costUsd).toBe(0.25);
    expect(ogreSummary.output).not.toContain("Alfred");
  });

  test("blocks usage_summary in multi-user Rooms and external app runs", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: { inputTokens: 10_000, outputTokens: 2_000, costUsd: 1.23 },
      startedAt: NOW - 10_000,
      finishedAt: NOW - 5_000,
    });

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary");

    // Every scope is refused when roomRun === true.
    for (const scope of ["current_chat", "task", "summary", "chats"] as const) {
      const roomRes = await tool.run(
        { scope },
        ctxFor(alice.user.id, alice.bot, alice.conversation.id, {
          roomRun: true,
        }),
      );
      expect(roomRes.status).toBe("error");
      expect(roomRes.error?.code).toBe("forbidden");
      expect(roomRes.output).not.toContain("1.23");
    }

    // External app runs are also refused inside the tool and by external-scopes.
    const extRes = await tool.run(
      { scope: "summary" },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id, {
        externalApp: true,
      }),
    );
    expect(extRes.status).toBe("error");
    expect(extRes.error?.code).toBe("forbidden");
    expect(isExternalPrivateReadDenied("usage_summary", [])).toBe(true);
    expect(isExternalPrivateReadDenied("usage_summary", ["chat"])).toBe(false);

    // prepareRunTools excludes usage_summary on external / room runs.
    const stream = createEventStream({ storage, logger: silentLogger });
    const options: AgentLoopOptions = {
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("not used");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    };
    const tools = createToolCatalogue(options, []);
    const externalPrepared = prepareRunTools({
      options,
      tools,
      userId: alice.user.id,
      bot: alice.bot,
      conversationId: alice.conversation.id,
      allowedDevices: alice.bot.allowedDevices,
      unattended: false,
      fromRoutine: false,
      delegation: undefined,
      fromHandoff: undefined,
      handoffDepth: 0,
      maxHandoffs: 3,
      runtimeBrain: undefined,
      external: true,
      externalReadScopes: [],
    });
    expect(externalPrepared.enabled.map((s) => s.name)).not.toContain(
      "usage_summary",
    );
    expect(externalPrepared.runTools.has("usage_summary")).toBe(false);
  });

  test("executes through ToolExecutionPipeline as trusted non-tainting Hub data with zero Approval Card friction in Paranoid mode", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const approvals = createApprovals({
      storage,
      stream,
      logger: silentLogger,
      now: () => NOW,
    });

    // Seed a prior priced run in the conversation.
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 4_000,
        outputTokens: 1_000,
        cachedInputTokens: 3_000,
        costUsd: 0.015,
      },
      startedAt: NOW - 20_000,
      finishedAt: NOW - 15_000,
    });

    const activeRun = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "user",
      tainted: false,
      taintSources: [],
      startedAt: NOW,
    });

    const [usageTool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!usageTool) throw new Error("missing usage_summary");

    const state = new TurnState({
      provenance: {
        trigger: "user",
        unattended: false,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
      },
      taintSources: [],
    });

    const pipeline = createToolExecutionPipeline({
      userId: alice.user.id,
      bot: alice.bot,
      run: activeRun,
      state,
      signal: new AbortController().signal,
      storage,
      logger: silentLogger,
      now: () => NOW,
      authorize: (call) => approvals.authorize(call),
      router: {
        call: async () => {
          throw new Error("not used");
        },
      },
      browserHelp: undefined,
      desktopHelp: undefined,
      sandboxCeiling: undefined,
      modelInUse: () => "test-model",
      ceiling: undefined,
      allowedDevices: alice.bot.allowedDevices,
      directory: {
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      },
      enabled: [usageTool.def.spec],
      runTools: new Map([[usageTool.def.spec.name, usageTool]]),
      deviceToolNames: [],
      presetTools: () => [],
      toolOutputChars: 16_000,
      putStep: (step) =>
        storage.traceSteps.put(alice.user.id, {
          ...step,
          runId: activeRun.id,
          conversationId: activeRun.conversationId,
        }),
      note: () => {},
      foundIn: (source) => ({
        userId: alice.user.id,
        ownerId: alice.user.id,
        botId: alice.bot.id,
        runId: activeRun.id,
        source,
      }),
      untrustedText: (t) => t,
      untrustedError: (e) => e,
      held: (t) => t,
      scrub: (t) => t,
      notFound: () => new Error("not found"),
      special: {
        subagent: async () => {
          throw new Error("not used");
        },
        delegate: async () => {
          throw new Error("not used");
        },
        order: async () => {
          throw new Error("not used");
        },
      },
    });

    const rawResult = await pipeline.dispatchCall(
      {
        callId: newId("toolCall"),
        name: "usage_summary",
        args: { scope: "current_chat" },
      },
      [usageTool.def.spec],
      0,
    );

    const parsed = JSON.parse(rawResult) as {
      status: string;
      trust: string;
      output: string;
    };
    expect(parsed.status).toBe("ok");
    expect(parsed.trust).toBe("trusted");
    // Run stays completely untainted and zero approvals were created.
    expect(state.tainted).toBe(false);
    expect(state.taintSources).toEqual([]);
    expect(
      storage.approvals.list(alice.user.id, { status: "pending" }),
    ).toEqual([]);
    expect(JSON.parse(parsed.output).usage.costUsd).toBe(0.015);
  });
});
