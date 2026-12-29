/** Run ancestor provenance checks (RA-24, RA-25, BE-01) and run-scoped taint provenance; fail closed on deep chains or unknown provenance. */
import type { Run, RunId, TrustSource, UserId } from "@bokybot/protocol";

export interface RunChain {
  get: (userId: UserId, runId: RunId) => Run | null;
}

const MAX_PROVENANCE_HOPS = 16;

function descendedFrom(
  runs: RunChain,
  userId: UserId,
  run: Run,
  trigger: Run["trigger"],
  onMissingParent: boolean,
  onRoot: (root: Run) => boolean,
): boolean {
  let current: Run | null = run;
  for (let hops = 0; current !== null; hops++) {
    if (hops >= MAX_PROVENANCE_HOPS) return true;
    if (current.trigger === trigger) return true;
    if (!current.parentRunId) return onRoot(current);
    current = runs.get(userId, current.parentRunId);
    if (!current) return onMissingParent;
  }
  return onMissingParent;
}

export const routineDescended = (
  runs: RunChain,
  userId: UserId,
  run: Run,
): boolean =>
  descendedFrom(
    runs,
    userId,
    run,
    "routine",
    true,
    (r) => r.trigger !== "user",
  );

/**
 * Whether a run is a routine or descended from a routine.
 *
 * Background task check-ins, restart recoveries, and steered task turns start
 * with `trigger: "task"` and `parentRunId: undefined` (user-owned task threads
 * are never routines, whereas a task spawned by a routine carries `parentRunId`
 * pointing to the routine's run and fails closed via `routineDescended`).
 */
export const isRoutineOriginatedRun = (
  runs: RunChain,
  userId: UserId,
  run: Run,
): boolean => {
  if (run.trigger === "routine" || run.routineId !== undefined) return true;
  if (run.trigger === "task") {
    return run.parentRunId !== undefined && routineDescended(runs, userId, run);
  }
  return routineDescended(runs, userId, run);
};

export const emailDescended = (
  runs: RunChain,
  userId: UserId,
  run: Run,
): boolean => descendedFrom(runs, userId, run, "email", false, () => false);

/**
 * Sources that may originate from benign local workspace file reads or AST-verified local
 * test commands; every other TrustSource (`web`, `email`, `mcp`, `screen`, `memory`,
 * `skill`, `model`, `node_info`, `other_user`, etc.) is external unless explicitly
 * recorded as `config_only` (e.g. pinned wiki pages loaded with `fromConfig: true`).
 */
const LOCAL_WORKSPACE_CAPABLE_SOURCES: ReadonlySet<TrustSource> = new Set([
  "file",
  "shell",
]);

export type TaintOrigin =
  | "clean"
  | "config_only"
  | "local_workspace"
  | "external";

const TAINT_ORIGIN_RANK: Record<TaintOrigin, number> = {
  clean: 0,
  config_only: 1,
  local_workspace: 2,
  external: 3,
};

/** Sticky monotonic merge over `clean < config_only < local_workspace < external`. */
export function mergeTaintOrigin(a: TaintOrigin, b: TaintOrigin): TaintOrigin {
  return TAINT_ORIGIN_RANK[a] >= TAINT_ORIGIN_RANK[b] ? a : b;
}

export interface RunTaintProvenance {
  readonly origin: TaintOrigin;
  readonly sources: readonly TrustSource[];
  readonly tainted: boolean;
  readonly externalTaint: boolean;
  readonly wroteInRun?: boolean;
}

export interface RunTaintProvenanceUpdate {
  readonly origin?: TaintOrigin | undefined;
  readonly sources?: readonly TrustSource[] | undefined;
  readonly tainted?: boolean | undefined;
  readonly externalTaint?: boolean | undefined;
  readonly wroteInRun?: boolean | undefined;
  readonly active?: boolean | undefined;
}

interface StoredRunTaintProvenance extends RunTaintProvenance {
  readonly wroteInRun: boolean;
  readonly active: boolean;
}

const MAX_TAINT_PROVENANCE_ENTRIES = 1024;
const MAX_ACTIVE_TAINT_PROVENANCE_ENTRIES = 8192;
const runTaintProvenance = new Map<RunId, StoredRunTaintProvenance>();

function evictStaleProvenance(): void {
  if (runTaintProvenance.size < MAX_TAINT_PROVENANCE_ENTRIES) return;
  for (const [id, entry] of runTaintProvenance) {
    if (!entry.active) {
      runTaintProvenance.delete(id);
      if (runTaintProvenance.size < MAX_TAINT_PROVENANCE_ENTRIES) return;
    }
  }
  // Never drop active runs prematurely; only enforce a high hard safety ceiling against leaks.
  while (runTaintProvenance.size >= MAX_ACTIVE_TAINT_PROVENANCE_ENTRIES) {
    const oldest = runTaintProvenance.keys().next().value;
    if (oldest === undefined) break;
    runTaintProvenance.delete(oldest);
  }
}

/** Records sticky per-run taint provenance from `TurnState` (`loop.ts` / `pipeline.ts`). */
export function recordRunTaintProvenance(
  runId: RunId,
  provenance: RunTaintProvenanceUpdate,
): void {
  const prev = runTaintProvenance.get(runId);
  let incomingOrigin: TaintOrigin;
  if (provenance.origin !== undefined) {
    incomingOrigin = provenance.origin;
  } else if (provenance.externalTaint === true) {
    incomingOrigin = "external";
  } else if (provenance.tainted === true) {
    incomingOrigin = "local_workspace";
  } else {
    incomingOrigin = "clean";
  }
  if (provenance.externalTaint === true) {
    incomingOrigin = mergeTaintOrigin(incomingOrigin, "external");
  }
  const origin = mergeTaintOrigin(prev?.origin ?? "clean", incomingOrigin);
  const sources = [
    ...new Set([...(prev?.sources ?? []), ...(provenance.sources ?? [])]),
  ];
  const tainted =
    (prev?.tainted ?? false) ||
    (provenance.tainted ?? false) ||
    origin !== "clean" ||
    sources.length > 0;
  const externalTaint = origin === "external";
  const wroteInRun =
    (prev?.wroteInRun ?? false) || (provenance.wroteInRun ?? false);
  const active = provenance.active ?? prev?.active ?? false;
  const next: StoredRunTaintProvenance = {
    origin,
    sources,
    tainted,
    externalTaint,
    wroteInRun,
    active,
  };
  runTaintProvenance.delete(runId);
  evictStaleProvenance();
  runTaintProvenance.set(runId, next);
}

export function getRunTaintProvenance(
  runId: RunId,
): RunTaintProvenance | undefined {
  const found = runTaintProvenance.get(runId);
  if (!found) return undefined;
  return {
    origin: found.origin,
    sources: [...found.sources],
    tainted: found.tainted,
    externalTaint: found.externalTaint,
    wroteInRun: found.wroteInRun,
  };
}

export function hasRunWrittenFiles(runId: RunId): boolean {
  return runTaintProvenance.get(runId)?.wroteInRun === true;
}

export function clearRunTaintProvenance(runId: RunId): void {
  runTaintProvenance.delete(runId);
}

/**
 * Fail-closed check: returns `true` whenever a tainted run carries external/untrusted
 * content (or when provenance wasn't explicitly certified as `config_only` or
 * `local_workspace`).
 */
export function isRunExternallyTainted(
  runId: RunId,
  run: Pick<Run, "taintSources"> | null,
  tainted: boolean,
): boolean {
  if (!tainted) return false;
  const prov = runTaintProvenance.get(runId);
  if (!prov) return true;
  if (prov.origin === "external" || prov.externalTaint) return true;
  if (prov.origin === "clean") return true;
  const runSources = run?.taintSources ?? [];
  if (prov.sources.length > 0) {
    const recorded = new Set(prov.sources);
    if (
      runSources.some(
        (s) => !recorded.has(s) && !LOCAL_WORKSPACE_CAPABLE_SOURCES.has(s),
      )
    ) {
      return true;
    }
    return false;
  }
  if (runSources.some((s) => !LOCAL_WORKSPACE_CAPABLE_SOURCES.has(s))) {
    return true;
  }
  return false;
}
