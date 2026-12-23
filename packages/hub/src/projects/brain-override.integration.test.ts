import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotBrain,
  type BrainView,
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
import { runtimeRegistry } from "../runtimes/index.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { validateTaskBrainOverrideSync } from "./brain-override.ts";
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
    owner,
    ownerBot,
    secondaryBot,
    primaryBrain,
    service,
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
});
