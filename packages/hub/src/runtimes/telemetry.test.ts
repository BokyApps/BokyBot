import { afterEach, describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { HubToolContext } from "../tools/types.ts";
import { runtimeTelemetryTools } from "./telemetry.ts";

const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
});

function ctxFor(
  userId: HubToolContext["userId"],
  bot: HubToolContext["bot"],
  extra: Partial<HubToolContext> = {},
): HubToolContext {
  return {
    userId,
    bot,
    allowedDevices: "all",
    runId: newId("run"),
    callId: newId("toolCall"),
    conversationId: newId("conversation"),
    tainted: false,
    signal: new AbortController().signal,
    progress: () => {},
    model: "test-model",
    ...extra,
  };
}

describe("tool_telemetry read-only Hub audit tool", () => {
  test("summarizes 30-180 day slow tools, run waits, and failure hotspots scoped to the caller", async () => {
    const storage = memoryStorage();
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice");
    const bob = seedTenant(storage, "bob");
    const now = Date.parse("2026-12-28T12:00:00.000Z");
    const dayMs = 86_400_000;

    // Seed Alice's recent (10d) and older (120d) calls, plus Bob's call
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      tool: "shell",
      source: "device",
      outcome: "ok",
      durationMs: 4200,
      startedAt: now - 10 * dayMs,
      endedAt: now - 10 * dayMs + 4200,
    });
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      tool: "files_grep",
      source: "device",
      outcome: "timeout",
      errorCategory: "timeout",
      durationMs: 9500,
      startedAt: now - 120 * dayMs,
      endedAt: now - 120 * dayMs + 9500,
    });
    storage.telemetry.recordToolCall({
      userId: bob.user.id,
      botId: bob.bot.id,
      tool: "secret_bob_tool",
      source: "hub",
      outcome: "ok",
      durationMs: 99_999,
      startedAt: now - 1 * dayMs,
      endedAt: now - 1 * dayMs + 99_999,
    });

    const [tool] = runtimeTelemetryTools(storage, { now: () => now });
    if (!tool) throw new Error("missing tool_telemetry");
    expect(tool.def.spec.name).toBe("tool_telemetry");
    expect(tool.def.spec.risk).toBe("read");
    expect(tool.source).toBe("memory");

    // Default 30-day window returns Alice's 10d call only, never Bob's.
    const r30 = await tool.run({}, ctxFor(alice.user.id, alice.bot));
    expect(r30.status).toBe("ok");
    const p30 = JSON.parse(r30.output);
    expect(p30.totals.totalCalls).toBe(1);
    expect(p30.tools.map((t: { tool: string }) => t.tool)).toEqual(["shell"]);
    expect(r30.output).not.toContain("secret_bob_tool");

    // 180-day window includes the 120d timeout hotspot as well.
    const r180 = await tool.run(
      { days: 180, sortBy: "total_duration" },
      ctxFor(alice.user.id, alice.bot),
    );
    expect(r180.status).toBe("ok");
    const p180 = JSON.parse(r180.output);
    expect(p180.totals.totalCalls).toBe(2);
    expect(p180.tools[0].tool).toBe("files_grep");
    expect(p180.failureHotspots).toHaveLength(1);
    expect(p180.failureHotspots[0]).toMatchObject({
      tool: "files_grep",
      outcome: "timeout",
      errorCategory: "timeout",
      count: 1,
    });

    // Bob querying by Alice's botId gets zero rows (cross-user isolation).
    const rBob = await tool.run(
      { days: 180, bot: alice.bot.id },
      ctxFor(bob.user.id, bob.bot),
    );
    expect(rBob.status).toBe("ok");
    expect(JSON.parse(rBob.output).totals.totalCalls).toBe(0);
  });

  test("rejects external-app chats, scopes shared bots to themselves, and rejects invalid dates", async () => {
    const storage = memoryStorage();
    close.push(() => storage.close());
    const alice = seedTenant(storage, "alice");
    const bob = seedTenant(storage, "bob");
    const now = Date.parse("2026-12-28T12:00:00.000Z");

    const secondBot = storage.bots.create(bob.user.id, {
      id: newId("bot"),
      name: "BobOther",
      avatar: "preset:coder",
      instructions: "Help.",
      tools: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: now,
      updatedAt: now,
    });

    storage.telemetry.recordToolCall({
      userId: bob.user.id,
      botId: alice.bot.id,
      tool: "shared_tool",
      source: "hub",
      outcome: "ok",
      durationMs: 100,
      startedAt: now - 1000,
      endedAt: now - 900,
    });
    storage.telemetry.recordToolCall({
      userId: bob.user.id,
      botId: secondBot.id,
      tool: "private_bot_tool",
      source: "hub",
      outcome: "ok",
      durationMs: 900,
      startedAt: now - 1000,
      endedAt: now - 100,
    });

    const [tool] = runtimeTelemetryTools(storage, { now: () => now });
    if (!tool) throw new Error("missing tool_telemetry");

    // External app chat is refused.
    const ext = await tool.run(
      {},
      ctxFor(alice.user.id, alice.bot, { externalApp: true }),
    );
    expect(ext.status).toBe("error");
    expect(ext.error?.code).toBe("forbidden");

    // Shared bot (alice.bot running for bob) only sees telemetry from alice.bot, not BobOther.
    const shared = await tool.run({}, ctxFor(bob.user.id, alice.bot));
    expect(shared.status).toBe("ok");
    const parsed = JSON.parse(shared.output);
    expect(parsed.tools.map((t: { tool: string }) => t.tool)).toEqual([
      "shared_tool",
    ]);
    expect(shared.output).not.toContain("private_bot_tool");

    // Calendar rollover dates and inverted since > before ranges are rejected.
    const badDate = await tool.run(
      { since: "2026-02-30" },
      ctxFor(alice.user.id, alice.bot),
    );
    expect(badDate.status).toBe("error");
    expect(badDate.error?.code).toBe("invalid_args");

    const inverted = await tool.run(
      { since: "2026-12-20", before: "2026-12-01" },
      ctxFor(alice.user.id, alice.bot),
    );
    expect(inverted.status).toBe("error");
    expect(inverted.error?.code).toBe("invalid_args");

    // before-only query older than 30 days does not apply an implicit 30d floor.
    const oldTs = Date.parse("2026-09-15T12:00:00.000Z");
    storage.telemetry.recordToolCall({
      userId: alice.user.id,
      botId: alice.bot.id,
      tool: "old_sept_tool",
      source: "hub",
      outcome: "ok",
      durationMs: 250,
      startedAt: oldTs,
      endedAt: oldTs + 250,
    });
    const beforeOnly = await tool.run(
      { before: "2026-10-01" },
      ctxFor(alice.user.id, alice.bot),
    );
    expect(beforeOnly.status).toBe("ok");
    const parsedBefore = JSON.parse(beforeOnly.output);
    expect(parsedBefore.totals.totalCalls).toBe(1);
    expect(parsedBefore.tools[0]?.tool).toBe("old_sept_tool");

    // Whitespace-only bot returns empty with sortBy preserved; whitespace-only tool does not match "unknown".
    const wsBot = await tool.run(
      { bot: "   ", sortBy: "errors" },
      ctxFor(alice.user.id, alice.bot),
    );
    expect(wsBot.status).toBe("ok");
    const parsedWs = JSON.parse(wsBot.output);
    expect(parsedWs.totals.totalCalls).toBe(0);
    expect(parsedWs.window.sortBy).toBe("errors");
  });
});
