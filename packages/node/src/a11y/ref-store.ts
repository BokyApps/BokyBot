import {
  cleanA11yText,
  isPasswordInput,
  isVisibleBounds,
  MAX_NAME_CHARS,
  MAX_REFS_DEFAULT,
  MAX_REFS_HARD,
  MAX_VALUE_CHARS,
  normalizeRole,
} from "./sanitize.ts";
import type {
  A11yBackendHandle,
  A11yNode,
  A11yViewport,
  A11yWindowHeader,
  RefEntry,
  RefId,
  SnapshotId,
  SnapshotRecord,
} from "./types.ts";

export const DEFAULT_MAX_SCOPES = 32;
export const DEFAULT_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_CENTER_DRIFT_PX = 160;

export interface RefStoreOptions {
  maxScopes?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface PutSnapshotInput {
  scopeKey: string;
  scopeOrigin?: string;
  title?: string;
  url?: string;
  viewport?: A11yViewport;
  windows?: readonly A11yWindowHeader[];
  nodes: readonly A11yNode[];
  maxRefs?: number;
  lumaDigest?: Uint8Array;
}

export interface ResolveRefOptions {
  snapshotId?: SnapshotId;
  currentOrigin?: string;
}

export type ResolveRefErrorCode =
  | "unknown_ref"
  | "stale_snapshot"
  | "origin_mismatch"
  | "expired_ref";

export type ResolveRefResult =
  | { ok: true; entry: RefEntry; snapshot: SnapshotRecord }
  | { ok: false; code: ResolveRefErrorCode; message: string };

export interface MatchLiveNodeOptions {
  maxCenterDriftPx?: number;
  redact?: (s: string) => string;
}

export type MatchLiveNodeResult =
  | { ok: true; node: A11yNode }
  | { ok: false; code: "stale_ref"; message: string };

interface ScopeSlot {
  latest: SnapshotRecord;
  entriesByRef: Map<RefId, RefEntry>;
  previous?: SnapshotRecord;
}

const STALE_REF_MESSAGE =
  "that element changed or is no longer visible; take a fresh snapshot";

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function backendHandlesEqual(
  a: A11yBackendHandle,
  b: A11yBackendHandle,
): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "cdp":
      return (
        b.kind === "cdp" &&
        a.backendDOMNodeId === b.backendDOMNodeId &&
        a.frameId === b.frameId
      );
    case "atspi":
      return (
        b.kind === "atspi" &&
        a.busName === b.busName &&
        a.objectPath === b.objectPath
      );
    case "uia":
      return b.kind === "uia" && a.runtimeId === b.runtimeId;
    case "box-atspi":
      return (
        b.kind === "box-atspi" &&
        a.appIndex === b.appIndex &&
        a.windowId === b.windowId &&
        a.path.length === b.path.length &&
        a.path.every((step, i) => step === b.path[i])
      );
    case "synthetic":
      return b.kind === "synthetic" && a.key === b.key;
  }
}

function isLiveCandidateVisible(live: A11yNode): boolean {
  if (live.hidden === true) return false;
  if (live.bounds !== undefined && !isVisibleBounds(live.bounds)) return false;
  return true;
}

function isLiveCandidateUsable(live: A11yNode): boolean {
  return isLiveCandidateVisible(live) && live.disabled !== true;
}

function centerDistance(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  return Math.hypot(bx - ax, by - ay);
}

/**
 * Pure semantic re-verification for SPA/UI re-render recovery.
 *
 * 1. Tries an exact `backendHandle` match when available. If that exact handle is found
 *    in `liveCandidates` but is disabled/hidden or its role/name changed, fails closed
 *    immediately with `stale_ref` without falling through to a different sibling.
 * 2. Falls back to `(role, name, windowId || windowApp, nthOfRoleName)` among visible
 *    siblings (keeping disabled siblings aligned with `putSnapshot`), verifying enabled
 *    state and `<= maxCenterDriftPx` center drift. If a disabled sibling shifted indices,
 *    recovers only when there is a unique enabled candidate within `maxCenterDriftPx`.
 */
export function matchLiveNode(
  entry: RefEntry,
  liveCandidates: readonly A11yNode[],
  opts: number | MatchLiveNodeOptions = DEFAULT_MAX_CENTER_DRIFT_PX,
): MatchLiveNodeResult {
  const maxCenterDriftPx =
    typeof opts === "number"
      ? opts
      : (opts.maxCenterDriftPx ?? DEFAULT_MAX_CENTER_DRIFT_PX);
  const redact = typeof opts === "number" ? undefined : opts.redact;

  if (entry.backendHandle !== undefined) {
    const targetHandle = entry.backendHandle;
    for (const live of liveCandidates) {
      if (
        live.backendHandle !== undefined &&
        backendHandlesEqual(targetHandle, live.backendHandle)
      ) {
        if (
          isLiveCandidateUsable(live) &&
          normalizeRole(live.role) === entry.role &&
          (entry.name === "" ||
            cleanA11yText(live.name, MAX_NAME_CHARS, redact) === entry.name)
        ) {
          return { ok: true, node: live };
        }
        return { ok: false, code: "stale_ref", message: STALE_REF_MESSAGE };
      }
    }
  }

  const siblings: A11yNode[] = [];
  for (const live of liveCandidates) {
    if (!isLiveCandidateVisible(live)) continue;
    if (normalizeRole(live.role) !== entry.role) continue;
    if (cleanA11yText(live.name, MAX_NAME_CHARS, redact) !== entry.name) {
      continue;
    }
    if (entry.windowId !== undefined) {
      if (live.windowId !== entry.windowId) continue;
    } else if (
      entry.windowApp !== undefined &&
      live.windowApp !== entry.windowApp
    ) {
      continue;
    }
    siblings.push(live);
  }

  const indexed = siblings[entry.nthOfRoleName];
  if (indexed !== undefined && isLiveCandidateUsable(indexed)) {
    if (
      entry.bounds === undefined ||
      indexed.bounds === undefined ||
      centerDistance(entry.bounds, indexed.bounds) <= maxCenterDriftPx
    ) {
      return { ok: true, node: indexed };
    }
  }

  // If a disabled sibling appeared/disappeared and shifted indices, recover ONLY when
  // there is a unique enabled candidate within maxCenterDriftPx (and closer than a
  // disabled sibling sitting at the original index).
  if (entry.bounds !== undefined) {
    const entryBounds = entry.bounds;
    const withinDrift: Array<{ node: A11yNode; dist: number }> = [];
    for (const live of siblings) {
      if (!isLiveCandidateUsable(live) || live.bounds === undefined) continue;
      const dist = centerDistance(entryBounds, live.bounds);
      if (dist <= maxCenterDriftPx) {
        withinDrift.push({ node: live, dist });
      }
    }
    if (withinDrift.length === 1) {
      const only = withinDrift[0] as { node: A11yNode; dist: number };
      if (
        indexed !== undefined &&
        !isLiveCandidateUsable(indexed) &&
        indexed.bounds !== undefined &&
        centerDistance(entryBounds, indexed.bounds) <= only.dist
      ) {
        return { ok: false, code: "stale_ref", message: STALE_REF_MESSAGE };
      }
      return { ok: true, node: only.node };
    }
  }

  return { ok: false, code: "stale_ref", message: STALE_REF_MESSAGE };
}

/**
 * Bounded per-scope LRU store of accessibility snapshots and element refs (`e1..eN`).
 * Retains the latest and single previous snapshot per scope for instant post-action diffs.
 */
export class RefStore {
  private readonly maxScopes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly scopes = new Map<string, ScopeSlot>();
  private snapshotSeq = 0;

  constructor(opts?: RefStoreOptions) {
    this.maxScopes = Math.max(
      1,
      Math.floor(opts?.maxScopes ?? DEFAULT_MAX_SCOPES),
    );
    this.ttlMs = Math.max(1, Math.floor(opts?.ttlMs ?? DEFAULT_TTL_MS));
    this.now = opts?.now ?? (() => Date.now());
  }

  putSnapshot(input: PutSnapshotInput): SnapshotRecord {
    const createdAt = this.now();
    this.pruneExpired(createdAt);

    this.snapshotSeq += 1;
    const snapshotId: SnapshotId = `s${this.snapshotSeq}`;
    const cap = clamp(input.maxRefs ?? MAX_REFS_DEFAULT, 1, MAX_REFS_HARD);
    const truncatedCount = Math.max(0, input.nodes.length - cap);
    const taken = input.nodes.slice(0, cap);

    const roleNameCounts = new Map<string, number>();
    const entries: RefEntry[] = [];
    const entriesByRef = new Map<RefId, RefEntry>();

    for (let i = 0; i < taken.length; i++) {
      const node = taken[i] as A11yNode;
      const ref: RefId = `e${i + 1}`;
      const role = normalizeRole(node.role);
      const name = cleanA11yText(node.name, MAX_NAME_CHARS);
      const password = isPasswordInput(
        node.isPassword !== undefined
          ? { role, isPassword: node.isPassword }
          : { role },
      );

      const countKey = `${node.windowId ?? node.windowApp ?? ""}\0${role}\0${name}`;
      const nthOfRoleName = roleNameCounts.get(countKey) ?? 0;
      roleNameCounts.set(countKey, nthOfRoleName + 1);

      const entry: RefEntry = {
        snapshotId,
        ref,
        scopeKey: input.scopeKey,
        role,
        name,
        nthOfRoleName,
        source: node.source,
        createdAt,
      };

      if (input.scopeOrigin !== undefined)
        entry.scopeOrigin = input.scopeOrigin;
      if (node.windowId !== undefined) entry.windowId = node.windowId;
      if (node.windowApp !== undefined) entry.windowApp = node.windowApp;
      if (password) {
        entry.isPassword = true;
      } else if (node.value !== undefined) {
        entry.displayValue = cleanA11yText(node.value, MAX_VALUE_CHARS);
      }
      if (node.bounds !== undefined) entry.bounds = { ...node.bounds };
      if (node.backendHandle !== undefined) {
        entry.backendHandle = node.backendHandle;
      }
      if (node.actionsSupported !== undefined) {
        entry.actionsSupported = [...node.actionsSupported];
      }
      if (node.disabled !== undefined) entry.disabled = node.disabled;
      if (node.focused !== undefined) entry.focused = node.focused;
      if (node.checked !== undefined) entry.checked = node.checked;
      if (node.selected !== undefined) entry.selected = node.selected;
      if (node.expanded !== undefined) entry.expanded = node.expanded;

      entries.push(entry);
      entriesByRef.set(ref, entry);
    }

    const record: SnapshotRecord = {
      snapshotId,
      scopeKey: input.scopeKey,
      entries,
      createdAt,
    };
    if (input.scopeOrigin !== undefined) record.scopeOrigin = input.scopeOrigin;
    if (input.title !== undefined) record.title = input.title;
    if (input.url !== undefined) record.url = input.url;
    if (input.viewport !== undefined) record.viewport = { ...input.viewport };
    if (input.windows !== undefined) record.windows = [...input.windows];
    if (truncatedCount > 0) record.truncatedCount = truncatedCount;
    if (input.lumaDigest !== undefined) record.lumaDigest = input.lumaDigest;

    const existing = this.scopes.get(input.scopeKey);
    const nextSlot: ScopeSlot = { latest: record, entriesByRef };
    if (existing !== undefined && !this.isExpired(existing.latest, createdAt)) {
      nextSlot.previous = existing.latest;
    }

    this.scopes.delete(input.scopeKey);
    this.scopes.set(input.scopeKey, nextSlot);

    while (this.scopes.size > this.maxScopes) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey === undefined) break;
      this.scopes.delete(oldestKey);
    }

    return record;
  }

  getLatest(scopeKey: string): SnapshotRecord | undefined {
    const slot = this.scopes.get(scopeKey);
    if (slot === undefined) return undefined;
    const current = this.now();
    if (this.isExpired(slot.latest, current)) {
      this.scopes.delete(scopeKey);
      return undefined;
    }
    this.touchScope(scopeKey, slot);
    return slot.latest;
  }

  getPrevious(scopeKey: string): SnapshotRecord | undefined {
    const slot = this.scopes.get(scopeKey);
    if (slot === undefined) return undefined;
    const current = this.now();
    if (this.isExpired(slot.latest, current)) {
      this.scopes.delete(scopeKey);
      return undefined;
    }
    if (slot.previous === undefined || this.isExpired(slot.previous, current)) {
      return undefined;
    }
    return slot.previous;
  }

  resolveRef(
    scopeKey: string,
    ref: RefId,
    opts?: ResolveRefOptions,
  ): ResolveRefResult {
    const slot = this.scopes.get(scopeKey);
    if (slot === undefined) {
      return {
        ok: false,
        code: "unknown_ref",
        message: `no snapshot found for scope; take a fresh snapshot`,
      };
    }

    const current = this.now();
    if (this.isExpired(slot.latest, current)) {
      this.scopes.delete(scopeKey);
      return {
        ok: false,
        code: "expired_ref",
        message: `snapshot ${slot.latest.snapshotId} expired; take a fresh snapshot`,
      };
    }

    if (
      opts?.snapshotId !== undefined &&
      opts.snapshotId !== slot.latest.snapshotId
    ) {
      return {
        ok: false,
        code: "stale_snapshot",
        message: `snapshot ${opts.snapshotId} is stale (latest is ${slot.latest.snapshotId}); take a fresh snapshot`,
      };
    }

    const entry = slot.entriesByRef.get(ref);
    if (entry === undefined) {
      return {
        ok: false,
        code: "unknown_ref",
        message: `unknown ref ${ref} in snapshot ${slot.latest.snapshotId}`,
      };
    }

    if (
      entry.scopeOrigin !== undefined &&
      opts?.currentOrigin !== undefined &&
      opts.currentOrigin !== entry.scopeOrigin
    ) {
      return {
        ok: false,
        code: "origin_mismatch",
        message: `ref ${ref} belongs to origin ${entry.scopeOrigin}, not ${opts.currentOrigin}`,
      };
    }

    this.touchScope(scopeKey, slot);
    return { ok: true, entry, snapshot: slot.latest };
  }

  matchLiveNode(
    entry: RefEntry,
    liveCandidates: readonly A11yNode[],
    opts: number | MatchLiveNodeOptions = DEFAULT_MAX_CENTER_DRIFT_PX,
  ): MatchLiveNodeResult {
    return matchLiveNode(entry, liveCandidates, opts);
  }

  clearScope(scopeKey: string): void {
    this.scopes.delete(scopeKey);
  }

  clear(): void {
    this.scopes.clear();
  }

  private isExpired(record: SnapshotRecord, currentMs: number): boolean {
    return currentMs - record.createdAt > this.ttlMs;
  }

  private touchScope(scopeKey: string, slot: ScopeSlot): void {
    this.scopes.delete(scopeKey);
    this.scopes.set(scopeKey, slot);
  }

  private pruneExpired(currentMs: number): void {
    for (const [key, slot] of this.scopes) {
      if (this.isExpired(slot.latest, currentMs)) {
        this.scopes.delete(key);
      }
    }
  }
}
