import { describe, expect, test } from "bun:test";
import { newId, type Run, type RunStatus } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";

const ERROR = { code: "hub_restart", message: "interrupted by hub restart" };

describe("runs.abortOrphaned", () => {
  const setup = () => {
    const storage = memoryStorage(() => T0 + 100);
    const alice = seedTenant(storage, "Alice", "owner");
    const bob = seedTenant(storage, "Bob", "member");
    const make = (
      tenant: typeof alice,
      status: RunStatus,
      extra: Partial<Run> = {},
    ): Run =>
      storage.runs.create(tenant.user.id, {
        id: newId("run"),
        conversationId: tenant.conversation.id,
        botId: tenant.bot.id,
        status,
        startedAt: T0 + 1,
        ...(status === "succeeded" ||
        status === "failed" ||
        status === "cancelled"
          ? { finishedAt: T0 + 2 }
          : {}),
        ...extra,
      });
    return { storage, alice, bob, make };
  };

  test("ends every unfinished run across users except the excluded ones", () => {
    const { storage, alice, bob, make } = setup();
    // seedTenant's own runs are not part of this test.
    const seeded = new Set(storage.runs.listUnfinished().map((r) => r.id));
    const queued = make(alice, "queued");
    const waiting = make(alice, "queued", {
      waiting: { runtimeId: "claude-code", until: T0 + 10_000 },
    });
    const running = make(bob, "running", {
      tainted: true,
      taintSources: ["web"],
    });
    const userStopped = make(alice, "running", {
      error: { code: "user_stopped", message: "stopped by user" },
    });
    const kept = make(bob, "running");
    const approving = make(alice, "awaiting_approval");
    const done = make(alice, "succeeded");
    const stopped = make(alice, "cancelled");

    expect(
      storage.runs
        .listUnfinished()
        .map((r) => r.id)
        .filter((id) => !seeded.has(id)),
    ).toEqual([
      queued.id,
      waiting.id,
      running.id,
      userStopped.id,
      kept.id,
      approving.id,
    ]);

    const excluded = new Set([kept.id, ...seeded]);
    const ended = storage.runs.abortOrphaned(
      T0 + 50,
      ERROR,
      (run) => !excluded.has(run.id),
    );
    expect(ended.map((r) => r.id).sort()).toEqual(
      [queued.id, waiting.id, running.id, userStopped.id, approving.id].sort(),
    );
    for (const run of ended) {
      expect(run.status).toBe("cancelled");
      expect(run.finishedAt).toBe(T0 + 50);
      expect(run.waiting).toBeUndefined();
      if (run.id === userStopped.id) {
        // Explicit Stop before crash closes cleanly without hub_restart error.
        expect(run.error).toBeUndefined();
      } else {
        expect(run.error).toEqual(ERROR);
      }
    }
    // Taint is untouched.
    const taintedAfter = storage.runs.get(bob.user.id, running.id);
    expect(taintedAfter?.tainted).toBe(true);
    expect(taintedAfter?.taintSources).toEqual(["web"]);
    expect(storage.runs.get(bob.user.id, kept.id)?.status).toBe("running");
    // Terminal runs never change.
    expect(storage.runs.get(alice.user.id, done.id)?.status).toBe("succeeded");
    const stoppedAfter = storage.runs.get(alice.user.id, stopped.id);
    expect(stoppedAfter?.status).toBe("cancelled");
    expect(stoppedAfter?.error).toBeUndefined();
    expect(stoppedAfter?.finishedAt).toBe(T0 + 2);

    // Idempotent: nothing left to end except what is still excluded.
    expect(
      storage.runs.abortOrphaned(
        T0 + 60,
        ERROR,
        (run) => !excluded.has(run.id),
      ),
    ).toEqual([]);
  });

  test("recordUsage persists per-turn usage monotonically, recordUtilityUsage tracks judge/watchdog calls, and abortOrphaned reconciles transcript usage", () => {
    const { storage, alice } = setup();
    const run = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      trigger: "task",
      status: "running",
      startedAt: T0,
    });

    // Per-turn incremental persistence
    storage.runs.recordUsage(alice.user.id, run.id, {
      inputTokens: 12_000,
      outputTokens: 400,
      cachedInputTokens: 3_000,
    });
    // Record Approval brain judge & 5-minute watchdog auxiliary calls
    storage.runs.recordUtilityUsage(alice.user.id, run.id, "approvalJudge", {
      inputTokens: 250,
      outputTokens: 15,
      cachedInputTokens: 100,
    });
    storage.runs.recordUtilityUsage(alice.user.id, run.id, "watchdog", {
      inputTokens: 500,
      outputTokens: 25,
    });
    // Stale lower turn update must NOT regress main tokens or clobber utility usage
    storage.runs.recordUsage(alice.user.id, run.id, {
      inputTokens: 10_000,
      outputTokens: 600,
      cachedInputTokens: 2_000,
    });

    const mid = storage.runs.get(alice.user.id, run.id);
    expect(mid?.usage).toEqual({
      inputTokens: 12_000,
      outputTokens: 600,
      cachedInputTokens: 3_000,
      approvalJudge: {
        calls: 1,
        inputTokens: 250,
        outputTokens: 15,
        cachedInputTokens: 100,
      },
      watchdog: {
        calls: 1,
        inputTokens: 500,
        outputTokens: 25,
      },
    });

    // Hub restart orphan sweep reconciles higher transcript usage without losing utility usage
    const ended = storage.runs.abortOrphaned(
      T0 + 50,
      ERROR,
      (r) => r.id === run.id,
      "user_stopped",
      () => ({
        inputTokens: 25_000,
        outputTokens: 1_100,
        cachedInputTokens: 14_000,
      }),
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]?.usage).toEqual({
      inputTokens: 25_000,
      outputTokens: 1_100,
      cachedInputTokens: 14_000,
      approvalJudge: {
        calls: 1,
        inputTokens: 250,
        outputTokens: 15,
        cachedInputTokens: 100,
      },
      watchdog: {
        calls: 1,
        inputTokens: 500,
        outputTokens: 25,
      },
    });
    const persisted = storage.runs.get(alice.user.id, run.id);
    expect(persisted?.usage).toEqual(ended[0]?.usage);
  });

  test("summarizeConversationUsage aggregates all runs past 1,000 in one SQL query", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    storage.runs.update(alice.user.id, alice.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 10,
        reasoningTokens: 5,
        costUsd: 0.01,
      },
    });

    // Insert 1,049 more runs (total 1,050 > old COST_RUNS=1,000 cap).
    storage.db.transaction(() => {
      for (let i = 0; i < 1_049; i++) {
        storage.runs.create(alice.user.id, {
          id: newId("run"),
          conversationId: alice.conversation.id,
          botId: alice.bot.id,
          status: "succeeded",
          trigger: "user",
          startedAt: T0 + 10 + i,
          finishedAt: T0 + 11 + i,
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cachedInputTokens: 2,
            costUsd: 0.001,
          },
        });
      }
    })();

    const summary = storage.runs.summarizeConversationUsage(
      alice.user.id,
      alice.conversation.id,
    );
    expect(summary.inputTokens).toBe(100 + 1_049 * 10);
    expect(summary.outputTokens).toBe(50 + 1_049 * 5);
    expect(summary.cachedInputTokens).toBe(20 + 1_049 * 2);
    expect(summary.cacheWriteInputTokens).toBe(10);
    expect(summary.reasoningTokens).toBe(5);
    expect(summary.costUsd).toBeCloseTo(0.01 + 1_049 * 0.001, 10);
    expect(summary.hasCostUsd).toBe(true);
    expect(summary.hasUnpriced).toBe(false);
  });

  test("persists and updates answering brain, resolvedModel, and modelMismatch across API and harness runs", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const harnessRun = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: alice.conversation.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "user",
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      reasoningEffort: "high",
      startedAt: T0 + 20,
    });
    expect(harnessRun.brain).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
      reasoning: "high",
    });
    expect(harnessRun.resolvedModel).toBeUndefined();
    expect(harnessRun.modelMismatch).toBeUndefined();

    const swapped = storage.runs.update(alice.user.id, harnessRun.id, {
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    });
    expect(swapped?.resolvedModel).toBe("gemini-helium");
    expect(swapped?.modelMismatch).toBe(true);

    // Failover to an API backup brain replaces brain/model and clears mismatch cleanly.
    const failedOver = storage.runs.update(alice.user.id, harnessRun.id, {
      brain: {
        kind: "api",
        providerId: alice.provider.id,
        model: "openrouter/auto",
      },
      model: { providerId: alice.provider.id, model: "openrouter/auto" },
      resolvedModel: "anthropic/claude-sonnet-5-6",
      modelMismatch: null,
      reasoningEffort: null,
    });
    expect(failedOver?.brain).toEqual({
      kind: "api",
      providerId: alice.provider.id,
      model: "openrouter/auto",
    });
    expect(failedOver?.resolvedModel).toBe("anthropic/claude-sonnet-5-6");
    expect(failedOver?.modelMismatch).toBeUndefined();
    expect(storage.runs.get(alice.user.id, harnessRun.id)).toEqual(failedOver);
  });

  test("summarizeApiBrainUsage aggregates 4 rolling windows in one SQL query with weighted cache hit and multi-user isolation", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");
    const DAY = 86_400_000;
    const NOW = T0 + 400 * DAY;

    const addRun = (opts: {
      tenant: typeof alice;
      startedAt: number;
      brain?: Run["brain"];
      model?: Run["model"];
      usage?: Run["usage"];
    }) =>
      storage.runs.create(opts.tenant.user.id, {
        id: newId("run"),
        conversationId: opts.tenant.conversation.id,
        botId: opts.tenant.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: opts.startedAt,
        finishedAt: opts.startedAt + 1000,
        ...(opts.brain ? { brain: opts.brain } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.usage ? { usage: opts.usage } : {}),
      });

    const apiBrain = {
      kind: "api" as const,
      providerId: alice.provider.id,
      model: "claude-sonnet",
    };

    // Day window: tiny 0% cache hit run + huge 95% cache hit run -> weighted ~95% (NOT 47.5%).
    addRun({
      tenant: alice,
      startedAt: NOW - 2 * 3_600_000,
      brain: apiBrain,
      usage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        costUsd: 0.001,
      },
    });
    addRun({
      tenant: alice,
      startedAt: NOW - 1 * 3_600_000,
      brain: apiBrain,
      usage: {
        inputTokens: 200_000,
        cachedInputTokens: 190_000,
        outputTokens: 10_000,
        costUsd: 0.419,
      },
    });

    // Week window (3 days ago): unpriced run -> marks week/month/year hasUnpriced=true.
    addRun({
      tenant: alice,
      startedAt: NOW - 3 * DAY,
      brain: apiBrain,
      usage: {
        inputTokens: 10_000,
        cachedInputTokens: 5_000,
        outputTokens: 2_000,
      },
    });

    // Month window (15 days ago): legacy run with brain=null and model.providerId.
    addRun({
      tenant: alice,
      startedAt: NOW - 15 * DAY,
      model: { providerId: alice.provider.id, model: "gpt-5" },
      usage: {
        inputTokens: 20_000,
        cachedInputTokens: 10_000,
        outputTokens: 5_000,
        costUsd: 1.5,
      },
    });

    // Year window (120 days ago): exact 100% cache hit run on second provider.
    const ollama = storage.providers.create(alice.user.id, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      auth: "none",
      models: ["llama3"],
      enabled: true,
      createdAt: T0,
    });
    addRun({
      tenant: alice,
      startedAt: NOW - 120 * DAY,
      brain: { kind: "api", providerId: ollama.id, model: "llama3" },
      usage: {
        inputTokens: 5_000,
        cachedInputTokens: 5_000,
        outputTokens: 1_000,
      },
    });

    // Older than 365 days -> excluded from all windows.
    addRun({
      tenant: alice,
      startedAt: NOW - 400 * DAY,
      brain: apiBrain,
      usage: {
        inputTokens: 999_999,
        outputTokens: 999_999,
        costUsd: 999,
      },
    });

    // Harness run -> excluded from API summary.
    addRun({
      tenant: alice,
      startedAt: NOW - 60_000,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus",
      },
      usage: {
        inputTokens: 500_000,
        outputTokens: 50_000,
        costUsd: 50,
      },
    });

    // Empty aborted run (0 tokens, no cost) -> ignored.
    addRun({
      tenant: alice,
      startedAt: NOW - 60_000,
      brain: apiBrain,
      usage: { inputTokens: 0, outputTokens: 0 },
    });

    // Bob's run on Bob's provider -> must NEVER leak into Alice's summary.
    addRun({
      tenant: bob,
      startedAt: NOW - 60_000,
      brain: { kind: "api", providerId: bob.provider.id, model: "gpt-5" },
      usage: { inputTokens: 50_000, outputTokens: 10_000, costUsd: 9.99 },
    });

    const summary = storage.runs.summarizeApiBrainUsage(alice.user.id, {
      daySince: NOW - DAY,
      weekSince: NOW - 7 * DAY,
      monthSince: NOW - 30 * DAY,
      yearSince: NOW - 365 * DAY,
    });

    expect(summary.has(bob.provider.id)).toBe(false);
    const main = summary.get(alice.provider.id);
    expect(main).toBeDefined();
    expect(main?.day).toEqual({
      runCount: 2,
      inputTokens: 200_100,
      cachedInputTokens: 190_000,
      outputTokens: 10_050,
      totalTokens: 210_150,
      costUsd: 0.42,
      hasUnpriced: false,
      cacheHitPct: 95,
    });
    expect(main?.week).toEqual({
      runCount: 3,
      inputTokens: 210_100,
      cachedInputTokens: 195_000,
      outputTokens: 12_050,
      totalTokens: 222_150,
      costUsd: 0.42,
      hasUnpriced: true,
      cacheHitPct: 92.8,
    });
    expect(main?.month).toEqual({
      runCount: 4,
      inputTokens: 230_100,
      cachedInputTokens: 205_000,
      outputTokens: 17_050,
      totalTokens: 247_150,
      costUsd: 1.92,
      hasUnpriced: true,
      cacheHitPct: 89.1,
    });
    expect(main?.year).toEqual(main?.month);

    const local = summary.get(ollama.id);
    expect(local?.day.runCount).toBe(0);
    expect(local?.day.costUsd).toBeNull();
    expect(local?.day.cacheHitPct).toBeNull();
    expect(local?.year).toEqual({
      runCount: 1,
      inputTokens: 5_000,
      cachedInputTokens: 5_000,
      outputTokens: 1_000,
      totalTokens: 6_000,
      costUsd: null,
      hasUnpriced: true,
      cacheHitPct: 100,
    });
  });

  test("summarizeApiBrainUsage gives brain owners combined spend across recipients while keeping recipients strictly self-scoped", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");
    const carol = seedTenant(storage, "carol", "member");
    const DAY = 86_400_000;
    const NOW = T0 + 100 * DAY;

    const sharedOnlyByRecipient = storage.providers.create(alice.user.id, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Shared Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      auth: "api_key",
      models: ["gemini-2.5-pro"],
      enabled: true,
      createdAt: T0 + 1,
    });

    const addRun = (
      tenant: typeof alice,
      providerId: typeof alice.provider.id,
      startedAt: number,
      usage: Run["usage"],
    ) =>
      storage.runs.create(tenant.user.id, {
        id: newId("run"),
        conversationId: tenant.conversation.id,
        botId: tenant.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt,
        finishedAt: startedAt + 500,
        brain: { kind: "api", providerId, model: "m1" },
        usage,
      });

    // Alice + Bob + Carol all run on Alice's primary provider.
    addRun(alice, alice.provider.id, NOW - 1_000, {
      inputTokens: 100_000,
      cachedInputTokens: 80_000,
      outputTokens: 20_000,
      costUsd: 4,
    });
    addRun(bob, alice.provider.id, NOW - 2_000, {
      inputTokens: 50_000,
      cachedInputTokens: 25_000,
      outputTokens: 5_000,
      costUsd: 1.5,
    });
    addRun(carol, alice.provider.id, NOW - 3_000, {
      inputTokens: 50_000,
      cachedInputTokens: 5_000,
      outputTokens: 5_000,
      costUsd: 0.5,
    });

    // Only Bob ran on Alice's second owned provider (Alice has 0 own runs on it).
    addRun(bob, sharedOnlyByRecipient.id, NOW - 4_000, {
      inputTokens: 10_000,
      cachedInputTokens: 9_000,
      outputTokens: 2_000,
      costUsd: 0.3,
    });

    // Bob's own private provider -> must never leak into Alice or Carol.
    addRun(bob, bob.provider.id, NOW - 5_000, {
      inputTokens: 70_000,
      cachedInputTokens: 0,
      outputTokens: 10_000,
      costUsd: 9.99,
    });

    const windows = {
      daySince: NOW - DAY,
      weekSince: NOW - 7 * DAY,
      monthSince: NOW - 30 * DAY,
      yearSince: NOW - 365 * DAY,
    };

    // Owner (payer) sees everyone's combined spend/tokens/cache on both owned providers.
    const aliceSummary = storage.runs.summarizeApiBrainUsage(
      alice.user.id,
      windows,
    );
    expect(aliceSummary.has(bob.provider.id)).toBe(false);
    expect(aliceSummary.get(alice.provider.id)?.day).toEqual({
      runCount: 3,
      inputTokens: 200_000,
      cachedInputTokens: 110_000,
      outputTokens: 30_000,
      totalTokens: 230_000,
      costUsd: 6,
      hasUnpriced: false,
      cacheHitPct: 55,
    });
    expect(aliceSummary.get(sharedOnlyByRecipient.id)?.day).toEqual({
      runCount: 1,
      inputTokens: 10_000,
      cachedInputTokens: 9_000,
      outputTokens: 2_000,
      totalTokens: 12_000,
      costUsd: 0.3,
      hasUnpriced: false,
      cacheHitPct: 90,
    });

    // Recipient Bob sees strictly only Bob's own runs on Alice's providers + Bob's own provider.
    const bobSummary = storage.runs.summarizeApiBrainUsage(
      bob.user.id,
      windows,
    );
    expect(bobSummary.get(alice.provider.id)?.day).toEqual({
      runCount: 1,
      inputTokens: 50_000,
      cachedInputTokens: 25_000,
      outputTokens: 5_000,
      totalTokens: 55_000,
      costUsd: 1.5,
      hasUnpriced: false,
      cacheHitPct: 50,
    });
    expect(bobSummary.get(bob.provider.id)?.day.costUsd).toBe(9.99);

    // Recipient Carol sees strictly only Carol's own run (never Alice's or Bob's).
    const carolSummary = storage.runs.summarizeApiBrainUsage(
      carol.user.id,
      windows,
    );
    expect(carolSummary.has(bob.provider.id)).toBe(false);
    expect(carolSummary.has(sharedOnlyByRecipient.id)).toBe(false);
    expect(carolSummary.get(alice.provider.id)?.day).toEqual({
      runCount: 1,
      inputTokens: 50_000,
      cachedInputTokens: 5_000,
      outputTokens: 5_000,
      totalTokens: 55_000,
      costUsd: 0.5,
      hasUnpriced: false,
      cacheHitPct: 10,
    });
  });
});
