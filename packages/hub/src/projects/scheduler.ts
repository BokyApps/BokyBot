/**
 * Project Mode's scheduler, limits and stop (H-76). A project's Ready cards go out a
 * few at a time (a per-project concurrency cap, default 2). Pause stops new cards from
 * starting; resume starts them again; stop cancels every run at once and nothing starts
 * after it. A per-project run budget in model turns and attempts pauses the project with
 * a note when it runs out. As each run settles, its turns count under its card's tier
 * (H-91), so worker counts plus `orchestratorTurns` add up to the project total. There is no
 * token cap by default; an optional per-project one pauses it the same way once its runs'
 * tokens reach it (Sarel 2026-10-13).
 *
 * The board engine (H-60) owns persistence and the columns, and a card run (H-67) is what
 * `dispatch` starts: it returns a {@link CardRun} that settles with what the run spent.
 * Limits are stop conditions, not bills (PLAN.md §6): usage is counted as runs finish, so
 * runs already in flight may carry a project past a limit, each bounded by its own run
 * deadline (H-67). A paused project is the owner's to resume, after `project.setLimits`
 * when a limit was the reason.
 */
import type { CardColumn, ProjectStatus } from "@bokybot/protocol";
import { DevTier, ProjectLimits, ProjectTurnsByTier } from "@bokybot/protocol";

/** The default cap and run budget, as in the P-11 fixture project. */
export const DEFAULT_LIMITS: ProjectLimits = {
  concurrency: 2,
  maxTurns: 2000,
  maxAttempts: 60,
};
/** How long a cancelled run has to settle before `stop` gives up on it. */
export const DEFAULT_CANCEL_DEADLINE_MS = 60_000;

export const BUDGET_PAUSED = "run budget exhausted";
export const TOKEN_CAP_PAUSED = "token cap reached";
export const DISPATCH_FAILED_PAUSED = "a card run failed to start";
export const INVALID_USAGE_PAUSED = "a card run reported invalid usage";

/** The statuses a project has once its plan is approved (H-74). */
export type SchedulerStatus = Extract<
  ProjectStatus,
  "running" | "paused" | "stopped" | "complete"
>;

/** What one card run spent. Attempts are counted by the scheduler, one per dispatch. */
export interface RunUsage {
  readonly turns: number;
  readonly tokens: number;
}

export interface ProjectUsage {
  readonly turns: number;
  readonly tokens: number;
  readonly attempts: number;
  /**
   * The turns attributed to each worker tier (H-91): a run's turns land under its
   * dispatch tier. Together with orchestratorTurns they sum to tracked turns. Every
   * tier is present; one that ran nothing reads zero, never a guess. A record restored
   * from before H-91 has no per-tier counts and reads zeros.
   */
  readonly turnsByTier: Readonly<Record<DevTier, number>>;
  readonly orchestratorTurns: number;
}

export interface SchedulerCard {
  readonly id: string;
  column: CardColumn;
  /** The tier the card routes to (H-71); a run's turns count towards it (H-91). */
  tier: DevTier;
  /** H-83: a 🛡 card never falls below its tier, so it waits when that model is limited. */
  readonly shield?: boolean;
}

/** One in-flight card run (H-67). */
export interface CardRun {
  /** Ask the run to stop; `done` settles once it has. Must be safe to call twice. */
  cancel(): void;
  /**
   * Settles when the run finishes, carrying what it spent (H-67). `done` should resolve with
   * the spend even when the run failed, so a spend-then-crash run still counts against the
   * project's limits; a rejected `done` is a broken run and counts as spending nothing.
   */
  readonly done: Promise<RunUsage>;
}

export type Dispatch = (card: SchedulerCard) => CardRun;

export interface SchedulerOptions {
  /** Starts one Ready card as a run (H-67). */
  dispatch: Dispatch;
  limits?: ProjectLimits;
  /** A cancelled run has this long to settle before `stop` rejects (H-67's run deadline). */
  cancelDeadlineMs?: number;
  /**
   * The status a rebuilt scheduler restores to (default `running`). H-60 persists it, so
   * a Hub restart doesn't quietly resume a project the owner paused or stopped (H-76).
   */
  initialStatus?: SchedulerStatus;
  /**
   * The note a restored `paused` project was paused with (H-60 persists it), so after a
   * restart a limit pause doesn't read as an owner pause (H-76 review #6).
   */
  initialPauseNote?: string;
  /**
   * The spend a rebuilt scheduler restores to (default zero). H-60 persists it, so a
   * restart doesn't reset the turn budget and the token cap (H-76).
   */
  initialUsage?: Omit<ProjectUsage, "turnsByTier" | "orchestratorTurns"> &
    Partial<Pick<ProjectUsage, "turnsByTier" | "orchestratorTurns">>;
  /**
   * Called on every status change, with the pause note when there is one. H-60 is the
   * only caller and owns persistence, so it renders the note the wire `project.paused`
   * event carries (H-76/H-60 wiring).
   */
  onStatus?: (status: SchedulerStatus, note?: string) => void;
  /** Called after every change to `usage`, so H-60 can persist spend across a restart. */
  onUsage?: (usage: ProjectUsage) => void;
  /**
   * Called when `onStatus` or `onUsage` throws. H-60 owns persistence, so its failure
   * must not surface as an unhandled rejection and strand the scheduler; H-60 logs it
   * here. Required with either callback: a failed write dropped without a trace would
   * quietly reset the budget at the next restart (H-76 review #5).
   */
  onCallbackError?: (error: unknown) => void;
  /**
   * H-83: false when every model the card may run on is limited. Such a card is not
   * dispatched; it stays Ready and is tried again on a later tick, after the reset.
   */
  isRunnable?: (card: SchedulerCard) => boolean;
  /**
   * H-88: may one more card worker start? The host admission decides from memory, load
   * and the worker count; a refused card stays Ready and the scheduler makes no run.
   */
  admit?: (active: number) => boolean;
}

/**
 * A project's per-tier counts, frozen: the accounting is the scheduler's, so a caller
 * writing to one project's counts must not change them, nor another project's (H-91).
 */
function tierCounts(
  counts: Record<DevTier, number>,
): Readonly<Record<DevTier, number>> {
  return Object.freeze({ ...counts });
}

/**
 * All tiers at zero: a tier that ran nothing reads zero, never a guess (H-91). Shared by
 * every scheduler that has spent nothing, so it is frozen (see {@link tierCounts}).
 */
const ZERO_TURNS = tierCounts({ trivial: 0, low: 0, medium: 0, high: 0 });

/** A run's spend must be a non-negative, finite count; anything else fails closed. */
function validUsage(usage: unknown): usage is RunUsage {
  if (typeof usage !== "object" || usage === null) return false;
  const { turns, tokens } = usage as RunUsage;
  return (
    Number.isSafeInteger(turns) &&
    turns >= 0 &&
    Number.isSafeInteger(tokens) &&
    tokens >= 0
  );
}

/** Restored spend must clear the same bar as a run's, or a cap comes back turned off. */
export function parseProjectUsage(usage: unknown): ProjectUsage {
  if (!validUsage(usage)) throw new Error("invalid usage");
  const { turns, tokens, attempts, turnsByTier } = usage as ProjectUsage;
  const orchestratorTurns = (usage as ProjectUsage).orchestratorTurns ?? 0;
  if (!Number.isSafeInteger(orchestratorTurns) || orchestratorTurns < 0) {
    throw new Error("invalid usage: orchestratorTurns");
  }
  if (!Number.isSafeInteger(attempts) || attempts < 0) {
    throw new Error("invalid usage: attempts");
  }
  if (turnsByTier === undefined) {
    return {
      turns,
      tokens,
      attempts,
      turnsByTier: ZERO_TURNS,
      orchestratorTurns,
    };
  }
  // Restored per-tier counts clear the same bar as the wire field: all four tiers,
  // none negative, no unknown tier (H-91).
  const parsedTiers = ProjectTurnsByTier.safeParse(turnsByTier);
  if (!parsedTiers.success) throw new Error("invalid usage: turnsByTier");
  return {
    turns,
    tokens,
    attempts,
    turnsByTier: tierCounts(parsedTiers.data),
    orchestratorTurns,
  };
}

/** Only a status a scheduler can actually be in; `planning`/`awaiting_approval` don't run. */
function isSchedulerStatus(status: unknown): status is SchedulerStatus {
  return (
    status === "running" ||
    status === "paused" ||
    status === "stopped" ||
    status === "complete"
  );
}

/** The schema `project.setLimits` uses (P-11); the error names the field, not the value. */
function validLimits(limits: ProjectLimits): ProjectLimits {
  const parsed = ProjectLimits.safeParse(limits);
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path.join(".") || "limits";
  throw new Error(`invalid limits: ${field}`);
}

/**
 * The scheduler for one running project. The board hands it cards through
 * `addCard`/`setColumn` (H-60), and `dispatch` starts a run (H-67).
 */
export class ProjectScheduler {
  readonly #dispatch: Dispatch;
  readonly #cancelDeadlineMs: number;
  readonly #onStatus: (status: SchedulerStatus, note?: string) => void;
  readonly #onUsage: (usage: ProjectUsage) => void;
  readonly #onCallbackError: (error: unknown) => void;
  readonly #isRunnable: (card: SchedulerCard) => boolean;
  readonly #admit: ((active: number) => boolean) | undefined;
  #limits: ProjectLimits;
  #status: SchedulerStatus = "running";
  #pauseNote: string | undefined;
  readonly #cards = new Map<string, SchedulerCard>();
  readonly #running = new Map<string, CardRun>();
  /** Cards whose dispatch has not returned yet: their slot is reserved (H-76 re-entrancy). */
  readonly #starting = new Set<string>();
  #usage: ProjectUsage = {
    turns: 0,
    tokens: 0,
    attempts: 0,
    turnsByTier: ZERO_TURNS,
    orchestratorTurns: 0,
  };
  /** The first `stop()`'s work, so a repeated stop settles with it (H-76 review #3). */
  #stopping: Promise<void> | undefined;

  constructor(options: SchedulerOptions) {
    this.#dispatch = options.dispatch;
    this.#limits = validLimits(options.limits ?? DEFAULT_LIMITS);
    this.#cancelDeadlineMs =
      options.cancelDeadlineMs ?? DEFAULT_CANCEL_DEADLINE_MS;
    if (options.initialStatus !== undefined) {
      if (!isSchedulerStatus(options.initialStatus)) {
        throw new Error("invalid status");
      }
      this.#status = options.initialStatus;
    }
    if (options.initialPauseNote !== undefined) {
      // An empty note is "a note" to `!== undefined` and "none" to a truthy check.
      if (this.#status !== "paused" || options.initialPauseNote === "") {
        throw new Error("invalid pause note");
      }
      this.#pauseNote = options.initialPauseNote;
    }
    if (options.initialUsage !== undefined) {
      this.#usage = parseProjectUsage(options.initialUsage);
    }
    if (
      (options.onStatus || options.onUsage) &&
      options.onCallbackError === undefined
    ) {
      throw new Error("onCallbackError is required with onStatus or onUsage");
    }
    this.#onStatus = options.onStatus ?? (() => {});
    this.#onUsage = options.onUsage ?? (() => {});
    this.#onCallbackError = options.onCallbackError ?? (() => {});
    this.#isRunnable = options.isRunnable ?? (() => true);
    this.#admit = options.admit;
  }

  get status(): SchedulerStatus {
    return this.#status;
  }

  /** Why a limit paused the project; undefined when the owner paused it or it runs. */
  get pauseNote(): string | undefined {
    return this.#pauseNote;
  }

  get limits(): ProjectLimits {
    return this.#limits;
  }

  get usage(): ProjectUsage {
    return this.#usage;
  }

  /** Runs in flight right now. */
  get running(): number {
    return this.#running.size;
  }

  /** Adds a card the board created; a Ready one may start at once. */
  addCard(card: SchedulerCard): void {
    // Overwriting would orphan the first card's run in `#running`.
    if (this.#cards.has(card.id)) throw new Error("addCard: duplicate card id");
    // A tier outside the closed set would put the run's turns under a key the wire shape
    // refuses (H-91), so the per-tier counts would stop adding up to the project's turns.
    // Fail closed at the door rather than count a turn nobody can read.
    if (!DevTier.options.includes(card.tier)) {
      throw new Error("addCard: invalid tier");
    }
    // Work on a copy: the columns are the scheduler's, so it must not edit H-60's board.
    this.#cards.set(card.id, { ...card });
    this.#schedule();
  }

  removeCard(id: string): void {
    if (this.#running.has(id) || this.#starting.has(id))
      throw new Error("Cannot remove a running card");
    this.#cards.delete(id);
  }

  /** A card changed column (H-60). Complete may close the project; Ready may start it. */
  setColumn(id: string, column: CardColumn): void {
    const card = this.#cards.get(id);
    // The board only moves cards it added, so an unknown id is a bug: fail loudly.
    if (!card) throw new Error("setColumn: unknown card id");
    card.column = column;
    if (column === "complete") this.#maybeComplete();
    this.#schedule();
  }

  /** A re-tier affects the next dispatch; an in-flight run keeps its original tier. */
  setTier(id: string, tier: DevTier): void {
    const card = this.#cards.get(id);
    if (!DevTier.options.includes(tier))
      throw new Error("setTier: invalid tier");
    // Board updates can precede addCard; its snapshot will carry the new tier.
    if (card) card.tier = tier;
  }

  /** H-91: routing spends one model turn even when its answer falls back to the rubric. */
  recordOrchestratorTurn(): void {
    this.#setUsage({
      ...this.#usage,
      turns: this.#usage.turns + 1,
      orchestratorTurns: this.#usage.orchestratorTurns + 1,
    });
    this.#schedule();
  }

  /**
   * The effect of `project.setLimits`. Owner-only: H-60's handler checks the authenticated
   * identity (INV-03/INV-04); this method trusts its caller.
   * A lower cap never cancels a run in flight, and a project a limit paused stays
   * paused until the owner resumes it.
   */
  setLimits(limits: ProjectLimits): void {
    this.#limits = validLimits(limits);
    this.#schedule();
  }

  /** The owner's Pause: no new card starts; runs in flight finish. */
  pause(): void {
    if (this.#status === "running") this.#setStatus("paused");
  }

  /** The owner's Resume. A limit still exhausted pauses it again at once, with its note. */
  resume(): void {
    if (this.#status !== "paused") return;
    // Re-pause with the note rather than flash `running` to H-60 first: a Hub that died
    // between the two writes would restore a project a limit had paused (H-76 review #4).
    const note = this.#limitNote();
    if (note) {
      this.#setStatus("paused", note);
      return;
    }
    this.#setStatus("running");
    this.#schedule();
  }

  /**
   * Cancels every run at once; nothing starts after. Rejects when a run has not settled
   * within the cancel deadline. A no-op on a stopped or complete project.
   */
  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    // A stopped project with a run still alive is a retry after a timed-out stop: cancel
    // and wait again rather than acknowledge a stop while a run is live (H-76 review #3).
    if (
      this.#status === "complete" ||
      (this.#status === "stopped" && this.#running.size === 0)
    ) {
      return Promise.resolve();
    }
    // Set `#stopping` before `#stop` writes the status: a stop() from inside
    // onStatus("stopped") must wait too, not see `stopped` and resolve (H-76 review #4).
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.#stopping = promise;
    this.#stop().then(resolve, (error: unknown) => {
      // A timed-out stop must not keep failing a retry after its runs have ended:
      // the next call finds `stopped` with nothing running and resolves (H-76 review #3).
      this.#stopping = undefined;
      reject(error);
    });
    return promise;
  }

  async #stop(): Promise<void> {
    // A retry is already `stopped`: H-60 must not be told twice.
    if (this.#status !== "stopped") this.#setStatus("stopped");
    // A dispatch that called stop() is still unwinding, so its run is not in `#running`
    // yet: wait for it to be registered and cancel it too, or stop would resolve first
    // and that run would outlive it (H-76 review #4). Only reachable re-entrantly, and the
    // dispatch returns synchronously, so this waits a single microtask.
    while (this.#starting.size > 0) await Promise.resolve();
    const runs = [...this.#running.values()];
    for (const run of runs) run.cancel();
    await settleWithin(
      Promise.allSettled(runs.map((run) => run.done)),
      this.#cancelDeadlineMs,
    );
  }

  #schedule(): void {
    while (
      this.#status === "running" &&
      this.#running.size + this.#starting.size < this.#limits.concurrency
    ) {
      const note = this.#limitNote();
      if (note) {
        this.#pauseFor(note);
        return;
      }
      const card = this.#nextReady();
      if (!card) return;
      // H-88: the host decides whether this card may become a worker. A refusal holds
      // it Ready for the next tick instead of failing the run.
      if (
        this.#admit &&
        !this.#admit(this.#running.size + this.#starting.size)
      ) {
        return;
      }
      this.#start(card);
    }
  }

  /** Ready means its deps are all Complete: the board moves it there (H-60). */
  #nextReady(): SchedulerCard | undefined {
    for (const card of this.#cards.values()) {
      if (
        card.column === "ready" &&
        !this.#running.has(card.id) &&
        !this.#starting.has(card.id) &&
        // H-83: a card whose models are all limited waits for a reset; it is not a
        // failure and it does not hold a slot.
        this.#isRunnable(card)
      ) {
        return card;
      }
    }
    return undefined;
  }

  #start(card: SchedulerCard): void {
    // Reserve the slot before dispatch: H-60 calls back `setColumn` synchronously when a
    // run starts, and the nested `#schedule` must not see a free slot and over-start.
    this.#starting.add(card.id);
    const tier = card.tier;
    let run: CardRun;
    try {
      run = this.#dispatch({ ...card });
    } catch {
      this.#starting.delete(card.id);
      // Retrying at once would spin on the same card; let the owner look first.
      this.#pauseFor(DISPATCH_FAILED_PAUSED);
      return;
    }
    this.#starting.delete(card.id);
    card.column = "in_progress";
    this.#running.set(card.id, run);
    this.#setUsage({
      ...this.#usage,
      attempts: this.#usage.attempts + 1,
    });
    void run.done.then(
      (usage) => this.#finish(card.id, tier, usage),
      // A failed run is H-67's to report on the card; it must not stall the project.
      () => this.#finish(card.id, tier, { turns: 0, tokens: 0 }),
    );
    // A dispatch may have called `stop()` synchronously: that run is not in the set
    // `stop()` saw, so cancel it here or it would outlive the stop (H-76).
    if (this.#status === "stopped") run.cancel();
  }

  #finish(cardId: string, tier: DevTier, usage: unknown): void {
    this.#running.delete(cardId);
    // A NaN or negative figure would turn a cap off for good (`x >= cap` stays false), so
    // fail closed: pause and count nothing (AGENTS.md §4). A card the scheduler no longer
    // knows has no tier to count its turns under (H-91), so it counts nothing either.
    const card = this.#cards.get(cardId);
    if (!validUsage(usage) || !card) {
      if (this.#status === "running") this.#pauseFor(INVALID_USAGE_PAUSED);
      this.#maybeComplete();
      return;
    }
    this.#setUsage({
      turns: this.#usage.turns + usage.turns,
      tokens: this.#usage.tokens + usage.tokens,
      attempts: this.#usage.attempts,
      orchestratorTurns: this.#usage.orchestratorTurns,
      // The run goes under its card's tier (H-91), so the counts add up to the turns
      // the scheduler counted: the tier is on the card itself, never on what the run
      // reports.
      turnsByTier: tierCounts({
        ...this.#usage.turnsByTier,
        [tier]: this.#usage.turnsByTier[tier] + usage.turns,
      }),
    });
    // A run that was the last thing in flight may close the project, so check before
    // `#schedule` (which only runs while the project is still running).
    this.#maybeComplete();
    this.#schedule();
  }

  /** Every limit reached, so a token cap is not hidden behind the budget. */
  #limitNote(): string | undefined {
    const { maxTurns, maxAttempts, tokenCap } = this.#limits;
    const { turns, attempts, tokens } = this.#usage;
    const notes: string[] = [];
    if (turns >= maxTurns || attempts >= maxAttempts) notes.push(BUDGET_PAUSED);
    // No `tokenCap`: no token cap at all (Sarel 2026-10-13).
    if (tokenCap !== undefined && tokens >= tokenCap) {
      notes.push(TOKEN_CAP_PAUSED);
    }
    return notes.length > 0 ? notes.join("; ") : undefined;
  }

  #pauseFor(note: string): void {
    // Only a running project can pause: a dispatch that stopped the project and then
    // threw must not be reversed back to paused, or `resume()` could restart it (H-76).
    if (this.#status !== "running") return;
    this.#setStatus("paused", note);
  }

  #maybeComplete(): void {
    if (this.#status === "stopped" || this.#status === "complete") return;
    // A run still in flight may still change a column or spend against a limit, so the
    // project only closes once nothing is running or starting (H-76).
    if (this.#running.size > 0 || this.#starting.size > 0) return;
    for (const card of this.#cards.values()) {
      if (card.column !== "complete") return;
    }
    this.#setStatus("complete");
  }

  /** Every status change goes through here so H-60 hears about it (H-76 wiring). */
  #setStatus(status: SchedulerStatus, note?: string): void {
    this.#status = status;
    this.#pauseNote = note;
    // H-60's persistence error must not become an unhandled rejection: the state is
    // already consistent, so report it and carry on (H-76 review #5).
    try {
      this.#onStatus(status, note);
    } catch (error) {
      this.#onCallbackError(error);
    }
  }

  /** Every spend change goes through here so H-60 can persist it across a restart. */
  #setUsage(usage: ProjectUsage): void {
    this.#usage = Object.freeze(usage);
    try {
      this.#onUsage(usage);
    } catch (error) {
      this.#onCallbackError(error);
    }
  }
}

/** Rejects if `work` has not settled within `ms`, so `stop` cannot hang forever. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("stop deadline exceeded")), ms);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
