import type { Database } from "bun:sqlite";
import {
  type DeviceId,
  DeviceUpdateErrorCode,
  type UserId,
} from "@bokybot/protocol";

export interface DevicePendingUpdate {
  readonly userId: UserId;
  readonly deviceId: DeviceId;
  readonly targetVersion: string | null;
  readonly targetCommit: string | null;
  readonly targetSha256: string | null;
  readonly targetTag: string | null;
  readonly requestedAt: number;
  readonly attemptCount: number;
  readonly lastAttemptAt: number | null;
  readonly lastErrorCode: DeviceUpdateErrorCode | null;
  readonly updatedAt: number;
}

export interface UpsertDevicePendingUpdate {
  readonly userId: UserId;
  readonly deviceId: DeviceId;
  readonly targetVersion?: string | null;
  readonly targetCommit?: string | null;
  readonly targetSha256?: string | null;
  readonly targetTag?: string | null;
  readonly requestedAt: number;
  readonly updatedAt?: number;
}

interface PendingUpdateRow {
  user_id: string;
  device_id: string;
  target_version: string | null;
  target_commit: string | null;
  target_sha256: string | null;
  target_tag: string | null;
  requested_at: number;
  attempt_count: number;
  last_attempt_at: number | null;
  last_error_code: string | null;
  updated_at: number;
}

function hydrate(row: PendingUpdateRow): DevicePendingUpdate {
  const parsedError =
    row.last_error_code !== null
      ? DeviceUpdateErrorCode.safeParse(row.last_error_code)
      : null;
  return {
    userId: row.user_id as UserId,
    deviceId: row.device_id as DeviceId,
    targetVersion: row.target_version,
    targetCommit: row.target_commit,
    targetSha256: row.target_sha256,
    targetTag: row.target_tag,
    requestedAt: row.requested_at,
    attemptCount: row.attempt_count,
    lastAttemptAt: row.last_attempt_at,
    lastErrorCode:
      parsedError === null
        ? null
        : parsedError.success
          ? parsedError.data
          : "internal",
    updatedAt: row.updated_at,
  };
}

export function devicePendingUpdatesRepo(db: Database) {
  const qGet = db.query<PendingUpdateRow, [string, string]>(
    `SELECT
       user_id, device_id, target_version, target_commit, target_sha256,
       target_tag, requested_at, attempt_count, last_attempt_at,
       last_error_code, updated_at
     FROM device_pending_updates
     WHERE user_id = ? AND device_id = ?`,
  );
  const qListByUser = db.query<PendingUpdateRow, [string]>(
    `SELECT
       user_id, device_id, target_version, target_commit, target_sha256,
       target_tag, requested_at, attempt_count, last_attempt_at,
       last_error_code, updated_at
     FROM device_pending_updates
     WHERE user_id = ?
     ORDER BY requested_at, device_id`,
  );
  const qListAll = db.query<PendingUpdateRow, []>(
    `SELECT
       user_id, device_id, target_version, target_commit, target_sha256,
       target_tag, requested_at, attempt_count, last_attempt_at,
       last_error_code, updated_at
     FROM device_pending_updates
     ORDER BY requested_at, device_id`,
  );
  const qUpsert = db.query<
    void,
    [
      string,
      string,
      string | null,
      string | null,
      string | null,
      string | null,
      number,
      number,
    ]
  >(
    `INSERT INTO device_pending_updates (
       user_id, device_id, target_version, target_commit, target_sha256,
       target_tag, requested_at, attempt_count, last_attempt_at,
       last_error_code, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)
     ON CONFLICT (device_id) DO UPDATE SET
       target_version  = excluded.target_version,
       target_commit   = excluded.target_commit,
       target_sha256   = excluded.target_sha256,
       target_tag      = excluded.target_tag,
       requested_at    = excluded.requested_at,
       attempt_count   = 0,
       last_attempt_at = NULL,
       last_error_code = NULL,
       updated_at      = excluded.updated_at
     WHERE device_pending_updates.user_id = excluded.user_id`,
  );
  const qRecordAttempt = db.query<void, [number, number, string, string]>(
    `UPDATE device_pending_updates
     SET attempt_count = attempt_count + 1,
         last_attempt_at = ?,
         last_error_code = NULL,
         updated_at = ?
     WHERE user_id = ? AND device_id = ?`,
  );
  const qRecordError = db.query<
    void,
    [string, number, number, number, string, string]
  >(
    `UPDATE device_pending_updates
     SET last_error_code = ?,
         attempt_count = CASE WHEN ? > attempt_count THEN ? ELSE attempt_count END,
         updated_at = ?
     WHERE user_id = ? AND device_id = ?`,
  );
  const qClear = db.query<void, [string, string]>(
    "DELETE FROM device_pending_updates WHERE user_id = ? AND device_id = ?",
  );

  const get = (
    userId: UserId,
    deviceId: DeviceId,
  ): DevicePendingUpdate | null => {
    const row = qGet.get(userId, deviceId);
    return row ? hydrate(row) : null;
  };

  return {
    get,

    listByUser(userId: UserId): DevicePendingUpdate[] {
      return qListByUser.all(userId).map(hydrate);
    },

    listAll(): DevicePendingUpdate[] {
      return qListAll.all().map(hydrate);
    },

    upsert(entry: UpsertDevicePendingUpdate): DevicePendingUpdate {
      const updatedAt = entry.updatedAt ?? entry.requestedAt;
      qUpsert.run(
        entry.userId,
        entry.deviceId,
        entry.targetVersion ?? null,
        entry.targetCommit ?? null,
        entry.targetSha256 ?? null,
        entry.targetTag ?? null,
        entry.requestedAt,
        updatedAt,
      );
      const stored = get(entry.userId, entry.deviceId);
      if (!stored) {
        throw new Error(
          `failed to persist pending node update for device ${entry.deviceId}`,
        );
      }
      return stored;
    },

    recordAttempt(
      userId: UserId,
      deviceId: DeviceId,
      attemptAt: number,
    ): DevicePendingUpdate | null {
      qRecordAttempt.run(attemptAt, attemptAt, userId, deviceId);
      return get(userId, deviceId);
    },

    recordError(
      userId: UserId,
      deviceId: DeviceId,
      errorCode: DeviceUpdateErrorCode,
      at: number,
      opts: { minAttemptCount?: number } = {},
    ): DevicePendingUpdate | null {
      const code = DeviceUpdateErrorCode.parse(errorCode);
      const minAttempts = Math.max(0, Math.floor(opts.minAttemptCount ?? 0));
      qRecordError.run(code, minAttempts, minAttempts, at, userId, deviceId);
      return get(userId, deviceId);
    },

    clear(userId: UserId, deviceId: DeviceId): boolean {
      return qClear.run(userId, deviceId).changes > 0;
    },
  };
}

export type DevicePendingUpdatesRepo = ReturnType<
  typeof devicePendingUpdatesRepo
>;
