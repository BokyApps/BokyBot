/**
 * Task recovery through the assembled Hub: a background task whose run a crashed process
 * left `running` is swept at the next start (the run ends `cancelled` with `hub_restart`)
 * and gets a durable, staggered recovery check-in. The unit cases are in
 * `projects/restart-recovery.test.ts`; this checks the real wiring (the agent loop's
 * `hasActiveRun`, the runs repo's sweep) and that a graceful close tags nothing extra.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { testConfig } from "../testing/testing.ts";
import type { ResolvedModel } from "./agent/loop.ts";
import { HUB_RESTART_ERROR_CODE } from "./agent/runs/shared.ts";
import { assembleHub } from "./assemble.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import { silentLogger } from "./log.ts";
import {
  RESTART_CRASH_BACKOFF_MS,
  RESTART_PROGRESS_MIN_RUNTIME_MS,
  RESTART_RECOVERY_PROMPT,
  STARTUP_RECOVERY_BASE_DELAY_MS,
  tasksRepo,
} from "./projects/index.ts";
import { openStorage } from "./storage/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("a task run left running by a crashed Hub is swept and scheduled for recovery at the next start", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "task-recovery-assemble-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  first.storage.hubSettings.set("projects", true);
  const bot =
    first.storage.bots.list(BOOTSTRAP_USER_ID)[0] ??
    first.storage.bots.create(BOOTSTRAP_USER_ID, {
      id: newId("bot"),
      name: "Worker",
      avatar: "preset:worker",
      instructions: "Work.",
      allowedDevices: "all",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  await first.close();

  // What a crashed process leaves: a working task whose run is still `running`.
  const storage = openStorage({ dir: dataDir });
  const at = Date.now();
  const conversation = storage.conversations.create(BOOTSTRAP_USER_ID, {
    id: newId("conversation"),
    botId: bot.id,
    title: "Long job",
    createdAt: at,
    updatedAt: at,
    kind: "topic",
    expiryDays: null,
  });
  const run = storage.runs.create(BOOTSTRAP_USER_ID, {
    id: newId("run"),
    conversationId: conversation.id,
    botId: bot.id,
    trigger: "task",
    status: "running",
    startedAt: at,
  });
  const task = tasksRepo(storage.db).insert({
    id: newId("task"),
    userId: BOOTSTRAP_USER_ID,
    botId: bot.id,
    conversationId: conversation.id,
    title: "Long job",
    prompt: "Do the long job",
    state: "working",
    lastRunId: run.id,
    lastRunStatus: "running",
    createdBy: { kind: "user" },
    createdAt: at,
    updatedAt: at,
  });
  storage.close();

  const second = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  let secondClosed = false;
  cleanups.push(() => (secondClosed ? undefined : second.close()));
  expect(second.agent.hasActiveRun(conversation.id)).toBe(false);
  second.projects.start();

  const swept = second.storage.runs.get(BOOTSTRAP_USER_ID, run.id);
  expect(swept?.status).toBe("cancelled");
  expect(swept?.error?.code).toBe(HUB_RESTART_ERROR_CODE);
  const recovered = second.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
  expect(recovered?.state).toBe("working");
  expect(recovered?.lastRunStatus).toBe("cancelled");
  expect(recovered?.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
  expect(recovered?.crashRecoveries).toBe(1);
  expect(recovered?.stallRecoveries).toBeUndefined();
  expect(recovered?.checkinAt).toBeGreaterThan(Date.now());

  // A graceful close with nothing running leaves the scheduled recovery intact while
  // clearing the crash-loop streak via `projects.onCleanShutdown()`.
  secondClosed = true;
  await second.close();
  const after = openStorage({ dir: dataDir });
  cleanups.push(() => after.close());
  const kept = tasksRepo(after.db).get(BOOTSTRAP_USER_ID, task.id);
  expect(kept?.checkinAt).toBe(recovered?.checkinAt);
  expect(kept?.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
  expect(kept?.crashRecoveries).toBeUndefined();
  expect(kept?.stallRecoveries).toBeUndefined();
});

test("assembled Hub applies bounded crash backoff across multiple crashes, resets live on trace.step tool_result, and never pauses across graceful restarts", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "task-recovery-multi-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  let nowMs = 1_700_000_000_000;

  // Scripted model whose turn hangs until aborted (simulating a long-running background task).
  const hangingModel = (): ResolvedModel => {
    const llm: ResolvedModel["llm"] = {
      async *stream(req) {
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
        });
        yield { type: "done" as const, reason: "cancelled" as const };
      },
    };
    return { llm, model: "scripted" };
  };

  // Scripted model that completes one `think` tool call after advancing past the
  // minimum runtime gate, then hangs on the follow-up turn.
  const toolThenHangModel = (
    onBeforeTool: () => void,
    onToolTurnDone: () => void,
  ): ResolvedModel => {
    let calls = 0;
    const llm: ResolvedModel["llm"] = {
      async *stream(req) {
        calls += 1;
        if (calls === 1) {
          onBeforeTool();
          yield {
            type: "tool_call" as const,
            callId: newId("toolCall"),
            name: "think",
            args: { thought: "checking progress" },
          };
          yield {
            type: "done" as const,
            reason: "tool_calls" as const,
          };
          return;
        }
        onToolTurnDone();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
        });
        yield { type: "done" as const, reason: "cancelled" as const };
      },
    };
    return { llm, model: "scripted" };
  };

  const init = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
    now: () => nowMs,
  });
  init.storage.hubSettings.set("projects", true);
  const bot = init.storage.bots.create(BOOTSTRAP_USER_ID, {
    id: newId("bot"),
    name: "Worker",
    avatar: "preset:worker",
    instructions: "Work.",
    allowedDevices: "all",
    tools: ["think"],
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  const conversation = init.storage.conversations.create(BOOTSTRAP_USER_ID, {
    id: newId("conversation"),
    botId: bot.id,
    title: "Multi-restart job",
    createdAt: nowMs,
    updatedAt: nowMs,
    kind: "topic",
    expiryDays: null,
  });
  const run1 = init.storage.runs.create(BOOTSTRAP_USER_ID, {
    id: newId("run"),
    conversationId: conversation.id,
    botId: bot.id,
    trigger: "task",
    status: "running",
    startedAt: nowMs,
  });
  const task = tasksRepo(init.storage.db).insert({
    id: newId("task"),
    userId: BOOTSTRAP_USER_ID,
    botId: bot.id,
    conversationId: conversation.id,
    title: "Multi-restart job",
    prompt: "Keep working across restarts",
    state: "working",
    lastRunId: run1.id,
    lastRunStatus: "running",
    createdBy: { kind: "user" },
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  // Simulate crash #1: stop Hub background timers without running agent.close()/onCleanShutdown()
  // so `run1` stays `running` on disk and no test intervals leak against the closed DB.
  init.agent.close = async () => {};
  await init.close();

  // Boot #2 after crash #1: streak 1 (+0ms extra backoff).
  nowMs += 1_000;
  const hub2 = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
    now: () => nowMs,
    model: hangingModel(),
  });
  let hub2Closed = false;
  cleanups.push(() => (hub2Closed ? undefined : hub2.close()));
  hub2.projects.start();
  const afterCrash1 = hub2.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
  expect(afterCrash1?.crashRecoveries).toBe(1);
  expect(afterCrash1?.stallRecoveries).toBeUndefined();
  expect(afterCrash1?.checkinAt).toBe(nowMs + STARTUP_RECOVERY_BASE_DELAY_MS);
  expect(afterCrash1?.checkinCount).toBeUndefined();

  // Fire recovery tick -> real agent loop starts a hanging run, then simulate crash #2.
  nowMs += STARTUP_RECOVERY_BASE_DELAY_MS;
  hub2.projects.tick();
  await Bun.sleep(20);
  const runningAfter1 = hub2.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
  expect(runningAfter1?.lastRunStatus).toBe("running");
  expect(runningAfter1?.checkinCount).toBeUndefined();
  // Simulate crash #2: leave the live run `running` on disk while tearing down Hub timers.
  hub2.agent.close = async () => {};
  hub2Closed = true;
  await hub2.close();

  // Boot #3 after crash #2: streak 2 (+30s extra backoff).
  nowMs += 1_000;
  let toolCompleted: (() => void) | undefined;
  const toolCompletedPromise = new Promise<void>((resolve) => {
    toolCompleted = resolve;
  });
  const hub3 = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
    now: () => nowMs,
    model: toolThenHangModel(
      () => {
        nowMs += RESTART_PROGRESS_MIN_RUNTIME_MS;
      },
      () => toolCompleted?.(),
    ),
  });
  let hub3Closed = false;
  cleanups.push(() => (hub3Closed ? undefined : hub3.close()));
  hub3.projects.start();
  const afterCrash2 = hub3.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
  expect(afterCrash2?.crashRecoveries).toBe(2);
  expect(afterCrash2?.stallRecoveries).toBeUndefined();
  expect(afterCrash2?.checkinAt).toBe(
    nowMs + STARTUP_RECOVERY_BASE_DELAY_MS + RESTART_CRASH_BACKOFF_MS[0],
  );

  // Fire recovery tick -> scripted model invokes `think`, emitting a real `trace.step`
  // (`tool_result`, status `ok`) through `wireAgent` -> `projects.onTraceStep`, resetting streak live!
  nowMs += STARTUP_RECOVERY_BASE_DELAY_MS + RESTART_CRASH_BACKOFF_MS[0];
  hub3.projects.tick();
  await toolCompletedPromise;
  await Bun.sleep(20);
  const afterTool = hub3.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
  expect(afterTool?.lastRunStatus).toBe("running");
  expect(afterTool?.crashRecoveries).toBeUndefined();
  expect(afterTool?.stallRecoveries).toBeUndefined();

  // Graceful shutdown of hub3 while run is active, followed by 4 consecutive graceful restarts:
  // real `agent.close()` tags the running turn with `hub_restart`, runs `onCleanShutdown()`,
  // and every boot resumes at +0ms without pausing or incrementing checkinCount.
  hub3Closed = true;
  await hub3.close();

  for (let i = 0; i < 4; i += 1) {
    nowMs += 500;
    const nextHub = await assembleHub(testConfig({ dataDir }), {
      logger: silentLogger,
      now: () => nowMs,
      model: hangingModel(),
    });
    let closedNext = false;
    cleanups.push(() => (closedNext ? undefined : nextHub.close()));
    nextHub.projects.start();
    const resumed = nextHub.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
    expect(resumed?.state).toBe("working");
    expect(resumed?.checkinPrompt).toBe(RESTART_RECOVERY_PROMPT);
    expect(resumed?.checkinAt).toBe(nowMs + STARTUP_RECOVERY_BASE_DELAY_MS);
    expect(resumed?.crashRecoveries).toBeUndefined();
    expect(resumed?.stallRecoveries).toBeUndefined();
    expect(resumed?.checkinCount).toBeUndefined();

    // Advance and dispatch the resumed turn so the next graceful close interrupts a live run.
    nowMs += STARTUP_RECOVERY_BASE_DELAY_MS;
    nextHub.projects.tick();
    await Bun.sleep(20);
    const live = nextHub.projects.repo.get(BOOTSTRAP_USER_ID, task.id);
    expect(live?.lastRunStatus).toBe("running");
    expect(live?.checkinCount).toBeUndefined();

    closedNext = true;
    await nextHub.close();
  }
});
