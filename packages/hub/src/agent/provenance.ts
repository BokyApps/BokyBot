/**
 * Run provenance (RA-24, RA-25 review): whether a run descends from a routine.
 *
 * A run's own `trigger` is not enough. An `order` child is attended (DF-15: its answer
 * reaches the user's chat), so `unattended` is false and a person could answer its card —
 * but the routine that started it never had a person watching, and the child must not gain
 * what the routine itself was refused. Provenance is the run chain itself: walking
 * `parent_run_id` finds the routine wherever it is.
 *
 * Fail closed: a parent that can no longer be read, a chain deeper than any real one (a
 * delegation or handoff caps far below this), and a non-user trigger with no parent all
 * count as routine-descended.
 */
import type { Run, RunId, UserId } from "@bokybot/protocol";

/** The only part of the runs store provenance reads, so it is cheap to inject. */
export interface RunChain {
  get: (userId: UserId, runId: RunId) => Run | null;
}

/** Deeper than any real chain (delegation and handoff caps both sit well below it). */
const MAX_PROVENANCE_HOPS = 16;

export function routineDescended(
  runs: RunChain,
  userId: UserId,
  run: Run,
): boolean {
  let current: Run | null = run;
  for (let hops = 0; current !== null; hops++) {
    if (hops >= MAX_PROVENANCE_HOPS) return true;
    if (current.trigger === "routine") return true;
    if (!current.parentRunId) return current.trigger !== "user";
    current = runs.get(userId, current.parentRunId);
    if (!current) return true;
  }
  return true;
}

/**
 * Whether a run itself or any ancestor run was triggered by inbound email (BE-01).
 * Walking `parentRunId` keeps email-origin approval guards intact across delegation,
 * handoff, order, and task children. Fails closed on runaway chains.
 */
export function emailDescended(
  runs: RunChain,
  userId: UserId,
  run: Run,
): boolean {
  let current: Run | null = run;
  for (let hops = 0; current !== null; hops++) {
    if (hops >= MAX_PROVENANCE_HOPS) return true;
    if (current.trigger === "email") return true;
    if (!current.parentRunId) return false;
    current = runs.get(userId, current.parentRunId);
    if (!current) return false;
  }
  return false;
}
