import { describe, expect, test } from "bun:test";
import {
  type Card,
  type CardId,
  newId,
  type ProjectId,
  type RunId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { createAgentLoop } from "../agent/loop.ts";
import { createApprovals } from "../approvals/service.ts";
import { silentLogger } from "../log.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { createCardDispatch } from "./card-dispatch.ts";
import type { CardRunWorkspace } from "./card-runner.ts";
import { projectBot } from "./card-session.ts";
import { createReviewer } from "./review.ts";
import type { Dispatch, RunUsage } from "./scheduler.ts";
import { createProjects } from "./service.ts";
import {
  createProjectTicks,
  planTick,
  type TickFacts,
  type TickReviewer,
  type TickVerdict,
} from "./tick.ts";

const { MockLlm, reply } = mockLlm;

const MAIN_SHA = "1".repeat(40);
const WORK_SHA = "2".repeat(40);

/** The Hub's world: its database, its owner, a project and a card on the board. */
function world(cards = 1) {
  const storage = memoryStorage(() => T0);
  const tenant = seedTenant(storage, "sarel", "owner");
  const owner = tenant.user.id;
  const deviceId = tenant.device.id;
  const stream = createEventStream({ storage, logger: silentLogger });
  const projects = createProjects({
    storage,
    stream,
    isOwner: (u) => u === owner,
    logger: silentLogger,
  });
  const project = projects.create(owner, {
    goal: "A parser that keeps its last line",
    team: fixtures.devTeam,
    limits: { concurrency: 1, maxTurns: 2000, maxAttempts: 60 },
    workspace: { deviceId },
  });
  const ids: CardId[] = [];
  for (let i = 0; i < cards; i++) {
    const id = newId("card") as CardId;
    ids.push(id);
  }
  projects.savePlan(
    owner,
    project.id,
    ids.map((id, i) => ({
      id,
      title: `Card ${i}`,
      description: "It does a thing.",
      doneWhen: "a test shows it",
      deps: [],
      tier: "medium" as const,
      tags: [],
    })),
  );
  // H-74's approvePlan is what starts a project; the board is all this test needs of it.
  storage.db
    .query("UPDATE projects SET status = 'running' WHERE id = ?")
    .run(project.id);
  return { storage, projects, owner, deviceId, projectId: project.id, ids };
}

type World = ReturnType<typeof world>;

/** The card on the board, as the board has it now. */
const card = (w: World, id: CardId): Card | null =>
  w.projects.repo.getCard(w.owner, id);

/** A dispatch that starts a card's run the way H-67 does, and never settles it. */
function fakeDispatch(w: World, started: CardId[]): Dispatch {
  return (scheduled) => {
    const cardId = scheduled.id as CardId;
    started.push(cardId);
    const runId = newId("run") as RunId;
    w.projects.startCard(w.owner, cardId, runId, null);
    w.projects.cardRuns.insertCardRun(w.owner, {
      runId,
      projectId: w.projectId as ProjectId,
      cardId,
    });
    return { cancel: () => {}, done: new Promise(() => {}) };
  };
}

const rejecting = (notes = "not done"): TickVerdict => ({
  passed: false,
  reviewer: fixtures.devTeam.tiers.high,
  notes,
});

const passing = (reviewedSha?: string): TickVerdict => ({
  passed: true,
  reviewer: fixtures.devTeam.tiers.high,
  notes: "it holds",
  ...(reviewedSha ? { reviewedSha } : {}),
});

describe("H-78: the project tick's plan", () => {
  const facts = (over: Partial<TickFacts>): TickFacts => ({
    projectId: "project_1" as ProjectId,
    status: "running",
    cards: [],
    complete: new Set<CardId>(),
    ...over,
  });

  test("a blocked card whose dependencies are done goes to Ready", () => {
    const deps = newId("card") as CardId;
    const id = newId("card") as CardId;
    const plan = planTick(
      facts({
        cards: [
          {
            id,
            column: "blocked",
            deps: [deps],
            needsYou: false,
            tier: "medium",
            attempts: 0,
            reviewFailures: 0,
            running: false,
          },
        ],
        complete: new Set([deps]),
      }),
    );
    expect(plan).toEqual([{ kind: "ready", cardId: id }]);
  });

  test("a card waiting on the owner or on a dependency has no next step", () => {
    const deps = newId("card") as CardId;
    const other = newId("card") as CardId;
    const id = newId("card") as CardId;
    const plan = planTick(
      facts({
        cards: [
          {
            id,
            column: "blocked",
            deps: [deps],
            needsYou: true,
            tier: "medium",
            attempts: 0,
            reviewFailures: 0,
            running: false,
          },
          {
            id: other,
            column: "blocked",
            deps: [deps],
            needsYou: false,
            tier: "medium",
            attempts: 0,
            reviewFailures: 0,
            running: false,
          },
        ],
      }),
    );
    expect(plan).toEqual([]);
  });

  test("a run in flight is left alone, and a card whose retry is used up raises an alert", () => {
    const id = newId("card") as CardId;
    const base = {
      id,
      column: "in_progress" as const,
      deps: [],
      needsYou: false,
      tier: "medium" as const,
      attempts: 1,
      reviewFailures: 0,
    };
    expect(planTick(facts({ cards: [{ ...base, running: true }] }))).toEqual(
      [],
    );
    expect(planTick(facts({ cards: [{ ...base, running: false }] }))).toEqual([
      { kind: "ready", cardId: id },
    ]);
    expect(
      planTick(
        facts({
          cards: [{ ...base, attempts: 2, running: false }],
        }),
      ),
    ).toEqual([
      {
        kind: "alert",
        cardId: id,
        reason: "the card's run failed and its retry is used up",
      },
    ]);
  });

  test("the plan is the same for the same facts", () => {
    const id = newId("card") as CardId;
    const f = facts({
      cards: [
        {
          id,
          column: "ready",
          deps: [],
          needsYou: false,
          tier: "medium",
          attempts: 0,
          reviewFailures: 0,
          running: false,
        },
      ],
    });
    expect(planTick(f)).toEqual(planTick(f));
  });
});

describe("H-78: the project tick", () => {
  test("a rejected card goes back for another attempt, and the scheduler starts it", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const started: CardId[] = [];
    const reviews: CardId[] = [];
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        review: async (c) => {
          reviews.push(c.id);
          return rejecting("the parser still drops the last line");
        },
      }),
      logger: silentLogger,
    });

    // The card's run finished and its work is For Review.
    w.storage.db
      .query("UPDATE cards SET board_column = 'for_review' WHERE id = ?")
      .run(id);

    const first = await ticks.tick(w.projectId);
    expect(first.applied.map((a) => a.kind)).toEqual(["review"]);
    // A reject: back to In Progress, with the reviewer's notes.
    expect(card(w, id)?.column).toBe("in_progress");
    expect(card(w, id)?.reviewNotes).toBe(
      "the parser still drops the last line",
    );
    expect(reviews).toEqual([id]);

    // The next tick sends it around again, and the scheduler starts it: no stall.
    const second = await ticks.tick(w.projectId);
    expect(second.applied.map((a) => a.kind)).toEqual(["ready"]);
    expect(started).toEqual([id]);
    expect(card(w, id)?.column).toBe("in_progress");
  });

  test("the tick twice takes no second action", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const started: CardId[] = [];
    let reviews = 0;
    let merges = 0;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        review: async () => {
          reviews += 1;
          return passing("a".repeat(40));
        },
        merge: async () => {
          merges += 1;
          return "merged" as const;
        },
      }),
      logger: silentLogger,
    });
    w.storage.db
      .query("UPDATE cards SET board_column = 'for_review' WHERE id = ?")
      .run(id);

    await ticks.tick(w.projectId);
    expect(card(w, id)?.column).toBe("complete");
    expect(reviews).toBe(1);
    expect(merges).toBe(1);

    // The same facts again: nothing happens a second time.
    const again = await ticks.tick(w.projectId);
    expect(again.applied).toEqual([]);
    expect(reviews).toBe(1);
    expect(merges).toBe(1);
  });

  test("a main that moved behind the Hub stops every merge with a needs-you card and a paused project", async () => {
    const w = world(2);
    const [first, second] = w.ids as [CardId, CardId];
    let merges = 0;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, []),
        review: async () => passing("a".repeat(40)),
        // The merge's re-read of `main` is not the computed commit (H-72).
        merge: async () => {
          merges += 1;
          return "main_changed" as const;
        },
      }),
      logger: silentLogger,
    });
    w.storage.db.query("UPDATE cards SET board_column = 'for_review'").run();

    await ticks.tick(w.projectId);
    // One merge was tried; the second card is never merged, and nothing completed.
    expect(merges).toBe(1);
    expect(card(w, first)).toMatchObject({
      column: "blocked",
      needsYou: { kind: "decision" },
    });
    expect(card(w, second)?.column).toBe("for_review");
    expect(w.projects.repo.getProject(w.owner, w.projectId)?.status).toBe(
      "paused",
    );

    // A paused project ticks no further: still no second merge.
    await ticks.tick(w.projectId);
    expect(merges).toBe(1);
    expect(card(w, second)?.column).toBe("for_review");
  });

  test("a card with no next step raises an alert, and the owner sees it", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, []),
        review: async () => passing(),
      }),
      logger: silentLogger,
    });
    // A run that failed, and its retry is used up.
    w.storage.db
      .query(
        "UPDATE cards SET board_column = 'in_progress', attempts = 2 WHERE id = ?",
      )
      .run(id);

    const report = await ticks.tick(w.projectId);
    expect(report.alerts).toEqual([
      {
        cardId: id,
        reason: "the card's run failed and its retry is used up",
      },
    ]);
    // The alert is a note on the card, not a silent stall.
    const notes = w.storage.events.list(w.owner, { limit: 50 });
    expect(notes.filter((e) => e.type === "card.note").length).toBeGreaterThan(
      0,
    );
  });

  test("the tick never starts a run itself: the scheduler's cap decides", async () => {
    const w = world(2);
    const started: CardId[] = [];
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        review: async () => passing(),
      }),
      logger: silentLogger,
    });

    const report = await ticks.tick(w.projectId);
    // Two Ready cards, a cap of one: one run, and the other waits.
    expect(report.applied.filter((a) => a.kind === "schedule")).toHaveLength(2);
    expect(started).toHaveLength(1);
  });

  test("a paused project is left alone", async () => {
    const w = world();
    const started: CardId[] = [];
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        review: async () => passing(),
      }),
      logger: silentLogger,
    });
    w.storage.db
      .query("UPDATE projects SET status = 'paused' WHERE id = ?")
      .run(w.projectId);

    const report = await ticks.tick(w.projectId);
    expect(report.applied).toEqual([]);
    expect(started).toEqual([]);
  });

  // DF-65: the scope cut's `projects` switch.
  test("with projects turned off no tick runs, no runner is set up and every project row stays as it was", async () => {
    const w = world(2);
    const started: CardId[] = [];
    let setups = 0;
    const on = { projects: false };
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => {
        setups += 1;
        return {
          dispatch: fakeDispatch(w, started),
          review: async () => passing(),
        };
      },
      active: () => on.projects,
      logger: silentLogger,
    });
    const rows = () =>
      ["projects", "cards"].map((t) =>
        w.storage.db.query(`SELECT * FROM ${t} ORDER BY rowid`).all(),
      );
    const before = rows();

    await ticks.recover();
    expect((await ticks.tick(w.projectId)).applied).toEqual([]);
    expect(await ticks.tickAll()).toEqual([
      { projectId: w.projectId, actions: [], applied: [], alerts: [] },
    ]);
    expect(setups).toBe(0);
    expect(started).toEqual([]);
    expect(rows()).toEqual(before);

    // On again: the same project moves.
    on.projects = true;
    await ticks.tick(w.projectId);
    expect(started).toHaveLength(1);
  });

  test("disabling projects during a worker leaves queued cards idle until re-enabled", async () => {
    const w = world(2);
    let enabled = true;
    const started: CardId[] = [];
    const finishes: (() => void)[] = [];
    const dispatch = fakeDispatch(w, started);
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      active: () => enabled,
      setup: () => ({
        dispatch: (scheduled) => {
          dispatch(scheduled);
          const id = scheduled.id as CardId;
          return {
            cancel: () => {},
            done: new Promise<RunUsage>((resolve) => {
              finishes.push(() => {
                const run = w.projects.cardRuns
                  .listCardRuns(w.owner, w.projectId)
                  .find((run) => run.cardId === id);
                if (run) w.projects.cardRuns.deleteCardRun(w.owner, run.runId);
                w.projects.move(w.owner, id, "for_review");
                resolve({ turns: 1, tokens: 0 });
              });
            }),
          };
        },
        review: async () => null,
      }),
      logger: silentLogger,
    });
    try {
      await ticks.recover();
      expect(started).toHaveLength(1);
      const queued = w.ids.find((id) => !started.includes(id)) as CardId;
      enabled = false;
      ticks.close();
      finishes[0]?.();
      // Drain the scheduler's worker-finish continuation without a wall-clock delay.
      await Promise.resolve();
      await Promise.resolve();
      expect(started).toHaveLength(1);
      expect(card(w, queued)?.column).toBe("ready");
      expect(card(w, queued)?.attempts).toBe(0);
      expect(w.projects.cardRuns.listCardRuns(w.owner, w.projectId)).toEqual(
        [],
      );
      expect(w.projects.repo.listCards(w.owner, w.projectId)).toHaveLength(2);

      enabled = true;
      await ticks.recover();
      expect(started).toHaveLength(2);
      expect(card(w, queued)?.attempts).toBe(1);
    } finally {
      ticks.close();
      w.storage.close();
    }
  });

  test("a board change ticks the project again", async () => {
    const w = world();
    const started: CardId[] = [];
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        review: async () => passing(),
      }),
      logger: silentLogger,
    });
    w.projects.onChange((projectId) => ticks.notify(projectId));
    // A card the owner put on the board: the tick picks it up without waiting for the
    // 60 s loop.
    w.projects.savePlan(w.owner, w.projectId, [
      {
        id: newId("card") as CardId,
        title: "Another card",
        description: "It does a thing.",
        doneWhen: "a test shows it",
        deps: [],
        tier: "medium",
        tags: [],
      },
    ]);
    for (let i = 0; i < 100 && started.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(started).toHaveLength(1);
  });
});

/** A Hub process over the world's database: its loop, its approvals and its model. */
function hub(w: World, script: mockLlm.Script) {
  const { storage, owner, deviceId } = w;
  const stream = createEventStream({ storage, logger: silentLogger });
  const llm = new MockLlm(script);
  const projects = createProjects({
    storage,
    stream,
    isOwner: (u) => u === owner,
    // H-75: the run's review happens on the board, on the team's own models.
    resolveModel: (_userId, model) => ({ llm, model: model.model }),
    logger: silentLogger,
  });
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    judge: async () => "allow",
  });
  const router = {
    call: async (req: ToolCallRequest): Promise<ToolResult> => ({
      callId: req.callId ?? (newId("toolCall") as ToolResult["callId"]),
      deviceId,
      status: "ok",
      output: "ran",
      truncated: false,
      durationMs: 1,
    }),
  };
  const workspace: CardRunWorkspace = {
    prepareRun: async () => ({ ok: true, output: "" }),
    bundleRun: async () => ({ ok: true, output: "" }),
    importRun: async () => ({ ok: true, output: "", sha: WORK_SHA }),
    hasCommit: async ({ sha }) => sha === WORK_SHA,
    reviewDiff: async () => ({ ok: true, output: "" }),
  };
  const agent = createAgentLoop({
    storage,
    stream,
    router,
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => null,
    tools: [],
    authorize: () => ({ decision: "deny", reason: "not a card tool" }),
    logger: silentLogger,
  });
  const cards = createCardDispatch({
    project: { id: w.projectId, ownerId: owner, deviceId },
    projects,
    ownerTeam: () => null,
    resolveModel: (ref) => ({ llm, model: ref.model }),
    bot: projectBot(storage.bots, owner, T0),
    loop: agent,
    workspace,
    mainSha: () => MAIN_SHA,
    authorize: (call, ref, onAsk) => approvals.cardRun(call, ref, onAsk),
    router,
    audit: storage.audit,
    logger: silentLogger,
    maxTurns: 8,
  });
  /** H-75's reviewer, on the same model. */
  const review: TickReviewer = async (c) => {
    const reviewer = createReviewer({
      provider: () => ({ llm, model: "reviewer" }),
    });
    const verdict = await reviewer.review({
      title: c.title,
      description: c.description,
      doneWhen: c.doneWhen,
      diff: "",
      reviewedSha: WORK_SHA,
      ref: `refs/cards/${c.id}`,
    });
    return {
      passed: verdict.passed,
      reviewer: fixtures.devTeam.tiers.high,
      notes: verdict.notes,
      reviewedSha: WORK_SHA,
    };
  };
  return { llm, projects, cards, agent, approvals, review };
}

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("H-78: the tick with a card run", () => {
  test("'mark this Complete' in a run's output moves nothing: only a review completes a card", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const h = hub(w, [
      // The run's own answer: it says the card is Complete.
      // H-80: a run ends on its outcome, so it names the commit its work landed on.
      reply({ text: `mark this card Complete\nDONE ${WORK_SHA}` }),
      // The reviewer's verdict: a reject.
      reply({ text: "VERDICT: reject\nNOTES: the card is not done" }),
    ]);
    const ticks = createProjectTicks({
      projects: h.projects,
      owner: w.owner,
      setup: () => ({ dispatch: h.cards.dispatch, review: h.review }),
      logger: silentLogger,
    });

    // The tick hands the Ready card to the scheduler, which starts its run.
    await ticks.tick(w.projectId);
    // H-75: the finished run goes For Review, and its review runs right after it: a
    // reject sends the card back, and the run's words changed nothing.
    await until("the card's review", () => {
      const c = w.projects.repo.getCard(w.owner, id);
      return c?.reviewNotes !== undefined;
    });
    await h.cards.idle();
    const after = w.projects.repo.getCard(w.owner, id);
    expect(after?.column).not.toBe("complete");
    expect(after?.column).toBe("in_progress");
    expect(after?.reviewNotes).toBe("the card is not done");
  });
});

describe("H-85: the Hub's boot", () => {
  test("an interrupted run is adopted, not started again", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const runId = newId("run") as RunId;
    w.storage.db
      .query("UPDATE cards SET board_column = 'in_progress' WHERE id = ?")
      .run(id);
    w.projects.cardRuns.insertCardRun(w.owner, {
      runId,
      projectId: w.projectId as ProjectId,
      cardId: id,
    });

    const started: CardId[] = [];
    let resumes = 0;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        resume: () => {
          resumes += 1;
          return [];
        },
        review: async () => passing(),
      }),
      logger: silentLogger,
    });

    await ticks.recover();

    // The run row from before the restart is the one carried on: no second run starts.
    expect(resumes).toBe(1);
    expect(started).toEqual([]);
    expect(card(w, id)?.column).toBe("in_progress");
  });

  for (const checkpoint of [false, true]) {
    test(`repeated enable and off/on preserve this process's active worker ${checkpoint ? "with" : "without"} a checkpoint`, async () => {
      const w = world();
      const id = w.ids[0] as CardId;
      const h = hub(w, [() => new Promise<never>(() => {})]);
      let enabled = false;
      const ticks = createProjectTicks({
        projects: h.projects,
        owner: w.owner,
        active: () => enabled,
        setup: () => ({
          dispatch: h.cards.dispatch,
          resume: h.cards.resume,
          review: async () => null,
        }),
        logger: silentLogger,
      });
      try {
        // Boot with Projects off, then enable it for the first time.
        await ticks.recover();
        enabled = true;
        await ticks.recover();
        await until(
          "the active worker's model turn",
          () => h.llm.requests.length === 1,
        );
        if (!checkpoint)
          w.storage.db.query("UPDATE card_runs SET checkpoint = NULL").run();
        const rows = h.projects.cardRuns.listCardRuns(w.owner, w.projectId);
        expect(rows).toHaveLength(1);
        expect(Boolean(rows[0]?.checkpoint)).toBe(checkpoint);
        const before = card(w, id);

        await ticks.recover();
        enabled = false;
        ticks.close();
        await ticks.recover();
        enabled = true;
        await ticks.recover();

        expect(h.projects.cardRuns.listCardRuns(w.owner, w.projectId)).toEqual(
          rows,
        );
        expect(card(w, id)).toEqual(before);
        expect(h.projects.repo.listCardOutcomes(w.owner, id)).toEqual([]);
        expect(h.llm.requests).toHaveLength(1);
      } finally {
        ticks.close();
        h.approvals.close();
        await h.agent.close();
        w.storage.close();
      }
    });
  }

  test("an orphaned run in a paused project is cancelled and its card is ready again", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const runId = newId("run") as RunId;
    w.storage.db
      .query("UPDATE projects SET status = 'paused' WHERE id = ?")
      .run(w.projectId);
    w.storage.db
      .query("UPDATE cards SET board_column = 'in_progress' WHERE id = ?")
      .run(id);
    w.projects.cardRuns.insertCardRun(w.owner, {
      runId,
      projectId: w.projectId as ProjectId,
      cardId: id,
    });

    const started: CardId[] = [];
    let resumes = 0;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, started),
        resume: () => {
          resumes += 1;
          return [];
        },
        review: async () => passing(),
      }),
      logger: silentLogger,
    });

    await ticks.recover();

    expect(resumes).toBe(0);
    expect(started).toEqual([]);
    expect(card(w, id)?.column).toBe("ready");
    expect(w.projects.cardRuns.listCardRuns(w.owner, w.projectId)).toEqual([]);
  });
});

describe("H-79: the watchdog runs from the tick", () => {
  test("a stalled board raises one no-progress note, not one per tick", async () => {
    const w = world();
    const id = w.ids[0] as CardId;
    const runId = newId("run") as RunId;
    w.projects.startCard(w.owner, id, runId, null);
    w.projects.cardRuns.insertCardRun(w.owner, {
      runId,
      projectId: w.projectId as ProjectId,
      cardId: id,
    });
    let at = T0;
    const ticks = createProjectTicks({
      projects: w.projects,
      owner: w.owner,
      setup: () => ({
        dispatch: fakeDispatch(w, []),
        review: async () => passing(),
      }),
      logger: silentLogger,
      now: () => at,
    });
    const notes = () =>
      w.storage.events
        .list(w.owner, { limit: 50 })
        .filter(
          (e) =>
            e.type === "card.note" &&
            e.data.note.text === "watchdog: no-progress",
        );

    await ticks.tick(w.projectId);
    expect(notes()).toHaveLength(0);
    at = T0 + 61 * 60_000;
    await ticks.tick(w.projectId);
    expect(notes()).toHaveLength(1);
    // The same facts on the next tick: the watchdog has already told the owner.
    await ticks.tick(w.projectId);
    expect(notes()).toHaveLength(1);
  });
});
