import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { User, type UserId } from "@bokybot/protocol";
import {
  type Bind,
  bit,
  type Input,
  type Patch,
  parseInput,
  patchEntity,
  rowMapper,
} from "./util.ts";

interface UserRow {
  id: string;
  display_name: string;
  role: string;
  created_at: number;
  disabled: number;
  approval_mode: string | null;
  avatar: string | null;
}

export type NewUser = Omit<Input<typeof User>, "id"> & { id: UserId };
export type UserPatch = Patch<
  User,
  "displayName" | "role" | "disabled" | "approvalMode" | "avatar"
>;
const MUTABLE = ["displayName", "role", "disabled", "approvalMode", "avatar"];

export function usersRepo(db: Database, dataDir?: string) {
  const fromRow = rowMapper<UserRow, User>(
    User,
    "user",
    (r) => r.id,
    (r) => ({
      id: r.id,
      displayName: r.display_name,
      avatar: r.avatar,
      role: r.role,
      createdAt: r.created_at,
      disabled: r.disabled === 1,
      approvalMode: r.approval_mode,
    }),
  );

  const qById = db.query<UserRow, [string]>(
    `SELECT id, display_name, role, created_at, disabled, approval_mode, avatar FROM users WHERE id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    "INSERT INTO users (id, created_at, display_name, role, disabled, approval_mode, avatar) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const qAll = db.query<UserRow, []>(
    `SELECT id, display_name, role, created_at, disabled, approval_mode, avatar FROM users ORDER BY created_at, id`,
  );
  const qUpdate = db.query<void, Bind[]>(
    "UPDATE users SET display_name = ?, role = ?, disabled = ?, approval_mode = ?, avatar = ? WHERE id = ?",
  );
  const qAttachmentIds = db.query<{ id: string }, [string]>(
    "SELECT id FROM attachments WHERE user_id = ?",
  );
  const qDelete = db.query<void, [string]>("DELETE FROM users WHERE id = ?");

  const mutableArgs = (u: User): Bind[] => [
    u.displayName,
    u.role,
    bit(u.disabled),
    u.approvalMode ?? null,
    u.avatar ?? null,
  ];

  const get = (userId: UserId): User | null => {
    const row = qById.get(userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(input: NewUser): User {
      const u = parseInput(User, "user", input);
      qInsert.run(u.id, u.createdAt, ...mutableArgs(u));
      return u;
    },

    get,

    list(actingUserId: UserId): User[] {
      const actor = qById.get(actingUserId);
      if (!actor) return [];
      return (actor.role === "owner" ? qAll.all() : [actor]).map(fromRow);
    },

    /**
     * Multi-user S3: the other enabled users `actingUserId` may share a bot they own with, by
     * display name only — never a role, sign-in name or account state.
     */
    shareTargets(
      actingUserId: UserId,
    ): { userId: UserId; displayName: string }[] {
      if (!qById.get(actingUserId)) return [];
      return qAll
        .all()
        .map(fromRow)
        .filter((u) => u.id !== actingUserId && !u.disabled)
        .map((u) => ({ userId: u.id, displayName: u.displayName }));
    },

    update(userId: UserId, patch: UserPatch): User | null {
      const next = patchEntity("user", User, get(userId), patch, MUTABLE);
      if (!next) return null;
      qUpdate.run(...mutableArgs(next), userId);
      return next;
    },

    delete(userId: UserId): boolean {
      const ids = dataDir ? qAttachmentIds.all(userId).map((r) => r.id) : [];
      const changed = qDelete.run(userId).changes;
      if (changed > 0 && dataDir) {
        for (const id of ids) {
          try {
            rmSync(join(dataDir, "attachments", id), { force: true });
          } catch {
            // A stale file is never a hard error: the row is already gone.
          }
        }
      }
      return changed > 0;
    },
  };
}

export type UsersRepo = ReturnType<typeof usersRepo>;
