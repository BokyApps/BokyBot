import { describe, expect, test } from "bun:test";
import {
  type BotId,
  type ConversationId,
  Event,
  newId,
  type Run,
  type RunId,
  Task,
  type TaskId,
  type TaskProgressStep,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage } from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/event-stream.ts";
import { todoTool } from "../tools/todo.ts";
import { formatTaskListLine } from "./inspect.ts";
import {
  computeTaskProgress,
  describeApprovalWaitingDetail,
  describePersonWaitingDetail,
  extractStepsFromToolCall,
  formatTaskProgressTag,
  humanizeToolActivity,
  sanitizeProgressText,
  TASK_PROGRESS_IMMEDIATE_FLOOR_MS,
  TaskProgressTracker,
} from "./progress.ts";
import { createProjectService } from "./service.ts";

function makeBaseTask(overrides: Partial<Task> = {}): Task {
  const now = 1_700_000_000_000;
  return {
    id: newId("task"),
    userId: "usr_owner1" as UserId,
    botId: "bot_coder1" as BotId,
    conversationId: newId("conversation"),
    title: "Build progress bars",
    prompt: "Implement progress bars for background tasks",
    state: "working",
    createdBy: { kind: "user" },
    createdAt: now - 30_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

describe("task progress pure calculation", () => {
  test("emits indeterminate mode with real activity count and no fake percent before checklist exists", () => {
    const now = 1_700_000_050_000;
    const task = makeBaseTask();
    const { progress } = computeTaskProgress({
      task,
      liveState: "running",
      steps: [],
      stepActivityCount: 3,
      activityCount: 3,
      activeDetail: "Running command…",
      startedAt: now - 20_000,
      updatedAt: now - 1_000,
    });

    expect(progress.mode).toBe("indeterminate");
    expect(progress.percent).toBeUndefined();
    expect(progress.completedSteps).toBe(0);
    expect(progress.totalSteps).toBe(0);
    expect(progress.activityCount).toBe(3);
    expect(progress.activeDetail).toBe("Running command…");
    expect(progress.liveState).toBe("running");
    expect(progress.steps).toBeUndefined();
  });

  test("computes smooth granular determinate sub-progress inside in_progress step without crossing next milestone", () => {
    const now = 1_700_000_050_000;
    const task = makeBaseTask();
    const steps: TaskProgressStep[] = [
      { label: "Inspect codebase", status: "done" },
      { label: "Implement backend", status: "in_progress" },
      { label: "Implement UI", status: "pending" },
      { label: "Run tests", status: "pending" },
    ];

    const percents: number[] = [];
    let prev:
      | { percent?: number; structureKey?: string; completedSteps?: number }
      | undefined;
    for (const stepActivityCount of [0, 1, 2, 4, 8, 25]) {
      const res = computeTaskProgress({
        task,
        liveState: "running",
        steps,
        stepActivityCount,
        activityCount: 5 + stepActivityCount,
        activeDetail: "Editing files…",
        previous: prev,
        startedAt: now - 25_000,
        updatedAt: now,
      });
      expect(res.progress.mode).toBe("determinate");
      expect(res.progress.completedSteps).toBe(1);
      expect(res.progress.totalSteps).toBe(4);
      expect(res.progress.currentStepLabel).toBe("Implement backend");
      expect(res.progress.percent).toBeDefined();
      const pct = res.progress.percent as number;
      // Completed 1/4 = 25%; next milestone is 50%; sub-progress stays strictly in [26, 49].
      expect(pct).toBeGreaterThanOrEqual(26);
      expect(pct).toBeLessThan(50);
      percents.push(pct);
      prev = {
        percent: pct,
        structureKey: res.structureKey,
        completedSteps: res.progress.completedSteps,
      };
    }

    // Strictly non-decreasing and clearly progresses as tool calls accumulate
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i] as number).toBeGreaterThanOrEqual(
        percents[i - 1] as number,
      );
    }
    expect(percents.at(-1) as number).toBeGreaterThan(percents[0] as number);
  });

  test("clamps monotonically on same plan, and recalculates cleanly when checklist is re-planned", () => {
    const now = 1_700_000_060_000;
    const task = makeBaseTask();
    const planA: TaskProgressStep[] = [
      { label: "Step 1", status: "done" },
      { label: "Step 2", status: "in_progress" },
    ];

    const first = computeTaskProgress({
      task,
      liveState: "running",
      steps: planA,
      stepActivityCount: 10,
      activityCount: 10,
      startedAt: now - 20_000,
      updatedAt: now - 2_000,
    });
    expect(first.progress.percent).toBeGreaterThan(75);

    // Same plan structure with lower stepActivityCount stays monotonic
    const samePlan = computeTaskProgress({
      task,
      liveState: "running",
      steps: planA,
      stepActivityCount: 0,
      activityCount: 10,
      previous: {
        percent: first.progress.percent,
        structureKey: first.structureKey,
        completedSteps: first.progress.completedSteps,
      },
      startedAt: now - 20_000,
      updatedAt: now - 1_000,
    });
    expect(samePlan.progress.percent).toBe(first.progress.percent);

    // Re-plan: 3 new steps added -> 1/5 done should recalculate cleanly (around ~22%, NOT clamped at 80%+)
    const planB: TaskProgressStep[] = [
      { label: "Step 1", status: "done" },
      { label: "Step 2", status: "in_progress" },
      { label: "Step 3", status: "pending" },
      { label: "Step 4", status: "pending" },
      { label: "Step 5", status: "pending" },
    ];
    const replanned = computeTaskProgress({
      task,
      liveState: "running",
      steps: planB,
      stepActivityCount: 0,
      activityCount: 10,
      previous: {
        percent: first.progress.percent,
        structureKey: first.structureKey,
        completedSteps: first.progress.completedSteps,
      },
      startedAt: now - 20_000,
      updatedAt: now,
    });
    expect(replanned.progress.totalSteps).toBe(5);
    expect(replanned.progress.percent).toBeLessThan(30);
    expect(replanned.progress.percent).toBeGreaterThanOrEqual(20);
  });

  test("caps working all-done checklist at 99% and snaps to 100% only on completed state", () => {
    const now = 1_700_000_070_000;
    const task = makeBaseTask();
    const allDone: TaskProgressStep[] = [
      { label: "A", status: "done" },
      { label: "B", status: "done" },
    ];

    const wrappingUp = computeTaskProgress({
      task,
      liveState: "running",
      steps: allDone,
      stepActivityCount: 2,
      activityCount: 6,
      startedAt: now - 10_000,
      updatedAt: now - 1_000,
    });
    expect(wrappingUp.progress.percent).toBe(99);

    const completed = computeTaskProgress({
      task: { ...task, state: "settled" },
      liveState: "completed",
      steps: allDone,
      stepActivityCount: 2,
      activityCount: 6,
      startedAt: now - 10_000,
      updatedAt: now,
    });
    expect(completed.progress.mode).toBe("determinate");
    expect(completed.progress.percent).toBe(100);
    expect(completed.progress.liveState).toBe("completed");

    // Failed/not_completed/cancelled never falsely claim 100%
    for (const terminal of ["failed", "not_completed", "cancelled"] as const) {
      const stopped = computeTaskProgress({
        task: { ...task, state: "settled" },
        liveState: terminal,
        steps: allDone,
        stepActivityCount: 0,
        activityCount: 6,
        startedAt: now - 10_000,
        updatedAt: now,
      });
      expect(stopped.progress.percent).toBe(99);

      const stoppedNoPlan = computeTaskProgress({
        task: { ...task, state: "settled" },
        liveState: terminal,
        steps: [],
        stepActivityCount: 0,
        activityCount: 2,
        startedAt: now - 10_000,
        updatedAt: now,
      });
      expect(stoppedNoPlan.progress.mode).toBe("indeterminate");
      expect(stoppedNoPlan.progress.percent).toBeUndefined();
    }
  });

  test("sanitizes hostile text and humanizes tools without leaking secrets or paths", () => {
    const dirty = "Step\u202E 1\n\t\x00with control\u200B chars";
    expect(sanitizeProgressText(dirty)).toBe("Step 1 with control chars");
    expect(humanizeToolActivity("mcp_hub_shell")).toBe("Running command…");
    expect(humanizeToolActivity("files_edit")).toBe("Editing files…");
    expect(humanizeToolActivity("vault_run")).toBe(
      "Running authenticated step…",
    );
    expect(humanizeToolActivity("custom_deploy_tool")).toBe(
      "Running custom deploy tool…",
    );
    // Reject unsafe runtime_other tool names with spaces/paths/commands
    expect(humanizeToolActivity("rm -rf /tmp/secret")).toBe("Working…");
    // Surrogate-pair safe truncation (never leaves a dangling high surrogate)
    const emojiStr = "🚀".repeat(10);
    const truncatedEmoji = sanitizeProgressText(emojiStr, 6);
    expect(truncatedEmoji.endsWith("…")).toBe(true);
    const beforeEllipsis = truncatedEmoji.charCodeAt(truncatedEmoji.length - 2);
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);
    // Secret-free approval & person waiting copy
    expect(describeApprovalWaitingDetail(["shell"])).toBe(
      "Needs your approval to run a command",
    );
    expect(describeApprovalWaitingDetail(["shell", "files_edit"])).toBe(
      "Needs your approval (2 pending)",
    );
    expect(describePersonWaitingDetail(["secret_request"])).toBe(
      "Waiting for secret input",
    );
    // Completed with incomplete checklist omits misleading step ratio in tag
    expect(
      formatTaskProgressTag({
        mode: "determinate",
        percent: 100,
        completedSteps: 1,
        totalSteps: 3,
        liveState: "completed",
        startedAt: 1000,
        updatedAt: 2000,
      }),
    ).toBe("100%");

    const extractedTodo = extractStepsFromToolCall("mcp_hub_todo", {
      action: "write",
      items: [
        { content: "Read config", status: "done" },
        { content: "Apply patch", status: "in_progress" },
      ],
    });
    expect(extractedTodo).toEqual([
      { label: "Read config", status: "done" },
      { label: "Apply patch", status: "in_progress" },
    ]);

    const extractedNative = extractStepsFromToolCall("runtime_other", {
      name: "TodoWrite",
      args: {
        todos: [
          { content: "Inspect logs", status: "completed" },
          { content: "Fix bug", status: "in_progress" },
        ],
      },
    });
    expect(extractedNative).toEqual([
      { label: "Inspect logs", status: "done" },
      { label: "Fix bug", status: "in_progress" },
    ]);

    expect(
      formatTaskProgressTag({
        mode: "determinate",
        percent: 42,
        completedSteps: 2,
        totalSteps: 5,
        liveState: "running",
        startedAt: 1000,
        updatedAt: 2000,
      }),
    ).toBe("42% (2/5)");
  });

  test("tracker enforces bounded LRU size and hydrates checklists from trace steps", () => {
    const tracker = new TaskProgressTracker(16);
    for (let i = 0; i < 20; i++) {
      tracker.recordChecklist(
        `tsk_${String(i).padStart(8, "0")}` as TaskId,
        [{ content: `Step ${i}`, status: "in_progress" }],
        1000 + i,
      );
    }
    expect(tracker.get("tsk_00000000" as TaskId)).toBeUndefined();
    expect(tracker.get("tsk_00000019" as TaskId)?.steps[0]?.label).toBe(
      "Step 19",
    );

    const hydrated = tracker.hydrateFromTraceSteps(
      "tsk_hydrated1" as TaskId,
      [
        {
          id: "stp_1",
          index: 0,
          kind: "tool_call",
          startedAt: 1000,
          endedAt: 1100,
          data: {
            callId: "cll_1",
            tool: "todo",
            args: {
              action: "write",
              items: [
                { content: "Phase 1", status: "done" },
                { content: "Phase 2", status: "in_progress" },
              ],
            },
          },
        },
        {
          id: "stp_2",
          index: 1,
          kind: "tool_call",
          startedAt: 1200,
          endedAt: undefined,
          data: {
            callId: "cll_2",
            tool: "shell",
            args: { command: "secret-cmd" },
          },
        },
      ],
      900,
    );
    expect(hydrated.steps).toEqual([
      { label: "Phase 1", status: "done" },
      { label: "Phase 2", status: "in_progress" },
    ]);
    expect(hydrated.activityCount).toBe(1);
    expect(hydrated.activeDetail).toBe("Running command…");
    expect(hydrated.activeDetail).not.toContain("secret-cmd");
  });
});

describe("task progress live integration (service + todo + events + restart hydration)", () => {
  function setup() {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const advance = (ms: number) => {
      clock += ms;
    };

    const storage = memoryStorage();
    const db = storage.db;
    const logger = silentLogger;
    const emitted: Event[] = [];
    const stream = createEventStream({
      storage,
      logger,
      now,
      onEvents: (_userId, events) => {
        emitted.push(...events);
      },
    });

    const userId = newId("user");
    storage.users.create({
      id: userId,
      displayName: "Owner",
      role: "owner",
      createdAt: clock,
    });
    const bot = storage.bots.create(userId, {
      id: newId("bot"),
      name: "Coder",
      avatar: "pixel:coder",
      instructions: "Help",
      tools: ["todo", "shell"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: clock,
      updatedAt: clock,
    });

    const activeConvs = new Set<ConversationId>();
    let lastCreatedRun: Run | undefined;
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
        isOwner: (u) => u === userId,
        send: async (u, params) => {
          const conversationId = params.conversationId as ConversationId;
          const runId = newId("run");
          const msgId = newId("message");
          const run = storage.runs.create(u, {
            id: runId,
            botId: bot.id,
            conversationId,
            trigger: "task",
            status: "running",
            startedAt: now(),
          });
          lastCreatedRun = run;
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
      userId,
      bot,
      emitted,
      activeConvs,
      getLastRun: () => lastCreatedRun,
      now,
      advance,
      makeService,
    };
  }

  test("tracks full lifecycle: indeterminate -> todo determinate -> tool micro-activity -> approval -> stall -> completed + restart hydration", async () => {
    const env = setup();
    const service = env.makeService();
    const todo = todoTool({
      onWrite: ({ userId, conversationId, items }) =>
        service.onTodoWrite(userId, conversationId, items),
    });

    const task = await service.createTask(
      env.userId,
      { kind: "user" },
      { botId: env.bot.id, title: "Ship progress bars", prompt: "Build them" },
    );
    const run = env.getLastRun() as Run;
    const runId = run.id;

    // 1. run.started -> indeterminate live progress
    service.onRunEvent({ type: "run.started", data: { run } });
    let current = service.getTask(env.userId, { kind: "user" }, task.id);
    expect(current.progress?.mode).toBe("indeterminate");
    expect(current.progress?.percent).toBeUndefined();
    expect(current.progress?.liveState).toBe("running");

    // 2. Tool activity before checklist increments activityCount and sets friendly detail
    env.advance(2_000);
    const step1: TraceStep = {
      id: newId("traceStep"),
      runId,
      userId: env.userId,
      conversationId: task.conversationId,
      index: 0,
      kind: "tool_call",
      callId: newId("toolCall"),
      tool: "files_read",
      args: { path: "/secret/path" },
      risk: "read",
      startedAt: env.now(),
    };
    env.storage.traceSteps.put(env.userId, step1);
    service.onTraceStep(step1);

    current = service.getTask(env.userId, { kind: "user" }, task.id);
    expect(current.progress?.mode).toBe("indeterminate");
    expect(current.progress?.activityCount).toBe(1);
    expect(current.progress?.activeDetail).toBe("Reading files…");

    // 3. Bot calls todo -> transitions smoothly to determinate 0-99% + emits task.updated
    env.advance(2_000);
    const todoArgs = {
      action: "write" as const,
      items: [
        { content: "Inspect code", status: "done" as const },
        { content: "Build UI", status: "in_progress" as const },
        { content: "Run tests", status: "pending" as const },
        { content: "Merge", status: "pending" as const },
      ],
    };
    // Persist tool_call in trace_steps (as AgentLoop does) so restart hydration can read it too
    env.storage.traceSteps.put(env.userId, {
      id: newId("traceStep"),
      runId,
      conversationId: task.conversationId,
      index: 1,
      kind: "tool_call",
      callId: newId("toolCall"),
      tool: "todo",
      args: todoArgs,
      risk: "read",
      startedAt: env.now(),
      endedAt: env.now(),
    });
    const todoRes = await todo.run(todoArgs, {
      userId: env.userId,
      bot: env.bot,
      conversationId: task.conversationId,
      runId,
      tainted: false,
      signal: new AbortController().signal,
    });
    expect(todoRes.status).toBe("ok");

    current = service.getTask(env.userId, { kind: "user" }, task.id);
    expect(current.progress?.mode).toBe("determinate");
    expect(current.progress?.completedSteps).toBe(1);
    expect(current.progress?.totalSteps).toBe(4);
    expect(current.progress?.currentStepLabel).toBe("Build UI");
    expect(current.progress?.percent).toBeGreaterThanOrEqual(26);
    expect(current.progress?.percent).toBeLessThan(50);

    // Every emitted task.updated validates against the protocol Event schema
    const taskEvents = env.emitted.filter((e) => e.type === "task.updated");
    expect(taskEvents.length).toBeGreaterThanOrEqual(2);
    for (const ev of taskEvents) {
      expect(Event.safeParse(ev).success).toBe(true);
      if (ev.type === "task.updated") {
        expect(Task.safeParse(ev.data.task).success).toBe(true);
      }
    }

    // 4. Inspect & task_list expose structured progress & progress tag
    const inspected = service.inspectTask(
      env.userId,
      { kind: "user" },
      task.id,
    );
    expect(inspected.progress?.mode).toBe("determinate");
    expect(inspected.progress?.totalSteps).toBe(4);
    const summaries = service.listTaskSummaries(env.userId, { kind: "user" });
    const firstSummary = summaries[0];
    expect(firstSummary).toBeDefined();
    if (!firstSummary) throw new Error("expected first task summary");
    const line = formatTaskListLine(
      firstSummary.task,
      firstSummary.summary,
      new Map([[env.bot.id, env.bot.name]]),
    );
    expect(line).toContain("progress:");
    expect(line).toContain("(1/4)");

    // 5. Cold Hub restart: brand-new service instance hydrates checklist even if run.started fires first
    const restartedService = env.makeService();
    restartedService.onRunEvent({ type: "run.started", data: { run } });
    const hydratedTask = restartedService.getTask(
      env.userId,
      { kind: "user" },
      task.id,
    );
    expect(hydratedTask.progress?.mode).toBe("determinate");
    expect(hydratedTask.progress?.completedSteps).toBe(1);
    expect(hydratedTask.progress?.totalSteps).toBe(4);
    expect(hydratedTask.progress?.currentStepLabel).toBe("Build UI");

    // 5a. Flood protection: rapid todo writes within IMMEDIATE_FLOOR_MS are throttled
    env.advance(TASK_PROGRESS_IMMEDIATE_FLOOR_MS + 100);
    const beforeFlood = env.emitted.length;
    service.onTodoWrite(env.userId, task.conversationId, [
      { content: "Inspect code", status: "done" },
      { content: "Build UI", status: "done" },
      { content: "Run tests", status: "in_progress" },
      { content: "Merge", status: "pending" },
    ]);
    env.advance(Math.floor(TASK_PROGRESS_IMMEDIATE_FLOOR_MS / 2));
    service.onTodoWrite(env.userId, task.conversationId, [
      { content: "Inspect code", status: "done" },
      { content: "Build UI", status: "done" },
      { content: "Run tests", status: "done" },
      { content: "Merge", status: "in_progress" },
    ]);
    const floodEvents = env.emitted
      .slice(beforeFlood)
      .filter((e) => e.type === "task.updated");
    expect(floodEvents.length).toBe(1);

    // 5b. Pending approval hint flips liveState immediately to waiting_approval WITHOUT leaking raw shell command
    env.advance(1_000);
    const approvalId = newId("approval");
    const approvalCallId = newId("toolCall");
    env.storage.approvals.create(env.userId, {
      id: approvalId,
      conversationId: task.conversationId,
      runId,
      callId: approvalCallId,
      tool: "shell",
      args: { command: "SECRET_TOKEN=xyz deploy.sh" },
      argsHash: `sha256:${"ab".repeat(32)}`,
      risk: "exec",
      summary: "Run SECRET_TOKEN=xyz deploy.sh",
      reason: "policy",
      status: "pending",
      createdAt: env.now(),
      expiresAt: env.now() + 300_000,
    });
    const beforeApprovalIdx = env.emitted.length;
    service.onTaskStateHint({
      type: "approval.requested",
      data: {
        approval: {
          id: approvalId,
          userId: env.userId,
          conversationId: task.conversationId,
          runId,
          callId: approvalCallId,
          tool: "shell",
          args: { command: "SECRET_TOKEN=xyz deploy.sh" },
          argsHash: `sha256:${"ab".repeat(32)}`,
          risk: "exec",
          summary: "Run SECRET_TOKEN=xyz deploy.sh",
          reason: "policy",
          status: "pending",
          createdAt: env.now(),
          expiresAt: env.now() + 300_000,
        },
      },
    });
    const approvalEv = env.emitted
      .slice(beforeApprovalIdx)
      .find((e) => e.type === "task.updated");
    expect(approvalEv?.type).toBe("task.updated");
    if (approvalEv?.type === "task.updated") {
      expect(approvalEv.data.task.progress?.liveState).toBe("waiting_approval");
      expect(approvalEv.data.task.progress?.activeDetail).toBe(
        "Needs your approval to run a command",
      );
      expect(approvalEv.data.task.progress?.activeDetail).not.toContain(
        "SECRET_TOKEN",
      );
    }
    env.storage.approvals.resolve(env.userId, approvalId, {
      status: "approved",
      decidedAt: env.now() + 500,
    });
    service.onTaskStateHint({
      type: "approval.resolved",
      data: {
        approval: {
          id: approvalId,
          userId: env.userId,
          conversationId: task.conversationId,
          runId,
          callId: approvalCallId,
          tool: "shell",
          args: { command: "SECRET_TOKEN=xyz deploy.sh" },
          argsHash: `sha256:${"ab".repeat(32)}`,
          risk: "exec",
          summary: "Run SECRET_TOKEN=xyz deploy.sh",
          reason: "policy",
          status: "approved",
          createdAt: env.now(),
          expiresAt: env.now() + 300_000,
          decidedAt: env.now() + 500,
        },
      },
    });
    expect(
      service.getTask(env.userId, { kind: "user" }, task.id).progress
        ?.liveState,
    ).toBe("running");

    // 6. Stall detection via tick() still emits stalled: true even if getTask() read it first
    env.advance(150_000);
    expect(
      service.getTask(env.userId, { kind: "user" }, task.id).progress?.stalled,
    ).toBe(true);
    const beforeTickCount = env.emitted.length;
    service.tick();
    const stalledEvents = env.emitted
      .slice(beforeTickCount)
      .filter((e) => e.type === "task.updated");
    expect(stalledEvents.length).toBeGreaterThanOrEqual(1);
    const lastStalled = stalledEvents.at(-1);
    if (lastStalled?.type === "task.updated") {
      expect(lastStalled.data.task.progress?.liveState).toBe("stalled");
      expect(lastStalled.data.task.progress?.stalled).toBe(true);
    }

    // 7. Run succeeds & auto-settles -> crisp 100% completed
    env.advance(2_000);
    const finishedRun: Run = {
      ...run,
      status: "succeeded",
      finishedAt: env.now(),
    };
    env.storage.runs.update(env.userId, runId, {
      status: "succeeded",
      finishedAt: env.now(),
    });
    env.activeConvs.delete(task.conversationId);
    service.onRunEvent({ type: "run.finished", data: { run: finishedRun } });

    const finalTask = service.getTask(env.userId, { kind: "user" }, task.id);
    expect(finalTask.state).toBe("settled");
    expect(finalTask.progress?.mode).toBe("determinate");
    expect(finalTask.progress?.percent).toBe(100);
    expect(finalTask.progress?.liveState).toBe("completed");
  });
});
