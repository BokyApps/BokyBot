import { describe, expect, test } from "bun:test";
import { type DeviceId, newId, type Task } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { HUB_RESTART_ERROR } from "../agent/runs/shared.ts";
import {
  WATCH_NUDGE_FIRST,
  WATCH_PROGRESS_CHECK_PREFIX,
} from "../agent/watchdog.ts";
import { inspectTaskSnapshot } from "./inspect.ts";
import { tasksRepo } from "./repo.ts";

describe("tasksRepo", () => {
  function setup() {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "Alice", "owner");
    const bob = seedTenant(storage, "Bob", "member");
    const secondBot = storage.bots.create(alice.user.id, {
      id: newId("bot"),
      name: "Alice Researcher",
      avatar: "preset:scientist",
      instructions: "Research carefully.",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const repo = tasksRepo(storage.db);
    const makeConv = (
      userId = alice.user.id,
      botId = alice.bot.id,
      title = "Task thread",
    ) =>
      storage.conversations.create(userId, {
        id: newId("conversation"),
        botId,
        kind: "topic",
        expiryDays: null,
        title,
        createdAt: T0 + 20,
        updatedAt: T0 + 20,
      });

    return { storage, alice, bob, secondBot, repo, makeConv };
  }

  test("inserts, retrieves by id/conversation, counts, and isolates users", () => {
    const { alice, bob, secondBot, repo, makeConv } = setup();
    const conv = makeConv(alice.user.id, alice.bot.id, "Deep audit");
    const task: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: conv.id,
      sourceConversationId: alice.conversation.id,
      title: "Deep audit",
      prompt: "Audit the full package.",
      state: "working",
      scheduledAt: T0 + 5_000,
      lastRunId: alice.run.id,
      lastRunStatus: "running",
      createdBy: { kind: "bot", botId: secondBot.id },
      handedOffFromBotId: secondBot.id,
      createdAt: T0 + 100,
      updatedAt: T0 + 200,
    };

    const inserted = repo.insert(task);
    expect(inserted).toEqual(task);
    expect(repo.get(alice.user.id, task.id)).toEqual(task);
    expect(repo.getByConversation(alice.user.id, conv.id)).toEqual(task);
    expect(repo.count(alice.user.id)).toBe(1);
    expect(repo.countActive(alice.user.id)).toBe(1);

    const settledConv = makeConv(alice.user.id, alice.bot.id, "Done task");
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: settledConv.id,
      title: "Done task",
      prompt: "Already finished",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0 + 150,
      updatedAt: T0 + 250,
      settledAt: T0 + 250,
    });
    expect(repo.count(alice.user.id)).toBe(2);
    expect(repo.countActive(alice.user.id)).toBe(1);

    expect(repo.get(bob.user.id, task.id)).toBeNull();
    expect(repo.getByConversation(bob.user.id, conv.id)).toBeNull();
    expect(repo.count(bob.user.id)).toBe(0);
    expect(repo.countActive(bob.user.id)).toBe(0);
    expect(repo.list(bob.user.id)).toEqual([]);
  });

  test("lists working before settled, newest updated first, and filters by state/botId", () => {
    const { alice, bob, secondBot, repo, makeConv } = setup();
    const convA = makeConv(alice.user.id, alice.bot.id, "Settled newest");
    const convB = makeConv(alice.user.id, secondBot.id, "Working older");
    const convC = makeConv(alice.user.id, alice.bot.id, "Working newer");
    const convBob = makeConv(bob.user.id, bob.bot.id, "Bob task");

    const settledNewest: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convA.id,
      title: "Settled newest",
      prompt: "Already settled",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0 + 100,
      updatedAt: T0 + 999,
      settledAt: T0 + 999,
    };
    const workingOlder: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: secondBot.id,
      conversationId: convB.id,
      title: "Working older",
      prompt: "Still going",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 100,
      updatedAt: T0 + 200,
    };
    const workingNewer: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convC.id,
      title: "Working newer",
      prompt: "Just updated",
      state: "working",
      createdBy: { kind: "bot", botId: alice.bot.id },
      createdAt: T0 + 100,
      updatedAt: T0 + 500,
    };
    const bobTask: Task = {
      id: newId("task"),
      userId: bob.user.id,
      botId: bob.bot.id,
      conversationId: convBob.id,
      title: "Bob task",
      prompt: "Other tenant",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 100,
      updatedAt: T0 + 1_500,
    };

    repo.insert(settledNewest);
    repo.insert(workingOlder);
    repo.insert(workingNewer);
    repo.insert(bobTask);

    expect(repo.list(alice.user.id).map((t) => t.id)).toEqual([
      workingNewer.id,
      workingOlder.id,
      settledNewest.id,
    ]);
    expect(
      repo.list(alice.user.id, { state: "settled" }).map((t) => t.id),
    ).toEqual([settledNewest.id]);
    expect(
      repo.list(alice.user.id, { botId: secondBot.id }).map((t) => t.id),
    ).toEqual([workingOlder.id]);
    expect(
      repo
        .list(alice.user.id, { state: "working", botId: alice.bot.id })
        .map((t) => t.id),
    ).toEqual([workingNewer.id]);
  });

  test("updates mutable columns and clears optional fields safely", () => {
    const { alice, bob, secondBot, repo, makeConv } = setup();
    const conv = makeConv();
    const task: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: conv.id,
      title: "Initial",
      prompt: "Do work",
      state: "working",
      scheduledAt: T0 + 10_000,
      createdBy: { kind: "user" },
      createdAt: T0 + 100,
      updatedAt: T0 + 100,
    };
    repo.insert(task);

    // Cross-tenant update returns null and leaves original intact.
    expect(repo.update(bob.user.id, { ...task, title: "Tampered" })).toBeNull();
    expect(repo.get(alice.user.id, task.id)?.title).toBe("Initial");

    const settled: Task = {
      ...task,
      botId: secondBot.id,
      handedOffFromBotId: alice.bot.id,
      title: "Renamed",
      state: "settled",
      scheduledAt: undefined,
      lastRunId: alice.run.id,
      lastRunStatus: "succeeded",
      settledAt: T0 + 600,
      updatedAt: T0 + 600,
    };
    const updated = repo.update(alice.user.id, settled);
    expect(updated).toEqual(settled);
    expect(updated?.scheduledAt).toBeUndefined();

    const notCompleted: Task = {
      ...settled,
      outcome: "not_completed",
      updatedAt: T0 + 650,
    };
    const savedNotCompleted = repo.update(alice.user.id, notCompleted);
    expect(savedNotCompleted?.outcome).toBe("not_completed");
    expect(repo.get(alice.user.id, task.id)?.outcome).toBe("not_completed");

    const reopened: Task = {
      ...notCompleted,
      state: "working",
      outcome: undefined,
      settledAt: undefined,
      updatedAt: T0 + 700,
    };
    const savedReopened = repo.update(alice.user.id, reopened);
    expect(savedReopened?.settledAt).toBeUndefined();
    expect(savedReopened?.outcome).toBeUndefined();
  });

  test("deletes by id and cascades when backing conversation is deleted", () => {
    const { storage, alice, bob, secondBot, repo, makeConv } = setup();
    const conv1 = makeConv();
    const conv2 = makeConv(alice.user.id, secondBot.id);
    const t1: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: conv1.id,
      title: "T1",
      prompt: "P1",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 100,
      updatedAt: T0 + 100,
    };
    const t2: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: secondBot.id,
      conversationId: conv2.id,
      title: "T2",
      prompt: "P2",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 200,
      updatedAt: T0 + 200,
    };
    repo.insert(t1);
    repo.insert(t2);

    expect(repo.listByBot(secondBot.id).map((t) => t.id)).toEqual([t2.id]);
    expect(repo.delete(bob.user.id, t1.id)).toBe(false);
    expect(repo.delete(alice.user.id, t1.id)).toBe(true);
    expect(repo.get(alice.user.id, t1.id)).toBeNull();

    storage.conversations.delete(alice.user.id, conv2.id);
    expect(repo.get(alice.user.id, t2.id)).toBeNull();
    expect(repo.count(alice.user.id)).toBe(0);
  });

  test("dueScheduled returns due unrun tasks up to limit", () => {
    const { alice, repo, makeConv } = setup();
    const dueFirst: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Due first",
      prompt: "P1",
      state: "working",
      scheduledAt: T0 + 100,
      createdBy: { kind: "user" },
      createdAt: T0 + 50,
      updatedAt: T0 + 50,
    };
    const dueSecond: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Due second",
      prompt: "P2",
      state: "working",
      scheduledAt: T0 + 200,
      createdBy: { kind: "user" },
      createdAt: T0 + 60,
      updatedAt: T0 + 60,
    };
    const alreadyRun: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Already run",
      prompt: "P3",
      state: "working",
      scheduledAt: T0 + 50,
      lastRunId: alice.run.id,
      lastRunStatus: "succeeded",
      createdBy: { kind: "user" },
      createdAt: T0 + 70,
      updatedAt: T0 + 70,
    };
    const future: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Future",
      prompt: "P4",
      state: "working",
      scheduledAt: T0 + 9_999,
      createdBy: { kind: "user" },
      createdAt: T0 + 80,
      updatedAt: T0 + 80,
    };
    repo.insert(dueSecond);
    repo.insert(alreadyRun);
    repo.insert(future);
    repo.insert(dueFirst);

    expect(repo.dueScheduled(T0 + 500, 10).map((t) => t.id)).toEqual([
      dueFirst.id,
      dueSecond.id,
    ]);
    expect(repo.dueScheduled(T0 + 500, 1).map((t) => t.id)).toEqual([
      dueFirst.id,
    ]);
  });

  test("dueCheckins returns due working tasks with inactive run status in checkinAt order", () => {
    const { alice, repo, makeConv } = setup();
    const first: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "First check-in",
      prompt: "P1",
      state: "working",
      lastRunId: alice.run.id,
      lastRunStatus: "succeeded",
      checkinAt: T0 + 100,
      checkinPrompt: "Check build progress",
      checkinCount: 1,
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    };
    const second: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Second check-in",
      prompt: "P2",
      state: "working",
      lastRunId: alice.run.id,
      lastRunStatus: "failed",
      checkinAt: T0 + 200,
      stallRecoveries: 1,
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    };
    const activeRun: Task = {
      ...first,
      id: newId("task"),
      conversationId: makeConv().id,
      title: "Still running",
      lastRunStatus: "running",
      checkinAt: T0 + 50,
    };
    const settledTask: Task = {
      ...first,
      id: newId("task"),
      conversationId: makeConv().id,
      title: "Settled",
      state: "settled",
      settledAt: T0 + 15,
      checkinAt: T0 + 50,
    };
    const futureCheckin: Task = {
      ...first,
      id: newId("task"),
      conversationId: makeConv().id,
      title: "Future",
      checkinAt: T0 + 9_999,
    };

    repo.insert(second);
    repo.insert(activeRun);
    repo.insert(settledTask);
    repo.insert(futureCheckin);
    repo.insert(first);

    expect(repo.dueCheckins(T0 + 500, 10).map((t) => t.id)).toEqual([
      first.id,
      second.id,
    ]);
    expect(repo.dueCheckins(T0 + 500, 1).map((t) => t.id)).toEqual([first.id]);
    expect(repo.get(alice.user.id, first.id)).toMatchObject({
      checkinPrompt: "Check build progress",
      checkinCount: 1,
    });
    expect(repo.get(alice.user.id, second.id)?.stallRecoveries).toBe(1);
  });

  test("expiredSettled selects settled tasks at or before cutoff, ordered oldest-settled first, respecting limit and excluding working/active/pending-approval", () => {
    const { storage, alice, bob, repo, makeConv } = setup();
    const cutoff = T0 + 7 * 24 * 60 * 60 * 1000;

    const expiredEarlier: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Expired earlier",
      prompt: "P1",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 5_000,
      settledAt: cutoff - 100,
    };
    const expiredExact: Task = {
      id: newId("task"),
      userId: bob.user.id,
      botId: bob.bot.id,
      conversationId: makeConv(bob.user.id, bob.bot.id).id,
      title: "Expired exact boundary",
      prompt: "P2",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: cutoff,
      settledAt: cutoff,
    };
    const notYetExpired: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Not yet expired",
      prompt: "P3",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: cutoff + 1,
      settledAt: cutoff + 1,
    };
    const oldWorking: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Old working",
      prompt: "P4",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    };

    repo.insert(expiredExact);
    repo.insert(notYetExpired);
    repo.insert(oldWorking);
    repo.insert(expiredEarlier);

    expect(repo.expiredSettled(cutoff, 10).map((t) => t.id)).toEqual([
      expiredEarlier.id,
      expiredExact.id,
    ]);
    expect(repo.expiredSettled(cutoff, 1).map((t) => t.id)).toEqual([
      expiredEarlier.id,
    ]);

    // Active run (queued, running, awaiting_approval) excludes settled task until terminal.
    for (const activeStatus of [
      "queued",
      "running",
      "awaiting_approval",
    ] as const) {
      const conv = makeConv();
      const settledWithRun: Task = {
        id: newId("task"),
        userId: alice.user.id,
        botId: alice.bot.id,
        conversationId: conv.id,
        title: `Active ${activeStatus}`,
        prompt: "P5",
        state: "settled",
        createdBy: { kind: "user" },
        createdAt: T0,
        updatedAt: T0,
        settledAt: cutoff - 1_000,
      };
      repo.insert(settledWithRun);
      const run = storage.runs.create(alice.user.id, {
        id: newId("run"),
        conversationId: conv.id,
        botId: alice.bot.id,
        status: activeStatus,
        trigger: "task",
        startedAt: T0,
      });
      expect(repo.expiredSettled(cutoff).map((t) => t.id)).not.toContain(
        settledWithRun.id,
      );

      storage.runs.update(alice.user.id, run.id, {
        status: "succeeded",
        finishedAt: T0 + 5,
      });
      expect(repo.expiredSettled(cutoff).map((t) => t.id)).toContain(
        settledWithRun.id,
      );
      repo.delete(alice.user.id, settledWithRun.id);
    }

    // Pending approval excludes settled task even after run finishes, until resolved.
    const approvalConv = makeConv();
    const settledWithApproval: Task = {
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: approvalConv.id,
      title: "Pending approval",
      prompt: "P6",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
      settledAt: cutoff - 1_000,
    };
    repo.insert(settledWithApproval);
    const finishedRun = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: approvalConv.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "task",
      startedAt: T0,
      finishedAt: T0 + 1,
    });
    const approval = storage.approvals.create(alice.user.id, {
      id: newId("approval"),
      runId: finishedRun.id,
      conversationId: approvalConv.id,
      callId: newId("toolCall"),
      tool: "shell",
      risk: "exec",
      summary: "Run ls",
      args: { command: "ls" },
      argsHash: `sha256:${"ab".repeat(32)}`,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: cutoff + 60_000,
    });
    expect(repo.expiredSettled(cutoff).map((t) => t.id)).not.toContain(
      settledWithApproval.id,
    );

    storage.approvals.resolve(alice.user.id, approval.id, {
      status: "approved",
      decidedBy: alice.user.id,
      decidedAt: T0 + 10,
    });
    expect(repo.expiredSettled(cutoff).map((t) => t.id)).toContain(
      settledWithApproval.id,
    );
  });

  test("workingUnscheduled excludes disabled users, archived bots, and non-hub_restart cancelled tasks so live tasks are never starved", () => {
    const { storage, alice, bob, secondBot, repo, makeConv } = setup();

    // Disable Bob and archive Alice's second bot.
    storage.users.update(bob.user.id, { disabled: true });
    storage.bots.update(alice.user.id, secondBot.id, { archivedAt: T0 + 50 });

    const insertTaskWithRun = (opts: {
      userId: typeof alice.user.id;
      botId: typeof alice.bot.id;
      status:
        | "queued"
        | "running"
        | "awaiting_approval"
        | "cancelled"
        | "failed"
        | "succeeded";
      error?: { code: string; message: string };
      updatedAt: number;
      title: string;
    }) => {
      const conv = makeConv(opts.userId, opts.botId, opts.title);
      const run = storage.runs.create(opts.userId, {
        id: newId("run"),
        conversationId: conv.id,
        botId: opts.botId,
        status: opts.status,
        trigger: "task",
        startedAt: opts.updatedAt,
        ...(opts.status === "cancelled" ||
        opts.status === "failed" ||
        opts.status === "succeeded"
          ? { finishedAt: opts.updatedAt + 1 }
          : {}),
        ...(opts.error ? { error: opts.error } : {}),
      });
      return repo.insert({
        id: newId("task"),
        userId: opts.userId,
        botId: opts.botId,
        conversationId: conv.id,
        title: opts.title,
        prompt: "work",
        state: "working",
        lastRunId: run.id,
        lastRunStatus: opts.status,
        createdBy: { kind: "user" },
        createdAt: opts.updatedAt,
        updatedAt: opts.updatedAt,
      });
    };

    // Seed older ineligible rows (> limit) that must NOT crowd out live tasks.
    for (let i = 0; i < 15; i += 1) {
      insertTaskWithRun({
        userId: alice.user.id,
        botId: alice.bot.id,
        status: "cancelled",
        updatedAt: T0 + i,
        title: `User stopped ${i}`,
      });
      insertTaskWithRun({
        userId: alice.user.id,
        botId: secondBot.id,
        status: "running",
        updatedAt: T0 + 100 + i,
        title: `Archived bot ${i}`,
      });
      insertTaskWithRun({
        userId: bob.user.id,
        botId: bob.bot.id,
        status: "cancelled",
        error: HUB_RESTART_ERROR,
        updatedAt: T0 + 200 + i,
        title: `Disabled user ${i}`,
      });
    }
    insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "cancelled",
      error: { code: "other_cancel", message: "other" },
      updatedAt: T0 + 300,
      title: "Other cancel code",
    });
    insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "failed",
      error: { code: "runtime_error", message: "boom" },
      updatedAt: T0 + 301,
      title: "Failed",
    });

    // Live eligible tasks (newer updatedAt than all ineligible rows above).
    const liveRestarted = insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "cancelled",
      error: HUB_RESTART_ERROR,
      updatedAt: T0 + 1_000,
      title: "Live hub_restart",
    });
    const liveRunning = insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "running",
      updatedAt: T0 + 1_001,
      title: "Live running",
    });
    const liveQueued = insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "queued",
      updatedAt: T0 + 1_002,
      title: "Live queued",
    });
    const liveApproval = insertTaskWithRun({
      userId: alice.user.id,
      botId: alice.bot.id,
      status: "awaiting_approval",
      updatedAt: T0 + 1_003,
      title: "Live approval",
    });

    expect(repo.workingUnscheduled(10).map((t) => t.id)).toEqual([
      liveRestarted.id,
      liveRunning.id,
      liveQueued.id,
      liveApproval.id,
    ]);
  });

  test("workingWithUnfinishedStatus returns working tasks with unfinished last_run_status including armed check-ins", () => {
    const { storage, alice, repo, makeConv } = setup();
    const makeRun = (convId: ReturnType<typeof makeConv>["id"]) =>
      storage.runs.create(alice.user.id, {
        id: newId("run"),
        conversationId: convId,
        botId: alice.bot.id,
        status: "succeeded",
        trigger: "task",
        startedAt: T0 + 10,
        finishedAt: T0 + 20,
      });

    const convArmed = makeConv();
    const armedRunning = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convArmed.id,
      title: "Armed running",
      prompt: "work",
      state: "working",
      lastRunId: makeRun(convArmed.id).id,
      lastRunStatus: "running",
      checkinAt: T0 + 5_000,
      checkinPrompt: "check later",
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const convQueued = makeConv();
    const queued = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convQueued.id,
      title: "Queued",
      prompt: "work",
      state: "working",
      lastRunId: makeRun(convQueued.id).id,
      lastRunStatus: "queued",
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    const convDone = makeConv();
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convDone.id,
      title: "Already terminal",
      prompt: "work",
      state: "working",
      lastRunId: makeRun(convDone.id).id,
      lastRunStatus: "succeeded",
      checkinAt: T0 + 5_000,
      createdBy: { kind: "user" },
      createdAt: T0 + 30,
      updatedAt: T0 + 30,
    });
    const convSettled = makeConv();
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: convSettled.id,
      title: "Settled",
      prompt: "work",
      state: "settled",
      settledAt: T0 + 40,
      lastRunId: makeRun(convSettled.id).id,
      lastRunStatus: "running",
      createdBy: { kind: "user" },
      createdAt: T0 + 40,
      updatedAt: T0 + 40,
    });

    expect(repo.workingWithUnfinishedStatus().map((t) => t.id)).toEqual([
      armedRunning.id,
      queued.id,
    ]);
  });

  test("workingWithStallRecoveries returns only working tasks with positive stallRecoveries", () => {
    const { alice, repo, makeConv } = setup();
    const withStreak = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "With streak",
      prompt: "work",
      state: "working",
      stallRecoveries: 3,
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Zero streak",
      prompt: "work",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Settled with streak",
      prompt: "work",
      state: "settled",
      settledAt: T0 + 30,
      stallRecoveries: 2,
      createdBy: { kind: "user" },
      createdAt: T0 + 30,
      updatedAt: T0 + 30,
    });

    expect(repo.workingWithStallRecoveries().map((t) => t.id)).toEqual([
      withStreak.id,
    ]);
  });

  test("hasCompletedToolCall detects completed tool results on the run or its direct child runs and ignores cancelled/denied", () => {
    const { storage, alice, bob, repo, makeConv } = setup();
    const conv = makeConv(alice.user.id, alice.bot.id, "Tool progress");
    const run1 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0 + 100,
    });
    const run2 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0 + 200,
    });
    const childRun = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      parentRunId: run2.id,
      status: "running",
      trigger: "delegation",
      startedAt: T0 + 210,
    });

    // Empty run: false.
    expect(repo.hasCompletedToolCall(alice.user.id, run1.id)).toBe(false);

    // Non-tool-result steps and cancelled/denied tool_results: still false.
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run1.id,
      conversationId: conv.id,
      index: 0,
      kind: "tool_call",
      callId: newId("toolCall"),
      tool: "shell",
      args: { command: "ls" },
      risk: "exec",
      startedAt: T0 + 101,
    });
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run1.id,
      conversationId: conv.id,
      index: 1,
      kind: "tool_result",
      callId: newId("toolCall"),
      status: "cancelled",
      output: "",
      startedAt: T0 + 102,
      endedAt: T0 + 103,
    });
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run1.id,
      conversationId: conv.id,
      index: 2,
      kind: "tool_result",
      callId: newId("toolCall"),
      status: "denied",
      output: "",
      startedAt: T0 + 104,
      endedAt: T0 + 105,
    });
    expect(repo.hasCompletedToolCall(alice.user.id, run1.id)).toBe(false);

    // Completed tool_result ("error" or "ok"): true (and user-scoped).
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run1.id,
      conversationId: conv.id,
      index: 3,
      kind: "tool_result",
      callId: newId("toolCall"),
      status: "error",
      output: "exit 1",
      startedAt: T0 + 106,
      endedAt: T0 + 107,
    });
    expect(repo.hasCompletedToolCall(alice.user.id, run1.id)).toBe(true);
    expect(repo.hasCompletedToolCall(bob.user.id, run1.id)).toBe(false);

    // Child subagent completed tool_result counts for parent run.
    expect(repo.hasCompletedToolCall(alice.user.id, run2.id)).toBe(false);
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: childRun.id,
      conversationId: conv.id,
      index: 0,
      kind: "tool_result",
      callId: newId("toolCall"),
      status: "ok",
      output: "done",
      startedAt: T0 + 211,
      endedAt: T0 + 212,
    });
    expect(repo.hasCompletedToolCall(alice.user.id, run2.id)).toBe(true);
  });

  test("previousTopLevelRunErrorCode returns the latest non-excluded task/user run error code (including bot-spawned runs with parentRunId) and ignores child delegation runs", () => {
    const { storage, alice, repo, makeConv } = setup();
    const conv = makeConv(alice.user.id, alice.bot.id, "Run history");
    // Initial bot-spawned task run carries parentRunId from the spawning chat run.
    const r0 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      parentRunId: alice.run.id,
      status: "failed",
      trigger: "task",
      error: { code: "stall_timeout", message: "stalled on bot-spawned run" },
      startedAt: T0 + 50,
      finishedAt: T0 + 60,
    });
    const r1 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "failed",
      trigger: "task",
      error: { code: "stall_timeout", message: "stalled" },
      startedAt: T0 + 100,
      finishedAt: T0 + 110,
    });
    const r2 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "cancelled",
      trigger: "task",
      error: HUB_RESTART_ERROR,
      startedAt: T0 + 200,
      finishedAt: T0 + 210,
    });
    // Child run newer than r1 with a different error must be ignored.
    storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      parentRunId: r1.id,
      status: "failed",
      trigger: "delegation",
      error: { code: "runtime_error", message: "child failed" },
      startedAt: T0 + 150,
      finishedAt: T0 + 155,
    });

    // Excluding r1 and r2 should find r0 even though r0 has parentRunId set.
    const botSpawnedConv = makeConv(
      alice.user.id,
      alice.bot.id,
      "Bot spawned history",
    );
    const botSpawnedFirst = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: botSpawnedConv.id,
      botId: alice.bot.id,
      parentRunId: alice.run.id,
      status: "failed",
      trigger: "task",
      error: { code: "stall_timeout", message: "bot-spawned stall" },
      startedAt: T0 + 100,
      finishedAt: T0 + 110,
    });
    const botSpawnedSecond = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: botSpawnedConv.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0 + 200,
    });
    expect(
      repo.previousTopLevelRunErrorCode(
        alice.user.id,
        botSpawnedConv.id,
        botSpawnedSecond.id,
      ),
    ).toBe("stall_timeout");
    expect(
      repo.previousTopLevelRunErrorCode(
        alice.user.id,
        botSpawnedConv.id,
        botSpawnedFirst.id,
      ),
    ).toBeNull();

    expect(
      repo.previousTopLevelRunErrorCode(alice.user.id, conv.id, r0.id),
    ).toBe("hub_restart");
    expect(
      repo.previousTopLevelRunErrorCode(alice.user.id, conv.id, r1.id),
    ).toBe("hub_restart");
    expect(
      repo.previousTopLevelRunErrorCode(alice.user.id, conv.id, r2.id),
    ).toBe("stall_timeout");

    // Clean run without error returns null.
    const r3 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "task",
      startedAt: T0 + 300,
      finishedAt: T0 + 310,
    });
    const r4 = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0 + 400,
    });
    expect(
      repo.previousTopLevelRunErrorCode(alice.user.id, conv.id, r4.id),
    ).toBeNull();
    expect(
      repo.previousTopLevelRunErrorCode(alice.user.id, conv.id, r3.id),
    ).toBeNull();
  });

  test("lastSubstantiveStepAt ignores both progress-check notes and watchdog nudges, so inspectTaskSnapshot reports true idle time and stalled state", () => {
    const { storage, alice, repo, makeConv } = setup();
    const conv = makeConv(alice.user.id, alice.bot.id, "Watchdog stalled task");
    const run = storage.runs.create(alice.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: alice.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0,
    });
    const task = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: conv.id,
      title: "Stalled job",
      prompt: "Run job",
      state: "working",
      lastRunId: run.id,
      lastRunStatus: "running",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });

    // Substantive tool result at T0 + 10_000.
    const substantiveAt = T0 + 10_000;
    const callId = newId("toolCall");
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: conv.id,
      index: 0,
      kind: "tool_call",
      callId,
      tool: "shell",
      args: { command: "echo hi" },
      risk: "exec",
      startedAt: T0 + 5_000,
      endedAt: T0 + 6_000,
    });
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: conv.id,
      index: 1,
      kind: "tool_result",
      callId,
      status: "ok",
      output: "hi",
      startedAt: T0 + 6_000,
      endedAt: substantiveAt,
    });

    // Periodic progress check at T0 + 310_000 and watchdog nudge at T0 + 610_000.
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: conv.id,
      index: 2,
      kind: "note",
      level: "info",
      text: `${WATCH_PROGRESS_CHECK_PREFIX}5 minutes: checking.`,
      startedAt: substantiveAt + 300_000,
    });
    storage.traceSteps.put(alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: conv.id,
      index: 3,
      kind: "note",
      level: "warn",
      text: WATCH_NUDGE_FIRST,
      startedAt: substantiveAt + 600_000,
    });

    expect(repo.lastSubstantiveStepAt(alice.user.id, run.id)).toBe(
      substantiveAt,
    );

    const snap = inspectTaskSnapshot(task, alice.bot.name, {
      repo,
      hasActiveRun: () => true,
      now: substantiveAt + 600_000,
    });
    expect(snap.inspection.idleSeconds).toBe(600);
    expect(snap.inspection.liveState).toBe("stalled");
    expect(snap.summary.liveState).toBe("stalled");
  });

  test("workingWithCrashRecoveries returns only working tasks with positive crashRecoveries independent of stallRecoveries", () => {
    const { alice, repo, makeConv } = setup();
    const withCrash = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "With crash streak",
      prompt: "work",
      state: "working",
      crashRecoveries: 2,
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Only stall streak",
      prompt: "work",
      state: "working",
      stallRecoveries: 2,
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Settled with crash streak",
      prompt: "work",
      state: "settled",
      settledAt: T0 + 30,
      crashRecoveries: 3,
      createdBy: { kind: "user" },
      createdAt: T0 + 30,
      updatedAt: T0 + 30,
    });

    expect(repo.workingWithCrashRecoveries().map((t) => t.id)).toEqual([
      withCrash.id,
    ]);
  });

  test("parseStoredWatch normalizes legacy checkinWatch rows missing totalNudgesSent", () => {
    const { storage, alice, repo, makeConv } = setup();
    const task = repo.insert({
      id: newId("task"),
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: makeConv().id,
      title: "Legacy watch task",
      prompt: "watch",
      state: "working",
      checkinAt: T0 + 60_000,
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });

    const legacyWatch = {
      version: 1,
      spec: {
        kind: "t3_thread",
        deviceId: "dev_0123456789abcdef01234567" as DeviceId,
        threadId: "mcp:legacy-1",
        stallSeconds: 600,
        maxNudges: 2,
      },
      pollIntervalMs: 60_000,
      startedAt: T0,
      maxWaitAt: T0 + 3_600_000,
      pollCount: 4,
      nudgesSent: 2,
      consecutiveProbeErrors: 0,
    };
    storage.db
      .query("UPDATE tasks SET checkin_watch = ? WHERE id = ?")
      .run(JSON.stringify(legacyWatch), task.id);

    const loaded = repo.get(alice.user.id, task.id);
    expect(loaded?.checkinWatch?.nudgesSent).toBe(2);
    expect(loaded?.checkinWatch?.totalNudgesSent).toBe(2);
  });
});
