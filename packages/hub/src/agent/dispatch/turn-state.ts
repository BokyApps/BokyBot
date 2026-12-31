/** RF-10: per-run mutable state with sticky cumulative taint (INV-10, OB-68). */
import {
  type Attachment,
  type BridgeReadScope,
  type ComputerUseUsage,
  MAX_MESSAGE_DESKTOPS,
  type MessageDesktop,
  type Run,
  type TrustSource,
} from "@bokybot/protocol";
import { mergeTaintOrigin, type TaintOrigin } from "../provenance.ts";

export interface LogicalDisplaySize {
  readonly width: number;
  readonly height: number;
}

export function mergeComputerUseUsage(
  current: ComputerUseUsage | undefined,
  delta: ComputerUseUsage,
): ComputerUseUsage | undefined {
  const calls = Math.max(0, Math.trunc(delta.calls));
  const inputTokens = Math.max(0, Math.trunc(delta.inputTokens));
  const outputTokens = Math.max(0, Math.trunc(delta.outputTokens));
  const cached =
    delta.cachedInputTokens !== undefined && delta.cachedInputTokens > 0
      ? Math.trunc(delta.cachedInputTokens)
      : 0;
  const cost =
    typeof delta.costUsd === "number" &&
    Number.isFinite(delta.costUsd) &&
    delta.costUsd >= 0
      ? delta.costUsd
      : undefined;
  if (
    calls === 0 &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    !(cost !== undefined && cost > 0)
  ) {
    return current ? { ...current } : undefined;
  }
  const model = delta.model.trim() || current?.model || "unknown";
  if (!current) {
    return {
      model,
      calls,
      inputTokens,
      outputTokens,
      ...(cached > 0 ? { cachedInputTokens: cached } : {}),
      ...(cost !== undefined ? { costUsd: cost } : {}),
    };
  }
  const nextCached = (current.cachedInputTokens ?? 0) + cached;
  const nextCost =
    current.costUsd !== undefined || cost !== undefined
      ? (current.costUsd ?? 0) + (cost ?? 0)
      : undefined;
  return {
    model,
    calls: current.calls + calls,
    inputTokens: current.inputTokens + inputTokens,
    outputTokens: current.outputTokens + outputTokens,
    ...(nextCached > 0 ? { cachedInputTokens: nextCached } : {}),
    ...(nextCost !== undefined ? { costUsd: nextCost } : {}),
  };
}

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

const LOCAL_WORKSPACE_SOURCES = new Set<TrustSource>(["file", "shell"]);

export class TurnState {
  readonly provenance: TurnProvenance;
  readonly attachments: Attachment[] = [];
  readonly #callAttachments = new Map<string, Attachment[]>();
  readonly desktops: MessageDesktop[] = [];
  readonly #taint: Set<TrustSource>;
  #origin: TaintOrigin;
  #outsideTaint: boolean;
  #externalTaint: boolean;
  readonly #onTaint: ((sources: readonly TrustSource[]) => void) | undefined;
  #stepIndex = 0;
  #turnsUsed: number;
  #subagentsStarted = 0;
  #delegating = 0;
  #handoffStarted = false;
  #readActorWiki = false;
  #computerUseUsage: ComputerUseUsage | undefined;
  readonly #displaySizes = new Map<string, LogicalDisplaySize>();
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
    // OB-68: inherited taint lacks config-only/local-only origin metadata, so fail closed as outside & external.
    this.#origin = this.#taint.size > 0 ? "external" : "clean";
    this.#outsideTaint = this.#taint.size > 0;
    this.#externalTaint = this.#taint.size > 0;
    this.#turnsUsed = init.turnsUsed ?? 0;
    this.#onTaint = init.onTaint;
  }

  get tainted(): boolean {
    return this.#taint.size > 0;
  }
  get taintOrigin(): TaintOrigin {
    return this.#origin;
  }
  get outsideTaint(): boolean {
    return this.#outsideTaint;
  }
  get externalTaint(): boolean {
    return this.#externalTaint;
  }
  get readActorWiki(): boolean {
    return this.#readActorWiki;
  }
  markReadActorWiki(): void {
    this.#readActorWiki = true;
  }
  get taintSources(): TrustSource[] {
    return [...this.#taint];
  }

  markTainted(
    sources: Iterable<TrustSource>,
    opts: { fromConfig?: boolean; localWorkspace?: boolean } = {},
  ): boolean {
    const list = [...sources];
    if (!list.length) return false;
    const beforeSize = this.#taint.size;
    const beforeOutside = this.#outsideTaint;
    const beforeExternal = this.#externalTaint;
    const beforeOrigin = this.#origin;
    for (const s of list) this.#taint.add(s);
    const allLocalCapable = list.every((s) => LOCAL_WORKSPACE_SOURCES.has(s));
    let incomingOrigin: TaintOrigin;
    if (opts.fromConfig === true) {
      incomingOrigin = "config_only";
    } else if (opts.localWorkspace === true && allLocalCapable) {
      incomingOrigin = "local_workspace";
      this.#outsideTaint = true;
    } else {
      incomingOrigin = "external";
      this.#outsideTaint = true;
      this.#externalTaint = true;
    }
    this.#origin = mergeTaintOrigin(this.#origin, incomingOrigin);
    if (
      this.#taint.size === beforeSize &&
      this.#outsideTaint === beforeOutside &&
      this.#externalTaint === beforeExternal &&
      this.#origin === beforeOrigin
    ) {
      return false;
    }
    this.#onTaint?.([...this.#taint]);
    return true;
  }

  markOutsideTaint(): void {
    const changed =
      !this.#outsideTaint ||
      !this.#externalTaint ||
      this.#origin !== "external";
    this.#outsideTaint = true;
    this.#externalTaint = true;
    this.#origin = "external";
    if (changed && this.#taint.size > 0) {
      this.#onTaint?.([...this.#taint]);
    }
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

  recordComputerUseUsage(delta: ComputerUseUsage): void {
    this.#computerUseUsage = mergeComputerUseUsage(
      this.#computerUseUsage,
      delta,
    );
  }

  get computerUseUsage(): ComputerUseUsage | undefined {
    return this.#computerUseUsage ? { ...this.#computerUseUsage } : undefined;
  }

  getLogicalDisplaySize(
    deviceKey: string,
    display?: string,
  ): LogicalDisplaySize | undefined {
    const key = `${deviceKey}::${display?.trim() || "__primary__"}`;
    const found = this.#displaySizes.get(key);
    return found ? { width: found.width, height: found.height } : undefined;
  }

  setLogicalDisplaySize(
    deviceKey: string,
    display: string | undefined,
    size: LogicalDisplaySize,
  ): void {
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      return;
    }
    const key = `${deviceKey}::${display?.trim() || "__primary__"}`;
    this.#displaySizes.set(key, {
      width: Math.round(size.width),
      height: Math.round(size.height),
    });
  }
}
