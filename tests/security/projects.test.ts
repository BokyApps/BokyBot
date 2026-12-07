/**
 * Security & invariant suite for rewritten agent-friendly project todo lists.
 *
 * Covers:
 * - Owner-only RPC gate on all 12 `project.*` / `task.*` methods with no oracle and
 *   zero DB statements run for non-owners.
 * - Data-layer tenant isolation (INV-04) in `projectsRepo`.
 * - Feature-off gating across all 12 RPCs and all 6 Hub tools.
 * - Bot tool authorization (`isOwner` + `bot.userId === userId`) across owner's bots,
 *   members (including shared bots), and foreign bots.
 * - Bot-to-bot assignment checks (`assignedBy` attribution; rejecting unknown,
 *   archived, or other users' bots).
 * - Graph invariants (parent cycles, max depth `TASK_SUBTASK_MAX_DEPTH`, cross-project
 *   parents, blocker cycles, cross-project blockers).
 * - Plain-text sanitization/rejection of control, bidi override, and zero-width chars.
 * - Taint semantics (`project_list`/`task_list`/`task_get` taint via `source: "memory"`,
 *   while write tools keep `source: "hub"`, `taints: false`, `ownProjects: true`).
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  type ClientConnection,
  createEventStream,
  createProjectService,
  createProjectTools,
  type HubToolContext,
  projectsRepo,
  silentLogger,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  memoryStorage,
  seedTenant,
  T0,
  testConfig,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  type Event,
  newId,
  RpcError,
  TASK_SUBTASK_MAX_DEPTH,
  type TaskId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const PROJECT_METHODS = Object.keys(ClientToHub).filter((m) =>
  /^(project|task)\./.test(m),
) as (keyof typeof ClientToHub)[];

const PROJECT_TOOL_NAMES = [
  "project_list",
  "project_manage",
  "task_list",
  "task_get",
  "task_manage",
  "task_comment",
] as const;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function spied(db: Database, statements: string[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "query" || prop === "prepare" || prop === "run") {
        return (sql: string, ...rest: unknown[]) => {
          statements.push(sql);
          return (value as (...a: unknown[]) => unknown).call(
            target,
            sql,
            ...rest,
          );
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function setup(featureEnabled = true) {
  const storage = memoryStorage();
  const sarel = seedTenant(storage, "sarel", "owner");
  const anna = seedTenant(storage, "anna", "member");
  const worker = storage.bots.create(sarel.user.id, {
    id: newId("bot"),
    name: "Worker",
    avatar: "preset:coder",
    instructions: "",
    tools: [...PROJECT_TOOL_NAMES],
    skills: [],
    allowedDevices: "all",
    visibility: "personal",
    sharedWith: [],
    createdAt: T0,
    updatedAt: T0,
    sandbox: { mode: "sandboxed" },
    brain: { kind: "api" },
  });
  const sharedOwnerBot = storage.bots.create(sarel.user.id, {
    id: newId("bot"),
    name: "SharedBot",
    avatar: "preset:boss",
    instructions: "",
    tools: [...PROJECT_TOOL_NAMES],
    skills: [],
    allowedDevices: "all",
    visibility: "shared",
    sharedWith: [anna.user.id],
    createdAt: T0,
    updatedAt: T0,
    sandbox: { mode: "sandboxed" },
    brain: { kind: "api" },
  });
  const archivedBot = storage.bots.create(sarel.user.id, {
    id: newId("bot"),
    name: "Retired",
    avatar: "preset:boss",
    instructions: "",
    tools: [...PROJECT_TOOL_NAMES],
    skills: [],
    allowedDevices: "all",
    visibility: "personal",
    sharedWith: [],
    createdAt: T0,
    updatedAt: T0,
    archivedAt: T0 + 1,
    sandbox: { mode: "sandboxed" },
    brain: { kind: "api" },
  });

  let enabled = featureEnabled;
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    now: () => T0 + 10,
    onEvents: (_u, es) => events.push(...es),
  });
  const statements: string[] = [];
  const service = createProjectService({
    db: spied(storage.db, statements),
    stream,
    bots: storage.bots,
    isOwner: (u) => u === sarel.user.id,
    isFeatureEnabled: () => enabled,
    now: () => T0 + 10,
  });
  const repo = projectsRepo(storage.db);
  const tools = createProjectTools({
    service,
    isOwner: (u) => u === sarel.user.id,
    isFeatureEnabled: () => enabled,
  });
  const byName = new Map(tools.map((t) => [t.def.spec.name, t]));
  const methods = service.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const call = (userId: UserId, method: string, params: unknown) => {
    const handle = methods[method];
    if (!handle) throw new Error(`Missing handler for ${method}`);
    return handle({ identity: { userId } } as unknown as ClientConnection, {
      ...ClientToHub[method as keyof typeof ClientToHub].params.parse(params),
    });
  };
  const ctxFor = (userId: UserId, bot = sarel.bot): HubToolContext => ({
    userId,
    bot,
    tainted: false,
    signal: AbortSignal.timeout(5_000),
  });

  return {
    storage,
    sarel,
    anna,
    worker,
    sharedOwnerBot,
    archivedBot,
    service,
    repo,
    tools,
    byName,
    events,
    statements,
    call,
    ctxFor,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
  };
}

function errorOf(fn: () => unknown): { code: number; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof RpcError) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error("Expected RpcError refusal");
}

function paramsFor(
  projectId: string,
  taskId: string,
  commentId: string,
): Record<string, unknown> {
  return {
    projectId,
    taskId,
    commentId,
    name: "Hijack project",
    description: "Planted description",
    title: "Planted task",
    priority: "high",
    body: "Planted comment",
  };
}

describe("Project todo list security & graph invariants", () => {
  test("every project.* and task.* RPC refuses members before touching SQLite with zero oracle", () => {
    const h = setup();
    expect(Object.keys(h.service.handler.client?.methods ?? {}).sort()).toEqual(
      [...PROJECT_METHODS].sort(),
    );
    expect(PROJECT_METHODS).toHaveLength(12);

    const project = h.service.createProject(
      h.sarel.user.id,
      { kind: "user" },
      { name: "Sarel's roadmap" },
    );
    const task = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: project.id, title: "Confidential task" },
    );
    const comment = h.service.addComment(
      h.sarel.user.id,
      { kind: "user" },
      { taskId: task.id, body: "Confidential note" },
    );

    const beforeProject = h.call(h.sarel.user.id, "project.get", {
      projectId: project.id,
    });
    const eventCountBefore = h.events.length;
    h.statements.length = 0;

    for (const method of PROJECT_METHODS) {
      const real = errorOf(() =>
        h.call(
          h.anna.user.id,
          method,
          paramsFor(project.id, task.id, comment.id),
        ),
      );
      const madeUp = errorOf(() =>
        h.call(
          h.anna.user.id,
          method,
          paramsFor(newId("project"), newId("task"), newId("taskComment")),
        ),
      );
      expect({ method, ...real }).toEqual({
        method,
        code: ErrorCode.Forbidden,
        message: "owner only",
      });
      expect(madeUp).toEqual(real);
    }

    expect(h.statements).toEqual([]);
    expect(h.events).toHaveLength(eventCountBefore);
    expect(
      h.call(h.sarel.user.id, "project.get", { projectId: project.id }),
    ).toEqual(beforeProject);
    expect(h.statements.some((s) => s.includes("FROM projects"))).toBe(true);
  });

  test("projectsRepo enforces strict user_id tenant isolation (INV-04)", () => {
    const h = setup();
    const project = h.service.createProject(
      h.sarel.user.id,
      { kind: "user" },
      { name: "Owner board" },
    );
    const task = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: project.id, title: "Task A" },
    );
    const comment = h.service.addComment(
      h.sarel.user.id,
      { kind: "user" },
      { taskId: task.id, body: "Note A" },
    );

    expect(h.repo.listProjects(h.anna.user.id)).toEqual([]);
    expect(h.repo.getProject(h.anna.user.id, project.id)).toBeNull();
    expect(h.repo.listTasks(h.anna.user.id, project.id)).toEqual([]);
    expect(h.repo.getTask(h.anna.user.id, task.id)).toBeNull();
    expect(h.repo.listComments(h.anna.user.id, task.id)).toEqual([]);
    expect(h.repo.getComment(h.anna.user.id, comment.id)).toBeNull();

    expect(
      h.repo.updateProject(h.anna.user.id, { ...project, name: "Stolen" }),
    ).toBeNull();
    expect(
      h.repo.updateTask(h.anna.user.id, { ...task, title: "Stolen" }),
    ).toBeNull();
    expect(h.repo.deleteComment(h.anna.user.id, comment.id)).toBe(false);
    expect(h.repo.deleteTask(h.anna.user.id, task.id)).toBe(false);
    expect(h.repo.deleteProject(h.anna.user.id, project.id)).toBe(false);

    expect(h.repo.getProject(h.sarel.user.id, project.id)?.name).toBe(
      "Owner board",
    );
    expect(h.repo.getTask(h.sarel.user.id, task.id)?.title).toBe("Task A");
    expect(h.repo.getComment(h.sarel.user.id, comment.id)?.body).toBe("Note A");
  });

  test("feature-off gating refuses all 12 RPCs and all 6 Hub tools", async () => {
    const h = setup(false);

    for (const method of PROJECT_METHODS) {
      const refusal = errorOf(() =>
        h.call(
          h.sarel.user.id,
          method,
          paramsFor(newId("project"), newId("task"), newId("taskComment")),
        ),
      );
      expect(refusal.code).toBe(ErrorCode.Forbidden);
      expect(refusal.message).toContain("Projects are turned off for now");
    }

    for (const tool of h.tools) {
      expect(tool.offeredTo?.(h.sarel.user.id, h.sarel.bot)).toBe(false);
      const res = await tool.run({}, h.ctxFor(h.sarel.user.id, h.sarel.bot));
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("forbidden");
    }
  });

  test("bot tool authorization rejects members, shared-bot runs by members, and foreign bots", async () => {
    const h = setup(true);

    for (const name of PROJECT_TOOL_NAMES) {
      const tool = h.byName.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      // Owner's own bots are offered the tools.
      expect(tool.offeredTo?.(h.sarel.user.id, h.sarel.bot)).toBe(true);
      expect(tool.offeredTo?.(h.sarel.user.id, h.worker)).toBe(true);
      // Members never get owner project tools — even on a bot shared by the owner.
      expect(tool.offeredTo?.(h.anna.user.id, h.anna.bot)).toBe(false);
      expect(tool.offeredTo?.(h.anna.user.id, h.sharedOwnerBot)).toBe(false);
      // Owner running with another user's bot is refused too.
      expect(tool.offeredTo?.(h.sarel.user.id, h.anna.bot)).toBe(false);

      const asMember = await tool.run(
        { action: "list" },
        h.ctxFor(h.anna.user.id, h.sharedOwnerBot),
      );
      expect(asMember.status).toBe("error");
      expect(asMember.error?.code).toBe("forbidden");

      const asForeignBot = await tool.run(
        { action: "list" },
        h.ctxFor(h.sarel.user.id, h.anna.bot),
      );
      expect(asForeignBot.status).toBe("error");
      expect(asForeignBot.error?.code).toBe("forbidden");
    }
  });

  test("bot-to-bot assignment rejects unknown, archived, and other users' bots, and attributes valid handoffs", () => {
    const h = setup(true);
    const project = h.service.createProject(
      h.sarel.user.id,
      { kind: "bot", botId: h.sarel.bot.id },
      { name: "Multi-agent launch" },
    );

    const assigned = h.service.createTask(
      h.sarel.user.id,
      { kind: "bot", botId: h.sarel.bot.id },
      {
        projectId: project.id,
        title: "Build migration",
        assigneeBotId: h.worker.id,
      },
    );
    expect(assigned.assigneeBotId).toBe(h.worker.id);
    expect(assigned.assignedBy).toEqual({ kind: "bot", botId: h.sarel.bot.id });

    for (const badBotId of [newId("bot"), h.archivedBot.id, h.anna.bot.id]) {
      const err = errorOf(() =>
        h.service.createTask(
          h.sarel.user.id,
          { kind: "bot", botId: h.sarel.bot.id },
          {
            projectId: project.id,
            title: "Bad assignee",
            assigneeBotId: badBotId,
          },
        ),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);

      const updErr = errorOf(() =>
        h.service.updateTask(
          h.sarel.user.id,
          { kind: "bot", botId: h.sarel.bot.id },
          { taskId: assigned.id, assigneeBotId: badBotId },
        ),
      );
      expect(updErr.code).toBe(ErrorCode.InvalidParams);
    }
  });

  test("task graph invariants reject self-links, parent/blocker cycles, depth > max, and cross-project edges", () => {
    const h = setup(true);
    const p1 = h.service.createProject(
      h.sarel.user.id,
      { kind: "user" },
      { name: "Project One" },
    );
    const p2 = h.service.createProject(
      h.sarel.user.id,
      { kind: "user" },
      { name: "Project Two" },
    );

    const d0 = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, title: "Depth 0" },
    );
    const d1 = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, parentTaskId: d0.id, title: "Depth 1" },
    );
    const d2 = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, parentTaskId: d1.id, title: "Depth 2" },
    );
    const d3 = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, parentTaskId: d2.id, title: "Depth 3" },
    );
    expect(TASK_SUBTASK_MAX_DEPTH).toBe(3);

    // Depth 4 (> TASK_SUBTASK_MAX_DEPTH) refused
    expect(
      errorOf(() =>
        h.service.createTask(
          h.sarel.user.id,
          { kind: "user" },
          { projectId: p1.id, parentTaskId: d3.id, title: "Too deep" },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);

    // Self-parent and ancestor-to-descendant parent cycle refused
    expect(
      errorOf(() =>
        h.service.updateTask(
          h.sarel.user.id,
          { kind: "user" },
          { taskId: d0.id, parentTaskId: d0.id },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);
    expect(
      errorOf(() =>
        h.service.updateTask(
          h.sarel.user.id,
          { kind: "user" },
          { taskId: d0.id, parentTaskId: d2.id },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);

    // Cross-project parent and cross-project blocker refused
    const otherTask = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p2.id, title: "Other project task" },
    );
    expect(
      errorOf(() =>
        h.service.createTask(
          h.sarel.user.id,
          { kind: "user" },
          { projectId: p1.id, parentTaskId: otherTask.id, title: "Cross" },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);
    expect(
      errorOf(() =>
        h.service.createTask(
          h.sarel.user.id,
          { kind: "user" },
          {
            projectId: p1.id,
            blockedBy: [otherTask.id],
            title: "Cross blocker",
          },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);

    // Self-blocker and transitive blocker cycle (a <- b <- c <- a) refused
    const a = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, title: "Node A" },
    );
    const b = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, title: "Node B", blockedBy: [a.id] },
    );
    const c = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: p1.id, title: "Node C", blockedBy: [b.id] },
    );
    expect(
      errorOf(() =>
        h.service.updateTask(
          h.sarel.user.id,
          { kind: "user" },
          { taskId: a.id, blockedBy: [a.id] },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);
    expect(
      errorOf(() =>
        h.service.updateTask(
          h.sarel.user.id,
          { kind: "user" },
          { taskId: a.id, blockedBy: [c.id as TaskId] },
        ),
      ).code,
    ).toBe(ErrorCode.InvalidParams);
  });

  test("control, bidi override, and zero-width characters are rejected across project/task/comment text fields", () => {
    const h = setup(true);
    const project = h.service.createProject(
      h.sarel.user.id,
      { kind: "user" },
      { name: "Clean project" },
    );
    const task = h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      { projectId: project.id, title: "Clean task" },
    );

    for (const poisoned of [
      "bad\u202Etext",
      "bad\u200Btext",
      "bad\u0007text",
    ]) {
      expect(
        errorOf(() =>
          h.service.createProject(
            h.sarel.user.id,
            { kind: "user" },
            { name: poisoned },
          ),
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        errorOf(() =>
          h.service.updateProject(
            h.sarel.user.id,
            { kind: "user" },
            { projectId: project.id, description: poisoned },
          ),
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        errorOf(() =>
          h.service.createTask(
            h.sarel.user.id,
            { kind: "user" },
            { projectId: project.id, title: poisoned },
          ),
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        errorOf(() =>
          h.service.updateTask(
            h.sarel.user.id,
            { kind: "user" },
            { taskId: task.id, description: poisoned },
          ),
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        errorOf(() =>
          h.service.addComment(
            h.sarel.user.id,
            { kind: "user" },
            { taskId: task.id, body: poisoned },
          ),
        ).code,
      ).toBe(ErrorCode.InvalidParams);
    }
  });

  test("taint semantics and assembled Hub bot offering preserve INV-10 boundaries", async () => {
    const h = setup(true);
    for (const readName of ["project_list", "task_list", "task_get"]) {
      expect(h.byName.get(readName)?.source).toBe("memory");
    }
    for (const writeName of ["project_manage", "task_manage", "task_comment"]) {
      const tool = h.byName.get(writeName);
      if (!tool) throw new Error(`Missing tool ${writeName}`);
      expect(tool.source).toBe("hub");
      expect(tool.taints).toBe(false);
      expect(tool.ownProjects).toBe(true);
    }

    const dir = mkdtempSync(join(tmpdir(), "sec-proj-hub-"));
    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "owner ok" }),
      mockLlm.reply({ text: "member ok" }),
    ]);
    const assembled = await assembleHub(testConfig({ dataDir: dir }), {
      logger: silentLogger,
      model: { llm, model: "scripted" },
      judge: null,
      now: () => T0,
    });
    cleanups.push(async () => {
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    });
    enableAllFeatures(assembled.storage);

    const ownerId = BOOTSTRAP_USER_ID;
    const memberId = assembled.storage.users.create({
      id: newId("user"),
      displayName: "Member",
      role: "member",
      createdAt: T0,
    }).id;

    const ownerBot = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "SharedBot",
      avatar: "preset:boss",
      instructions: "",
      tools: [...PROJECT_TOOL_NAMES],
      skills: [],
      allowedDevices: "all",
      visibility: "shared",
      sharedWith: [memberId],
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
    });

    await (
      await assembled.agent.send(ownerId, { botId: ownerBot.id, text: "hi" })
    ).done;
    const ownerTools = (llm.requests[0]?.tools ?? []).map((t) => t.name);
    for (const name of PROJECT_TOOL_NAMES) {
      expect(ownerTools).toContain(name);
    }

    await (
      await assembled.agent.send(memberId, { botId: ownerBot.id, text: "hi" })
    ).done;
    const memberTools = (llm.requests[1]?.tools ?? []).map((t) => t.name);
    for (const name of PROJECT_TOOL_NAMES) {
      expect(memberTools).not.toContain(name);
    }
  });
});
