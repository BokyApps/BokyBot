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
import { HUB_RESTART_ERROR_CODE } from "./agent/runs/shared.ts";
import { assembleHub } from "./assemble.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import { silentLogger } from "./log.ts";
import { RESTART_RECOVERY_PROMPT, tasksRepo } from "./projects/index.ts";
import { openStorage } from "./storage/index.ts";
import { testConfig } from "./testing.ts";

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
  expect(recovered?.stallRecoveries).toBe(1);
  expect(recovered?.checkinAt).toBeGreaterThan(Date.now());

  // A graceful close with nothing running leaves the scheduled recovery as it is.
  secondClosed = true;
  await second.close();
  const after = openStorage({ dir: dataDir });
  cleanups.push(() => after.close());
  const kept = tasksRepo(after.db).get(BOOTSTRAP_USER_ID, task.id);
  expect(kept?.checkinAt).toBe(recovered?.checkinAt);
});
