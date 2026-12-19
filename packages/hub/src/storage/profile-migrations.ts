import type { Database } from "bun:sqlite";
import type { UserId } from "@bokybot/protocol";
import type { Clock } from "./util.ts";

export function profileMigrationsRepo(db: Database, now: Clock) {
  const qDone = db.query<{ user_id: string }, [string]>(
    "SELECT user_id FROM profile_migrations WHERE user_id = ?",
  );
  const qMark = db.query<void, [string, number]>(
    "INSERT INTO profile_migrations (user_id, migrated_at) VALUES (?, ?) ON CONFLICT (user_id) DO NOTHING",
  );
  return {
    done: (userId: UserId): boolean => qDone.get(userId) !== null,
    mark: (userId: UserId): void => {
      qMark.run(userId, now());
    },
  };
}

export type ProfileMigrationsRepo = ReturnType<typeof profileMigrationsRepo>;
