import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Voice dictation preferences on `user_ui_preferences` (v128), synced across desktop web,
 * mobile web, and Android WebView. Additive columns with defaults: every existing row reads
 * as "insert into the composer, auto-detect the language, no vocabulary, Ctrl+Shift+Space".
 * The CHECKs mirror the protocol's schema so a hand-edited row cannot break a read.
 */
export const v129UserDictationPreferences: Migration = {
  version: 129,
  name: "user_dictation_preferences",
  sql: `ALTER TABLE user_ui_preferences
    ADD COLUMN dictation_auto_send INTEGER NOT NULL DEFAULT 0
      CHECK (dictation_auto_send IN (0, 1));
  ALTER TABLE user_ui_preferences
    ADD COLUMN dictation_language TEXT NOT NULL DEFAULT 'auto'
      CHECK (dictation_language = 'auto' OR (
        length(dictation_language) = 2 AND dictation_language GLOB '[a-z][a-z]'
      ));
  ALTER TABLE user_ui_preferences
    ADD COLUMN dictation_vocabulary TEXT NOT NULL DEFAULT ''
      CHECK (length(dictation_vocabulary) <= 500);
  ALTER TABLE user_ui_preferences
    ADD COLUMN dictation_shortcut TEXT NOT NULL DEFAULT 'Ctrl+Shift+Space'
      CHECK (length(dictation_shortcut) <= 40);`,
};
