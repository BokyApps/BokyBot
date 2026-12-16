import { afterEach, describe, expect, test } from "bun:test";
import {
  type ConversationId,
  type ErrorInfo,
  MAX_TASK_CHECKINS,
  newId,
  type Run,
  type RunId,
  type Task,
  type UserId,
} from "@bokybot/protocol";
import {
  HUB_RESTART_ERROR,
  HUB_RESTART_ERROR_CODE,
  USER_STOPPED_ERROR,
} from "../agent/runs/shared.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import {
  createEventStream,
  type EventInput,
  type EventStream,
} from "../stream/event-stream.ts";
import { hasPendingInteractive, tasksRepo } from "./repo.ts";
import {
  createProjectService,
  MAX_CHECKINS_PER_TICK,
  MAX_TASK_RESTART_RECOVERIES,
  ORPHAN_TASK_GRACE_MS,
  type ProjectService,
  RESTART_RECOVERY_PROMPT,
  STARTUP_RECOVERY_BASE_DELAY_MS,
  STARTUP_RECOVERY_STAGGER_MS,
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

  const boot = (opts: { hasActiveRun?: boolean } = {}): ProjectService => {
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
      send: async (userId, params, origin) => {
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

  /** A graceful restart: every running run ends cancelled with `hub_restart`. */
  const gracefulRestart = async (service: ProjectService) => {
    service.stop();
    for (const run of storage.runs.list(owner.user.id, {
      statuses: ["queued", "running", "awaiting_approval"],
    })) {
      finishRun(service, run.id, "cancelled", HUB_RESTART_ERROR);
    }
    await service.close();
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
    expect(MAX_TASK_RESTART_RECOVERIES).toBe(3);
    expect(MAX_CHECKINS_PER_TICK).toBe(3);
    expect(ORPHAN_TASK_GRACE_MS).toBe(60_000);
    expect(RESTART_RECOVERY_PROMPT).toContain("[BokyBot restart recovery]");
    expect(HUB_RESTART_ERROR_CODE).toBe("hub_restart");
  });

  test("a graceful restart mid-task schedules a staggered recovery and resumes with the recovery prompt", async () => {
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
    expect(ta.stallRecoveries).toBe(1);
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
    const resumed = w.task(a.id);
    expect(resumed.lastRunStatus).toBe("running");
    expect(resumed.checkinAt).toBeUndefined();
    expect(resumed.checkinCount).toBe(1);

    w.advance(STAGGER);
    second.tick();
    await Bun.sleep(0);
    expect(w.recoveryRuns().map((c) => c.params.conversationId)).toEqual([
      a.conversationId,
      b.conversationId,
    ]);

    // A succeeded turn clears the restart counter.
    w.finishRun(
      second,
      must(w.task(a.id).lastRunId, "recovered run"),
      "succeeded",
    );
    expect(w.task(a.id).stallRecoveries).toBeUndefined();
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

  test("the circuit breaker stops a restart loop and posts exactly one notice", async () => {
    const w = make();
    let svc = w.boot();
    const task = await w.createTask(svc, "Crash looper");
    for (let i = 1; i <= MAX_TASK_RESTART_RECOVERIES; i += 1) {
      await w.gracefulRestart(svc);
      svc = w.boot();
      svc.start();
      expect(w.task(task.id).stallRecoveries).toBe(i);
      w.advance(BASE);
      svc.tick();
      await Bun.sleep(0);
      expect(w.recoveryRuns()).toHaveLength(i);
    }
    // One more interruption: the cap is reached.
    await w.gracefulRestart(svc);
    const pausedRunId = must(w.task(task.id).lastRunId, "last run");
    const notices = () => w.notices(pausedRunId, task.conversationId);
    const pauseWarnings = () =>
      w.warnings.filter((m) => m.includes("repeated Hub restarts"));

    for (let restart = 0; restart < 3; restart += 1) {
      svc = w.boot();
      svc.start();
      // Many scheduler ticks past the grace period: the watchdog sees the paused task
      // every time, and must neither re-announce nor re-log it.
      for (let t = 0; t < 5; t += 1) {
        w.advance(GRACE * 2);
        svc.tick();
      }
      await Bun.sleep(0);
      expect(pauseWarnings()).toHaveLength(1);
      expect(w.task(task.id).checkinAt).toBeUndefined();
      expect(w.recoveryRuns()).toHaveLength(MAX_TASK_RESTART_RECOVERIES);
      expect(notices()).toHaveLength(1);
      await svc.close();
    }
    const notice = must(notices()[0], "notice");
    expect(notice.role).toBe("assistant");
    expect(notice.text).toContain("Task paused");
    expect(notice.text).toContain("Crash looper");
    expect(w.task(task.id).state).toBe("working");
  });

  test("the circuit breaker also respects the check-in cap", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first);
    await w.gracefulRestart(first);
    w.tasks.update(w.owner.user.id, {
      ...w.task(task.id),
      checkinCount: MAX_TASK_CHECKINS,
    });
    const second = w.boot();
    second.start();
    expect(w.task(task.id).checkinAt).toBeUndefined();
    expect(w.notices(task.lastRunId, task.conversationId)).toHaveLength(1);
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
    expect(w.task(task.id).stallRecoveries).toBe(1);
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

  test("crash after acknowledged Stop (user_stopped marker) never turns into restart recovery", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first, "Stopped before crash");
    const runId = must(task.lastRunId, "run");
    // Simulate cancel() persisting explicit Stop intent right before the process died.
    w.storage.runs.update(w.owner.user.id, runId, {
      error: USER_STOPPED_ERROR,
    });
    w.active.clear();
    await first.close();

    const second = w.boot();
    const res = second.recoverInterruptedTasks();
    expect(res.sweptRuns).toBe(1);
    expect(res.scheduled).toBe(0);
    const ended = w.storage.runs.get(w.owner.user.id, runId);
    expect(ended?.status).toBe("cancelled");
    expect(ended?.error).toBeUndefined();
    expect(w.task(task.id).checkinAt).toBeUndefined();
    // Watchdog past grace also leaves it alone.
    w.advance(GRACE * 2);
    second.tick();
    await Bun.sleep(0);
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

  test("a succeeded turn resets stallRecoveries even when it scheduled another check-in", async () => {
    const w = make();
    const first = w.boot();
    const task = await w.createTask(first, "Long healthy task");
    await w.gracefulRestart(first);

    const second = w.boot();
    second.start();
    expect(w.task(task.id).stallRecoveries).toBe(1);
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
    expect(w.task(task.id).stallRecoveries).toBeUndefined();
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
});
