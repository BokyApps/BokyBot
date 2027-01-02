import { describe, expect, test } from "bun:test";
import {
  type BotBrain,
  type BotId,
  type ConversationId,
  type Event,
  newId,
  type Run,
  type RunId,
  type Task,
  type TaskId,
  type ToolCallId,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage } from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { computeTaskAgentSummary, type TaskAgentRunInfo } from "./agents.ts";
import type { TaskTraceStepRow } from "./repo.ts";
import { createProjectService } from "./service.ts";

function makeBaseTask(overrides: Partial<Task> = {}): Task {
  return {
    id: newId("task") as TaskId,
    userId: newId("user") as UserId,
    botId: newId("bot") as BotId,
    conversationId: newId("conversation") as ConversationId,
    title: "Investigate cluster performance",
    prompt: "Run a multi-agent audit",
    state: "working",
    createdBy: { kind: "user" },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    ...overrides,
  };
}

describe("computeTaskAgentSummary (pure extraction & model resolution)", () => {
  test("returns undefined for ordinary single-agent tasks with only regular tool calls", () => {
    const task = makeBaseTask();
    const runId = newId("run") as RunId;
    const steps: TaskTraceStepRow[] = [
      {
        id: "stp_1",
        runId,
        index: 0,
        kind: "tool_call",
        startedAt: 1_700_000_001_000,
        endedAt: undefined,
        data: { callId: "tc_1", tool: "shell", args: { command: "ls" } },
      },
      {
        id: "stp_2",
        runId,
        index: 1,
        kind: "tool_result",
        startedAt: 1_700_000_002_000,
        endedAt: 1_700_000_002_000,
        data: { callId: "tc_1", status: "ok", output: "README.md" },
      },
    ];
    const runs: TaskAgentRunInfo[] = [
      {
        id: runId,
        botId: task.botId,
        status: "running",
        resolvedModel: "claude-opus-4-6",
        startedAt: 1_700_000_000_500,
      },
    ];
    expect(
      computeTaskAgentSummary({
        task,
        traceSteps: steps,
        runs,
        childTasks: [],
        now: 1_700_000_003_000,
      }),
    ).toBeUndefined();
  });

  test("tracks Antigravity swarm add (single, batched n, sharded tasks), model switch, and kill", () => {
    const task = makeBaseTask();
    const runId = newId("run") as RunId;
    const runs: TaskAgentRunInfo[] = [
      {
        id: runId,
        botId: task.botId,
        status: "running",
        resolvedModel: "gemini-4-neon",
        startedAt: 1_700_000_000_500,
      },
    ];
    const steps: TaskTraceStepRow[] = [
      {
        id: "stp_add_batch",
        runId,
        index: 0,
        kind: "tool_call",
        startedAt: 1_700_000_001_000,
        endedAt: undefined,
        data: {
          callId: "tc_swarm_1",
          tool: "runtime_other",
          args: {
            title: "swarm",
            action: "add",
            name: "audit",
            n: 2,
            brief: "Audit modules",
          },
        },
      },
      {
        id: "stp_add_single",
        runId,
        index: 1,
        kind: "tool_call",
        startedAt: 1_700_000_002_000,
        endedAt: undefined,
        data: {
          callId: "tc_swarm_2",
          tool: "runtime_swarm",
          args: {
            action: "add",
            name: "reviewer",
            model: "claude-opus-4-6",
            brief: "Review findings",
          },
        },
      },
      {
        id: "stp_switch_model",
        runId,
        index: 2,
        kind: "tool_call",
        startedAt: 1_700_000_003_000,
        endedAt: undefined,
        data: {
          callId: "tc_swarm_3",
          tool: "runtime_swarm",
          args: {
            action: "model",
            name: "audit-2",
            model: "claude-sonnet-4-6",
          },
        },
      },
      {
        id: "stp_kill",
        runId,
        index: 3,
        kind: "tool_call",
        startedAt: 1_700_000_004_000,
        endedAt: undefined,
        data: {
          callId: "tc_swarm_4",
          tool: "runtime_swarm",
          args: {
            action: "kill",
            name: "audit-1",
          },
        },
      },
    ];

    const summary = computeTaskAgentSummary({
      task,
      traceSteps: steps,
      runs,
      childTasks: [],
      now: 1_700_000_005_000,
    });
    expect(summary).toBeDefined();
    expect(summary?.totalCount).toBe(3);
    expect(summary?.activeCount).toBe(2);
    expect(summary?.isSwarm).toBe(true);
    expect(summary?.models).toEqual([
      {
        model: "Claude Opus 4.6",
        modelId: "claude-opus-4-6",
        totalCount: 1,
        activeCount: 1,
      },
      {
        model: "Claude Sonnet 4.6",
        modelId: "claude-sonnet-4-6",
        totalCount: 1,
        activeCount: 1,
      },
      {
        model: "Gemini 4 Neon",
        modelId: "gemini-4-neon",
        totalCount: 1,
        activeCount: 0,
      },
    ]);
    const audit1 = summary?.agents.find((a) => a.name === "audit-1");
    const audit2 = summary?.agents.find((a) => a.name === "audit-2");
    expect(audit1?.status).toBe("completed");
    expect(audit1?.inheritedModel).toBe(true);
    expect(audit2?.status).toBe("running");
    expect(audit2?.model).toBe("Claude Sonnet 4.6");
    expect(audit2?.inheritedModel).toBeUndefined();
  });

  test("tracks Claude Code subagents with live resolved _agentModel and background _agentStatus", () => {
    const task = makeBaseTask();
    const runId = newId("run") as RunId;
    const runs: TaskAgentRunInfo[] = [
      {
        id: runId,
        botId: task.botId,
        status: "running",
        resolvedModel: "claude-opus-4-6",
        startedAt: 1_700_000_000_500,
      },
    ];
    const steps: TaskTraceStepRow[] = [
      {
        id: "stp_cc_1",
        runId,
        index: 0,
        kind: "tool_call",
        startedAt: 1_700_000_001_000,
        endedAt: undefined,
        data: {
          callId: "tc_cc_1",
          tool: "runtime_agent",
          args: {
            description: "Explore auth routes",
            subagent_type: "Explore",
            model: "haiku",
            _agentModel: "claude-haiku-4-5-20251001",
            run_in_background: true,
            _agentStatus: "running",
          },
        },
      },
      {
        id: "stp_cc_1_res",
        runId,
        index: 1,
        kind: "tool_result",
        startedAt: 1_700_000_001_200,
        endedAt: 1_700_000_001_200,
        data: { callId: "tc_cc_1", status: "ok", output: "Agent launched" },
      },
      {
        id: "stp_cc_2",
        runId,
        index: 2,
        kind: "tool_call",
        startedAt: 1_700_000_002_000,
        endedAt: undefined,
        data: {
          callId: "tc_cc_2",
          tool: "runtime_agent",
          args: {
            description: "Verify SQL queries",
            subagent_type: "reviewer",
            model: "inherit",
          },
        },
      },
      {
        id: "stp_cc_2_res",
        runId,
        index: 3,
        kind: "tool_result",
        startedAt: 1_700_000_003_000,
        endedAt: 1_700_000_003_000,
        data: { callId: "tc_cc_2", status: "ok", output: "Looks good" },
      },
    ];

    const summary = computeTaskAgentSummary({
      task,
      traceSteps: steps,
      runs,
      childTasks: [],
      now: 1_700_000_004_000,
    });
    expect(summary?.totalCount).toBe(2);
    expect(summary?.activeCount).toBe(1);
    expect(summary?.isSwarm).toBe(true);

    const explore = summary?.agents.find(
      (a) => a.name === "Explore auth routes",
    );
    expect(explore?.status).toBe("running");
    expect(explore?.role).toBe("Explore");
    expect(explore?.model).toBe("Claude Haiku 4.5");
    expect(explore?.inheritedModel).toBeUndefined();

    const verify = summary?.agents.find((a) => a.name === "Verify SQL queries");
    expect(verify?.status).toBe("completed");
    expect(verify?.model).toBe("Claude Opus 4.6");
    expect(verify?.inheritedModel).toBe(true);
  });

  test("tracks Codex collab_agent spawn/wait + subagent_activity model resolution and reconciles finished runs", () => {
    const task = makeBaseTask();
    const runId = newId("run") as RunId;
    const steps: TaskTraceStepRow[] = [
      {
        id: "stp_cx_1",
        runId,
        index: 0,
        kind: "tool_call",
        startedAt: 1_700_000_001_000,
        endedAt: undefined,
        data: {
          callId: "tc_cx_1",
          tool: "runtime_collab_agent",
          args: {
            action: "spawnAgent",
            receiverThreadIds: ["thr_worker_1"],
            model: "gpt-5.4-mini",
            prompt: "Run backend unit tests",
          },
        },
      },
      {
        id: "stp_cx_2",
        runId,
        index: 1,
        kind: "tool_call",
        startedAt: 1_700_000_002_000,
        endedAt: undefined,
        data: {
          callId: "tc_cx_2",
          tool: "runtime_subagent_activity",
          args: {
            agentThreadId: "thr_worker_1",
            _agentName: "backend-tests",
            _agentModel: "gpt-5.4-mini",
            _agentStatus: "running",
          },
        },
      },
    ];

    const runningSummary = computeTaskAgentSummary({
      task,
      traceSteps: steps,
      runs: [
        {
          id: runId,
          botId: task.botId,
          status: "running",
          resolvedModel: "gpt-5.4",
          startedAt: 1_700_000_000_500,
        },
      ],
      childTasks: [],
      now: 1_700_000_003_000,
    });
    expect(runningSummary?.totalCount).toBe(1);
    expect(runningSummary?.activeCount).toBe(1);
    expect(runningSummary?.agents[0]).toMatchObject({
      name: "backend-tests",
      status: "running",
      model: "GPT-5.4 Mini",
    });

    // Once parent run succeeds, stale running trace agents reconcile to completed.
    const doneSummary = computeTaskAgentSummary({
      task: { ...task, state: "settled", settledAt: 1_700_000_010_000 },
      traceSteps: steps,
      runs: [
        {
          id: runId,
          botId: task.botId,
          status: "succeeded",
          resolvedModel: "gpt-5.4",
          startedAt: 1_700_000_000_500,
          finishedAt: 1_700_000_010_000,
        },
      ],
      childTasks: [],
      now: 1_700_000_010_000,
    });
    expect(doneSummary?.totalCount).toBe(1);
    expect(doneSummary?.activeCount).toBe(0);
    expect(doneSummary?.agents[0]?.status).toBe("completed");
  });

  test("groups identical models cleanly and strips hostile bidi/control/secret values", () => {
    const task = makeBaseTask();
    const runId = newId("run") as RunId;
    const steps: TaskTraceStepRow[] = [
      {
        id: "stp_s1",
        runId,
        index: 0,
        kind: "tool_call",
        startedAt: 1_700_000_001_000,
        endedAt: undefined,
        data: {
          callId: "tc_s1",
          tool: "subagent",
          args: { label: "Check\u202eHilda\nlogs" },
        },
      },
      {
        id: "stp_s2",
        runId,
        index: 1,
        kind: "tool_call",
        startedAt: 1_700_000_001_500,
        endedAt: undefined,
        data: {
          callId: "tc_s2",
          tool: "runtime_invoke_subagent",
          args: {
            TypeName: "research",
            Role: "Codebase Researcher",
            Prompt: "Inspect",
            Model: "sk-live-do-not-leak",
          },
        },
      },
    ];
    const summary = computeTaskAgentSummary({
      task,
      traceSteps: steps,
      runs: [
        {
          id: runId,
          botId: task.botId,
          status: "running",
          resolvedModel: "claude-sonnet-4-6",
          startedAt: 1_700_000_000_500,
        },
      ],
      childTasks: [],
      now: 1_700_000_002_000,
    });
    expect(summary?.totalCount).toBe(2);
    expect(summary?.activeCount).toBe(2);
    // Secret-shaped model was rejected and safely fell back to inherited parent model.
    expect(summary?.models).toEqual([
      {
        model: "Claude Sonnet 4.6",
        modelId: "claude-sonnet-4-6",
        totalCount: 2,
        activeCount: 2,
      },
    ]);
    expect(summary?.agents.some((a) => a.name.includes("\u202e"))).toBe(false);
    expect(summary?.agents.some((a) => a.model?.includes("sk-"))).toBe(false);
  });
});

describe("task agents live integration (service + child tasks + live broadcasts + reload persistence + isolation)", () => {
  function setup() {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const advance = (ms: number) => {
      clock += ms;
    };

    const storage = memoryStorage();
    const db = storage.db;
    const emitted: Event[] = [];
    const stream = createEventStream({
      storage,
      logger: silentLogger,
      now,
      onEvents: (_userId, events) => {
        emitted.push(...events);
      },
    });

    const ownerId = newId("user");
    const otherUserId = newId("user");
    storage.users.create({
      id: ownerId,
      displayName: "Owner",
      role: "owner",
      createdAt: clock,
    });
    storage.users.create({
      id: otherUserId,
      displayName: "Member",
      role: "member",
      createdAt: clock,
    });

    const coderBot = storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "Coder",
      avatar: "pixel:coder",
      instructions: "Code",
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      tools: ["todo", "shell", "task_spawn"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: clock,
      updatedAt: clock,
    });

    const researcherBot = storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "Researcher",
      avatar: "pixel:researcher",
      instructions: "Research",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-sonnet-4-6",
      },
      tools: ["todo"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: clock,
      updatedAt: clock,
    });

    const activeConvs = new Set<ConversationId>();
    const runsByConv = new Map<ConversationId, Run>();

    const makeService = () =>
      createProjectService({
        db,
        stream,
        bots: storage.bots,
        conversations: storage.conversations,
        messages: storage.messages,
        runs: storage.runs,
        runtimeSessions: storage.runtimeSessions,
        users: storage.users,
        isOwner: (u) => u === ownerId,
        send: async (u, params, meta) => {
          const conversationId = params.conversationId as ConversationId;
          const runId = newId("run");
          const msgId = newId("message");
          const conv = storage.conversations.get(u, conversationId);
          const assignedBot =
            (conv ? storage.bots.get(u, conv.botId) : undefined) ?? coderBot;
          const brainOverride =
            meta && "brainOverride" in meta
              ? (meta.brainOverride as BotBrain | undefined)
              : undefined;
          const brain = brainOverride ?? assignedBot.brain;
          const run = storage.runs.create(u, {
            id: runId,
            botId: assignedBot.id,
            conversationId,
            trigger: "task",
            status: "running",
            ...(brain ? { brain } : {}),
            ...(brain?.model ? { resolvedModel: brain.model } : {}),
            startedAt: now(),
          });
          runsByConv.set(conversationId, run);
          activeConvs.add(conversationId);
          return {
            conversationId,
            messageId: msgId,
            runId,
            done: Promise.resolve(run),
          };
        },
        stopConversation: (_u, cid) => {
          activeConvs.delete(cid);
          return 1;
        },
        hasActiveRun: (cid) => activeConvs.has(cid),
        stallThresholdMs: 60_000,
        toolStallThresholdMs: 120_000,
        isFeatureEnabled: () => true,
        now,
      });

    return {
      db,
      storage,
      stream,
      ownerId,
      otherUserId,
      coderBot,
      researcherBot,
      emitted,
      activeConvs,
      runsByConv,
      now,
      advance,
      makeService,
    };
  }

  test("streams live updates on subagent spawn, model switch, child task creation/settlement, and preserves summary after restart", async () => {
    const env = setup();
    const service = env.makeService();

    // 1. Ordinary single-agent task has NO agents summary.
    const parent = await service.createTask(
      env.ownerId,
      { kind: "user" },
      {
        title: "Full codebase review",
        prompt: "Review backend and UI",
        botId: env.coderBot.id,
      },
    );
    expect(parent.agents).toBeUndefined();

    const parentRun = env.runsByConv.get(parent.conversationId);
    expect(parentRun).toBeDefined();
    service.onRunEvent({
      type: "run.started",
      data: { run: parentRun as Run },
    });

    // 2. Spawn a native Antigravity subagent on Flash Lite -> live task.updated fires immediately.
    env.advance(500);
    const subCallId = newId("toolCall") as ToolCallId;
    const subStep: TraceStep = {
      id: newId("traceStep"),
      userId: env.ownerId,
      runId: (parentRun as Run).id,
      conversationId: parent.conversationId,
      index: 0,
      kind: "tool_call",
      callId: subCallId,
      tool: "runtime_invoke_subagent",
      args: {
        TypeName: "research",
        Role: "Schema Auditor",
        Prompt: "Audit migrations",
        Model: "flash_lite",
      },
      risk: "read",
      runtime: "antigravity",
      startedAt: env.now(),
    };
    env.storage.traceSteps.put(env.ownerId, subStep);
    service.onTraceStep(subStep);

    const taskUpdatesForParent = () =>
      env.emitted
        .filter(
          (e): e is Extract<Event, { type: "task.updated" }> =>
            e.type === "task.updated" && e.data.task.id === parent.id,
        )
        .map((e) => e.data.task);

    const afterSubagent = taskUpdatesForParent().at(-1);
    expect(afterSubagent?.agents?.totalCount).toBe(1);
    expect(afterSubagent?.agents?.activeCount).toBe(1);
    expect(afterSubagent?.agents?.models).toEqual([
      {
        model: "Gemini Flash Lite",
        modelId: "flash_lite",
        totalCount: 1,
        activeCount: 1,
      },
    ]);

    // 3. Spawn a child background task on Researcher (Claude Sonnet 4.6) -> parent task updates live!
    env.advance(500);
    const child = await service.createTask(
      env.ownerId,
      { kind: "bot", botId: env.coderBot.id },
      {
        title: "Verify UI layout",
        prompt: "Check 320px viewports",
        botId: env.researcherBot.id,
        sourceConversationId: parent.conversationId,
      },
    );
    const afterChildSpawn = taskUpdatesForParent().at(-1);
    expect(afterChildSpawn?.agents?.totalCount).toBe(2);
    expect(afterChildSpawn?.agents?.activeCount).toBe(2);
    expect(afterChildSpawn?.agents?.isSwarm).toBe(true);
    expect(afterChildSpawn?.agents?.models.map((m) => m.model)).toEqual([
      "Claude Sonnet 4.6",
      "Gemini Flash Lite",
    ]);

    // 4. Child task settles -> parent activeCount drops to 1 in real time.
    env.advance(500);
    service.updateTask(
      env.ownerId,
      { kind: "user" },
      {
        taskId: child.id,
        state: "settled",
      },
    );
    const afterChildSettle = taskUpdatesForParent().at(-1);
    expect(afterChildSettle?.agents?.totalCount).toBe(2);
    expect(afterChildSettle?.agents?.activeCount).toBe(1);
    expect(
      afterChildSettle?.agents?.agents.find((a) => a.taskId === child.id)
        ?.status,
    ).toBe("completed");

    // 5. Subagent finishes and parent settles.
    env.advance(500);
    const subDone: TraceStep = {
      id: newId("traceStep"),
      userId: env.ownerId,
      runId: (parentRun as Run).id,
      conversationId: parent.conversationId,
      index: 1,
      kind: "tool_result",
      callId: subCallId,
      status: "ok",
      output: "All migrations clean.",
      truncated: false,
      trust: "untrusted",
      startedAt: env.now(),
      endedAt: env.now(),
    };
    env.storage.traceSteps.put(env.ownerId, subDone);
    service.onTraceStep(subDone);
    service.updateTask(
      env.ownerId,
      { kind: "user" },
      {
        taskId: parent.id,
        state: "settled",
      },
    );

    await service.close();

    // 6. Simulate full Hub restart / page reload: brand-new service over same SQLite DB.
    const restarted = env.makeService();
    const listed = restarted.listTasks(env.ownerId, { kind: "user" });
    const reloadedParent = listed.find((t) => t.id === parent.id);
    expect(reloadedParent?.state).toBe("settled");
    expect(reloadedParent?.agents?.totalCount).toBe(2);
    expect(reloadedParent?.agents?.activeCount).toBe(0);
    expect(reloadedParent?.agents?.isSwarm).toBe(true);
    expect(reloadedParent?.agents?.models.map((m) => m.model)).toEqual([
      "Claude Sonnet 4.6",
      "Gemini Flash Lite",
    ]);

    const fetchedParent = restarted.getTask(
      env.ownerId,
      { kind: "user" },
      parent.id,
    );
    expect(fetchedParent.agents?.totalCount).toBe(2);
    expect(fetchedParent.agents?.activeCount).toBe(0);

    // Child task itself had no subagents -> agents remains undefined (zero chrome!).
    const reloadedChild = listed.find((t) => t.id === child.id);
    expect(reloadedChild?.agents).toBeUndefined();

    // Member user cannot access owner tasks (multi-user boundary preserved).
    expect(() =>
      restarted.listTasks(env.otherUserId, { kind: "user" }),
    ).toThrow();

    await restarted.close();
  });

  test("preloadAgentBatch hydrates newer active tasks even when older settled tasks exceed 1,000 agent trace steps", async () => {
    const env = setup();
    const service = env.makeService();

    // Seed 210 settled tasks with 5 subagent tool_calls each (1,050 total > legacy global LIMIT 1000).
    for (let i = 0; i < 210; i++) {
      const conv = env.storage.conversations.create(env.ownerId, {
        id: newId("conversation"),
        botId: env.coderBot.id,
        kind: "topic",
        expiryDays: null,
        title: `Historical settled swarm ${i}`,
        createdAt: env.now(),
        updatedAt: env.now(),
      });
      const runId = newId("run");
      env.storage.runs.create(env.ownerId, {
        id: runId,
        conversationId: conv.id,
        botId: env.coderBot.id,
        status: "succeeded",
        trigger: "task",
        startedAt: env.now(),
        finishedAt: env.now(),
      });
      for (let j = 0; j < 5; j++) {
        const callId = newId("toolCall") as ToolCallId;
        env.storage.traceSteps.put(env.ownerId, {
          id: newId("traceStep"),
          runId,
          conversationId: conv.id,
          index: j * 2,
          kind: "tool_call",
          callId,
          tool: "subagent",
          args: { model: "flash_lite", role: `Worker ${j}` },
          risk: "read",
          startedAt: env.now(),
          endedAt: env.now(),
        });
        env.storage.traceSteps.put(env.ownerId, {
          id: newId("traceStep"),
          runId,
          conversationId: conv.id,
          index: j * 2 + 1,
          kind: "tool_result",
          callId,
          status: "ok",
          output: "done",
          truncated: false,
          trust: "untrusted",
          startedAt: env.now(),
          endedAt: env.now(),
        });
      }
      service.repo.insert({
        id: newId("task"),
        userId: env.ownerId,
        botId: env.coderBot.id,
        conversationId: conv.id,
        title: `Historical settled swarm ${i}`,
        prompt: "done",
        state: "settled",
        lastRunId: runId,
        lastRunStatus: "succeeded",
        createdBy: { kind: "user" },
        createdAt: env.now(),
        updatedAt: env.now(),
        settledAt: env.now(),
      });
    }

    // Now create a brand-new working task with its own active subagent.
    const active = await service.createTask(
      env.ownerId,
      { kind: "user" },
      {
        title: "Fresh active swarm task",
        prompt: "Review PR",
        botId: env.coderBot.id,
      },
    );
    const activeRun = env.runsByConv.get(active.conversationId);
    expect(activeRun).toBeDefined();
    env.storage.traceSteps.put(env.ownerId, {
      id: newId("traceStep"),
      runId: (activeRun as Run).id,
      conversationId: active.conversationId,
      index: 0,
      kind: "tool_call",
      callId: newId("toolCall") as ToolCallId,
      tool: "runtime_invoke_subagent",
      args: {
        TypeName: "research",
        Role: "Code Reviewer",
        Prompt: "Review PR",
        Model: "flash",
      },
      risk: "read",
      runtime: "antigravity",
      startedAt: env.now(),
    });
    await service.close();

    // Cold-start reload must hydrate the newer active task's subagent without truncation.
    const restarted = env.makeService();
    const listed = restarted.listTasks(env.ownerId, { kind: "user" });
    expect(listed).toHaveLength(211);
    const reloadedActive = listed.find((t) => t.id === active.id);
    expect(reloadedActive?.agents?.totalCount).toBe(1);
    expect(reloadedActive?.agents?.activeCount).toBe(1);
    expect(reloadedActive?.agents?.models.map((m) => m.model)).toEqual([
      "Gemini Flash",
    ]);
    await restarted.close();
  });
});
