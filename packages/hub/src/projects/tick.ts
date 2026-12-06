/**
 * H-78: the project tick — the loop that owns "what happens next".
 *
 * One deterministic, idempotent loop per active project. It runs every 60 s and again on
 * every card, run or answer event, and it derives each card's next step from stored
 * facts only: its column, its dependencies, whether its run is in flight, how many
 * attempts it had and how many reviews it failed. The tick performs exactly that step:
 *
 *   Ready → the scheduler starts it (H-76) → For Review → a reject back to In Progress
 *   with the notes → another attempt → Complete and merge.
 *
 * Two rules hold everywhere:
 *
 * - **The tick never starts a run and never counts the concurrency cap.** H-76's
 *   scheduler does both: the tick feeds it the board (`addCard`/`setColumn`) and the
 *   scheduler starts what is Ready within its cap.
 * - **Model output never decides a transition.** A card completes only on a parsed
 *   review verdict (H-75's fixed shape); a run's own words, a card's text and a
 *   tool's output are data (INV-15).
 *
 * A card whose next step is not defined — a run that failed twice, a card nothing can
 * unblock — raises an alert (H-79's slot): a note on the card, so the owner sees it
 * instead of a silent stall.
 */
import type {
  Card,
  CardColumn,
  CardId,
  DevTier,
  ModelRef,
  Project,
  ProjectId,
  ProjectStatus,
  UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { Dispatch, ProjectScheduler } from "./scheduler.ts";
import type { ProjectService } from "./service.ts";
import { createWatchdog, type WatchdogEvent } from "./watchdog.ts";

/**
 * How many times a card's run may be tried before the tick stops deciding for it and
 * asks the owner instead (H-80's one retry; the tick's own ceiling until then).
 */
export const MAX_CARD_ATTEMPTS = 2;

/** The gap between two ticks (Sarel 2026-10-14: 60 s). */
export const DEFAULT_TICK_INTERVAL_MS = 60_000;

/** What the tick knows about one card. */
export interface TickCard {
  readonly parked?: boolean;
  readonly id: CardId;
  readonly column: CardColumn;
  readonly deps: readonly CardId[];
  /** True while the card waits for the owner (H-77). */
  readonly needsYou: boolean;
  readonly tier: DevTier;
  /** How many runs the card has had (H-67 counts them). */
  readonly attempts: number;
  /** Consecutive failed reviews (H-71): a rejected card goes back for another attempt. */
  readonly reviewFailures: number;
  /** True while the card's run is in flight (H-67's card run row). */
  readonly running: boolean;
}

/** Everything the tick reads. It is a fact, never a decision. */
export interface TickFacts {
  readonly projectId: ProjectId;
  readonly status: ProjectStatus;
  readonly cards: readonly TickCard[];
  /** The cards that are Complete: a blocked card's dependencies are all of them. */
  readonly complete: ReadonlySet<CardId>;
}

/** What the tick does with one card. */
export type TickAction =
  /** Blocked → Ready: its dependencies are done, so it may run. */
  | { readonly kind: "ready"; readonly cardId: CardId }
  /** Ready → the scheduler's business: it starts the card within its cap (H-76). */
  | { readonly kind: "schedule"; readonly cardId: CardId }
  /** For Review → the reviewer (H-75). */
  | { readonly kind: "review"; readonly cardId: CardId }
  /** No next step: the owner is told (H-79's slot). */
  | {
      readonly kind: "alert";
      readonly cardId: CardId;
      readonly reason: string;
    };

/**
 * The plan: one action per card that has a next step, in the board's order. Pure: the
 * same facts always give the same plan, and the plan decides nothing about a run.
 */
export function planTick(facts: TickFacts): TickAction[] {
  const actions: TickAction[] = [];
  for (const card of facts.cards) {
    if (card.parked) continue;
    switch (card.column) {
      case "blocked":
        // Waiting on the owner (H-77) or on a dependency: a defined next step, and the
        // tick has nothing to do for it.
        if (card.needsYou) continue;
        if (card.deps.every((dep) => facts.complete.has(dep))) {
          actions.push({ kind: "ready", cardId: card.id });
        }
        continue;
      case "ready":
        actions.push({ kind: "schedule", cardId: card.id });
        continue;
      case "in_progress":
        // The run is in flight: its result decides what happens next.
        if (card.running) continue;
        if (card.reviewFailures > 0) {
          // A rejected card: another attempt (H-75 sends it back with the notes).
          actions.push({ kind: "ready", cardId: card.id });
          continue;
        }
        if (card.attempts < MAX_CARD_ATTEMPTS) {
          // The run ended without work: one more attempt (H-80's retry).
          actions.push({ kind: "ready", cardId: card.id });
          continue;
        }
        actions.push({
          kind: "alert",
          cardId: card.id,
          reason: "the card's run failed and its retry is used up",
        });
        continue;
      case "for_review":
        if (card.needsYou) continue;
        actions.push({ kind: "review", cardId: card.id });
        continue;
      case "complete":
        continue;
    }
  }
  return actions;
}

/** H-75's verdict, as the tick reads it: a parsed shape, never prose. */
export interface TickVerdict {
  readonly passed: boolean;
  /** The model that reviewed it (absent for harness-brain reviewers). */
  readonly reviewer?: ModelRef;
  /** The reviewer's notes (H-75). */
  readonly notes: string;
  /** The commit the reviewer saw: only this one merges (H-72, H-75). */
  readonly reviewedSha?: string;
}

/** Reviews a card that is For Review. Null when the card could not be reviewed at all. */
export type TickReviewer = (card: Card) => Promise<TickVerdict | null>;

/** What a project needs before its cards can run. */
export type MergeOutcome = "merged" | "bounced" | "main_changed";

export interface ProjectRunners {
  /** H-76's dispatch: starts a Ready card's run (H-67). */
  readonly dispatch: Dispatch;
  readonly assignmentIssue?: (card: Card) => string | undefined;
  /**
   * H-85: adopts the card runs a restart interrupted, from their stored checkpoints.
   * H-67's dispatch drops a run it cannot resume (and its card is left for the tick).
   */
  readonly resume?: () => readonly unknown[];
  /** H-75's review of a finished card. */
  readonly review: TickReviewer;
  /**
   * H-72's merge of the reviewed commit into `main`. `bounced` when it did not merge (a
   * conflict): the card goes back for another attempt instead of completing.
   * `main_changed` when `main` is not the commit the Hub computed: nothing more merges.
   */
  readonly merge?: (card: Card, reviewedSha: string) => Promise<MergeOutcome>;
  /**
   * H-83: false when every model the card may run on is limited until its reset. The
   * scheduler then leaves it Ready instead of dispatching a run that cannot run.
   */
  readonly isRunnable?: (card: {
    readonly id: string;
    readonly tier: DevTier;
    readonly shield?: boolean;
  }) => boolean;
}

/** A note the tick puts on a card (H-79's alert, and the review's own note). */
export interface TickNote {
  readonly projectId: ProjectId;
  readonly cardId: CardId;
  readonly userId: UserId;
  readonly author: "orchestrator" | "reviewer";
  readonly model: ModelRef;
  readonly text: string;
  readonly reason: string;
}

/** What one tick did. */
export interface TickReport {
  readonly projectId: ProjectId;
  /** The actions the plan held. */
  readonly actions: readonly TickAction[];
  /** The actions that were carried out. */
  readonly applied: readonly TickAction[];
  /** The cards that raised an alert. */
  readonly alerts: readonly { cardId: CardId; reason: string }[];
}

export interface ProjectTickOptions {
  /** The board (H-60) the tick reads and writes. */
  projects: ProjectService;
  /**
   * The Hub owner, whose projects the tick runs. V1 is owner-only (H-60), and every read
   * is scoped to a user (INV-04), so the tick reads the owner's projects and no one's
   * else.
   */
  owner: UserId;
  /**
   * Builds what a project needs to run its cards, or null when it cannot run them yet
   * (no workspace, no team). A project without runners is left alone.
   */
  setup: (project: Project) => ProjectRunners | null;
  logger?: Logger;
  /** How often the tick runs. Default {@link DEFAULT_TICK_INTERVAL_MS}. */
  intervalMs?: number;
  /** How many times one notification may make the tick run again. */
  maxRounds?: number;
  /**
   * H-88: whether the host may start one more card worker, given how many run across
   * every project. The scheduler asks this before it starts a Ready card.
   */
  admit?: (active: number) => boolean;
  /**
   * Injected clock: H-79's watchdog and the tick's own stored state (H-85) read it, so
   * tests never read the wall clock. Default `Date.now`.
   */
  now?: () => number;
  /**
   * DF-65: the owner's `projects` switch. Off, no tick runs, and `recover` adopts nothing;
   * the rows stay as they are until it is on again (then call `recover`). Scheduler
   * admission also checks this switch when a worker finishes. Default: on.
   */
  active?: () => boolean;
}

export interface ProjectTicks {
  /** Runs the tick for one project. Never throws: a project's failure is logged. */
  tick(projectId: ProjectId): Promise<TickReport>;
  /** Runs the tick for every active project. */
  tickAll(): Promise<TickReport[]>;
  /**
   * H-85: the Hub's boot. Adopts the runs a restart interrupted on active projects,
   * cancels the orphaned rows of the others, once per process. Every call runs a catch-up
   * tick per project; later enables never recover this process's live workers.
   */
  recover(): Promise<void>;
  /** Starts the 60 s loop. */
  start(): void;
  /** Stops the loop. */
  close(): void;
  /** The board changed: tick this project again. */
  notify(projectId: ProjectId): void;
}

/** A project runs only while it is `running`; a paused or stopped one is left alone. */
function isActive(status: ProjectStatus): boolean {
  return status === "running";
}

export function createProjectTicks(options: ProjectTickOptions): ProjectTicks {
  const { projects, logger } = options;
  const maxRounds = options.maxRounds ?? 10;
  const now = options.now ?? Date.now;
  const schedulers = new Map<ProjectId, ProjectScheduler>();
  const runners = new Map<ProjectId, ProjectRunners>();
  /** The cards the scheduler was given, and the tier it was last told. */
  const told = new Map<ProjectId, Map<CardId, { tier: DevTier }>>();
  /** The cards whose review is in flight: a second tick does not review them again. */
  const reviewing = new Set<CardId>();
  const ticking = new Set<ProjectId>();
  const dirty = new Set<ProjectId>();
  const watchdog = createWatchdog(options.now ? { now: options.now } : {});
  let timer: ReturnType<typeof setInterval> | undefined;
  let recovered = false;

  /** The board's facts, read fresh: the tick decides on what is stored now. */
  const factsFor = (
    project: Project,
    userId: UserId,
  ): { facts: TickFacts; cards: Card[] } => {
    const cards = projects.repo.listCards(userId, project.id);
    const runs = projects.cardRuns.listCardRuns(userId, project.id);
    const running = new Set(runs.map((run) => run.cardId));
    const complete = new Set(
      cards.filter((c) => c.column === "complete").map((c) => c.id),
    );
    return {
      cards,
      facts: {
        projectId: project.id,
        status: project.status,
        // H-84: a running project can hold a top-up's cards; only approval places them.
        cards: cards
          .filter((card) => !card.held && !card.parked)
          .map((card) => ({
            id: card.id,
            column: card.column,
            deps: card.deps,
            needsYou: card.needsYou !== undefined,
            ...(card.parked ? { parked: true } : {}),
            tier: card.tier,
            attempts: card.attempts,
            reviewFailures: projects.repo.reviewFailures(userId, card.id),
            running: running.has(card.id),
          })),
        complete,
      },
    };
  };

  /**
   * Tells the scheduler what the board says, so it starts what is Ready within its cap
   * (H-76). The scheduler's own copy of a card is never set to Ready behind its back:
   * a card that is running stays running.
   */
  const sync = (projectId: ProjectId, card: Card): void => {
    const scheduler = schedulers.get(projectId);
    if (!scheduler) return;
    let seen = told.get(projectId);
    if (!seen) {
      seen = new Map();
      told.set(projectId, seen);
    }
    const known = seen.get(card.id);
    if (!known) {
      scheduler.addCard({
        id: card.id,
        column: card.column,
        tier: card.tier,
        // H-83: a 🛡 card never falls below its tier, so its chain is the tier alone.
        shield: card.tags.includes("security"),
      });
      seen.set(card.id, { tier: card.tier });
      return;
    }
    if (known.tier !== card.tier) {
      scheduler.setTier(card.id, card.tier);
      known.tier = card.tier;
    }
    // Always the board's column: the scheduler moves its own copy to In Progress when it
    // starts a run, so a "last told" column goes stale, and a rejected card's return to
    // Ready would never reach it (I-05).
    scheduler.setColumn(card.id, card.column);
  };

  /** The card's note: the alert (H-79) and the review's own note (H-75). */
  const note = (
    card: Card,
    author: "orchestrator" | "reviewer",
    model: ModelRef | undefined,
    text: string,
    reason: string,
    botMode = false,
  ): void => {
    if (!model && !botMode) return;
    projects.note(card.userId, card.id, {
      projectId: card.projectId,
      author,
      ...(model ? { model } : {}),
      text,
      reason,
    });
  };

  /** The model a note is from: the card's own model, else the project's orchestrator. */
  const modelOf = (card: Card, project: Project): ModelRef | undefined =>
    card.assignee ?? project.team?.orchestrator;

  /** The runners for a project, built once. */
  const runnersFor = (project: Project): ProjectRunners | null => {
    const known = runners.get(project.id);
    if (known) return known;
    let built: ProjectRunners | null;
    try {
      built = options.setup(project);
    } catch (error) {
      logger?.warn("project: its runners could not be built", {
        projectId: project.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
    if (!built) return null;
    runners.set(project.id, built);
    return built;
  };

  /** H-88: every project's running workers, for the host's admission decision. */
  const hostActive = (): number => {
    let active = 0;
    for (const scheduler of schedulers.values()) active += scheduler.running;
    return active;
  };

  /** H-88: one host-wide admission, whatever project asks. */
  const admitOne = (_active: number): boolean =>
    options.active?.() !== false &&
    (options.admit ? options.admit(hostActive()) : true);

  /** The scheduler for a project, built once (H-76). */
  const schedulerFor = (
    project: Project,
    userId: UserId,
    built: ProjectRunners,
  ): ProjectScheduler | null => {
    const known = schedulers.get(project.id);
    if (known) return known;
    try {
      const scheduler = projects.createScheduler(userId, project.id, {
        dispatch: built.dispatch,
        // H-83: the scheduler skips a card whose models are all limited.
        ...(built.isRunnable ? { isRunnable: built.isRunnable } : {}),
        admit: admitOne,
        onCallbackError: (error: unknown) => {
          logger?.warn("project: the scheduler's callback failed", {
            projectId: project.id,
            error: error instanceof Error ? error.name : "unknown",
          });
        },
      });
      schedulers.set(project.id, scheduler);
      return scheduler;
    } catch (error) {
      logger?.warn("project: it has no scheduler", {
        projectId: project.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };

  /** The review of a card that is For Review (H-75). */
  const review = async (
    card: Card,
    project: Project,
    built: ProjectRunners,
  ): Promise<void> => {
    if (reviewing.has(card.id)) return;
    // A merge earlier in this tick may have paused the project (H-72's moved `main`).
    if (
      projects.repo.getProject(card.userId, project.id)?.status !== "running"
    ) {
      return;
    }
    const current = projects.repo.getCard(card.userId, card.id);
    if (
      current?.column !== "for_review" ||
      current.needsYou ||
      !projects.beginReview(card.id)
    )
      return;
    reviewing.add(card.id);
    try {
      const verdict = await built.review(card);
      if (!verdict) {
        if (project.mode === "bots") return;
        note(
          card,
          "orchestrator",
          modelOf(card, project),
          "the card could not be reviewed",
          "the reviewer did not answer",
        );
        return;
      }
      if (!verdict.passed) {
        // H-71's escalation, and the card's notes: it goes back to In Progress, and the
        // next tick sends it around again.
        projects.recordReview(card.userId, card.id, {
          passed: false,
          ...(verdict.reviewer ? { reviewer: verdict.reviewer } : {}),
          notes: verdict.notes,
        });
        note(
          card,
          "reviewer",
          verdict.reviewer,
          "the review rejected the card",
          verdict.notes || "the reviewer rejected the card",
          project.mode === "bots",
        );
        return;
      }
      // A pass: only the commit the reviewer saw merges (H-72), and only then is the
      // card Complete.
      projects.recordReview(card.userId, card.id, {
        passed: true,
        ...(verdict.reviewer ? { reviewer: verdict.reviewer } : {}),
        notes: verdict.notes,
      });
      if (verdict.reviewedSha && built.merge) {
        const merged = await built.merge(card, verdict.reviewedSha);
        if (merged === "main_changed") {
          // H-72: the project pauses and the card needs the owner; no retry could merge.
          projects.mainMoved(card.userId, card.id);
          note(
            card,
            "orchestrator",
            modelOf(card, project),
            "nothing more merges",
            "main is not the commit the Hub merged, so the project is paused",
            project.mode === "bots",
          );
          return;
        }
        if (merged === "bounced") {
          // A conflict: the card goes back for another attempt.
          projects.move(card.userId, card.id, "in_progress");
          note(
            card,
            "reviewer",
            verdict.reviewer,
            "the reviewed commit did not merge",
            "the merge conflicted, so the card goes back for another attempt",
            project.mode === "bots",
          );
          return;
        }
        projects.updates.merged(card.userId, project.id);
      }
      // The scheduler closes the project once its copy of every card is Complete (H-76).
      if (project.mode === "bots") {
        for (const staged of projects.repo.listCards(card.userId, project.id)) {
          if (staged.held) sync(project.id, staged);
        }
      }
      sync(card.projectId, projects.move(card.userId, card.id, "complete"));
      note(
        card,
        "reviewer",
        verdict.reviewer,
        verdict.reviewedSha
          ? `reviewed ${verdict.reviewedSha}`
          : "the review passed",
        verdict.notes || "the reviewer passed the card",
        project.mode === "bots",
      );
    } catch (error) {
      logger?.warn("project: a card's review failed", {
        projectId: project.id,
        cardId: card.id,
        error: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      reviewing.delete(card.id);
      projects.endReview(card.id);
    }
  };

  /** One tick for one project: read the facts, plan, act. */
  const tickOnce = async (projectId: ProjectId): Promise<TickReport> => {
    const empty: TickReport = {
      projectId,
      actions: [],
      applied: [],
      alerts: [],
    };
    const userId = options.owner;
    const found = projects.repo.getProject(userId, projectId);
    if (!found) return empty;
    projects.updates.check(userId, projectId);
    if (!isActive(found.status)) return empty;
    // H-84: one backlog top-up before quiet hours. The planner call can take minutes, so
    // the tick does not wait for it; its cards are held for the owner (H-74).
    if (projects.updates.topUpDue(userId, projectId)) {
      projects.topUp(userId, projectId).catch((error) => {
        logger?.warn("project: the quiet-hours top-up failed", {
          projectId,
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    const built = runnersFor(found);
    if (!built) return empty;
    const scheduler = schedulerFor(found, userId, built);
    if (!scheduler) return empty;

    const { facts, cards } = factsFor(found, userId);
    // The scheduler knows every card on the board, not only the ones it starts: it closes
    // the project once its cards are all Complete, so a card it never heard of would let
    // it close early (I-05). A held card (H-84) is not on the board yet.
    if (found.mode === "bots") {
      for (const card of cards) if (card.held) sync(projectId, card);
    }
    for (const card of cards) if (!card.held) sync(projectId, card);
    const actions = planTick(facts);
    const applied: TickAction[] = [];
    const alerts: { cardId: CardId; reason: string }[] = [];

    for (const action of actions) {
      if (options.active?.() === false) break;
      const card = cards.find((c) => c.id === action.cardId);
      if (!card) continue;
      switch (action.kind) {
        case "ready": {
          // Blocked → Ready, or a failed or rejected card back for another attempt.
          try {
            projects.move(userId, action.cardId, "ready");
          } catch (error) {
            logger?.debug("project: a card could not go to ready", {
              projectId,
              cardId: action.cardId,
              error: error instanceof Error ? error.name : "unknown",
            });
            continue;
          }
          const moved = projects.repo.getCard(userId, action.cardId);
          if (moved) sync(projectId, moved);
          applied.push(action);
          continue;
        }
        case "schedule": {
          // The scheduler starts it, within its cap: the tick only tells it the card.
          const current = projects.repo.getCard(userId, action.cardId);
          if (!current) continue;
          const issue =
            current.column === "ready"
              ? built.assignmentIssue?.(current)
              : undefined;
          if (issue) projects.blockUnconfigured(current, issue);
          else sync(projectId, current);
          applied.push(action);
          continue;
        }
        case "review": {
          await review(card, found, built);
          applied.push(action);
          continue;
        }
        case "alert": {
          alerts.push({ cardId: action.cardId, reason: action.reason });
          note(
            card,
            "orchestrator",
            modelOf(card, found),
            "the card has no next step",
            action.reason,
            found.mode === "bots",
          );
          logger?.warn("project: a card has no next step", {
            projectId,
            cardId: action.cardId,
            reason: action.reason,
          });
          applied.push(action);
          continue;
        }
      }
    }
    // H-79: the watchdog reads the same facts after the tick acted, so a stuck run or an
    // idle slot is noted once. Its heals are bounded in the watchdog's own state.
    for (const event of watchdogEvents(found, userId, scheduler.running)) {
      const card = event.cardId
        ? projects.repo.getCard(userId, event.cardId)
        : undefined;
      if (!card) continue;
      note(
        card,
        "orchestrator",
        modelOf(card, found),
        `watchdog: ${event.condition}`,
        event.reason,
        found.mode === "bots",
      );
      logger?.warn("project: the watchdog fired", {
        projectId,
        condition: event.condition,
        action: event.action,
        ...(event.cardId ? { cardId: event.cardId } : {}),
      });
    }
    // H-90: an incident that cleared appends its lesson, with the structural rule that
    // guards it. The watchdog keeps no lessons itself: the caller writes them.
    for (const event of watchdog.takeResolved()) {
      try {
        projects.recordLesson(userId, event, event.projectId);
      } catch (error) {
        logger?.warn("project: its lesson could not be saved", {
          projectId: event.projectId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }

    // H-85: the tick's own state lives in the DB, beside the outcomes and attempts, so a
    // restart can see when the board last moved.
    try {
      projects.repo.markTick(userId, projectId, now(), applied.length > 0);
    } catch (error) {
      logger?.debug("project: its tick time could not be recorded", {
        projectId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
    return { projectId, actions, applied, alerts };
  };

  /** H-79's facts for one project: the board plus its in-flight runs. */
  const watchdogEvents = (
    project: Project,
    userId: UserId,
    running: number,
  ): WatchdogEvent[] => {
    try {
      const cards = projects.repo.listCards(userId, project.id);
      const runs = projects.cardRuns.listCardRuns(userId, project.id);
      const runByCard = new Map(runs.map((run) => [run.cardId, run]));
      const complete = new Set(
        cards.filter((card) => card.column === "complete").map((c) => c.id),
      );
      return watchdog.check({
        projectId: project.id,
        status: project.status,
        cards: cards.map((card) => {
          const run = runByCard.get(card.id);
          return {
            id: card.id,
            column: card.column,
            tier: card.tier,
            deps: card.deps,
            needsYou: card.needsYou !== undefined,
            ...(card.parked ? { parked: true } : {}),
            running: run !== undefined,
            ...(run === undefined
              ? {}
              : { runId: run.runId, runUpdatedAt: run.updatedAt }),
          };
        }),
        complete,
        concurrency: project.limits.concurrency,
        running,
        ...(project.watchdog === undefined
          ? {}
          : { thresholds: project.watchdog }),
      });
    } catch (error) {
      logger?.warn("project: the watchdog could not read its facts", {
        projectId: project.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return [];
    }
  };

  /**
   * The projects the tick runs: the owner's own (V1 is owner-only, H-60).
   */
  const listProjects = (): Project[] =>
    projects.repo.listProjects(options.owner);

  return {
    async tick(projectId: ProjectId): Promise<TickReport> {
      if (options.active?.() === false)
        return { projectId, actions: [], applied: [], alerts: [] };
      if (ticking.has(projectId)) {
        dirty.add(projectId);
        return { projectId, actions: [], applied: [], alerts: [] };
      }
      ticking.add(projectId);
      try {
        let report: TickReport = {
          projectId,
          actions: [],
          applied: [],
          alerts: [],
        };
        let round = 0;
        do {
          dirty.delete(projectId);
          report = await tickOnce(projectId);
          round += 1;
        } while (
          options.active?.() !== false &&
          dirty.has(projectId) &&
          round < maxRounds
        );
        return report;
      } catch (error) {
        // A tick never throws: a broken project (or a Hub that is closing) is logged,
        // not an unhandled rejection that takes the process down.
        logger?.warn("project: its tick failed", {
          projectId,
          error: error instanceof Error ? error.name : "unknown",
        });
        return { projectId, actions: [], applied: [], alerts: [] };
      } finally {
        ticking.delete(projectId);
      }
    },
    async tickAll(): Promise<TickReport[]> {
      const reports: TickReport[] = [];
      let projects: Project[];
      try {
        projects = listProjects();
      } catch {
        // The Hub is closing: the database is gone, and there is nothing to tick.
        return reports;
      }
      for (const project of projects) {
        reports.push(await this.tick(project.id));
      }
      return reports;
    },
    async recover(): Promise<void> {
      if (options.active?.() === false) return;
      if (recovered) {
        await this.tickAll();
        return;
      }
      let listed: Project[];
      try {
        listed = listProjects();
      } catch {
        return;
      }
      // DF-65: finish the boot-only sweep before any catch-up tick can start workers.
      // Re-enabling Projects must never adopt or delete runs owned by this process.
      recovered = true;
      for (const project of listed) {
        const built = runnersFor(project);
        if (built && isActive(project.status)) {
          // Adopt what the previous process was running: each checkpoint carries on under
          // its own run id and folder, so no second run is started for the same card.
          try {
            built.resume?.();
          } catch (error) {
            logger?.warn("project: its runs could not be resumed", {
              projectId: project.id,
              error: error instanceof Error ? error.name : "unknown",
            });
          }
        } else if (built) {
          // Not active: nothing will resume these, so cancel the orphaned rows and put
          // their cards back where the scheduler may pick them up if the owner resumes.
          for (const run of projects.cardRuns.listCardRuns(
            options.owner,
            project.id,
          )) {
            projects.cardRuns.deleteCardRun(options.owner, run.runId);
            const card = projects.repo.getCard(options.owner, run.cardId);
            if (card?.column === "in_progress") {
              try {
                projects.move(options.owner, run.cardId, "ready");
              } catch {
                // A card that cannot move is the tick's to alert on, not the boot's.
              }
            }
          }
        }
      }
      // H-85: catch up after every enable, without recovering live runs again.
      await this.tickAll();
    },
    start() {
      if (timer || options.active?.() === false) return;
      timer = setInterval(() => {
        void this.tickAll();
      }, options.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
      timer.unref?.();
    },
    close() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    notify(projectId: ProjectId) {
      void this.tick(projectId);
    },
  };
}
