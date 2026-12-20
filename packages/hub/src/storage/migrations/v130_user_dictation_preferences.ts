import type { Migration } from "./legacy-v0-v99.ts";

export const v130UserDictationPreferences: Migration = {
  version: 130,
  name: "user_dictation_preferences",
  sql: "ALTER TABLE user_ui_preferences\n    ADD COLUMN dictation_auto_send INTEGER NOT NULL DEFAULT 0\n      CHECK (dictation_auto_send IN (0, 1));\n  ALTER TABLE user_ui_preferences\n    ADD COLUMN dictation_language TEXT NOT NULL DEFAULT 'auto'\n      CHECK (dictation_language = 'auto' OR (\n        length(dictation_language) = 2 AND dictation_language GLOB '[a-z][a-z]'\n      ));\n  ALTER TABLE user_ui_preferences\n    ADD COLUMN dictation_vocabulary TEXT NOT NULL DEFAULT ''\n      CHECK (length(dictation_vocabulary) <= 500);\n  ALTER TABLE user_ui_preferences\n    ADD COLUMN dictation_shortcut TEXT NOT NULL DEFAULT 'Ctrl+Shift+Space'\n      CHECK (length(dictation_shortcut) <= 40);",
};
