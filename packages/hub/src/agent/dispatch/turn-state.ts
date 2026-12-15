/**
 * RF-10: one run's mutable state, as one typed object instead of closure variables spread
 * through `loop.ts`. The tool pipeline, the model turns and a harness run all read and
 * write the same `TurnState`, so a subagent, a delegation's start and a runtime's native
 * call see the very taint the run's own calls left (INV-10).
 *
 * Taint is sticky and cumulative (INV-10): a source, once recorded, is never removed, and
 * there is no method that removes one. OB-68's outside-taint flag is the same: once a mark
 * came from outside the owner's own configuration, the run stays outside.
 */
import type {
  Attachment,
  BridgeReadScope,
  Run,
  TrustSource,
} from "@bokybot/protocol";

/**
 * Where a run came from, fixed at its start. The policy hook and the config-change
 * exemption read these (SEC-33, BE-01, RA-24 review, OB-68); nothing changes them mid-run.
 */
export interface TurnProvenance {
  readonly trigger: Run["trigger"];
  /** Nobody watches the run live: a routine, a card run, or what descends from one (SEC-33). */
  readonly unattended: boolean;
  /** BE-01: a mail run, whose writes ask on a card rather than being refused. */
  readonly emailRun: boolean;
  /** RA-24 review/RA-25: descends from a routine, so no auto-granted device tool or grant. */
  readonly fromRoutine: boolean;
  /** H-41: a delegated child run. */
  readonly delegated: boolean;
  /** H-51: a run born from a handoff. */
  readonly fromHandoff: boolean;
  /**
   * OB-99: a chat turn a person typed into this conversation (not a routine, delegation,
   * hand-off, order, mail, card or served run). Absent means false.
   */
  readonly personTyped?: boolean;
  /**
   * True strictly when the turn originated from DA-05's OpenAI-compatible served endpoint
   * (`SendParams.automated`). Absent means false.
   */
  readonly servedProxy?: boolean;
  /**
   * External Bot Bridge: the run answers an external app's message (or descends from one).
   * Every non-read call asks the owner, never the approval model. Absent means false.
   */
  readonly externalApp?: boolean;
  readonly externalReadScopes?: readonly BridgeReadScope[] | undefined;
}

/** How the policy (or a refusal before it) settled one call, for the run's tally. */
export type CallDecision =
  | "allowed"
  | "approved"
  | "model_allowed"
  | "grant_allowed"
  | "denied"
  | "refused";

export interface TurnStateInit {
  /** H-51/review M1: the taint the run record already carries (a handoff, a resume). */
  taintSources?: Iterable<TrustSource>;
  /** H-67: a resumed card run carries on counting from where it was parked. */
  turnsUsed?: number;
  provenance: TurnProvenance;
  /**
   * Called, synchronously, each time a new source joins the taint, with every source so
   * far: the loop writes it to the run with its event, so the UI and the policy agree.
   */
  onTaint?: (sources: readonly TrustSource[]) => void;
}

export class TurnState {
  readonly provenance: TurnProvenance;
  /** Images the run's tools produced, in order, for the final answer (U-23). */
  readonly attachments: Attachment[] = [];
  readonly #taint: Set<TrustSource>;
  #outsideTaint: boolean;
  readonly #onTaint: ((sources: readonly TrustSource[]) => void) | undefined;
  #stepIndex = 0;
  #turnsUsed: number;
  #subagentsStarted = 0;
  #delegating = 0;
  #handoffStarted = false;
  readonly #decisions: Record<CallDecision, number> = {
    allowed: 0,
    approved: 0,
    model_allowed: 0,
    grant_allowed: 0,
    denied: 0,
    refused: 0,
  };

  constructor(init: TurnStateInit) {
    this.provenance = Object.freeze({ ...init.provenance });
    this.#taint = new Set(init.taintSources ?? []);
    // OB-68: taint carried in from an earlier run counts as outside. The run record does
    // not keep which of its sources came from a config read, so it fails closed.
    this.#outsideTaint = this.#taint.size > 0;
    this.#turnsUsed = init.turnsUsed ?? 0;
    this.#onTaint = init.onTaint;
  }

  // ── Taint (INV-10, OB-68) ──

  /** Whether anything untrusted has reached the run. */
  get tainted(): boolean {
    return this.#taint.size > 0;
  }

  /** OB-68: whether anything from outside the owner's own configuration tainted the run. */
  get outsideTaint(): boolean {
    return this.#outsideTaint;
  }

  /** Every source so far, in the order first seen. A copy: changing it changes nothing. */
  get taintSources(): TrustSource[] {
    return [...this.#taint];
  }

  /**
   * Records `sources`. `fromConfig` marks a read of the owner's own configuration; every
   * other mark, an empty one aside, is outside it. Returns whether a new source joined.
   */
  markTainted(
    sources: Iterable<TrustSource>,
    opts: { fromConfig?: boolean } = {},
  ): boolean {
    const list = [...sources];
    if (list.length === 0) return false;
    const before = this.#taint.size;
    for (const source of list) this.#taint.add(source);
    if (opts.fromConfig !== true) this.#outsideTaint = true;
    if (this.#taint.size === before) return false;
    this.#onTaint?.([...this.#taint]);
    return true;
  }

  /** OB-68: what reached the run came from outside the owner's configuration. */
  markOutsideTaint(): void {
    this.#outsideTaint = true;
  }

  // ── Counters ──

  /** The next trace step's index: one sequence for the run, its subagents included. */
  nextStepIndex(): number {
    return this.#stepIndex++;
  }

  /** T4.09: this run's own model turns (a harness turn counts as one). */
  get turnsUsed(): number {
    return this.#turnsUsed;
  }

  countTurn(): number {
    return ++this.#turnsUsed;
  }

  /** H-40/H-41: subagents and delegations started this run, against the per-run cap. */
  get subagentsStarted(): number {
    return this.#subagentsStarted;
  }

  startSubagent(): void {
    this.#subagentsStarted++;
  }

  /** DF-64: a harness run's delegations still running, against the per-turn cap. */
  get delegating(): number {
    return this.#delegating;
  }

  beginDelegation(): void {
    this.#delegating++;
  }

  endDelegation(): void {
    if (this.#delegating > 0) this.#delegating--;
  }

  /** DA-03: whether the run's one handoff has happened. */
  get handoffStarted(): boolean {
    return this.#handoffStarted;
  }

  /** Claims the run's one handoff. False when it was already claimed. */
  startHandoff(): boolean {
    if (this.#handoffStarted) return false;
    this.#handoffStarted = true;
    return true;
  }

  // ── Decisions (INV-20) ──

  recordDecision(decision: CallDecision): void {
    this.#decisions[decision]++;
  }

  /** How the run's calls were settled so far. A copy. */
  get decisions(): Readonly<Record<CallDecision, number>> {
    return { ...this.#decisions };
  }
}
