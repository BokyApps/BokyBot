import { describe, expect, test } from "bun:test";
import {
  type Card,
  newId,
  type Project,
  type Run,
  type RunStatus,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { CardRunSpec, CardRunStarted } from "../agent/loop.ts";
import { type CardRunWorkspace, startCardRun } from "./card-runner.ts";
import { cardRunSpec } from "./card-session.ts";
import type { ProjectRef, StepResult } from "./workspace.ts";

const card: Card = { ...fixtures.card };
const project: Project = { ...fixtures.project };

/** The commit main is recorded at, and the commit the card's work lands on. */
const MAIN_SHA = "1".repeat(40);
const WORK_SHA = "2".repeat(40);

const projectRef: ProjectRef = {
  id: project.id,
  ownerId: fixtures.ids.owner,
  deviceId: fixtures.ids.pc,
};

const spec: CardRunSpec = cardRunSpec({
  card,
  project,
  ownerTeam: null,
  resolveModel: (ref) => ({ llm: {} as never, model: ref.model }),
  tools: [],
  runId: newId("run"),
  bot: {
    id: newId("bot"),
    userId: fixtures.ids.owner,
    name: "Project Mode",
    avatar: "",
    instructions: "",
    tools: [],
    skills: [],
    allowedDevices: [],
    visibility: "personal" as const,
    createdAt: 0,
    updatedAt: 0,
    sandbox: { mode: "sandboxed" as const },
  },
});

/** What the fake workspace was asked, in order. */
interface Call {
  op: "prepare" | "bundle" | "import" | "has_commit";
  cardId: string;
  runId: string;
  branch: string;
  startSha: string | undefined;
  baseSha: string | undefined;
  sha?: string | undefined;
}

interface Fake {
  workspace: CardRunWorkspace;
  /** Every workspace call, in order. */
  calls: Call[];
  /** Every step of the run, in order: `prepare`, `start`, `bundle`, `import`. */
  steps: string[];
  /** How many times the run was started. */
  starts: number;
  /** Whether the run was asked to stop. */
  cancelled: boolean;
  /** Settles the pending `prepareRun` call. */
  release: () => void;
  /** Settles once the run has started. */
  started: Promise<void>;
  /** The fake's own start: what the runner calls. */
  start: (spec: CardRunSpec) => CardRunStarted;
}

interface FakeOptions {
  prepare?: StepResult;
  bundle?: StepResult;
  imported?: StepResult;
  /** How the run itself ended. */
  status?: RunStatus;
  /** The run's own error, when it failed. */
  error?: Run["error"];
  /** The model turns the run took. */
  turns?: number;
  /** H-79: the model calls the run made, and how many errored. */
  modelCalls?: number;
  modelErrors?: number;
  /** Holds the `prepareRun` call until the test releases it. */
  hold?: boolean;
  /** H-80: the run's final text, which is where its outcome is read from. */
  answer?: string;
  /** H-80: whether the Hub finds the outcome's commit on the card's ref. */
  hasCommit?: boolean;
}

function fake(options: FakeOptions = {}): Fake {
  const calls: Call[] = [];
  const steps: string[] = [];
  let starts = 0;
  let cancelled = false;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let onStart = (): void => {};
  const started = new Promise<void>((resolve) => {
    onStart = resolve;
  });
  const ok: StepResult = { ok: true, output: "" };
  const workspace: CardRunWorkspace = {
    async prepareRun(args) {
      steps.push("prepare");
      calls.push({
        op: "prepare",
        cardId: args.cardId,
        runId: args.runId,
        branch: args.branch,
        startSha: args.startSha,
        baseSha: args.baseSha,
      });
      if (options.hold) await gate;
      return options.prepare ?? { ...ok, sha: MAIN_SHA };
    },
    async bundleRun(args) {
      steps.push("bundle");
      calls.push({
        op: "bundle",
        cardId: args.cardId,
        runId: args.runId,
        branch: args.branch,
        startSha: undefined,
        baseSha: undefined,
      });
      return options.bundle ?? ok;
    },
    async importRun(args) {
      steps.push("import");
      calls.push({
        op: "import",
        cardId: args.cardId,
        runId: args.runId,
        branch: args.branch,
        startSha: undefined,
        baseSha: undefined,
      });
      return options.imported ?? { ...ok, sha: WORK_SHA };
    },
    async reviewDiff() {
      return ok;
    },
    async hasCommit(args) {
      calls.push({
        op: "has_commit",
        cardId: args.cardId,
        runId: "",
        branch: "",
        startSha: undefined,
        baseSha: undefined,
        sha: args.sha,
      });
      return options.hasCommit ?? true;
    },
  };
  const start = (): CardRunStarted => {
    steps.push("start");
    starts += 1;
    onStart();
    return {
      runId: spec.runId,
      conversationId: newId("conversation"),
      cancel: () => {
        cancelled = true;
      },
      done: Promise.resolve({
        run: {
          ...fixtures.run,
          status: options.status ?? "succeeded",
          ...(options.error === undefined ? {} : { error: options.error }),
        } as Run,
        turns: options.turns ?? 3,
        modelCalls: options.modelCalls ?? options.turns ?? 3,
        modelErrors: options.modelErrors ?? 0,
        // H-80: the run's outcome is read out of this text.
        answer: options.answer ?? `DONE ${WORK_SHA}`,
      }),
    };
  };
  return {
    workspace,
    calls,
    steps,
    get starts() {
      return starts;
    },
    get cancelled() {
      return cancelled;
    },
    release,
    started,
    start,
  };
}

function run(
  fake: Fake,
  options: { startSha?: string; baseSha?: string } = {},
): ReturnType<typeof startCardRun> {
  return startCardRun({
    workspace: fake.workspace,
    project: projectRef,
    spec,
    startSha: options.startSha ?? MAIN_SHA,
    ...(options.baseSha === undefined ? {} : { baseSha: options.baseSha }),
    start: fake.start,
  });
}

describe("H-67: a card run's workspace", () => {
  test("the folder is made before the run starts, on the card's branch at main's commit", async () => {
    const f = fake();
    const handle = run(f);
    const outcome = await handle.done;
    expect(outcome.status).toBe("succeeded");
    expect(f.steps).toEqual(["prepare", "start", "bundle", "import"]);
    const prepare = f.calls[0];
    expect(prepare?.op).toBe("prepare");
    expect(prepare?.branch).toBe(`card/${card.id}`);
    expect(prepare?.startSha).toBe(MAIN_SHA);
    expect(prepare?.runId).toBe(spec.runId);
  });

  test("a run that got no folder never starts", async () => {
    const f = fake({
      prepare: {
        ok: false,
        output: "",
        error: {
          code: "prepare_failed",
          message: "run: its folder could not be made",
        },
      },
    });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.error?.code).toBe("prepare_failed");
    // Nothing ran: the card's work would have had nowhere to happen.
    expect(f.starts).toBe(0);
    expect(f.steps).toEqual(["prepare"]);
  });

  test("a finished run's work leaves as a bundle of the card's branch and lands as the card's ref", async () => {
    const f = fake();
    const outcome = await run(f).done;
    expect(outcome.work?.sha).toBe(WORK_SHA);
    expect(outcome.work?.ref).toBe(`refs/cards/${card.id}`);
    // The bundle and the import are both about the card's own branch.
    expect(f.calls[1]?.op).toBe("bundle");
    expect(f.calls[1]?.branch).toBe(`card/${card.id}`);
    expect(f.calls[2]?.op).toBe("import");
    expect(f.calls[2]?.branch).toBe(`card/${card.id}`);
  });

  test("a failed or cancelled run leaves nothing behind", async () => {
    const failed = fake({
      status: "failed",
      error: { code: "provider_error", message: "the model refused" },
    });
    const failedOutcome = await run(failed).done;
    expect(failedOutcome.status).toBe("failed");
    expect(failedOutcome.work).toBeUndefined();
    expect(failed.steps).toEqual(["prepare", "start"]);

    const cancelled = fake({ status: "cancelled" });
    const cancelledOutcome = await run(cancelled).done;
    expect(cancelledOutcome.status).toBe("cancelled");
    expect(cancelledOutcome.work).toBeUndefined();
    expect(cancelled.steps).toEqual(["prepare", "start"]);
  });

  test("work that could not be bundled or imported fails the run", async () => {
    const noBundle = fake({
      bundle: {
        ok: false,
        output: "",
        error: {
          code: "bundle_failed",
          message: "run: its branch could not be bundled",
        },
      },
    });
    const bundled = await run(noBundle).done;
    expect(bundled.status).toBe("failed");
    expect(bundled.error?.code).toBe("bundle_failed");
    // Nothing was imported: there was no work to import.
    expect(noBundle.calls.map((c) => c.op)).toEqual(["prepare", "bundle"]);

    const noImport = fake({
      imported: {
        ok: false,
        output: "",
        error: {
          code: "import_failed",
          message: "bundle: it could not be imported",
        },
      },
    });
    const imported = await run(noImport).done;
    expect(imported.status).toBe("failed");
    expect(imported.error?.code).toBe("import_failed");

    // An import with no tip commit is no work either.
    const noTip = fake({ imported: { ok: true, output: "" } });
    const tipped = await run(noTip).done;
    expect(tipped.status).toBe("failed");
    expect(tipped.work).toBeUndefined();
  });

  test("the run's spend is what the run reported", async () => {
    const f = fake({ turns: 7 });
    const outcome = await run(f).done;
    expect(outcome.turns).toBe(7);
    // The fixture's usage: 1200 in, 180 out.
    expect(outcome.tokens).toBe(1380);
  });

  test("a run stopped before it starts never starts", async () => {
    const f = fake({ hold: true });
    const handle = run(f);
    handle.cancel();
    f.release();
    const outcome = await handle.done;
    expect(outcome.status).toBe("cancelled");
    expect(f.starts).toBe(0);
  });

  test("a run in flight is asked to stop", async () => {
    const f = fake();
    const handle = run(f);
    await f.started;
    handle.cancel();
    await handle.done;
    expect(f.cancelled).toBe(true);
  });

  test("the commit to tag `base` after a conflict reaches the workspace", async () => {
    const f = fake();
    await run(f, { baseSha: "3".repeat(40) }).done;
    expect(f.calls[0]?.baseSha).toBe("3".repeat(40));
  });

  test("a broken workspace fails the run instead of rejecting", async () => {
    const broken: CardRunWorkspace = {
      prepareRun: async () => {
        throw new Error("the router exploded");
      },
      bundleRun: async () => {
        throw new Error("the router exploded");
      },
      importRun: async () => {
        throw new Error("the router exploded");
      },
      reviewDiff: async () => {
        throw new Error("the router exploded");
      },
      hasCommit: async () => {
        throw new Error("the router exploded");
      },
    };
    const outcome = await startCardRun({
      workspace: broken,
      project: projectRef,
      spec,
      startSha: MAIN_SHA,
      start: () => {
        throw new Error("the run must not start");
      },
    }).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.error?.code).toBe("run_failed");
  });
});

describe("H-80: the worker outcome contract", () => {
  test("a run that crashes before starting or while finishing resolves to FAILED without leaking its error", async () => {
    for (const crash of ["start", "finish"]) {
      const f = fake();
      const outcome = await startCardRun({
        workspace: f.workspace,
        project: projectRef,
        spec,
        startSha: MAIN_SHA,
        start: () => {
          if (crash === "start") throw new Error("private crash details");
          return {
            ...f.start(spec),
            done: Promise.reject(new Error("private crash details")),
          };
        },
      }).done;
      expect(outcome.status).toBe("failed");
      expect(outcome.outcome).toEqual({
        kind: "failed",
        reason: "the run did not end cleanly",
      });
      expect(JSON.stringify(outcome)).not.toContain("private crash details");
      expect(f.steps).not.toContain("bundle");
    }
  });

  test("a run that ends with `DONE <sha>` carries its work to review", async () => {
    const f = fake({ answer: `All done.\nDONE ${WORK_SHA}` });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("succeeded");
    expect(outcome.outcome).toEqual({ kind: "done", sha: WORK_SHA });
    expect(outcome.work?.sha).toBe(WORK_SHA);
    // The Hub checked the sha itself, on the card's own ref.
    expect(f.calls.at(-1)?.op).toBe("has_commit");
    expect(f.calls.at(-1)?.sha).toBe(WORK_SHA);
  });

  test("a run that ended without an outcome is FAILED", async () => {
    const f = fake({ answer: "I did some of the work." });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.error?.code).toBe("no_outcome");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "the run ended without an outcome",
    });
    // Nothing was bundled: there was no work to review.
    expect(f.calls.map((c) => c.op)).toEqual(["prepare"]);
  });

  test("a run that reached its deadline is FAILED", async () => {
    const f = fake({
      status: "failed",
      error: { code: "timeout", message: "the run took too long" },
    });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "the run reached its deadline",
    });
  });

  test("a `DONE` with a sha the Hub cannot find on the card's ref is FAILED", async () => {
    const f = fake({ answer: `DONE ${"9".repeat(40)}`, hasCommit: false });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.error?.code).toBe("unknown_sha");
    expect(outcome.work).toBeUndefined();
    // The Hub asked its own git, not the model.
    expect(f.calls.at(-1)?.op).toBe("has_commit");
  });

  test("a malformed outcome is FAILED", async () => {
    for (const answer of [
      "DONE",
      "DONE not-a-sha",
      "FAILED",
      "BLOCKED",
      "DONE <sha> and more",
    ]) {
      const f = fake({ answer });
      const outcome = await run(f).done;
      expect(outcome.status).toBe("failed");
      expect(outcome.error?.code).toBe("bad_outcome");
    }
  });

  test("a `FAILED <reason>` run is failed, with the reason it stated", async () => {
    const f = fake({ answer: "FAILED the tests do not pass" });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "the tests do not pass",
    });
    // Nothing was bundled: a failed run has no work to review.
    expect(f.calls.map((c) => c.op)).toEqual(["prepare"]);
  });

  test("a `BLOCKED <need>` run is blocked, with the need it stated", async () => {
    const f = fake({ answer: "BLOCKED the owner must pick the database" });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("blocked");
    expect(outcome.outcome).toEqual({
      kind: "blocked",
      need: "the owner must pick the database",
    });
    // A blocked run bundles nothing: the work is not finished.
    expect(f.calls.map((c) => c.op)).toEqual(["prepare"]);
  });
});

describe("H-79: a zero-result run is FAILED, not DONE", () => {
  test("a DONE with no model turn is failed", async () => {
    const f = fake({ turns: 0, modelCalls: 0 });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "the run attempted nothing",
    });
    // No work is bundled for review.
    expect(f.calls.map((c) => c.op)).toEqual(["prepare"]);
  });

  test("a DONE whose every model call errored is failed", async () => {
    const f = fake({ turns: 2, modelCalls: 2, modelErrors: 2 });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "every model call failed",
    });
  });

  test("a DONE whose work is the commit it started from is failed", async () => {
    const f = fake({
      imported: { ok: true, output: "", sha: MAIN_SHA },
      answer: `DONE ${MAIN_SHA}`,
    });
    const outcome = await run(f).done;
    expect(outcome.status).toBe("failed");
    expect(outcome.outcome).toEqual({
      kind: "failed",
      reason: "the run reported done with an empty diff",
    });
  });
});
