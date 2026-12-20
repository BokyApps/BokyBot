import { describe, expect, test } from "bun:test";
import { type BotPermissionGrant, newId } from "@bokybot/protocol";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { tasksRepo } from "../projects/repo.ts";
import { permissionGrantTargetKey } from "./permission-grants.ts";

describe("permissionGrantsRepo", () => {
  const setup = () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice", "owner");
    const tasks = tasksRepo(s.db);
    const taskConv = s.conversations.create(t.user.id, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "Task conv",
      createdAt: T0,
      updatedAt: T0,
    });
    const task = tasks.insert({
      id: newId("task"),
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      title: "Investigate prod",
      prompt: "Check logs",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });
    return { s, t, tasks, task, taskConv };
  };

  test("upserts, lists active grants by task or run, and checks hasDevice", () => {
    const { s, t, task, taskConv } = setup();
    const deviceGrant: BotPermissionGrant = {
      kind: "device",
      botId: t.bot.id,
      botName: t.bot.name,
      taskId: task.id,
      deviceId: t.device.id,
      deviceName: t.device.name,
    };
    const toolGrant: BotPermissionGrant = {
      kind: "tool",
      botId: t.bot.id,
      botName: t.bot.name,
      tool: "web_fetch",
    };

    const storedTask = s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      taskId: task.id,
      grant: deviceGrant,
      approvalId: newId("approval"),
      createdAt: T0,
    });
    expect(storedTask.taskId).toBe(task.id);
    expect(storedTask.runId).toBeUndefined();
    expect(storedTask.targetKey).toBe(t.device.id);

    const storedRun = s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: t.conversation.id,
      runId: t.run.id,
      grant: toolGrant,
      approvalId: newId("approval"),
      createdAt: T0 + 1,
    });
    expect(storedRun.runId).toBe(t.run.id);
    expect(storedRun.taskId).toBeUndefined();

    expect(
      s.permissionGrants.hasDevice(
        t.user.id,
        t.bot.id,
        { conversationId: taskConv.id, taskId: task.id },
        t.device.id,
      ),
    ).toBe(true);
    expect(
      s.permissionGrants.hasDevice(
        t.user.id,
        t.bot.id,
        { conversationId: t.conversation.id, runId: t.run.id },
        t.device.id,
      ),
    ).toBe(false);

    const activeTask = s.permissionGrants.listActive(t.user.id, t.bot.id, {
      conversationId: taskConv.id,
      taskId: task.id,
    });
    expect(activeTask).toHaveLength(1);
    expect(activeTask[0]?.payload).toEqual({
      kind: "device",
      deviceId: t.device.id,
    });

    const activeRun = s.permissionGrants.listActive(t.user.id, t.bot.id, {
      conversationId: t.conversation.id,
      runId: t.run.id,
    });
    expect(activeRun).toHaveLength(1);
    expect(activeRun[0]?.payload).toEqual({ kind: "tool", tool: "web_fetch" });
  });

  test("upgrades repo permission tier on conflict without downgrading", () => {
    const { s, t, task, taskConv } = setup();
    const accountId = newId("gitAccount");
    const base: Extract<BotPermissionGrant, { kind: "repo" }> = {
      kind: "repo",
      botId: t.bot.id,
      botName: t.bot.name,
      taskId: task.id,
      accountId,
      provider: "github",
      baseUrl: "https://github.com",
      owner: "Acme",
      name: "WebApp",
      defaultBranch: "main",
      permission: "read",
    };

    const g1 = s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      taskId: task.id,
      grant: base,
      approvalId: newId("approval"),
      createdAt: T0,
    });
    expect(g1.targetKey).toBe(`${accountId}:acme/webapp`);

    const g2 = s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      taskId: task.id,
      grant: {
        ...base,
        owner: "acme",
        name: "webapp",
        permission: "branch_pr",
      },
      approvalId: newId("approval"),
      createdAt: T0 + 10,
    });
    expect(g2.id).toBe(g1.id);
    expect(g2.payload.kind === "repo" && g2.payload.repo.permission).toBe(
      "branch_pr",
    );

    // Lower tier does not downgrade
    const g3 = s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      taskId: task.id,
      grant: { ...base, permission: "read" },
      approvalId: newId("approval"),
      createdAt: T0 + 20,
    });
    expect(g3.payload.kind === "repo" && g3.payload.repo.permission).toBe(
      "branch_pr",
    );

    // deleteForTask returns removed repo payload for clone cleanup
    const removed = s.permissionGrants.deleteForTask(t.user.id, task.id);
    expect(removed).toHaveLength(1);
    expect(removed[0]?.repo.name.toLowerCase()).toBe("webapp");
    expect(
      s.permissionGrants.listActive(t.user.id, t.bot.id, {
        conversationId: taskConv.id,
        taskId: task.id,
      }),
    ).toEqual([]);
  });

  test("enforces CHECK (task_id IS NULL) <> (run_id IS NULL) and cleans up on boot & lifecycle hooks", () => {
    const { s, t, tasks, task, taskConv } = setup();
    const accountId = newId("gitAccount");
    const repoGrant: BotPermissionGrant = {
      kind: "repo",
      botId: t.bot.id,
      botName: t.bot.name,
      accountId,
      provider: "github",
      baseUrl: "https://github.com",
      owner: "org",
      name: "app",
      permission: "read",
    };

    // Direct SQL violating XOR check fails
    expect(() =>
      s.db
        .query(
          `INSERT INTO bot_permission_grants
             (id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at)
           VALUES ('bpg_bad', ?, ?, ?, ?, ?, 'tool', 'web_fetch', NULL, '{"kind":"tool","tool":"web_fetch"}', 'apr_1', ?)`,
        )
        .run(t.user.id, t.bot.id, taskConv.id, task.id, t.run.id, T0),
    ).toThrow(/CHECK/);

    // Working task grant survives boot; run-scoped grant and settled task grant are cleaned
    s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: taskConv.id,
      taskId: task.id,
      grant: { ...repoGrant, taskId: task.id },
      approvalId: newId("approval"),
      createdAt: T0,
    });
    s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: t.conversation.id,
      runId: t.run.id,
      grant: repoGrant,
      approvalId: newId("approval"),
      createdAt: T0,
    });

    const removedBoot1 = s.permissionGrants.deleteOrphanedOnBoot();
    expect(removedBoot1).toHaveLength(1);
    expect(
      s.permissionGrants.listActive(t.user.id, t.bot.id, {
        conversationId: taskConv.id,
        taskId: task.id,
      }),
    ).toHaveLength(1);
    expect(
      s.permissionGrants.listActive(t.user.id, t.bot.id, {
        conversationId: t.conversation.id,
        runId: t.run.id,
      }),
    ).toHaveLength(0);

    // Settling the task makes it orphaned on next boot
    tasks.update(t.user.id, { ...task, state: "settled", settledAt: T0 + 5 });
    const removedBoot2 = s.permissionGrants.deleteOrphanedOnBoot();
    expect(removedBoot2).toHaveLength(1);

    // deleteMatchingTarget, deleteForDevice, deleteForGitAccount
    s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: t.conversation.id,
      runId: t.run.id,
      grant: {
        kind: "device",
        botId: t.bot.id,
        botName: t.bot.name,
        deviceId: t.device.id,
        deviceName: t.device.name,
      },
      approvalId: newId("approval"),
      createdAt: T0,
    });
    expect(s.permissionGrants.deleteForDevice(t.device.id)).toBe(1);

    s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: t.conversation.id,
      runId: t.run.id,
      grant: repoGrant,
      approvalId: newId("approval"),
      createdAt: T0,
    });
    expect(
      s.permissionGrants.deleteMatchingTarget(
        t.user.id,
        t.bot.id,
        "repo",
        permissionGrantTargetKey({
          kind: "repo",
          accountId,
          owner: "org",
          name: "app",
        }),
      ),
    ).toHaveLength(1);

    s.permissionGrants.upsert({
      userId: t.user.id,
      botId: t.bot.id,
      conversationId: t.conversation.id,
      runId: t.run.id,
      grant: repoGrant,
      approvalId: newId("approval"),
      createdAt: T0,
    });
    expect(
      s.permissionGrants.deleteForGitAccount(t.user.id, accountId),
    ).toHaveLength(1);
  });

  test("approvalsRepo round-trips permissionGrant JSON cleanly", () => {
    const { s, t, task } = setup();
    const grant: BotPermissionGrant = {
      kind: "device",
      botId: t.bot.id,
      botName: t.bot.name,
      taskId: task.id,
      deviceId: t.device.id,
      deviceName: t.device.name,
      forTool: "shell",
      deviceOnline: true,
      justification: "Check nginx error logs.",
    };
    const created = s.approvals.create(t.user.id, {
      id: newId("approval"),
      runId: t.run.id,
      conversationId: t.conversation.id,
      callId: newId("toolCall"),
      tool: "request_permission",
      risk: "write",
      summary: "Allow bot to use device",
      args: { kind: "device", deviceId: t.device.id },
      argsHash: ARGS_HASH,
      reason: "policy",
      permissionGrant: grant,
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
    });
    expect(created.deviceId).toBeUndefined();
    expect(created.permissionGrant).toEqual(grant);

    const loaded = s.approvals.get(t.user.id, created.id);
    expect(loaded?.permissionGrant).toEqual(grant);
    expect(loaded?.deviceId).toBeUndefined();
  });
});
