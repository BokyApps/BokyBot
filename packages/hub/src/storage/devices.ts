import type { Database } from "bun:sqlite";
import {
  Device,
  type DeviceId,
  DeviceShare,
  type DeviceShareAccess,
  type DeviceShareId,
  type DeviceShareLevel,
  type DeviceShareScope,
  newId,
  type UserId,
} from "@bokybot/protocol";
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

interface DeviceShareRow {
  id: string;
  user_id: string;
  device_id: string;
  shared_with_user_id: string;
  level: string;
  scope: string;
  allowed_folders: string | null;
  created_at: number;
  updated_at: number;
}

interface AccessibleDeviceRow extends DeviceRow {
  share_owner_name: string | null;
  share_level: string | null;
  share_scope: string | null;
  share_allowed_folders: string | null;
}

export interface DeviceShareUpsertInput {
  deviceId: DeviceId;
  recipientUserId: UserId;
  level: DeviceShareLevel;
  scope: DeviceShareScope;
  allowedFolders: string[] | null;
  at: number;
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

const SHARE_ENTITY = "device share";

export function devicesRepo(db: Database) {
  const fromShareRow = (r: DeviceShareRow): DeviceShare =>
    parseStored(DeviceShare, SHARE_ENTITY, r.id, {
      id: r.id,
      deviceId: r.device_id,
      ownerUserId: r.user_id,
      recipientUserId: r.shared_with_user_id,
      level: r.level,
      scope: r.scope,
      allowedFolders:
        r.allowed_folders === null
          ? null
          : readJson(r.allowed_folders, SHARE_ENTITY, r.id, "allowed_folders"),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });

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
  const qListSharesByOwner = db.query<DeviceShareRow, [string]>(
    `SELECT id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at
       FROM device_shares
      WHERE user_id = ?
      ORDER BY device_id, created_at, id`,
  );
  const qListSharesByDevice = db.query<DeviceShareRow, [string, string]>(
    `SELECT id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at
       FROM device_shares
      WHERE user_id = ? AND device_id = ?
      ORDER BY created_at, id`,
  );
  const qGetShareById = db.query<DeviceShareRow, [string, string]>(
    `SELECT id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at
       FROM device_shares
      WHERE id = ? AND user_id = ?`,
  );
  const qFindShare = db.query<DeviceShareRow, [string, string, string]>(
    `SELECT id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at
       FROM device_shares
      WHERE device_id = ? AND user_id = ? AND shared_with_user_id = ?`,
  );
  const qActiveShare = db.query<
    DeviceShareRow & { owner_name: string },
    [string, string]
  >(
    `SELECT s.id, s.user_id, s.device_id, s.shared_with_user_id, s.level, s.scope,
            s.allowed_folders, s.created_at, s.updated_at, o.display_name AS owner_name
       FROM device_shares s
       JOIN devices d ON d.id = s.device_id AND d.user_id = s.user_id AND d.revoked_at IS NULL
       JOIN users o ON o.id = s.user_id AND o.disabled = 0
       JOIN users c ON c.id = s.shared_with_user_id AND c.disabled = 0
      WHERE s.device_id = ? AND s.shared_with_user_id = ?`,
  );
  const qInsertShareRow = db.query<void, Bind[]>(
    `INSERT INTO device_shares
       (id, user_id, device_id, shared_with_user_id, level, scope, allowed_folders, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qUpdateShareRow = db.query<void, Bind[]>(
    `UPDATE device_shares
        SET level = ?, scope = ?, allowed_folders = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`,
  );
  const qDeleteShareById = db.query<void, [string, string]>(
    "DELETE FROM device_shares WHERE id = ? AND user_id = ?",
  );
  const qDeleteShareRecipient = db.query<void, [string, string, string]>(
    "DELETE FROM device_shares WHERE device_id = ? AND user_id = ? AND shared_with_user_id = ?",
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
  const qGetAccessible = db.query<
    AccessibleDeviceRow,
    [string, string, string]
  >(
    `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at,
            d.policy, d.bot_only, d.created_at, d.revoked_at, d.public_key, d.cert_serial,
            o.display_name AS share_owner_name,
            s.level AS share_level,
            s.scope AS share_scope,
            s.allowed_folders AS share_allowed_folders
       FROM devices d
       LEFT JOIN device_shares s
         ON s.device_id = d.id AND s.user_id = d.user_id AND s.shared_with_user_id = ?
       LEFT JOIN users o
         ON o.id = d.user_id
       LEFT JOIN users c
         ON c.id = s.shared_with_user_id
      WHERE d.id = ? AND d.revoked_at IS NULL
        AND (
          d.user_id = ?
          OR (s.id IS NOT NULL AND o.disabled = 0 AND c.disabled = 0)
        )`,
  );
  const qListAccessible = db.query<AccessibleDeviceRow, [string, string]>(
    `SELECT d.id, d.user_id, d.name, d.default_name, d.kind, d.info, d.status, d.last_seen_at,
            d.policy, d.bot_only, d.created_at, d.revoked_at, d.public_key, d.cert_serial,
            o.display_name AS share_owner_name,
            s.level AS share_level,
            s.scope AS share_scope,
            s.allowed_folders AS share_allowed_folders
       FROM devices d
       LEFT JOIN device_shares s
         ON s.device_id = d.id AND s.user_id = d.user_id AND s.shared_with_user_id = ?
       LEFT JOIN users o
         ON o.id = d.user_id
       LEFT JOIN users c
         ON c.id = s.shared_with_user_id
      WHERE d.revoked_at IS NULL
        AND (
          d.user_id = ?
          OR (s.id IS NOT NULL AND o.disabled = 0 AND c.disabled = 0)
        )
      ORDER BY d.created_at, d.id`,
  );

  const buildSharedAccess = (
    ownerName: string,
    level: string,
    scope: string,
    allowedFoldersJson: string | null,
    id: string,
  ): DeviceShareAccess => {
    const folders =
      scope === "folders" && allowedFoldersJson !== null
        ? (readJson(
            allowedFoldersJson,
            SHARE_ENTITY,
            id,
            "allowed_folders",
          ) as string[])
        : undefined;
    return {
      ownerName,
      level: level as DeviceShareLevel,
      scope: scope as DeviceShareScope,
      ...(folders ? { allowedFolders: folders } : {}),
    };
  };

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

  const hydrateAccessible = (
    viewerId: UserId,
    rows: AccessibleDeviceRow[],
  ): Device[] => {
    if (rows.length === 0) return [];
    const ownedIds = rows
      .filter((r) => r.user_id === viewerId)
      .map((r) => r.id);
    const byDevice = new Map<string, string[]>();
    if (ownedIds.length > 0) {
      for (const s of qShares.all(json(ownedIds))) {
        const list = byDevice.get(s.device_id);
        if (list) list.push(s.shared_with_user_id);
        else byDevice.set(s.device_id, [s.shared_with_user_id]);
      }
    }
    return rows.map((r) => {
      const isOwner = r.user_id === viewerId;
      const sharedAccess =
        !isOwner && r.share_level && r.share_scope
          ? buildSharedAccess(
              r.share_owner_name ?? "Owner",
              r.share_level,
              r.share_scope,
              r.share_allowed_folders,
              r.id,
            )
          : undefined;
      return parseStored(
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
          sharedWith: isOwner ? (byDevice.get(r.id) ?? []) : [],
          sharedAccess,
          policy: readJson(r.policy, "device", r.id, "policy"),
          botOnly: fromOptBit(r.bot_only),
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
          publicKey: r.public_key,
          certSerial: r.cert_serial,
        }),
      );
    });
  };

  const get = (userId: UserId, id: DeviceId): Device | null => {
    const row = qGet.get(id, userId);
    return row ? (hydrate([row])[0] ?? null) : null;
  };

  const syncLegacySharedWith = (
    owner: string,
    deviceId: string,
    sharedWith: readonly string[],
  ): UserId[] => {
    const unique = [...new Set(sharedWith)].sort() as UserId[];
    const keep = new Set<string>(unique);
    const existing = qListSharesByDevice.all(owner, deviceId);
    const existingRecipients = new Set<string>();
    for (const row of existing) {
      if (!keep.has(row.shared_with_user_id)) {
        qDeleteShareById.run(row.id, owner);
      } else {
        existingRecipients.add(row.shared_with_user_id);
      }
    }
    const ts = Date.now();
    for (const other of unique) {
      if (existingRecipients.has(other)) continue;
      qInsertShareRow.run(
        newId("deviceShare"),
        owner,
        deviceId,
        other,
        "read_only",
        "whole",
        null,
        ts,
        ts,
      );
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

  const getShare = (
    deviceId: DeviceId,
    recipientUserId: UserId,
  ): DeviceShare | null => {
    const row = qActiveShare.get(deviceId, recipientUserId);
    return row ? fromShareRow(row) : null;
  };

  const viewFor = (viewerId: UserId, device: Device): Device => {
    if (viewerId === device.userId) {
      if (device.sharedAccess === undefined) return device;
      const { sharedAccess: _s, ...owned } = device;
      return owned;
    }
    const row = qActiveShare.get(device.id, viewerId);
    if (!row) {
      const { sharedAccess: _s, ...stripped } = device;
      return { ...stripped, sharedWith: [] };
    }
    return {
      ...device,
      sharedWith: [],
      sharedAccess: buildSharedAccess(
        row.owner_name,
        row.level,
        row.scope,
        row.allowed_folders,
        row.id,
      ),
    };
  };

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
        sharedWith = syncLegacySharedWith(d.userId, d.id, d.sharedWith);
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
        const sharedWith =
          patch.sharedWith !== undefined
            ? syncLegacySharedWith(userId, id, next.sharedWith)
            : next.sharedWith;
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
      const row = qGetAccessible.get(userId, id, userId);
      return row ? (hydrateAccessible(userId, [row])[0] ?? null) : null;
    },

    listAccessible(userId: UserId): Device[] {
      return hydrateAccessible(userId, qListAccessible.all(userId, userId));
    },

    /** Returns the active device-share grant for `(deviceId, recipientUserId)`, or null. */
    getShare,

    /** Shapes `device` for `viewerId`: owner keeps `sharedWith`; recipient gets `sharedAccess` only. */
    viewFor,

    /** Lists all shares owned by `ownerUserId`, optionally filtered to one device. */
    listShares(ownerUserId: UserId, deviceId?: DeviceId): DeviceShare[] {
      const rows =
        deviceId !== undefined
          ? qListSharesByDevice.all(ownerUserId, deviceId)
          : qListSharesByOwner.all(ownerUserId);
      return rows.map(fromShareRow);
    },

    getShareById(
      ownerUserId: UserId,
      shareId: DeviceShareId,
    ): DeviceShare | null {
      const row = qGetShareById.get(shareId, ownerUserId);
      return row ? fromShareRow(row) : null;
    },

    upsertShare(
      ownerUserId: UserId,
      input: DeviceShareUpsertInput,
    ): DeviceShare {
      return atomically(db, () => {
        const before = qFindShare.get(
          input.deviceId,
          ownerUserId,
          input.recipientUserId,
        );
        const share = parseInput(DeviceShare, SHARE_ENTITY, {
          id: before?.id ?? newId("deviceShare"),
          deviceId: input.deviceId,
          ownerUserId,
          recipientUserId: input.recipientUserId,
          level: input.level,
          scope: input.scope,
          allowedFolders:
            input.scope === "folders" ? input.allowedFolders : null,
          createdAt: before?.created_at ?? input.at,
          updatedAt: input.at,
        });
        const foldersJson =
          share.allowedFolders !== null ? json(share.allowedFolders) : null;
        if (before) {
          qUpdateShareRow.run(
            share.level,
            share.scope,
            foldersJson,
            share.updatedAt,
            share.id,
            ownerUserId,
          );
        } else {
          qInsertShareRow.run(
            share.id,
            ownerUserId,
            share.deviceId,
            share.recipientUserId,
            share.level,
            share.scope,
            foldersJson,
            share.createdAt,
            share.updatedAt,
          );
        }
        return share;
      });
    },

    removeShare(
      ownerUserId: UserId,
      shareId: DeviceShareId,
    ): DeviceShare | null {
      return atomically(db, () => {
        const row = qGetShareById.get(shareId, ownerUserId);
        if (!row) return null;
        const deleted = qDeleteShareById.run(shareId, ownerUserId).changes > 0;
        return deleted ? fromShareRow(row) : null;
      });
    },

    removeShareForRecipient(
      ownerUserId: UserId,
      deviceId: DeviceId,
      recipientUserId: UserId,
    ): DeviceShare | null {
      return atomically(db, () => {
        const row = qFindShare.get(deviceId, ownerUserId, recipientUserId);
        if (!row) return null;
        const deleted =
          qDeleteShareRecipient.run(deviceId, ownerUserId, recipientUserId)
            .changes > 0;
        return deleted ? fromShareRow(row) : null;
      });
    },
  };
}

export type DevicesRepo = ReturnType<typeof devicesRepo>;
