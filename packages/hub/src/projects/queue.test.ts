import { afterEach, describe, expect, test } from "bun:test";
import {
  type ConversationId,
  ErrorCode,
  newId,
  RpcError,
  type Run,
  type RunId,
  type TaskId,
  type TaskLane,
  type TrustSource,
} from "@bokybot/protocol";
import fc from "fast-check";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/event-stream.ts";
import {
  canLaneStart,
  classifyTaskLane,
  compareQueuedTasks,
  computeLaneCaps,
  createActiveSlotCounts,
  DEFAULT_MAX_CONCURRENT_TASKS,
  effectiveQueuePriority,
  MAX_CONCURRENT_TASKS_LIMIT,
  pickNextDispatchable,
  type QueuedRankable,
  queuePositions,
  rankQueuedTasks,
  recordActiveLane,
  resolveMaxConcurrentTasks,
} from "./queue.ts";
import { createProjectService, type ProjectService } from "./service.ts";

const must = <T>(v: T | null | undefined, label: string): T => {
  if (v === null || v === undefined) throw new Error(`Missing ${label}`);
  return v;
};

describe("Hub-wide task queue scheduler (pure)", () => {
  test("resolveMaxConcurrentTasks handles defaults, env, and clamping", () => {
    expect(resolveMaxConcurrentTasks(undefined, {})).toBe(
      DEFAULT_MAX_CONCURRENT_TASKS,
    );
    expect(
      resolveMaxConcurrentTasks(undefined, { BOKY_MAX_CONCURRENT_TASKS: "12" }),
    ).toBe(12);
    expect(
      resolveMaxConcurrentTasks(undefined, {
        BOKY_MAX_CONCURRENT_TASKS: "999",
      }),
    ).toBe(MAX_CONCURRENT_TASKS_LIMIT);
    expect(
      resolveMaxConcurrentTasks(undefined, { BOKY_MAX_CONCURRENT_TASKS: "0" }),
    ).toBe(DEFAULT_MAX_CONCURRENT_TASKS);
    expect(
      resolveMaxConcurrentTasks(undefined, {
        BOKY_MAX_CONCURRENT_TASKS: "nope",
      }),
    ).toBe(DEFAULT_MAX_CONCURRENT_TASKS);
    expect(
      resolveMaxConcurrentTasks(5, { BOKY_MAX_CONCURRENT_TASKS: "12" }),
    ).toBe(5);
  });

  test("computeLaneCaps reserves coordinator and fast-lane slots and caps long-horizon work below worker budget", () => {
    expect(computeLaneCaps(8)).toEqual({
      maxConcurrent: 8,
      coordinatorReserve: 1,
      maxWorkers: 7,
      maxNonQuick: 6,
      maxLong: 3,
      quickReserve: 1,
    });
    expect(computeLaneCaps(5)).toEqual({
      maxConcurrent: 5,
      coordinatorReserve: 1,
      maxWorkers: 4,
      maxNonQuick: 3,
      maxLong: 2,
      quickReserve: 1,
    });
    expect(computeLaneCaps(4)).toEqual({
      maxConcurrent: 4,
      coordinatorReserve: 1,
      maxWorkers: 3,
      maxNonQuick: 2,
      maxLong: 1,
      quickReserve: 1,
    });
    expect(computeLaneCaps(3)).toEqual({
      maxConcurrent: 3,
      coordinatorReserve: 1,
      maxWorkers: 2,
      maxNonQuick: 2,
      maxLong: 1,
      quickReserve: 0,
    });
    expect(computeLaneCaps(2)).toEqual({
      maxConcurrent: 2,
      coordinatorReserve: 1,
      maxWorkers: 1,
      maxNonQuick: 1,
      maxLong: 1,
      quickReserve: 0,
    });
    expect(computeLaneCaps(1)).toEqual({
      maxConcurrent: 1,
      coordinatorReserve: 0,
      maxWorkers: 1,
      maxNonQuick: 1,
      maxLong: 1,
      quickReserve: 0,
    });
    expect(computeLaneCaps(8, { maxLong: 3, quickReserve: 3 })).toEqual({
      maxConcurrent: 8,
      coordinatorReserve: 1,
      maxWorkers: 7,
      maxNonQuick: 4,
      maxLong: 3,
      quickReserve: 3,
    });
  });

  test("classifyTaskLane auto-detects quick wins vs long-horizon jobs vs normal", () => {
    expect(
      classifyTaskLane({
        title: "Check server healthz",
        prompt: "Verify /healthz returns 200 on Hilda.",
      }),
    ).toBe("quick");
    expect(
      classifyTaskLane({
        title: "Sign in to LinkedIn",
        prompt: "Log in using the saved vault login.",
      }),
    ).toBe("quick");
    expect(
      classifyTaskLane({
        title: "Quick git merge",
        prompt: "Merge feat/small-fix into main and push.",
      }),
    ).toBe("quick");

    expect(
      classifyTaskLane({
        title: "BokyDo 50% size & speed overhaul with council",
        prompt: "Run a multi-model overhaul.",
      }),
    ).toBe("long");
    expect(
      classifyTaskLane({
        title: "Benchmark Hermes vs BokyBot",
        prompt: "Run full benchmark on Yankee.",
      }),
    ).toBe("long");
    expect(
      classifyTaskLane({
        title: "Build, dual-review, merge & deploy Per-Bot Gateways",
        prompt: "Implement feature and deploy live.",
      }),
    ).toBe("long");
    expect(
      classifyTaskLane({
        title: "Huge spec",
        prompt: "Detailed requirement. ".repeat(100),
      }),
    ).toBe("long");

    expect(
      classifyTaskLane({
        title: "Fix bot card opening latest chat",
        prompt:
          "Investigate why clicking a bot card opens an older thread instead of the latest active chat.",
      }),
    ).toBe("normal");
  });

  test("canLaneStart enforces global cap, coordinator reserve, quick reserve, and long cap", () => {
    const caps = computeLaneCaps(8); // coordinatorReserve=1, maxWorkers=7, maxNonQuick=6, maxLong=3, quickReserve=1
    // 3 long workers active -> 4th long worker blocked, normal & quick workers allowed
    expect(
      canLaneStart(
        "long",
        { total: 3, workers: 3, coordinators: 0, nonQuick: 3, long: 3 },
        caps,
        false,
      ),
    ).toBe(false);
    expect(
      canLaneStart(
        "normal",
        { total: 3, workers: 3, coordinators: 0, nonQuick: 3, long: 3 },
        caps,
        false,
      ),
    ).toBe(true);
    expect(
      canLaneStart(
        "quick",
        { total: 3, workers: 3, coordinators: 0, nonQuick: 3, long: 3 },
        caps,
        false,
      ),
    ).toBe(true);

    // 6 non-quick workers active -> normal & long workers blocked, quick gets reserved fast-lane slot
    expect(
      canLaneStart(
        "normal",
        { total: 6, workers: 6, coordinators: 0, nonQuick: 6, long: 3 },
        caps,
        false,
      ),
    ).toBe(false);
    expect(
      canLaneStart(
        "quick",
        { total: 6, workers: 6, coordinators: 0, nonQuick: 6, long: 3 },
        caps,
        false,
      ),
    ).toBe(true);
    // 7 workers active (=== maxWorkers) -> ALL workers blocked, but waking coordinator starts in reserved slot!
    expect(
      canLaneStart(
        "quick",
        { total: 7, workers: 7, coordinators: 0, nonQuick: 6, long: 3 },
        caps,
        false,
      ),
    ).toBe(false);
    expect(
      canLaneStart(
        "long",
        { total: 7, workers: 7, coordinators: 0, nonQuick: 6, long: 3 },
        caps,
        true,
      ),
    ).toBe(true);
    expect(
      canLaneStart(
        "quick",
        { total: 8, workers: 7, coordinators: 1, nonQuick: 6, long: 3 },
        caps,
        true,
      ),
    ).toBe(false);

    // maxConcurrent === 1 sets coordinatorReserve === 0 so 1 worker can still run.
    const singleCaps = computeLaneCaps(1);
    expect(singleCaps.coordinatorReserve).toBe(0);
    expect(singleCaps.maxWorkers).toBe(1);
    expect(
      canLaneStart("long", createActiveSlotCounts(), singleCaps, false),
    ).toBe(true);

    // recordActiveLane tracks coordinators separately so they never consume worker nonQuick/long quotas.
    const counts = createActiveSlotCounts();
    recordActiveLane(counts, "long", true);
    expect(counts).toEqual({
      total: 1,
      workers: 0,
      coordinators: 1,
      nonQuick: 0,
      long: 0,
    });
    const caps4 = computeLaneCaps(4); // maxWorkers=3, maxNonQuick=2, maxLong=1
    expect(canLaneStart("long", counts, caps4, false)).toBe(true);
    recordActiveLane(counts, "long", false);
    expect(counts).toEqual({
      total: 2,
      workers: 1,
      coordinators: 1,
      nonQuick: 1,
      long: 1,
    });
  });

  test("compareQueuedTasks satisfies irreflexivity, antisymmetry, and transitivity (fast-check property)", () => {
    const laneArb = fc.constantFrom<TaskLane>("quick", "normal", "long");
    const rankableArb = fc.record<QueuedRankable>({
      id: fc.string({ minLength: 1, maxLength: 12 }).map((s) => s as TaskId),
      lane: laneArb,
      isCoordinator: fc.boolean(),
      queuedAt: fc.integer({ min: 0, max: 1_000_000_000 }),
      createdAt: fc.integer({ min: 0, max: 1_000_000_000 }),
    });

    fc.assert(
      fc.property(
        rankableArb,
        rankableArb,
        rankableArb,
        fc.integer({ min: 0, max: 2_000_000_000 }),
        fc.integer({ min: 1, max: 300_000 }),
        (a, b, c, now, step) => {
          expect(compareQueuedTasks(a, a, now, step)).toBe(0);
          const ab = Math.sign(compareQueuedTasks(a, b, now, step));
          const ba = Math.sign(compareQueuedTasks(b, a, now, step));
          expect(ab).toBe(ba === 0 ? 0 : -ba);
          const bc = Math.sign(compareQueuedTasks(b, c, now, step));
          const ac = Math.sign(compareQueuedTasks(a, c, now, step));
          if (ab <= 0 && bc <= 0) {
            expect(ac).toBeLessThanOrEqual(0);
          }
          if (ab >= 0 && bc >= 0) {
            expect(ac).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  test("fair aging prevents starvation while letting quick wins overtake fresh long jobs", () => {
    const mk = (
      id: string,
      lane: TaskLane,
      queuedAt: number,
      isCoordinator = false,
    ): QueuedRankable => ({
      id: id as TaskId,
      lane,
      isCoordinator,
      queuedAt,
      createdAt: queuedAt,
    });
    const longOld = mk("tsk_01long00000000000000000001", "long", T0);
    const normalMid = mk(
      "tsk_01norm00000000000000000002",
      "normal",
      T0 + 1_000,
    );
    const quickNew = mk("tsk_01quik00000000000000000003", "quick", T0 + 2_000);

    // Fresh arrival: quick -> normal -> long
    expect(
      rankQueuedTasks([longOld, normalMid, quickNew], T0 + 2_000).map(
        (t) => t.id,
      ),
    ).toEqual([quickNew.id, normalMid.id, longOld.id]);

    // After 5m01s, normalMid ages past a brand-new quick task!
    const quickFresh = mk(
      "tsk_01quik00000000000000000004",
      "quick",
      T0 + 302_000,
    );
    expect(effectiveQueuePriority(normalMid, T0 + 302_000)).toBeGreaterThan(
      effectiveQueuePriority(quickFresh, T0 + 302_000),
    );
    expect(
      rankQueuedTasks([longOld, normalMid, quickFresh], T0 + 302_000)[0]?.id,
    ).toBe(normalMid.id);

    // After 10m01s, longOld ages past a brand-new quick task and wins when a long slot is eligible!
    const quickLater = mk(
      "tsk_01quik00000000000000000005",
      "quick",
      T0 + 601_000,
    );
    const caps = computeLaneCaps(5); // maxWorkers=4, maxLong=2
    expect(
      pickNextDispatchable(
        [longOld, quickLater],
        { total: 1, workers: 1, coordinators: 0, nonQuick: 1, long: 1 },
        caps,
        T0 + 601_000,
      )?.id,
    ).toBe(longOld.id);

    // Even when aged, if long slots are already at maxLong, quick still takes the available fast-lane slot!
    expect(
      pickNextDispatchable(
        [longOld, quickLater],
        { total: 2, workers: 2, coordinators: 0, nonQuick: 2, long: 2 },
        caps,
        T0 + 601_000,
      )?.id,
    ).toBe(quickLater.id);

    const pos = queuePositions([longOld, normalMid, quickNew], T0 + 2_000);
    expect(pos.get(quickNew.id)).toBe(1);
    expect(pos.get(normalMid.id)).toBe(2);
    expect(pos.get(longOld.id)).toBe(3);
  });
});

describe("Hub-wide durable task queue integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function setupQueueHarness(opts?: {
    maxConcurrentTasks?: number;
    maxLongTasks?: number;
    quickReserveSlots?: number;
    queueAgingStepMs?: number;
    sendError?: () => Error | null;
  }) {
    let nowMs = T0 + 1_000;
    const storage = memoryStorage(() => nowMs);
    const owner = seedTenant(storage, "Owner", "owner");
    const botB = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Chuck",
      avatar: "preset:worker",
      instructions: "Benchmarks.",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const botC = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Alfred",
      avatar: "preset:worker",
      instructions: "Quick errands.",
      allowedDevices: "all",
      createdAt: T0 + 11,
      updatedAt: T0 + 11,
    });
    const stream = createEventStream({ storage, logger: silentLogger });
    const activeConvs = new Set<ConversationId>();
    const resolvers = new Map<
      RunId,
      { convId: ConversationId; run: Run; resolve: (r: Run) => void }
    >();
    const startedOrder: Array<{
      taskId: TaskId;
      convId: ConversationId;
      prompt: string;
      origin?: RunOrigin | undefined;
    }> = [];
    let sendError = opts?.sendError;

    const boot = (): ProjectService => {
      const svc = createProjectService({
        db: storage.db,
        stream,
        bots: storage.bots,
        conversations: storage.conversations,
        messages: storage.messages,
        runs: storage.runs,
        runtimeSessions: storage.runtimeSessions,
        users: storage.users,
        runtimeSettings: storage.runtimeSettings,
        modelPresets: storage.modelPresets,
        runtimeAccounts: storage.runtimeAccounts,
        isOwner: (userId) => storage.users.get(userId)?.role === "owner",
        isFeatureEnabled: () => true,
        now: () => nowMs,
        maxConcurrentTasks: opts?.maxConcurrentTasks ?? 4,
        ...(opts?.maxLongTasks !== undefined
          ? { maxLongTasks: opts.maxLongTasks }
          : {}),
        ...(opts?.quickReserveSlots !== undefined
          ? { quickReserveSlots: opts.quickReserveSlots }
          : {}),
        ...(opts?.queueAgingStepMs !== undefined
          ? { queueAgingStepMs: opts.queueAgingStepMs }
          : {}),
        activeTaskConversations: () => activeConvs,
        hasActiveRun: (convId) => activeConvs.has(convId),
        stopConversation: (_userId, convId) => {
          if (!activeConvs.has(convId)) return 0;
          activeConvs.delete(convId);
          for (const [runId, entry] of resolvers) {
            if (entry.convId === convId) {
              resolvers.delete(runId);
              const cancelled: Run = {
                ...entry.run,
                status: "cancelled",
                finishedAt: nowMs,
              };
              storage.runs.update(owner.user.id, runId, {
                status: "cancelled",
                finishedAt: nowMs,
              });
              entry.resolve(cancelled);
            }
          }
          return 1;
        },
        send: async (userId, params: SendParams, origin?: RunOrigin) => {
          const maybeErr = sendError?.();
          if (maybeErr) throw maybeErr;
          const convId = must(params.conversationId, "conversationId");
          const runId = newId("run");
          const messageId = newId("message");
          const run = storage.runs.create(userId, {
            id: runId,
            botId:
              storage.conversations.get(userId, convId)?.botId ?? owner.bot.id,
            conversationId: convId,
            trigger: "task",
            status: "running",
            startedAt: nowMs,
          });
          activeConvs.add(convId);
          const taskId =
            origin && "task" in origin
              ? origin.task.taskId
              : must(
                  svc.getByConversation(userId, convId)?.id,
                  "taskId for conv",
                );
          startedOrder.push({ taskId, convId, prompt: params.text, origin });
          const done = new Promise<Run>((resolve) => {
            resolvers.set(runId, { convId, run, resolve });
          });
          return { conversationId: convId, messageId, runId, done };
        },
      });
      cleanups.push(() => svc.close());
      return svc;
    };

    const finishRun = async (
      svc: ProjectService,
      taskId: TaskId,
      status: "succeeded" | "failed" = "succeeded",
    ) => {
      const task = svc.getTask(owner.user.id, { kind: "user" }, taskId);
      const runId = must(task.lastRunId, `lastRunId for ${taskId}`);
      const entry = must(resolvers.get(runId), `resolver for ${runId}`);
      resolvers.delete(runId);
      activeConvs.delete(entry.convId);
      const finished: Run = {
        ...entry.run,
        status,
        finishedAt: nowMs,
      };
      storage.runs.update(owner.user.id, runId, {
        status,
        finishedAt: nowMs,
      });
      entry.resolve(finished);
      svc.onRunEvent({ type: "run.finished", data: { run: finished } });
      svc.onRunSettled(finished);
      await Bun.sleep(5);
    };

    return {
      storage,
      owner,
      botB,
      botC,
      activeConvs,
      startedOrder,
      boot,
      finishRun,
      setSendError: (fn: (() => Error | null) | undefined) => {
        sendError = fn;
      },
      now: () => nowMs,
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  test("enforces Hub-wide cap across multiple bots, queues overflow instead of failing, and lets quick wins overtake long jobs", async () => {
    // Hub-wide cap = 5 -> coordinatorReserve = 1, maxWorkers = 4, maxLong = 2, maxNonQuick = 3, quickReserve = 1
    const h = setupQueueHarness({ maxConcurrentTasks: 5 });
    const svc = h.boot();

    // Spawn 4 long-horizon tasks across 3 DIFFERENT bots
    const long1 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Long 1 (Terry)",
        prompt: "Run swarm overhaul 1",
        botId: h.owner.bot.id,
        lane: "long",
      },
    );
    const long2 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Long 2 (Chuck)",
        prompt: "Run benchmark 2",
        botId: h.botB.id,
        lane: "long",
      },
    );
    const long3 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Long 3 (Alfred)",
        prompt: "Run deep refactor 3",
        botId: h.botC.id,
        lane: "long",
      },
    );
    h.advance(10);
    const long4 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Long 4 (Terry)",
        prompt: "Run full build 4",
        botId: h.owner.bot.id,
        lane: "long",
      },
    );

    // Only 2 long tasks start; long3 & long4 cleanly QUEUE (never fail!)
    expect(long1.lastRunStatus).toBe("running");
    expect(long2.lastRunStatus).toBe("running");
    expect(long3.lastRunStatus).toBe("queued");
    expect(long3.queuedAt).toBeDefined();
    expect(long3.queuePosition).toBe(1);
    expect(long4.lastRunStatus).toBe("queued");
    expect(long4.queuedAt).toBeDefined();
    expect(long4.queuePosition).toBe(2);

    // Now spawn 2 quick-win tasks across different bots: BOTH start IMMEDIATELY, overtaking long3 & long4!
    const quick1 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Quick check 1",
        prompt: "Check Hilda /healthz",
        botId: h.botC.id,
        lane: "quick",
      },
    );
    const quick2 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Quick merge 2",
        prompt: "Merge hotfix PR",
        botId: h.botB.id,
        lane: "quick",
      },
    );
    expect(quick1.lastRunStatus).toBe("running");
    expect(quick1.queuedAt).toBeUndefined();
    expect(quick2.lastRunStatus).toBe("running");
    expect(quick2.queuedAt).toBeUndefined();
    expect(h.activeConvs.size).toBe(4);

    // All 4 Hub slots are now full; spawn a 3rd quick task -> queues at position #1 ahead of long3 & long4!
    const quick3 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Quick lookup 3",
        prompt: "Verify DNS record",
        botId: h.owner.bot.id,
        lane: "quick",
      },
    );
    expect(quick3.lastRunStatus).toBe("queued");
    expect(quick3.queuePosition).toBe(1);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, long3.id).queuePosition,
    ).toBe(2);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, long4.id).queuePosition,
    ).toBe(3);

    // Finish quick1 -> quick3 dispatches IMMEDIATELY ahead of long3/long4!
    await h.finishRun(svc, quick1.id);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, quick3.id).lastRunStatus,
    ).toBe("running");
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, quick3.id).queuedAt,
    ).toBeUndefined();

    // Finish long1 -> long3 automatically drains into the freed long slot!
    await h.finishRun(svc, long1.id);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, long3.id).lastRunStatus,
    ).toBe("running");
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, long4.id).queuePosition,
    ).toBe(1);
  });

  test("aging prevents starvation of older normal/long tasks when fresh quick tasks arrive", async () => {
    const h = setupQueueHarness({
      maxConcurrentTasks: 3,
      maxLongTasks: 1,
      quickReserveSlots: 0,
      queueAgingStepMs: 10_000,
    });
    const svc = h.boot();

    // Occupy both slots (1 normal, 1 normal)
    const run1 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Run 1",
        prompt: "Work 1",
        botId: h.owner.bot.id,
        lane: "normal",
      },
    );
    await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "Run 2", prompt: "Work 2", botId: h.botB.id, lane: "normal" },
    );

    // Queue a long task early
    const waitingLong = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Aged long task",
        prompt: "Long work",
        botId: h.botC.id,
        lane: "long",
      },
    );
    expect(waitingLong.queuedAt).toBeDefined();

    // Advance 11 aging steps (110s -> +110 priority, beating fresh quick's 100)
    h.advance(110_000);
    const freshQuick = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Fresh quick task",
        prompt: "Quick check",
        botId: h.owner.bot.id,
        lane: "quick",
      },
    );
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, waitingLong.id)
        .queuePosition,
    ).toBe(1);
    expect(freshQuick.queuePosition).toBe(2);

    // Free a slot -> aged long task dispatches first!
    await h.finishRun(svc, run1.id);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, waitingLong.id)
        .lastRunStatus,
    ).toBe("running");
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, freshQuick.id)
        .lastRunStatus,
    ).toBe("queued");
  });

  test("queued tasks survive Hub restart and drain in priority order with taint and originDeviceId preserved", async () => {
    const h = setupQueueHarness({ maxConcurrentTasks: 3, maxLongTasks: 1 });
    const svc1 = h.boot();

    const active1 = await svc1.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Active 1",
        prompt: "Work 1",
        botId: h.owner.bot.id,
        lane: "long",
      },
    );
    const active2 = await svc1.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "Active 2", prompt: "Work 2", botId: h.botB.id, lane: "quick" },
    );

    const taintSources: TrustSource[] = ["web"];
    const queuedLong = await svc1.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Queued long",
        prompt: "Heavy refactor",
        botId: h.botC.id,
        lane: "long",
      },
    );
    const queuedQuick = await svc1.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Queued quick",
        prompt: "Quick status check",
        botId: h.owner.bot.id,
        lane: "quick",
      },
      {
        originDeviceId: h.owner.device.id,
        tainted: true,
        taintSources,
      },
    );
    expect(queuedLong.queuedAt).toBeDefined();
    expect(queuedQuick.queuedAt).toBeDefined();

    // Simulate Hub restart: close first service and clear live active runs.
    await svc1.close();
    h.activeConvs.clear();
    // Mark the pre-restart running tasks settled so only our durably queued tasks drain on boot.
    h.storage.db
      .query(
        "UPDATE tasks SET state = 'settled', settled_at = ? WHERE id IN (?, ?)",
      )
      .run(h.now(), active1.id, active2.id);
    h.startedOrder.length = 0;

    // Boot a brand-new TaskService against the same SQLite DB and call start().
    const svc2 = h.boot();
    svc2.start();
    await Bun.sleep(10);

    // Quick task drained first, then long task; taint & originDeviceId preserved across restart!
    expect(h.startedOrder.map((s) => s.taskId)).toEqual([
      queuedQuick.id,
      queuedLong.id,
    ]);
    const quickOrigin = h.startedOrder[0]?.origin;
    expect(
      quickOrigin && "task" in quickOrigin ? quickOrigin.task : undefined,
    ).toMatchObject({
      taskId: queuedQuick.id,
      originDeviceId: h.owner.device.id,
      tainted: true,
      taintSources,
    });
    expect(
      svc2.getTask(h.owner.user.id, { kind: "user" }, queuedQuick.id)
        .lastRunStatus,
    ).toBe("running");
    expect(
      svc2.getTask(h.owner.user.id, { kind: "user" }, queuedLong.id)
        .lastRunStatus,
    ).toBe("running");
  });

  test("cancelTask and updateTask(settle) cleanly dequeue queued tasks and drain freed running slots", async () => {
    const h = setupQueueHarness({ maxConcurrentTasks: 1 });
    const svc = h.boot();

    const t1 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "T1", prompt: "Run 1", botId: h.owner.bot.id, lane: "normal" },
    );
    const t2 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "T2", prompt: "Run 2", botId: h.botB.id, lane: "normal" },
    );
    const t3 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "T3", prompt: "Run 3", botId: h.botC.id, lane: "normal" },
    );
    expect(t2.queuedAt).toBeDefined();
    expect(t3.queuedAt).toBeDefined();

    // Cancel queued t2 -> cleanly settled, cancelledQueued: true, t3 moves to #1
    const cancelQ = svc.cancelTask(h.owner.user.id, { kind: "user" }, t2.id);
    expect(cancelQ.task.state).toBe("settled");
    expect(cancelQ.task.queuedAt).toBeUndefined();
    expect(cancelQ.task.lastRunStatus).toBe("cancelled");
    expect(cancelQ.cancelledQueued).toBe(true);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, t3.id).queuePosition,
    ).toBe(1);

    // Cancel running t1 -> frees slot and immediately drains t3 (NOT cancelled t2!)
    svc.cancelTask(h.owner.user.id, { kind: "user" }, t1.id);
    await Bun.sleep(10);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, t3.id).lastRunStatus,
    ).toBe("running");
    expect(svc.getTask(h.owner.user.id, { kind: "user" }, t2.id).state).toBe(
      "settled",
    );
    expect(h.startedOrder.map((s) => s.taskId)).toEqual([t1.id, t3.id]);
  });

  test("transient RateLimited/Conflict on createTask enqueues instead of failing, and lane promotion dispatches immediately", async () => {
    let failOnce = true;
    const h = setupQueueHarness({
      maxConcurrentTasks: 5,
      sendError: () => {
        if (failOnce) {
          failOnce = false;
          return new RpcError(
            ErrorCode.RateLimited,
            "too many tasks going at once",
          );
        }
        return null;
      },
    });
    const svc = h.boot();

    const recovered = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      {
        title: "Transiently limited",
        prompt: "Check service",
        botId: h.owner.bot.id,
        lane: "quick",
      },
    );
    expect(recovered.lastRunStatus).toBe("queued");
    expect(recovered.queuedAt).toBeDefined();

    // Advance past retry backoff and tick -> dispatches cleanly without failing!
    h.advance(5_000);
    svc.tick();
    await Bun.sleep(10);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, recovered.id)
        .lastRunStatus,
    ).toBe("running");

    // Fill maxLong = 2 so 3rd long task queues, then promote it to quick -> dispatches into free fast-lane slot!
    await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "L1", prompt: "Long 1", botId: h.owner.bot.id, lane: "long" },
    );
    await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "L2", prompt: "Long 2", botId: h.botB.id, lane: "long" },
    );
    const l3 = await svc.createTask(
      h.owner.user.id,
      { kind: "user" },
      { title: "L3", prompt: "Long 3", botId: h.botC.id, lane: "long" },
    );
    expect(l3.lastRunStatus).toBe("queued");

    svc.updateTask(
      h.owner.user.id,
      { kind: "user" },
      {
        taskId: l3.id,
        lane: "quick",
      },
    );
    await Bun.sleep(10);
    expect(
      svc.getTask(h.owner.user.id, { kind: "user" }, l3.id).lastRunStatus,
    ).toBe("running");
  });

  test("coordinator tasks bypass worker maxLong/maxNonQuick caps and outrank worker lanes", () => {
    const caps = computeLaneCaps(4); // coordinatorReserve=1, maxWorkers=3, maxNonQuick=2, maxLong=1, quickReserve=1
    // When worker budget is 100% saturated (workers=3/3, total=3/4), all workers stop while a waking coordinator starts immediately!
    expect(
      canLaneStart(
        "quick",
        { total: 3, workers: 3, coordinators: 0, nonQuick: 2, long: 1 },
        caps,
        false,
      ),
    ).toBe(false);
    expect(
      canLaneStart(
        "long",
        { total: 3, workers: 3, coordinators: 0, nonQuick: 2, long: 1 },
        caps,
        true,
      ),
    ).toBe(true);

    const now = 10_000;
    const workerQuick: QueuedRankable = {
      id: newId("task"),
      lane: "quick",
      isCoordinator: false,
      queuedAt: now,
      createdAt: now,
    };
    const coordLong: QueuedRankable = {
      id: newId("task"),
      lane: "long",
      isCoordinator: true,
      queuedAt: now,
      createdAt: now,
    };
    const picked = pickNextDispatchable(
      [workerQuick, coordLong],
      { total: 3, workers: 3, coordinators: 0, nonQuick: 2, long: 1 },
      caps,
      now,
    );
    expect(picked?.id).toBe(coordLong.id);
  });

  test("manual start and handoff of a coordinator immediately use the reserved coordinator slot under worker saturation, and attachQueuePositions ranks queued coordinators ahead of workers", async () => {
    // maxConcurrent = 3 -> coordinatorReserve = 1, maxWorkers = 2 (quickReserve = 0, maxNonQuick = 2, maxLong = 1)
    const h = setupQueueHarness({ maxConcurrentTasks: 3 });
    const svc = h.boot();
    const u = h.owner.user.id;
    const userActor = { kind: "user" as const };

    // Create a coordinator task and finish its initial turn while keeping it working.
    const coord = await svc.createTask(u, userActor, {
      title: "Coordinator",
      prompt: "Orchestrate child workers",
      botId: h.owner.bot.id,
      lane: "long",
    });
    await h.finishRun(svc, coord.id);

    // Spawn 2 child workers from the coordinator's conversation so coord is a coordinator task
    // AND both worker slots (maxWorkers = 2) are now 100% saturated!
    const child1 = await svc.createTask(
      u,
      { kind: "bot", botId: h.owner.bot.id },
      {
        title: "Child 1",
        prompt: "Worker 1",
        botId: h.botB.id,
        lane: "long",
        sourceConversationId: coord.conversationId,
      },
    );
    const child2 = await svc.createTask(
      u,
      { kind: "bot", botId: h.owner.bot.id },
      {
        title: "Child 2",
        prompt: "Worker 2",
        botId: h.botC.id,
        lane: "quick",
        sourceConversationId: coord.conversationId,
      },
    );
    expect(child1.lastRunStatus).toBe("running");
    expect(child2.lastRunStatus).toBe("running");

    // A 3rd worker MUST queue because maxWorkers = 2 (slot #3 is reserved for coordinators).
    const worker3 = await svc.createTask(u, userActor, {
      title: "Worker 3",
      prompt: "Quick worker",
      botId: h.owner.bot.id,
      lane: "quick",
    });
    expect(worker3.lastRunStatus).toBe("queued");
    expect(worker3.queuePosition).toBe(1);

    // Manual start (`runTaskNow`) of the coordinator uses the reserved coordinator slot IMMEDIATELY!
    const startedCoord = await svc.runTaskNow(u, userActor, {
      taskId: coord.id,
      prompt: "Manual resume coordinator",
    });
    expect(startedCoord.lastRunStatus).toBe("running");
    expect(startedCoord.queuedAt).toBeUndefined();
    expect(h.activeConvs.size).toBe(3);

    // Create a second coordinator while all 3 total slots are full -> it queues and MUST outrank worker3 in attachQueuePositions!
    const coord2 = await svc.createTask(u, userActor, {
      title: "Coordinator 2",
      prompt: "Second coordinator",
      botId: h.botB.id,
      lane: "long",
    });
    // Attach a child row so coord2 is recognized as a coordinator task.
    const coord2ChildConv = h.storage.conversations.create(u, {
      id: newId("conversation"),
      botId: h.botC.id,
      title: "Coord2 child",
      kind: "topic",
      expiryDays: null,
      createdAt: h.now(),
      updatedAt: h.now(),
    });
    svc.repo.insert({
      id: newId("task"),
      userId: u,
      botId: h.botC.id,
      conversationId: coord2ChildConv.id,
      sourceConversationId: coord2.conversationId,
      title: "Coord2 child",
      prompt: "Child work",
      state: "settled",
      settledAt: h.now(),
      createdBy: { kind: "bot", botId: h.botB.id },
      createdAt: h.now(),
      updatedAt: h.now(),
    });

    // attachQueuePositions (via getTask / listTasks) must rank queued coord2 (#1) ahead of queued worker3 (#2), matching drainQueue!
    expect(svc.getTask(u, userActor, coord2.id).queuePosition).toBe(1);
    expect(svc.getTask(u, userActor, worker3.id).queuePosition).toBe(2);

    // Free coord's slot -> drainQueue dispatches coord2 (#1), NOT worker3 (#2)!
    await h.finishRun(svc, coord.id);
    expect(svc.getTask(u, userActor, coord2.id).lastRunStatus).toBe("running");
    expect(svc.getTask(u, userActor, worker3.id).lastRunStatus).toBe("queued");

    // Finish coord2 so the reserved coordinator slot is free again, then handoff coord to botB -> starts immediately!
    await h.finishRun(svc, coord2.id);
    const handedOff = await svc.handoffTask(u, userActor, {
      taskId: coord.id,
      botId: h.botB.id,
      note: "Continue coordination on botB",
    });
    expect(handedOff.lastRunStatus).toBe("running");
    expect(handedOff.queuedAt).toBeUndefined();
  });
});
