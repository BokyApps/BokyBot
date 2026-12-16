import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Per-user UI appearance preferences (color scheme + light/dark/system mode), synced
 * canonically across desktop web, mobile web, and Android WebView sessions.
 */
export const v128UserUiPreferences: Migration = {
  version: 128,
  name: "user_ui_preferences",
  sql: `CREATE TABLE user_ui_preferences (
    user_id      TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    theme_scheme TEXT NOT NULL DEFAULT 'default' CHECK (theme_scheme IN (
      'default',
      'catppuccin',
      'gruvbox',
      'tokyo-night',
      'solarized',
      'rose-pine',
      'everforest',
      'dracula',
      'nord',
      'one-dark',
      'monokai'
    )),
    theme_mode   TEXT NOT NULL DEFAULT 'system' CHECK (theme_mode IN ('system', 'light', 'dark')),
    updated_at   INTEGER NOT NULL
  ) STRICT;`,
};
