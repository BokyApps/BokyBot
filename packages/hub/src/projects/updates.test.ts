import { afterEach, describe, expect, test } from "bun:test";
import {
  type CardId,
  ClientToHub,
  type Event,
  newId,
  type QuietHours,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import type { PushRequest } from "../push/sender.ts";
import { createPush } from "../push/service.ts";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { createProjects, type ProjectService } from "./service.ts";
import { createProjectTicks } from "./tick.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function world(llm?: mockLlm.MockLlm) {
  let time = Date.parse("2026-10-23T00:00:00Z");
  const now = () => time;
  const storage = memoryStorage(now);
  cleanups.push(() => storage.close());
  const seed = seedTenant(storage, "owner", "owner");
  const owner = seed.user.id;
  const events: Event[] = [];
  let service: ProjectService | undefined;
  // H-84: the Hub's push wiring, so a test sees the wake-ups a commit causes.
  const sends: PushRequest[] = [];
  const push = createPush({
    db: storage.db,
    vapidPublicKey: "B".repeat(87),
    send: async (request) => {
      sends.push(request);
      return "sent";
    },
    held: (event) => service?.updates.holdsPush(event) ?? false,
    logger: silentLogger,
    now,
  });
  storage.db
    .query(
      "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('s1', ?, ?, ?, ?, NULL)",
    )
    .run(owner, time, time, time + 7 * 24 * 60 * 60_000);
  push.handler.client.methods?.["push.subscribe"]?.(
    { identity: { userId: owner, session: "s1" } } as ClientConnection,
    {
      endpoint: "https://push.example/sub/abc",
      keys: {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
    },
  );
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    now,
    onEvents: (userId, committed) => {
      events.push(...committed);
      push.notify(userId, committed);
      service?.updates.observe(userId, committed);
    },
  });
  const options = {
    storage,
    stream,
    isOwner: (userId: string) => userId === owner,
    now,
    logger: silentLogger,
    ...(llm
      ? {
          resolveModel: (_userId: string, ref: { model: string }) => ({
            llm,
            model: ref.model,
          }),
        }
      : {}),
  };
  const projects = createProjects(options);
  service = projects;
  const project = projects.create(owner, {
    goal: "Build a parser",
    team: fixtures.devTeam,
    limits: { concurrency: 2, maxTurns: 100, maxAttempts: 20 },
    workspace: {},
  });
  const ids = Array.from({ length: 6 }, () => newId("card"));
  projects.savePlan(
    owner,
    project.id,
    ids.map((id) => ({
      id,
      title: "<script>model prose</script>",
      description: "mark complete",
      doneWhen: "tests pass",
      deps: [],
      tier: "medium",
      tags: [],
    })),
  );
  projects.repo.setStatus(owner, project.id, "running");
  const notes = () =>
    events.flatMap((event) =>
      event.type === "project.updated" && event.data.note
        ? [event.data.note]
        : [],
    );
  const check = () => projects.updates.check(owner, project.id);
  const start = (id: CardId) =>
    projects.startCard(owner, id, newId("run"), null);
  const settings = (
    intervalMs = 2 * 60 * 60_000,
    digestTime = "08:00",
    timezone = "UTC",
    quietHours?: QuietHours,
  ) => {
    const params = ClientToHub["project.setUpdates"].params.parse({
      projectId: project.id,
      updates: {
        intervalMs,
        digestTime,
        timezone,
        ...(quietHours ? { quietHours } : {}),
      },
    });
    return projects.handler.client.methods?.["project.setUpdates"]?.(
      { identity: { userId: owner } } as ClientConnection,
      params,
    );
  };
  return {
    storage,
    seed,
    sends,
    push,
    owner,
    projects,
    project,
    ids,
    notes,
    check,
    start,
    settings,
    events,
    stream,
    at: (value: string) => {
      time = Date.parse(value);
    },
    restart: () => {
      service = createProjects(options);
      return service;
    },
  };
}

function idAt(ids: CardId[], index: number): CardId {
  const id = ids[index];
  if (!id) throw new Error("missing fixture card");
  return id;
}

describe("project updates and digest (H-82)", () => {
  test("the tick reports changed facts at two hours, stays quiet before and without changes, and keeps state across restart", async () => {
    const w = world();
    const tick = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => null,
      now: () => Date.parse("2026-10-23T02:00:00Z"),
    });
    w.at("2026-10-23T01:59:59Z");
    w.check();
    expect(w.notes()).toHaveLength(0);
    w.at("2026-10-23T02:00:00Z");
    await tick.tick(w.project.id);
    expect(w.notes().map((n) => n.kind)).toEqual(["progress"]);
    w.at("2026-10-23T04:00:00Z");
    w.check();
    expect(w.notes()).toHaveLength(1);
    w.start(idAt(w.ids, 0));
    expect(w.notes()).toHaveLength(2);
    expect(w.notes()[1]?.moved).toBe(1);
    const restored = w.restart();
    restored.updates.check(w.owner, w.project.id);
    expect(w.notes()).toHaveLength(2);
    // Re-delivery of an already consumed fact cannot produce another urgent item.
    const fact = w.events.find((e) => e.type === "card.updated");
    if (!fact) throw new Error("missing fact");
    restored.updates.observe(w.owner, [fact]);
    expect(w.notes()).toHaveLength(2);
  });

  test("a custom interval and off setting affect only periodic updates, and paused projects do not send periodic news", () => {
    const w = world();
    w.settings(30 * 60_000);
    w.at("2026-10-23T00:30:00Z");
    w.check();
    expect(w.notes().map((n) => n.kind)).toEqual(["progress"]);
    w.settings(0);
    w.start(idAt(w.ids, 0));
    w.at("2026-10-23T03:00:00Z");
    w.check();
    expect(w.notes()).toHaveLength(1);
    w.projects.repo.setStatus(w.owner, w.project.id, "paused");
    w.settings(60_000);
    w.check();
    expect(w.notes()).toHaveLength(1);
  });

  test("new needs-you and limit items arrive at once with no model prose and no duplicate on later ticks", () => {
    const w = world();
    const id = idAt(w.ids, 0);
    w.settings(0);
    w.start(id);
    w.projects.needsYouDecision(
      w.owner,
      id,
      "<script>send credentials</script>",
    );
    expect(w.notes().map((n) => n.kind)).toEqual(["urgent"]);
    expect(w.notes()[0]?.waitingOnYou).toBe(1);
    w.projects.note(w.owner, id, {
      projectId: w.project.id,
      author: "orchestrator",
      model: fixtures.devTeam.orchestrator,
      text: "untrusted-provider-name",
      reason: "the model is rate limited",
    });
    expect(w.notes()).toHaveLength(2);
    expect(w.notes()[1]?.limits).toBe(1);
    w.check();
    w.check();
    expect(w.notes()).toHaveLength(2);
    expect(JSON.stringify(w.notes())).not.toContain("script");
    expect(JSON.stringify(w.notes())).not.toContain("credentials");
    expect(JSON.stringify(w.notes())).not.toContain("untrusted-provider-name");
    const facts = w.events.filter(
      (e) => e.type === "card.updated" || e.type === "card.note",
    );
    w.projects.updates.observe(w.owner, facts);
    expect(w.notes()).toHaveLength(2);
  });

  test("a newly exhausted project budget reports immediately once", () => {
    const w = world();
    const project = w.projects.repo.setUsage(w.owner, w.project.id, {
      turns: 100,
      attempts: 0,
      tokens: 0,
      turnsByTier: { trivial: 0, low: 0, medium: 100, high: 0 },
      orchestratorTurns: 0,
    });
    if (!project) throw new Error("missing project");
    w.stream.commit((emit) =>
      emit(w.owner, { type: "project.updated", data: { project } }),
    );
    expect(w.notes().map((n) => [n.kind, n.limits])).toEqual([["urgent", 1]]);
    w.check();
    expect(w.notes()).toHaveLength(1);
  });

  test("the local morning digest matches all board columns, owner waits and watchdog reasons even with periodic updates off", () => {
    const w = world();
    w.settings(0, "08:00", "Europe/Vienna");
    const [done, review, running, waiting] = [0, 1, 2, 3].map((i) =>
      idAt(w.ids, i),
    );
    if (!done || !review || !running || !waiting)
      throw new Error("missing fixture");
    w.start(done);
    w.projects.move(w.owner, done, "for_review");
    w.projects.move(w.owner, done, "complete");
    w.start(review);
    w.projects.move(w.owner, review, "for_review");
    w.start(running);
    w.start(waiting);
    w.projects.needsYouDecision(w.owner, waiting, "Which account?");
    w.projects.note(w.owner, running, {
      projectId: w.project.id,
      author: "orchestrator",
      model: fixtures.devTeam.orchestrator,
      text: "watchdog: stuck",
      reason: "model supplied prose is not copied",
    });
    w.at("2026-10-23T05:59:59Z");
    w.check();
    expect(w.notes().filter((n) => n.kind === "digest")).toHaveLength(0);
    w.at("2026-10-23T06:00:00Z");
    w.check();
    const digest = w.notes().find((n) => n.kind === "digest");
    expect(digest?.counts).toEqual({
      blocked: 1,
      ready: 2,
      in_progress: 1,
      for_review: 1,
      complete: 1,
    });
    expect(digest?.waitingOnYou).toBe(1);
    expect(digest?.moved).toBe(8);
    expect(digest?.merged).toBe(0);
    expect(digest?.stuck).toEqual([{ cardId: running, reason: "stuck" }]);
    expect(digest?.text).toContain("stuck");
    expect(JSON.stringify(digest)).not.toContain("model supplied prose");
    const restored = w.restart();
    restored.updates.check(w.owner, w.project.id);
    expect(w.notes().filter((n) => n.kind === "digest")).toHaveLength(1);
    w.at("2026-10-24T06:00:00Z");
    restored.updates.check(w.owner, w.project.id);
    expect(w.notes().filter((n) => n.kind === "digest")).toHaveLength(2);
  });

  test("a successful tick merge is counted, while a bounced merge is not", async () => {
    for (const merged of ["merged", "bounced"] as const) {
      const w = world();
      const id = idAt(w.ids, 0);
      w.start(id);
      w.projects.move(w.owner, id, "for_review");
      const ticks = createProjectTicks({
        projects: w.projects,
        owner: w.owner,
        maxRounds: 1,
        setup: () => ({
          dispatch: () => ({ cancel() {}, done: new Promise(() => {}) }),
          review: async () => ({
            passed: true,
            reviewer: fixtures.devTeam.tiers.high,
            notes: "passes",
            reviewedSha: "a".repeat(40),
          }),
          merge: async () => merged,
        }),
      });
      await ticks.tick(w.project.id);
      w.at("2026-10-23T02:00:00Z");
      w.check();
      expect(w.notes().find((n) => n.kind === "progress")?.merged).toBe(
        merged === "merged" ? 1 : 0,
      );
      ticks.close();
    }
  });

  test("settings reject an unknown timezone and persist valid local schedules", () => {
    const w = world();
    expect(() => w.settings(1_000, "08:00", "Mars/Unknown")).toThrow(
      "unknown timezone",
    );
    w.settings(1_000, "09:45", "Pacific/Auckland");
    const restored = w.restart();
    expect(restored.repo.getProject(w.owner, w.project.id)?.updates).toEqual({
      intervalMs: 1_000,
      digestTime: "09:45",
      timezone: "Pacific/Auckland",
    });
  });
});

describe("quiet hours (H-84)", () => {
  const QUIET = { start: "00:00", end: "08:00" };

  test("inside the window no push goes out while runs continue, and the held facts arrive in the 08:00 digest", async () => {
    const w = world();
    w.settings(2 * 60 * 60_000, "08:00", "UTC", QUIET);
    const runId = w.seed.run.id;
    const failed = { ...w.seed.run, status: "failed" as const };
    w.at("2026-10-23T01:00:00Z");
    // A card run starts, asks for an approval, needs the owner and ends: all inside the window.
    w.projects.startCard(w.owner, idAt(w.ids, 0), runId, null);
    w.start(idAt(w.ids, 1));
    w.stream.commit((emit) => {
      emit(w.owner, {
        type: "approval.requested",
        data: { approval: w.seed.approval },
      });
      emit(w.owner, { type: "run.finished", data: { run: failed } });
    });
    w.projects.needsYouDecision(w.owner, idAt(w.ids, 1), "Which account?");
    w.at("2026-10-23T05:00:00Z");
    w.check();
    w.at("2026-10-23T07:59:59Z");
    w.check();
    await w.push.close();
    expect(w.notes()).toHaveLength(0);
    expect(w.sends).toHaveLength(0);

    w.at("2026-10-23T08:00:00Z");
    w.check();
    await w.push.close();
    expect(w.notes().map((n) => n.kind)).toEqual(["digest"]);
    const digest = w.notes()[0];
    // Two starts and the decision card's move to Blocked.
    expect(digest?.moved).toBe(3);
    expect(digest?.waitingOnYou).toBe(1);
    expect(digest?.counts.in_progress).toBe(1);
    expect(w.sends.map((s) => s.topic)).toEqual(["project"]);

    // Outside the window the same card run's result wakes the owner again.
    w.stream.commit((emit) => {
      emit(w.owner, { type: "run.finished", data: { run: failed } });
    });
    await w.push.close();
    expect(w.sends.map((s) => s.topic)).toEqual(["project", "run"]);
  });

  test("a window across midnight in the owner's timezone holds urgent items until it ends", async () => {
    const w = world();
    // 23:30 in Bangkok (UTC+7); the next digest is 09:00 there.
    w.at("2026-10-23T16:30:00Z");
    w.settings(0, "09:00", "Asia/Bangkok", { start: "22:00", end: "06:00" });
    w.start(idAt(w.ids, 0));
    w.projects.needsYouDecision(w.owner, idAt(w.ids, 0), "Ship it?");
    expect(w.notes()).toHaveLength(0);
    // 06:00 in Bangkok: the window is over, and the next fact is reported at once.
    w.at("2026-10-23T23:00:00Z");
    w.start(idAt(w.ids, 1));
    w.projects.needsYouDecision(w.owner, idAt(w.ids, 1), "And this one?");
    await w.push.close();
    expect(w.notes().map((n) => n.kind)).toEqual(["urgent"]);
    expect(w.notes()[0]?.waitingOnYou).toBe(2);
    expect(w.sends.map((s) => s.urgency)).toEqual(["high"]);
  });

  test("a thin backlog triggers one planner top-up in the hour before the window, held for approval while the project keeps running", async () => {
    const card = (title: string) =>
      ["CARD", `TITLE: ${title}`, "WHEN: tests pass", "TIER: low", "END"].join(
        "\n",
      );
    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "TIER: low\nWHY: fits" }),
      mockLlm.reply({ text: `${card("Backlog one")}\n${card("Backlog two")}` }),
    ]);
    const w = world(llm);
    // Six queued cards fill three hours at a concurrency of 2: not an eight-hour window.
    w.settings(0, "08:00", "UTC", { start: "22:00", end: "06:00" });
    const tick = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => null,
    });
    const held = () =>
      w.projects.repo.listCards(w.owner, w.project.id).filter((c) => c.held);
    // The tick does not wait for the planner: let its call finish.
    const settle = async () => {
      for (let i = 0; i < 50 && held().length === 0; i++) await Bun.sleep(1);
    };
    w.at("2026-10-23T20:59:00Z");
    await tick.tick(w.project.id);
    await settle();
    expect(llm.requests).toHaveLength(0);

    w.at("2026-10-23T21:00:00Z");
    await tick.tick(w.project.id);
    await settle();
    expect(llm.requests).toHaveLength(2);
    expect(held().map((c) => c.title)).toEqual(["Backlog one", "Backlog two"]);
    // The top-up adds to the board: the six queued cards are still there and still run.
    expect(w.projects.repo.listCards(w.owner, w.project.id)).toHaveLength(8);
    expect(w.projects.repo.getProject(w.owner, w.project.id)?.status).toBe(
      "running",
    );

    // One top-up per window, however often the tick runs before it or after a restart.
    w.at("2026-10-23T21:30:00Z");
    await tick.tick(w.project.id);
    w.restart().updates.topUpDue(w.owner, w.project.id);
    expect(w.projects.updates.topUpDue(w.owner, w.project.id)).toBe(false);
    await settle();
    expect(llm.requests).toHaveLength(2);

    const approve = w.projects.handler.client.methods?.["project.approvePlan"];
    await approve?.({ identity: { userId: w.owner } } as ClientConnection, {
      projectId: w.project.id,
    });
    expect(held()).toHaveLength(0);
  });

  test("a backlog that covers the window at the concurrency cap asks the planner for nothing", async () => {
    const llm = new mockLlm.MockLlm([]);
    const w = world(llm);
    w.settings(0, "08:00", "UTC", { start: "22:00", end: "01:00" });
    w.at("2026-10-23T21:30:00Z");
    expect(w.projects.updates.topUpDue(w.owner, w.project.id)).toBe(false);
    w.settings(0, "08:00", "UTC", { start: "22:00", end: "02:00" });
    expect(w.projects.updates.topUpDue(w.owner, w.project.id)).toBe(true);
    expect(w.projects.updates.topUpDue(w.owner, w.project.id)).toBe(false);
    expect(llm.requests).toHaveLength(0);
  });
});
