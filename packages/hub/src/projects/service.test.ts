import { describe, expect, test } from "bun:test";
import { ErrorCode, newId, RpcError } from "@bokybot/protocol";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { createProjectService } from "./service.ts";

describe("createProjectService", () => {
  function setup(featureEnabled = true) {
    const s = memoryStorage();
    const owner = seedTenant(s, "owner", "owner");
    const member = seedTenant(s, "member", "member");
    const botB = s.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "",
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
    });
    const emitted: Array<{ type: string; data: unknown }> = [];
    const stream = createEventStream({
      storage: s,
      logger: silentLogger,
      now: () => T0 + 1,
      onEvents: (_userId, events) => {
        for (const ev of events) {
          emitted.push({ type: ev.type, data: ev.data });
        }
      },
    });
    const service = createProjectService({
      db: s.db,
      stream,
      bots: s.bots,
      isOwner: (userId) => userId === owner.user.id,
      isFeatureEnabled: () => featureEnabled,
      now: () => T0 + 1,
    });
    return { s, owner, member, botB, emitted, service };
  }

  test("rejects non-owners and non-owner bots with Forbidden before lookups", () => {
    const { owner, member, service } = setup();
    const created = service.createProject(
      owner.user.id,
      { kind: "user" },
      { name: "Owner Project" },
    );

    expect(() =>
      service.getProject(member.user.id, { kind: "user" }, created.id),
    ).toThrow(RpcError);

    try {
      service.listProjects(member.user.id, { kind: "user" });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(ErrorCode.Forbidden);
    }

    // Spoofed/other-user bot acting under owner is rejected.
    expect(() =>
      service.createProject(
        owner.user.id,
        { kind: "bot", botId: member.bot.id },
        { name: "Blocked" },
      ),
    ).toThrow(RpcError);
  });

  test("supports bot-to-bot assignments, subtasks, blocker DAGs, comments, and cascade events", () => {
    const { owner, botB, emitted, service } = setup();
    const botA = owner.bot;

    const project = service.createProject(
      owner.user.id,
      { kind: "bot", botId: botA.id },
      { name: "API Rewrite", description: "Line 1\nLine 2" },
    );
    expect(project.createdBy).toEqual({ kind: "bot", botId: botA.id });
    expect(project.status).toBe("active");

    const updatedProject = service.updateProject(
      owner.user.id,
      { kind: "user" },
      { projectId: project.id, status: "archived", description: null },
    );
    expect(updatedProject.status).toBe("archived");
    expect(updatedProject.description).toBeUndefined();

    const task1 = service.createTask(
      owner.user.id,
      { kind: "bot", botId: botA.id },
      {
        projectId: project.id,
        title: "Design schema",
        priority: "high",
        assigneeBotId: botB.id,
      },
    );
    expect(task1.assignedBy).toEqual({ kind: "bot", botId: botA.id });
    expect(task1.assigneeBotId).toBe(botB.id);

    const subtask = service.createTask(
      owner.user.id,
      { kind: "bot", botId: botB.id },
      {
        projectId: project.id,
        parentTaskId: task1.id,
        title: "Write migration",
        assigneeBotId: botA.id,
      },
    );

    const blockedTask = service.createTask(
      owner.user.id,
      { kind: "user" },
      {
        projectId: project.id,
        title: "Deploy Hub",
        blockedBy: [task1.id, subtask.id],
      },
    );
    expect(blockedTask.blockedBy).toEqual([task1.id, subtask.id]);

    // Reject blocker cycles (task1 blocked by blockedTask -> blockedTask already blocked by task1).
    expect(() =>
      service.updateTask(
        owner.user.id,
        { kind: "user" },
        { taskId: task1.id, blockedBy: [blockedTask.id] },
      ),
    ).toThrow(/cycle/);

    // Clear assignee clears assignedBy cleanly.
    const unassigned = service.updateTask(
      owner.user.id,
      { kind: "user" },
      { taskId: task1.id, assigneeBotId: null },
    );
    expect(unassigned.assigneeBotId).toBeUndefined();
    expect(unassigned.assignedBy).toBeUndefined();

    const comment = service.addComment(
      owner.user.id,
      { kind: "bot", botId: botB.id },
      { taskId: blockedTask.id, body: "Blocked until migration lands." },
    );
    expect(comment.author).toEqual({ kind: "bot", botId: botB.id });

    const details = service.getTask(
      owner.user.id,
      { kind: "user" },
      blockedTask.id,
    );
    expect(details.comments).toEqual([comment]);
    expect(details.blockers.map((b) => b.id)).toEqual([task1.id, subtask.id]);

    // Deleting task1 cascades subtask, emits task.deleted for both, and refreshes blockedTask.
    emitted.length = 0;
    service.deleteTask(owner.user.id, { kind: "user" }, task1.id);
    const deletedEvents = emitted.filter((e) => e.type === "task.deleted");
    expect(deletedEvents).toHaveLength(2);
    const updatedBlocked = service.getTask(
      owner.user.id,
      { kind: "user" },
      blockedTask.id,
    ).task;
    expect(updatedBlocked.blockedBy).toEqual([]);
    expect(
      emitted.some(
        (e) =>
          e.type === "task.updated" &&
          (e.data as { task: { id: string } }).task.id === blockedTask.id,
      ),
    ).toBe(true);
  });

  test("refuses assigning unknown or archived bots", () => {
    const { owner, s, service } = setup();
    const project = service.createProject(
      owner.user.id,
      { kind: "user" },
      { name: "Test" },
    );
    const archived = s.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Old",
      avatar: "preset:default",
      instructions: "",
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: T0,
      updatedAt: T0,
      archivedAt: T0,
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
    });
    expect(() =>
      service.createTask(
        owner.user.id,
        { kind: "user" },
        { projectId: project.id, title: "X", assigneeBotId: archived.id },
      ),
    ).toThrow(/Unknown or archived bot/);
  });
});
