import { z } from "zod";

/**
 * Closed enum of BokyBot's 11 color schemes (BokyBot Default + 10 GNU/Linux themes).
 */
export const THEME_SCHEMES = [
  "default",
  "catppuccin",
  "gruvbox",
  "tokyo-night",
  "solarized",
  "rose-pine",
  "everforest",
  "dracula",
  "nord",
  "one-dark",
  "monokai",
] as const;

export const ThemeScheme = z.enum(THEME_SCHEMES);
export type ThemeScheme = z.infer<typeof ThemeScheme>;

export const THEME_MODES = ["system", "light", "dark"] as const;

export const ThemeMode = z.enum(THEME_MODES);
export type ThemeMode = z.infer<typeof ThemeMode>;

/**
 * Per-user UI appearance preferences synced across desktop web, mobile web, and Android WebView.
 */
export const UiPreferences = z
  .object({
    themeScheme: ThemeScheme,
    themeMode: ThemeMode,
  })
  .strict();
export type UiPreferences = z.infer<typeof UiPreferences>;

/**
 * Partial update payload for `user.preferences.set`.
 */
export const UiPreferencesPatch = z
  .object({
    themeScheme: ThemeScheme.optional(),
    themeMode: ThemeMode.optional(),
  })
  .strict();
export type UiPreferencesPatch = z.infer<typeof UiPreferencesPatch>;

export const DEFAULT_UI_PREFERENCES: Readonly<UiPreferences> = Object.freeze({
  themeScheme: "default",
  themeMode: "system",
});
