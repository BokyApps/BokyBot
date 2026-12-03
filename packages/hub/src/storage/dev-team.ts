import type { Database } from "bun:sqlite";
import { DevTeam, type UserId } from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import { json, parseInput, parseStored, readJson } from "./util.ts";

interface DevTeamRow {
  data: string;
}

/**
 * The Hub owner's Project Mode dev team (H-69). One row per user (`user_id` is the key),
 * the whole team as JSON validated against P-11's `DevTeam` schema. It holds no secret:
 * a team names providers by id and models by name, and the keys stay in the vault (H-15).
 * The service checks the role; this layer only touches the named user's row.
 */
export function devTeamsRepo(db: Database) {
  const get = (userId: UserId): DevTeam | null => {
    const row = db
      .query<DevTeamRow, [string]>(
        "SELECT data FROM dev_teams WHERE user_id = ?",
      )
      .get(userId);
    if (!row) return null;
    return parseStored(
      DevTeam,
      "devTeam",
      userId,
      readJson(row.data, "devTeam", userId, "data"),
    );
  };

  return {
    get,

    set(userId: UserId, team: DevTeam, updatedAt: number): DevTeam {
      const parsed = parseInput(DevTeam, "devTeam", team);
      db.query(
        `INSERT INTO dev_teams (user_id, data, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           data = excluded.data,
           updated_at = excluded.updated_at`,
      ).run(userId, json(parsed), updatedAt);
      // The insert above committed, so the row is there; assert it rather than cast a
      // possible `null` to `DevTeam` and hand a caller a value it can't trust.
      const stored = get(userId);
      if (!stored)
        throw new StorageError("invalid_data", "devTeam missing after insert");
      return stored;
    },
  };
}
