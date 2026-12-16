/**
 * Voice dictation preferences, synced through the Hub's `user_ui_preferences` (v129) like
 * the theme: one module-level store, so the composer (which also renders outside a
 * `HubProvider` in tests) reads them without a context. `useHubDictationSync` binds it to the
 * signed-in client once, at the app root.
 */
import type { HubClient } from "@bokybot/client";
import {
  DEFAULT_UI_PREFERENCES,
  type UiPreferences,
  type UiPreferencesPatch,
} from "@bokybot/protocol";
import { useEffect, useSyncExternalStore } from "react";

export type DictationPreferences = Pick<
  UiPreferences,
  | "dictationAutoSend"
  | "dictationLanguage"
  | "dictationVocabulary"
  | "dictationShortcut"
>;

export type DictationPatch = Pick<
  UiPreferencesPatch,
  | "dictationAutoSend"
  | "dictationLanguage"
  | "dictationVocabulary"
  | "dictationShortcut"
>;

type DictationSyncClient = Pick<HubClient, "store"> &
  Partial<Pick<HubClient, "userPreferencesSet">>;

const DEFAULTS: DictationPreferences = Object.freeze({
  dictationAutoSend: DEFAULT_UI_PREFERENCES.dictationAutoSend,
  dictationLanguage: DEFAULT_UI_PREFERENCES.dictationLanguage,
  dictationVocabulary: DEFAULT_UI_PREFERENCES.dictationVocabulary,
  dictationShortcut: DEFAULT_UI_PREFERENCES.dictationShortcut,
});

let current: DictationPreferences = DEFAULTS;
let activeClient: DictationSyncClient | undefined;
const listeners = new Set<() => void>();

function pick(
  prefs: UiPreferences | DictationPreferences,
): DictationPreferences {
  return {
    dictationAutoSend: prefs.dictationAutoSend,
    dictationLanguage: prefs.dictationLanguage,
    dictationVocabulary: prefs.dictationVocabulary,
    dictationShortcut: prefs.dictationShortcut,
  };
}

function same(a: DictationPreferences, b: DictationPreferences): boolean {
  return (
    a.dictationAutoSend === b.dictationAutoSend &&
    a.dictationLanguage === b.dictationLanguage &&
    a.dictationVocabulary === b.dictationVocabulary &&
    a.dictationShortcut === b.dictationShortcut
  );
}

function publish(next: DictationPreferences): void {
  if (same(current, next)) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => current;

/** The signed-in user's dictation preferences (defaults until the Hub answers). */
export function useDictationPreferences(): DictationPreferences {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Read once, outside React. */
export function dictationPreferences(): DictationPreferences {
  return current;
}

/**
 * Changes one or more dictation preferences: applied here at once, then saved to the Hub,
 * which broadcasts them to the user's other devices. A failed save puts the Hub's last known
 * value back and rejects, so the settings card can say so.
 */
export async function saveDictationPreferences(
  patch: DictationPatch,
): Promise<void> {
  const before = current;
  publish({ ...current, ...stripUndefined(patch) });
  const client = activeClient;
  if (!client || typeof client.userPreferencesSet !== "function") return;
  try {
    const res = await client.userPreferencesSet(patch);
    if (activeClient === client) publish(pick(res.preferences));
  } catch (err) {
    const known = client.store?.getState().uiPreferences;
    publish(known ? pick(known) : before);
    throw err;
  }
}

function stripUndefined(patch: DictationPatch): Partial<DictationPreferences> {
  const out: Partial<DictationPreferences> = {};
  for (const [key, value] of Object.entries(patch))
    if (value !== undefined)
      (out as Record<string, unknown>)[key] = value as unknown;
  return out;
}

/**
 * Follows the Hub's canonical preferences (bootstrap, `user.preferences.get/set`, and live
 * `user.preferences.changed` from another device). Mount once at the authenticated root;
 * `useHubThemeSync` already asks the Hub for them when the bootstrap had none.
 */
export function useHubDictationSync(
  client: DictationSyncClient | undefined,
): void {
  useEffect(() => {
    if (!client) {
      activeClient = undefined;
      return;
    }
    activeClient = client;
    const follow = () => {
      const prefs = client.store?.getState().uiPreferences;
      if (prefs) publish(pick(prefs));
    };
    follow();
    const off = client.store?.subscribe(follow);
    return () => {
      off?.();
      if (activeClient === client) activeClient = undefined;
    };
  }, [client]);
}

/** Test helper: back to defaults with no client. */
export function resetDictationPreferencesForTests(
  prefs: Partial<DictationPreferences> = {},
): void {
  activeClient = undefined;
  current = { ...DEFAULTS, ...prefs };
  for (const listener of listeners) listener();
}
