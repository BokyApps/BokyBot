import type { Database } from "bun:sqlite";

/** H-85: one heartbeat row, as the status reads it. */
export interface StoredHeartbeat {
  at: number;
  bootId: string;
  /** The gap before this boot's first beat, when it was long enough to record. */
  downtimeMs: number | null;
}

interface HeartbeatRow {
  at: number;
  boot_id: string;
  downtime_ms: number | null;
}

/**
 * H-85: the Hub's heartbeat rows. One row a minute, each stamped with the boot it belongs
 * to; the first of a boot carries the downtime gap since the last one. Old rows are
 * pruned so an always-on Hub doesn't grow this table without bound.
 */
export function heartbeatsRepo(db: Database) {
  const fromRow = (r: HeartbeatRow): StoredHeartbeat => ({
    at: r.at,
    bootId: r.boot_id,
    downtimeMs: r.downtime_ms,
  });

  return {
    beat(at: number, bootId: string, downtimeMs: number | null): void {
      db.query(
        `INSERT INTO hub_heartbeats (at, boot_id, downtime_ms) VALUES (?, ?, ?)
         ON CONFLICT (at) DO UPDATE SET
           boot_id = excluded.boot_id,
           downtime_ms = excluded.downtime_ms`,
      ).run(at, bootId, downtimeMs);
    },

    latest(): StoredHeartbeat | null {
      const row = db
        .query<HeartbeatRow, []>(
          "SELECT at, boot_id, downtime_ms FROM hub_heartbeats ORDER BY at DESC LIMIT 1",
        )
        .get();
      return row ? fromRow(row) : null;
    },

    /**
     * The first beat of a boot: when the process came up, and the gap before it, so the
     * screen still sees the downtime after later beats of the same boot.
     */
    firstOfBoot(bootId: string): StoredHeartbeat | null {
      const row = db
        .query<HeartbeatRow, [string]>(
          `SELECT at, boot_id, downtime_ms FROM hub_heartbeats
           WHERE boot_id = ? ORDER BY at LIMIT 1`,
        )
        .get(bootId);
      return row ? fromRow(row) : null;
    },

    /** Keeps the newest `keep` rows; a boot always needs its first row. */
    prune(keep = 1440): void {
      db.query(
        `DELETE FROM hub_heartbeats WHERE at <= (
           SELECT at FROM hub_heartbeats ORDER BY at DESC LIMIT 1 OFFSET ?
         )`,
      ).run(keep);
    },
  };
}
