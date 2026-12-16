import { describe, expect, test } from "bun:test";
import { newId, type Run, type RunStatus } from "@bokybot/protocol";
import { memoryStorage, seedTenant, T0 } from "./testing.ts";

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
    const kept = make(bob, "running");
    const approving = make(alice, "awaiting_approval");
    const done = make(alice, "succeeded");
    const stopped = make(alice, "cancelled");

    expect(
      storage.runs
        .listUnfinished()
        .map((r) => r.id)
        .filter((id) => !seeded.has(id)),
    ).toEqual([queued.id, waiting.id, running.id, kept.id, approving.id]);

    const ended = storage.runs.abortOrphaned(
      T0 + 50,
      ERROR,
      new Set([kept.id, ...seeded]),
    );
    expect(ended.map((r) => r.id).sort()).toEqual(
      [queued.id, waiting.id, running.id, approving.id].sort(),
    );
    for (const run of ended) {
      expect(run.status).toBe("cancelled");
      expect(run.error).toEqual(ERROR);
      expect(run.finishedAt).toBe(T0 + 50);
      expect(run.waiting).toBeUndefined();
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
      storage.runs.abortOrphaned(T0 + 60, ERROR, new Set([kept.id, ...seeded])),
    ).toEqual([]);
  });
});
