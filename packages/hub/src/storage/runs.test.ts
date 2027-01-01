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
});
