import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { User, type UserId } from "@bokybot/protocol";
import {
  applyPatch,
  bit,
  type Input,
  type Patch,
  parseInput,
  parseStored,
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

/**
 * Users. `User` is the one entity that isn't user-owned: its id IS the user id, so `get`,
 * `update` and `delete` act on "the user with this id" (the caller's session user, or, for
 * an owner managing members in H-11, the member they named: that authorization is the
 * caller's job, not this layer's).
 */
export function usersRepo(db: Database, dataDir?: string) {
  const fromRow = (r: UserRow): User =>
    parseStored(User, "user", r.id, {
      id: r.id,
      displayName: r.display_name,
      ...(r.avatar !== null ? { avatar: r.avatar } : {}),
      role: r.role,
      createdAt: r.created_at,
      disabled: r.disabled === 1,
      ...(r.approval_mode !== null ? { approvalMode: r.approval_mode } : {}),
    });

  const byId = (id: string): UserRow | null =>
    db
      .query<UserRow, [string]>(
        "SELECT id, display_name, role, created_at, disabled, approval_mode, avatar FROM users WHERE id = ?",
      )
      .get(id);

  const get = (userId: UserId): User | null => {
    const row = byId(userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(input: NewUser): User {
      const u = parseInput(User, "user", input);
      db.query(
        "INSERT INTO users (id, display_name, role, created_at, disabled, approval_mode, avatar) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        u.id,
        u.displayName,
        u.role,
        u.createdAt,
        bit(u.disabled),
        u.approvalMode ?? null,
        u.avatar ?? null,
      );
      return get(u.id) as User;
    },

    get,

    /**
     * Users visible to `actingUserId`: everyone if they're an owner, otherwise only
     * themselves. An unknown id sees nobody.
     */
    list(actingUserId: UserId): User[] {
      const actor = byId(actingUserId);
      if (!actor) return [];
      const rows =
        actor.role === "owner"
          ? db
              .query<UserRow, []>(
                "SELECT id, display_name, role, created_at, disabled, approval_mode, avatar FROM users ORDER BY created_at, id",
              )
              .all()
          : [actor];
      return rows.map(fromRow);
    },

    update(userId: UserId, patch: UserPatch): User | null {
      const current = get(userId);
      if (!current) return null;
      const next = parseInput(
        User,
        "user",
        applyPatch("user", current, patch, MUTABLE),
      );
      db.query(
        "UPDATE users SET display_name = ?, role = ?, disabled = ?, approval_mode = ?, avatar = ? WHERE id = ?",
      ).run(
        next.displayName,
        next.role,
        bit(next.disabled),
        next.approvalMode ?? null,
        next.avatar ?? null,
        userId,
      );
      return get(userId);
    },

    /**
     * Deletes the user and, by cascade, everything they own. Fails (a constraint error)
     * if they have audit history, or if other users' conversations use their shared bots:
     * disable the user instead.
     */
    delete(userId: UserId): boolean {
      // Rows go by cascade, but their bytes on disk do not: drop them first, so an
      // evicted user's images don't outlive the account's deletion (U-23 review 2).
      const ids = dataDir
        ? db
            .query<{ id: string }, [string]>(
              "SELECT id FROM attachments WHERE user_id = ?",
            )
            .all(userId)
            .map((r) => r.id)
        : [];
      const changed = db
        .query("DELETE FROM users WHERE id = ?")
        .run(userId).changes;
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
