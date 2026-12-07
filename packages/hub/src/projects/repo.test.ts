import { describe, expect, test } from "bun:test";
import {
  newId,
  type Project,
  type Task,
  type TaskComment,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { projectsRepo } from "./repo.ts";

describe("projectsRepo", () => {
  function setup() {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    return { s, repo: projectsRepo(s.db), alice, bob };
  }

  test("stores, updates, lists, isolates by user, and cascades deletes", () => {
    const { repo, alice, bob } = setup();
    const projectId = newId("project");
    const project: Project = {
      id: projectId,
      userId: alice.user.id,
      name: "Launch Plan",
      description: "Track blockers and subtasks.",
      status: "active",
      createdBy: { kind: "bot", botId: alice.bot.id },
      createdAt: T0,
      updatedAt: T0 + 10,
    };
    expect(repo.insertProject(project)).toEqual(project);
    expect(repo.listProjects(alice.user.id)).toEqual([project]);
    expect(repo.listProjects(bob.user.id)).toEqual([]);
    expect(repo.getProject(bob.user.id, projectId)).toBeNull();

    const rootId = newId("task");
    const root: Task = {
      id: rootId,
      projectId,
      userId: alice.user.id,
      title: "Provision server",
      status: "in_progress",
      priority: "high",
      assigneeBotId: alice.bot.id,
      assignedBy: { kind: "user" },
      blockedBy: [],
      position: 0,
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    };
    expect(repo.insertTask(root)).toEqual(root);

    const childId = newId("task");
    const child: Task = {
      id: childId,
      projectId,
      userId: alice.user.id,
      parentTaskId: rootId,
      title: "Configure TLS",
      status: "blocked",
      priority: "urgent",
      assigneeBotId: alice.bot.id,
      assignedBy: { kind: "bot", botId: alice.bot.id },
      blockedBy: [rootId],
      position: 0,
      createdBy: { kind: "bot", botId: alice.bot.id },
      createdAt: T0 + 30,
      updatedAt: T0 + 30,
    };
    expect(repo.insertTask(child)).toEqual(child);
    expect(repo.listTasks(alice.user.id, projectId)).toEqual([root, child]);
    expect(
      repo.findDependentTaskIds(alice.user.id, projectId, new Set([rootId])),
    ).toEqual([childId]);

    const commentId = newId("taskComment");
    const comment: TaskComment = {
      id: commentId,
      projectId,
      taskId: childId,
      userId: alice.user.id,
      author: { kind: "bot", botId: alice.bot.id },
      body: "Waiting for DNS propagation.",
      createdAt: T0 + 40,
    };
    expect(repo.insertComment(comment)).toEqual(comment);
    expect(repo.listComments(alice.user.id, childId)).toEqual([comment]);
    expect(repo.getComment(bob.user.id, commentId)).toBeNull();

    // Updating blockers preserves new order cleanly.
    const cleared: Task = { ...child, blockedBy: [], updatedAt: T0 + 50 };
    expect(repo.updateTask(alice.user.id, cleared, true)).toEqual(cleared);

    // Deleting project cascades tasks and comments.
    expect(repo.deleteProject(alice.user.id, projectId)).toBe(true);
    expect(repo.getTask(alice.user.id, rootId)).toBeNull();
    expect(repo.getTask(alice.user.id, childId)).toBeNull();
    expect(repo.getComment(alice.user.id, commentId)).toBeNull();
  });
});
