/**
 * H-67: the board's side of a card run. A Ready card goes out through H-76's scheduler
 * (`dispatch`), its run works the card in its own folder (`card-runner.ts`), and a run whose
 * work landed on `refs/cards/<card id>` moves its card to For Review, where H-75's review
 * takes it. Nothing else moves the card on: a failed run leaves it In Progress, and only a
 * review completes it.
 *
 * H-80: the run's ending is an outcome, and the outcome decides what happens next. A
 * `DONE` goes to review, a `BLOCKED` raises one needs-you item, and a `FAILED` is retried
 * once and then counts for H-71's escalation. The run never moves its own card: the board
 * moves it here, from the recorded outcome.
 *
 * A Hub restart resumes a card run (`resume`): the loop checkpoints the run's conversation
 * with its model after every model turn and every turn's tool results, a shutdown parks the
 * run instead of cancelling it, and the resumed run carries on under its own run id, in its
 * own folder, with the call ids it had — so an approval it raised is met, not asked again
 * (H-77). H-78's tick is the caller of both: it hands `dispatch` to the scheduler and calls
 * `resume` when the Hub starts.
 */
import {
  type ApprovalId,
  type Bot,
  type Card,
  type CardId,
  type DevTeam,
  type ModelRef,
  newId,
  type ProjectId,
  type RunId,
} from "@bokybot/protocol";
import type {
  AgentLoop,
  Authorization,
  CallToAuthorize,
  CardRunCheckpoint,
  ResolvedModel,
} from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { AuditRepo } from "../storage/audit.ts";
import { workerPersona } from "./board-runner.ts";
import { type MatchOptions, matchBot, workerModel } from "./bot-matching.ts";
import { failedOutcome } from "./card-outcome.ts";
import type { CardRunRef } from "./card-run.ts";
import {
  type CardRunOutcome,
  type CardRunWork,
  type CardRunWorkspace,
  startCardRun,
} from "./card-runner.ts";
import { cardModelRef, cardRunSpec, effectiveTeam } from "./card-session.ts";
import { cardRunToolList } from "./card-tools.ts";
import { fallbackChain, type ModelLimits } from "./fallback.ts";
import type { CardRun, Dispatch, RunUsage } from "./scheduler.ts";
import type { ProjectService } from "./service.ts";
import type { ProjectRef } from "./workspace.ts";

export interface CardDispatchOptions {
  matchOptions?: (card: Card) => MatchOptions;
  /** The project, its owner (the run's user, INV-03) and its workspace device (H-72). */
  project: ProjectRef;
  projects: Pick<
    ProjectService,
    | "startCard"
    | "claimBot"
    | "move"
    | "awaitApproval"
    | "needsYouTool"
    | "cardRuns"
    | "recordOutcome"
    | "recordRunFailure"
    | "restartCard"
    | "needsYouDecision"
    | "reviewCard"
    | "note"
  >;
  /** The owner's own team, for a project with none of its own (P-12). */
  ownerTeam: () => DevTeam | null;
  /** Resolves a tier's model for the owner. */
  resolveModel: (ref: ModelRef) => ResolvedModel | null;
  /** The archived bot a card run wears (`projectBot`). */
  bot: Bot;
  loop: Pick<AgentLoop, "runCard">;
  workspace: CardRunWorkspace;
  /** Main's recorded SHA (H-72): the commit a card's branch starts at. The Hub's own value. */
  mainSha: () => string;
  /**
   * The card run's rule: the approvals service's `cardRun`. It calls `onAsk` once a call
   * waits on the owner, so the card shows it as "needs you" (H-77).
   */
  authorize: (
    call: CallToAuthorize,
    ref: CardRunRef,
    onAsk: (approvalId: ApprovalId) => void,
  ) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger: Logger;
  now?: () => number;
  /** A run's model turns. */
  maxTurns?: number;
  /** A run's wall-clock limit. */
  maxRunMs?: number;
  /** H-83's shared limit tracker: a 429 marks a model limited across every run. */
  limits?: ModelLimits;
  /**
   * Whether a finished run's work is reviewed here, right after the run (H-75). Default
   * true. False where H-78's tick reviews For Review cards itself and merges the reviewed
   * commit: two reviewers would race on the same card, and this one never merges.
   */
  review?: boolean;
  /** DF-65: re-check the owner's Projects switch before launching a retry. */
  active?: () => boolean;
}

export interface CardDispatch {
  /** H-76's `dispatch`: starts a Ready card's run and moves the card In Progress. */
  dispatch: Dispatch;
  /**
   * Resumes the project's interrupted card runs. A run with no usable checkpoint records
   * FAILED, so a crash cannot silently disappear from the card's attempts.
   */
  resume(): { cardId: CardId; run: CardRun }[];
  /**
   * H-75: settles when the reviews in flight are done. A review runs after its run, so it
   * never holds a scheduler slot; a caller that must wait for one (the tick, a test) awaits
   * this.
   */
  idle(): Promise<void>;
}

/** A launched run, before it settles (H-67's runner). */
interface Launched {
  runId: RunId;
  cancel(): void;
  done: Promise<CardRunOutcome>;
}

export function createCardDispatch(options: CardDispatchOptions): CardDispatch {
  const { project, projects, logger } = options;
  const userId = project.ownerId;
  const store = projects.cardRuns;
  /** The reviews in flight: each settles on its own, none of them blocks a run. */
  const reviews = new Set<Promise<void>>();

  const assignee = (card: Card, fallback = false): ModelRef | null => {
    const row = store.getProject(userId, card.projectId);
    const team = row ? effectiveTeam(row, options.ownerTeam()) : null;
    if (fallback && team) {
      const next = fallbackChain(team, card.tier, {
        shield: card.tags.includes("security"),
      })[1];
      if (next) return next;
    }
    return row ? cardModelRef(row, options.ownerTeam(), card.tier) : null;
  };

  /**
   * H-75: the card's work is reviewed by another model. The reviewer reads the card's text
   * and the diff of the reviewed commit (H-72's workspace), and the verdict is the only
   * thing that completes the card.
   */
  const review = async (card: Card, work: CardRunWork): Promise<void> => {
    try {
      const diff = await options.workspace.reviewDiff({
        project,
        cardId: card.id,
        recordedSha: options.mainSha(),
        reviewedSha: work.sha,
      });
      await options.projects.reviewCard(
        userId,
        card.id,
        diff.ok
          ? { reviewedSha: work.sha, diff: diff.output }
          : {
              reviewedSha: work.sha,
              diff: null,
              reason:
                diff.error?.code === "diff_too_large"
                  ? "the diff is too large to review"
                  : "the diff could not be read",
            },
      );
    } catch {
      logger.warn("a card could not be reviewed", { cardId: card.id });
    }
  };

  /**
   * H-80: what a run's ending means for the card.
   *
   * The outcome is recorded first: it is the fact the tick (H-78) and the watchdog (H-79)
   * read, and it is written before anything moves so a card's history never depends on
   * which of its moves succeeded.
   *
   * Then the card moves, and only the Hub moves it:
   *
   * - `DONE` puts the card For Review, where H-75's review takes it.
   * - `BLOCKED` raises exactly one needs-you item carrying the run's stated need.
   * - `FAILED` counts as a failed attempt for H-71's escalation. The first failure is
   *   retried once; the second escalates (one tier up, or the owner at the top tier).
   */
  const settle = async (
    card: Card,
    runId: RunId,
    outcome: CardRunOutcome,
    mayRetry: boolean,
  ): Promise<Launched | undefined> => {
    // Parked: the checkpoint stays, for the restart that resumes the run.
    if (outcome.status === "parked") return undefined;
    store.deleteCardRun(userId, runId);
    if (outcome.outcome) {
      projects.recordOutcome(userId, card.id, runId, outcome.outcome);
    }
    if (outcome.status === "succeeded") {
      try {
        // H-75 takes it from here: only a review completes a card.
        projects.move(userId, card.id, "for_review");
      } catch {
        logger.warn("a card's work could not go to review", { runId });
        return undefined;
      }
      if (!outcome.work || options.review === false) return undefined;
      // The review runs after the run, in its own turn: it never holds a scheduler slot.
      const pending = review(card, outcome.work);
      reviews.add(pending);
      void pending.finally(() => reviews.delete(pending));
      return undefined;
    }
    if (outcome.status === "blocked") {
      const need =
        outcome.outcome?.kind === "blocked" ? outcome.outcome.need : "";
      projects.needsYouDecision(userId, card.id, need);
      return undefined;
    }
    if (outcome.status === "failed") {
      const reason =
        outcome.outcome?.kind === "failed"
          ? outcome.outcome.reason
          : "the run failed";
      if (options.matchOptions) {
        if (card.attempts >= 2)
          projects.needsYouDecision(userId, card.id, reason);
        return undefined;
      }
      const step = projects.recordRunFailure(userId, card.id, reason);
      if (
        !mayRetry ||
        step.escalated ||
        step.needsYou ||
        options.active?.() === false
      ) {
        logger.warn("a card run failed", { runId, reason });
        return undefined;
      }
      // H-80: a model failure retries on H-83's fallback; a worker failure keeps its tier.
      const retryId = newId("run");
      const started = projects.restartCard(
        userId,
        card.id,
        retryId,
        assignee(card, outcome.error?.code === "provider_error"),
      );
      if (!started) return undefined;
      store.insertCardRun(userId, {
        runId: retryId,
        projectId: started.projectId,
        cardId: card.id,
      });
      logger.info("a card run is retried", { cardId: card.id, runId: retryId });
      return launch(started, retryId);
    }
    // Cancelled: the owner stopped it, and that is not a failure.
    return undefined;
  };

  const launch = (
    card: Card,
    runId: RunId,
    resume?: CardRunCheckpoint,
  ): Launched => {
    const row = store.getProject(userId, card.projectId);
    if (!row) throw new Error("card run: no such project");
    // The project's workspace says where its folders live: H-72's sandbox, or H-73's plain
    // folder on one of the owner's devices. The sandbox's auto-approve applies to the
    // sandbox only, so the rule has to know which one it is.
    const ref: CardRunRef = {
      projectId: row.id,
      cardId: card.id,
      runId,
      workspace: project.kind ?? "sandbox",
    };
    const tools = cardRunToolList(
      {
        ref,
        userId,
        deviceId: project.deviceId,
        authorize: async (call) => {
          // H-77: while the owner decides, the card is Blocked on that approval, and only
          // the decision moves it back: never Smart's judge, never YOLO. A resumed run may
          // find its approval already decided, so the card is freed whichever way it went.
          const decision = await options.authorize(call, ref, (approvalId) => {
            projects.awaitApproval(userId, card.id, approvalId);
          });
          projects.awaitApproval(userId, card.id, null);
          return decision;
        },
        router: options.router,
        audit: options.audit,
        ...(options.now ? { now: options.now } : {}),
      },
      projects.needsYouTool,
    );
    const matchOptions = options.matchOptions?.(card);
    const worker = matchOptions?.bots.find(
      (bot) => bot.id === card.assigneeBotId,
    );
    const match =
      worker &&
      matchOptions &&
      matchBot({
        ...matchOptions,
        bots: [worker],
        card: { ...card, pinnedBotId: worker.id },
      });
    const noteReader = (
      store as {
        listNotes?: (
          u: typeof userId,
          p: ProjectId,
          c?: CardId,
          limit?: number,
        ) => readonly import("@bokybot/protocol").CardNote[];
      }
    ).listNotes;
    const notes = noteReader
      ? noteReader(userId, row.id, undefined, 50)
          .filter(
            (n) =>
              (n.cardId === card.id &&
                (n.author === "owner" || n.author === "lead")) ||
              (n.cardId === undefined && n.author === "owner"),
          )
          .reverse()
      : undefined;
    const spec = {
      ...cardRunSpec({
        card,
        project: row,
        ...(notes && notes.length > 0 ? { notes } : {}),
        ownerTeam: options.ownerTeam(),
        resolveModel: options.resolveModel,
        tools,
        runId,
        bot: options.bot,
        ...(options.maxTurns === undefined
          ? {}
          : { maxTurns: options.maxTurns }),
        ...(options.maxRunMs === undefined
          ? {}
          : { maxRunMs: options.maxRunMs }),
        ...(options.limits ? { limits: options.limits } : {}),
        // H-83: one limit item per episode, on the card the run worked.
        onLimited: (ref, untilMs) => {
          const until =
            untilMs === undefined
              ? "its reset"
              : `its reset at ${new Date(untilMs).toISOString()}`;
          projects.note(userId, card.id, {
            projectId: row.id,
            author: "orchestrator",
            model: ref,
            text: `${ref.model} is rate limited; it is not used until ${until}`,
            reason: "the model is rate limited",
          });
        },
      }),
      checkpoint: (state: CardRunCheckpoint) =>
        store.checkpointCardRun(userId, runId, state),
      ...(resume ? { resume } : {}),
    };
    if (row.mode === "bots") {
      const matched = match && match.kind === "matched" ? match : null;
      spec.model = matched
        ? workerModel(matched, options.resolveModel, options.limits)
        : null;
      if (matched) spec.workerBot = matched.bot;
      if (worker) spec.system += `\n${workerPersona(worker)}`;
      Object.assign(spec, {
        maxTurns: Math.max(
          0,
          row.limits.maxTurns - (store.getUsage(userId, row.id)?.turns ?? 0),
        ),
      });
    }
    const handle = startCardRun({
      workspace: options.workspace,
      project,
      spec,
      startSha: options.mainSha(),
      start: (s) => options.loop.runCard(userId, s),
      ...(resume ? { resume: true } : {}),
    });
    return { runId, cancel: handle.cancel, done: handle.done };
  };

  /**
   * A run and its one retry, as the scheduler sees it: one slot, one spend. The retry
   * happens inside the run's own lifetime, so a project at its concurrency cap never runs
   * more cards than it may.
   */
  const chain = (first: Launched, card: Card, mayRetry: boolean): CardRun => {
    let current = first;
    let stopped = false;
    const done = (async (): Promise<RunUsage> => {
      let turns = 0;
      let tokens = 0;
      let handle = first;
      let retry = mayRetry;
      for (;;) {
        const outcome = await handle.done;
        turns += outcome.turns;
        tokens += outcome.tokens;
        // The owner's stop ends the chain: the run's ending is still recorded, but no
        // retry follows it.
        const next = await settle(
          card,
          handle.runId,
          outcome,
          retry && !stopped,
        );
        if (!next) return { turns, tokens };
        handle = next;
        current = next;
        // One retry, never two.
        retry = false;
      }
    })();
    return {
      cancel: () => {
        stopped = true;
        current.cancel();
      },
      done,
    };
  };

  const dispatch: Dispatch = (scheduled) => {
    const cardId = scheduled.id as CardId;
    const card = store.getCard(userId, cardId);
    if (!card) throw new Error("card run: no such card");
    const runId = newId("run");
    const candidates = options.matchOptions?.(card);
    if (candidates) {
      const match = matchBot(candidates);
      if (match.kind !== "matched") throw new Error("No eligible bot worker");
      const started = projects.claimBot(
        card,
        runId,
        match.bot.id,
        match.ref,
        match.reason,
      );
      return chain(launch(started, runId), started, false);
    }
    const started = projects.startCard(userId, cardId, runId, assignee(card));
    store.insertCardRun(userId, {
      runId,
      projectId: started.projectId,
      cardId,
    });
    return chain(launch(started, runId), started, true);
  };

  const resume: CardDispatch["resume"] = () =>
    store.listCardRuns(userId, project.id as ProjectId).flatMap((stored) => {
      const card = store.getCard(userId, stored.cardId);
      const working =
        card?.column === "in_progress" || card?.column === "blocked";
      if (!card || !working || !stored.checkpoint) {
        store.deleteCardRun(userId, stored.runId);
        if (card && working) {
          const reason = "the run could not be resumed";
          projects.recordOutcome(
            userId,
            card.id,
            stored.runId,
            failedOutcome(reason),
          );
          projects.recordRunFailure(userId, card.id, reason);
        }
        logger.warn("a card run could not be resumed", {
          runId: stored.runId,
        });
        return [];
      }
      return [
        {
          cardId: card.id,
          run: chain(
            launch(card, stored.runId, stored.checkpoint),
            card,
            !options.matchOptions,
          ),
        },
      ];
    });

  return {
    dispatch,
    resume,
    idle: async () => {
      while (reviews.size > 0) await Promise.all([...reviews]);
    },
  };
}
