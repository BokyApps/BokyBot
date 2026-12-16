import { z } from "zod";
import { hasControlChars } from "./common.ts";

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
 * Voice dictation language hint: `auto` (the provider detects it) or a lower-case
 * ISO-639-1 code such as `en` or `af`, passed to the STT provider as `language`.
 */
export const DictationLanguage = z.union([
  z.literal("auto"),
  z.string().regex(/^[a-z]{2}$/, "a two-letter ISO-639-1 code"),
]);
export type DictationLanguage = z.infer<typeof DictationLanguage>;

/** The longest custom vocabulary (comma-separated terms sent as the STT `prompt`). */
export const DICTATION_VOCABULARY_MAX = 500;

/**
 * Custom vocabulary: comma-separated names and jargon that help the STT model spell
 * them. Plain printable text only; it is sent to the user's own STT provider.
 */
export const DictationVocabulary = z
  .string()
  .max(DICTATION_VOCABULARY_MAX)
  .refine((s) => !hasControlChars(s), "no control characters");
export type DictationVocabulary = z.infer<typeof DictationVocabulary>;

const SHORTCUT_MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"] as const;
const SHORTCUT =
  /^(?:(?:Ctrl|Alt|Shift|Meta)\+){1,4}(?:Space|[A-Z]|[0-9]|F(?:[1-9]|1[0-2]))$/;

/**
 * Desktop dictation shortcut, `Ctrl+Shift+Space` style: one to four distinct modifiers and
 * one key (`Space`, `A`-`Z`, `0`-`9`, `F1`-`F12`). An empty string turns the shortcut off.
 */
export const DictationShortcut = z.union([
  z.literal(""),
  z
    .string()
    .max(40)
    .regex(SHORTCUT, "a shortcut like Ctrl+Shift+Space")
    .refine((s) => {
      const mods = s.split("+").slice(0, -1);
      return (
        new Set(mods).size === mods.length &&
        mods.every((m) => (SHORTCUT_MODIFIERS as readonly string[]).includes(m))
      );
    }, "each modifier at most once"),
]);
export type DictationShortcut = z.infer<typeof DictationShortcut>;

export const DEFAULT_DICTATION_SHORTCUT = "Ctrl+Shift+Space";

/**
 * Per-user UI preferences synced across desktop web, mobile web, and Android WebView:
 * appearance (v128) and voice dictation (v129). The dictation fields default when absent so
 * a payload from before v129 (a cached snapshot, an older Hub) still parses.
 */
export const UiPreferences = z
  .object({
    themeScheme: ThemeScheme,
    themeMode: ThemeMode,
    /** Send the transcript immediately instead of inserting it into the composer. */
    dictationAutoSend: z.boolean().default(false),
    dictationLanguage: DictationLanguage.default("auto"),
    dictationVocabulary: DictationVocabulary.default(""),
    dictationShortcut: DictationShortcut.default(DEFAULT_DICTATION_SHORTCUT),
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
    dictationAutoSend: z.boolean().optional(),
    dictationLanguage: DictationLanguage.optional(),
    dictationVocabulary: DictationVocabulary.optional(),
    dictationShortcut: DictationShortcut.optional(),
  })
  .strict();
export type UiPreferencesPatch = z.infer<typeof UiPreferencesPatch>;

export const DEFAULT_UI_PREFERENCES: Readonly<UiPreferences> = Object.freeze({
  themeScheme: "default",
  themeMode: "system",
  dictationAutoSend: false,
  dictationLanguage: "auto",
  dictationVocabulary: "",
  dictationShortcut: DEFAULT_DICTATION_SHORTCUT,
});

/** Every key of {@link UiPreferences}, for field-by-field comparison and merging. */
export const UI_PREFERENCE_KEYS = Object.freeze(
  Object.keys(DEFAULT_UI_PREFERENCES) as (keyof UiPreferences)[],
);

/** Applies a patch to the current preferences (absent fields keep their value). */
export function mergeUiPreferences(
  current: UiPreferences,
  patch: UiPreferencesPatch,
): UiPreferences {
  const next = { ...current };
  for (const key of UI_PREFERENCE_KEYS) {
    const value = patch[key];
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

/** Whether two preference objects are field-for-field equal. */
export function sameUiPreferences(
  a: UiPreferences | undefined,
  b: UiPreferences | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return UI_PREFERENCE_KEYS.every((key) => a[key] === b[key]);
}

/**
 * Normalizes a comma-separated vocabulary for the STT `prompt`: trimmed terms, duplicates
 * and empties removed, joined with `, `. Returns `""` when there are no terms.
 */
export function dictationPromptFromVocabulary(vocabulary: string): string {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of vocabulary.split(",")) {
    const term = raw.replace(/\s+/g, " ").trim();
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  return terms.join(", ").slice(0, DICTATION_VOCABULARY_MAX);
}
