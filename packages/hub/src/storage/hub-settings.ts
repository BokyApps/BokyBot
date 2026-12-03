import type { Database } from "bun:sqlite";
import type { HubSettingKey, HubSettings } from "@bokybot/protocol";

/**
 * DF-65: the owner's feature switches and `runtimeSandbox`, one row per changed key. No row
 * is the default: every feature off (the scope cut), the runtime sandbox on, so a fresh Hub
 * starts as safe as it was before the switch existed.
 */
export function hubSettingsRepo(db: Database) {
  const stored = (key: HubSettingKey): boolean | undefined => {
    const row = db
      .query<{ value: number }, [string]>(
        "SELECT value FROM hub_settings WHERE key = ?",
      )
      .get(key);
    return row ? row.value === 1 : undefined;
  };
  const get = (key: HubSettingKey): boolean =>
    stored(key) ?? key === "runtimeSandbox";
  return {
    get,
    set(key: HubSettingKey, value: boolean) {
      db.query(
        `INSERT INTO hub_settings (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(key, value ? 1 : 0);
    },
    all(): HubSettings {
      return {
        features: {
          sharing: get("sharing"),
          routines: get("routines"),
          projects: get("projects"),
          devices: get("devices"),
        },
        runtimeSandbox: get("runtimeSandbox"),
      };
    },
  };
}

export type HubSettingsRepo = ReturnType<typeof hubSettingsRepo>;
