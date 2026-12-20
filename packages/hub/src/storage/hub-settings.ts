import type { Database } from "bun:sqlite";
import type { HubSettingKey, HubSettings } from "@bokybot/protocol";

export function hubSettingsRepo(db: Database) {
  const qGet = db.query<{ value: number }, [string]>(
    "SELECT value FROM hub_settings WHERE key = ?",
  );
  const qSet = db.query<void, [string, number]>(
    "INSERT INTO hub_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  );
  const get = (key: HubSettingKey): boolean => {
    const row = qGet.get(key);
    return row ? row.value === 1 : key !== "sharing";
  };
  return {
    get,
    set(key: HubSettingKey, value: boolean) {
      qSet.run(key, value ? 1 : 0);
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
