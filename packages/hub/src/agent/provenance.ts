/** Run ancestor provenance checks (RA-24, RA-25, BE-01); fail closed on deep chains. */
import type { Run, RunId, UserId } from "@bokybot/protocol";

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
