import type { Database } from "bun:sqlite";
import {
  DEFAULT_UI_PREFERENCES,
  UiPreferences,
  type UiPreferencesPatch,
  type UserId,
} from "@bokybot/protocol";
import { type Clock, parseStored } from "./util.ts";

interface UiPreferencesRow {
  user_id: string;
  theme_scheme: string;
  theme_mode: string;
  updated_at: number;
}

export interface UiPreferencesSetResult {
  readonly preferences: UiPreferences;
  readonly changed: boolean;
}

/**
 * Per-user UI appearance preferences (`user_ui_preferences`, v128).
 */
export function uiPreferencesRepo(db: Database, now: Clock = Date.now) {
  const selectByUser = db.query<UiPreferencesRow, [string]>(
    `SELECT user_id, theme_scheme, theme_mode, updated_at
     FROM user_ui_preferences
     WHERE user_id = ?`,
  );

  const upsert = db.query<void, [string, string, string, number]>(
    `INSERT INTO user_ui_preferences (user_id, theme_scheme, theme_mode, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       theme_scheme = excluded.theme_scheme,
       theme_mode = excluded.theme_mode,
       updated_at = excluded.updated_at`,
  );

  function get(userId: UserId): UiPreferences {
    const row = selectByUser.get(userId);
    if (!row) return { ...DEFAULT_UI_PREFERENCES };
    return parseStored(UiPreferences, "user ui preferences", row.user_id, {
      themeScheme: row.theme_scheme,
      themeMode: row.theme_mode,
    });
  }

  function set(
    userId: UserId,
    patch: UiPreferencesPatch,
  ): UiPreferencesSetResult {
    return db.transaction(() => {
      const current = get(userId);
      const next: UiPreferences = {
        themeScheme: patch.themeScheme ?? current.themeScheme,
        themeMode: patch.themeMode ?? current.themeMode,
      };
      const changed =
        next.themeScheme !== current.themeScheme ||
        next.themeMode !== current.themeMode;
      if (changed) {
        upsert.run(userId, next.themeScheme, next.themeMode, now());
      }
      return { preferences: next, changed };
    })();
  }

  return { get, set };
}
