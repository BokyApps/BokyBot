import type { Database } from "bun:sqlite";
import type { BrainAccountId, ManagedRuntimeId } from "@bokybot/protocol";

export interface RuntimeAccount {
  id: BrainAccountId;
  runtimeId: ManagedRuntimeId;
  label: string;
  email: string | null;
  createdAt: number;
}

export function runtimeAccountsRepo(db: Database) {
  const qList = db.query<RuntimeAccount, [string]>(
    `SELECT id, runtime_id AS runtimeId, label, email, created_at AS createdAt
     FROM runtime_accounts WHERE runtime_id = ? ORDER BY id = 'default' DESC, created_at, id`,
  );
  const qAdd = db.query<void, [string, string, number]>(
    "INSERT INTO runtime_accounts (runtime_id, id, created_at) VALUES (?, ?, ?)",
  );
  const qEnsure = db.query<void, [string, number]>(
    "INSERT OR IGNORE INTO runtime_accounts (runtime_id, id, created_at) VALUES (?, 'default', ?)",
  );
  const qRename = db.query<void, [string, string, string]>(
    "UPDATE runtime_accounts SET label = ? WHERE runtime_id = ? AND id = ?",
  );
  const qStatus = db.query<void, [string | null, string, string]>(
    "UPDATE runtime_accounts SET email = ? WHERE runtime_id = ? AND id = ?",
  );
  const qDel = db.query<void, [string, string]>(
    "DELETE FROM runtime_accounts WHERE runtime_id = ? AND id = ? AND id <> 'default'",
  );
  const qDelSessions = db.query<void, [string]>(
    "DELETE FROM runtime_sessions WHERE runtime_id LIKE ?",
  );

  const list = (runtimeId: ManagedRuntimeId) => qList.all(runtimeId);
  return {
    list,
    get: (runtimeId: ManagedRuntimeId, id: BrainAccountId) =>
      list(runtimeId).find((a) => a.id === id),
    add(runtimeId: ManagedRuntimeId, id: BrainAccountId, at: number) {
      qAdd.run(runtimeId, id, at);
    },
    ensureDefault(runtimeId: ManagedRuntimeId, at: number) {
      qEnsure.run(runtimeId, at);
    },
    rename(runtimeId: ManagedRuntimeId, id: BrainAccountId, label: string) {
      qRename.run(label, runtimeId, id);
    },
    status(
      runtimeId: ManagedRuntimeId,
      id: BrainAccountId,
      email: string | null,
    ) {
      qStatus.run(email, runtimeId, id);
    },
    remove(runtimeId: ManagedRuntimeId, id: BrainAccountId) {
      qDel.run(runtimeId, id);
      const prefix = `${runtimeId}:${id}:%`;
      qDelSessions.run(prefix);
    },
  };
}
