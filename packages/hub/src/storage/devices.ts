import type { Database } from "bun:sqlite";
import { Device, type DeviceId, type UserId } from "@bokybot/protocol";
import {
  atomically,
  type Bind,
  compact,
  flagBit,
  fromOptBit,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  parseInput,
  parseStored,
  patchEntity,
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

export function devicesRepo(db: Database) {
  const qShares = db.query<
    { device_id: string; shared_with_user_id: string },
    [string]
  >(
    `SELECT device_id, shared_with_user_id FROM device_shares
     WHERE device_id IN (SELECT value FROM json_each(?))
     ORDER BY device_id, shared_with_user_id`,
  );
  const qGet = db.query<DeviceRow, [string, string]>(
    `SELECT id, user_id, name, default_name, kind, info, status, last_seen_at, policy, bot_only, created_at, revoked_at, public_key, cert_serial FROM devices WHERE id = ? AND user_id = ?`,
  );
  const qClearShares = db.query<void, [string, string]>(
    "DELETE FROM device_shares WHERE device_id = ? AND user_id = ?",
  );
  const qInsertShare = db.query<void, [string, string, string]>(
    "INSERT INTO device_shares (user_id, device_id, shared_with_user_id) VALUES (?, ?, ?)",
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO devices
       (id, user_id, created_at, public_key, cert_serial, name, default_name, kind, info, status, last_seen_at, policy, bot_only, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qList = db.query<DeviceRow, [string]>(
    `SELECT id, user_id, name, default_name, kind, info, status, last_seen_at, policy, bot_only, created_at, revoked_at, public_key, cert_serial FROM devices WHERE user_id = ? ORDER BY created_at, id`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE devices SET name = ?, default_name = ?, kind = ?, info = ?, status = ?, last_seen_at = ?,
       policy = ?, bot_only = ?, revoked_at = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM devices WHERE id = ? AND user_id = ?",
  );
  const qDeleteDeviceMem = db.query<void, [string, string]>(
    "DELETE FROM memories WHERE user_id = ? AND scope = 'device' AND device_id = ?",
  );
  const qAuthRecord = db.query<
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
  );
  const qRevokeProxy = db.query<void, [number, string, string]>(
    "UPDATE devices SET proxy_not_before = ? WHERE id = ? AND user_id = ?",
  );
  const qGetAccessible = db.query<DeviceRow, [string, string, string]>(
    `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at, d.policy, d.bot_only, d.created_at, d.revoked_at, d.public_key, d.cert_serial FROM devices d
     WHERE d.id = ? AND d.revoked_at IS NULL
       AND (d.user_id = ? OR EXISTS (
         SELECT 1 FROM device_shares s WHERE s.device_id = d.id AND s.shared_with_user_id = ?))`,
  );
  const qListAccessible = db.query<DeviceRow, [string, string]>(
    `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at, d.policy, d.bot_only, d.created_at, d.revoked_at, d.public_key, d.cert_serial FROM devices d
     WHERE d.revoked_at IS NULL
       AND (d.user_id = ? OR EXISTS (
         SELECT 1 FROM device_shares s WHERE s.device_id = d.id AND s.shared_with_user_id = ?))
     ORDER BY d.created_at, d.id`,
  );

  const hydrate = (rows: DeviceRow[]): Device[] => {
    if (rows.length === 0) return [];
    const byDevice = new Map<string, string[]>();
    for (const s of qShares.all(json(rows.map((r) => r.id)))) {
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
          botOnly: fromOptBit(r.bot_only),
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
          publicKey: r.public_key,
          certSerial: r.cert_serial,
        }),
      ),
    );
  };

  const get = (userId: UserId, id: DeviceId): Device | null => {
    const row = qGet.get(id, userId);
    return row ? (hydrate([row])[0] ?? null) : null;
  };

  const writeShares = (
    owner: string,
    deviceId: string,
    sharedWith: readonly string[],
  ): UserId[] => {
    qClearShares.run(deviceId, owner);
    const unique = [...new Set(sharedWith)].sort() as UserId[];
    for (const other of unique) {
      qInsertShare.run(owner, deviceId, other);
    }
    return unique;
  };

  const mutableArgs = (d: Device): Bind[] => [
    d.name,
    d.defaultName ?? null,
    d.kind,
    jsonOrNull(d.info),
    d.status,
    d.lastSeenAt ?? null,
    json(d.policy),
    flagBit(d.botOnly),
    d.revokedAt ?? null,
  ];

  return {
    create(userId: UserId, input: NewDevice): Device {
      const d = parseInput(Device, "device", { ...input, userId });
      let sharedWith: UserId[] = [];
      atomically(db, () => {
        qInsert.run(
          d.id,
          d.userId,
          d.createdAt,
          d.publicKey ?? null,
          d.certSerial ?? null,
          ...mutableArgs(d),
        );
        sharedWith = writeShares(d.userId, d.id, d.sharedWith);
      });
      return compact({
        ...d,
        botOnly: d.botOnly === true ? true : undefined,
        sharedWith,
      }) as Device;
    },

    get,

    list(userId: UserId): Device[] {
      return hydrate(qList.all(userId));
    },

    update(userId: UserId, id: DeviceId, patch: DevicePatch): Device | null {
      return atomically(db, () => {
        const next = patchEntity(
          "device",
          Device,
          get(userId, id),
          patch,
          MUTABLE,
        );
        if (!next) return null;
        qUpdate.run(...mutableArgs(next), id, userId);
        const sharedWith = writeShares(userId, id, next.sharedWith);
        return compact({
          ...next,
          botOnly: next.botOnly === true ? true : undefined,
          sharedWith,
        }) as Device;
      });
    },

    delete(userId: UserId, id: DeviceId): boolean {
      return atomically(db, () => {
        const deleted = qDelete.run(id, userId).changes > 0;
        if (deleted) qDeleteDeviceMem.run(userId, id);
        return deleted;
      });
    },

    authRecord(id: DeviceId): {
      userId: UserId;
      name: string;
      publicKey: string | null;
      revoked: boolean;
      proxyNotBefore: number | null;
    } | null {
      const row = qAuthRecord.get(id);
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

    revokeProxyTokens(userId: UserId, id: DeviceId, at: number): boolean {
      return qRevokeProxy.run(at, id, userId).changes > 0;
    },

    getAccessible(userId: UserId, id: DeviceId): Device | null {
      const row = qGetAccessible.get(id, userId, userId);
      return row ? (hydrate([row])[0] ?? null) : null;
    },

    listAccessible(userId: UserId): Device[] {
      return hydrate(qListAccessible.all(userId, userId));
    },
  };
}

export type DevicesRepo = ReturnType<typeof devicesRepo>;
