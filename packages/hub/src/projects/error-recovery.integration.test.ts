import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotBrain,
  MAX_TASK_ERROR_RECOVERIES,
  MAX_TASK_PRIMARY_ERROR_RETRIES,
  newId,
  type ProviderId,
  type Run,
  type RunId,
  type RuntimeId,
  type TraceStepId,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { type FakeStep, fakeRuntime } from "../../testing/runtimes/fake.ts";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  AUTO_RECOVERY_PROMPT_PREFIX,
  resolveBackupBrainCandidate,
} from "../agent/error-recovery.ts";
import {
  type CallToAuthorize,
  createAgentLoop,
  type RunOrigin,
  type SendParams,
} from "../agent/loop.ts";
import { silentLogger } from "../log.ts";
import { runtimeRegistry } from "../runtimes/index.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { createProjectService } from "./service.ts";

const DATA_DIR = mkdtempSync(join(tmpdir(), "boky-error-recovery-int-"));
afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function must<T>(v: T | null | undefined, label: string): T {
  if (v == null) throw new Error(`missing ${label}`);
  return v;
}

const BACKUP_CLAUDE: BotBrain = {
  kind: "harness",
  runtimeId: "claude-code",
  accountId: "default",
  model: "claude-sonnet-4-6",
};

const BACKUP_API: BotBrain = {
  kind: "api",
  providerId: "prv_backup" as ProviderId,
  model: "backup-model-1",
};

function setupTaskService(opts?: {
  botBackupBrain?: BotBrain;
  hubDefaultBackupBrain?: BotBrain | null;
}) {
  const storage = memoryStorage();
  const stream = createEventStream({ storage, logger: silentLogger });
  const owner = seedTenant(storage, "owner", "owner");
  if (opts?.botBackupBrain) {
    storage.bots.update(owner.user.id, owner.bot.id, {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
      },
      backupBrain: opts.botBackupBrain,
    });
  } else {
    storage.bots.update(owner.user.id, owner.bot.id, {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
      },
    });
  }
  if (opts?.hubDefaultBackupBrain !== undefined) {
    storage.runtimeSettings.setBackupBrain(opts.hubDefaultBackupBrain);
  }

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
    resolveBackupBrain: (userId, bot, currentBrain) =>
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => storage.runtimeSettings.backupBrainRef(),
          isOwner: (u) => u === owner.user.id,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        userId,
        bot,
        currentBrain,
      ),
    errorRecoveryBackoffMs: [10_000, 30_000],
    backupFailoverDelayMs: 5_000,
    backupRetryDelayMs: 15_000,
    send: async (userId, params, origin) => {
      const conversationId = must(params.conversationId, "conversationId");
      const conv = must(
        storage.conversations.get(userId, conversationId),
        "conversation",
      );
      const runId = newId("run") as RunId;
      const run = storage.runs.create(userId, {
        id: runId,
        conversationId,
        botId: conv.botId,
        trigger: "task",
        status: "running",
        tainted: Boolean(origin && "task" in origin && origin.task.tainted),
        taintSources:
          origin && "task" in origin ? (origin.task.taintSources ?? []) : [],
        startedAt: now(),
      });
      sentCalls.push({ userId, params, origin, runId });
      service.onRunEvent({ type: "run.started", data: { run } });
      return {
        conversationId,
        messageId: newId("message"),
        runId,
        done: Promise.resolve(run),
      };
    },
    stopConversation: () => 0,
    logger: silentLogger,
    now,
  });

  const finishRun = (
    runId: RunId,
    status: "succeeded" | "failed" | "cancelled",
    extra?: {
      error?: { code: string; message: string };
      usage?: { inputTokens: number; outputTokens: number };
      tainted?: boolean;
      taintSources?: TrustSource[];
      answerText?: string;
    },
  ) => {
    const existing = must(storage.runs.get(owner.user.id, runId), "run");
    if (extra?.answerText) {
      storage.messages.create(owner.user.id, {
        id: newId("message"),
        conversationId: existing.conversationId,
        role: "assistant",
        text: extra.answerText,
        final: true,
        runId,
        createdAt: now(),
      });
    }
    const updated = must(
      storage.runs.update(owner.user.id, runId, {
        status,
        ...(extra?.error ? { error: extra.error } : {}),
        ...(extra?.usage ? { usage: extra.usage } : {}),
        ...(extra?.tainted ? { tainted: true } : {}),
        ...(extra?.taintSources ? { taintSources: extra.taintSources } : {}),
        finishedAt: now(),
      }),
      "updated run",
    );
    service.onRunEvent({ type: "run.finished", data: { run: updated } });
    return updated;
  };

  return { storage, owner, service, sentCalls, now, advance, finishRun };
}

describe("Task automatic error recovery, self-healing & Backup Brain failover", () => {
  test("auto-retries generic runtime errors with exponential backoff, resets session on attempt 2, and recovers", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Long coding job",
        prompt: "Build feature X",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    // Seed a stored harness session for this task conversation.
    s.storage.runtimeSessions.put(
      s.owner.user.id,
      task.conversationId,
      `antigravity:default:${s.owner.bot.id}` as RuntimeId,
      "agy-session-1",
    );

    const run1 = must(task.lastRunId, "run1");
    s.finishRun(run1, "failed", {
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
    });

    const after1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(after1.state).toBe("working");
    expect(after1.errorRecoveries).toBe(1);
    expect(after1.checkinAt).toBe(s.now() + 10_000);
    expect(after1.checkinPrompt).toContain(AUTO_RECOVERY_PROMPT_PREFIX);
    expect(after1.activeBackupBrain).toBeUndefined();
    // No premature "Task failed" message posted to main chat.
    const mainMsgs1 = s.storage.messages
      .listByConversation(s.owner.user.id, s.owner.conversation.id)
      .map((m) => m.text);
    expect(mainMsgs1.some((t) => t.includes("Task failed"))).toBe(false);

    // Fire retry 1 -> fails again -> attempt 2 resets session and backs off to 30s.
    s.advance(10_500);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    const run2 = must(s.sentCalls.at(-1)?.runId, "run2");
    s.finishRun(run2, "failed", {
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
    });

    const after2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(after2.errorRecoveries).toBe(2);
    expect(after2.checkinAt).toBe(s.now() + 30_000);
    expect(after2.checkinPrompt).toContain("Started a fresh session");
    // Harness session was cleared before attempt 2!
    expect(
      s.storage.runtimeSessions.get(
        s.owner.user.id,
        task.conversationId,
        `antigravity:default:${s.owner.bot.id}` as RuntimeId,
      ),
    ).toBeNull();

    // Attempt 2 runs with resetRuntimeSession: true and succeeds -> clears errorRecoveries.
    s.advance(30_500);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    const call3 = must(s.sentCalls.at(-1), "call3");
    expect(
      call3.origin && "task" in call3.origin
        ? call3.origin.task.resetRuntimeSession
        : undefined,
    ).toBe(true);
    s.finishRun(call3.runId, "succeeded", { answerText: "Feature X is done." });

    const settled = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(settled.state).toBe("settled");
    expect(settled.errorRecoveries).toBeUndefined();
    expect(settled.checkinCount).toBeUndefined();
  });

  test("self-heals bloated/screenshot Antigravity crash on first attempt by resetting session & summarizing recent steps", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Aseprite benchmark",
        prompt: "Draw sprite and measure",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    const run1 = must(task.lastRunId, "run1");
    s.storage.runtimeSessions.put(
      s.owner.user.id,
      task.conversationId,
      `antigravity:default:${s.owner.bot.id}` as RuntimeId,
      "agy-bloated-session",
    );
    // Record a screenshot read step + heavy token usage on the failed run.
    const callId = newId("toolCall");
    s.storage.traceSteps.put(s.owner.user.id, {
      id: newId("traceStep") as TraceStepId,
      runId: run1,
      conversationId: task.conversationId,
      index: 1,
      kind: "tool_call",
      tool: "gui_screenshot",
      args: {},
      callId,
      risk: "exec",
      startedAt: s.now(),
      endedAt: s.now(),
    });
    s.storage.traceSteps.put(s.owner.user.id, {
      id: newId("traceStep") as TraceStepId,
      runId: run1,
      conversationId: task.conversationId,
      index: 2,
      kind: "tool_result",
      callId,
      status: "ok",
      output: "saved",
      truncated: false,
      startedAt: s.now(),
      endedAt: s.now(),
    });

    s.finishRun(run1, "failed", {
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
      usage: { inputTokens: 113_000, outputTokens: 4_000 },
    });

    // Session is IMMEDIATELY dropped on attempt 1 due to bloat/screenshot detection.
    expect(
      s.storage.runtimeSessions.get(
        s.owner.user.id,
        task.conversationId,
        `antigravity:default:${s.owner.bot.id}` as RuntimeId,
      ),
    ).toBeNull();
    const after = s.service.getTask(s.owner.user.id, { kind: "user" }, task.id);
    expect(after.errorRecoveries).toBe(1);
    expect(after.checkinPrompt).toContain("Started a fresh session");
    expect(after.checkinPrompt).toContain("Called gui_screenshot");
  });

  test("immediately fails over to Backup Brain on big errors (quota/auth) and preserves taint", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Quota failover job",
        prompt: "Finish work",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    const run1 = must(task.lastRunId, "run1");
    s.finishRun(run1, "failed", {
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: You have reached your Antigravity quota for this period.",
      },
      tainted: true,
      taintSources: ["web", "screen"],
    });

    const after = s.service.getTask(s.owner.user.id, { kind: "user" }, task.id);
    expect(after.activeBackupBrain).toEqual(BACKUP_CLAUDE);
    expect(after.errorRecoveries).toBe(1);
    expect(after.checkinAt).toBe(s.now() + 5_000);
    expect(after.checkinPrompt).toContain(
      "Switched to backup brain: Claude Code",
    );
    expect(after.tainted).toBe(true);
    expect(after.taintSources).toEqual(["web", "screen"]);

    // Inspect surfaces active backup brain and recovery status cleanly.
    const inspected = s.service.inspectTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(inspected.errorRecoveries).toBe(1);
    expect(inspected.activeBackupBrain).toContain("Claude Code");
    expect(inspected.statusSummary).toContain(
      "Auto-recovering on backup brain",
    );

    // Fire failover run -> passes brainOverride + preserved taint!
    s.advance(5_500);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    const call2 = must(s.sentCalls.at(-1), "call2");
    expect(
      call2.origin && "task" in call2.origin
        ? call2.origin.task.brainOverride
        : undefined,
    ).toEqual(BACKUP_CLAUDE);
    expect(
      call2.origin && "task" in call2.origin
        ? call2.origin.task.tainted
        : undefined,
    ).toBe(true);
    expect(
      call2.origin && "task" in call2.origin
        ? call2.origin.task.taintSources
        : undefined,
    ).toEqual(["web", "screen"]);

    s.finishRun(call2.runId, "succeeded", {
      answerText: "Completed via backup.",
    });
    const reports = s.storage.messages
      .listByConversation(s.owner.user.id, s.owner.conversation.id)
      .map((m) => m.text);
    expect(
      reports.some(
        (t) =>
          t.includes("Completed via backup.") &&
          t.includes("Recovered automatically using backup brain: Claude Code"),
      ),
    ).toBe(true);
  });

  test("escalates to Hub default Backup Brain after primary retries are exhausted and respects circuit breaker cap", async () => {
    const s = setupTaskService({ hubDefaultBackupBrain: BACKUP_API });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Circuit breaker test",
        prompt: "Keep trying",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );

    // Primary failures 1..MAX_TASK_PRIMARY_ERROR_RETRIES stay on primary.
    let currentRunId = must(task.lastRunId, "run1");
    for (let i = 0; i < MAX_TASK_PRIMARY_ERROR_RETRIES; i++) {
      s.finishRun(currentRunId, "failed", {
        error: {
          code: "runtime_error",
          message:
            "antigravity failed: Antigravity stopped this turn because of an error.",
        },
      });
      const t = s.service.getTask(s.owner.user.id, { kind: "user" }, task.id);
      expect(t.activeBackupBrain).toBeUndefined();
      expect(t.errorRecoveries).toBe(i + 1);
      s.advance(60_000);
      s.service.tick();
      await new Promise((r) => setTimeout(r, 15));
      currentRunId = must(s.sentCalls.at(-1)?.runId, `retry-${i + 1}`);
    }

    // Next primary failure escalates to Hub default Backup Brain!
    s.finishRun(currentRunId, "failed", {
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
    });
    const afterEscalate = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterEscalate.activeBackupBrain).toEqual(BACKUP_API);
    expect(afterEscalate.errorRecoveries).toBe(3);

    // Backup brain attempt 1 fails -> bounded backup retry (attempt 4 = MAX_TASK_ERROR_RECOVERIES).
    s.advance(10_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    currentRunId = must(s.sentCalls.at(-1)?.runId, "backup-run-1");
    s.finishRun(currentRunId, "failed", {
      error: {
        code: "provider_error",
        message: "HTTP 503 service unavailable",
      },
    });
    const afterBackupRetry = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterBackupRetry.errorRecoveries).toBe(MAX_TASK_ERROR_RECOVERIES);
    expect(afterBackupRetry.checkinAt).toBeDefined();

    // Backup retry fails -> circuit breaker trips! No more check-in scheduled, reports failure!
    s.advance(20_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 15));
    currentRunId = must(s.sentCalls.at(-1)?.runId, "backup-run-2");
    s.finishRun(currentRunId, "failed", {
      error: {
        code: "provider_error",
        message: "HTTP 503 service unavailable",
      },
    });
    const tripped = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(tripped.checkinAt).toBeUndefined();
    const reports = s.storage.messages
      .listByConversation(s.owner.user.id, s.owner.conversation.id)
      .map((m) => m.text);
    expect(reports.some((t) => t.includes("**Task failed:**"))).toBe(true);
  });

  test("never retries or fails over on user cancellation, approval denial, or policy blocks", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    for (const scenario of [
      {
        status: "cancelled" as const,
        error: { code: "user_stopped", message: "stopped" },
      },
      {
        status: "failed" as const,
        error: { code: "approval_denied", message: "approval denied by user" },
      },
      {
        status: "failed" as const,
        error: { code: "policy_blocked", message: "blocked by safety policy" },
      },
      {
        status: "failed" as const,
        error: {
          code: "refused",
          message: "Provider refused request due to safety filter",
        },
      },
      {
        status: "failed" as const,
        error: {
          code: "invalid_tool_loop",
          message: "repeated failing tool calls",
        },
      },
    ]) {
      const task = await s.service.createTask(
        s.owner.user.id,
        { kind: "user" },
        {
          title: `Non-retryable ${scenario.error.code}`,
          prompt: "Do thing",
          botId: s.owner.bot.id,
          sourceConversationId: s.owner.conversation.id,
        },
      );
      s.finishRun(must(task.lastRunId, "runId"), scenario.status, {
        error: scenario.error,
      });
      const after = s.service.getTask(
        s.owner.user.id,
        { kind: "user" },
        task.id,
      );
      expect(after.checkinAt).toBeUndefined();
      expect(after.errorRecoveries).toBeUndefined();
      expect(after.activeBackupBrain).toBeUndefined();
    }
  });

  test("handoff clears activeBackupBrain and stale backup overrides are dropped at dispatch", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    const bot2 = s.storage.bots.create(s.owner.user.id, {
      id: newId("bot"),
      name: "Second Bot",
      avatar: "preset:default",
      instructions: "Second helper",
      allowedDevices: [],
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5.4",
      },
      createdAt: T0,
      updatedAt: T0,
    });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Handoff clears backup override",
        prompt: "Continue work",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );

    // Trigger immediate failover to BACKUP_CLAUDE on quota exhaustion.
    s.finishRun(must(task.lastRunId, "runId"), "failed", {
      error: {
        code: "runtime_error",
        message: "429 quota exceeded for antigravity",
      },
    });
    const failedOver = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(failedOver.activeBackupBrain).toEqual(BACKUP_CLAUDE);

    // Handoff to bot2 clears activeBackupBrain so bot2 runs on its own brain.
    await s.service.handoffTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task.id, botId: bot2.id, note: "Take over" },
    );
    const afterHandoff = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterHandoff.activeBackupBrain).toBeUndefined();
    const handoffSend = s.sentCalls.at(-1);
    const handoffOrigin = handoffSend?.origin;
    expect(
      handoffOrigin && "task" in handoffOrigin
        ? handoffOrigin.task.brainOverride
        : undefined,
    ).toBeUndefined();

    // Now test stale override: trigger failover on a second task, then clear the bot's backupBrain
    // before the scheduled check-in fires; dispatch must drop the stale override.
    const task2 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Stale backup dropped on dispatch",
        prompt: "Continue work",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    s.finishRun(must(task2.lastRunId, "runId"), "failed", {
      error: {
        code: "runtime_error",
        message: "429 quota exceeded for antigravity",
      },
    });
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, task2.id)
        .activeBackupBrain,
    ).toEqual(BACKUP_CLAUDE);

    // Owner removes bot's backupBrain before the failover check-in runs.
    s.storage.bots.update(s.owner.user.id, s.owner.bot.id, {
      backupBrain: null,
    });
    s.advance(10_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const dispatchOrigin = s.sentCalls.at(-1)?.origin;
    expect(
      dispatchOrigin && "task" in dispatchOrigin
        ? dispatchOrigin.task.brainOverride
        : undefined,
    ).toBeUndefined();
  });

  test("steerTask (restart: false) preserves activeBackupBrain and runTaskNow clears it", async () => {
    const s = setupTaskService({ botBackupBrain: BACKUP_CLAUDE });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Steer & runNow backup lifecycle",
        prompt: "Initial prompt",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );

    // Fail primary with quota error -> fails over to BACKUP_CLAUDE.
    s.finishRun(must(task.lastRunId, "runId"), "failed", {
      error: {
        code: "runtime_error",
        message: "429 quota exceeded for antigravity",
      },
    });
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, task.id)
        .activeBackupBrain,
    ).toEqual(BACKUP_CLAUDE);

    // Non-restart steer while idle/waiting for check-in must pass activeBackupBrain!
    await s.service.steerTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task.id, message: "Keep going with plan B", restart: false },
    );
    const steerOrigin = s.sentCalls.at(-1)?.origin;
    expect(
      steerOrigin && "task" in steerOrigin
        ? steerOrigin.task.brainOverride
        : undefined,
    ).toEqual(BACKUP_CLAUDE);

    // Finish that run, then manual runTaskNow resets activeBackupBrain back to primary.
    s.finishRun(must(s.sentCalls.at(-1)?.runId, "runId"), "succeeded", {
      answerText: "Steered step complete",
    });
    await s.service.runTaskNow(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task.id, prompt: "Fresh manual run" },
    );
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, task.id)
        .activeBackupBrain,
    ).toBeUndefined();
    const manualOrigin = s.sentCalls.at(-1)?.origin;
    expect(
      manualOrigin && "task" in manualOrigin
        ? manualOrigin.task.brainOverride
        : undefined,
    ).toBeUndefined();
  });
});

describe("Interactive AgentLoop in-run failover preserves taint and security policy", () => {
  test("harness big error fails over to API Backup Brain while preserving TurnState taint & authorization checks", async () => {
    const storage = memoryStorage();
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedTenant(storage, "owner", "owner");
    const bot = must(
      storage.bots.update(owner.user.id, owner.bot.id, {
        brain: {
          kind: "harness",
          runtimeId: "antigravity",
          accountId: "default",
          model: "gemini-4-neon",
        },
        backupBrain: BACKUP_API,
        tools: ["web_note", "write_action"],
        sandbox: { mode: "sandboxed" },
      }),
      "bot",
    );

    // Primary Antigravity harness runs a tainting tool, then hits quota exhaustion.
    const fakeAgy = fakeRuntime(
      [
        [
          {
            type: "hub",
            name: "mcp_hub_web_note",
            args: {},
          },
          {
            type: "error",
            message: "You have reached your Antigravity quota for this period.",
          },
        ] as FakeStep[],
      ],
      "antigravity",
    );

    // Backup API brain runs a write tool and answers cleanly.
    const backupScript = new mockLlm.MockLlm([
      mockLlm.reply({
        toolCalls: [{ callId: "tc_backup_1", name: "write_action", args: {} }],
      }),
      mockLlm.reply({ text: "Finished cleanly on backup API brain." }),
    ]);

    const seenAuthCalls: CallToAuthorize[] = [];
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
      providerForBrain: (_b, _u, brain) =>
        brain.providerId === BACKUP_API.providerId
          ? { llm: backupScript, model: brain.model ?? "backup-model-1" }
          : null,
      resolveBackupBrain: (userId, b, cur) =>
        resolveBackupBrainCandidate(
          {
            isOwner: (u) => u === owner.user.id,
            hasRuntime: () => true,
            canUseApiBrain: () => true,
          },
          userId,
          b,
          cur,
        ),
      inRunRecoveryDelayMs: 0,
      tools: [],
      hubTools: [
        {
          def: {
            spec: {
              name: "web_note",
              description: "Fetch untrusted web note",
              params: { type: "object", properties: {} },
              targetable: false,
              risk: "read",
            },
            validate: () => ({ ok: true, value: {} }),
          } as never,
          source: "web",
          taints: true,
          run: async () => ({
            status: "ok",
            output: "untrusted web snippet",
            truncated: false,
          }),
        },
        {
          def: {
            spec: {
              name: "write_action",
              description: "Write action needing auth check",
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
            output: "wrote",
            truncated: false,
          }),
        },
      ],
      authorize: (call) => {
        seenAuthCalls.push(call);
        return { decision: "allow" };
      },
      isOwner: (u) => u === owner.user.id,
      runtimes: {
        registry: runtimeRegistry([fakeAgy.adapter]),
        dataDir: DATA_DIR,
        folders: () => ({
          cwd: DATA_DIR,
          roots: [DATA_DIR],
          workspace: DATA_DIR,
        }),
      },
      logger: silentLogger,
    });

    const sent = await loop.send(owner.user.id, {
      conversationId: owner.conversation.id,
      text: "Run web check then write.",
    });
    const finalRun: Run = await sent.done;
    expect(finalRun.status).toBe("succeeded");
    expect(finalRun.tainted).toBe(true);
    expect(finalRun.taintSources).toContain("web");

    // Verify backup brain's write_action call SAW tainted === true and preserved bot's sandbox!
    const writeAuth = seenAuthCalls.find((c) => c.tool.name === "write_action");
    expect(writeAuth).toBeDefined();
    expect(writeAuth?.tainted).toBe(true);
    expect(writeAuth?.bot.sandbox).toEqual(bot.sandbox);

    const msgs = storage.messages.listByConversation(
      owner.user.id,
      owner.conversation.id,
    );
    expect(msgs.at(-1)?.text).toBe("Finished cleanly on backup API brain.");

    const steps = storage.traceSteps.listForRun(owner.user.id, finalRun.id);
    expect(
      steps.some(
        (st) =>
          st.kind === "note" &&
          st.text.includes("switching to backup brain: backup-model-1"),
      ),
    ).toBe(true);

    await loop.close();
  });

  test("background task fails over immediately to Work Claude backup account on Claude Code 5-hour limit", async () => {
    const personalClaude: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    };
    const workClaude: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
      model: "opus",
      reasoning: "high",
    };
    const s = setupTaskService({ botBackupBrain: workClaude });
    s.storage.bots.update(s.owner.user.id, s.owner.bot.id, {
      brain: personalClaude,
      backupBrain: workClaude,
    });
    try {
      const task = await s.service.createTask(
        s.owner.user.id,
        { kind: "user" },
        {
          title: "Scorsese render job",
          prompt: "Render the updated devlog cut",
          botId: s.owner.bot.id,
          sourceConversationId: s.owner.conversation.id,
        },
      );
      const firstRunId = must(task.lastRunId, "firstRunId");

      // Exact live Claude Code 5-hour limit failure string from Hilda.
      s.finishRun(firstRunId, "failed", {
        error: {
          code: "runtime_error",
          message:
            "claude-code failed: You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
        },
      });

      const afterFail = s.service.getTask(
        s.owner.user.id,
        { kind: "user" },
        task.id,
      );
      expect(afterFail.state).toBe("working");
      expect(afterFail.activeBackupBrain).toEqual(workClaude);
      expect(afterFail.checkinPrompt).toContain(
        "Switched to backup brain: Claude Code",
      );

      // Next check-in dispatches with Work Claude override.
      s.advance(5_500);
      s.service.tick();
      await new Promise((r) => setTimeout(r, 15));
      const call2 = must(s.sentCalls.at(-1), "call2");
      expect(
        call2.origin && "task" in call2.origin
          ? call2.origin.task.brainOverride
          : undefined,
      ).toEqual(workClaude);

      // Quota failover notice was posted cleanly in both task thread and parent chat.
      const taskNotices = s.storage.messages
        .listByConversation(s.owner.user.id, task.conversationId)
        .filter((m) => m.boundary?.tone === "warn");
      expect(taskNotices).toHaveLength(1);
      expect(taskNotices[0]?.boundary?.label).toContain(
        "hit its usage limit (resets 4:30pm UTC). Switched to backup brain:",
      );

      const parentNotices = s.storage.messages
        .listByConversation(s.owner.user.id, s.owner.conversation.id)
        .filter((m) => m.boundary?.tone === "warn");
      expect(parentNotices).toHaveLength(1);
      expect(parentNotices[0]?.boundary?.label).toContain(
        "Scorsese render job:",
      );
      expect(parentNotices[0]?.boundary?.label).toContain(
        "Switched to backup brain:",
      );
    } finally {
      s.service.stop();
    }
  });

  test("background task quota failure with no backup posts task-thread notice and clean parent report without raw stderr", async () => {
    const personalClaude: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    };
    const s = setupTaskService({});
    s.storage.bots.update(s.owner.user.id, s.owner.bot.id, {
      brain: personalClaude,
      backupBrain: null,
    });
    try {
      const task = await s.service.createTask(
        s.owner.user.id,
        { kind: "user" },
        {
          title: "Scorsese render job",
          prompt: "Render the updated devlog cut",
          botId: s.owner.bot.id,
          sourceConversationId: s.owner.conversation.id,
        },
      );
      const firstRunId = must(task.lastRunId, "firstRunId");

      s.finishRun(firstRunId, "failed", {
        error: {
          code: "rate_limited",
          message:
            "claude-code failed: You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
        },
      });

      const taskNotices = s.storage.messages
        .listByConversation(s.owner.user.id, task.conversationId)
        .filter((m) => m.boundary?.tone === "warn");
      expect(taskNotices).toHaveLength(1);
      expect(taskNotices[0]?.boundary?.label).toBe(
        "Claude Code (opus) hit its usage limit (resets 4:30pm UTC). No backup brain is available, so this task could not continue.",
      );

      // Parent chat receives a single clean Task failed report (no duplicate warning banner, no raw stderr).
      const parentMessages = s.storage.messages.listByConversation(
        s.owner.user.id,
        s.owner.conversation.id,
      );
      expect(
        parentMessages.filter((m) => m.boundary?.tone === "warn"),
      ).toHaveLength(0);
      const report = parentMessages.find((m) => m.role === "assistant");
      expect(report?.text).toContain("Task failed");
      expect(report?.text).toContain(
        "No backup brain is available, so this task could not continue.",
      );
      expect(report?.text).not.toContain("claude-code failed:");
    } finally {
      s.service.stop();
    }
  });
});
