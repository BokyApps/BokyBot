import { afterEach, describe, expect, test } from "bun:test";
import {
  type BotId,
  type ConversationId,
  newId,
  type ProviderId,
  type RunId,
  type TaskId,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { tasksRepo } from "../projects/repo.ts";
import type { Storage } from "../storage/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { runtimeUsageTools } from "./bot-usage.ts";

const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
});

const DAY_MS = 86_400_000;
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

function seedTask(
  storage: Storage,
  input: {
    userId: UserId;
    botId: BotId;
    title: string;
    sourceConversationId?: ConversationId;
    state?: "working" | "settled";
    createdAt?: number;
    updatedAt?: number;
    settledAt?: number;
    brainOverride?: HubToolContext["bot"]["brain"];
  },
): { taskId: TaskId; conversationId: ConversationId } {
  const repo = tasksRepo(storage.db);
  const createdAt = input.createdAt ?? NOW - 2 * DAY_MS;
  const updatedAt = input.updatedAt ?? createdAt + 1_000;
  const convId = newId("conversation");
  storage.conversations.create(input.userId, {
    id: convId,
    botId: input.botId,
    title: input.title,
    kind: "topic",
    createdAt,
    updatedAt,
  });
  const taskId = newId("task");
  repo.insert({
    id: taskId,
    userId: input.userId,
    botId: input.botId,
    conversationId: convId,
    ...(input.sourceConversationId
      ? { sourceConversationId: input.sourceConversationId }
      : {}),
    title: input.title,
    prompt: "do the work",
    state: input.state ?? "settled",
    ...(input.brainOverride ? { brainOverride: input.brainOverride } : {}),
    createdBy: { kind: "user" },
    createdAt,
    updatedAt,
    ...(input.state === "working"
      ? {}
      : { settledAt: input.settledAt ?? updatedAt }),
  });
  return { taskId, conversationId: convId };
}

describe("usage_summary self-scoped read-only Hub tool", () => {
  test("reports current_chat exact tokens, cache rate, metered USD cost, model breakdown, in-flight runs, and auxiliary usage", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const providerId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      models: ["moonshotai/kimi-k2.5", "openai/gpt-5.4"],
      enabled: true,
      createdAt: NOW - 10 * DAY_MS,
    });

    // Run 1: metered with cached + cacheWrite + reasoning + auxiliary computerUse & judge
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: {
        kind: "api",
        providerId,
        model: "moonshotai/kimi-k2.5",
      },
      resolvedModel: "moonshotai/kimi-k2.5",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        cachedInputTokens: 7_500,
        cacheWriteInputTokens: 500,
        reasoningTokens: 400,
        costUsd: 0.0125,
        computerUse: {
          model: "gemini-decision-2",
          calls: 3,
          inputTokens: 1_500,
          outputTokens: 120,
          costUsd: 0.0005,
        },
        approvalJudge: {
          calls: 1,
          inputTokens: 800,
          outputTokens: 50,
          costUsd: 0.0002,
        },
      },
      startedAt: NOW - 60_000,
      finishedAt: NOW - 55_000,
    });

    // Run 2: different model on same provider
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: {
        kind: "api",
        providerId,
        model: "openai/gpt-5.4",
      },
      resolvedModel: "openai/gpt-5.4",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 5_000,
        outputTokens: 1_000,
        cachedInputTokens: 2_500,
        costUsd: 0.025,
      },
      startedAt: NOW - 30_000,
      finishedAt: NOW - 25_000,
    });

    // Run 3: currently running turn without usage yet
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "running",
      brain: {
        kind: "api",
        providerId,
        model: "moonshotai/kimi-k2.5",
      },
      trigger: "user",
      tainted: false,
      taintSources: [],
      startedAt: NOW - 1_000,
    });

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary tool");
    expect(tool.def.spec.name).toBe("usage_summary");
    expect(tool.def.spec.risk).toBe("read");
    expect(tool.def.spec.targetable).toBe(false);
    expect(tool.source).toBe("hub");
    expect(tool.taints).toBe(false);

    const res = await tool.run(
      {},
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(res.status).toBe("ok");
    const data = JSON.parse(res.output);

    expect(data.scope).toBe("current_chat");
    expect(data.conversation.id).toBe(alice.conversation.id);
    expect(data.conversation.isTask).toBe(false);
    expect(data.usage).toMatchObject({
      runCount: 4,
      runsWithUsage: 2,
      pricedRunCount: 2,
      unpricedRunCount: 0,
      inFlightRunCount: 2,
      pricingStatus: "metered",
      costUsd: 0.0375,
      inputTokens: 15_000,
      freshInputTokens: 4_500,
      cachedInputTokens: 10_000,
      cacheWriteInputTokens: 500,
      outputTokens: 3_000,
      reasoningTokens: 400,
      totalTokens: 18_000,
      cacheHitRatePct: 66.7,
    });
    expect(data.usage.auxiliary).toEqual({
      computerUse: {
        calls: 3,
        inputTokens: 1_500,
        outputTokens: 120,
        costUsd: 0.0005,
      },
      approvalJudge: {
        calls: 1,
        inputTokens: 800,
        outputTokens: 50,
        costUsd: 0.0002,
      },
    });
    expect(data.byModel).toHaveLength(2);
    // Sorted by USD spend desc: gpt-5.4 ($0.025) before kimi-k2.5 ($0.0125)
    expect(data.byModel[0]).toMatchObject({
      brain: "OpenRouter",
      model: "openai/gpt-5.4",
      costUsd: 0.025,
    });
    expect(data.byModel[1]).toMatchObject({
      brain: "OpenRouter",
      model: "moonshotai/kimi-k2.5",
      costUsd: 0.0125,
    });
  });

  test("looks up background tasks by ID or title query and rolls up child tasks and descendant runs", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const providerId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "NanoGPT",
      baseUrl: "https://nano-gpt.com/api/v1",
      auth: "api_key",
      models: ["deepseek/deepseek-v3.2"],
      enabled: true,
      createdAt: NOW - 10 * DAY_MS,
    });

    const parent = seedTask(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Probe robot vacuum on Asus LAN",
      createdAt: NOW - 3 * DAY_MS,
      updatedAt: NOW - 1 * DAY_MS,
    });
    const child = seedTask(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Scan LAN subnet worker",
      sourceConversationId: parent.conversationId,
      createdAt: NOW - 2 * DAY_MS,
      updatedAt: NOW - 1 * DAY_MS,
    });
    const grandchild = seedTask(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Check vacuum port 6668",
      sourceConversationId: child.conversationId,
      createdAt: NOW - 2 * DAY_MS + 10_000,
      updatedAt: NOW - 1 * DAY_MS,
    });
    const secondMatch = seedTask(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Robot vacuum firmware notes",
      createdAt: NOW - 5 * DAY_MS,
      updatedAt: NOW - 4 * DAY_MS,
    });

    const parentRunId: RunId = newId("run");
    storage.runs.create(alice.user.id, {
      id: parentRunId,
      conversationId: parent.conversationId,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "deepseek/deepseek-v3.2" },
      trigger: "task",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 10_000,
        outputTokens: 1_000,
        cachedInputTokens: 6_000,
        costUsd: 0.01,
      },
      startedAt: NOW - 2 * DAY_MS,
      finishedAt: NOW - 2 * DAY_MS + 5_000,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: child.conversationId,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "deepseek/deepseek-v3.2" },
      trigger: "task",
      parentRunId,
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 20_000,
        outputTokens: 2_000,
        cachedInputTokens: 15_000,
        costUsd: 0.02,
      },
      startedAt: NOW - 2 * DAY_MS + 2_000,
      finishedAt: NOW - 2 * DAY_MS + 8_000,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: grandchild.conversationId,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "deepseek/deepseek-v3.2" },
      trigger: "task",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 5_000,
        outputTokens: 500,
        cachedInputTokens: 4_000,
        costUsd: 0.005,
      },
      startedAt: NOW - 2 * DAY_MS + 12_000,
      finishedAt: NOW - 2 * DAY_MS + 15_000,
    });
    // Also attach a same-bot child run via parentRunId in another conversation
    const extraConvId = newId("conversation");
    storage.conversations.create(alice.user.id, {
      id: extraConvId,
      botId: alice.bot.id,
      title: "Helper run",
      createdAt: NOW - 2 * DAY_MS,
      updatedAt: NOW - 2 * DAY_MS,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: extraConvId,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "deepseek/deepseek-v3.2" },
      trigger: "delegation",
      parentRunId,
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 4_000,
        outputTokens: 400,
        cachedInputTokens: 2_000,
        costUsd: 0.004,
      },
      startedAt: NOW - 2 * DAY_MS + 3_000,
      finishedAt: NOW - 2 * DAY_MS + 4_000,
    });

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary");

    // 1. Lookup by case-insensitive title substring
    const byQuery = await tool.run(
      { scope: "task", query: "ROBOT VACUUM" },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(byQuery.status).toBe("ok");
    const qData = JSON.parse(byQuery.output);
    expect(qData.found).toBe(true);
    expect(qData.task.taskId).toBe(parent.taskId);
    expect(qData.directUsage).toMatchObject({
      runCount: 1,
      totalTokens: 11_000,
      costUsd: 0.01,
    });
    expect(qData.childTaskCount).toBe(2);
    expect(qData.childUsage).toMatchObject({
      runCount: 3,
      totalTokens: 31_900,
      costUsd: 0.029,
    });
    expect(qData.usage).toMatchObject({
      runCount: 4,
      totalTokens: 42_900,
      costUsd: 0.039,
      cachedInputTokens: 27_000,
    });
    expect(qData.childTasks).toHaveLength(2);
    expect(qData.otherMatches).toEqual([
      expect.objectContaining({ taskId: secondMatch.taskId }),
    ]);

    // 2. Lookup by exact taskId
    const byId = await tool.run(
      { scope: "task", taskId: parent.taskId },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(byId.status).toBe("ok");
    expect(JSON.parse(byId.output).usage.costUsd).toBe(0.039);

    // 3. Running current_chat inside the parent task thread also surfaces childTasksRollup
    const inTask = await tool.run(
      { scope: "current_chat" },
      ctxFor(alice.user.id, alice.bot, parent.conversationId),
    );
    const inTaskData = JSON.parse(inTask.output);
    expect(inTaskData.conversation.isTask).toBe(true);
    expect(inTaskData.conversation.taskId).toBe(parent.taskId);
    expect(inTaskData.usage.costUsd).toBe(0.01);
    expect(inTaskData.childTasksRollup.childTaskCount).toBe(2);
    expect(inTaskData.childTasksRollup.totalIncludingChildren.costUsd).toBe(
      0.039,
    );
  });

  test("computes summary across time windows and all-time, plus pricingOf catalog fallback", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const providerId: ProviderId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "NanoGPT",
      baseUrl: "https://nano-gpt.com/api/v1",
      auth: "api_key",
      models: ["moonshotai/kimi-k2.5"],
      enabled: true,
      createdAt: NOW - 60 * DAY_MS,
    });

    const recentTask = seedTask(storage, {
      userId: alice.user.id,
      botId: alice.bot.id,
      title: "Recent audit task",
      createdAt: NOW - 2 * DAY_MS,
    });

    // Recent chat run WITHOUT usage.costUsd -> priced via live catalog pricingOf
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "moonshotai/kimi-k2.5" },
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cachedInputTokens: 500_000,
      },
      startedAt: NOW - 1 * DAY_MS,
      finishedAt: NOW - 1 * DAY_MS + 3_000,
    });

    // Recent task run with explicit costUsd
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: recentTask.conversationId,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "moonshotai/kimi-k2.5" },
      trigger: "task",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 100_000,
        outputTokens: 20_000,
        costUsd: 0.15,
      },
      startedAt: NOW - 2 * DAY_MS,
      finishedAt: NOW - 2 * DAY_MS + 4_000,
    });

    // Old run (45 days ago)
    const oldConv = newId("conversation");
    storage.conversations.create(alice.user.id, {
      id: oldConv,
      botId: alice.bot.id,
      title: "Old chat",
      createdAt: NOW - 50 * DAY_MS,
      updatedAt: NOW - 45 * DAY_MS,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: oldConv,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId, model: "moonshotai/kimi-k2.5" },
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 50_000,
        outputTokens: 10_000,
        costUsd: 0.5,
      },
      startedAt: NOW - 45 * DAY_MS,
      finishedAt: NOW - 45 * DAY_MS + 2_000,
    });

    const [tool] = runtimeUsageTools(storage, {
      now: () => NOW,
      pricingOf: (_u, pid, model) =>
        pid === providerId && model === "moonshotai/kimi-k2.5"
          ? { input: 0.6, output: 2.0, cached: 0.1 }
          : undefined,
    });
    if (!tool) throw new Error("missing usage_summary");

    // 7-day window via "chats" alias: fresh 500k*$0.6/M ($0.30) + cached 500k*$0.1/M ($0.05) + out 500k*$2/M ($1.00) = $1.35 + $0.15 task = $1.50
    const r7 = await tool.run(
      { scope: "chats", days: 7 },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    expect(r7.status).toBe("ok");
    const d7 = JSON.parse(r7.output);
    expect(d7.scope).toBe("summary");
    expect(d7.window.days).toBe(7);
    expect(d7.conversationCount).toBe(1);
    expect(d7.taskCount).toBe(1);
    expect(d7.totals.costUsd).toBe(1.5);
    expect(d7.totals.pricingStatus).toBe("metered");
    expect(d7.topChats).toHaveLength(1);
    expect(d7.topChats[0].costUsd).toBe(1.35);
    expect(d7.topTasks).toHaveLength(1);
    expect(d7.topTasks[0].taskId).toBe(recentTask.taskId);

    // All-time summary (days omitted) includes the 45-day-old chat ($1.50 + $0.50 = $2.00)
    const rAll = await tool.run(
      { scope: "summary" },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    const dAll = JSON.parse(rAll.output);
    expect(dAll.window.days).toBeNull();
    expect(dAll.window.since).toBeNull();
    expect(dAll.conversationCount).toBe(2);
    expect(dAll.taskCount).toBe(1);
    expect(dAll.totals.costUsd).toBe(2);
  });

  test("honest pricing never misreports subscription/unpriced runs as $0.00", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const oauthProviderId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: oauthProviderId,
      scope: "user",
      kind: "openai-compatible",
      name: "ChatGPT Plus",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      auth: "oauth",
      subscription: "openai",
      models: ["gpt-5.4"],
      enabled: true,
      createdAt: NOW - 10 * DAY_MS,
    });

    // Harness subscription run (e.g., Claude Code)
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "private-work-acct",
        model: "claude-sonnet-5",
      },
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 12_000,
        outputTokens: 3_000,
        cachedInputTokens: 9_000,
      },
      startedAt: NOW - 20_000,
      finishedAt: NOW - 15_000,
    });

    // OAuth subscription API provider run (even when operator prices table lists gpt-5.4)
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: { kind: "api", providerId: oauthProviderId, model: "gpt-5.4" },
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 8_000,
        outputTokens: 2_000,
      },
      startedAt: NOW - 10_000,
      finishedAt: NOW - 5_000,
    });

    const [tool] = runtimeUsageTools(storage, {
      now: () => NOW,
      prices: {
        "claude-sonnet-5": { input: 3, output: 15, cachedInput: 0.3 },
        "gpt-5.4": { input: 2.5, output: 10, cachedInput: 0.25 },
      },
    });
    if (!tool) throw new Error("missing usage_summary");

    const res = await tool.run(
      { scope: "current_chat" },
      ctxFor(alice.user.id, alice.bot, alice.conversation.id),
    );
    const data = JSON.parse(res.output);
    expect(data.usage.pricingStatus).toBe("unpriced_or_subscription");
    expect(data.usage.costUsd).toBeNull();
    expect(data.usage.pricedRunCount).toBe(0);
    expect(data.usage.unpricedRunCount).toBe(2);
    expect(data.usage.totalTokens).toBe(25_000);
    // Harness account ID / email is never exposed in byModel
    expect(res.output).not.toContain("private-work-acct");
    expect(data.byModel.map((m: { brain: string }) => m.brain)).toContain(
      "harness:claude-code",
    );

    // Adding one metered run turns pricingStatus to "partial" with exact metered costUsd
    const apiProviderId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: apiProviderId,
      scope: "user",
      kind: "openai-compatible",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      models: ["openai/gpt-5.4"],
      enabled: true,
      createdAt: NOW - 10 * DAY_MS,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      brain: {
        kind: "api",
        providerId: apiProviderId,
        model: "openai/gpt-5.4",
      },
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: {
        inputTokens: 4_000,
        outputTokens: 1_000,
        costUsd: 0.042,
      },
      startedAt: NOW - 2_000,
      finishedAt: NOW - 1_000,
    });

    const partial = JSON.parse(
      (
        await tool.run(
          { scope: "current_chat" },
          ctxFor(alice.user.id, alice.bot, alice.conversation.id),
        )
      ).output,
    );
    expect(partial.usage.pricingStatus).toBe("partial");
    expect(partial.usage.costUsd).toBe(0.042);
    expect(partial.usage.pricedRunCount).toBe(1);
    expect(partial.usage.unpricedRunCount).toBe(2);
  });

  test("includes acting user's own shared-brain spend cap remaining and excludes owner/other recipients", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");
    const charlie = seedTenant(storage, "charlie", "member");

    const providerId = newId("provider");
    storage.providers.create(alice.user.id, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "Shared OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      models: ["openai/gpt-5.4"],
      enabled: true,
      createdAt: NOW - 10 * DAY_MS,
    });

    storage.brainShares.upsert(alice.user.id, {
      brainId: `api:${providerId}`,
      targetKind: "user",
      targetUserId: bob.user.id,
      allowedModels: null,
      dailyLimitUsd: 5,
      monthlyLimitUsd: 25,
      at: NOW - 5 * DAY_MS,
    });
    storage.brainShares.upsert(alice.user.id, {
      brainId: `api:${providerId}`,
      targetKind: "user",
      targetUserId: charlie.user.id,
      allowedModels: null,
      dailyLimitUsd: 10,
      monthlyLimitUsd: 50,
      at: NOW - 5 * DAY_MS,
    });

    // Bob's spend today and earlier this month (UTC Jan 1 2027)
    storage.brainShares.addSpend({
      brainId: `api:${providerId}`,
      ownerUserId: alice.user.id,
      consumerUserId: bob.user.id,
      runId: newId("run"),
      botId: bob.bot.id,
      model: "openai/gpt-5.4",
      inputTokens: 10_000,
      outputTokens: 2_000,
      cachedInputTokens: 0,
      costUsd: 1.25,
      at: NOW - 3_600_000,
    });
    // Charlie's large spend today on the SAME shared brain
    storage.brainShares.addSpend({
      brainId: `api:${providerId}`,
      ownerUserId: alice.user.id,
      consumerUserId: charlie.user.id,
      runId: newId("run"),
      botId: charlie.bot.id,
      model: "openai/gpt-5.4",
      inputTokens: 500_000,
      outputTokens: 100_000,
      cachedInputTokens: 0,
      costUsd: 9.75,
      at: NOW - 1_800_000,
    });

    const bobSharedBrainBot = storage.bots.update(bob.user.id, bob.bot.id, {
      model: { providerId, model: "openai/gpt-5.4" },
      updatedAt: NOW,
    });
    if (!bobSharedBrainBot) throw new Error("failed to update bob bot");

    const aliceOwnBrainBot = storage.bots.update(alice.user.id, alice.bot.id, {
      model: { providerId, model: "openai/gpt-5.4" },
      updatedAt: NOW,
    });
    if (!aliceOwnBrainBot) throw new Error("failed to update alice bot");

    const [tool] = runtimeUsageTools(storage, { now: () => NOW });
    if (!tool) throw new Error("missing usage_summary");

    const bobRes = await tool.run(
      { scope: "summary" },
      ctxFor(bob.user.id, bobSharedBrainBot, bob.conversation.id),
    );
    expect(bobRes.status).toBe("ok");
    const bobData = JSON.parse(bobRes.output);
    expect(bobData.sharedBrainBudget).toMatchObject({
      brainName: "Shared OpenRouter",
      dailyLimitUsd: 5,
      dailySpentUsd: 1.25,
      dailyRemainingUsd: 3.75,
      monthlyLimitUsd: 25,
      monthlySpentUsd: 1.25,
      monthlyRemainingUsd: 23.75,
    });
    expect(bobRes.output).not.toContain("9.75");
    expect(bobRes.output).not.toContain("charlie");

    // Owner (Alice) using her own brain has no recipient cap attached
    const aliceRes = await tool.run(
      { scope: "summary" },
      ctxFor(alice.user.id, aliceOwnBrainBot, alice.conversation.id),
    );
    const aliceData = JSON.parse(aliceRes.output);
    expect(aliceData.sharedBrainBudget).toBeUndefined();
  });

  test("sanitizes invisible characters and scrubs secret patterns from returned titles", async () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");

    const convId = newId("conversation");
    storage.conversations.create(alice.user.id, {
      id: convId,
      botId: alice.bot.id,
      title: "Secret\u202e token sk-live-12345\u200b chat",
      createdAt: NOW - 10_000,
      updatedAt: NOW - 5_000,
    });
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: convId,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.001 },
      startedAt: NOW - 5_000,
      finishedAt: NOW - 4_000,
    });

    const [tool] = runtimeUsageTools(storage, {
      now: () => NOW,
      scrub: (text) => text.replace(/sk-live-\d+/g, "[REDACTED]"),
    });
    if (!tool) throw new Error("missing usage_summary");

    const res = await tool.run(
      { scope: "current_chat" },
      ctxFor(alice.user.id, alice.bot, convId),
    );
    expect(res.status).toBe("ok");
    expect(res.output).not.toContain("sk-live-12345");
    expect(res.output).not.toContain("\u202e");
    expect(res.output).not.toContain("\u200b");
    expect(JSON.parse(res.output).conversation.title).toBe(
      "Secret token [REDACTED] chat",
    );
  });

  test("tool spec stays byte-identical across usage changes (zero prompt-cache busting)", () => {
    const storage = memoryStorage(() => NOW);
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice", "owner");
    const [before] = runtimeUsageTools(storage, { now: () => NOW });
    if (!before) throw new Error("missing usage_summary");
    const specBefore = JSON.stringify(before.def.spec);

    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "user",
      tainted: false,
      taintSources: [],
      usage: { inputTokens: 123_456, outputTokens: 7_890, costUsd: 1.2345 },
      startedAt: NOW - 1_000,
      finishedAt: NOW,
    });

    const [after] = runtimeUsageTools(storage, { now: () => NOW + 60_000 });
    if (!after) throw new Error("missing usage_summary");
    expect(JSON.stringify(after.def.spec)).toBe(specBefore);
  });
});
