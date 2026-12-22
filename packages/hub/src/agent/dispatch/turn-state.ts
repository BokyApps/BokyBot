/** RF-10: per-run mutable state with sticky cumulative taint (INV-10, OB-68). */
import {
  type Attachment,
  type BridgeReadScope,
  MAX_MESSAGE_DESKTOPS,
  type MessageDesktop,
  type Run,
  type TrustSource,
} from "@bokybot/protocol";

export interface TurnProvenance {
  readonly trigger: Run["trigger"];
  readonly unattended: boolean;
  readonly emailRun: boolean;
  readonly fromRoutine: boolean;
  readonly delegated: boolean;
  readonly fromHandoff: boolean;
  readonly personTyped?: boolean;
  readonly servedProxy?: boolean;
  readonly externalApp?: boolean;
  readonly externalReadScopes?: readonly BridgeReadScope[] | undefined;
}

export type CallDecision =
  | "allowed"
  | "approved"
  | "model_allowed"
  | "grant_allowed"
  | "denied"
  | "refused";

export interface TurnStateInit {
  taintSources?: Iterable<TrustSource>;
  turnsUsed?: number;
  provenance: TurnProvenance;
  onTaint?: (sources: readonly TrustSource[]) => void;
}

export class TurnState {
  readonly provenance: TurnProvenance;
  readonly attachments: Attachment[] = [];
  readonly #callAttachments = new Map<string, Attachment[]>();
  readonly desktops: MessageDesktop[] = [];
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
    // OB-68: inherited taint lacks config-only origin metadata, so fail closed as outside.
    this.#outsideTaint = this.#taint.size > 0;
    this.#turnsUsed = init.turnsUsed ?? 0;
    this.#onTaint = init.onTaint;
  }

  get tainted(): boolean {
    return this.#taint.size > 0;
  }
  get outsideTaint(): boolean {
    return this.#outsideTaint;
  }
  get taintSources(): TrustSource[] {
    return [...this.#taint];
  }

  markTainted(
    sources: Iterable<TrustSource>,
    opts: { fromConfig?: boolean } = {},
  ): boolean {
    const list = [...sources];
    if (!list.length) return false;
    const before = this.#taint.size;
    for (const s of list) this.#taint.add(s);
    if (opts.fromConfig !== true) this.#outsideTaint = true;
    if (this.#taint.size === before) return false;
    this.#onTaint?.([...this.#taint]);
    return true;
  }

  markOutsideTaint(): void {
    this.#outsideTaint = true;
  }

  recordCallAttachments(
    callId: string,
    attachments: readonly Attachment[],
  ): void {
    if (attachments.length === 0) return;
    const existing = this.#callAttachments.get(callId);
    if (existing) existing.push(...attachments);
    else this.#callAttachments.set(callId, [...attachments]);
  }

  takeCallAttachments(callId: string): Attachment[] {
    const found = this.#callAttachments.get(callId);
    if (!found) return [];
    this.#callAttachments.delete(callId);
    return found;
  }

  addDesktop(ref: MessageDesktop): void {
    if (
      this.desktops.some(
        (d) => d.deviceId === ref.deviceId && d.boxId === ref.boxId,
      )
    ) {
      return;
    }
    if (this.desktops.length >= MAX_MESSAGE_DESKTOPS) return;
    this.desktops.push(ref);
  }

  nextStepIndex(): number {
    return this.#stepIndex++;
  }
  get turnsUsed(): number {
    return this.#turnsUsed;
  }
  countTurn(): number {
    return ++this.#turnsUsed;
  }
  get subagentsStarted(): number {
    return this.#subagentsStarted;
  }
  startSubagent(): void {
    this.#subagentsStarted++;
  }
  get delegating(): number {
    return this.#delegating;
  }
  beginDelegation(): void {
    this.#delegating++;
  }
  endDelegation(): void {
    if (this.#delegating > 0) this.#delegating--;
  }
  get handoffStarted(): boolean {
    return this.#handoffStarted;
  }
  startHandoff(): boolean {
    if (this.#handoffStarted) return false;
    this.#handoffStarted = true;
    return true;
  }

  recordDecision(decision: CallDecision): void {
    this.#decisions[decision]++;
  }
  get decisions(): Readonly<Record<CallDecision, number>> {
    return { ...this.#decisions };
  }
}
