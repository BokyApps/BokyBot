import { afterEach, describe, expect, test } from "bun:test";
import {
  type ConversationId,
  ErrorCode,
  type ErrorInfo,
  MAX_TASK_CHECKINS,
  MAX_TASK_STALL_RECOVERIES,
  newId,
  RpcError,
  type Run,
  type RunId,
  type Task,
  type ToolResultStatus,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  HUB_RESTART_ERROR,
  HUB_RESTART_ERROR_CODE,
  USER_STOPPED_ERROR,
} from "../agent/runs/shared.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import {
  createEventStream,
  type EventInput,
  type EventStream,
} from "../stream/event-stream.ts";
import { hasPendingInteractive, tasksRepo } from "./repo.ts";
import {
  CHECKIN_TRANSIENT_RETRY_DELAY_MS,
  createProjectService,
  MAX_CHECKINS_PER_TICK,
  MAX_TASK_DISPATCH_RETRIES,
  ORPHAN_TASK_GRACE_MS,
  type ProjectService,
  RESTART_CRASH_BACKOFF_MS,
  RESTART_PROGRESS_MIN_RUNTIME_MS,
  RESTART_RAPID_WINDOW_MS,
  RESTART_RECOVERY_PROMPT,
  restartCrashBackoffMs,
  STALL_RECOVERY_PROMPT,
  STARTUP_RECOVERY_BASE_DELAY_MS,
  STARTUP_RECOVERY_STAGGER_MS,
  TASK_DISPATCH_RETRY_MAX_MS,
} from "./service.ts";

const BASE = 1_000;
const STAGGER = 500;
const GRACE = 5_000;

function must<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null)
    throw new Error(`Expected ${label}`);
  return value;
}

/**
 * One Hub's storage shared by several "processes": each `boot()` builds a fresh task
 * service (and fresh in-memory state) over the same database, the way a restart does.
 */
function world() {
  let nowMs = T0 + 1_000;
  const storage = memoryStorage(() => nowMs);
  const owner = seedTenant(storage, "Owner", "owner");
  const emitted: Array<{ userId: UserId; event: EventInput }> = [];
  const sent: Array<{
    userId: UserId;
    params: SendParams;
    origin?: RunOrigin;
  }> = [];
  /** Conversations with a run going in the current "process". */
  const active = new Set<ConversationId>();
  const realStream = createEventStream({ storage, logger: silentLogger });
  const stream: Pick<EventStream, "commit" | "deleteConversation"> = {
    commit(fn) {
      return realStream.commit((emit) =>
        fn((userId, event) => {
          emitted.push({ userId, event });
          emit(userId, event);
        }),
      );
    },
    deleteConversation: (u, c) => realStream.deleteConversation(u, c),
  };
  const services: ProjectService[] = [];

  /** Every `warn` any "process" logged, by message. */
  const warnings: string[] = [];
  const logger = {
    info: () => {},
    error: () => {},
    warn: (msg: string) => {
      warnings.push(msg);
    },
  };

  let nextSendError: (() => Error | null) | undefined;

  const boot = (
    opts: {
      hasActiveRun?: boolean;
      restartCrashBackoffMs?: readonly number[];
      restartRapidWindowMs?: number;
      restartProgressMinRuntimeMs?: number;
    } = {},
  ): ProjectService => {
    const service = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      isOwner: (userId) => storage.users.get(userId)?.role === "owner",
      now: () => nowMs,
      logger,
      stopConversation: () => 0,
      ...(opts.hasActiveRun === false
        ? {}
        : { hasActiveRun: (id: ConversationId) => active.has(id) }),
      startupRecoveryBaseDelayMs: BASE,
      startupRecoveryStaggerMs: STAGGER,
      orphanGraceMs: GRACE,
      ...(opts.restartCrashBackoffMs !== undefined
        ? { restartCrashBackoffMs: opts.restartCrashBackoffMs }
        : {}),
      ...(opts.restartRapidWindowMs !== undefined
        ? { restartRapidWindowMs: opts.restartRapidWindowMs }
        : {}),
      ...(opts.restartProgressMinRuntimeMs !== undefined
        ? { restartProgressMinRuntimeMs: opts.restartProgressMinRuntimeMs }
        : {}),
      send: async (userId, params, origin) => {
        const injected = nextSendError?.();
        if (injected) throw injected;
        sent.push({ userId, params, ...(origin ? { origin } : {}) });
        const convId = must(params.conversationId, "conversationId");
        const isTask = origin !== undefined && "task" in origin;
        const runId = newId("run");
        const run = stream.commit((emit) => {
          const created = storage.runs.create(userId, {
            id: runId,
            botId:
              storage.conversations.get(userId, convId)?.botId ?? owner.bot.id,
            conversationId: convId,
            trigger: isTask ? "task" : "user",
            status: "running",
            startedAt: nowMs,
          });
          emit(userId, { type: "run.started", data: { run: created } });
          return created;
        });
        service.onRunEvent({ type: "run.started", data: { run } });
        active.add(convId);
        return {
          conversationId: convId,
          messageId: newId("message"),
          runId,
          done: Promise.resolve(run),
        };
      },
    });
    services.push(service);
    return service;
  };

  /** Ends a run the way the agent loop does, and lets `service` observe it. */
  const finishRun = (
    service: ProjectService,
    runId: RunId,
    status: Run["status"],
    error?: ErrorInfo,
  ): Run => {
    const run = must(storage.runs.get(owner.user.id, runId), "run");
    const ended = must(
      storage.runs.update(owner.user.id, runId, {
        status,
        finishedAt: nowMs,
        ...(error ? { error } : {}),
      }),
      "ended run",
    );
    active.delete(run.conversationId);
    service.onRunEvent({ type: "run.finished", data: { run: ended } });
    return ended;
  };

  /** A hard crash: the process dies with nothing finished; in-memory runs vanish. */
  const crash = async (service: ProjectService) => {
    active.clear();
    await service.close();
  };

  /** A graceful restart: every running run ends cancelled with `hub_restart`, then clean shutdown clears backoff. */
  const gracefulRestart = async (service: ProjectService) => {
    service.stop();
    for (const run of storage.runs.list(owner.user.id, {
      statuses: ["queued", "running", "awaiting_approval"],
    })) {
      finishRun(service, run.id, "cancelled", HUB_RESTART_ERROR);
    }
    service.onCleanShutdown();
    await service.close();
  };

  let traceStepIndex = 0;
  const emitToolResult = (
    service: ProjectService,
    runId: RunId,
    conversationId: ConversationId,
    status: ToolResultStatus,
    opts: { notifyLive?: boolean } = {},
  ): TraceStep => {
    const step = storage.traceSteps.put(owner.user.id, {
      id: newId("traceStep"),
      runId,
      conversationId,
      index: traceStepIndex++,
      kind: "tool_result",
      callId: newId("toolCall"),
      status,
      output: status === "ok" ? "ok" : status,
      startedAt: nowMs,
      endedAt: nowMs,
    });
    if (opts.notifyLive !== false) {
      service.onTraceStep(step);
    }
    return step;
  };

  const createTask = async (
    service: ProjectService,
    prompt = "Do the long job",
  ): Promise<Task> =>
    service.createTask(
      owner.user.id,
      { kind: "user" },
      { prompt, botId: owner.bot.id },
    );

  const tasks = tasksRepo(storage.db);
  const task = (id: Task["id"]): Task =>
    must(tasks.get(owner.user.id, id), "task");

  /** Messages outside the task's own chat that carry `runId` (the pause notice). */
  const notices = (
    runId: RunId | undefined,
    taskConversationId: ConversationId,
  ) =>
    storage.db
      .query<{ text: string; role: string }, [string, string]>(
        "SELECT text, role FROM messages WHERE run_id = ? AND conversation_id != ?",
      )
      .all(runId ?? "", taskConversationId);

  const addApproval = (conversationId: ConversationId, runId: RunId) =>
    storage.approvals.create(owner.user.id, {
      id: newId("approval"),
      runId,
      conversationId,
      callId: newId("toolCall"),
      tool: "shell",
      risk: "exec",
      summary: "Run ls",
      args: { command: "ls" },
      argsHash: `sha256:${"ab".repeat(32)}`,
      reason: "policy",
      status: "pending",
      createdAt: nowMs,
      expiresAt: nowMs + 3_600_000,
    });

  const addSecretRequest = (conversationId: ConversationId, runId: RunId) => {
    storage.db
      .query(
        `INSERT INTO secret_requests
           (id, user_id, bot_id, run_id, conversation_id, call_id, label, purpose, binding,
            tainted, taint_sources, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'API key', 'deploy', '{}', 0, NULL, 'pending', ?, ?)`,
      )
      .run(
        newId("secretRequest"),
        owner.user.id,
        owner.bot.id,
        runId,
        conversationId,
        newId("toolCall"),
        nowMs,
        nowMs + 3_600_000,
      );
  };

  const recoveryRuns = () =>
    sent.filter((c) => c.params.text?.includes(RESTART_RECOVERY_PROMPT));

  return {
    storage,
    owner,
    emitted,
    sent,
    active,
    boot,
    finishRun,
    crash,
    gracefulRestart,
    emitToolResult,
    setSendError: (fn?: () => Error | null) => {
      nextSendError = fn;
    },
    createTask,
    task,
    tasks,
    notices,
    addApproval,
    addSecretRequest,
    recoveryRuns,
    services,
    warnings,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("task recovery after a Hub restart", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });
  const make = () => {
    const w = world();
    cleanups.push(async () => {
      for (const s of w.services) await s.close();
    });
    return w;
  };

  test("exports the documented defaults", () => {
    expect(STARTUP_RECOVERY_BASE_DELAY_MS).toBe(10_000);
    expect(STARTUP_RECOVERY_STAGGER_MS).toBe(8_000);
    expect(RESTART_CRASH_BACKOFF_MS).toEqual([30_000, 120_000, 300_000]);
    expect(RESTART_RAPID_WINDOW_MS).toBe(15 * 60_000);
    expect(RESTART_PROGRESS_MIN_RUNTIME_MS).toBe(60_000);
    expect(restartCrashBackoffMs(0)).toBe(0);
    expect(restartCrashBackoffMs(1)).toBe(0);
    expect(restartCrashBackoffMs(2)).toBe(30_000);
    expect(restartCrashBackoffMs(3)).toBe(120_000);
    expect(restartCrashBackoffMs(4)).toBe(300_000);
    expect(restartCrashBackoffMs(9)).toBe(300_000);
    expect(restartCrashBackoffMs(4, [])).toBe(0);
    expect(MAX_CHECKINS_PER_TICK).toBe(3);
    expect(ORPHAN_TASK_GRACE_MS).toBe(60_000);
    expect(RESTART_RECOVERY_PROMPT).toContain("[BokyBot restart recovery]");
    expect(HUB_RESTART_ERROR_CODE).toBe("hub_restart");
  });

  test("a graceful restart mid-task schedules a staggered recovery and resumes with the recovery prompt without burning checkinCount or stallRecoveries", async () => {
    const w = make();
    const first = w.boot();
    const a = await w.createTask(first, "Task A");
    w.advance(10);
    const b = await w.createTask(first, "Task B");
    await w.gracefulRestart(first);

    expect(w.task(a.id).lastRunStatus).toBe("cancelled");
    expect(
      w.storage.runs.get(w.owner.user.id, must(a.lastRunId, "a run"))?.error
        ?.code,
    ).toBe(HUB_RESTART_ERROR_CODE);

    w.advance(1_000);
    const restartAt = w.now();
    const second = w.boot();
    second.start();

    const ta = w.task(a.id);
    const tb = w.task(b.id);
    expect(ta.checkinAt).toBe(restartAt + BASE);
    expect(tb.checkinAt).toBe(restartAt + BASE + STAGGER);
    expect(ta.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
    expect(ta.stallRecoveries).toBeUndefined();
    expect(ta.checkinCount).toBeUndefined();
    expect(ta.lastRunStatus).toBe("cancelled");
    expect(w.recoveryRuns()).toHaveLength(0);

    // Not due yet.
    second.tick();
    expect(w.recoveryRuns()).toHaveLength(0);

    w.advance(BASE);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual([
      a.conversationId,
    ]);
    expect(w.recoveryRuns()[0]?.params.text).toBe(RESTART_RECOVERY_PROMPT);
    const resumed = w.task(a.id);
    expect(resumed.lastRunStatus).toBe("running");
    expect(resumed.checkinAt).toBeUndefined();
    expect(resumed.checkinCount).toBeUndefined();

    w.advance(STAGGER);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual([
      a.conversationId,
      b.conversationId,
    ]);

    // A succeeded turn settles cleanly.
    w.finishRun(
      second,
      must(w.task(a.id).lastRunId, "recovered run"),
      "succeeded",
    );
    expect(w.task(a.id).stallRecoveries).toBeUndefined();
    expect(w.task(a.id).checkinCount).toBeUndefined();
  });

  test("a hard crash leaves runs unfinished; startup sweeps them and resumes their tasks", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first);
    const runId = must(task.lastRunId, "run");
    // A user chat run left behind too, in a conversation with no task.
    const chat = w.storage.conversations.create(w.owner.user.id, {
      id: newId("conversation"),
      botId: w.owner.bot.id,
      title: "Chat",
      createdAt: w.now(),
      updatedAt: w.now(),
    });
    const chatRun = w.storage.runs.create(w.owner.user.id, {
      id: newId("run"),
      botId: w.owner.bot.id,
      conversationId: chat.id,
      trigger: "user",
      status: "queued",
      startedAt: w.now(),
    });
    await w.crash(first);
    expect(w.storage.runs.get(w.owner.user.id, runId)?.status).toBe("running");

    w.advance(500);
    const second = w.boot();
    second.start();

    const swept = must(w.storage.runs.get(w.owner.user.id, runId), "swept");
    expect(swept.status).toBe("cancelled");
    expect(swept.error).toEqual(HUB_RESTART_ERROR);
    expect(swept.finishedAt).toBe(w.now());
    const sweptChat = w.storage.runs.get(w.owner.user.id, chatRun.id);
    expect(sweptChat?.status).toBe("cancelled");
    expect(sweptChat?.error?.code).toBe(HUB_RESTART_ERROR_CODE);
    expect(
      w.emitted.some(
        (e) => e.event.type === "run.finished" && e.event.data.run.id === runId,
      ),
    ).toBe(true);

    const recovered = w.task(task.id);
    expect(recovered.lastRunStatus).toBe("cancelled");
    expect(recovered.checkinAt).toBe(w.now() + BASE);
    expect(recovered.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);

    w.advance(BASE);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns()).toHaveLength(1);
  });

  test("the startup sweep keeps runs that are live in this process or waiting on a person", async () => {
    const w = make();
    const first = w.boot();
    const live = await w.createTask(first, "live");
    const asking = await w.createTask(first, "asking");
    const askingRun = must(asking.lastRunId, "asking run");
    w.addApproval(asking.conversationId, askingRun);
    await w.crash(first);
    // A run that started in the new process before projects started.
    w.active.add(live.conversationId);

    const second = w.boot();
    second.start();
    expect(
      w.storage.runs.get(w.owner.user.id, must(live.lastRunId, "live run"))
        ?.status,
    ).toBe("running");
    expect(w.storage.runs.get(w.owner.user.id, askingRun)?.status).toBe(
      "running",
    );
    expect(w.task(live.id).checkinAt).toBeUndefined();
    expect(w.task(asking.id).checkinAt).toBeUndefined();
  });

  test("a user or bot Stop is never resumed, at startup or by the watchdog", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first);
    // Stop: cancelled with no error, as the loop records an explicit Stop.
    w.finishRun(first, must(task.lastRunId, "run"), "cancelled");
    await w.gracefulRestart(first);

    const second = w.boot();
    second.start();
    expect(w.task(task.id).checkinAt).toBeUndefined();
    expect(w.task(task.id).stallRecoveries).toBeUndefined();

    w.advance(GRACE * 10);
    second.tick();
    await Bun.sleep(0);
    expect(w.task(task.id).checkinAt).toBeUndefined();
    expect(w.recoveryRuns()).toHaveLength(0);
    expect(w.sent).toHaveLength(1);
  });

  test("a task waiting on a pending approval or secret request is not resumed", async () => {
    const w = make();
    const first = w.boot();
    const byApproval = await w.createTask(first, "approval");
    const bySecret = await w.createTask(first, "secret");
    await w.gracefulRestart(first);
    // A person is (still) being asked in each conversation.
    w.addApproval(byApproval.conversationId, must(byApproval.lastRunId, "r1"));
    w.addSecretRequest(bySecret.conversationId, must(bySecret.lastRunId, "r2"));
    expect(
      hasPendingInteractive(
        w.storage.db,
        w.owner.user.id,
        byApproval.conversationId,
      ),
    ).toBe(true);
    expect(
      hasPendingInteractive(
        w.storage.db,
        w.owner.user.id,
        bySecret.conversationId,
      ),
    ).toBe(true);

    const second = w.boot();
    second.start();
    w.advance(GRACE * 10);
    second.tick();
    await Bun.sleep(0);
    expect(w.task(byApproval.id).checkinAt).toBeUndefined();
    expect(w.task(bySecret.id).checkinAt).toBeUndefined();
    expect(w.recoveryRuns()).toHaveLength(0);

    // Once the person has answered (or the card expired), the watchdog picks it up.
    w.storage.db
      .query(
        "UPDATE approvals SET status = 'expired' WHERE conversation_id = ?",
      )
      .run(byApproval.conversationId);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual([
      byApproval.conversationId,
    ]);
    expect(w.task(bySecret.id).checkinAt).toBeUndefined();
  });

  test("scheduled, checked-in, kept-open and failed tasks are left untouched", async () => {
    const w = make();
    const first = w.boot();
    const future = await first.createTask(
      w.owner.user.id,
      { kind: "user" },
      {
        prompt: "later",
        botId: w.owner.bot.id,
        scheduledAt: w.now() + 3_600_000,
      },
    );
    const checkedIn = await w.createTask(first, "checked in");
    const keptOpen = await w.createTask(first, "kept open");
    const failed = await w.createTask(first, "failed");
    w.finishRun(first, must(keptOpen.lastRunId, "k"), "succeeded");
    // Kept open: the bot asked to stay working after a succeeded turn.
    const reopened: Task = { ...w.task(keptOpen.id), state: "working" };
    delete reopened.settledAt;
    w.tasks.update(w.owner.user.id, reopened);
    w.finishRun(first, must(failed.lastRunId, "f"), "failed", {
      code: "runtime_error",
      message: "boom",
    });
    await w.gracefulRestart(first);
    const checkinAt = w.now() + 3_600_000;
    w.tasks.update(w.owner.user.id, {
      ...w.task(checkedIn.id),
      checkinAt,
    });
    const before = {
      future: w.task(future.id),
      checkedIn: w.task(checkedIn.id),
      keptOpen: w.task(keptOpen.id),
      failed: w.task(failed.id),
    };

    const second = w.boot();
    second.start();
    w.advance(GRACE * 10);
    second.tick();
    await Bun.sleep(0);

    expect(w.task(future.id)).toEqual(before.future);
    expect(w.task(checkedIn.id).checkinAt).toBe(checkinAt);
    expect(w.task(checkedIn.id).checkinPrompt).toBeUndefined();
    expect(w.task(keptOpen.id).checkinAt).toBeUndefined();
    expect(w.task(keptOpen.id).lastRunStatus).toBe(
      before.keptOpen.lastRunStatus,
    );
    expect(w.task(failed.id).checkinAt).toBeUndefined();
    expect(w.task(failed.id).lastRunStatus).toBe("failed");
    expect(w.recoveryRuns()).toHaveLength(0);
  });

  test("5+ consecutive graceful restarts (SIGTERM deploy loop) with zero progress resume every time without backoff, pause, or checkinCount growth", async () => {
    const w = make();
    let svc = w.boot();
    const a = await w.createTask(svc, "Deploy survivor A");
    w.advance(10);
    const b = await w.createTask(svc, "Deploy survivor B");

    for (let i = 1; i <= 6; i += 1) {
      await w.gracefulRestart(svc);
      w.advance(500);
      const restartAt = w.now();
      svc = w.boot();
      svc.start();

      const ta = w.task(a.id);
      const tb = w.task(b.id);
      expect(ta.checkinAt).toBe(restartAt + BASE);
      expect(tb.checkinAt).toBe(restartAt + BASE + STAGGER);
      expect(ta.stallRecoveries).toBeUndefined();
      expect(tb.stallRecoveries).toBeUndefined();
      expect(ta.checkinCount).toBeUndefined();
      expect(tb.checkinCount).toBeUndefined();
      expect(w.notices(ta.lastRunId, a.conversationId)).toHaveLength(0);
      expect(w.notices(tb.lastRunId, b.conversationId)).toHaveLength(0);

      w.advance(BASE + STAGGER);
      svc.tick();
      await Bun.sleep(0);
      expect(w.recoveryRuns()).toHaveLength(i * 2);
      expect(w.task(a.id).lastRunStatus).toBe("running");
      expect(w.task(b.id).lastRunStatus).toBe("running");
      expect(w.task(a.id).checkinCount).toBeUndefined();
      expect(w.task(b.id).checkinCount).toBeUndefined();
    }
    expect(
      w.recoveryRuns().every((c) => c.params.text === RESTART_RECOVERY_PROMPT),
    ).toBe(true);
    expect(
      w.warnings.filter((m) => m.includes("repeated Hub restarts")),
    ).toHaveLength(0);
  });

  test("5+ consecutive rapid zero-progress hard crashes never pause and apply bounded backoff 0 -> 30s -> 2m -> 5m -> 5m", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "Crash looper");
    const expectedBackoffs = [0, 30_000, 120_000, 300_000, 300_000, 300_000];

    for (let i = 0; i < expectedBackoffs.length; i += 1) {
      const expectedBackoff = must(expectedBackoffs[i], "backoff");
      const streak = i + 1;
      await w.crash(svc);
      w.advance(1_000);
      const restartAt = w.now();
      svc = w.boot();
      svc.start();

      const cur = w.task(task.id);
      expect(cur.state).toBe("working");
      expect(cur.crashRecoveries).toBe(streak);
      expect(cur.stallRecoveries).toBeUndefined();
      expect(cur.checkinCount).toBeUndefined();
      expect(cur.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
      expect(cur.checkinAt).toBe(restartAt + BASE + expectedBackoff);
      expect(w.notices(cur.lastRunId, task.conversationId)).toHaveLength(0);

      // Just before due time: does not dispatch yet.
      if (BASE + expectedBackoff > 1) {
        w.advance(BASE + expectedBackoff - 1);
        svc.tick();
        await Bun.sleep(0);
        expect(w.recoveryRuns()).toHaveLength(i);
        w.advance(1);
      } else {
        w.advance(BASE + expectedBackoff);
      }
      svc.tick();
      await Bun.sleep(0);
      expect(w.recoveryRuns()).toHaveLength(streak);
      expect(w.task(task.id).lastRunStatus).toBe("running");
      expect(w.task(task.id).checkinCount).toBeUndefined();
    }

    // A non-rapid crash (>= RESTART_RAPID_WINDOW_MS elapsed) resets the streak to 1 (+0ms backoff).
    w.advance(RESTART_RAPID_WINDOW_MS);
    await w.crash(svc);
    const slowRestartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).stallRecoveries).toBeUndefined();
    expect(w.task(task.id).checkinAt).toBe(slowRestartAt + BASE);
  });

  test("checkinCount >= MAX_TASK_CHECKINS resumes across 5 mixed restarts, transient session-open failures, and unlimited transient dispatch errors without altering checkinCount", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "At check-in cap");
    w.tasks.update(w.owner.user.id, {
      ...w.task(task.id),
      checkinCount: MAX_TASK_CHECKINS,
    });

    // 1) Graceful restart at cap -> resumes at +0ms, checkinCount stays 12.
    await w.gracefulRestart(svc);
    let restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);
    w.advance(BASE);
    svc.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns()).toHaveLength(1);
    expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);

    // 2) Hard crash #1 at cap -> resumes at +0ms, checkinCount stays 12.
    await w.crash(svc);
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).stallRecoveries).toBeUndefined();
    w.advance(BASE);
    svc.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns()).toHaveLength(2);
    expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);

    // 3) Transient session-open failure on the restart-recovery run at cap -> defers with RESTART_RECOVERY_PROMPT!
    const recoveryRunId = must(w.task(task.id).lastRunId, "recovery run");
    const failedAt = w.now();
    w.finishRun(svc, recoveryRunId, "failed", {
      code: "runtime_error",
      message: "codex did not start a session",
    });
    expect(w.task(task.id).checkinAt).toBe(
      failedAt + CHECKIN_TRANSIENT_RETRY_DELAY_MS,
    );
    expect(w.task(task.id).checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
    expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);

    // 4) Transient RateLimited dispatch errors exceeding MAX_TASK_DISPATCH_RETRIES -> never caps out into failed, never rolls back checkinCount!
    let rateLimitedRemaining = MAX_TASK_DISPATCH_RETRIES + 2;
    w.setSendError(() => {
      if (rateLimitedRemaining > 0) {
        rateLimitedRemaining -= 1;
        return new RpcError(ErrorCode.RateLimited, "too many requests");
      }
      return null;
    });
    w.advance(CHECKIN_TRANSIENT_RETRY_DELAY_MS);
    for (
      let attempt = 0;
      attempt < MAX_TASK_DISPATCH_RETRIES + 2;
      attempt += 1
    ) {
      svc.tick();
      await Bun.sleep(0);
      const deferred = w.task(task.id);
      expect(deferred.state).toBe("working");
      expect(deferred.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
      expect(deferred.checkinCount).toBe(MAX_TASK_CHECKINS);
      expect(deferred.checkinAt).toBeDefined();
      const delay = must(deferred.checkinAt, "deferred checkinAt") - w.now();
      expect(delay).toBeLessThanOrEqual(TASK_DISPATCH_RETRY_MAX_MS);
      w.advance(delay);
    }
    // Next tick succeeds once RateLimited clears.
    svc.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns()).toHaveLength(3);
    expect(w.task(task.id).lastRunStatus).toBe("running");
    expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);
    w.setSendError(undefined);

    // 5) Three more consecutive mixed restarts (hard crash, graceful, hard crash) -> resumes every time.
    for (const mode of ["crash", "graceful", "crash"] as const) {
      if (mode === "crash") await w.crash(svc);
      else await w.gracefulRestart(svc);
      svc = w.boot();
      svc.start();
      const dueAt = must(w.task(task.id).checkinAt, "dueAt");
      expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);
      w.advance(dueAt - w.now());
      svc.tick();
      await Bun.sleep(0);
      expect(w.task(task.id).lastRunStatus).toBe("running");
      expect(w.task(task.id).checkinCount).toBe(MAX_TASK_CHECKINS);
    }
    expect(w.recoveryRuns()).toHaveLength(6);
  });

  test("tool-call progress resets crash backoff only after RESTART_PROGRESS_MIN_RUNTIME_MS (ok/error/subagent) while fast crashes and cancelled/denied still back off", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "Progress resetter");

    // Drive to streak 4 (5m backoff).
    for (let streak = 1; streak <= 4; streak += 1) {
      await w.crash(svc);
      svc = w.boot();
      svc.start();
      expect(w.task(task.id).crashRecoveries).toBe(streak);
      const dueAt = must(w.task(task.id).checkinAt, "dueAt");
      w.advance(dueAt - w.now());
      svc.tick();
      await Bun.sleep(0);
    }
    expect(w.task(task.id).crashRecoveries).toBe(4);
    const runAfter4 = must(w.task(task.id).lastRunId, "run after 4");

    // Cancelled and denied tool results must NOT reset crash backoff even after min runtime.
    w.advance(RESTART_PROGRESS_MIN_RUNTIME_MS);
    w.emitToolResult(svc, runAfter4, task.conversationId, "cancelled");
    w.emitToolResult(svc, runAfter4, task.conversationId, "denied");
    expect(w.task(task.id).crashRecoveries).toBe(4);

    await w.crash(svc);
    let restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(5);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE + 300_000);
    w.advance(BASE + 300_000);
    svc.tick();
    await Bun.sleep(0);

    // Completed tool_result BEFORE RESTART_PROGRESS_MIN_RUNTIME_MS must NOT reset backoff
    // (a mid-turn crash 5s after tool #1 still backs off!).
    const run5 = must(w.task(task.id).lastRunId, "run 5");
    w.advance(5_000);
    w.emitToolResult(svc, run5, task.conversationId, "ok");
    expect(w.task(task.id).crashRecoveries).toBe(5);
    await w.crash(svc);
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(6);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE + 300_000);
    w.advance(BASE + 300_000);
    svc.tick();
    await Bun.sleep(0);

    // Completed tool_result ("ok") AFTER RESTART_PROGRESS_MIN_RUNTIME_MS resets live via onTraceStep.
    const run6 = must(w.task(task.id).lastRunId, "run 6");
    w.advance(RESTART_PROGRESS_MIN_RUNTIME_MS);
    w.emitToolResult(svc, run6, task.conversationId, "ok");
    expect(w.task(task.id).crashRecoveries).toBeUndefined();

    // Next crash starts fresh at streak 1 (+0ms backoff).
    await w.crash(svc);
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    w.advance(BASE);
    svc.tick();
    await Bun.sleep(0);

    // Drive back up to streak 2, then test completed tool_result ("error") persisted in DB
    // after >= RESTART_PROGRESS_MIN_RUNTIME_MS even if live onTraceStep was missed before crash.
    await w.crash(svc);
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(2);
    w.advance(BASE + 30_000);
    svc.tick();
    await Bun.sleep(0);
    const run7 = must(w.task(task.id).lastRunId, "run 7");
    w.advance(RESTART_PROGRESS_MIN_RUNTIME_MS);
    w.emitToolResult(svc, run7, task.conversationId, "error", {
      notifyLive: false,
    });
    expect(w.task(task.id).crashRecoveries).toBe(2);

    await w.crash(svc);
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    w.advance(BASE);
    svc.tick();
    await Bun.sleep(0);

    // Child subagent tool_result after >= RESTART_PROGRESS_MIN_RUNTIME_MS also resets live via onTraceStep.
    await w.crash(svc);
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(2);
    w.advance(BASE + 30_000);
    svc.tick();
    await Bun.sleep(0);
    const parentRun = must(w.task(task.id).lastRunId, "parent run");
    const childRun = w.storage.runs.create(w.owner.user.id, {
      id: newId("run"),
      botId: w.owner.bot.id,
      conversationId: task.conversationId,
      parentRunId: parentRun,
      trigger: "delegation",
      status: "running",
      startedAt: w.now(),
    });
    w.advance(RESTART_PROGRESS_MIN_RUNTIME_MS);
    w.emitToolResult(svc, childRun.id, task.conversationId, "ok");
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
  });

  test("clean Hub shutdown mid-crash-loop clears backoff streak while preserving armed check-in, and subsequent crashes start fresh", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "Clean shutdown resetter");

    // Drive to streak 4 (5m backoff) while waiting on backoff checkinAt.
    for (let streak = 1; streak <= 4; streak += 1) {
      await w.crash(svc);
      svc = w.boot();
      svc.start();
      if (streak < 4) {
        const dueAt = must(w.task(task.id).checkinAt, "dueAt");
        w.advance(dueAt - w.now());
        svc.tick();
        await Bun.sleep(0);
      }
    }
    const armedCheckinAt = must(w.task(task.id).checkinAt, "armed checkinAt");
    expect(w.task(task.id).crashRecoveries).toBe(4);

    // Clean shutdown while waiting on armed check-in clears crashRecoveries but keeps checkinAt/checkinPrompt.
    await w.gracefulRestart(svc);
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
    expect(w.task(task.id).checkinAt).toBe(armedCheckinAt);
    expect(w.task(task.id).checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);

    // Boot, fire the preserved check-in, then hard-crash twice: starts fresh (0 -> 30s).
    svc = w.boot();
    svc.start();
    w.advance(armedCheckinAt - w.now());
    svc.tick();
    await Bun.sleep(0);
    expect(w.task(task.id).lastRunStatus).toBe("running");

    await w.crash(svc);
    let restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    w.advance(BASE);
    svc.tick();
    await Bun.sleep(0);

    await w.crash(svc);
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(2);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE + 30_000);
    w.advance(BASE + 30_000);
    svc.tick();
    await Bun.sleep(0);

    // Clean shutdown while actively running also clears streak so next restart resumes at +0ms.
    await w.gracefulRestart(svc);
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
    restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
  });

  test("hub_restart crash backoff and silent stall_timeout recovery counters stay strictly independent and report separately in task_inspect", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "Isolated counters");

    // 4 rapid crashes -> crashRecoveries = 4, stallRecoveries = undefined.
    for (let streak = 1; streak <= 4; streak += 1) {
      await w.crash(svc);
      svc = w.boot();
      svc.start();
      const dueAt = must(w.task(task.id).checkinAt, "dueAt");
      w.advance(dueAt - w.now());
      svc.tick();
      await Bun.sleep(0);
    }
    expect(w.task(task.id).crashRecoveries).toBe(4);
    expect(w.task(task.id).stallRecoveries).toBeUndefined();

    // Now the resumed run fails with stall_timeout: stallRecoveries becomes 1 while crashRecoveries stays 4!
    const runAfterCrash = must(w.task(task.id).lastRunId, "run after crash");
    w.finishRun(svc, runAfterCrash, "failed", {
      code: "stall_timeout",
      message: "stalled",
    });
    expect(w.task(task.id).stallRecoveries).toBe(1);
    expect(w.task(task.id).crashRecoveries).toBe(4);
    expect(w.task(task.id).checkinAt).toBeDefined();
    expect(
      svc.inspectTask(w.owner.user.id, { kind: "user" }, task.id),
    ).toMatchObject({
      stallRecoveries: 1,
      crashRecoveries: 4,
    });

    // Advance and fire stall recovery, then fail with stall_timeout again -> reaches MAX_TASK_STALL_RECOVERIES (2).
    w.advance(must(w.task(task.id).checkinAt, "stall checkinAt") - w.now());
    svc.tick();
    await Bun.sleep(0);
    const stallRun2 = must(w.task(task.id).lastRunId, "stall run 2");
    w.finishRun(svc, stallRun2, "failed", {
      code: "stall_timeout",
      message: "stalled again",
    });
    expect(w.task(task.id).stallRecoveries).toBe(MAX_TASK_STALL_RECOVERIES);
    expect(w.task(task.id).crashRecoveries).toBe(4);
    expect(w.task(task.id).checkinAt).toBeDefined();

    // Clean shutdown clears ONLY crashRecoveries (0), preserving stallRecoveries (2)!
    await w.gracefulRestart(svc);
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
    expect(w.task(task.id).stallRecoveries).toBe(MAX_TASK_STALL_RECOVERIES);

    // Fire the 2nd stall recovery run, then hard-crash it: crashRecoveries becomes 1 (+0ms) and MUST NOT wipe stallRecoveries (2)!
    svc = w.boot();
    svc.start();
    w.advance(must(w.task(task.id).checkinAt, "stall checkinAt 2") - w.now());
    svc.tick();
    await Bun.sleep(0);
    await w.crash(svc);
    const restartAt = w.now();
    svc = w.boot();
    svc.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).stallRecoveries).toBe(MAX_TASK_STALL_RECOVERIES);
    expect(w.task(task.id).checkinAt).toBe(restartAt + BASE);
    expect(
      svc.inspectTask(w.owner.user.id, { kind: "user" }, task.id),
    ).toMatchObject({
      stallRecoveries: MAX_TASK_STALL_RECOVERIES,
      crashRecoveries: 1,
    });
  });

  test("the runtime watchdog recovers a working task whose run was lost, after the grace period", async () => {
    const w = make();
    const svc = w.boot();
    svc.start();
    const task = await w.createTask(svc);
    const runId = must(task.lastRunId, "run");
    // The run vanished from memory without finishing (a dropped turn).
    w.active.delete(task.conversationId);

    w.advance(GRACE - 1);
    svc.tick();
    expect(w.storage.runs.get(w.owner.user.id, runId)?.status).toBe("running");
    expect(w.task(task.id).checkinAt).toBeUndefined();

    w.advance(1);
    svc.tick();
    await Bun.sleep(0);
    const ended = w.storage.runs.get(w.owner.user.id, runId);
    expect(ended?.status).toBe("cancelled");
    expect(ended?.error?.code).toBe(HUB_RESTART_ERROR_CODE);
    expect(w.recoveryRuns()).toHaveLength(1);
    expect(w.task(task.id).crashRecoveries).toBe(1);
    expect(w.task(task.id).stallRecoveries).toBeUndefined();
  });

  test("the watchdog leaves a task with a live run alone", async () => {
    const w = make();
    const svc = w.boot();
    const task = await w.createTask(svc);
    w.advance(GRACE * 10);
    svc.tick();
    await Bun.sleep(0);
    expect(
      w.storage.runs.get(w.owner.user.id, must(task.lastRunId, "run"))?.status,
    ).toBe("running");
    expect(w.recoveryRuns()).toHaveLength(0);
  });

  test("without hasActiveRun wired the watchdog stays off", async () => {
    const w = make();
    const svc = w.boot({ hasActiveRun: false });
    const task = await w.createTask(svc);
    w.active.clear();
    w.advance(GRACE * 10);
    svc.tick();
    await Bun.sleep(0);
    expect(
      w.storage.runs.get(w.owner.user.id, must(task.lastRunId, "run"))?.status,
    ).toBe("running");
    expect(w.recoveryRuns()).toHaveLength(0);
  });

  test("recoveries are staggered and at most MAX_CHECKINS_PER_TICK check-ins dispatch per tick", async () => {
    const w = make();
    const first = w.boot();
    const tasks: Task[] = [];
    for (let i = 0; i < MAX_CHECKINS_PER_TICK + 2; i += 1) {
      tasks.push(await w.createTask(first, `Task ${i}`));
      w.advance(1);
    }
    await w.gracefulRestart(first);
    const restartAt = w.now();
    const second = w.boot();
    second.start();
    tasks.forEach((t, i) => {
      expect(w.task(t.id).checkinAt).toBe(restartAt + BASE + i * STAGGER);
    });

    // Everything is due at once: only the cap dispatches per tick, oldest first.
    w.advance(BASE + tasks.length * STAGGER);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual(
      tasks.slice(0, MAX_CHECKINS_PER_TICK).map((t) => t.conversationId),
    );
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual(
      tasks.map((t) => t.conversationId),
    );
  });

  test("crash after acknowledged Stop (user_stopped marker) never turns into restart recovery and clears any armed check-in", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first, "Stopped before crash");
    const runId = must(task.lastRunId, "run");
    // Arm a check-in before explicit Stop, then simulate cancel() persisting explicit Stop
    // intent right before the process died.
    first.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: task.id, delayMs: 60_000, note: "stale checkin" },
    );
    expect(w.task(task.id).checkinAt).toBeDefined();
    w.storage.runs.update(w.owner.user.id, runId, {
      error: USER_STOPPED_ERROR,
    });
    w.active.clear();
    await first.close();

    // Also test cancelTask / settled tasks never auto-resume across restarts.
    const second = w.boot();
    const res = second.recoverInterruptedTasks();
    expect(res.sweptRuns).toBe(1);
    expect(res.scheduled).toBe(0);
    expect(res.paused).toBe(0);
    const ended = w.storage.runs.get(w.owner.user.id, runId);
    expect(ended?.status).toBe("cancelled");
    expect(ended?.error).toBeUndefined();
    expect(w.task(task.id).checkinAt).toBeUndefined();
    expect(w.task(task.id).checkinPrompt).toBeUndefined();

    const cancelledViaApi = await w.createTask(second, "Cancelled via API");
    second.cancelTask(w.owner.user.id, { kind: "user" }, cancelledViaApi.id);
    expect(w.task(cancelledViaApi.id).state).toBe("settled");

    // Multiple restarts and watchdog ticks past grace leave both stopped & cancelled tasks alone.
    let svc = second;
    for (let r = 0; r < 3; r += 1) {
      w.advance(GRACE * 2);
      svc.tick();
      await Bun.sleep(0);
      await w.gracefulRestart(svc);
      svc = w.boot();
      svc.start();
    }
    w.advance(GRACE * 10);
    svc.tick();
    await Bun.sleep(0);
    expect(w.task(task.id).checkinAt).toBeUndefined();
    expect(w.task(cancelledViaApi.id).state).toBe("settled");
    expect(w.task(cancelledViaApi.id).checkinAt).toBeUndefined();
    expect(w.recoveryRuns()).toHaveLength(0);
  });

  test("explicit Stop clears an armed check-in while Hub restart preserves it", async () => {
    const w = make();
    const svc = w.boot();
    const stoppedTask = await w.createTask(svc, "Stopped with checkin");
    svc.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: stoppedTask.id, delayMs: 60_000, note: "later" },
    );
    expect(w.task(stoppedTask.id).checkinAt).toBeDefined();
    w.finishRun(svc, must(stoppedTask.lastRunId, "run"), "cancelled");
    expect(w.task(stoppedTask.id).checkinAt).toBeUndefined();

    const restartedTask = await w.createTask(svc, "Restarted with checkin");
    svc.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: restartedTask.id, delayMs: 60_000, note: "keep me" },
    );
    const keepAt = w.task(restartedTask.id).checkinAt;
    w.finishRun(
      svc,
      must(restartedTask.lastRunId, "run"),
      "cancelled",
      HUB_RESTART_ERROR,
    );
    expect(w.task(restartedTask.id).checkinAt).toBe(keepAt);
  });

  test("a succeeded turn resets crashRecoveries even when it scheduled another check-in", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first, "Long healthy task");
    await w.crash(first);

    const second = w.boot();
    second.start();
    expect(w.task(task.id).crashRecoveries).toBe(1);
    w.advance(BASE);
    second.tick();
    await Bun.sleep(0);
    const run2 = must(w.task(task.id).lastRunId, "run2");
    second.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: task.id, delayMs: 60_000, note: "still waiting" },
    );
    w.finishRun(second, run2, "succeeded");
    expect(w.task(task.id).state).toBe("working");
    expect(w.task(task.id).checkinAt).toBeDefined();
    expect(w.task(task.id).crashRecoveries).toBeUndefined();
  });

  test("dueCheckins skips tasks waiting on an approval and archived bots never starve active tasks", async () => {
    const w = make();
    const svc = w.boot();
    const archivedBot = w.storage.bots.create(w.owner.user.id, {
      id: newId("bot"),
      name: "OldBot",
      avatar: "preset:worker",
      instructions: "Old",
      allowedDevices: "all",
      createdAt: w.now(),
      updatedAt: w.now(),
    });
    // Create overdue check-ins on the archived bot, then archive it.
    const repo = tasksRepo(w.storage.db);
    for (let i = 0; i < 60; i += 1) {
      const conv = w.storage.conversations.create(w.owner.user.id, {
        id: newId("conversation"),
        botId: archivedBot.id,
        title: `Archived ${i}`,
        createdAt: w.now(),
        updatedAt: w.now(),
        kind: "topic",
        expiryDays: null,
      });
      repo.insert({
        id: newId("task"),
        userId: w.owner.user.id,
        botId: archivedBot.id,
        conversationId: conv.id,
        title: `Archived ${i}`,
        prompt: "old",
        state: "working",
        checkinAt: w.now() - 10_000 + i,
        checkinPrompt: "old",
        createdBy: { kind: "user" },
        createdAt: w.now(),
        updatedAt: w.now(),
      });
    }
    w.storage.bots.update(w.owner.user.id, archivedBot.id, {
      archivedAt: w.now(),
    });

    // Active task with a due check-in must NOT be starved by the 60 archived tasks.
    const activeTask = await w.createTask(svc, "Active task");
    w.finishRun(svc, must(activeTask.lastRunId, "run"), "succeeded");
    svc.updateTask(
      w.owner.user.id,
      { kind: "user" },
      { taskId: activeTask.id, state: "working" },
    );
    svc.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: activeTask.id, delayMs: 30_000, note: "wake me" },
    );

    // Second task has a due check-in AND a pending approval: must wait.
    const approvalTask = await w.createTask(svc, "Approval task");
    const appRunId = must(approvalTask.lastRunId, "run");
    w.finishRun(svc, appRunId, "cancelled");
    svc.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: approvalTask.id, delayMs: 30_000, note: "wait for approval" },
    );
    w.addApproval(approvalTask.conversationId, appRunId);

    w.advance(35_000);
    const before = w.sent.length;
    svc.tick();
    await Bun.sleep(0);
    const dispatched = w.sent.slice(before);
    expect(dispatched.map((s) => s.params.conversationId)).toEqual([
      activeTask.conversationId,
    ]);
    // Approval-blocked task still has its check-in armed waiting for the approval to resolve.
    expect(w.task(approvalTask.id).checkinAt).toBeDefined();
  });

  test("rejects spoofing internal recovery prompts in scheduleCheckin and drops them in captureRuntimeTimer", async () => {
    const w = make();
    const svc = w.boot();
    const task = await w.createTask(svc, "Anti-spoof task");

    for (const spoof of [
      RESTART_RECOVERY_PROMPT,
      `  ${RESTART_RECOVERY_PROMPT}  `,
      STALL_RECOVERY_PROMPT,
      ` ${STALL_RECOVERY_PROMPT}\n`,
    ]) {
      let caught: unknown;
      try {
        svc.scheduleCheckin(
          w.owner.user.id,
          { kind: "user" },
          { taskId: task.id, delayMs: 60_000, note: spoof },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RpcError);
      expect((caught as RpcError).code).toBe(ErrorCode.InvalidParams);
      expect(w.task(task.id).checkinAt).toBeUndefined();
      expect(w.task(task.id).checkinPrompt).toBeUndefined();
    }

    // Even at MAX_TASK_CHECKINS, spoofing RESTART_RECOVERY_PROMPT is rejected before check-in cap.
    w.tasks.update(w.owner.user.id, {
      ...w.task(task.id),
      checkinCount: MAX_TASK_CHECKINS,
    });
    expect(() =>
      svc.scheduleCheckin(
        w.owner.user.id,
        { kind: "user" },
        { taskId: task.id, delayMs: 60_000, note: RESTART_RECOVERY_PROMPT },
      ),
    ).toThrow("internal Hub recovery prompt");

    // captureRuntimeTimer drops spoofed internal prompt text (stores undefined note) and still counts toward checkinCount.
    const timerTask = await w.createTask(svc, "Timer capture spoof");
    const captured = svc.captureRuntimeTimer(w.owner.user.id, timerTask.id, {
      delaySeconds: 60,
      note: RESTART_RECOVERY_PROMPT,
    });
    expect(captured?.checkinAt).toBeDefined();
    expect(captured?.checkinPrompt).toBeUndefined();

    const stallTimerTask = await w.createTask(svc, "Stall timer capture spoof");
    const capturedStall = svc.captureRuntimeTimer(
      w.owner.user.id,
      stallTimerTask.id,
      {
        delaySeconds: 60,
        note: STALL_RECOVERY_PROMPT,
      },
    );
    expect(capturedStall?.checkinAt).toBeDefined();
    expect(capturedStall?.checkinPrompt).toBeUndefined();
  });

  test("startup reconciles tasks whose terminal run committed right before a crash so armed check-ins dispatch and explicit Stops clear them", async () => {
    const w = make();
    const first = w.boot();

    // Case 1: Run committed `succeeded` right before crash (before `onRunEvent` updated task.lastRunStatus),
    // while a legitimate check-in was already armed.
    const succeededTask = await w.createTask(first, "Crash after succeed");
    const succeededRunId = must(succeededTask.lastRunId, "succeeded run");
    first.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: succeededTask.id, delayMs: 30_000, note: "check deploy" },
    );
    const dueSucceededAt = must(
      w.task(succeededTask.id).checkinAt,
      "succeeded checkinAt",
    );
    // Commit terminal run row directly WITHOUT calling `onRunEvent`.
    w.storage.runs.update(w.owner.user.id, succeededRunId, {
      status: "succeeded",
      finishedAt: w.now(),
    });
    expect(w.task(succeededTask.id).lastRunStatus).toBe("running");

    // Case 2: Run committed explicit user Stop (`cancelled` without `hub_restart`) right before crash,
    // while a stale check-in was armed earlier in the turn.
    const stoppedTask = await w.createTask(first, "Crash after user stop");
    const stoppedRunId = must(stoppedTask.lastRunId, "stopped run");
    first.scheduleCheckin(
      w.owner.user.id,
      { kind: "user" },
      { taskId: stoppedTask.id, delayMs: 30_000, note: "stale checkin" },
    );
    w.storage.runs.update(w.owner.user.id, stoppedRunId, {
      status: "cancelled",
      finishedAt: w.now(),
    });
    expect(w.task(stoppedTask.id).lastRunStatus).toBe("running");
    expect(w.task(stoppedTask.id).checkinAt).toBeDefined();

    await w.crash(first);

    // Boot after crash: startup must reconcile both tasks before `dueCheckins` runs!
    const second = w.boot();
    second.start();
    expect(w.task(succeededTask.id).lastRunStatus).toBe("succeeded");
    expect(w.task(succeededTask.id).checkinAt).toBe(dueSucceededAt);
    expect(w.task(succeededTask.id).checkinPrompt).toBe("check deploy");

    expect(w.task(stoppedTask.id).lastRunStatus).toBe("cancelled");
    expect(w.task(stoppedTask.id).checkinAt).toBeUndefined();
    expect(w.task(stoppedTask.id).checkinPrompt).toBeUndefined();

    // Advance until due: only the succeeded task's check-in dispatches; stopped task stays idle.
    const sentBefore = w.sent.length;
    w.advance(dueSucceededAt - w.now());
    second.tick();
    await Bun.sleep(0);
    const dispatched = w.sent.slice(sentBefore);
    expect(dispatched.map((s) => s.params.conversationId)).toEqual([
      succeededTask.conversationId,
    ]);
    expect(dispatched[0]?.params.text).toContain("check deploy");
  });

  test("skips legacy tasks already paused and announced by pre-upgrade code while normal restarted tasks resume", async () => {
    const w = make();
    const first = w.boot();
    const legacyTask = await w.createTask(first, "Legacy paused task");
    const normalTask = await w.createTask(first, "Normal restarted task");
    await w.gracefulRestart(first);

    // Simulate pre-upgrade Hub having posted a `"**Task paused..."` notice in the bot's main chat
    // for `legacyTask.lastRunId`.
    const legacyRunId = must(legacyTask.lastRunId, "legacy run");
    const mainConv = w.storage.conversations.getOrCreateMain(w.owner.user.id, {
      id: newId("conversation"),
      botId: w.owner.bot.id,
      title: w.owner.bot.name,
      at: w.now(),
    });
    w.storage.messages.create(w.owner.user.id, {
      id: newId("message"),
      conversationId: mainConv.id,
      role: "assistant",
      text: "**Task paused:** Legacy paused task\n\nThis background task was interrupted by a Hub restart again...",
      final: true,
      runId: legacyRunId,
      createdAt: w.now(),
    });

    const second = w.boot();
    const res = second.recoverInterruptedTasks();
    expect(res.scheduled).toBe(1);
    expect(w.task(legacyTask.id).checkinAt).toBeUndefined();
    expect(w.task(legacyTask.id).checkinPrompt).toBeUndefined();
    expect(w.task(normalTask.id).checkinAt).toBeDefined();
    expect(w.task(normalTask.id).checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);

    // Watchdog sweep past grace must also keep the legacy paused task skipped.
    w.advance(GRACE * 5);
    second.tick();
    await Bun.sleep(0);
    expect(w.task(legacyTask.id).checkinAt).toBeUndefined();
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual([
      normalTask.conversationId,
    ]);
  });

  test("onTraceStep and onCleanShutdown preserve stall_timeout recovery streaks", async () => {
    const w = make();
    const svc = w.boot();
    const task = await w.createTask(svc, "Stall streak task");
    const run1 = must(task.lastRunId, "run1");

    // Fail run1 with stall_timeout -> stallRecoveries becomes 1 and arms stall recovery check-in.
    w.finishRun(svc, run1, "failed", {
      code: "stall_timeout",
      message: "stalled",
    });
    expect(w.task(task.id).stallRecoveries).toBe(1);
    const stallCheckinAt = must(w.task(task.id).checkinAt, "stall checkinAt");

    // Clean shutdown while waiting on stall_timeout recovery must NOT clear stallRecoveries.
    svc.onCleanShutdown();
    expect(w.task(task.id).stallRecoveries).toBe(1);

    // Fire the stall recovery run and emit a completed tool call after >= RESTART_PROGRESS_MIN_RUNTIME_MS:
    // because the previous top-level run was `stall_timeout`, onTraceStep must NOT reset stallRecoveries.
    w.advance(stallCheckinAt - w.now());
    svc.tick();
    await Bun.sleep(0);
    const run2 = must(w.task(task.id).lastRunId, "run2");
    w.advance(RESTART_PROGRESS_MIN_RUNTIME_MS);
    w.emitToolResult(svc, run2, task.conversationId, "ok");
    expect(w.task(task.id).stallRecoveries).toBe(1);
  });
});
