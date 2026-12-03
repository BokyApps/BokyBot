/**
 * RF-12 startup-order regression: `projectUpdates` must be bound to the event stream
 * BEFORE `projectTicks.recover()` runs on Hub restart, so synchronous card moves and
 * failure escalations committed during boot recovery are observed by `projectUpdates`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CardId, defaultDevicePolicy, newId } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { silentLogger } from "../log.ts";
import { failedOutcome } from "../projects/card-outcome.ts";
import { testConfig } from "../testing.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("restart recovery observes synchronous card escalation and urgent update via projectUpdates", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rf12-recovery-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

  const first = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  first.storage.hubSettings.set("projects", true);

  const device = first.storage.devices.create(BOOTSTRAP_USER_ID, {
    id: newId("device"),
    name: "Host",
    kind: "desktop",
    status: "online",
    policy: { ...defaultDevicePolicy(), exec: "auto" },
    createdAt: 1000,
  });
  const project = first.projects.create(BOOTSTRAP_USER_ID, {
    goal: "Verify projectUpdates observes boot recovery",
    team: fixtures.devTeam,
    limits: { concurrency: 2, maxTurns: 200, maxAttempts: 20 },
    workspace: { deviceId: device.id },
  });
  const cardId = newId("card") as CardId;
  first.projects.savePlan(BOOTSTRAP_USER_ID, project.id, [
    {
      id: cardId,
      title: "Interrupted card",
      description: "Had an active run when the Hub stopped",
      doneWhen: "recovery escalates on top-tier failure",
      tier: "high",
      deps: [],
      tags: [],
    },
  ]);
  // Seed 1 prior failed outcome on a top-tier card so the interrupted-run failure during
  // boot recovery hits REVIEW_FAILURES_TO_ESCALATE synchronously and sets `needsYou`.
  first.projects.move(BOOTSTRAP_USER_ID, cardId, "in_progress");
  first.projects.recordOutcome(
    BOOTSTRAP_USER_ID,
    cardId,
    newId("run"),
    failedOutcome("prior failure"),
  );
  first.projects.recordRunFailure(BOOTSTRAP_USER_ID, cardId, "prior failure");
  first.storage.db
    .query(
      "UPDATE projects SET status = 'running' WHERE id = ? AND user_id = ?",
    )
    .run(project.id, BOOTSTRAP_USER_ID);
  first.storage.db
    .query(
      `INSERT INTO card_runs (run_id, user_id, project_id, card_id, checkpoint, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(newId("run"), BOOTSTRAP_USER_ID, project.id, cardId, 1000, 1000);

  const headBeforeRestart = first.storage.events.headSeq(BOOTSTRAP_USER_ID);
  await first.close();

  const second = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  cleanups.push(() => second.close());

  const recoveredCard = second.projects.repo.getCard(BOOTSTRAP_USER_ID, cardId);
  expect(recoveredCard?.needsYou).toBeDefined();

  // `projectUpdates.observe()` MUST have seen the committed recovery event(s), updating
  // update state and emitting an urgent `project.updated` summary.
  const newEvents = second.storage.events.list(BOOTSTRAP_USER_ID, {
    after: headBeforeRestart,
  });
  const urgentUpdates = newEvents.filter(
    (e) => e.type === "project.updated" && e.data.note?.kind === "urgent",
  );
  expect(urgentUpdates.length).toBeGreaterThanOrEqual(1);

  const state = second.projects.repo.getUpdateState(
    BOOTSTRAP_USER_ID,
    project.id,
  ) as { seq: number; needs: Record<string, string> } | null;
  expect(state).not.toBeNull();
  expect(state?.seq).toBeGreaterThan(headBeforeRestart);
  expect(state?.needs[cardId]).toBeTruthy();
});
