import { describe, expect, test } from "bun:test";
import { newId, type Usage } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../../testing/storage/testing.ts";
import { silentLogger } from "../../log.ts";
import { createEventStream } from "../../stream/index.ts";
import { parsePriceTable } from "../prices.ts";
import { createRunFinisher } from "../runs/shared.ts";
import { createCostAccounting } from "./tracker.ts";

describe("cost/tracker: RunCostTracker and CostAccounting (DA-06, DA-07)", () => {
  test("sums prior conversation runs with live usage and checks session token budget", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });

    // Prior finished run spent 600 tokens (400 in / 200 out, 50 cached).
    storage.runs.update(alice.user.id, alice.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1_000,
      usage: { inputTokens: 400, outputTokens: 200, cachedInputTokens: 50 },
    });

    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 1_000,
      prices: undefined,
    });

    const tracker = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    expect(tracker.sessionTokens()).toBe(600);
    expect(tracker.checkBudget()).toBeNull();

    tracker.addUsage(250, 100, 25);
    expect(tracker.usage).toEqual({
      inputTokens: 250,
      outputTokens: 100,
      cachedInputTokens: 25,
    });
    expect(tracker.sessionTokens()).toBe(950);
    expect(tracker.sessionUsage()).toEqual({
      inputTokens: 650,
      outputTokens: 300,
      cachedInputTokens: 75,
    });
    expect(tracker.checkBudget()).toBeNull();

    // Reaching 1,000 triggers budget_exhausted.
    tracker.addUsage(50, 0);
    expect(tracker.sessionTokens()).toBe(1_000);
    expect(tracker.checkBudget()?.code).toBe("budget_exhausted");
  });

  test("shares spend between a parent run and its delegated child (H-41 review 1)", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });

    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 500,
      prices: undefined,
    });

    const parent = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    parent.addUsage(100, 100);
    expect(parent.sessionTokens()).toBe(200);

    const child = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
      parent.spend,
    );
    child.addUsage(200, 100);
    // Child sees parent live spend (200) + its own spend (300) = 500 -> exhausted.
    expect(child.sessionTokens()).toBe(500);
    expect(child.checkBudget()?.code).toBe("budget_exhausted");

    // Once child finishes, folding its usage into parent updates parent's total & budget.
    parent.recordChildUsage(child.usage);
    expect(parent.sessionTokens()).toBe(500);
    expect(parent.sessionUsage()).toEqual({
      inputTokens: 300,
      outputTokens: 200,
    });
    expect(parent.checkBudget()?.code).toBe("budget_exhausted");
  });

  test("includes child input/output/costUsd in sessionUsage so sessionUsage and sessionTokens agree for costMoney rate", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const prices = parsePriceTable(
      JSON.stringify({ "test-model": { input: 2, output: 10 } }),
    );
    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 1_000_000,
      prices,
    });

    const parent = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    parent.addUsage(200_000, 100_000, 50_000, { costUsd: 1.4 });

    const child = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
      parent.spend,
    );
    child.addUsage(300_000, 100_000, 25_000, { costUsd: 1.6 });

    // Before folding, child's sessionUsage agrees with child's sessionTokens.
    expect(child.sessionTokens()).toBe(700_000);
    expect(child.sessionUsage()).toEqual({
      inputTokens: 500_000,
      outputTokens: 200_000,
      cachedInputTokens: 75_000,
      costUsd: 3.0,
    });

    // After folding child into parent, parent's sessionUsage & sessionTokens agree and costMoney rate is exact.
    parent.recordChildUsage(child.usage);
    expect(parent.sessionTokens()).toBe(700_000);
    expect(parent.sessionUsage()).toEqual({
      inputTokens: 500_000,
      outputTokens: 200_000,
      cachedInputTokens: 75_000,
      costUsd: 3.0,
    });

    const money = accounting.costMoney(
      parent.pricedFor("test-model"),
      parent.usage,
      parent.sessionTokens(),
    );
    expect(money?.run.total).toBeCloseTo(1.4, 6);
    expect(money?.session.total).toBeCloseTo(3.0, 6);
    expect(money?.budget).toBeCloseTo((3.0 / 700_000) * 1_000_000, 6);
  });

  test("sums more than 1,000 prior runs in a conversation without truncation", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    storage.db.transaction(() => {
      for (let i = 0; i < 1_050; i++) {
        storage.runs.create(alice.user.id, {
          id: newId("run"),
          conversationId: alice.conversation.id,
          botId: alice.bot.id,
          status: "succeeded",
          trigger: "user",
          startedAt: T0 + i,
          finishedAt: T0 + i + 1,
          usage: { inputTokens: 10, outputTokens: 5 },
        });
      }
    })();

    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 20_000,
      prices: undefined,
    });
    const tracker = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    expect(tracker.sessionTokens()).toBe(1_050 * 15);
    expect(tracker.sessionUsage()).toEqual({
      inputTokens: 1_050 * 10,
      outputTokens: 1_050 * 5,
    });
  });

  test("computes run/session/budget money when model is priced and undefined otherwise", () => {
    const storage = memoryStorage();
    const stream = createEventStream({ storage, logger: silentLogger });
    const prices = parsePriceTable(
      JSON.stringify({ "test-model": { input: 2, output: 10 } }),
    );
    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0,
      sessionBudget: 1_000_000,
      prices,
    });

    const usage: Usage = { inputTokens: 500_000, outputTokens: 100_000 };
    const money = accounting.costMoney(
      { model: "test-model", session: usage },
      usage,
      600_000,
    );
    expect(money).toBeDefined();
    expect(money?.run.total).toBeCloseTo(2.0, 6);
    expect(money?.session.total).toBeCloseTo(2.0, 6);
    expect(money?.budget).toBeCloseTo((2.0 / 600_000) * 1_000_000, 6);

    expect(
      accounting.costMoney(
        { model: "unpriced-model", session: usage },
        usage,
        600_000,
      ),
    ).toBeUndefined();
  });

  test("noteCost writes a closing trace note sequentially and emits trace.step", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });

    // Seed an existing trace step at index 2.
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      index: 2,
      kind: "note",
      level: "info",
      text: "earlier",
      runId: alice.run.id,
      conversationId: alice.conversation.id,
      startedAt: T0,
      endedAt: T0,
    });

    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 5_000,
      sessionBudget: 2_000,
      prices: undefined,
    });

    accounting.noteCost(
      alice.user.id,
      alice.run.id,
      { inputTokens: 120, outputTokens: 80 },
      500,
    );

    const steps = storage.traceSteps.listForRun(alice.user.id, alice.run.id);
    const last = steps.at(-1);
    expect(last?.index).toBe(3);
    expect(last?.kind).toBe("note");
    if (last?.kind === "note") {
      expect(last.text).toBe(
        "cost: this run 120 in / 80 out; this conversation 500 of its 2000 tokens",
      );
    }
    const events = storage.events
      .list(alice.user.id)
      .filter((ev) => ev.type === "trace.step");
    expect(events).toHaveLength(1);
    if (events[0]?.type === "trace.step") {
      expect(events[0].data.step.index).toBe(3);
    }
  });

  test("accumulates cacheWriteInputTokens, reasoningTokens, and exact costUsd across steps and runs without a price table", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });

    storage.runs.update(alice.user.id, alice.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1_000,
      usage: {
        inputTokens: 1_000,
        outputTokens: 200,
        cachedInputTokens: 400,
        cacheWriteInputTokens: 300,
        reasoningTokens: 50,
        costUsd: 0.01,
      },
    });

    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 10_000,
      prices: undefined,
    });

    const tracker = accounting.createRunTracker(
      alice.user.id,
      alice.conversation.id,
    );
    tracker.addUsage(500, 100, 200, {
      cacheWriteInputTokens: 100,
      reasoningTokens: 25,
      costUsd: 0.005,
    });
    tracker.addUsage(300, 50, 100, {
      cacheWriteInputTokens: 50,
      reasoningTokens: 15,
      costUsd: 0.0025,
    });

    expect(tracker.usage).toEqual({
      inputTokens: 800,
      outputTokens: 150,
      cachedInputTokens: 300,
      cacheWriteInputTokens: 150,
      reasoningTokens: 40,
      costUsd: 0.0075,
    });
    expect(tracker.sessionUsage()).toEqual({
      inputTokens: 1_800,
      outputTokens: 350,
      cachedInputTokens: 700,
      cacheWriteInputTokens: 450,
      reasoningTokens: 90,
      costUsd: 0.0175,
    });

    const money = accounting.costMoney(
      tracker.pricedFor("openrouter/model"),
      tracker.usage,
      tracker.sessionTokens(),
    );
    expect(money).toBeDefined();
    expect(money?.run.total).toBeCloseTo(0.0075, 10);
    expect(money?.session.total).toBeCloseTo(0.0175, 10);
  });

  test("appends Computer Use calls, tokens, cost, and model to costNote and records CU-only harness runs via createRunFinisher", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const accounting = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 5_000,
      sessionBudget: 0,
      prices: undefined,
    });
    const finish = createRunFinisher({
      storage,
      stream,
      now: () => T0 + 5_000,
      scrubFit: () => (s) => s,
      cost: accounting,
      orderedBy: new Map(),
    });

    // Harness runtime reported 0 native tokens, but ran 3 Computer Use calls.
    const ended = finish(
      alice.user.id,
      alice.run.id,
      "succeeded",
      undefined,
      {
        inputTokens: 0,
        outputTokens: 0,
        computerUse: {
          model: "models/gemini-decision-2",
          calls: 3,
          inputTokens: 2_400,
          outputTokens: 45,
          costUsd: 0.0008,
        },
      },
      { text: "Done", conversationId: alice.conversation.id },
    );

    expect(ended.usage?.computerUse).toEqual({
      model: "models/gemini-decision-2",
      calls: 3,
      inputTokens: 2_400,
      outputTokens: 45,
      costUsd: 0.0008,
    });
    const steps = storage.traceSteps.listForRun(alice.user.id, alice.run.id);
    const note = steps.at(-1);
    expect(note?.kind).toBe("note");
    if (note?.kind === "note") {
      expect(note.text).toBe(
        "cost: this run 0 in / 0 out; this conversation 0 tokens; computer use: 3 calls, 2400 in / 45 out ($0.0008) on models/gemini-decision-2",
      );
    }
  });
});
