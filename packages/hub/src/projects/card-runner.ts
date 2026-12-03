/**
 * H-67: the card run's workspace — the folder a card run works in, and the work that
 * leaves it.
 *
 * A card run is the dev team's model working one card of a project, on the card's branch,
 * in the card's own folder (H-72, PLAN §6). This module is the seam between that run and
 * the project's git workspace: it makes the run's folder before the run starts, and it
 * takes the run's work out of it when the run ends.
 *
 * The order is the point, and it is the same every time:
 *
 * 1. **The folder first.** A run that has no folder never starts: there is nowhere for its
 *    work to happen, and a run that started anyway would work in a folder the Hub did not
 *    make — not the card's own fresh path, at the card's branch, on main's recorded SHA.
 * 2. **The run, on the card's branch.** The branch and the commit the run starts at are
 *    the Hub's: the card's own branch (`card/<card id>`) and main's recorded SHA. Neither
 *    the card's text nor anything the model writes reaches either (INV-09, INV-16).
 * 3. **The work out of it.** A finished run's work leaves as a `git bundle` of the card's
 *    branch, made by a call in the run's own sandbox, and the Hub imports that bundle into
 *    `main.git` as `refs/cards/<card id>` (H-72). Nothing else is read out of the run's
 *    folder: the folder is untrusted, so the only thing that leaves it is that bundle.
 *
 * A run that failed or was cancelled leaves no bundle: there is no work to review. A run
 * whose work could not be bundled or imported failed as well, because a card that reaches
 * For Review with no work behind it is worse than a card that stays In Progress.
 */
import type { CardId, ErrorInfo, Run, RunId } from "@bokybot/protocol";
import { costOf } from "../agent/cost.ts";
import {
  type CardRunSpec,
  type CardRunStarted,
  UNFINISHED,
} from "../agent/loop.ts";
import {
  type CardOutcome,
  failedOutcome,
  parseCardOutcome,
} from "./card-outcome.ts";
import { cardBranch } from "./card-session.ts";
import { cardRef } from "./review.ts";
import { zeroResultReason } from "./watchdog.ts";
import type { ProjectRef, ProjectWorkspace } from "./workspace.ts";

/** The workspace calls a card run makes (H-72), the one the outcome needs (H-80) and the reviewer's diff (H-75). */
export interface CardRunWorkspace
  extends Pick<
    ProjectWorkspace,
    "prepareRun" | "bundleRun" | "importRun" | "hasCommit" | "reviewDiff"
  > {}

/**
 * How a card run ended. `parked`: a shutdown stopped it unfinished, its folder and its
 * checkpoint kept, for a restart to resume (`StartCardRunOptions.resume`). `blocked`: the
 * worker said it needs the owner (H-80).
 */
export type CardRunStatus =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "parked"
  | "blocked";

/** The card's work, as it landed in `main.git` (H-72). */
export interface CardRunWork {
  /** The commit the work landed on: `main.git`'s own answer, never a value the run said. */
  sha: string;
  /** The ref it landed on: `refs/cards/<card id>` (H-75 reads the diff from it). */
  ref: string;
}

/** What a card run ended with. */
export interface CardRunOutcome {
  status: CardRunStatus;
  /** The model turns the run took: the scheduler counts them against the project's budget. */
  turns: number;
  /** The tokens the run spent. */
  tokens: number;
  /** Only on a success: the card's work, ready for review. */
  work?: CardRunWork;
  /** Why the run ended without work to review. */
  error?: ErrorInfo;
  /**
   * H-80: the outcome the contract resolved to. Exactly one per run that ended: a run
   * with no outcome, a malformed one, a crash, a deadline or an unknown sha is `failed`.
   * Absent for a run the owner cancelled and for one a shutdown parked: neither is a
   * worker outcome.
   */
  outcome?: CardOutcome;
}

/** A card run in flight. */
export interface CardRunHandle {
  /** The run's id. The run's folder is named after it (H-72). */
  runId: RunId;
  /** The card the run works. */
  cardId: CardId;
  /** Asks the run to stop (the owner's stop, H-76). Safe to call twice. */
  cancel(): void;
  /** Settles when the run ends. Never rejects. */
  done: Promise<CardRunOutcome>;
}

export interface StartCardRunOptions {
  /** H-72's workspace for the project. */
  workspace: CardRunWorkspace;
  /** The project the card belongs to: its id, its owner and its device. */
  project: ProjectRef;
  /** The run's session (card-session.ts): the card's model, its tools and its prompt. */
  spec: CardRunSpec;
  /**
   * The commit the card's branch starts at: main's recorded SHA (H-72). The Hub's own
   * value, never the card's and never the model's.
   */
  startSha: string;
  /**
   * The commit to tag `base` after a merge conflict (H-72). Absent on a first attempt.
   */
  baseSha?: string | undefined;
  /** Starts the run: the loop's card mode (`agent/loop.ts`). */
  start: (spec: CardRunSpec) => CardRunStarted;
  /**
   * A parked run resuming (`spec.resume` is set): its folder is already there, with its
   * work in it, so it is not made again.
   */
  resume?: boolean;
}

/**
 * A failed run: the Hub's own words for the reason, and the outcome the contract
 * resolved to (H-80). The worker's own reason is only ever in `outcome.reason`.
 */
function failed(
  turns: number,
  tokens: number,
  error: ErrorInfo | undefined,
  reason: string,
): CardRunOutcome {
  return {
    status: "failed",
    turns,
    tokens,
    error: error ?? { code: "run_failed", message: "the run failed" },
    outcome: failedOutcome(reason),
  };
}

/**
 * Starts one card run: its folder, the run itself, and its work out of the folder.
 *
 * The run's spec carries the card's id and the run's id, so the branch, the folder and the
 * ref are all derived from Hub ids — never from the card's text and never from the model.
 */
export function startCardRun(options: StartCardRunOptions): CardRunHandle {
  const { workspace, project, spec, startSha, start } = options;
  const cardId = spec.cardId;
  const runId = spec.runId;
  const branch = cardBranch(cardId);
  let cancelled = false;
  let started: CardRunStarted | undefined;

  const done = (async (): Promise<CardRunOutcome> => {
    try {
      return await runToEnd();
    } catch {
      // `done` never rejects: a broken workspace or a broken start is a failed run.
      return failed(
        0,
        0,
        {
          code: "run_failed",
          message: "the run did not end cleanly",
        },
        "the run did not end cleanly",
      );
    }
  })();

  async function runToEnd(): Promise<CardRunOutcome> {
    const prepared = options.resume
      ? { ok: true as const }
      : await workspace.prepareRun({
          project,
          cardId,
          runId,
          branch,
          startSha,
          ...(options.baseSha === undefined
            ? {}
            : { baseSha: options.baseSha }),
        });
    if (!prepared.ok) {
      // No folder, no run: the card's work would have nowhere to happen.
      return failed(0, 0, prepared.error, "the run's folder could not be made");
    }
    if (cancelled) {
      // Stopped while the folder was being made: the run never starts.
      return { status: "cancelled", turns: 0, tokens: 0 };
    }
    const run = start(spec);
    started = run;
    let ended: {
      run: Run;
      turns: number;
      answer?: string;
      modelCalls?: number;
      modelErrors?: number;
    };
    try {
      ended = await run.done;
    } catch {
      return failed(
        0,
        0,
        {
          code: "run_failed",
          message: "the run did not end cleanly",
        },
        "the run did not end cleanly",
      );
    }
    const turns = ended.turns;
    const tokens = costOf(ended.run.usage).total;
    if (UNFINISHED.includes(ended.run.status)) {
      // Parked by a shutdown: its folder stays, for the restart that resumes it.
      return { status: "parked", turns, tokens };
    }
    if (ended.run.status === "cancelled") {
      // The owner's stop: not a worker outcome, and no work to review.
      return { status: "cancelled", turns, tokens };
    }
    if (ended.run.status !== "succeeded") {
      // A crash or a run deadline: the run failed, so the card failed with it (H-80).
      return failed(
        turns,
        tokens,
        {
          code: ended.run.error?.code ?? "run_failed",
          message: "the run did not finish",
        },
        ended.run.error?.code === "timeout"
          ? "the run reached its deadline"
          : "the run did not finish",
      );
    }
    // H-80: the outcome contract. The run's answer is read against the closed shape, and
    // only a `DONE` whose commit is on the card's ref carries work to review.
    const outcome = parseCardOutcome(ended.answer);
    if (outcome.kind === "missing") {
      return failed(
        turns,
        tokens,
        {
          code: "no_outcome",
          message: "the run ended without an outcome",
        },
        "the run ended without an outcome",
      );
    }
    if (outcome.kind === "malformed") {
      return failed(
        turns,
        tokens,
        {
          code: "bad_outcome",
          message: "the run's outcome was not in the required shape",
        },
        "the run's outcome was not in the required shape",
      );
    }
    if (outcome.kind === "failed") {
      // The worker said so. Its reason is text (INV-15): it is kept, never obeyed.
      return {
        status: "failed",
        turns,
        tokens,
        error: { code: "run_failed", message: "the worker reported a failure" },
        outcome,
      };
    }
    if (outcome.kind === "blocked") {
      // The worker needs the owner: the card waits for them (H-80, H-81).
      return { status: "blocked", turns, tokens, outcome };
    }
    // H-79: a DONE with nothing behind it is a FAILED run, not a finished one. The
    // watchdog would only repeat what the run's own facts already say.
    const zero = zeroResultReason({
      cardId,
      runId,
      attempted: turns,
      modelCalls: ended.modelCalls ?? 0,
      modelErrors: ended.modelErrors ?? 0,
      reportedDone: true,
      diffEmpty: false,
    });
    if (zero !== undefined) {
      return failed(
        turns,
        tokens,
        { code: "zero_result", message: zero },
        zero,
      );
    }
    const bundled = await workspace.bundleRun({
      project,
      cardId,
      runId,
      branch,
    });
    if (!bundled.ok) {
      return failed(
        turns,
        tokens,
        bundled.error,
        "the work could not be bundled",
      );
    }
    const imported = await workspace.importRun({
      project,
      cardId,
      runId,
      branch,
    });
    if (!imported.ok) {
      return failed(
        turns,
        tokens,
        imported.error,
        "the work could not be imported",
      );
    }
    if (!imported.sha) {
      // The work landed with no tip commit: nothing to review, so nothing is reviewed.
      return failed(
        turns,
        tokens,
        {
          code: "import_failed",
          message: "bundle: it has no tip commit",
        },
        "the work landed with no tip commit",
      );
    }
    // The sha the worker named has to be on the card's own ref: a commit that was never
    // made fails the run, so a card never reaches review on a made-up sha.
    const onRef = await workspace.hasCommit({
      project,
      cardId,
      sha: outcome.sha,
    });
    if (!onRef) {
      return failed(
        turns,
        tokens,
        {
          code: "unknown_sha",
          message: "the outcome's commit is not on the card's ref",
        },
        "the outcome's commit is not on the card's ref",
      );
    }
    // H-79: the tip is still the commit the run started at, so the "done" work is empty.
    // The worker named a real commit on the ref, but it changed nothing.
    if (imported.sha === options.startSha) {
      return failed(
        turns,
        tokens,
        {
          code: "zero_result",
          message: "the run reported done with an empty diff",
        },
        "the run reported done with an empty diff",
      );
    }
    return {
      status: "succeeded",
      turns,
      tokens,
      work: { sha: imported.sha, ref: cardRef(cardId) },
      outcome,
    };
  }

  return {
    runId,
    cardId,
    cancel: () => {
      cancelled = true;
      started?.cancel();
    },
    done,
  };
}
