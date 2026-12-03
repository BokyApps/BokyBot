/**
 * OB-59: which users' profile memory has moved into their wiki. One row per migrated user,
 * never deleted, so the Hub's start-time migration can tell a first start from a second and
 * never copies the same notes twice. The `memories` rows stay behind for rollback.
 */
import type { Database } from "bun:sqlite";
import type { UserId } from "@bokybot/protocol";
import type { Clock } from "./util.ts";

export function profileMigrationsRepo(db: Database, now: Clock) {
  return {
    done(userId: UserId): boolean {
      return (
        db
          .query<{ user_id: string }, [string]>(
            "SELECT user_id FROM profile_migrations WHERE user_id = ?",
          )
          .get(userId) !== null
      );
    },

    mark(userId: UserId): void {
      db.query(
        `INSERT INTO profile_migrations (user_id, migrated_at) VALUES (?, ?)
         ON CONFLICT (user_id) DO NOTHING`,
      ).run(userId, now());
    },
  };
}

export type ProfileMigrationsRepo = ReturnType<typeof profileMigrationsRepo>;
