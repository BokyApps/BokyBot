import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotBrain,
  type BrainView,
  isBrainBudgetSpent,
  newId,
  type ProviderId,
  type Run,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { resolveBackupBrainCandidate } from "../agent/error-recovery.ts";
import {
  type CallToAuthorize,
  createAgentLoop,
  type RunOrigin,
  type SendParams,
} from "../agent/loop.ts";
import { silentLogger } from "../log.ts";
import { brainAccess } from "../providers/brain-access.ts";
import { brainBudgetOf } from "../providers/brain-spend.ts";
import { ownsAccount } from "../runtimes/account-access.ts";
import { runtimeRegistry } from "../runtimes/index.ts";
import { createEventStream } from "../stream/event-stream.ts";
import {
  checkProviderModelEnabled,
  validateTaskBrainOverrideSync,
} from "./brain-override.ts";
import { createProjectService } from "./service.ts";
import { createProjectTools } from "./tools.ts";

const DATA_DIR = mkdtempSync(join(tmpdir(), "boky-task-brain-override-int-"));
afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function must<T>(v: T | null | undefined, label: string): T {
  if (v == null) throw new Error(`missing ${label}`);
  return v;
}

const OPENROUTER_ID = newId("provider");
const BACKUP_CLAUDE: BotBrain = {
  kind: "harness",
  runtimeId: "claude-code",
  accountId: "default",
  model: "claude-sonnet-4-6",
};

function setupHarness(opts?: {
  botBackupBrain?: BotBrain;
  openrouterEnabled?: boolean;
}) {
  const storage = memoryStorage();
  const stream = createEventStream({ storage, logger: silentLogger });
  const owner = seedTenant(storage, "owner", "owner");
  const secondaryBot = storage.bots.create(owner.user.id, {
    id: newId("bot"),
    name: "ApiHelper",
    avatar: "preset:coder",
    instructions: "API helper",
    tools: ["task_spawn", "task_list"],
    allowedDevices: "all",
    visibility: "personal",
    brain: {
      kind: "api",
      providerId: OPENROUTER_ID,
      model: "deepseek/deepseek-r1",
    },
    model: { providerId: OPENROUTER_ID, model: "deepseek/deepseek-r1" },
    createdAt: T0,
    updatedAt: T0,
  });

  const primaryBrain: BotBrain = {
    kind: "harness",
    runtimeId: "antigravity",
    accountId: "default",
    model: "gemini-4-neon",
    reasoning: "high",
  };
  const ownerBot = must(
    storage.bots.update(owner.user.id, owner.bot.id, {
      brain: primaryBrain,
      ...(opts?.botBackupBrain ? { backupBrain: opts.botBackupBrain } : {}),
    }),
    "ownerBot",
  );

  let openrouterEnabled = opts?.openrouterEnabled ?? true;
  let claudeEnabled = true;

  const brainsCatalog = (): BrainView[] => [
    {
      id: "harness:antigravity:default",
      ref: { kind: "harness", runtimeId: "antigravity", accountId: "default" },
      label: "Antigravity",
      account: "owner-private@example.com",
      ready: true,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "gemini-4-helium",
          label: "Gemini 4 Helium",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          reasoning: ["low", "medium", "high"],
        },
      ],
    },
    {
      id: "harness:claude-code:default",
      ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
      label: "Claude Code",
      ready: claudeEnabled,
      ...(claudeEnabled ? {} : { reason: "Disabled" }),
      models: [
        {
          id: "claude-sonnet-4-6",
          reasoning: ["low", "medium", "high"],
        },
      ],
    },
    {
      id: `api:${OPENROUTER_ID}`,
      ref: { kind: "api", providerId: OPENROUTER_ID },
      label: "OpenRouter",
      ready: openrouterEnabled,
      ...(openrouterEnabled ? {} : { reason: "Disabled" }),
      models: [
        {
          id: "deepseek/deepseek-r1",
          reasoning: ["low", "medium", "high"],
        },
        {
          id: "~google/gemini-decision-latest",
          reasoning: [],
        },
      ],
    },
  ];

  let clock = T0 + 1_000;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };

  const sentCalls: Array<{
    userId: UserId;
    params: SendParams;
    origin?: RunOrigin | undefined;
    runId: RunId;
  }> = [];

  const service = createProjectService({
    db: storage.db,
    stream,
    bots: storage.bots,
    conversations: storage.conversations,
    messages: storage.messages,
    runs: storage.runs,
    runtimeSessions: storage.runtimeSessions,
    users: storage.users,
    runtimeSettings: storage.runtimeSettings,
    isOwner: (u) => u === owner.user.id,
    listBrains: async () => brainsCatalog(),
    runtimeEnabled: (id) =>
      id === "antigravity" || (id === "claude-code" && claudeEnabled),
    resolveProviderName: (_u, pid) =>
      pid === OPENROUTER_ID ? "OpenRouter" : undefined,
    validateBrainOverride: (userId, bot, brain) =>
      validateTaskBrainOverrideSync(
        {
          isOwner: (u) => u === owner.user.id,
          hasRuntime: (id) =>
            id === "antigravity" || (id === "claude-code" && claudeEnabled),
          isApiModelEnabled: (_u, pid, model) =>
            pid === OPENROUTER_ID &&
            openrouterEnabled &&
            model === "deepseek/deepseek-r1"
              ? { ok: true }
              : { ok: false, error: "Provider or model is disabled" },
          canUseApiBrain: (_u, _b, br) =>
            br.providerId === OPENROUTER_ID && openrouterEnabled,
        },
        userId,
        bot,
        brain,
      ),
    resolveBackupBrain: (userId, bot, currentBrain) =>
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => storage.runtimeSettings.backupBrainRef(),
          isOwner: (u) => u === owner.user.id,
          hasRuntime: (id) =>
            id === "antigravity" || (id === "claude-code" && claudeEnabled),
          canUseApiBrain: (_u, _b, br) =>
            br.providerId === OPENROUTER_ID && openrouterEnabled,
        },
        userId,
        bot,
        currentBrain,
      ),
    errorRecoveryBackoffMs: [10_000, 30_000],
    backupFailoverDelayMs: 5_000,
    backupRetryDelayMs: 15_000,
    send: async (userId, params, origin) => {
      const runId = newId("run");
      if (!params.conversationId) {
        throw new Error("missing conversationId");
      }
      const conv = must(
        storage.conversations.get(userId, params.conversationId),
        "conversation",
      );
      const userMsg = storage.messages.create(userId, {
        id: newId("message"),
        conversationId: conv.id,
        role: "user",
        text: params.text,
        final: true,
        createdAt: now(),
      });
      const run: Run = storage.runs.create(userId, {
        id: runId,
        conversationId: conv.id,
        botId: conv.botId,
        trigger: "task",
        status: "running",
        startedAt: now(),
        ...(origin && "task" in origin && origin.task.tainted
          ? { tainted: true, taintSources: origin.task.taintSources ?? [] }
          : {}),
      });
      sentCalls.push({ userId, params, origin, runId });
      service.onRunEvent({ type: "run.started", data: { run } });
      return {
        conversationId: conv.id,
        messageId: userMsg.id,
        runId,
        delivery: "run" as const,
        done: Promise.resolve(run),
      };
    },
    stopConversation: () => 0,
    hasActiveRun: () => false,
    isFeatureEnabled: () => true,
    logger: silentLogger,
    now,
  });

  const tools = createProjectTools({
    service,
    isOwner: (u) => u === owner.user.id,
    isFeatureEnabled: () => true,
  });
  const byName = new Map(tools.map((t) => [t.def.spec.name, t]));

  const finishRun = (
    runId: RunId,
    status: "succeeded" | "failed",
    error?: { code: string; message: string },
  ) => {
    const updated = must(
      storage.runs.update(owner.user.id, runId, {
        status,
        finishedAt: now(),
        ...(error ? { error } : {}),
      }),
      "updated run",
    );
    service.onRunEvent({ type: "run.finished", data: { run: updated } });
    return updated;
  };

  return {
    storage,
    stream,
    owner,
    ownerBot,
    secondaryBot,
    primaryBrain,
    service,
    tools,
    byName,
    sentCalls,
    advance,
    finishRun,
    setOpenrouterEnabled: (v: boolean) => {
      openrouterEnabled = v;
    },
    setClaudeEnabled: (v: boolean) => {
      claudeEnabled = v;
    },
  };
}

describe("Per-task brain/model/effort override lifecycle", () => {
  test("task_spawn overrides model+effort (Helium Low), persists across check-ins, steer, and retries, and never mutates bot defaults", async () => {
    const h = setupHarness();
    const spawn = must(h.byName.get("task_spawn"), "task_spawn");
    const inspect = must(h.byName.get("task_inspect"), "task_inspect");
    const list = must(h.byName.get("task_list"), "task_list");
    const brainsTool = must(h.byName.get("task_brains"), "task_brains");

    const ctx = {
      userId: h.owner.user.id,
      bot: h.ownerBot,
      conversationId: h.owner.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
    };

    // Discovery tool returns ready brains without secrets/emails or decision models
    const discoveryRes = await brainsTool.run({}, ctx);
    expect(discoveryRes.status).toBe("ok");
    expect(discoveryRes.output).toContain("gemini-4-helium");
    expect(discoveryRes.output).toContain("deepseek/deepseek-r1");
    expect(discoveryRes.output).not.toContain("owner-private@example.com");
    expect(discoveryRes.output).not.toContain("gemini-decision-latest");

    // Spawn task on Helium Low
    const spawned = await spawn.run(
      {
        title: "Draw pixel sprite",
        prompt: "Open Aseprite and draw a 16x16 sprite.",
        model: "helium",
        reasoning: "low",
      },
      ctx,
    );
    expect(spawned.status).toBe("ok");
    const spawnedJson = JSON.parse(spawned.output) as {
      taskId: string;
      brainOverride: string;
    };
    expect(spawnedJson.brainOverride).toBe("Antigravity (gemini-4-helium:low)");

    // Bot's saved default brain MUST remain untouched (Neon High)
    const savedBot = h.storage.bots.get(h.owner.user.id, h.ownerBot.id);
    expect(savedBot?.brain).toEqual(h.primaryBrain);

    // Initial dispatch uses Helium Low
    const call1 = must(h.sentCalls.at(-1), "call1");
    expect(
      call1.origin && "task" in call1.origin
        ? call1.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    });

    // task_inspect and task_list both surface the brainOverride label cleanly
    const inspected = await inspect.run({ taskId: spawnedJson.taskId }, ctx);
    expect(inspected.status).toBe("ok");
    expect(JSON.parse(inspected.output).brainOverride).toBe(
      "Antigravity (gemini-4-helium:low)",
    );
    const listed = await list.run({}, ctx);
    expect(listed.output).toContain("brain: Antigravity (gemini-4-helium:low)");

    // Check-in wakeup preserves Helium Low
    h.service.scheduleCheckin(
      h.owner.user.id,
      { kind: "bot", botId: h.ownerBot.id },
      { taskId: spawnedJson.taskId as never, delayMs: 60_000, note: "check" },
    );
    h.finishRun(call1.runId, "succeeded");
    h.advance(61_000);
    h.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    const call2 = must(h.sentCalls.at(-1), "call2");
    expect(
      call2.origin && "task" in call2.origin
        ? call2.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    });

    // Steer (restart: false) and Steer (restart: true) BOTH preserve Helium Low
    h.finishRun(call2.runId, "succeeded");
    await h.service.steerTask(
      h.owner.user.id,
      { kind: "user" },
      { taskId: spawnedJson.taskId as never, message: "adjust colors" },
    );
    const call3 = must(h.sentCalls.at(-1), "call3");
    expect(
      call3.origin && "task" in call3.origin
        ? call3.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    });

    h.finishRun(call3.runId, "succeeded");
    await h.service.steerTask(
      h.owner.user.id,
      { kind: "user" },
      {
        taskId: spawnedJson.taskId as never,
        message: "restart fresh",
        restart: true,
      },
    );
    const call4 = must(h.sentCalls.at(-1), "call4");
    expect(
      call4.origin && "task" in call4.origin
        ? call4.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    });
    await h.service.close();
  });

  test("cross-brain API override (OpenRouter DeepSeek) honors Backup Brain failover and restores override on manual restart", async () => {
    const h = setupHarness({ botBackupBrain: BACKUP_CLAUDE });
    const spawn = must(h.byName.get("task_spawn"), "task_spawn");
    const ctx = {
      userId: h.owner.user.id,
      bot: h.ownerBot,
      conversationId: h.owner.conversation.id,
      tainted: false,
      approvedByUser: true,
      signal: new AbortController().signal,
    };

    const spawned = await spawn.run(
      {
        title: "DeepSeek analysis",
        prompt: "Analyze this dataset.",
        brain: "openrouter",
        model: "deepseek",
        reasoning: "medium",
      },
      ctx,
    );
    expect(spawned.status).toBe("ok");
    const { taskId, brainOverride } = JSON.parse(spawned.output) as {
      taskId: string;
      brainOverride: string;
    };
    expect(brainOverride).toBe("deepseek/deepseek-r1:medium · OpenRouter");

    const call1 = must(h.sentCalls.at(-1), "call1");
    expect(
      call1.origin && "task" in call1.origin
        ? call1.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "api",
      providerId: OPENROUTER_ID,
      model: "deepseek/deepseek-r1",
      reasoning: "medium",
    });

    // Big error on OpenRouter triggers Backup Brain failover to Claude Code!
    h.finishRun(call1.runId, "failed", {
      code: "rate_limited",
      message: "HTTP 429 quota exceeded on OpenRouter",
    });

    const afterFail = h.service.getTask(
      h.owner.user.id,
      { kind: "user" },
      taskId as never,
    );
    expect(afterFail.brainOverride).toEqual({
      kind: "api",
      providerId: OPENROUTER_ID,
      model: "deepseek/deepseek-r1",
      reasoning: "medium",
    });
    expect(afterFail.activeBackupBrain).toEqual(BACKUP_CLAUDE);

    // Failover check-in dispatches with activeBackupBrain (Claude Code)
    h.advance(5_500);
    h.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    const call2 = must(h.sentCalls.at(-1), "call2");
    expect(
      call2.origin && "task" in call2.origin
        ? call2.origin.task.brainOverride
        : undefined,
    ).toEqual(BACKUP_CLAUDE);

    // Manual runTaskNow clears activeBackupBrain and restores task's own brainOverride (DeepSeek)
    h.finishRun(call2.runId, "succeeded");
    await h.service.runTaskNow(
      h.owner.user.id,
      { kind: "user" },
      { taskId: taskId as never },
    );
    const call3 = must(h.sentCalls.at(-1), "call3");
    expect(
      call3.origin && "task" in call3.origin
        ? call3.origin.task.brainOverride
        : undefined,
    ).toEqual({
      kind: "api",
      providerId: OPENROUTER_ID,
      model: "deepseek/deepseek-r1",
      reasoning: "medium",
    });

    // Handoff to another bot clears brainOverride
    h.finishRun(call3.runId, "succeeded");
    const handed = await h.service.handoffTask(
      h.owner.user.id,
      { kind: "user" },
      { taskId: taskId as never, botId: h.secondaryBot.id },
    );
    expect(handed.brainOverride).toBeUndefined();
    const call4 = must(h.sentCalls.at(-1), "call4");
    expect(
      call4.origin && "task" in call4.origin
        ? call4.origin.task.brainOverride
        : undefined,
    ).toBeUndefined();

    await h.service.close();
  });

  test("fails closed at dispatch if overridden provider is disabled after scheduling, and blocks API->harness escalation", async () => {
    const h = setupHarness();
    const spawn = must(h.byName.get("task_spawn"), "task_spawn");

    // API-only bot cannot spawn on harness brain
    const esc = await spawn.run(
      {
        title: "Escalate",
        prompt: "Try harness",
        brain: "antigravity",
        model: "helium",
      },
      {
        userId: h.owner.user.id,
        bot: h.secondaryBot,
        conversationId: h.owner.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(esc.status).toBe("error");
    expect(esc.output).toContain("Cannot override an API bot");

    // Decision-only model rejected
    const dec = await spawn.run(
      {
        title: "Decision model",
        prompt: "Try decision model",
        model: "~google/gemini-decision-latest",
      },
      {
        userId: h.owner.user.id,
        bot: h.ownerBot,
        conversationId: h.owner.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(dec.status).toBe("error");

    // Schedule task with OpenRouter DeepSeek, then disable OpenRouter before it fires
    const scheduledAt = new Date(T0 + 60_000).toISOString();
    const sched = await spawn.run(
      {
        title: "Scheduled DeepSeek",
        prompt: "Run later",
        brain: "openrouter",
        model: "deepseek-r1",
        scheduledAt,
      },
      {
        userId: h.owner.user.id,
        bot: h.ownerBot,
        conversationId: h.owner.conversation.id,
        tainted: false,
        approvedByUser: true,
        signal: new AbortController().signal,
      },
    );
    expect(sched.status).toBe("ok");
    const { taskId } = JSON.parse(sched.output) as { taskId: string };

    h.setOpenrouterEnabled(false);
    const beforeCalls = h.sentCalls.length;
    h.advance(65_000);
    h.service.tick();
    await new Promise((r) => setTimeout(r, 15));

    // Must NOT dispatch onto the disabled provider (nor silently escalate)
    expect(h.sentCalls.length).toBe(beforeCalls);
    const failedTask = h.service.getTask(
      h.owner.user.id,
      { kind: "user" },
      taskId as never,
    );
    expect(failedTask.lastRunStatus).toBe("failed");
    await h.service.close();
  });

  test("AgentLoop executes per-task brainOverride while strictly inheriting permissions, approvals, and sticky taint", async () => {
    const storage = memoryStorage();
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedTenant(storage, "owner", "owner");
    const allowedDevice = newId("device");
    const bot = must(
      storage.bots.update(owner.user.id, owner.bot.id, {
        brain: {
          kind: "harness",
          runtimeId: "antigravity",
          accountId: "default",
          model: "gemini-4-neon",
          reasoning: "high",
        },
        tools: ["write_action"],
        allowedDevices: [allowedDevice],
        sandbox: { mode: "sandboxed" },
      }),
      "bot",
    );

    const overrideBrain: BotBrain = {
      kind: "api",
      providerId: OPENROUTER_ID as ProviderId,
      model: "deepseek/deepseek-r1",
      reasoning: "low",
    };

    const overrideLlm = new mockLlm.MockLlm([
      mockLlm.reply({
        toolCalls: [{ callId: "tc_1", name: "write_action", args: {} }],
      }),
      mockLlm.reply({ text: "Completed safely on DeepSeek." }),
    ]);

    const seenAuth: CallToAuthorize[] = [];
    const seenBrains: BotBrain[] = [];
    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("unexpected device call");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      providerForBrain: (_b, _u, brain) => {
        seenBrains.push(brain);
        return {
          llm: overrideLlm,
          model: brain.model ?? "deepseek/deepseek-r1",
          ...(brain.reasoning ? { reasoningEffort: brain.reasoning } : {}),
        };
      },
      tools: [],
      hubTools: [
        {
          def: {
            spec: {
              name: "write_action",
              description: "Protected write",
              params: { type: "object", properties: {} },
              targetable: false,
              risk: "write",
            },
            validate: () => ({ ok: true, value: {} }),
          } as never,
          source: "hub",
          taints: false,
          run: async () => ({
            status: "ok",
            output: "ok",
            truncated: false,
          }),
        },
      ],
      authorize: async (call) => {
        seenAuth.push(call);
        return { decision: "allow" };
      },
      runtimes: {
        registry: runtimeRegistry([]),
        dataDir: DATA_DIR,
        folders: () => ({ cwd: DATA_DIR, roots: [] }),
      },
      logger: silentLogger,
    });

    const conv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: bot.id,
      title: "Task thread",
      kind: "topic",
      createdAt: T0,
      updatedAt: T0,
    });

    const sent = await loop.send(
      owner.user.id,
      { conversationId: conv.id, text: "Run protected action" },
      {
        task: {
          taskId: newId("task"),
          tainted: true,
          taintSources: ["web"],
          brainOverride: overrideBrain,
        },
      },
    );
    const finished = await sent.done;
    expect(finished.status).toBe("succeeded");
    expect(seenBrains).toEqual([overrideBrain]);
    expect(seenAuth.length).toBe(1);
    expect(seenAuth[0]?.tainted).toBe(true);
    expect(seenAuth[0]?.bot.sandbox?.mode).toBe("sandboxed");
    expect(seenAuth[0]?.bot.allowedDevices).toEqual([allowedDevice]);
    expect(seenAuth[0]?.bot.tools).toEqual(["write_action"]);

    // Fail closed when providerForBrain returns null (never silently fall back to bot's default API model!)
    let fallbackCalled = false;
    const failClosedLoop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("unexpected device call");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => {
        fallbackCalled = true;
        return {
          llm: new mockLlm.MockLlm([mockLlm.reply({ text: "should not run" })]),
          model: "default-bot-model",
        };
      },
      providerForBrain: () => null,
      tools: [],
      hubTools: [],
      authorize: async () => ({ decision: "allow" }),
      runtimes: {
        registry: runtimeRegistry([]),
        dataDir: DATA_DIR,
        folders: () => ({ cwd: DATA_DIR, roots: [] }),
      },
      logger: silentLogger,
    });
    const failedSent = await failClosedLoop.send(
      owner.user.id,
      { conversationId: conv.id, text: "Should fail closed" },
      {
        task: {
          taskId: newId("task"),
          brainOverride: overrideBrain,
        },
      },
    );
    const failedRun = await failedSent.done;
    expect(failedRun.status).toBe("failed");
    expect(failedRun.error?.code).toBe("no_model");
    expect(fallbackCalled).toBe(false);
    await failClosedLoop.close();
    await loop.close();
  });

  test("per-brain guardrails: downgrades auto-run, upgrades/unknown-tier/cross-brain gate on alwaysAsk approval and honor toggles", async () => {
    const h = setupHarness();
    const { storage, stream, owner, ownerBot, tools: projectTools } = h;
    const SECOND_API_ID = newId("provider");
    const openrouterId = OPENROUTER_ID as ProviderId;
    storage.providers.create(owner.user.id, {
      id: SECOND_API_ID,
      scope: "user",
      name: "NanoGPT",
      kind: "openai-compatible",
      auth: "api_key",
      baseUrl: "https://nano-gpt.com/api/v1",
      enabled: true,
      models: ["deepseek/deepseek-r1"],
      createdAt: T0,
    });
    storage.providers.update(owner.user.id, openrouterId, {
      models: [
        "google/gemini-4-helium",
        "google/gemini-4-neon",
        "google/gemini-4-carbon",
        "moonshotai/kimi-k3.1",
        "deepseek/deepseek-r1",
      ],
    });
    const apiBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "RouterBot",
      avatar: "preset:coder",
      instructions: "API bot for guardrail pipeline testing",
      tools: ["task_spawn", "task_list"],
      allowedDevices: "all",
      visibility: "personal",
      brain: { kind: "api" },
      model: {
        providerId: openrouterId,
        model: "google/gemini-4-neon",
      },
      reasoningEffort: "high",
      createdAt: T0,
      updatedAt: T0,
    });
    const conv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: apiBot.id,
      title: "Guardrail pipeline chat",
      createdAt: T0,
      updatedAt: T0,
    });

    const guardrailBrains: BrainView[] = [
      {
        id: `api:${openrouterId}`,
        ref: { kind: "api", providerId: openrouterId },
        label: "OpenRouter",
        ready: true,
        models: [
          {
            id: "google/gemini-4-helium",
            reasoning: ["low", "medium", "high"],
          },
          { id: "google/gemini-4-neon", reasoning: ["low", "medium", "high"] },
          { id: "google/gemini-4-carbon", reasoning: ["medium", "high"] },
          { id: "moonshotai/kimi-k3.1", reasoning: ["medium"] },
          { id: "deepseek/deepseek-r1", reasoning: ["low", "medium", "high"] },
        ],
      },
      {
        id: `api:${SECOND_API_ID}`,
        ref: { kind: "api", providerId: SECOND_API_ID },
        label: "NanoGPT",
        ready: true,
        models: [{ id: "deepseek/deepseek-r1", reasoning: ["medium"] }],
      },
    ];
    const guardrailService = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      runtimeSettings: storage.runtimeSettings,
      modelPresets: storage.modelPresets,
      isOwner: (u) => u === owner.user.id,
      listBrains: async () => guardrailBrains,
      resolveProviderName: (u, pid) => storage.providers.get(u, pid)?.name,
      send: async (userId, params) => {
        const conversationId = must(params.conversationId, "conversationId");
        const msg = storage.messages.create(userId, {
          id: newId("message"),
          conversationId,
          role: "user",
          text: params.text,
          final: true,
          createdAt: T0,
        });
        const run = storage.runs.create(userId, {
          id: newId("run"),
          conversationId,
          botId: apiBot.id,
          trigger: "user",
          status: "succeeded",
          startedAt: T0,
          finishedAt: T0,
        });
        return {
          conversationId,
          messageId: msg.id,
          runId: run.id,
          delivery: "run" as const,
          done: Promise.resolve(run),
        };
      },
      stopConversation: () => 0,
      hasActiveRun: () => false,
      isFeatureEnabled: () => true,
      logger: silentLogger,
    });
    const guardrailTools = createProjectTools({
      service: guardrailService,
      isOwner: (u) => u === owner.user.id,
      isFeatureEnabled: () => true,
    });

    const authCalls: CallToAuthorize[] = [];
    let authMode: "allow_approval" | "deny" = "allow_approval";
    const llm = new mockLlm.MockLlm([
      // Turn 1: Same-brain downgrade (Neon High -> Helium Low) — should NOT call authorize
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_down",
            name: "task_spawn",
            args: {
              title: "Fast sprite draw",
              prompt: "Draw a 16x16 sprite",
              model: "helium",
              reasoning: "low",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Spawned downgrade task." }),
      // Turn 2: Same-brain upgrade (Neon High -> Carbon High) with toggle OFF — MUST call authorize with alwaysAsk: true
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_up_approve",
            name: "task_spawn",
            args: {
              title: "Deep architecture review",
              prompt: "Review auth design",
              model: "carbon",
              reasoning: "high",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Spawned approved upgrade task." }),
      // Turn 3: Same-brain unknown-cost tier (Neon -> Kimi K3.1) DENIED — must NOT create task
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_kimi_deny",
            name: "task_spawn",
            args: {
              title: "Denied Kimi task",
              prompt: "Should be blocked",
              model: "kimi-k3.1",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Unknown tier was denied." }),
      // Turn 4: Cross-brain (OpenRouter -> NanoGPT) with allowOtherBrains OFF — MUST ask approval
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_cross_deny",
            name: "task_spawn",
            args: {
              title: "Cross-brain audit",
              prompt: "Use NanoGPT",
              brain: "nanogpt",
              model: "deepseek/deepseek-r1",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Cross-brain was denied." }),
      // Turn 5: Same-brain upgrade after enabling allowSubtaskModels — skips authorize
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_up_toggle_on",
            name: "task_spawn",
            args: {
              title: "Allowed upgrade after toggle",
              prompt: "Run on Carbon",
              model: "carbon",
              reasoning: "high",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Upgrade auto-allowed by toggle." }),
      // Turn 6: Cross-brain after enabling allowOtherBrains — skips authorize
      mockLlm.reply({
        toolCalls: [
          {
            callId: "call_cross_toggle_on",
            name: "task_spawn",
            args: {
              title: "Allowed cross-brain after toggle",
              prompt: "Run on NanoGPT",
              brain: "nanogpt",
              model: "deepseek/deepseek-r1",
            },
          },
        ],
      }),
      mockLlm.reply({ text: "Cross-brain auto-allowed by toggle." }),
    ]);

    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("unexpected device call");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({ llm, model: "google/gemini-4-neon" }),
      providerForBrain: () => ({ llm, model: "google/gemini-4-neon" }),
      tools: [],
      hubTools: guardrailTools,
      authorize: async (call) => {
        authCalls.push(call);
        if (authMode === "allow_approval") {
          return {
            decision: "allow",
            via: "approval",
            approvalId: newId("approval"),
          };
        }
        return { decision: "deny", reason: "Owner denied the upgrade" };
      },
      runtimes: {
        registry: runtimeRegistry([]),
        dataDir: DATA_DIR,
        folders: () => ({ cwd: DATA_DIR, roots: [] }),
      },
      logger: silentLogger,
    });

    const userActor = { kind: "user" as const };

    // Turn 1: downgrade -> zero authorize calls
    const r1 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Spawn fast sprite task",
    });
    expect((await r1.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(0);
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Fast sprite draw"),
    ).toBe(true);

    // Turn 2: upgrade -> triggers alwaysAsk with exact proposed model/effort/brain
    authMode = "allow_approval";
    const r2 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Spawn carbon task",
    });
    expect((await r2.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0]?.alwaysAsk).toBe(true);
    expect(authCalls[0]?.ignoreYolo).toBe(true);
    expect(authCalls[0]?.summary).toContain("google/gemini-4-carbon (high)");
    expect(authCalls[0]?.summary).toContain("OpenRouter");
    expect(authCalls[0]?.summary).toContain("Deep architecture review");
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Deep architecture review"),
    ).toBe(true);

    // Turn 3: unknown-tier (Kimi K3.1) denied -> blocked
    authMode = "deny";
    const r3 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Try Kimi K3.1",
    });
    expect((await r3.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(2);
    expect(authCalls[1]?.alwaysAsk).toBe(true);
    expect(authCalls[1]?.summary).toContain("moonshotai/kimi-k3.1");
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Denied Kimi task"),
    ).toBe(false);

    // Turn 4: cross-brain denied -> blocked with clear summary naming both brains
    authMode = "deny";
    const r4 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Try cross-brain",
    });
    expect((await r4.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(3);
    expect(authCalls[2]?.alwaysAsk).toBe(true);
    expect(authCalls[2]?.summary).toContain("deepseek/deepseek-r1");
    expect(authCalls[2]?.summary).toContain("NanoGPT");
    expect(authCalls[2]?.summary).toContain("OpenRouter");
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Cross-brain audit"),
    ).toBe(false);

    // Turn 5: enable allowSubtaskModels on RouterBot -> upgrade runs without prompting
    storage.bots.update(owner.user.id, apiBot.id, {
      allowSubtaskModels: true,
    });
    const r5 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Spawn carbon after enabling models toggle",
    });
    expect((await r5.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(3);
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Allowed upgrade after toggle"),
    ).toBe(true);

    // Turn 6: enable allowOtherBrains on RouterBot -> cross-brain runs without prompting
    storage.bots.update(owner.user.id, apiBot.id, {
      allowOtherBrains: true,
    });
    const r6 = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Spawn NanoGPT after enabling other brains toggle",
    });
    expect((await r6.done).status).toBe("succeeded");
    expect(authCalls).toHaveLength(3);
    expect(
      guardrailService
        .listTasks(owner.user.id, userActor)
        .some((t) => t.title === "Allowed cross-brain after toggle"),
    ).toBe(true);

    // Harness bot (Antigravity Neon High): approvalFor + defense-in-depth checks
    const harnessSpawn = must(
      projectTools.find((t) => t.def.spec.name === "task_spawn"),
      "task_spawn",
    );
    expect(
      await harnessSpawn.approvalFor?.(
        {
          title: "Fast sprite",
          prompt: "Draw sprite",
          model: "helium",
          reasoning: "low",
        },
        { userId: owner.user.id, bot: ownerBot },
      ),
    ).toBeNull();

    const harnessUpgradeReq = await harnessSpawn.approvalFor?.(
      {
        title: "Deep review",
        prompt: "Audit code",
        model: "carbon",
        reasoning: "medium",
      },
      { userId: owner.user.id, bot: ownerBot },
    );
    expect(harnessUpgradeReq?.alwaysAsk).toBe(true);
    expect(harnessUpgradeReq?.summary).toContain("gemini-4-carbon (medium)");
    expect(harnessUpgradeReq?.summary).toContain("Antigravity");

    const harnessCrossReq = await harnessSpawn.approvalFor?.(
      {
        title: "Claude task",
        prompt: "Run on Claude",
        brain: "claude-code",
      },
      { userId: owner.user.id, bot: ownerBot },
    );
    expect(harnessCrossReq?.alwaysAsk).toBe(true);
    expect(harnessCrossReq?.summary).toContain("Claude Code");
    expect(harnessCrossReq?.summary).toContain("Antigravity");

    // Defense-in-depth: direct task_spawn.run without approvedByUser fails closed when toggles are OFF
    const directBlocked = await harnessSpawn.run(
      {
        title: "Bypass attempt",
        prompt: "Direct call without user approval",
        model: "carbon",
        reasoning: "high",
      },
      {
        userId: owner.user.id,
        bot: ownerBot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(directBlocked.status).toBe("error");
    expect(directBlocked.error?.code).toBe("approval_required");

    // Cross-bot override laundering check: locked-down NanoGPT bot cannot launder an override
    // through OpenRouter bot even when OpenRouter has allowSubtaskModels + allowOtherBrains ON
    const lockedBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "LockedNanoBot",
      avatar: "preset:coder",
      instructions: "Locked down bot",
      tools: ["task_spawn"],
      allowedDevices: "all",
      visibility: "personal",
      brain: { kind: "api" },
      model: { providerId: SECOND_API_ID, model: "deepseek/deepseek-r1" },
      createdAt: T0,
      updatedAt: T0,
    });
    const guardrailSpawn = must(
      guardrailTools.find((t) => t.def.spec.name === "task_spawn"),
      "guardrail task_spawn",
    );
    const launderReq = await guardrailSpawn.approvalFor?.(
      {
        title: "Laundered task",
        prompt: "Try routing via RouterBot",
        bot: apiBot.name,
        model: "helium",
        reasoning: "low",
      },
      { userId: owner.user.id, bot: lockedBot },
    );
    expect(launderReq?.alwaysAsk).toBe(true);
    expect(launderReq?.summary).toContain("NanoGPT");

    const launderBlocked = await guardrailSpawn.run(
      {
        title: "Laundered task",
        prompt: "Try routing via RouterBot",
        bot: apiBot.name,
        model: "helium",
        reasoning: "low",
      },
      {
        userId: owner.user.id,
        bot: lockedBot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(launderBlocked.status).toBe("error");
    expect(launderBlocked.error?.code).toBe("approval_required");

    // Mid-run revocation check: even if ctx.bot snapshot still has allowOtherBrains: true,
    // turning it off in storage takes effect immediately for cross-bot task_spawn.
    const stalePermissiveCaller = { ...lockedBot, allowOtherBrains: true };
    const revokedReq = await guardrailSpawn.approvalFor?.(
      {
        title: "Revoked mid-run",
        prompt: "Try routing after toggle disabled mid-run",
        bot: apiBot.name,
        model: "helium",
        reasoning: "low",
      },
      { userId: owner.user.id, bot: stalePermissiveCaller },
    );
    expect(revokedReq?.alwaysAsk).toBe(true);

    await loop.close();
  });

  test("approvals service honors ignoreYolo on alwaysAsk calls (prompts in YOLO mode instead of deadlocking)", async () => {
    const { createApprovals } = await import("../approvals/service.ts");
    const storage = memoryStorage();
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedTenant(storage, "owner", "owner");
    storage.users.update(owner.user.id, { approvalMode: "yolo" });
    const conv = owner.conversation;
    const run = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: owner.bot.id,
      trigger: "user",
      status: "running",
      startedAt: T0,
    });
    const approvals = createApprovals({
      storage,
      stream,
      logger: silentLogger,
    });
    const pendingPromise = approvals.authorize({
      userId: owner.user.id,
      bot: owner.bot,
      runId: run.id,
      callId: newId("toolCall"),
      tool: {
        name: "task_spawn",
        description: "Spawn task",
        params: { type: "object", properties: {} },
        targetable: false,
        risk: "write",
        egress: false,
      },
      args: { title: "Upgrade", model: "carbon" },
      deviceId: undefined,
      risk: "write",
      alwaysAsk: true,
      ignoreYolo: true,
      summary: 'Use gemini-4-carbon (medium) on Antigravity for task "Upgrade"',
      tainted: false,
      signal: new AbortController().signal,
    });

    // Wait a tick for the approval record to be persisted instead of YOLO auto-allowing
    await new Promise((r) => setTimeout(r, 20));
    const pending = storage.approvals.list(owner.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    const card = must(pending[0], "pending approval card");
    expect(card.summary).toContain("gemini-4-carbon (medium)");

    const respond = must(
      approvals.handler.client?.methods?.["approval.respond"],
      "approval.respond",
    );
    await respond(
      { identity: { kind: "client", userId: owner.user.id } } as never,
      {
        approvalId: card.id,
        decision: "approve",
        argsHash: card.argsHash,
        scope: "once",
      },
    );
    const decision = await pendingPromise;
    expect(decision.decision).toBe("allow");
    if (decision.decision === "allow") {
      expect(decision.via).toBe("approval");
    }

    // Unattended run with ignoreYolo still fails closed
    const unattendedRes = await approvals.authorize({
      userId: owner.user.id,
      bot: owner.bot,
      runId: run.id,
      callId: newId("toolCall"),
      tool: {
        name: "task_spawn",
        description: "Spawn task",
        params: { type: "object", properties: {} },
        targetable: false,
        risk: "write",
        egress: false,
      },
      args: { title: "Unattended upgrade", model: "carbon" },
      deviceId: undefined,
      risk: "write",
      alwaysAsk: true,
      ignoreYolo: true,
      unattended: true,
      summary:
        'Use gemini-4-carbon (medium) on Antigravity for task "Unattended"',
      tainted: false,
      signal: new AbortController().signal,
    });
    expect(unattendedRes.decision).toBe("deny");
    approvals.close();
  });

  test("multi-user isolation: even with allowOtherBrains ON, subtasks only reach accessible brains and enforce shared allowlists, spend caps, and ownership", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "owner", "owner");
    const member = seedTenant(storage, "member", "member");
    const nowMs = T0;

    // Owner has a permissive harness bot with allowOtherBrains: true
    const ownerBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Terry",
      avatar: "preset:coder",
      instructions: "Owner coding bot",
      tools: ["task_spawn"],
      allowedDevices: "all",
      visibility: "shared",
      sharedWith: [member.user.id],
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "a-owner",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      allowSubtaskModels: true,
      allowOtherBrains: true,
      createdAt: T0,
      updatedAt: T0,
    });
    storage.runtimeSettings.setEnabled("antigravity", true);
    storage.runtimeSettings.setEnabled("claude-code", true);
    storage.runtimeAccounts.add("antigravity", "a-owner", T0, owner.user.id);
    // Member owns an unshared harness account and an unshared API provider
    storage.runtimeAccounts.add("claude-code", "a-member", T0, member.user.id);
    const memberPrivateProvider = storage.providers.create(member.user.id, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Member Private API",
      baseUrl: "https://api.example.com/v1",
      auth: "api_key",
      enabled: true,
      models: ["member-secret-model"],
      createdAt: T0,
    });

    // Member shares a second API provider with Owner, limited to one model and a $1/day cap
    const sharedProvider = storage.providers.create(member.user.id, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Shared Family API",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      enabled: true,
      models: ["fast-allowed", "expensive-blocked"],
      createdAt: T0,
    });
    storage.brainShares.upsert(member.user.id, {
      brainId: `api:${sharedProvider.id}`,
      targetKind: "user",
      targetUserId: owner.user.id,
      allowedModels: ["fast-allowed"],
      dailyLimitUsd: 1.0,
      monthlyLimitUsd: 10.0,
      at: T0,
    });

    const validate = (userId: UserId, bot: typeof ownerBot, brain: BotBrain) =>
      validateTaskBrainOverrideSync(
        {
          isOwner: (u) => u === owner.user.id,
          hasRuntime: (runtimeId, accountId, u) =>
            ownsAccount(
              storage,
              u,
              runtimeId as "antigravity" | "claude-code",
              accountId,
            ),
          isApiModelEnabled: (u, providerId, model) => {
            const access = brainAccess(storage, u, providerId);
            if (
              access?.share &&
              isBrainBudgetSpent(
                brainBudgetOf(
                  { brainShares: storage.brainShares },
                  u,
                  access.share,
                  nowMs,
                ),
              )
            ) {
              return {
                ok: false,
                error: "Your spending limit on this shared brain is used up",
              };
            }
            return checkProviderModelEnabled(
              access?.share
                ? { enabled: true, models: access.models }
                : access?.provider,
              model,
            );
          },
          canUseApiBrain: (u, b, br) => {
            if (b.userId !== u || !br.providerId || !br.model) return false;
            const access = brainAccess(storage, u, br.providerId);
            return Boolean(access?.models.includes(br.model));
          },
        },
        userId,
        bot,
        brain,
      );

    // 1. Even with allowOtherBrains: true, Owner CANNOT reach Member's unshared API provider
    expect(
      validate(owner.user.id, ownerBot, {
        kind: "api",
        providerId: memberPrivateProvider.id,
        model: "member-secret-model",
      }).ok,
    ).toBe(false);

    // 2. Even with allowOtherBrains: true, Owner CANNOT reach Member's unshared harness account
    expect(
      validate(owner.user.id, ownerBot, {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "a-member",
      }).ok,
    ).toBe(false);

    // 3. Shared API brain: disallowed model outside allowedModels is REJECTED
    expect(
      validate(owner.user.id, ownerBot, {
        kind: "api",
        providerId: sharedProvider.id,
        model: "expensive-blocked",
      }).ok,
    ).toBe(false);

    // 4. Shared API brain: allowed model under daily spend cap is ALLOWED
    expect(
      validate(owner.user.id, ownerBot, {
        kind: "api",
        providerId: sharedProvider.id,
        model: "fast-allowed",
      }).ok,
    ).toBe(true);

    // 5. Shared API brain: once daily spend cap is exhausted, override is REJECTED synchronously
    storage.brainShares.addSpend({
      brainId: `api:${sharedProvider.id}`,
      ownerUserId: member.user.id,
      consumerUserId: owner.user.id,
      botId: ownerBot.id,
      model: "fast-allowed",
      inputTokens: 10_000,
      outputTokens: 5_000,
      cachedInputTokens: 0,
      costUsd: 1.25,
      at: nowMs,
    });
    const budgetBlocked = validate(owner.user.id, ownerBot, {
      kind: "api",
      providerId: sharedProvider.id,
      model: "fast-allowed",
    });
    expect(budgetBlocked.ok).toBe(false);
    if (!budgetBlocked.ok) {
      expect(budgetBlocked.error).toContain("spending limit");
    }

    // 6. Member chatting with Owner's shared bot CANNOT override its brain
    expect(
      validate(member.user.id, ownerBot, {
        kind: "api",
        providerId: memberPrivateProvider.id,
        model: "member-secret-model",
      }).ok,
    ).toBe(false);

    // 7. Member's own bot with allowOtherBrains: true CANNOT reach Owner's unshared brains
    const memberBot = storage.bots.create(member.user.id, {
      id: newId("bot"),
      name: "MemberBot",
      avatar: "preset:coder",
      instructions: "Member bot",
      tools: [],
      allowedDevices: [],
      visibility: "personal",
      brain: {
        kind: "api",
        providerId: memberPrivateProvider.id,
        model: "member-secret-model",
      },
      allowOtherBrains: true,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(
      validate(member.user.id, memberBot, {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "a-owner",
      }).ok,
    ).toBe(false);
  });
});
