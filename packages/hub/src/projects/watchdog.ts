/**
 * H-79: the progress watchdog and its bounded self-heal.
 *
 * Per project it watches five conditions and does one thing about each, never more:
 *
 * - **no-progress**: no card changed column for `noProgressMs` (60 min) while work is
 *   Ready or In Progress → a note on the card.
 * - **idle**: a free scheduler slot and a runnable Ready card for `idleMs` (10 min) →
 *   a note on the card.
 * - **stuck**: a run with no checkpoint change for `stuckMs` (15 min) → restart it once;
 *   a second stuck run becomes a needs-you item (H-81's slot).
 * - **zero-result**: a finished run that attempted nothing, whose every model call
 *   failed, or that claimed DONE with an empty diff → requeue once, then needs-you.
 * - **limit**: a provider said 429, quota or credits → note it once per model episode
 *   and hand the card to H-83's fallback.
 *
 * Every event is a `card.note` at the caller, with its reason. State is in memory, so
 * a condition fires once per episode and not on every tick; a board transition or a new
 * run starts a new episode.
 */
import type {
  CardColumn,
  CardId,
  DevTier,
  ProjectId,
  ProjectStatus,
  RunId,
} from "@bokybot/protocol";

/** The five conditions H-79 watches. */
export type WatchdogCondition =
  | "no-progress"
  | "idle"
  | "stuck"
  | "zero-result"
  | "limit";

/** What the watchdog does about a condition. */
export type WatchdogAction = "alert" | "heal" | "needs-you";

/** The bounded heals: restart a stuck run, requeue a zero-result, fall back on a limit. */
export type WatchdogHeal = "restart" | "requeue" | "fallback";

/** The defaults Sarel approved on 2026-10-14. */
export const DEFAULT_WATCHDOG_THRESHOLDS = {
  noProgressMs: 60 * 60_000,
  idleMs: 10 * 60_000,
  stuckMs: 15 * 60_000,
} as const;

export type WatchdogThresholds = {
  [K in keyof typeof DEFAULT_WATCHDOG_THRESHOLDS]: number;
};

/** A project's own thresholds; any missing one keeps the default. */
export type WatchdogThresholdInput = {
  [K in keyof WatchdogThresholds]?: number | undefined;
};

export function thresholdsFor(
  input?: WatchdogThresholdInput,
): WatchdogThresholds {
  const merged = { ...DEFAULT_WATCHDOG_THRESHOLDS };
  for (const key of Object.keys(merged) as (keyof WatchdogThresholds)[]) {
    const value = input?.[key];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value <= 0) {
      return { ...DEFAULT_WATCHDOG_THRESHOLDS };
    }
    merged[key] = value;
  }
  return merged;
}

/** What the watchdog knows about one card. */
export interface WatchdogCard {
  readonly id: CardId;
  readonly column: CardColumn;
  readonly tier: DevTier;
  readonly deps: readonly CardId[];
  readonly needsYou: boolean;
  readonly running: boolean;
  readonly runId?: RunId;
  /** The running run's last checkpoint or start, in epoch ms. */
  readonly runUpdatedAt?: number;
}

/** A finished run, as the board recorded it. */
export interface WatchdogFinishedRun {
  readonly cardId: CardId;
  readonly runId: RunId;
  /** Model turns the run took. Zero means it attempted nothing. */
  readonly attempted: number;
  readonly modelCalls: number;
  readonly modelErrors: number;
  readonly reportedDone: boolean;
  readonly diffEmpty: boolean;
}

/** A provider limit the Hub observed. */
export interface WatchdogLimit {
  /** `provider/model`: one episode per model. */
  readonly model: string;
  readonly reason: string;
  readonly cardId?: CardId;
  /** The provider's reset time, if it gave one. */
  readonly until?: number;
}

/** Everything one check reads. */
export interface WatchdogFacts {
  readonly projectId: ProjectId;
  readonly status: ProjectStatus;
  readonly cards: readonly WatchdogCard[];
  readonly complete: ReadonlySet<CardId>;
  readonly concurrency: number;
  readonly running: number;
  readonly thresholds?: WatchdogThresholdInput;
  readonly finishedRuns?: readonly WatchdogFinishedRun[];
  readonly limits?: readonly WatchdogLimit[];
  /** True while the tier's model is limited (H-83), so its cards are not runnable. */
  readonly isTierLimited?: (tier: DevTier) => boolean;
}

/** One alert or heal the caller records as a `card.note`. */
export interface WatchdogEvent {
  readonly condition: WatchdogCondition;
  readonly action: WatchdogAction;
  readonly projectId: ProjectId;
  readonly cardId?: CardId;
  readonly runId?: RunId;
  readonly heal?: WatchdogHeal;
  readonly reason: string;
  /** H-90: the same incident, now cleared. Recorded as a lesson, never as a new note. */
  readonly resolved?: true;
  /** The condition's identity for matching a resolution to what fired. */
  readonly key?: string;
}

/** The default a limit lasts without a provider reset time (H-83). */
const LIMIT_DEFAULT_MS = 30 * 60_000;

/**
 * A finished run with nothing to show for it: no model turn, every model call an error,
 * or a DONE with an empty diff. The card run turns this into FAILED, never DONE.
 */
export function isZeroResult(run: WatchdogFinishedRun): boolean {
  if (run.attempted === 0) return true;
  if (run.modelCalls > 0 && run.modelErrors >= run.modelCalls) return true;
  return run.reportedDone && run.diffEmpty;
}

/** Why a run is a zero-result, or undefined when it did some work. */
export function zeroResultReason(run: WatchdogFinishedRun): string | undefined {
  if (run.attempted === 0) return "the run attempted nothing";
  if (run.modelCalls > 0 && run.modelErrors >= run.modelCalls) {
    return "every model call failed";
  }
  if (run.reportedDone && run.diffEmpty) {
    return "the run reported done with an empty diff";
  }
  return undefined;
}

/** The watchdog's per-project memory: what it has already seen and done. */
interface ProjectState {
  board: string;
  lastChangeAt: number;
  noProgressAlerted: boolean;
  idleSince: number | undefined;
  idleAlerted: boolean;
  /** A stuck run's identity (card, run and last activity) it has already acted on. */
  stuckActed: Set<string>;
  /** How many stuck heals a card has had: the second is the owner's. */
  stuckHeals: Map<CardId, number>;
  zeroActed: Set<string>;
  zeroHeals: Map<CardId, number>;
  /** Model name → when its limit episode ends. */
  limits: Map<string, number>;
  /** H-90: the incidents still open, so a cleared one appends one lesson. */
  open: Map<string, WatchdogEvent>;
}

export interface Watchdog {
  /** Checks one project's facts; returns only what has not fired before. */
  check(facts: WatchdogFacts): WatchdogEvent[];
  /** H-90: incidents that cleared since the last call; each becomes one lesson. */
  takeResolved(): WatchdogEvent[];
}

export interface WatchdogOptions {
  /** Injected clock (tests never read the wall clock). */
  now?: () => number;
}

/** Builds a watchdog. One instance may watch many projects; state is per project. */
export function createWatchdog(options: WatchdogOptions = {}): Watchdog {
  const now = options.now ?? Date.now;
  const projects = new Map<ProjectId, ProjectState>();
  /** H-90: resolved incidents wait here until the caller records their lessons. */
  const resolvedQueue: WatchdogEvent[] = [];
  const keyOf = (event: WatchdogEvent): string =>
    event.key ??
    `${event.condition}:${event.cardId ?? ""}:${event.runId ?? ""}`;

  const stateOf = (projectId: ProjectId): ProjectState => {
    let state = projects.get(projectId);
    if (!state) {
      state = {
        board: "",
        lastChangeAt: now(),
        noProgressAlerted: false,
        idleSince: undefined,
        idleAlerted: false,
        stuckActed: new Set(),
        stuckHeals: new Map(),
        zeroActed: new Set(),
        zeroHeals: new Map(),
        limits: new Map(),
        open: new Map(),
      };
      projects.set(projectId, state);
    }
    return state;
  };

  return {
    check(facts: WatchdogFacts): WatchdogEvent[] {
      const at = now();
      // A paused or stopped project is not stalled: its owner chose to stop it, so no
      // alert is raised, and any state it left behind is re-armed so paused time does
      // not fire as a false alert the moment it runs again (H-79).
      if (facts.status !== "running") {
        const paused = projects.get(facts.projectId);
        if (paused) {
          paused.lastChangeAt = at;
          paused.idleSince = undefined;
          paused.idleAlerted = false;
        }
        return [];
      }
      const thresholds = thresholdsFor(facts.thresholds);
      const state = stateOf(facts.projectId);
      const events: WatchdogEvent[] = [];
      const cardById = new Map(facts.cards.map((card) => [card.id, card]));
      const runningCards = facts.cards.filter((card) => card.running);
      const working = facts.cards.some(
        (card) => card.column === "ready" || card.column === "in_progress",
      );

      // no-progress: the board's own transitions, not writes such as a note or a count.
      const board = facts.cards
        .map((card) => `${card.id}:${card.column}`)
        .join("|");
      if (state.board !== board) {
        state.board = board;
        state.lastChangeAt = at;
        state.noProgressAlerted = false;
      }
      if (
        working &&
        !state.noProgressAlerted &&
        at - state.lastChangeAt >= thresholds.noProgressMs
      ) {
        const card =
          facts.cards.find((c) => c.column === "ready") ??
          facts.cards.find((c) => c.column === "in_progress");
        if (card) {
          state.noProgressAlerted = true;
          events.push({
            condition: "no-progress",
            action: "alert",
            projectId: facts.projectId,
            cardId: card.id,
            key: "no-progress",
            reason: `no card changed column for ${Math.round(thresholds.noProgressMs / 60_000)} min`,
          });
        }
      }

      // idle: a free slot and a runnable card, sustained. Nothing runnable is no alert.
      const runnable = facts.cards.filter(
        (card) =>
          card.column === "ready" &&
          !card.needsYou &&
          card.deps.every((dep) => facts.complete.has(dep)) &&
          !(facts.isTierLimited?.(card.tier) ?? false),
      );
      const free = facts.running < facts.concurrency;
      if (runnable.length > 0 && free) {
        state.idleSince ??= at;
        if (!state.idleAlerted && at - state.idleSince >= thresholds.idleMs) {
          state.idleAlerted = true;
          const card = runnable[0];
          if (card) {
            events.push({
              condition: "idle",
              action: "alert",
              projectId: facts.projectId,
              cardId: card.id,
              key: "idle",
              reason: `a free slot and a runnable card for ${Math.round(thresholds.idleMs / 60_000)} min`,
            });
          }
        }
      } else {
        state.idleSince = undefined;
        state.idleAlerted = false;
      }

      // stuck: one restart per stuck run; a second one is the owner's.
      for (const card of runningCards) {
        if (
          card.runUpdatedAt === undefined ||
          at - card.runUpdatedAt < thresholds.stuckMs
        ) {
          continue;
        }
        const key = `stuck:${card.id}:${card.runId ?? ""}:${card.runUpdatedAt}`;
        if (state.stuckActed.has(key)) continue;
        state.stuckActed.add(key);
        const heals = state.stuckHeals.get(card.id) ?? 0;
        state.stuckHeals.set(card.id, heals + 1);
        if (heals === 0) {
          events.push({
            condition: "stuck",
            action: "heal",
            heal: "restart",
            projectId: facts.projectId,
            cardId: card.id,
            key,
            ...(card.runId === undefined ? {} : { runId: card.runId }),
            reason: `the run had no output for ${Math.round(thresholds.stuckMs / 60_000)} min; restarted once`,
          });
        } else {
          events.push({
            condition: "stuck",
            action: "needs-you",
            projectId: facts.projectId,
            cardId: card.id,
            key,
            ...(card.runId === undefined ? {} : { runId: card.runId }),
            reason: "the run is stuck again after one restart",
          });
        }
      }

      // zero-result: one requeue per run; a second zero-result on the card needs the owner.
      for (const run of facts.finishedRuns ?? []) {
        if (!isZeroResult(run)) continue;
        const key = `${run.cardId}:${run.runId}`;
        if (state.zeroActed.has(key)) continue;
        state.zeroActed.add(key);
        const reason = zeroResultReason(run) ?? "the run did nothing";
        const heals = state.zeroHeals.get(run.cardId) ?? 0;
        state.zeroHeals.set(run.cardId, heals + 1);
        if (heals === 0) {
          events.push({
            condition: "zero-result",
            action: "heal",
            heal: "requeue",
            projectId: facts.projectId,
            cardId: run.cardId,
            runId: run.runId,
            key: keyOf({
              condition: "zero-result",
              cardId: run.cardId,
              runId: run.runId,
            } as WatchdogEvent),
            reason: `${reason}; requeued once`,
          });
        } else {
          events.push({
            condition: "zero-result",
            action: "needs-you",
            projectId: facts.projectId,
            cardId: run.cardId,
            runId: run.runId,
            key: keyOf({
              condition: "zero-result",
              cardId: run.cardId,
              runId: run.runId,
            } as WatchdogEvent),
            reason: `${reason}; it happened again after a requeue`,
          });
        }
      }

      // limit: one note per model episode, again after the provider's reset.
      for (const limit of facts.limits ?? []) {
        const until = state.limits.get(limit.model);
        if (until !== undefined && at < until) continue;
        const reset =
          limit.until !== undefined && limit.until > at
            ? limit.until
            : at + LIMIT_DEFAULT_MS;
        state.limits.set(limit.model, reset);
        events.push({
          condition: "limit",
          action: "alert",
          projectId: facts.projectId,
          key: `limit:${limit.model}:alert`,
          ...(limit.cardId === undefined ? {} : { cardId: limit.cardId }),
          reason: `${limit.model} is limited: ${limit.reason}; falling back`,
        });
        if (limit.cardId !== undefined && cardById.has(limit.cardId)) {
          events.push({
            condition: "limit",
            action: "heal",
            heal: "fallback",
            projectId: facts.projectId,
            cardId: limit.cardId,
            key: `limit:${limit.model}:heal:${limit.cardId}`,
            reason: `${limit.model} is limited; using the fallback`,
          });
        }
      }

      // H-90: an incident that no longer holds is resolved. Its lesson is queued for
      // the caller; `check` still returns only what fired, so old callers are unchanged.
      const active = new Set<string>();
      if (state.noProgressAlerted && working) active.add("no-progress");
      if (state.idleAlerted && runnable.length > 0 && free) active.add("idle");
      for (const card of runningCards) {
        if (
          card.runUpdatedAt !== undefined &&
          at - card.runUpdatedAt >= thresholds.stuckMs
        ) {
          active.add(
            `stuck:${card.id}:${card.runId ?? ""}:${card.runUpdatedAt}`,
          );
        }
      }
      for (const limit of facts.limits ?? []) {
        const until = state.limits.get(limit.model);
        if (until !== undefined && at < until) {
          active.add(`limit:${limit.model}:alert`);
          if (limit.cardId !== undefined) {
            active.add(`limit:${limit.model}:heal:${limit.cardId}`);
          }
        }
      }
      for (const event of events) active.add(keyOf(event));
      for (const [key, incident] of state.open) {
        if (!active.has(key)) {
          resolvedQueue.push({ ...incident, resolved: true });
        }
      }
      const next = new Map<string, WatchdogEvent>();
      for (const [key, incident] of state.open) {
        if (active.has(key)) next.set(key, incident);
      }
      for (const event of events) next.set(keyOf(event), event);
      state.open = next;

      return events;
    },
    takeResolved(): WatchdogEvent[] {
      return resolvedQueue.splice(0);
    },
  };
}
