import type { Database } from "bun:sqlite";
import type { BrainAccountId, ManagedRuntimeId } from "@bokybot/protocol";

export interface RuntimeAccount {
  id: BrainAccountId;
  runtimeId: ManagedRuntimeId;
  /** Empty means use the email reported by the CLI. */
  label: string;
  email: string | null;
  createdAt: number;
}

export function runtimeAccountsRepo(db: Database) {
  const list = (runtimeId: ManagedRuntimeId) =>
    db
      .query<RuntimeAccount, [string]>(
        `SELECT id, runtime_id AS runtimeId, label, email, created_at AS createdAt
       FROM runtime_accounts WHERE runtime_id = ? ORDER BY id = 'default' DESC, created_at, id`,
      )
      .all(runtimeId);
  return {
    list,
    get: (runtimeId: ManagedRuntimeId, id: BrainAccountId) =>
      list(runtimeId).find((a) => a.id === id),
    add(runtimeId: ManagedRuntimeId, id: BrainAccountId, at: number) {
      db.query(
        `INSERT INTO runtime_accounts (runtime_id, id, created_at) VALUES (?, ?, ?)`,
      ).run(runtimeId, id, at);
    },
    ensureDefault(runtimeId: ManagedRuntimeId, at: number) {
      db.query(
        `INSERT OR IGNORE INTO runtime_accounts (runtime_id, id, created_at) VALUES (?, 'default', ?)`,
      ).run(runtimeId, at);
    },
    rename(runtimeId: ManagedRuntimeId, id: BrainAccountId, label: string) {
      db.query(
        "UPDATE runtime_accounts SET label = ? WHERE runtime_id = ? AND id = ?",
      ).run(label, runtimeId, id);
    },
    status(
      runtimeId: ManagedRuntimeId,
      id: BrainAccountId,
      email: string | null,
    ) {
      db.query(
        "UPDATE runtime_accounts SET email = ? WHERE runtime_id = ? AND id = ?",
      ).run(email, runtimeId, id);
    },
    remove(runtimeId: ManagedRuntimeId, id: BrainAccountId) {
      db.query(
        "DELETE FROM runtime_accounts WHERE runtime_id = ? AND id = ? AND id <> 'default'",
      ).run(runtimeId, id);
      const prefix = `${runtimeId}:${id}:%`;
      db.query("DELETE FROM runtime_sessions WHERE runtime_id LIKE ?").run(
        prefix,
      );
    },
  };
}
