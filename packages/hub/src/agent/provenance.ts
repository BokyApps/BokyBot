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
 * `skill`, `model`, `node_info`, `other_user`, etc.) is unconditionally external.
 */
const LOCAL_WORKSPACE_CAPABLE_SOURCES: ReadonlySet<TrustSource> = new Set([
  "file",
  "shell",
]);

export interface RunTaintProvenance {
  readonly tainted: boolean;
  readonly externalTaint: boolean;
  readonly wroteInRun?: boolean;
}

const MAX_TAINT_PROVENANCE_ENTRIES = 1024;
const runTaintProvenance = new Map<RunId, RunTaintProvenance>();

/** Records sticky per-run taint provenance from `TurnState` (`pipeline.ts`). */
export function recordRunTaintProvenance(
  runId: RunId,
  provenance: RunTaintProvenance,
): void {
  const prev = runTaintProvenance.get(runId);
  const next: RunTaintProvenance = {
    tainted: (prev?.tainted ?? false) || provenance.tainted,
    externalTaint: (prev?.externalTaint ?? false) || provenance.externalTaint,
    wroteInRun: (prev?.wroteInRun ?? false) || (provenance.wroteInRun ?? false),
  };
  runTaintProvenance.delete(runId);
  while (runTaintProvenance.size >= MAX_TAINT_PROVENANCE_ENTRIES) {
    const oldest = runTaintProvenance.keys().next().value;
    if (oldest === undefined) break;
    runTaintProvenance.delete(oldest);
  }
  runTaintProvenance.set(runId, next);
}

export function getRunTaintProvenance(
  runId: RunId,
): RunTaintProvenance | undefined {
  return runTaintProvenance.get(runId);
}

export function hasRunWrittenFiles(runId: RunId): boolean {
  return runTaintProvenance.get(runId)?.wroteInRun === true;
}

export function clearRunTaintProvenance(runId: RunId): void {
  runTaintProvenance.delete(runId);
}

/**
 * Fail-closed check: returns `true` whenever a tainted run carries external/untrusted
 * content (or when provenance wasn't explicitly certified as local-workspace-only).
 */
export function isRunExternallyTainted(
  runId: RunId,
  run: Pick<Run, "taintSources"> | null,
  tainted: boolean,
): boolean {
  if (!tainted) return false;
  if (run?.taintSources?.some((s) => !LOCAL_WORKSPACE_CAPABLE_SOURCES.has(s))) {
    return true;
  }
  const prov = runTaintProvenance.get(runId);
  if (!prov) return true;
  return prov.externalTaint;
}
