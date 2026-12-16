import type { Database } from "bun:sqlite";
import {
  DEFAULT_UI_PREFERENCES,
  mergeUiPreferences,
  sameUiPreferences,
  UiPreferences,
  type UiPreferencesPatch,
  type UserId,
} from "@bokybot/protocol";
import { type Clock, parseStored } from "./util.ts";

interface UiPreferencesRow {
  user_id: string;
  theme_scheme: string;
  theme_mode: string;
  dictation_auto_send: number;
  dictation_language: string;
  dictation_vocabulary: string;
  dictation_shortcut: string;
  updated_at: number;
}

export interface UiPreferencesSetResult {
  readonly preferences: UiPreferences;
  readonly changed: boolean;
}

/**
 * Per-user UI preferences (`user_ui_preferences`): appearance (v128) and voice dictation
 * (v129).
 */
export function uiPreferencesRepo(db: Database, now: Clock = Date.now) {
  const selectByUser = db.query<UiPreferencesRow, [string]>(
    `SELECT user_id, theme_scheme, theme_mode, dictation_auto_send, dictation_language,
            dictation_vocabulary, dictation_shortcut, updated_at
     FROM user_ui_preferences
     WHERE user_id = ?`,
  );

  const upsert = db.query<
    void,
    [string, string, string, number, string, string, string, number]
  >(
    `INSERT INTO user_ui_preferences (
       user_id, theme_scheme, theme_mode, dictation_auto_send, dictation_language,
       dictation_vocabulary, dictation_shortcut, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       theme_scheme = excluded.theme_scheme,
       theme_mode = excluded.theme_mode,
       dictation_auto_send = excluded.dictation_auto_send,
       dictation_language = excluded.dictation_language,
       dictation_vocabulary = excluded.dictation_vocabulary,
       dictation_shortcut = excluded.dictation_shortcut,
       updated_at = excluded.updated_at`,
  );

  function get(userId: UserId): UiPreferences {
    const row = selectByUser.get(userId);
    if (!row) return { ...DEFAULT_UI_PREFERENCES };
    return parseStored(UiPreferences, "user ui preferences", row.user_id, {
      themeScheme: row.theme_scheme,
      themeMode: row.theme_mode,
      dictationAutoSend: row.dictation_auto_send === 1,
      dictationLanguage: row.dictation_language,
      dictationVocabulary: row.dictation_vocabulary,
      dictationShortcut: row.dictation_shortcut,
    });
  }

  function set(
    userId: UserId,
    patch: UiPreferencesPatch,
  ): UiPreferencesSetResult {
    return db.transaction(() => {
      const current = get(userId);
      const next = mergeUiPreferences(current, patch);
      const changed = !sameUiPreferences(next, current);
      if (changed) {
        upsert.run(
          userId,
          next.themeScheme,
          next.themeMode,
          next.dictationAutoSend ? 1 : 0,
          next.dictationLanguage,
          next.dictationVocabulary,
          next.dictationShortcut,
          now(),
        );
      }
      return { preferences: next, changed };
    })();
  }

  return { get, set };
}
