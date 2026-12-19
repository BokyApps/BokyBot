import type { Database } from "bun:sqlite";

export interface StoredHeartbeat {
  at: number;
  bootId: string;
  downtimeMs: number | null;
}

interface HeartbeatRow {
  at: number;
  boot_id: string;
  downtime_ms: number | null;
}

export function heartbeatsRepo(db: Database) {
  const fromRow = (r: HeartbeatRow): StoredHeartbeat => ({
    at: r.at,
    bootId: r.boot_id,
    downtimeMs: r.downtime_ms,
  });

  const qBeat = db.query<void, [number, string, number | null]>(
    `INSERT INTO hub_heartbeats (at, boot_id, downtime_ms) VALUES (?, ?, ?)
     ON CONFLICT (at) DO UPDATE SET boot_id = excluded.boot_id, downtime_ms = excluded.downtime_ms`,
  );
  const qLatest = db.query<HeartbeatRow, []>(
    "SELECT at, boot_id, downtime_ms FROM hub_heartbeats ORDER BY at DESC LIMIT 1",
  );
  const qFirstOfBoot = db.query<HeartbeatRow, [string]>(
    "SELECT at, boot_id, downtime_ms FROM hub_heartbeats WHERE boot_id = ? ORDER BY at LIMIT 1",
  );
  const qPrune = db.query<void, [number]>(
    "DELETE FROM hub_heartbeats WHERE at <= (SELECT at FROM hub_heartbeats ORDER BY at DESC LIMIT 1 OFFSET ?)",
  );

  return {
    beat(at: number, bootId: string, downtimeMs: number | null): void {
      qBeat.run(at, bootId, downtimeMs);
    },
    latest(): StoredHeartbeat | null {
      const row = qLatest.get();
      return row ? fromRow(row) : null;
    },
    firstOfBoot(bootId: string): StoredHeartbeat | null {
      const row = qFirstOfBoot.get(bootId);
      return row ? fromRow(row) : null;
    },
    prune(keep = 1440): void {
      qPrune.run(keep);
    },
  };
}
