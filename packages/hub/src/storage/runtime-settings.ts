import type { Database } from "bun:sqlite";
import {
  BotBrain,
  type ManagedRuntimeId,
  normalizeBrain,
} from "@bokybot/protocol";

/**
 * DF-49: whether the owner turned a runtime brain on. No row means off. OB-88: the Hub-wide
 * Approval brain, any brain, as one `BotBrain`. (OB-89 dropped the Hub default brain.)
 */
export function runtimeSettingsRepo(db: Database) {
  /**
   * The parsed brain from the `approval_brain` singleton row; a row that no longer parses
   * reads as none. An API brain whose provider row is gone keeps its stale selection
   * (OB-88), so deleting a provider never silently reverts to Automatic: the judge resolver
   * treats it as unavailable and escalates to a person until the owner picks another brain.
   */
  const parseStored = (row: { brain: string } | null): BotBrain | null => {
    if (!row) return null;
    let parsed: BotBrain;
    try {
      parsed = normalizeBrain(BotBrain.parse(JSON.parse(row.brain)));
    } catch {
      return null;
    }
    if (parsed.kind === "api" && (!parsed.providerId || !parsed.model))
      return null;
    return parsed;
  };
  const stored = (next: BotBrain) =>
    JSON.stringify(normalizeBrain(BotBrain.parse(next)));
  /** OB-88: the Approval brain; stale provider ids stay intact so judging fails closed. */
  const approvalBrain = (): BotBrain | null =>
    parseStored(
      db
        .query<{ brain: string }, []>(
          "SELECT brain FROM approval_brain WHERE singleton = 1",
        )
        .get(),
    );
  const setApprovalBrain = (next: BotBrain | null) => {
    if (next === null) {
      db.query("DELETE FROM approval_brain WHERE singleton = 1").run();
      return;
    }
    db.query(
      `INSERT INTO approval_brain (singleton, brain) VALUES (1, ?)
       ON CONFLICT (singleton) DO UPDATE SET brain = excluded.brain`,
    ).run(stored(next));
  };
  return {
    enabled(runtimeId: ManagedRuntimeId): boolean {
      return (
        db
          .query<{ enabled: number }, [string]>(
            "SELECT enabled FROM runtime_settings WHERE runtime_id = ?",
          )
          .get(runtimeId)?.enabled === 1
      );
    },
    setEnabled(runtimeId: ManagedRuntimeId, enabled: boolean) {
      db.query(
        `INSERT INTO runtime_settings (runtime_id, enabled) VALUES (?, ?)
         ON CONFLICT (runtime_id) DO UPDATE SET enabled = excluded.enabled`,
      ).run(runtimeId, enabled ? 1 : 0);
    },
    /** Dedicated Hub-wide Approval Brain for Smart mode, or null for Automatic. */
    approvalBrainRef: approvalBrain,
    setApprovalBrain,
    /** Whether a brain (`api:<provider>` or `harness:<runtime>:<account>`) allows spawning a swarm in Tasks. */
    allowSwarm(brainId: string): boolean {
      return (
        db
          .query<{ allow_swarm: number }, [string]>(
            "SELECT allow_swarm FROM brain_settings WHERE brain_id = ?",
          )
          .get(brainId)?.allow_swarm === 1
      );
    },
    listAllowSwarm(): Map<string, boolean> {
      const rows = db
        .query<{ brain_id: string; allow_swarm: number }, []>(
          "SELECT brain_id, allow_swarm FROM brain_settings",
        )
        .all();
      return new Map(rows.map((r) => [r.brain_id, r.allow_swarm === 1]));
    },
    setAllowSwarm(
      brainId: string,
      allow: boolean,
      updatedAt = Date.now(),
    ): void {
      db.query(
        `INSERT INTO brain_settings (brain_id, allow_swarm, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (brain_id) DO UPDATE SET allow_swarm = excluded.allow_swarm, updated_at = excluded.updated_at`,
      ).run(brainId, allow ? 1 : 0, updatedAt);
    },
    deleteBrainSettings(brainId: string): void {
      db.query("DELETE FROM brain_settings WHERE brain_id = ?").run(brainId);
    },
  };
}
