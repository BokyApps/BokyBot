/**
 * Secret Vault items, in SQLite (SV-02): one row of metadata per item, and the values
 * sealed in `vault_entries` under the item's own id (`kind: "vault_item"`), so the handle
 * a bot or a client holds is one `vlt_…` whatever the item's type.
 *
 * Every statement is scoped by `user_id` (INV-03). The row never holds a value: `fields`
 * is the plain part of `VaultItemFields` (service, hosts, env name, sites, capabilities),
 * `bots` who may use the item, and the derived flags (`has_*`, `brand`, `last4`, `rp_id`)
 * are read off the values once, so a list never has to decrypt anything.
 *
 * A read treats `expires_at <= now` as gone: the sweep (every minute) deletes the row and
 * its vault entry, but a late sweep must not make an expired item usable.
 */
import type { Database } from "bun:sqlite";
import { type UserId, VaultItem } from "@bokybot/protocol";
import {
  bit,
  compact,
  json,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "../storage/util.ts";

interface Row {
  id: string;
  user_id: string;
  type: string;
  name: string;
  fields: string;
  bots: string;
  status: string;
  source: string;
  bot_id: string | null;
  has_username: number;
  has_password: number;
  has_totp: number;
  has_note: number;
  rp_id: string | null;
  brand: string | null;
  last4: string | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

/** A row as an item. Throws `StorageError("invalid_data")` if the row doesn't parse. */
const toItem = (r: Row): VaultItem => {
  const stored = readJson(r.fields, "vault item", r.id, "fields");
  const extra =
    stored !== null && typeof stored === "object"
      ? (stored as Record<string, unknown>)
      : {};
  return parseStored(
    VaultItem,
    "vault item",
    r.id,
    compact({
      ...extra,
      id: r.id,
      type: r.type,
      name: r.name,
      bots: readJson(r.bots, "vault item", r.id, "bots"),
      status: r.status,
      source: r.source,
      botId: r.bot_id,
      hasUsername: r.has_username === 1,
      hasPassword: r.has_password === 1,
      hasTotp: r.has_totp === 1,
      hasNote: r.has_note === 1,
      rpId: r.rp_id,
      brand: r.brand,
      last4: r.last4,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastUsedAt: r.last_used_at,
    }),
  );
};

const COLUMNS =
  "id, user_id, type, name, fields, bots, status, source, bot_id, has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at, created_at, updated_at, last_used_at";

/** Not expired: the predicate every read carries, so a late sweep never exposes one. */
const LIVE = "(expires_at IS NULL OR expires_at > ?)";

/** The plain half of the item, as its `fields` JSON. */
const plainFields = (item: VaultItem) =>
  json(
    compact({
      service: item.service,
      hosts: item.hosts,
      envName: item.envName,
      sites: item.sites,
      useFor: item.useFor,
      device: item.device,
      sshItem: item.sshItem,
      sshUsername: item.sshUsername,
      sudoUsesSshPassword: item.sudoUsesSshPassword,
      sshAuth: item.sshAuth,
      publicKey: item.publicKey,
      fingerprint: item.fingerprint,
      keyType: item.keyType,
      hasPassphrase: item.hasPassphrase,
      hasSudoPassword: item.hasSudoPassword,
    }),
  );

export function vaultItemsRepo(db: Database) {
  /** The user's items, newest first, expired ones excluded, revoked ones included. */
  const list = (userId: UserId, at: number, limit: number): VaultItem[] =>
    db
      .query<Row, [string, number, number]>(
        `SELECT ${COLUMNS} FROM vault_items
         WHERE user_id = ? AND ${LIVE}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(userId, at, limit)
      .map(toItem);

  /** Every row of the user's, expired or not (Purge deletes them all). */
  const all = (userId: UserId): VaultItem[] =>
    db
      .query<Row, [string]>(
        `SELECT ${COLUMNS} FROM vault_items WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(userId)
      .map(toItem);

  return {
    list,
    all,

    /** One item, or null for an unknown one, someone else's, or an expired one (alike). */
    get(userId: UserId, id: string, at: number): VaultItem | null {
      const row = db
        .query<Row, [string, string, number]>(
          `SELECT ${COLUMNS} FROM vault_items WHERE id = ? AND user_id = ? AND ${LIVE}`,
        )
        .get(id, userId, at);
      return row ? toItem(row) : null;
    },

    /**
     * One item even when it has expired, for delete/revoke: the sweep is a minute apart,
     * and an expired row must still be deletable (the value is already unusable).
     */
    peek(userId: UserId, id: string): VaultItem | null {
      const row = db
        .query<Row, [string, string]>(
          `SELECT ${COLUMNS} FROM vault_items WHERE id = ? AND user_id = ?`,
        )
        .get(id, userId);
      return row ? toItem(row) : null;
    },

    create(userId: UserId, item: VaultItem): VaultItem {
      const q = parseInput(VaultItem, "vault item", item);
      db.query(
        `INSERT INTO vault_items
           (id, user_id, type, name, fields, bots, status, source, bot_id, has_username,
            has_password, has_totp, has_note, rp_id, brand, last4, expires_at, created_at,
            updated_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        q.id,
        userId,
        q.type,
        q.name,
        plainFields(q),
        json(q.bots),
        q.status,
        q.source,
        q.botId ?? null,
        bit(q.hasUsername ?? false),
        bit(q.hasPassword ?? false),
        bit(q.hasTotp ?? false),
        bit(q.hasNote ?? false),
        q.rpId ?? null,
        q.brand ?? null,
        q.last4 ?? null,
        q.expiresAt ?? null,
        q.createdAt,
        q.updatedAt,
        q.lastUsedAt ?? null,
      );
      return q;
    },

    /** Replaces every mutable column of the item. False if it isn't this user's. */
    update(userId: UserId, item: VaultItem): boolean {
      const q = parseInput(VaultItem, "vault item", item);
      return (
        db
          .query(
            `UPDATE vault_items SET type = ?, name = ?, fields = ?, bots = ?, status = ?,
               source = ?, bot_id = ?, has_username = ?, has_password = ?, has_totp = ?,
               has_note = ?, rp_id = ?, brand = ?, last4 = ?, expires_at = ?, updated_at = ?,
               last_used_at = ?
             WHERE id = ? AND user_id = ?`,
          )
          .run(
            q.type,
            q.name,
            plainFields(q),
            json(q.bots),
            q.status,
            q.source,
            q.botId ?? null,
            bit(q.hasUsername ?? false),
            bit(q.hasPassword ?? false),
            bit(q.hasTotp ?? false),
            bit(q.hasNote ?? false),
            q.rpId ?? null,
            q.brand ?? null,
            q.last4 ?? null,
            q.expiresAt ?? null,
            q.updatedAt,
            jsonOrNull(q.lastUsedAt),
            q.id,
            userId,
          ).changes > 0
      );
    },

    /**
     * Records a use (SV-05): `last_used_at` is the only column a use writes. False when
     * the item is gone or expired, so a use that lost its race is refused like an unknown
     * handle rather than reported as used (the read and this write are not one statement).
     */
    touchUse(userId: UserId, id: string, at: number): boolean {
      return (
        db
          .query(
            `UPDATE vault_items SET last_used_at = ?
             WHERE id = ? AND user_id = ? AND ${LIVE}`,
          )
          .run(at, id, userId, at).changes > 0
      );
    },

    /** Revokes or restores one item. False if it isn't this user's. */
    setStatus(
      userId: UserId,
      id: string,
      status: "active" | "revoked",
      at: number,
    ): boolean {
      return (
        db
          .query(
            "UPDATE vault_items SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?",
          )
          .run(status, at, id, userId).changes > 0
      );
    },

    /** Deletes one row. The caller deletes the vault entry that goes with it. */
    remove(userId: UserId, id: string): boolean {
      return (
        db
          .query("DELETE FROM vault_items WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /** Deletes every row the user has and returns what went, for the vault entries. */
    removeAll(userId: UserId): VaultItem[] {
      const items = all(userId);
      db.query("DELETE FROM vault_items WHERE user_id = ?").run(userId);
      return items;
    },

    /**
     * Every expired item, of every user, oldest expiry first. The sweep groups them by
     * user and announces one `vault.removed` per owner.
     */
    expired(at: number): { userId: UserId; id: string }[] {
      return db
        .query<{ user_id: string; id: string }, [number]>(
          `SELECT user_id, id FROM vault_items
           WHERE expires_at IS NOT NULL AND expires_at <= ?
           ORDER BY expires_at, id`,
        )
        .all(at)
        .map((r) => ({ userId: r.user_id as UserId, id: r.id }));
    },
  };
}

export type VaultItemsRepo = ReturnType<typeof vaultItemsRepo>;
