/**
 * Security & invariant suite for background task threads ("Tasks") and per-brain
 * swarm gating (`brain.swarm.set`).
 *
 * Covers:
 * - Owner-only RPC gate on all 7 `task.*` methods with no oracle and zero DB
 *   statements run for non-owners.
 * - Data-layer tenant isolation (INV-04) in `tasksRepo`.
 * - Feature-off gating across all 7 `task.*` RPCs and all 4 Hub tools.
 * - Bot tool authorization (`isOwner` + `bot.userId === userId`) across owner's bots,
 *   members (including shared bots), and foreign bots.
 * - Unattended refusal (`refused_unattended`) on `task_spawn`, `task_checkin`,
 *   `task_handoff`, `task_settle`, and `task_cancel`.
 * - Control, bidi override, and zero-width character rejection across task `title`,
 *   `prompt`, and handoff `note`.
 * - Taint semantics & propagation (`task_list` marks `source: "memory"`, mutating tools
 *   keep `source: "hub"`, `taints: false`, `ownProjects: true`; tainted `task_spawn`
 *   propagates taint into the spawned background task run).
 * - Per-brain swarm gating: background tasks with `allowSwarm = false` enforce at most
 *   one focused subagent (`too_many_calls` on the 2nd), while `allowSwarm = true`
 *   permits parallel subagents.
 * - `brain.swarm.set` owner-only refusal for members and `"brain.swarm"` audit logging.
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
  silentLogger,
  tasksRepo,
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
  type Run,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const TASK_METHODS = Object.keys(ClientToHub).filter((m) =>
  /^task\./.test(m),
) as (keyof typeof ClientToHub)[];

const TASK_TOOL_NAMES = [
  "task_spawn",
  "task_list",
  "task_checkin",
  "task_handoff",
  "task_settle",
  "task_cancel",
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
    tools: [...TASK_TOOL_NAMES],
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
    tools: [...TASK_TOOL_NAMES],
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
    tools: [...TASK_TOOL_NAMES],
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
  const sentCalls: { userId: UserId; conversationId: string; text: string }[] =
    [];
  const service = createProjectService({
    db: spied(storage.db, statements),
    stream,
    bots: storage.bots,
    conversations: storage.conversations,
    messages: storage.messages,
    runtimeSessions: storage.runtimeSessions,
    users: storage.users,
    runtimeSettings: storage.runtimeSettings,
    modelPresets: storage.modelPresets,
    runtimeAccounts: storage.runtimeAccounts,
    send: async (userId, params) => {
      const conversationId = params.conversationId ?? sarel.conversation.id;
      const runId = newId("run");
      sentCalls.push({ userId, conversationId, text: params.text });
      const run: Run = {
        id: runId,
        userId,
        botId: sarel.bot.id,
        conversationId,
        trigger: "task",
        status: "succeeded",
        tainted: false,
        taintSources: [],
        startedAt: T0 + 10,
        finishedAt: T0 + 11,
      };
      return {
        runId,
        conversationId,
        messageId: newId("message"),
        run,
        done: Promise.resolve(run),
      };
    },
    stopConversation: () => 0,
    isOwner: (u) => u === sarel.user.id,
    isFeatureEnabled: () => enabled,
    now: () => T0 + 10,
  });
  const repo = tasksRepo(storage.db);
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
    sentCalls,
    call,
    ctxFor,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
  };
}

async function errorOf(
  fn: () => unknown,
): Promise<{ code: number; message: string }> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof RpcError) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error("Expected RpcError refusal");
}

function paramsFor(taskId: string, botId: string): Record<string, unknown> {
  return {
    taskId,
    botId,
    title: "Planted task",
    prompt: "Planted prompt",
    note: "Planted note",
  };
}

describe("Background Tasks & Brain Swarm security invariants", () => {
  test("every task.* RPC refuses members before touching SQLite with zero oracle", async () => {
    const h = setup();
    expect(Object.keys(h.service.handler.client?.methods ?? {}).sort()).toEqual(
      [...TASK_METHODS].sort(),
    );
    expect(TASK_METHODS).toHaveLength(7);

    const task = await h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      {
        title: "Confidential audit task",
        prompt: "Inspect secret logs.",
        botId: h.sarel.bot.id,
        scheduledAt: T0 + 60_000,
      },
    );

    const beforeTask = h.call(h.sarel.user.id, "task.get", { taskId: task.id });
    const eventCountBefore = h.events.length;
    h.statements.length = 0;

    for (const method of TASK_METHODS) {
      const real = await errorOf(() =>
        h.call(h.anna.user.id, method, paramsFor(task.id, h.sarel.bot.id)),
      );
      const madeUp = await errorOf(() =>
        h.call(h.anna.user.id, method, paramsFor(newId("task"), h.anna.bot.id)),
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
    expect(h.call(h.sarel.user.id, "task.get", { taskId: task.id })).toEqual(
      beforeTask,
    );
    expect(h.statements.some((s) => s.includes("FROM tasks"))).toBe(true);
  });

  test("tasksRepo enforces strict user_id tenant isolation (INV-04)", async () => {
    const h = setup();
    const task = await h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      {
        title: "Owner background job",
        prompt: "Run checks.",
        botId: h.sarel.bot.id,
        scheduledAt: T0 + 60_000,
      },
    );

    expect(h.repo.list(h.anna.user.id)).toEqual([]);
    expect(h.repo.count(h.anna.user.id)).toBe(0);
    expect(h.repo.get(h.anna.user.id, task.id)).toBeNull();
    expect(
      h.repo.getByConversation(h.anna.user.id, task.conversationId),
    ).toBeNull();

    expect(
      h.repo.update(h.anna.user.id, { ...task, title: "Stolen" }),
    ).toBeNull();
    expect(h.repo.delete(h.anna.user.id, task.id)).toBe(false);

    expect(h.repo.get(h.sarel.user.id, task.id)?.title).toBe(
      "Owner background job",
    );
  });

  test("feature-off gating refuses all 7 task.* RPCs and all 4 Hub tools", async () => {
    const h = setup(false);

    for (const method of TASK_METHODS) {
      const refusal = await errorOf(() =>
        h.call(
          h.sarel.user.id,
          method,
          paramsFor(newId("task"), h.sarel.bot.id),
        ),
      );
      expect(refusal.code).toBe(ErrorCode.Forbidden);
      expect(refusal.message).toContain("Tasks are turned off for now");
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

    for (const name of TASK_TOOL_NAMES) {
      const tool = h.byName.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      // Owner's own bots are offered the tools.
      expect(tool.offeredTo?.(h.sarel.user.id, h.sarel.bot)).toBe(true);
      expect(tool.offeredTo?.(h.sarel.user.id, h.worker)).toBe(true);
      // Members never get owner task tools — even on a bot shared by the owner.
      expect(tool.offeredTo?.(h.anna.user.id, h.anna.bot)).toBe(false);
      expect(tool.offeredTo?.(h.anna.user.id, h.sharedOwnerBot)).toBe(false);
      // Owner running with another user's bot is refused too.
      expect(tool.offeredTo?.(h.sarel.user.id, h.anna.bot)).toBe(false);

      const asMember = await tool.run(
        {},
        h.ctxFor(h.anna.user.id, h.sharedOwnerBot),
      );
      expect(asMember.status).toBe("error");
      expect(asMember.error?.code).toBe("forbidden");

      const asForeignBot = await tool.run(
        {},
        h.ctxFor(h.sarel.user.id, h.anna.bot),
      );
      expect(asForeignBot.status).toBe("error");
      expect(asForeignBot.error?.code).toBe("forbidden");
    }
  });

  test("unattended runs refuse mutating task tools (task_spawn, task_checkin, task_handoff, task_settle, task_cancel)", async () => {
    const h = setup(true);
    const task = await h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      {
        title: "Existing task",
        prompt: "Wait for action.",
        botId: h.sarel.bot.id,
        scheduledAt: T0 + 60_000,
      },
    );

    for (const [name, args] of [
      ["task_spawn", { title: "Job", prompt: "Do work" }],
      ["task_checkin", { taskId: task.id, delaySeconds: 60 }],
      ["task_handoff", { taskId: task.id, bot: h.worker.id }],
      ["task_settle", { taskId: task.id, state: "settled" }],
      ["task_cancel", { taskId: task.id }],
    ] as const) {
      const tool = h.byName.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      const res = await tool.run(args, {
        ...h.ctxFor(h.sarel.user.id, h.sarel.bot),
        unattended: true,
      });
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("refused_unattended");
    }
  });

  test("control, bidi override, and zero-width characters are rejected across title, prompt, and handoff note", async () => {
    const h = setup(true);
    const task = await h.service.createTask(
      h.sarel.user.id,
      { kind: "user" },
      {
        title: "Clean task",
        prompt: "Clean prompt",
        botId: h.sarel.bot.id,
        scheduledAt: T0 + 60_000,
      },
    );

    for (const poisoned of [
      "bad\u202Etext",
      "bad\u200Btext",
      "bad\u0007text",
    ]) {
      expect(
        (
          await errorOf(() =>
            h.service.createTask(
              h.sarel.user.id,
              { kind: "user" },
              { title: poisoned, prompt: "ok", botId: h.sarel.bot.id },
            ),
          )
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        (
          await errorOf(() =>
            h.service.createTask(
              h.sarel.user.id,
              { kind: "user" },
              { title: "ok", prompt: poisoned, botId: h.sarel.bot.id },
            ),
          )
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        (
          await errorOf(() =>
            h.service.updateTask(
              h.sarel.user.id,
              { kind: "user" },
              { taskId: task.id, title: poisoned },
            ),
          )
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        (
          await errorOf(() =>
            h.service.handoffTask(
              h.sarel.user.id,
              { kind: "user" },
              { taskId: task.id, botId: h.worker.id, note: poisoned },
            ),
          )
        ).code,
      ).toBe(ErrorCode.InvalidParams);
      expect(
        (
          await errorOf(() =>
            h.service.runTaskNow(
              h.sarel.user.id,
              { kind: "user" },
              { taskId: task.id, prompt: poisoned },
            ),
          )
        ).code,
      ).toBe(ErrorCode.InvalidParams);
    }
  });

  test("taint semantics, assembled Hub offering, and taint propagation into spawned task runs preserve INV-10 boundaries", async () => {
    const h = setup(true);
    expect(h.byName.get("task_list")?.source).toBe("memory");
    for (const writeName of [
      "task_spawn",
      "task_checkin",
      "task_handoff",
      "task_settle",
      "task_cancel",
    ]) {
      const tool = h.byName.get(writeName);
      if (!tool) throw new Error(`Missing tool ${writeName}`);
      expect(tool.source).toBe("hub");
      expect(tool.taints).toBe(false);
      expect(tool.ownProjects).toBe(true);
    }

    const dir = mkdtempSync(join(tmpdir(), "sec-proj-hub-"));
    let ownerTools: string[] = [];
    let memberTools: string[] = [];
    let llmCall = 0;
    const llm = new mockLlm.MockLlm([
      // 0: owner main chat first turn calls task_list (taints run via source: "memory")
      (req) => {
        llmCall += 1;
        if (llmCall === 1) {
          ownerTools = (req.tools ?? []).map((t) => t.name);
        }
        return [
          {
            type: "tool_call",
            name: "task_list",
            args: {},
          },
        ];
      },
      // 1: owner main chat second turn calls task_spawn while tainted
      () => [
        {
          type: "tool_call",
          name: "task_spawn",
          args: {
            title: "Tainted spawn",
            prompt: "Run follow-up diagnostics.",
          },
        },
      ],
      // 2 & 3: respond cleanly regardless of whether child task run or parent main turn wins race
      () => [{ type: "text", text: "Done." }],
      () => [{ type: "text", text: "Task finished." }],
      // 4: member main chat inspect offered tools
      (req) => {
        memberTools = (req.tools ?? []).map((t) => t.name);
        return [{ type: "text", text: "member ok" }];
      },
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
    // Allow yolo on owner so tainted write `task_spawn` runs immediately without interactive approval card.
    assembled.storage.users.update(ownerId, { approvalMode: "yolo" });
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
      tools: [...TASK_TOOL_NAMES],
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
    for (const name of TASK_TOOL_NAMES) {
      expect(ownerTools).toContain(name);
    }

    // Verify the spawned background task run inherited the parent run's taint.
    const tasks = assembled.projects.listTasks(ownerId, { kind: "user" });
    expect(tasks).toHaveLength(1);
    const spawned = tasks[0];
    if (!spawned) throw new Error("Expected spawned task");
    for (let i = 0; i < 100; i++) {
      const latest = assembled.projects.getTask(
        ownerId,
        { kind: "user" },
        spawned.id,
      );
      if (latest.lastRunId && latest.lastRunStatus !== "running") break;
      await Bun.sleep(10);
    }
    const taskRuns = assembled.storage.runs.list(ownerId, {
      conversationId: spawned.conversationId,
    });
    expect(taskRuns).toHaveLength(1);
    expect(taskRuns[0]?.trigger).toBe("task");
    expect(taskRuns[0]?.tainted).toBe(true);
    expect(taskRuns[0]?.taintSources).toContain("memory");

    await (
      await assembled.agent.send(memberId, { botId: ownerBot.id, text: "hi" })
    ).done;
    for (const name of TASK_TOOL_NAMES) {
      expect(memberTools).not.toContain(name);
    }
  });

  test("allowSwarm = false caps background task runs at 1 subagent while allowSwarm = true permits parallel subagents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-swarm-"));
    const llm = new mockLlm.MockLlm([
      // Single-subagent mode: parent tries 2 subagent calls in parallel
      {
        when: (t) => t.includes("CHECK_SINGLE"),
        turn: mockLlm.reply({
          toolCalls: [
            { name: "subagent", args: { task: "CHILD_TASK one" } },
            { name: "subagent", args: { task: "CHILD_TASK two" } },
          ],
        }),
      },
      // Swarm mode: parent tries 2 subagent calls in parallel
      {
        when: (t) => t.includes("CHECK_SWARM"),
        turn: mockLlm.reply({
          toolCalls: [
            { name: "subagent", args: { task: "CHILD_TASK alpha" } },
            { name: "subagent", args: { task: "CHILD_TASK beta" } },
          ],
        }),
      },
      {
        when: (t) => t.startsWith("CHILD_TASK"),
        turn: mockLlm.reply({ text: "child ok" }),
        repeat: true,
      },
      mockLlm.reply({ text: "parent finished single" }),
      mockLlm.reply({ text: "parent finished swarm" }),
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
    const provider = assembled.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      name: "Test API",
      kind: "openai-compatible",
      auth: "api_key",
      enabled: true,
      createdAt: T0,
    });
    const bot = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "SwarmBot",
      avatar: "preset:coder",
      instructions: "",
      tools: ["subagent"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      model: { providerId: provider.id, model: "scripted" },
      brain: { kind: "api", providerId: provider.id, model: "scripted" },
    });

    // 1. allowSwarm is false by default: 2nd subagent call is refused with too_many_calls.
    const singleTask = await assembled.projects.createTask(
      ownerId,
      { kind: "user" },
      { title: "Single job", prompt: "CHECK_SINGLE", botId: bot.id },
    );
    const singleRunId = singleTask.lastRunId;
    if (!singleRunId) throw new Error("Expected singleRunId");
    for (let i = 0; i < 100; i++) {
      const r = assembled.storage.runs.get(ownerId, singleRunId);
      if (r && r.status !== "running") break;
      await Bun.sleep(10);
    }
    const afterSingleChildCount = llm.requests.filter((r) => {
      const last = r.messages.at(-1);
      return (
        last?.role === "user" && String(last.content).startsWith("CHILD_TASK")
      );
    }).length;
    expect(afterSingleChildCount).toBe(1);
    const singleRefused = llm.requests.some((r) =>
      r.messages.some(
        (m) =>
          m.role === "tool" && String(m.content).includes('"too_many_calls"'),
      ),
    );
    expect(singleRefused).toBe(true);

    // 2. Enable allowSwarm on this API brain: both subagents execute.
    assembled.storage.runtimeSettings.setAllowSwarm(
      `api:${provider.id}`,
      true,
      T0 + 5,
    );
    const swarmTask = await assembled.projects.createTask(
      ownerId,
      { kind: "user" },
      { title: "Swarm job", prompt: "CHECK_SWARM", botId: bot.id },
    );
    const swarmRunId = swarmTask.lastRunId;
    if (!swarmRunId) throw new Error("Expected swarmRunId");
    for (let i = 0; i < 100; i++) {
      const r = assembled.storage.runs.get(ownerId, swarmRunId);
      if (r && r.status !== "running") break;
      await Bun.sleep(10);
    }
    const totalChildCount = llm.requests.filter((r) => {
      const last = r.messages.at(-1);
      return (
        last?.role === "user" && String(last.content).startsWith("CHILD_TASK")
      );
    }).length;
    expect(totalChildCount).toBe(3); // 1 from single + 2 from swarm
  });

  test("brain.swarm.set refuses members without touching brain_settings and audits owner updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-brainswarm-"));
    const assembled = await assembleHub(testConfig({ dataDir: dir }), {
      logger: silentLogger,
      now: () => T0,
    });
    cleanups.push(async () => {
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const ownerId = BOOTSTRAP_USER_ID;
    const memberId = assembled.storage.users.create({
      id: newId("user"),
      displayName: "Member",
      role: "member",
      createdAt: T0,
    }).id;
    const brain = {
      kind: "harness" as const,
      runtimeId: "claude-code" as const,
      accountId: "default",
    };
    const brainId = "harness:claude-code:default";

    const methods = assembled.handler.client?.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => unknown
    >;
    const setSwarm = methods["brain.swarm.set"];
    if (!setSwarm) throw new Error("Missing brain.swarm.set handler");
    const callAs = (userId: UserId, params: unknown) =>
      setSwarm(
        { identity: { role: "client", userId } } as unknown as ClientConnection,
        ClientToHub["brain.swarm.set"].params.parse(params),
      );

    // Member is refused and brain_settings stays untouched.
    const memberRefusal = await errorOf(() =>
      callAs(memberId, { brain, allowSwarm: true }),
    );
    expect(memberRefusal.code).toBe(ErrorCode.Forbidden);
    expect(assembled.storage.runtimeSettings.allowSwarm(brainId)).toBe(false);
    expect(
      assembled.storage.audit.list(ownerId, { kind: "brain.swarm" }),
    ).toHaveLength(0);

    // Owner updates allowSwarm and writes a brain.swarm audit entry.
    expect(await callAs(ownerId, { brain, allowSwarm: true })).toEqual({
      brain,
      allowSwarm: true,
    });
    expect(assembled.storage.runtimeSettings.allowSwarm(brainId)).toBe(true);
    const audits = assembled.storage.audit.list(ownerId, {
      kind: "brain.swarm",
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toEqual({ brain: brainId, allowSwarm: true });
  });
});
