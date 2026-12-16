import type { Database } from "bun:sqlite";
import { Device, type DeviceId, type UserId } from "@bokybot/protocol";
import {
  applyPatch,
  atomically,
  compact,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  default_name: string | null;
  kind: string;
  info: string | null;
  status: string;
  last_seen_at: number | null;
  policy: string;
  bot_only: number | null;
  created_at: number;
  revoked_at: number | null;
  public_key: string | null;
  cert_serial: string | null;
}

interface ShareRow {
  device_id: string;
  shared_with_user_id: string;
}

export type NewDevice = Omit<Input<typeof Device>, "id" | "userId"> & {
  id: DeviceId;
};
export type DevicePatch = Patch<
  Device,
  | "name"
  | "defaultName"
  | "kind"
  | "info"
  | "status"
  | "lastSeenAt"
  | "sharedWith"
  | "policy"
  | "botOnly"
  | "revokedAt"
>;
const MUTABLE = [
  "name",
  "defaultName",
  "kind",
  "info",
  "status",
  "lastSeenAt",
  "sharedWith",
  "policy",
  "botOnly",
  "revokedAt",
];

/**
 * Devices. `get`, `list`, `update` and `delete` only ever touch devices the user OWNS.
 * `getAccessible` and `listAccessible` are the read-only view for targeting: devices the
 * user owns or that are shared with them, never revoked ones. (Whoever returns these to a
 * client should redact `sharedWith` for a non-owner.)
 *
 * `sharedWith` lives in `device_shares`, so the database enforces that it names real users
 * and removes a share when either side is deleted. It reads back sorted and de-duplicated.
 * Defaults (policy, sharedWith) come from the protocol schema.
 */
export function devicesRepo(db: Database) {
  /** Attaches `sharedWith` to rows (one query for all). Shares are bound to the owner by FK. */
  const hydrate = (rows: DeviceRow[]): Device[] => {
    if (rows.length === 0) return [];
    const shares = db
      .query<ShareRow, [string]>(
        `SELECT device_id, shared_with_user_id FROM device_shares
         WHERE device_id IN (SELECT value FROM json_each(?))
         ORDER BY device_id, shared_with_user_id`,
      )
      .all(json(rows.map((r) => r.id)));
    const byDevice = new Map<string, string[]>();
    for (const s of shares) {
      const list = byDevice.get(s.device_id);
      if (list) list.push(s.shared_with_user_id);
      else byDevice.set(s.device_id, [s.shared_with_user_id]);
    }
    return rows.map((r) =>
      parseStored(
        Device,
        "device",
        r.id,
        compact({
          id: r.id,
          userId: r.user_id,
          name: r.name,
          defaultName: r.default_name,
          kind: r.kind,
          info: readJson(r.info, "device", r.id, "info"),
          status: r.status,
          lastSeenAt: r.last_seen_at,
          sharedWith: byDevice.get(r.id) ?? [],
          policy: readJson(r.policy, "device", r.id, "policy"),
          botOnly: r.bot_only === null ? undefined : r.bot_only === 1,
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
          publicKey: r.public_key,
          certSerial: r.cert_serial,
        }),
      ),
    );
  };

  const get = (userId: UserId, id: DeviceId): Device | null => {
    const row = db
      .query<DeviceRow, [string, string]>(
        `SELECT id, user_id, name, default_name, kind, info, status, last_seen_at, policy, bot_only, created_at, revoked_at, public_key, cert_serial
         FROM devices WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? (hydrate([row])[0] ?? null) : null;
  };

  const writeShares = (
    owner: string,
    deviceId: string,
    sharedWith: readonly string[],
  ) => {
    db.query(
      "DELETE FROM device_shares WHERE device_id = ? AND user_id = ?",
    ).run(deviceId, owner);
    for (const other of new Set(sharedWith)) {
      db.query(
        "INSERT INTO device_shares (user_id, device_id, shared_with_user_id) VALUES (?, ?, ?)",
      ).run(owner, deviceId, other);
    }
  };

  return {
    create(userId: UserId, input: NewDevice): Device {
      const d = parseInput(Device, "device", { ...input, userId });
      atomically(db, () => {
        db.query(
          `INSERT INTO devices
             (id, user_id, name, default_name, kind, info, status, last_seen_at, policy, bot_only, created_at, revoked_at,
              public_key, cert_serial)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          d.id,
          d.userId,
          d.name,
          d.defaultName ?? null,
          d.kind,
          jsonOrNull(d.info),
          d.status,
          d.lastSeenAt ?? null,
          json(d.policy),
          d.botOnly === true ? 1 : null,
          d.createdAt,
          d.revokedAt ?? null,
          d.publicKey ?? null,
          d.certSerial ?? null,
        );
        writeShares(d.userId, d.id, d.sharedWith);
      });
      return get(userId, d.id) as Device;
    },

    get,

    list(userId: UserId): Device[] {
      return hydrate(
        db
          .query<DeviceRow, [string]>(
            `SELECT id, user_id, name, default_name, kind, info, status, last_seen_at, policy, bot_only, created_at, revoked_at, public_key, cert_serial
             FROM devices WHERE user_id = ? ORDER BY created_at, id`,
          )
          .all(userId),
      );
    },

    update(userId: UserId, id: DeviceId, patch: DevicePatch): Device | null {
      return atomically(db, () => {
        const current = get(userId, id);
        if (!current) return null;
        const next = parseInput(
          Device,
          "device",
          applyPatch("device", current, patch, MUTABLE),
        );
        db.query(
          `UPDATE devices SET name = ?, default_name = ?, kind = ?, info = ?, status = ?, last_seen_at = ?,
             policy = ?, bot_only = ?, revoked_at = ?
           WHERE id = ? AND user_id = ?`,
        ).run(
          next.name,
          next.defaultName ?? null,
          next.kind,
          jsonOrNull(next.info),
          next.status,
          next.lastSeenAt ?? null,
          json(next.policy),
          next.botOnly === true ? 1 : null,
          next.revokedAt ?? null,
          id,
          userId,
        );
        writeShares(userId, id, next.sharedWith);
        return get(userId, id);
      });
    },

    delete(userId: UserId, id: DeviceId): boolean {
      return atomically(db, () => {
        const deleted =
          db
            .query("DELETE FROM devices WHERE id = ? AND user_id = ?")
            .run(id, userId).changes > 0;
        if (deleted) {
          db.query(
            "DELETE FROM memories WHERE user_id = ? AND scope = 'device' AND device_id = ?",
          ).run(userId, id);
        }
        return deleted;
      });
    },

    /**
     * What signature auth needs about a device id, whoever owns it (H-12): the id a node
     * claims is only a lookup key; the owner and the key come from here, never from the node.
     */
    authRecord(id: DeviceId): {
      userId: UserId;
      name: string;
      publicKey: string | null;
      revoked: boolean;
      /** LLM proxy tokens issued before this are refused (H-18). */
      proxyNotBefore: number | null;
    } | null {
      const row = db
        .query<
          {
            user_id: string;
            name: string;
            public_key: string | null;
            revoked_at: number | null;
            proxy_not_before: number | null;
          },
          [string]
        >(
          "SELECT user_id, name, public_key, revoked_at, proxy_not_before FROM devices WHERE id = ?",
        )
        .get(id);
      return row
        ? {
            userId: row.user_id as UserId,
            name: row.name,
            publicKey: row.public_key,
            revoked: row.revoked_at !== null,
            proxyNotBefore: row.proxy_not_before,
          }
        : null;
    },

    /** Ends the device's LLM proxy tokens issued before `at`. Owner only: false otherwise. */
    revokeProxyTokens(userId: UserId, id: DeviceId, at: number): boolean {
      return (
        db
          .query(
            "UPDATE devices SET proxy_not_before = ? WHERE id = ? AND user_id = ?",
          )
          .run(at, id, userId).changes > 0
      );
    },

    /** One device the user may target: owned by them or shared with them, and not revoked. */
    getAccessible(userId: UserId, id: DeviceId): Device | null {
      const row = db
        .query<DeviceRow, [string, string, string]>(
          `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at, d.policy, d.bot_only,
                  d.created_at, d.revoked_at, d.public_key, d.cert_serial
           FROM devices d
           WHERE d.id = ? AND d.revoked_at IS NULL
             AND (d.user_id = ? OR EXISTS (
               SELECT 1 FROM device_shares s
               WHERE s.device_id = d.id AND s.shared_with_user_id = ?))`,
        )
        .get(id, userId, userId);
      return row ? (hydrate([row])[0] ?? null) : null;
    },

    /** Every device the user may target (see `getAccessible`). */
    listAccessible(userId: UserId): Device[] {
      return hydrate(
        db
          .query<DeviceRow, [string, string]>(
            `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at, d.policy, d.bot_only,
                    d.created_at, d.revoked_at, d.public_key, d.cert_serial
             FROM devices d
             WHERE d.revoked_at IS NULL
               AND (d.user_id = ? OR EXISTS (
                 SELECT 1 FROM device_shares s
                 WHERE s.device_id = d.id AND s.shared_with_user_id = ?))
             ORDER BY d.created_at, d.id`,
          )
          .all(userId, userId),
      );
    },
  };
}

export type DevicesRepo = ReturnType<typeof devicesRepo>;
