import { describe, expect, test } from "bun:test";
import type { CardColumn, ProjectLimits } from "@bokybot/protocol";
import {
  BUDGET_PAUSED,
  type CardRun,
  DEFAULT_LIMITS,
  DISPATCH_FAILED_PAUSED,
  type Dispatch,
  INVALID_USAGE_PAUSED,
  ProjectScheduler,
  type ProjectUsage,
  type RunUsage,
  type SchedulerCard,
  TOKEN_CAP_PAUSED,
} from "./scheduler.ts";

const ZERO: RunUsage = { turns: 0, tokens: 0 };

/** All tiers of a fresh scheduler's per-tier turn counts (H-91). */
const Z = {
  orchestratorTurns: 0,
  turnsByTier: { trivial: 0, low: 0, medium: 0, high: 0 },
};

/** A run the test controls: it finishes when told, or at once when cancelled (H-76). */
class FakeRun implements CardRun {
  cancelled = false;
  #settle!: (usage: RunUsage) => void;
  #fail!: (reason: unknown) => void;
  readonly done: Promise<RunUsage>;

  constructor() {
    this.done = new Promise((resolve, reject) => {
      this.#settle = resolve;
      this.#fail = reject;
    });
  }

  cancel(): void {
    this.cancelled = true;
    this.#settle(ZERO);
  }

  finish(usage: RunUsage = ZERO): void {
    this.#settle(usage);
  }

  /** Resolve `done` with something that is not a `RunUsage`, to prove fail-closed. */
  resolveWith(usage: unknown): void {
    this.#settle(usage as RunUsage);
  }

  fail(reason: unknown = new Error("run failed")): void {
    this.#fail(reason);
  }
}

function runner(): {
  dispatch: Dispatch;
  started: { card: SchedulerCard; run: FakeRun }[];
} {
  const started: { card: SchedulerCard; run: FakeRun }[] = [];
  const dispatch: Dispatch = (card) => {
    const run = new FakeRun();
    started.push({ card, run });
    return run;
  };
  return { dispatch, started };
}

function card(
  id: string,
  column: CardColumn = "ready",
  tier: SchedulerCard["tier"] = "medium",
): SchedulerCard {
  return { id, column, tier };
}

function limits(overrides: Partial<ProjectLimits> = {}): ProjectLimits {
  return { ...DEFAULT_LIMITS, ...overrides };
}

/** Let pending promise callbacks run before the next assertion. */
const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("ProjectScheduler concurrency (H-76)", () => {
  test("never runs more cards than the concurrency cap", () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2 }),
    });
    for (let i = 0; i < 5; i++) scheduler.addCard(card(`c${i}`));

    expect(started).toHaveLength(2);
    expect(scheduler.running).toBe(2);
  });

  test("a dispatch that re-enters the scheduler cannot break the cap", () => {
    const started: SchedulerCard[] = [];
    let scheduler!: ProjectScheduler;
    const dispatch: Dispatch = (card) => {
      started.push(card);
      // H-60 moves a card to in_progress when its run starts; the nested `#schedule` must
      // not see a free slot and start another card past the cap.
      scheduler.setColumn(card.id, "in_progress");
      return new FakeRun();
    };
    scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    expect(started).toHaveLength(1);
    expect(scheduler.running).toBe(1);
  });

  test("the scheduler does not edit the caller's card object", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    const original = card("a");
    scheduler.addCard(original);

    expect(original.column).toBe("ready");
  });

  test("starts the next Ready card only when a run finishes", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    scheduler.addCard(card("c"));
    expect(started).toHaveLength(2);

    started[0]?.run.finish();
    await flush();

    expect(started).toHaveLength(3);
    expect(scheduler.running).toBe(2);
  });

  test("a rejected run frees its slot, counts its attempt, and the next Ready card starts", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    expect(started.map((s) => s.card.id)).toEqual(["a"]);

    started[0]?.run.fail();
    await flush();

    // The failed run still spent a dispatch, so attempts is 2, and its slot is free.
    expect(scheduler.usage.attempts).toBe(2);
    expect(started.map((s) => s.card.id)).toEqual(["a", "b"]);
    expect(scheduler.running).toBe(1);
    expect(scheduler.status).toBe("running");
  });

  test("pause holds new cards until resume", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    expect(started).toHaveLength(1);

    scheduler.pause();
    started[0]?.run.finish();
    await flush();
    expect(scheduler.status).toBe("paused");
    expect(started).toHaveLength(1);

    scheduler.resume();
    await flush();
    expect(started).toHaveLength(2);
  });
});

describe("ProjectScheduler stop (H-76)", () => {
  test("cancels every run at once, within the deadline, and starts nothing after", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2 }),
      cancelDeadlineMs: 50,
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    await scheduler.stop();

    expect(started.map((s) => s.run.cancelled)).toEqual([true, true]);
    expect(scheduler.running).toBe(0);
    expect(scheduler.status).toBe("stopped");

    scheduler.addCard(card("c"));
    await flush();
    expect(started).toHaveLength(2);
  });

  test("rejects when a cancelled run ignores the deadline", async () => {
    const stuck: CardRun = {
      cancel() {},
      done: new Promise<RunUsage>(() => {}),
    };
    const scheduler = new ProjectScheduler({
      dispatch: () => stuck,
      limits: limits({ concurrency: 1 }),
      cancelDeadlineMs: 5,
    });
    scheduler.addCard(card("a"));

    await expect(scheduler.stop()).rejects.toThrow("stop deadline exceeded");
  });

  test("a stop() retried after a timed-out stop resolves once the stuck run has ended", async () => {
    let finish!: () => void;
    const stuck: CardRun = {
      cancel() {},
      done: new Promise<RunUsage>((resolve) => {
        finish = () => resolve(ZERO);
      }),
    };
    const scheduler = new ProjectScheduler({
      dispatch: () => stuck,
      limits: limits({ concurrency: 1 }),
      cancelDeadlineMs: 5,
    });
    scheduler.addCard(card("a"));
    await expect(scheduler.stop()).rejects.toThrow("stop deadline exceeded");

    finish();
    await flush();
    expect(scheduler.running).toBe(0);
    // Replaying the old rejection would report a failure for a project that has
    // stopped (H-76 review #3).
    await expect(scheduler.stop()).resolves.toBeUndefined();
    expect(scheduler.status).toBe("stopped");
  });

  test("a stop() retried while the stuck run is still alive cancels it again and is not acknowledged", async () => {
    let cancels = 0;
    let finish!: () => void;
    const stuck: CardRun = {
      cancel() {
        cancels += 1;
      },
      done: new Promise<RunUsage>((resolve) => {
        finish = () => resolve(ZERO);
      }),
    };
    const statuses: string[] = [];
    const scheduler = new ProjectScheduler({
      dispatch: () => stuck,
      limits: limits({ concurrency: 1 }),
      cancelDeadlineMs: 5,
      onStatus: (status) => statuses.push(status),
      onCallbackError: () => {},
    });
    scheduler.addCard(card("a"));
    await expect(scheduler.stop()).rejects.toThrow("stop deadline exceeded");

    // Resolving here would acknowledge a project.stop while a run is live (H-76 review #3).
    await expect(scheduler.stop()).rejects.toThrow("stop deadline exceeded");
    expect(cancels).toBe(2);
    expect(scheduler.running).toBe(1);
    expect(statuses.filter((s) => s === "stopped")).toEqual(["stopped"]);

    finish();
    await flush();
    await expect(scheduler.stop()).resolves.toBeUndefined();
  });

  test("a stop() issued from onStatus('stopped') waits for the runs like the first", async () => {
    const started: FakeRun[] = [];
    const dispatch: Dispatch = () => {
      const run = new FakeRun();
      run.cancel = () => {
        run.cancelled = true;
      };
      started.push(run);
      return run;
    };
    let innerDone = false;
    let scheduler!: ProjectScheduler;
    scheduler = new ProjectScheduler({
      dispatch,
      cancelDeadlineMs: 1000,
      onStatus: (status) => {
        if (status !== "stopped") return;
        // H-60's persistence callback stops it again (H-76 review #4).
        void scheduler.stop().then(() => {
          innerDone = true;
        });
      },
      onCallbackError: () => {},
    });
    scheduler.addCard(card("a"));

    const outer = scheduler.stop();
    await flush();
    expect(started[0]?.cancelled).toBe(true);
    expect(scheduler.running).toBe(1);
    expect(innerDone).toBe(false);

    started[0]?.finish();
    await outer;
    await flush();
    expect(innerDone).toBe(true);
    expect(scheduler.running).toBe(0);
  });

  test("stopping twice is a harmless no-op", async () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    await scheduler.stop();
    await scheduler.stop();
    expect(scheduler.status).toBe("stopped");
  });

  test("a second stop() only resolves once the first one's runs have settled", async () => {
    const started: FakeRun[] = [];
    // A run that ignores cancel until the test lets it finish.
    const dispatch: Dispatch = () => {
      const run = new FakeRun();
      run.cancel = () => {
        run.cancelled = true;
      };
      started.push(run);
      return run;
    };
    const scheduler = new ProjectScheduler({
      dispatch,
      cancelDeadlineMs: 1000,
    });
    scheduler.addCard(card("a"));

    let firstDone = false;
    let secondDone = false;
    void scheduler.stop().then(() => {
      firstDone = true;
    });
    // A double-click on Stop must not be acknowledged early (H-76 review #3).
    void scheduler.stop().then(() => {
      secondDone = true;
    });
    await flush();
    expect(started[0]?.cancelled).toBe(true);
    expect(secondDone).toBe(false);

    started[0]?.finish();
    await flush();
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(scheduler.running).toBe(0);
  });

  test("a card whose dispatch calls stop() is cancelled, not left running", async () => {
    let scheduler!: ProjectScheduler;
    let run!: FakeRun;
    const dispatch: Dispatch = () => {
      run = new FakeRun();
      // The owner hits Stop while H-60 is still inside dispatch (H-76).
      void scheduler.stop();
      return run;
    };
    scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));

    await flush();
    expect(run.cancelled).toBe(true);
    expect(scheduler.running).toBe(0);
    expect(scheduler.status).toBe("stopped");
  });

  test("a dispatch that stops the project and then throws leaves it stopped", async () => {
    let scheduler!: ProjectScheduler;
    const dispatch: Dispatch = () => {
      void scheduler.stop();
      throw new Error("no sandbox");
    };
    scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));

    expect(scheduler.status).toBe("stopped");

    // If the throw had re-paused it, resume() could restart a stopped project.
    scheduler.resume();
    expect(scheduler.status).toBe("stopped");
  });

  test("stop() called inside dispatch waits for the run it just started", async () => {
    let scheduler!: ProjectScheduler;
    let stopPromise: Promise<void> | undefined;
    const stuck: CardRun = {
      cancel() {},
      done: new Promise<RunUsage>(() => {}),
    };
    const dispatch: Dispatch = () => {
      // The owner hits Stop while H-60 is still inside dispatch, before the run is in
      // `#running`; stop must still wait for it (H-76 review #4).
      stopPromise = scheduler.stop();
      return stuck;
    };
    scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
      cancelDeadlineMs: 5,
    });
    scheduler.addCard(card("a"));

    // A stop that captured `#running` too early would resolve and hide the stuck run.
    await expect(stopPromise).rejects.toThrow("stop deadline exceeded");
    expect(scheduler.status).toBe("stopped");
  });
});

describe("ProjectScheduler limits (H-76)", () => {
  test("an exhausted turn budget pauses the project with a note", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxTurns: 10 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    started[0]?.run.finish({ turns: 10, tokens: 0 });
    await flush();

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
    expect(started).toHaveLength(1);
  });

  test("each dispatch is an attempt, and none starts past the budget", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 3, maxAttempts: 2 }),
    });
    for (const id of ["a", "b", "c"]) scheduler.addCard(card(id));

    expect(started.map((s) => s.card.id)).toEqual(["a", "b"]);
    expect(scheduler.usage.attempts).toBe(2);
    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
  });

  test("resuming without raising the budget pauses again at once", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxAttempts: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    started[0]?.run.finish();
    await flush();

    scheduler.resume();
    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
    expect(started).toHaveLength(1);

    scheduler.setLimits(limits({ concurrency: 1, maxAttempts: 2 }));
    expect(started).toHaveLength(1);
    scheduler.resume();
    expect(scheduler.status).toBe("running");
    expect(started.map((s) => s.card.id)).toEqual(["a", "b"]);
  });

  test("a project with no token cap is never paused for tokens", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    started[0]?.run.finish({ turns: 1, tokens: Number.MAX_SAFE_INTEGER });
    await flush();

    expect(scheduler.limits.tokenCap).toBeUndefined();
    expect(scheduler.status).toBe("running");
    expect(scheduler.pauseNote).toBeUndefined();
    expect(started.map((s) => s.card.id)).toEqual(["a", "b"]);
  });

  test("a token cap pauses the project once its runs' tokens reach it", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2, tokenCap: 1000 }),
    });
    for (const id of ["a", "b", "c", "d"]) scheduler.addCard(card(id));

    started[0]?.run.finish({ turns: 0, tokens: 400 });
    await flush();
    expect(scheduler.status).toBe("running");
    expect(started).toHaveLength(3);

    started[1]?.run.finish({ turns: 0, tokens: 600 });
    await flush();

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(TOKEN_CAP_PAUSED);
    expect(started).toHaveLength(3);
  });

  test("setLimits without tokenCap removes the cap", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, tokenCap: 10 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    started[0]?.run.finish({ turns: 0, tokens: 10 });
    await flush();
    expect(scheduler.pauseNote).toBe(TOKEN_CAP_PAUSED);

    scheduler.setLimits(limits({ concurrency: 1 }));
    scheduler.resume();

    expect(scheduler.status).toBe("running");
    expect(started).toHaveLength(2);
  });

  test("records both notes when the budget and the token cap run out together", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ maxTurns: 1, tokenCap: 1 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));
    scheduler.addCard(card("c"));

    started[0]?.run.finish({ turns: 1, tokens: 1 });
    await flush();

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(`${BUDGET_PAUSED}; ${TOKEN_CAP_PAUSED}`);
  });

  test("a run reporting NaN usage pauses instead of turning the limits off", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxTurns: 10, tokenCap: 10 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    started[0]?.run.finish({ turns: Number.NaN, tokens: Number.NaN });
    await flush();

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(INVALID_USAGE_PAUSED);
    expect(scheduler.usage.turns).toBe(0);
    expect(scheduler.usage.tokens).toBe(0);
    expect(started).toHaveLength(1);
  });

  test("a run reporting negative usage pauses the project", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxTurns: 10 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    started[0]?.run.finish({ turns: -5, tokens: -5 });
    await flush();

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(INVALID_USAGE_PAUSED);
    expect(scheduler.usage.turns).toBe(0);
    expect(scheduler.usage.tokens).toBe(0);
  });

  test("a run whose `done` resolves undefined fails closed instead of rejecting", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxAttempts: 5 }),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    started[0]?.run.resolveWith(undefined);
    await flush();

    // A thrown TypeError inside the `.then` would be an unhandled rejection that neither
    // paused nor counted, leaving the project running (H-76).
    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(INVALID_USAGE_PAUSED);
    expect(scheduler.usage.turns).toBe(0);
    expect(scheduler.usage.tokens).toBe(0);
    expect(scheduler.running).toBe(0);
    expect(started).toHaveLength(1);
  });
});

describe("ProjectScheduler limits validation and setLimits (H-76)", () => {
  test("refuses limits outside P-11's schema, naming the field", () => {
    const { dispatch } = runner();
    expect(
      () =>
        new ProjectScheduler({ dispatch, limits: limits({ concurrency: 0 }) }),
    ).toThrow("invalid limits: concurrency");

    const scheduler = new ProjectScheduler({ dispatch });
    for (const [bad, field] of [
      [{ concurrency: 1.5 }, "concurrency"],
      [{ concurrency: 17 }, "concurrency"],
      [{ maxTurns: 0 }, "maxTurns"],
      [{ maxAttempts: -1 }, "maxAttempts"],
      [{ tokenCap: 0 }, "tokenCap"],
    ] as const) {
      expect(() => scheduler.setLimits(limits(bad))).toThrow(
        `invalid limits: ${field}`,
      );
    }
    expect(scheduler.limits).toEqual(DEFAULT_LIMITS);
  });

  test("raising the cap starts more cards without cancelling running ones", () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
    });
    for (const id of ["a", "b", "c"]) scheduler.addCard(card(id));
    expect(started).toHaveLength(1);

    scheduler.setLimits(limits({ concurrency: 3 }));

    expect(started.map((s) => s.card.id)).toEqual(["a", "b", "c"]);
    expect(started.every((s) => !s.run.cancelled)).toBe(true);
  });

  test("lowering the cap lets in-flight runs finish but starts no new ones", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2 }),
    });
    for (const id of ["a", "b", "c"]) scheduler.addCard(card(id));
    expect(started).toHaveLength(2);

    scheduler.setLimits(limits({ concurrency: 1 }));
    expect(scheduler.running).toBe(2);

    started[0]?.run.finish();
    await flush();
    expect(started).toHaveLength(2);

    started[1]?.run.finish();
    await flush();
    expect(started.map((s) => s.card.id)).toEqual(["a", "b", "c"]);
  });

  test("adding a card whose id is already in use is refused", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));
    expect(() => scheduler.addCard(card("a"))).toThrow();
  });

  test("moving a card that is not in the project is refused", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    expect(() => scheduler.setColumn("ghost", "complete")).toThrow();
  });

  test("a dispatch that throws pauses the project instead of spinning", () => {
    let calls = 0;
    const scheduler = new ProjectScheduler({
      dispatch: () => {
        calls++;
        throw new Error("no sandbox");
      },
    });
    scheduler.addCard(card("a"));

    expect(calls).toBe(1);
    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(DISPATCH_FAILED_PAUSED);
    expect(scheduler.running).toBe(0);
    expect(scheduler.usage.attempts).toBe(0);
  });
});

describe("ProjectScheduler completion (H-76)", () => {
  test("the project closes once every card is Complete", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    // A card under review is not dispatched, so nothing is in flight when it completes.
    scheduler.addCard(card("a", "for_review"));

    scheduler.setColumn("a", "complete");

    expect(scheduler.status).toBe("complete");
  });

  test("a project with a run still in flight does not close, then closes when it settles", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));

    // H-60 marks the card Complete while its run is still going.
    scheduler.setColumn("a", "complete");

    expect(scheduler.status).toBe("running");
    expect(scheduler.running).toBe(1);

    started[0]?.run.finish();
    await flush();

    expect(scheduler.status).toBe("complete");
  });

  test("a run still in flight keeps a project open, so stop can still cancel it", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));
    scheduler.setColumn("a", "complete");
    expect(scheduler.status).toBe("running");

    await scheduler.stop();

    expect(started[0]?.run.cancelled).toBe(true);
    expect(scheduler.status).toBe("stopped");
    expect(scheduler.running).toBe(0);
  });

  test("a project with work still to do does not complete", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    scheduler.setColumn("a", "complete");

    expect(scheduler.status).toBe("running");
  });

  test("a project paused by a limit still closes once every card is Complete", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ maxAttempts: 1 }),
    });
    scheduler.addCard(card("a"));
    expect(scheduler.status).toBe("paused");

    started[0]?.run.finish();
    await flush();
    scheduler.setColumn("a", "complete");

    expect(scheduler.status).toBe("complete");
    expect(scheduler.pauseNote).toBeUndefined();
  });

  test("a complete project stays complete when a card is added", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a", "for_review"));
    scheduler.setColumn("a", "complete");
    expect(scheduler.status).toBe("complete");

    scheduler.addCard(card("b"));

    // Complete is final (H-60, `savePlan` refuses new cards); nothing reopens it.
    expect(scheduler.status).toBe("complete");
    expect(scheduler.running).toBe(0);
  });

  test("a complete project stays complete when a card leaves Complete", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a", "for_review"));
    scheduler.setColumn("a", "complete");
    expect(scheduler.status).toBe("complete");

    scheduler.setColumn("a", "for_review");

    // H-60 does not let a card leave Complete; the scheduler does not reopen either.
    expect(scheduler.status).toBe("complete");
  });

  test("a stopped project stays stopped when its last card completes", async () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));
    await scheduler.stop();

    scheduler.setColumn("a", "complete");

    expect(scheduler.status).toBe("stopped");
  });
});

describe("ProjectScheduler reports status to H-60 (H-76)", () => {
  test("every status change reaches onStatus, with the note when a limit paused it", () => {
    const { dispatch, started } = runner();
    const seen: [string, string | undefined][] = [];
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 2, maxAttempts: 1 }),
      onStatus: (status, note) => seen.push([status, note]),
      onCallbackError: () => {},
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    // Only the first card starts: the first attempt exhausts the budget before the
    // second, and H-60 hears why.
    expect(started.map((s) => s.card.id)).toEqual(["a"]);
    expect(seen).toEqual([["paused", BUDGET_PAUSED]]);

    scheduler.resume();
    // The budget is still exhausted, so resume re-reports the pause and never flashes
    // `running` to H-60 (H-76 review #4).
    expect(seen).toEqual([
      ["paused", BUDGET_PAUSED],
      ["paused", BUDGET_PAUSED],
    ]);
    expect(started).toHaveLength(1);
  });

  test("onStatus or onUsage without onCallbackError is refused, so a failed write is never silently dropped", () => {
    const { dispatch } = runner();
    expect(
      () => new ProjectScheduler({ dispatch, onStatus: () => {} }),
    ).toThrow("onCallbackError is required");
    expect(() => new ProjectScheduler({ dispatch, onUsage: () => {} })).toThrow(
      "onCallbackError is required",
    );
  });

  test("a throwing onStatus is reported, not an unhandled rejection that strands the project", () => {
    const { dispatch } = runner();
    const errors: unknown[] = [];
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ maxAttempts: 1 }),
      onStatus: () => {
        throw new Error("persist failed");
      },
      onCallbackError: (error) => errors.push(error),
    });
    scheduler.addCard(card("a"));
    scheduler.addCard(card("b"));

    // H-60's error is caught, the pause still holds, and H-60 is told (H-76 review #5).
    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("persist failed");
  });

  test("a throwing onUsage is reported without losing the spend it counted", async () => {
    const { dispatch, started } = runner();
    const errors: unknown[] = [];
    const scheduler = new ProjectScheduler({
      dispatch,
      onUsage: () => {
        throw new Error("persist failed");
      },
      onCallbackError: (error) => errors.push(error),
    });
    scheduler.addCard(card("a"));
    started[0]?.run.finish({ turns: 2, tokens: 3 });
    await flush();

    expect(scheduler.usage).toEqual({
      turns: 2,
      tokens: 3,
      attempts: 1,
      orchestratorTurns: 0,
      turnsByTier: { trivial: 0, low: 0, medium: 2, high: 0 },
    });
    expect(errors).toHaveLength(2);
  });
});

describe("ProjectScheduler restore (H-76)", () => {
  test("a rebuilt scheduler restores status and spend instead of resetting the budget", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ maxTurns: 10, maxAttempts: 5 }),
      initialStatus: "paused",
      initialUsage: {
        ...Z,
        turns: 7,
        tokens: 100,
        attempts: 4,
      } as ProjectUsage,
    });

    expect(scheduler.status).toBe("paused");
    expect(scheduler.usage).toEqual({
      ...Z,
      turns: 7,
      tokens: 100,
      attempts: 4,
    });
  });

  test("restored spend still pauses the project when a limit is already reached", () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1, maxTurns: 10 }),
      initialUsage: { turns: 10, tokens: 0, attempts: 0 } as ProjectUsage,
    });
    scheduler.addCard(card("a"));

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
    expect(started).toHaveLength(0);
  });

  test("onUsage reports every spend change so H-60 can persist it", async () => {
    const { dispatch, started } = runner();
    const seen: ProjectUsage[] = [];
    const scheduler = new ProjectScheduler({
      dispatch,
      limits: limits({ concurrency: 1 }),
      onUsage: (usage) => seen.push(usage),
      onCallbackError: () => {},
    });
    scheduler.addCard(card("a"));
    expect(seen).toEqual([{ ...Z, turns: 0, tokens: 0, attempts: 1 }]);

    started[0]?.run.finish({ turns: 3, tokens: 9 });
    await flush();
    expect(seen.at(-1)).toEqual({
      turns: 3,
      tokens: 9,
      attempts: 1,
      orchestratorTurns: 0,
      turnsByTier: { trivial: 0, low: 0, medium: 3, high: 0 },
    });
  });

  test("restored spend outside the schema is refused rather than turning a cap off", () => {
    const { dispatch } = runner();
    expect(
      () =>
        new ProjectScheduler({
          dispatch,
          initialUsage: { turns: -1, tokens: 0, attempts: 0 } as ProjectUsage,
        }),
    ).toThrow("invalid usage");
    expect(
      () =>
        new ProjectScheduler({
          dispatch,
          initialUsage: {
            turns: 0,
            tokens: Number.NaN,
            attempts: 0,
          } as ProjectUsage,
        }),
    ).toThrow("invalid usage");
    expect(
      () =>
        new ProjectScheduler({
          dispatch,
          initialUsage: { turns: 0, tokens: 0, attempts: -1 } as ProjectUsage,
        }),
    ).toThrow("invalid usage: attempts");
    // A missing record must not be blamed on one field (H-76 review #9).
    expect(
      () =>
        new ProjectScheduler({
          dispatch,
          initialUsage: null as unknown as ProjectUsage,
        }),
    ).toThrow(/^invalid usage$/);
  });

  test("a restored limit pause keeps its note instead of reading as an owner pause", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      initialStatus: "paused",
      initialPauseNote: BUDGET_PAUSED,
    });

    expect(scheduler.status).toBe("paused");
    expect(scheduler.pauseNote).toBe(BUDGET_PAUSED);
  });

  test("an empty restored pause note is refused", () => {
    const { dispatch } = runner();
    expect(
      () =>
        new ProjectScheduler({
          dispatch,
          initialStatus: "paused",
          initialPauseNote: "",
        }),
    ).toThrow("invalid pause note");
  });

  test("a pause note on a project that is not paused is refused", () => {
    const { dispatch } = runner();
    expect(
      () => new ProjectScheduler({ dispatch, initialPauseNote: BUDGET_PAUSED }),
    ).toThrow("invalid pause note");
  });
});

describe("ProjectScheduler per-tier turns (H-91)", () => {
  test.each(["trivial", "low", "medium", "high"] as const)(
    "a card run's turns count under that card's tier (%s)",
    async (tier) => {
      const { dispatch, started } = runner();
      const scheduler = new ProjectScheduler({ dispatch });
      scheduler.addCard(card("a", "ready", tier));

      started[0]?.run.finish({ turns: 5, tokens: 0 });
      await flush();

      expect(scheduler.usage.turns).toBe(5);
      expect(scheduler.usage.turnsByTier[tier]).toBe(5);
      expect(scheduler.usage.turnsByTier).toEqual({
        trivial: tier === "trivial" ? 5 : 0,
        low: tier === "low" ? 5 : 0,
        medium: tier === "medium" ? 5 : 0,
        high: tier === "high" ? 5 : 0,
      });
    },
  );

  test("the per-tier counts sum to the project's turn total across mixed tiers", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a", "ready", "medium"));
    scheduler.addCard(card("b", "ready", "high"));
    scheduler.addCard(card("c", "ready", "low"));

    started[0]?.run.finish({ turns: 4, tokens: 0 });
    await flush();
    started[1]?.run.finish({ turns: 9, tokens: 0 });
    await flush();
    started[2]?.run.finish({ turns: 2, tokens: 0 });
    await flush();

    expect(scheduler.usage.turns).toBe(15);
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 2,
      medium: 4,
      high: 9,
    });
    const sum = Object.values(scheduler.usage.turnsByTier).reduce(
      (a, b) => a + b,
      0,
    );
    expect(sum).toBe(scheduler.usage.turns);
  });

  test("a tier that ran nothing reads zero, not a guess", async () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });

    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 0,
      medium: 0,
      high: 0,
    });
  });

  test("the counts survive a restart: restored per-tier turns keep counting from them", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      initialUsage: {
        turns: 11,
        tokens: 0,
        attempts: 3,
        turnsByTier: { trivial: 1, low: 4, medium: 6, high: 0 },
      },
    });
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 1,
      low: 4,
      medium: 6,
      high: 0,
    });

    // The rebuilt scheduler keeps counting under the tier the cards route to.
    scheduler.addCard(card("a", "ready", "high"));
    started[0]?.run.finish({ turns: 2, tokens: 0 });
    await flush();

    expect(scheduler.usage).toEqual({
      turns: 13,
      tokens: 0,
      attempts: 4,
      orchestratorTurns: 0,
      turnsByTier: { trivial: 1, low: 4, medium: 6, high: 2 },
    });
  });

  test("a restart pre-H-91 restore turns per tier at zeros, not a guess", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      initialUsage: { turns: 7, tokens: 0, attempts: 2 } as ProjectUsage,
    });
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 0,
      medium: 0,
      high: 0,
    });
  });

  test("restored per-tier counts clear the wire's bar: negative, fractional, or an unknown tier is refused", () => {
    const { dispatch } = runner();
    const bad: [unknown, string][] = [
      [{ trivial: 0, low: -1, medium: 0, high: 0 }, "turnsByTier"],
      [{ trivial: 0.5, low: 0, medium: 0, high: 0 }, "turnsByTier"],
      [
        { trivial: 0, low: 0, medium: 0, high: 0, ultralarge: 3 },
        "turnsByTier",
      ],
      [{ trivial: 0, low: 0, medium: 0 }, "turnsByTier"],
    ];
    for (const [turnsByTier, message] of bad) {
      expect(
        () =>
          new ProjectScheduler({
            dispatch,
            initialUsage: {
              turns: 0,
              tokens: 0,
              attempts: 0,
              turnsByTier,
            } as unknown as ProjectUsage,
          }),
      ).toThrow(`invalid usage: ${message}`);
    }
  });

  test("a card with a tier outside the closed set is refused, so no turn lands under an unknown key", () => {
    const { dispatch } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    expect(() =>
      scheduler.addCard({
        id: "a",
        column: "ready",
        tier: "enormous" as SchedulerCard["tier"],
      }),
    ).toThrow("invalid tier");
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 0,
      medium: 0,
      high: 0,
    });
  });

  test("the counts are frozen: a caller cannot edit a project's accounting", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a", "ready", "medium"));
    started[0]?.run.finish({ turns: 3, tokens: 0 });
    await flush();

    // The map is read-only by type; the cast is what a caller would do to try.
    expect(() => {
      (scheduler.usage.turnsByTier as { medium: number }).medium = 99;
    }).toThrow();
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 0,
      medium: 3,
      high: 0,
    });
  });

  test("the zero map is frozen: one project cannot change another's zeros", () => {
    const { dispatch } = runner();
    const first = new ProjectScheduler({ dispatch });
    const second = new ProjectScheduler({ dispatch });
    expect(() => {
      // The map is read-only by type; the cast is what a caller would do to try.
      (first.usage.turnsByTier as { trivial: number }).trivial = 5;
    }).toThrow();
    expect(second.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 0,
      medium: 0,
      high: 0,
    });
  });
});

describe("turn attribution during tier changes (H-91)", () => {
  test("an in-flight run keeps its dispatch tier and the next run uses the new tier", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a", "ready", "low"));
    scheduler.setTier("a", "high");
    started[0]?.run.finish({ turns: 3, tokens: 2 });
    await flush();
    scheduler.setColumn("a", "ready");
    started[1]?.run.finish({ turns: 5, tokens: 7 });
    await flush();
    expect(scheduler.usage.turnsByTier).toEqual({
      trivial: 0,
      low: 3,
      medium: 0,
      high: 5,
    });
    expect(started.map((entry) => entry.card.tier)).toEqual(["low", "high"]);
    expect(scheduler.usage.turns).toBe(8);
  });

  test("fractional run turns fail closed rather than making usage unpublishable", async () => {
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({ dispatch });
    scheduler.addCard(card("a"));
    started[0]?.run.finish({ turns: 0.5, tokens: 1 });
    await flush();
    expect(scheduler.status).toBe("paused");
    expect(scheduler.usage.turns).toBe(0);
  });
});

describe("H-83: a limited model", () => {
  test("a card waiting on a limited model stays Ready and is dispatched after the reset", () => {
    let limited = true;
    const { dispatch, started } = runner();
    const scheduler = new ProjectScheduler({
      dispatch,
      isRunnable: (checked) => !(limited && checked.shield === true),
    });
    scheduler.addCard({ id: "a", column: "ready", tier: "high", shield: true });
    // Nothing is scheduled on the limited model: the card waits, it does not fail.
    expect(started).toHaveLength(0);
    expect(scheduler.status).toBe("running");
    limited = false;
    scheduler.setColumn("a", "ready");
    expect(started).toHaveLength(1);
  });
});
