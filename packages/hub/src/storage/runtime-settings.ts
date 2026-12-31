import type { Database } from "bun:sqlite";
import {
  BotBrain,
  type ManagedRuntimeId,
  normalizeBrain,
} from "@bokybot/protocol";

export function runtimeSettingsRepo(db: Database) {
  const parseStored = (
    row: { brain: string } | null,
    requireApiModel = true,
  ): BotBrain | null => {
    if (!row) return null;
    let parsed: BotBrain;
    try {
      parsed = normalizeBrain(BotBrain.parse(JSON.parse(row.brain)));
    } catch {
      return null;
    }
    if (
      parsed.kind === "api" &&
      (!parsed.providerId || (requireApiModel && !parsed.model))
    ) {
      return null;
    }
    return parsed;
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
        "INSERT INTO runtime_settings (runtime_id, enabled) VALUES (?, ?) ON CONFLICT (runtime_id) DO UPDATE SET enabled = excluded.enabled",
      ).run(runtimeId, enabled ? 1 : 0);
    },
    approvalBrainRef: (): BotBrain | null =>
      parseStored(
        db
          .query<{ brain: string }, []>(
            "SELECT brain FROM approval_brain WHERE singleton = 1",
          )
          .get(),
        false,
      ),
    setApprovalBrain(next: BotBrain | null) {
      if (next === null) {
        db.query("DELETE FROM approval_brain WHERE singleton = 1").run();
        return;
      }
      db.query(
        "INSERT INTO approval_brain (singleton, brain) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET brain = excluded.brain",
      ).run(JSON.stringify(normalizeBrain(BotBrain.parse(next))));
    },
    computerUseBrainRef: (): BotBrain | null =>
      parseStored(
        db
          .query<{ brain: string }, []>(
            "SELECT brain FROM computer_use_brain WHERE singleton = 1",
          )
          .get(),
      ),
    setComputerUseBrain(next: BotBrain | null) {
      if (next === null) {
        db.query("DELETE FROM computer_use_brain WHERE singleton = 1").run();
        return;
      }
      db.query(
        "INSERT INTO computer_use_brain (singleton, brain) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET brain = excluded.brain",
      ).run(JSON.stringify(normalizeBrain(BotBrain.parse(next))));
    },
    backupBrainRef: (): BotBrain | null =>
      parseStored(
        db
          .query<{ brain: string }, []>(
            "SELECT brain FROM backup_brain WHERE singleton = 1",
          )
          .get(),
      ),
    setBackupBrain(next: BotBrain | null) {
      if (next === null) {
        db.query("DELETE FROM backup_brain WHERE singleton = 1").run();
        return;
      }
      const normalized = normalizeBrain(BotBrain.parse(next));
      if (
        normalized.kind === "api" &&
        (!normalized.providerId || !normalized.model)
      ) {
        throw new Error(
          "backup brain API reference must include both providerId and model",
        );
      }
      db.query(
        "INSERT INTO backup_brain (singleton, brain) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET brain = excluded.brain",
      ).run(JSON.stringify(normalized));
    },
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
      return new Map(
        db
          .query<{ brain_id: string; allow_swarm: number }, []>(
            "SELECT brain_id, allow_swarm FROM brain_settings",
          )
          .all()
          .map((r) => [r.brain_id, r.allow_swarm === 1]),
      );
    },
    setAllowSwarm(
      brainId: string,
      allow: boolean,
      updatedAt = Date.now(),
    ): void {
      db.query(
        "INSERT INTO brain_settings (brain_id, allow_swarm, updated_at) VALUES (?, ?, ?) ON CONFLICT (brain_id) DO UPDATE SET allow_swarm = excluded.allow_swarm, updated_at = excluded.updated_at",
      ).run(brainId, allow ? 1 : 0, updatedAt);
    },
    deleteBrainSettings(brainId: string): void {
      db.query("DELETE FROM brain_settings WHERE brain_id = ?").run(brainId);
    },
  };
}
