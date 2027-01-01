import { afterEach, describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import {
  sanitizeErrorCategory,
  sanitizeTelemetryToolName,
  telemetryRepo,
} from "./telemetry.ts";

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0).reverse()) close();
});

function setup() {
  const storage = memoryStorage();
  open.push(() => storage.close());
  const alice = seedTenant(storage, "alice");
  const bob = seedTenant(storage, "bob");
  return { storage, alice, bob };
}

describe("telemetry sanitizers (zero raw secrets or oversized payloads)", () => {
  test("sanitizeTelemetryToolName strips control chars, spaces, and secret-like payloads", () => {
    expect(sanitizeTelemetryToolName("files_read")).toBe("files_read");
    expect(sanitizeTelemetryToolName("mcp_hub_shell")).toBe("mcp_hub_shell");
    expect(sanitizeTelemetryToolName("  ")).toBe("unknown");
    expect(sanitizeTelemetryToolName("tool\x00\nwith spaces")).toBe(
      "tool_with_spaces",
    );
    expect(
      sanitizeTelemetryToolName("https://user:pass@example.com/secret"),
    ).toBe("unknown");
    expect(sanitizeTelemetryToolName("a".repeat(300)).length).toBe(128);
  });

  test("sanitizeErrorCategory keeps short codes and collapses free-text/secret messages", () => {
    expect(sanitizeErrorCategory("TIMEOUT")).toBe("timeout");
    expect(sanitizeErrorCategory("sandbox_confined")).toBe("sandbox_confined");
    expect(sanitizeErrorCategory("invalid_args")).toBe("invalid_args");
    expect(sanitizeErrorCategory("")).toBeNull();
    expect(sanitizeErrorCategory(null)).toBeNull();
    // Free-text error containing a secret or single-token secrets must collapse to "error".
    expect(
      sanitizeErrorCategory("Authorization: Bearer sk-live-secret-123456789"),
    ).toBe("error");
    expect(sanitizeErrorCategory("sk-ant-api03-supersecret")).toBe("error");
    expect(sanitizeErrorCategory("ghp_1234567890abcdef")).toBe("error");
    expect(sanitizeErrorCategory("user:password123")).toBe("error");
    expect(sanitizeErrorCategory("x".repeat(49))).toBe("error");
  });
});

describe("telemetryRepo", () => {
  test("records per-tool timing, p95 latency, approval queueWaitMs, failure hotspots, and run wait stats", () => {
    const { storage, alice } = setup();
    const t0 = 1_700_000_000_000;
    const run1 = newId("run");
    const run2 = newId("run");

    // 20 shell calls with durations 100..2000 ms (p95 = 1900 ms)
    for (let i = 1; i <= 20; i++) {
      const start = t0 + i * 1000;
      const dur = i * 100;
      storage.telemetry.recordToolCall({
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: run1,
        conversationId: alice.conversation.id,
        tool: "shell",
        source: "device",
        outcome: i === 20 ? "timeout" : "ok",
        errorCategory: i === 20 ? "timeout" : null,
        durationMs: dur,
        queueWaitMs: i === 1 ? 450 : 0,
        startedAt: start,
        endedAt: start + dur,
      });
    }

    // Secret-like error string must be collapsed before storage.
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      runId: run2,
      conversationId: alice.conversation.id,
      tool: "web_fetch",
      source: "hub",
      outcome: "error",
      errorCategory: "Bearer sk-ant-secret-99999 failed with 500",
      durationMs: 320,
      startedAt: t0 + 30_000,
      endedAt: t0 + 30_320,
    });
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      runId: run2,
      conversationId: alice.conversation.id,
      tool: "web_fetch",
      source: "hub",
      outcome: "denied",
      errorCategory: "denied",
      durationMs: 5,
      queueWaitMs: 1200,
      startedAt: t0 + 31_000,
      endedAt: t0 + 31_005,
    });

    storage.telemetry.recordRunStart({
      runId: run1,
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: alice.conversation.id,
      trigger: "task",
      queueWaitMs: 2500,
      status: "running",
      startedAt: t0,
    });
    storage.telemetry.recordRunFinish({
      runId: run1,
      userId: alice.user.id,
      status: "succeeded",
      durationMs: 25_000,
      finishedAt: t0 + 25_000,
    });
    storage.telemetry.recordRunStart({
      runId: run2,
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: alice.conversation.id,
      trigger: "user",
      queueWaitMs: 0,
      status: "running",
      startedAt: t0 + 30_000,
    });
    storage.telemetry.recordRunFinish({
      runId: run2,
      userId: alice.user.id,
      status: "failed",
      errorCategory: "rate_limited",
      durationMs: 4000,
      finishedAt: t0 + 34_000,
    });

    const summary = storage.telemetry.summarize(alice.user.id, {
      sinceMs: t0 - 1000,
      sortBy: "total_duration",
    });

    expect(summary.totals).toEqual({
      totalCalls: 22,
      okCalls: 19,
      errorCalls: 1,
      timeoutCalls: 1,
      deniedCalls: 1,
      cancelledCalls: 0,
      totalDurationMs: 21_325,
      avgDurationMs: Math.round(21_325 / 22),
      maxDurationMs: 2000,
      totalQueueWaitMs: 1650,
    });

    expect(summary.tools[0]).toMatchObject({
      tool: "shell",
      source: "device",
      calls: 20,
      okCalls: 19,
      timeoutCalls: 1,
      totalDurationMs: 21_000,
      avgDurationMs: 1050,
      p95DurationMs: 1900,
      maxDurationMs: 2000,
      maxQueueWaitMs: 450,
      topErrorCategories: [{ category: "timeout", count: 1 }],
    });

    // Verify no raw secret ever reached SQLite.
    const rawCats = storage.db
      .query<{ error_category: string | null }, []>(
        "SELECT error_category FROM tool_telemetry",
      )
      .all()
      .map((r) => r.error_category);
    expect(JSON.stringify(rawCats)).not.toContain("sk-ant-secret");
    expect(rawCats).toContain("error");

    // Verify error sort orders web_fetch (2 failures) ahead of shell (1 timeout).
    const byErr = storage.telemetry.summarize(alice.user.id, {
      sortBy: "errors",
    });
    expect(byErr.tools[0]?.tool).toBe("web_fetch");

    expect(summary.runWait).toEqual({
      totalRuns: 2,
      queuedRuns: 1,
      avgQueueWaitMs: 1250,
      p95QueueWaitMs: 2500,
      maxQueueWaitMs: 2500,
      avgDurationMs: 14_500,
      maxDurationMs: 25_000,
      byStatus: { succeeded: 1, failed: 1 },
      topErrorCategories: [{ category: "rate_limited", count: 1 }],
    });
  });

  test("enforces strict user isolation across tool & run telemetry reads and updates", () => {
    const { storage, alice, bob } = setup();
    const t0 = 1_700_000_000_000;
    const aliceRun = newId("run");

    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      runId: aliceRun,
      conversationId: alice.conversation.id,
      tool: "shell",
      source: "device",
      outcome: "ok",
      durationMs: 777,
      startedAt: t0,
      endedAt: t0 + 777,
    });
    storage.telemetry.recordRunStart({
      runId: aliceRun,
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: alice.conversation.id,
      trigger: "user",
      queueWaitMs: 500,
      status: "running",
      startedAt: t0,
    });

    // Bob attempting to finalize Alice's run is ignored.
    storage.telemetry.recordRunFinish({
      runId: aliceRun,
      userId: bob.user.id,
      status: "failed",
      errorCategory: "tampered",
      durationMs: 1,
      finishedAt: t0 + 1,
    });

    const bobSummary = storage.telemetry.summarize(bob.user.id);
    expect(bobSummary.totals.totalCalls).toBe(0);
    expect(bobSummary.runWait.totalRuns).toBe(0);
    expect(bobSummary.tools).toEqual([]);

    const aliceSummary = storage.telemetry.summarize(alice.user.id);
    expect(aliceSummary.totals.totalCalls).toBe(1);
    expect(aliceSummary.runWait.totalRuns).toBe(1);
    expect(aliceSummary.runWait.byStatus).toEqual({ running: 1 });
  });

  test("pruneOlderThan deletes expired rows in bounded batches while keeping 180-day rows intact", () => {
    const { storage, alice } = setup();
    const dayMs = 86_400_000;
    const now = 1_800_000_000_000;
    const cutoff = now - 180 * dayMs;

    // 5 expired rows (>180d old) and 3 fresh rows (<180d old)
    for (let i = 0; i < 5; i++) {
      const ts = cutoff - (i + 1) * dayMs;
      storage.telemetry.recordToolCall({
        userId: alice.user.id,
        botId: alice.bot.id,
        tool: "old_tool",
        source: "hub",
        outcome: "ok",
        durationMs: 50,
        startedAt: ts,
        endedAt: ts + 50,
      });
      storage.telemetry.recordRunStart({
        runId: newId("run"),
        userId: alice.user.id,
        botId: alice.bot.id,
        conversationId: alice.conversation.id,
        trigger: "user",
        queueWaitMs: 10,
        status: "succeeded",
        startedAt: ts,
      });
    }
    for (let i = 0; i < 3; i++) {
      const ts = cutoff + (i + 1) * dayMs;
      storage.telemetry.recordToolCall({
        userId: alice.user.id,
        botId: alice.bot.id,
        tool: "fresh_tool",
        source: "hub",
        outcome: "ok",
        durationMs: 80,
        startedAt: ts,
        endedAt: ts + 80,
      });
      storage.telemetry.recordRunStart({
        runId: newId("run"),
        userId: alice.user.id,
        botId: alice.bot.id,
        conversationId: alice.conversation.id,
        trigger: "user",
        queueWaitMs: 20,
        status: "succeeded",
        startedAt: ts,
      });
    }

    const removed = storage.telemetry.pruneOlderThan(cutoff, {
      batchSize: 2,
      maxBatches: 10,
    });
    expect(removed).toEqual({ toolRows: 5, runRows: 5 });

    const remaining = storage.telemetry.summarize(alice.user.id);
    expect(remaining.totals.totalCalls).toBe(3);
    expect(remaining.tools.map((t) => t.tool)).toEqual(["fresh_tool"]);
    expect(remaining.runWait.totalRuns).toBe(3);

    // Verify run pruning uses idx_run_telemetry_started instead of a full table scan.
    const plan = storage.db
      .query<{ detail: string }, [number, number, number]>(
        `EXPLAIN QUERY PLAN
         DELETE FROM run_telemetry
         WHERE run_id IN (
           SELECT run_id FROM run_telemetry
           WHERE started_at < ?
             AND COALESCE(finished_at, started_at) < ?
           LIMIT ?
         )`,
      )
      .all(cutoff, cutoff, 100)
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_run_telemetry_started");
  });

  test("computes accurate p95 across many tools in one batched query and prevents noisy-tool error-category starvation", () => {
    const { storage, alice } = setup();
    const baseTs = 1_750_000_000_000;

    // 1. Seed 25 tools with distinct durations to verify batched p95 accuracy and query count.
    for (let t = 0; t < 25; t++) {
      for (let i = 1; i <= 20; i++) {
        const dur = (t + 1) * 10 + i;
        storage.telemetry.recordToolCall({
          userId: alice.user.id,
          botId: alice.bot.id,
          tool: `batch_tool_${t}`,
          source: "hub",
          outcome: "ok",
          durationMs: dur,
          startedAt: baseTs + t * 100 + i,
          endedAt: baseTs + t * 100 + i + dur,
        });
      }
    }

    // 2. Seed a noisy tool with 400 distinct error categories (count=2 each)
    // and a quiet tool with 1 error category (count=1) — previously starved by global LIMIT 300.
    for (let c = 0; c < 400; c++) {
      const cat = `noisy_cat_${String(c).padStart(3, "0")}`;
      for (let r = 0; r < 2; r++) {
        storage.telemetry.recordToolCall({
          userId: alice.user.id,
          botId: alice.bot.id,
          tool: "noisy_tool",
          source: "hub",
          outcome: "error",
          errorCategory: cat,
          durationMs: 10,
          startedAt: baseTs + 50_000 + c * 2 + r,
          endedAt: baseTs + 50_000 + c * 2 + r + 10,
        });
      }
    }
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      tool: "quiet_tool",
      source: "hub",
      outcome: "error",
      errorCategory: "rare_failure",
      durationMs: 5,
      startedAt: baseTs + 60_000,
      endedAt: baseTs + 60_005,
    });

    // Verify p95 accuracy and single batched duration query (zero O(N) per-tool queries).
    let queryAllCalls = 0;
    const rawQuery = storage.db.query.bind(storage.db);
    const countedDb = Object.create(storage.db) as typeof storage.db;
    countedDb.query = ((...args: Parameters<typeof rawQuery>) => {
      const stmt = rawQuery(...args);
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...a: Parameters<typeof origAll>) => {
        queryAllCalls++;
        return origAll(...a);
      }) as typeof stmt.all;
      return stmt;
    }) as typeof storage.db.query;
    const countedRepo = telemetryRepo(countedDb);
    const summary = countedRepo.summarize(alice.user.id, {
      sortBy: "p95_duration",
      limit: 50,
    });
    // Previously ran 27+ extra per-tool duration queries; now batched into 1 duration query (7 total .all calls).
    expect(queryAllCalls).toBeLessThanOrEqual(8);

    // For batch_tool_24, 20 samples are 251..270 -> p95 index ceil(0.95 * 20) - 1 = 18 -> 269.
    const slowest = summary.tools.find((t) => t.tool === "batch_tool_24");
    expect(slowest?.p95DurationMs).toBe(269);
    const fastest = summary.tools.find((t) => t.tool === "batch_tool_0");
    expect(fastest?.p95DurationMs).toBe(29);

    // Noisy tool capped at top 5 error categories, and quiet tool is NOT starved.
    const noisy = summary.tools.find((t) => t.tool === "noisy_tool");
    expect(noisy?.topErrorCategories).toHaveLength(5);
    const quiet = summary.tools.find((t) => t.tool === "quiet_tool");
    expect(quiet?.topErrorCategories).toEqual([
      { category: "rare_failure", count: 1 },
    ]);
  });

  test("records sanitized answering brain, requested/resolved models, and mismatch flag on run_telemetry", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const runId = newId("run");
    const baseAt = 1_700_000_000_000;
    storage.telemetry.recordRunStart({
      runId,
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: alice.conversation.id,
      trigger: "user",
      queueWaitMs: 0,
      status: "running",
      startedAt: baseAt,
    });
    storage.telemetry.recordRunFinish({
      runId,
      userId: alice.user.id,
      status: "succeeded",
      durationMs: 1200,
      finishedAt: baseAt + 1200,
      brainId: "harness:antigravity:default",
      requestedModel: "gemini-4-neon",
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    });
    const row = storage.db
      .query<
        {
          brain_id: string | null;
          requested_model: string | null;
          resolved_model: string | null;
          model_mismatch: number | null;
        },
        [string]
      >(
        "SELECT brain_id, requested_model, resolved_model, model_mismatch FROM run_telemetry WHERE run_id = ?",
      )
      .get(runId);
    expect(row).toEqual({
      brain_id: "harness:antigravity:default",
      requested_model: "gemini-4-neon",
      resolved_model: "gemini-helium",
      model_mismatch: 1,
    });

    // Secret-shaped values are dropped cleanly instead of persisted.
    const badRunId = newId("run");
    storage.telemetry.recordRunStart({
      runId: badRunId,
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: alice.conversation.id,
      trigger: "user",
      queueWaitMs: 0,
      status: "running",
      startedAt: baseAt + 2000,
    });
    storage.telemetry.recordRunFinish({
      runId: badRunId,
      userId: alice.user.id,
      status: "succeeded",
      durationMs: 100,
      finishedAt: baseAt + 2100,
      brainId: "invalid brain with spaces",
      requestedModel: "sk-secret-key",
      resolvedModel: "https://evil.example/model",
      modelMismatch: false,
    });
    const badRow = storage.db
      .query<
        {
          brain_id: string | null;
          requested_model: string | null;
          resolved_model: string | null;
          model_mismatch: number | null;
        },
        [string]
      >(
        "SELECT brain_id, requested_model, resolved_model, model_mismatch FROM run_telemetry WHERE run_id = ?",
      )
      .get(badRunId);
    expect(badRow).toEqual({
      brain_id: null,
      requested_model: null,
      resolved_model: null,
      model_mismatch: 0,
    });
  });
});
