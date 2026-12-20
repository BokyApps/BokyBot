import type { Migration } from "./legacy-v0-v99.ts";

export const v128UserUiPreferences: Migration = {
  version: 128,
  name: "user_ui_preferences",
  sql: "CREATE TABLE user_ui_preferences (\n    user_id      TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,\n    theme_scheme TEXT NOT NULL DEFAULT 'default' CHECK (theme_scheme IN (\n      'default',\n      'catppuccin',\n      'gruvbox',\n      'tokyo-night',\n      'solarized',\n      'rose-pine',\n      'everforest',\n      'dracula',\n      'nord',\n      'one-dark',\n      'monokai'\n    )),\n    theme_mode   TEXT NOT NULL DEFAULT 'system' CHECK (theme_mode IN ('system', 'light', 'dark')),\n    updated_at   INTEGER NOT NULL\n  ) STRICT;",
};
