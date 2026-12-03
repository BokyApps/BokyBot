import type { Database } from "bun:sqlite";
import { RuntimeConfigKey, Timestamp, UserId } from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import { type Clock, parseInput, readJson } from "./util.ts";

export interface StoredConfigSetting {
  key: RuntimeConfigKey;
  value: unknown;
  updatedAt: number;
  updatedBy: UserId;
}

interface ConfigSettingRow {
  key: string;
  value: string;
  updated_at: number;
  updated_by: string;
}

const MAX_SETTING_JSON_CHARS = 32_768;

/**
 * RF-14: typed storage repository for Layer 2 runtime policy config (`hub_config_settings`).
 *
 * Only `RuntimeConfigKey` values may be stored here; bootstrap/secret/network-trust keys
 * are refused here, by the SQLite CHECK constraint, and again by `resolveConfig()`.
 */
export function hubConfigSettingsRepo(db: Database, now: Clock = Date.now) {
  const toRecord = (row: ConfigSettingRow): StoredConfigSetting => {
    const key = RuntimeConfigKey.safeParse(row.key);
    if (!key.success) {
      throw new StorageError(
        "invalid_data",
        `hub_config_settings contains disallowed key "${row.key}"`,
      );
    }
    const updatedBy = UserId.safeParse(row.updated_by);
    if (!updatedBy.success) {
      throw new StorageError(
        "invalid_data",
        `hub_config_settings.updated_by for "${row.key}" is invalid`,
      );
    }
    return {
      key: key.data,
      value: readJson(row.value, "hub_config_settings", row.key, "value"),
      updatedAt: row.updated_at,
      updatedBy: updatedBy.data,
    };
  };

  return {
    get(key: RuntimeConfigKey): StoredConfigSetting | null {
      const parsedKey = parseInput(
        RuntimeConfigKey,
        "hubConfigSettings.key",
        key,
      );
      const row = db
        .query<ConfigSettingRow, [string]>(
          "SELECT key, value, updated_at, updated_by FROM hub_config_settings WHERE key = ?",
        )
        .get(parsedKey);
      return row ? toRecord(row) : null;
    },

    list(): StoredConfigSetting[] {
      const rows = db
        .query<ConfigSettingRow, []>(
          "SELECT key, value, updated_at, updated_by FROM hub_config_settings ORDER BY key",
        )
        .all();
      return rows.map(toRecord);
    },

    /** Returns every stored runtime override as a plain key -> parsed value map. */
    all(): Record<string, unknown> {
      const rows = db
        .query<{ key: string; value: string }, []>(
          "SELECT key, value FROM hub_config_settings ORDER BY key",
        )
        .all();
      const out: Record<string, unknown> = {};
      for (const row of rows) {
        out[row.key] = readJson(
          row.value,
          "hub_config_settings",
          row.key,
          "value",
        );
      }
      return out;
    },

    set(
      key: RuntimeConfigKey,
      value: unknown,
      updatedBy: UserId,
      updatedAt: number = now(),
    ): void {
      const parsedKey = parseInput(
        RuntimeConfigKey,
        "hubConfigSettings.key",
        key,
      );
      const parsedUser = parseInput(
        UserId,
        "hubConfigSettings.updatedBy",
        updatedBy,
      );
      const parsedAt = parseInput(
        Timestamp,
        "hubConfigSettings.updatedAt",
        updatedAt,
      );
      const encoded = JSON.stringify(value);
      if (encoded === undefined || encoded.length > MAX_SETTING_JSON_CHARS) {
        throw new StorageError(
          "invalid_input",
          `hubConfigSettings.${parsedKey}: value must serialize to valid JSON within ${MAX_SETTING_JSON_CHARS} bytes`,
        );
      }
      db.query(
        `INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(parsedKey, encoded, parsedAt, parsedUser);
    },

    delete(key: RuntimeConfigKey): boolean {
      const parsedKey = parseInput(
        RuntimeConfigKey,
        "hubConfigSettings.key",
        key,
      );
      return (
        db.query("DELETE FROM hub_config_settings WHERE key = ?").run(parsedKey)
          .changes > 0
      );
    },
  };
}

export type HubConfigSettingsRepo = ReturnType<typeof hubConfigSettingsRepo>;
