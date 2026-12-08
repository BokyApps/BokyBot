import { describe, expect, test } from "bun:test";
import { newId, type Task } from "@bokybot/protocol";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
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

    expect(repo.get(bob.user.id, task.id)).toBeNull();
    expect(repo.getByConversation(bob.user.id, conv.id)).toBeNull();
    expect(repo.count(bob.user.id)).toBe(0);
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

    const reopened: Task = {
      ...settled,
      state: "working",
      settledAt: undefined,
      updatedAt: T0 + 700,
    };
    expect(repo.update(alice.user.id, reopened)?.settledAt).toBeUndefined();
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
});
