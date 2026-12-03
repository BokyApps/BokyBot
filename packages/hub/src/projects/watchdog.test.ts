import { describe, expect, test } from "bun:test";
import type {
  CardColumn,
  CardId,
  DevTier,
  ProjectId,
  RunId,
} from "@bokybot/protocol";
import {
  createWatchdog,
  isZeroResult,
  type WatchdogCard,
  type WatchdogFacts,
  type WatchdogFinishedRun,
} from "./watchdog.ts";

const PROJECT = "prj_1" as ProjectId;
const CARD = "crd_1" as CardId;
const RUN = "run_1" as RunId;

function card(overrides: Partial<WatchdogCard> = {}): WatchdogCard {
  return {
    id: CARD,
    column: "ready" as CardColumn,
    tier: "medium" as DevTier,
    deps: [],
    needsYou: false,
    running: false,
    ...overrides,
  };
}

function facts(overrides: Partial<WatchdogFacts> = {}): WatchdogFacts {
  return {
    projectId: PROJECT,
    status: "running",
    cards: [card()],
    complete: new Set<CardId>(),
    concurrency: 2,
    running: 0,
    ...overrides,
  };
}

function clock(start = 1_000_000): {
  now: () => number;
  advance: (ms: number) => void;
} {
  let at = start;
  return { now: () => at, advance: (ms) => (at += ms) };
}

describe("H-79: the progress watchdog fires each condition once", () => {
  test("no-progress fires once after the threshold and again after a transition", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const ready = facts();

    expect(dog.check(ready)).toEqual([]);
    time.advance(61 * 60_000);
    const first = dog.check(ready).filter((e) => e.condition === "no-progress");
    expect(first).toHaveLength(1);
    expect(first[0]?.reason).toContain("60 min");
    expect(dog.check(ready)).toEqual([]);

    const moved = facts({
      cards: [
        card({
          column: "in_progress",
          running: true,
          runUpdatedAt: time.now(),
        }),
      ],
    });
    expect(dog.check(moved)).toEqual([]);
    time.advance(61 * 60_000);
    expect(
      dog.check(moved).filter((e) => e.condition === "no-progress"),
    ).toHaveLength(1);
  });

  test("a paused project raises no alert for time passing, and none on resume afterwards", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const ready = facts({ running: 0, concurrency: 2 });
    // Ten minutes of real activity before the pause: the watchdog has state.
    expect(dog.check(ready)).toEqual([]);

    const paused = facts({ status: "paused", cards: ready.cards });
    expect(dog.check(paused)).toEqual([]);
    time.advance(61 * 60_000);
    expect(dog.check(paused)).toEqual([]);

    // Back to running over the untouched board: the pause was not a stall, so the
    // first tick after the resume is quiet and the alert only re-arms over its own
    // 60 minutes of stalled time from now on.
    const resumed = facts({ status: "running", cards: ready.cards });
    expect(dog.check(resumed)).toEqual([]);
    time.advance(61 * 60_000);
    expect(
      dog.check(resumed).filter((e) => e.condition === "no-progress"),
    ).toHaveLength(1);
  });

  test("idle fires once with a runnable card and a free slot", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const idle = facts({ running: 0, concurrency: 2 });

    expect(dog.check(idle)).toEqual([]);
    time.advance(11 * 60_000);
    expect(dog.check(idle).map((e) => e.condition)).toEqual(["idle"]);
    expect(dog.check(idle)).toEqual([]);
  });

  test("a project with nothing runnable raises no idle alert", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const nothing = facts({
      cards: [
        card({ column: "blocked" }),
        card({ id: "crd_2" as CardId, column: "complete" }),
      ],
    });
    for (let i = 0; i < 3; i++) {
      time.advance(60 * 60_000);
      expect(dog.check(nothing)).toEqual([]);
    }
  });

  test("a stuck run is restarted once and a second stuck run needs the owner", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const stuck = facts({
      cards: [
        card({
          column: "in_progress",
          running: true,
          runId: RUN,
          runUpdatedAt: time.now(),
        }),
      ],
    });

    expect(dog.check(stuck)).toEqual([]);
    time.advance(16 * 60_000);
    const heal = dog.check(stuck);
    expect(heal).toHaveLength(1);
    expect(heal[0]).toMatchObject({
      condition: "stuck",
      action: "heal",
      heal: "restart",
      runId: RUN,
    });
    // The same stuck state does not fire again on the next tick.
    expect(dog.check(stuck)).toEqual([]);

    // The restarted run is stuck too: the owner is asked.
    const again = facts({
      cards: [
        card({
          column: "in_progress",
          running: true,
          runId: "run_2" as RunId,
          runUpdatedAt: time.now(),
        }),
      ],
    });
    time.advance(16 * 60_000);
    const escalated = dog.check(again);
    expect(escalated).toHaveLength(1);
    expect(escalated[0]?.action).toBe("needs-you");
  });

  test("a limit note fires once per episode and again after the reset", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const limited = facts({
      cards: [
        card({
          column: "in_progress",
          running: true,
          runUpdatedAt: time.now(),
        }),
      ],
      limits: [
        { model: "openai/gpt", reason: "rate limited (429)", cardId: CARD },
      ],
    });

    const first = dog.check(limited);
    expect(first.map((e) => `${e.condition}:${e.action}`)).toEqual([
      "limit:alert",
      "limit:heal",
    ]);
    expect(first[1]?.heal).toBe("fallback");
    expect(dog.check(limited)).toEqual([]);

    time.advance(31 * 60_000);
    expect(
      dog.check(limited).filter((e) => e.condition === "limit"),
    ).toHaveLength(2);
  });

  test("a zero-result run is requeued once and a second one needs the owner", () => {
    const time = clock();
    const dog = createWatchdog({ now: time.now });
    const run = (runId: string): WatchdogFinishedRun => ({
      cardId: CARD,
      runId: runId as RunId,
      attempted: 0,
      modelCalls: 0,
      modelErrors: 0,
      reportedDone: true,
      diffEmpty: true,
    });

    const first = dog.check(facts({ finishedRuns: [run("run_a")] }));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      condition: "zero-result",
      action: "heal",
      heal: "requeue",
    });
    expect(dog.check(facts({ finishedRuns: [run("run_a")] }))).toEqual([]);

    const second = dog.check(facts({ finishedRuns: [run("run_b")] }));
    expect(second[0]?.action).toBe("needs-you");
  });
});

describe("H-79: a zero-result is FAILED, never DONE", () => {
  test("no attempt, every call an error, and an empty diff are zero-results", () => {
    const base = {
      cardId: CARD,
      runId: RUN,
      attempted: 3,
      modelCalls: 3,
      modelErrors: 0,
      reportedDone: true,
      diffEmpty: false,
    };
    expect(isZeroResult({ ...base, attempted: 0 })).toBe(true);
    expect(isZeroResult({ ...base, modelErrors: 3 })).toBe(true);
    expect(isZeroResult({ ...base, diffEmpty: true })).toBe(true);
    expect(isZeroResult(base)).toBe(false);
  });
});
