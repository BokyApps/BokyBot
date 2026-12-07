import { describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/event-stream.ts";
import type { HubToolContext } from "../tools/types.ts";
import { createProjectService } from "./service.ts";
import { createProjectTools } from "./tools.ts";

describe("createProjectTools", () => {
  function setup(featureEnabled = true) {
    const s = memoryStorage();
    const owner = seedTenant(s, "owner", "owner");
    const member = seedTenant(s, "member", "member");
    const coder = s.bots.create(owner.user.id, {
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
    const stream = createEventStream({
      storage: s,
      logger: silentLogger,
      now: () => T0 + 1,
    });
    const service = createProjectService({
      db: s.db,
      stream,
      bots: s.bots,
      isOwner: (userId) => userId === owner.user.id,
      isFeatureEnabled: () => featureEnabled,
      now: () => T0 + 1,
    });
    const tools = createProjectTools({
      service,
      isOwner: (userId) => userId === owner.user.id,
      isFeatureEnabled: () => featureEnabled,
    });
    const byName = new Map(tools.map((t) => [t.def.spec.name, t]));
    const ctxFor = (user = owner.user, bot = owner.bot): HubToolContext => ({
      userId: user.id,
      bot,
      tainted: false,
      signal: AbortSignal.timeout(5_000),
    });
    return { s, owner, member, coder, service, tools, byName, ctxFor };
  }

  test("gates tools by owner identity, bot ownership, and feature flag", async () => {
    const off = setup(false);
    for (const tool of off.tools) {
      expect(tool.offeredTo?.(off.owner.user.id, off.owner.bot)).toBe(false);
      const res = await tool.run({}, off.ctxFor());
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("forbidden");
    }

    const on = setup(true);
    for (const tool of on.tools) {
      expect(tool.offeredTo?.(on.owner.user.id, on.owner.bot)).toBe(true);
      expect(tool.offeredTo?.(on.member.user.id, on.member.bot)).toBe(false);
      // Shared bot whose creator is someone else must not see owner's project tools.
      expect(tool.offeredTo?.(on.owner.user.id, on.member.bot)).toBe(false);
    }
  });

  test("bots can create projects/tasks, assign each other by name, add blockers/subtasks/comments, and inspect details", async () => {
    const { owner, coder, service, byName, ctxFor } = setup();
    const bossCtx = ctxFor(owner.user, owner.bot);
    const coderCtx = ctxFor(owner.user, coder);

    const requireTool = (name: string) => {
      const tool = byName.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool;
    };

    const createProject = await requireTool("project_manage").run(
      {
        action: "create",
        name: "Release v2",
        description: "Coordinate backend & docs.\nSecret stays sanitized.",
      },
      bossCtx,
    );
    expect(createProject.status).toBe("ok");
    // Write confirmations never echo untrusted title/description text back.
    expect(createProject.output).not.toContain("Secret stays sanitized");

    const listedProjects = service.listProjects(owner.user.id, {
      kind: "user",
    });
    const projectId = listedProjects[0]?.id;
    if (!projectId) throw new Error("Expected created project");

    // Boss creates root task and assigns it to Coder by name.
    const createRoot = await requireTool("task_manage").run(
      {
        action: "create",
        projectId,
        title: "Build migration",
        priority: "high",
        assignee: "Coder",
      },
      bossCtx,
    );
    expect(createRoot.status).toBe("ok");

    const tasksAfterRoot = service.listTasks(
      owner.user.id,
      { kind: "user" },
      { projectId },
    );
    expect(tasksAfterRoot).toHaveLength(1);
    const rootTask = tasksAfterRoot[0];
    if (!rootTask) throw new Error("Expected root task");
    expect(rootTask.assigneeBotId).toBe(coder.id);
    expect(rootTask.assignedBy).toEqual({ kind: "bot", botId: owner.bot.id });

    // Coder creates a subtask and another blocked task, then reassigns subtask to Boss.
    const createSub = await requireTool("task_manage").run(
      {
        action: "create",
        projectId,
        parentTaskId: rootTask.id,
        title: "Write unit tests",
      },
      coderCtx,
    );
    expect(createSub.status).toBe("ok");

    const subTask = service.listTasks(
      owner.user.id,
      { kind: "user" },
      { projectId, parentTaskId: rootTask.id },
    )[0];
    if (!subTask) throw new Error("Expected subtask");

    const assignedBack = await requireTool("task_manage").run(
      {
        action: "assign",
        taskId: subTask.id,
        assigneeBotId: owner.bot.id,
      },
      coderCtx,
    );
    expect(assignedBack.status).toBe("ok");
    const reloadedSub = service.getTask(
      owner.user.id,
      { kind: "user" },
      subTask.id,
    ).task;
    expect(reloadedSub.assigneeBotId).toBe(owner.bot.id);
    expect(reloadedSub.assignedBy).toEqual({ kind: "bot", botId: coder.id });

    // Create a blocked follow-up task and filter unblocked tasks.
    const createDeploy = await requireTool("task_manage").run(
      {
        action: "create",
        projectId,
        title: "Publish release",
        blockedBy: [rootTask.id],
      },
      bossCtx,
    );
    expect(createDeploy.status).toBe("ok");

    const unblockedList = await requireTool("task_list").run(
      { projectId, onlyUnblocked: true },
      coderCtx,
    );
    expect(unblockedList.status).toBe("ok");
    expect(unblockedList.output).toContain("Build migration");
    expect(unblockedList.output).not.toContain("Publish release");

    // Coder comments on rootTask and reads task_get.
    const commented = await requireTool("task_comment").run(
      { taskId: rootTask.id, body: "Migration tests pass locally." },
      coderCtx,
    );
    expect(commented.status).toBe("ok");

    const listed = await requireTool("project_list").run({}, bossCtx);
    expect(listed.output).toContain("Release v2");

    const fetched = await requireTool("task_get").run(
      { taskId: rootTask.id },
      bossCtx,
    );
    expect(fetched.status).toBe("ok");
    expect(fetched.output).toContain("Migration tests pass locally.");
    expect(fetched.output).toContain("Write unit tests");
    expect(requireTool("task_get").source).toBe("memory");
    expect(requireTool("task_get").taints).not.toBe(false);
    expect(requireTool("task_manage").ownProjects).toBe(true);
  });
});
