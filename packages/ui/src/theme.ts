import type { HubClient } from "@bokybot/client";
import type { UiPreferences } from "@bokybot/protocol";
import { useEffect, useSyncExternalStore } from "react";
import {
  isThemeMode,
  isThemeSchemeId,
  type ResolvedTheme,
  resolveTheme,
  type ThemeMode,
  type ThemeSchemeId,
} from "./themes/catalog.ts";

export type Theme = ThemeMode;
export type { ResolvedTheme, ThemeMode, ThemeSchemeId };

const MODE_KEY = "boky.theme";
const SCHEME_KEY = "boky.scheme";
const SAVE_DEBOUNCE_MS = 150;

interface ThemeSnapshot {
  readonly scheme: ThemeSchemeId;
  readonly mode: ThemeMode;
  readonly prefersDark: boolean;
  readonly resolved: ResolvedTheme;
}

type ThemeSyncClient = Pick<HubClient, "store"> &
  Partial<
    Pick<
      HubClient,
      | "connection"
      | "subscribeConnection"
      | "userPreferencesGet"
      | "userPreferencesSet"
    >
  >;

function readPrefersDark(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  } catch {
    return false;
  }
}

function loadMode(): ThemeMode {
  try {
    const v = window.localStorage.getItem(MODE_KEY);
    if (isThemeMode(v)) return v;
  } catch {
    // storage unavailable: fall back to the OS setting
  }
  return "system";
}

function loadScheme(): ThemeSchemeId {
  try {
    const v = window.localStorage.getItem(SCHEME_KEY);
    if (isThemeSchemeId(v)) return v;
  } catch {
    // storage unavailable: fall back to BokyBot Default
  }
  return "default";
}

function saveLocal(scheme: ThemeSchemeId, mode: ThemeMode): void {
  try {
    if (scheme === "default") window.localStorage.removeItem(SCHEME_KEY);
    else window.localStorage.setItem(SCHEME_KEY, scheme);
    if (mode === "system") window.localStorage.removeItem(MODE_KEY);
    else window.localStorage.setItem(MODE_KEY, mode);
  } catch {
    // storage unavailable
  }
}

function updateThemeColorMeta(bgHex: string): void {
  if (typeof document === "undefined" || !document.head) return;
  const metas = document.head.querySelectorAll('meta[name="theme-color"]');
  for (let i = 1; i < metas.length; i += 1) {
    metas[i]?.remove();
  }
  const existing = metas[0];
  const meta = existing ?? document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.removeAttribute("media");
  meta.setAttribute("content", bgHex);
  if (!existing) document.head.appendChild(meta);
}

interface AndroidNativeThemeBridge {
  postMessage?: (message: string) => void;
}

let lastPostedAndroidPayload = "";

function notifyAndroidBridge(resolved: ResolvedTheme): void {
  if (typeof window === "undefined") return;
  try {
    const native = (
      window as unknown as { BokyAndroid?: AndroidNativeThemeBridge }
    ).BokyAndroid;
    if (typeof native?.postMessage !== "function") return;
    const payload = JSON.stringify({
      type: "theme.changed",
      bg: resolved.tokens.bg,
      surface: resolved.tokens.surface,
      isDark: resolved.isDark,
    });
    if (payload === lastPostedAndroidPayload) return;
    lastPostedAndroidPayload = payload;
    native.postMessage(payload);
  } catch {
    // Bridge unavailable or threw: never break web theme switching.
  }
}

function applyToDom(
  scheme: ThemeSchemeId,
  mode: ThemeMode,
  prefersDark: boolean,
): ResolvedTheme {
  const resolved = resolveTheme(scheme, mode, prefersDark);
  if (typeof document !== "undefined") {
    const el = document.documentElement;
    if (scheme === "default") el.removeAttribute("data-scheme");
    else el.setAttribute("data-scheme", scheme);
    if (mode === "system") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", mode);
    updateThemeColorMeta(resolved.tokens.bg);
  }
  notifyAndroidBridge(resolved);
  return resolved;
}

function makeSnapshot(
  scheme: ThemeSchemeId,
  mode: ThemeMode,
  prefersDark: boolean,
): ThemeSnapshot {
  return {
    scheme,
    mode,
    prefersDark,
    resolved: resolveTheme(scheme, mode, prefersDark),
  };
}

let current: ThemeSnapshot = makeSnapshot(
  loadScheme(),
  loadMode(),
  readPrefersDark(),
);
const listeners = new Set<() => void>();
let activeClient: ThemeSyncClient | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let localMutationSeq = 0;
let pendingLocalSeq = 0;
let mediaListenerAttached = false;

function notifyListeners(): void {
  for (const fn of [...listeners]) fn();
}

function ensureMediaListener(): void {
  if (mediaListenerAttached) return;
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return;
  }
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches === current.prefersDark) return;
      current = makeSnapshot(current.scheme, current.mode, e.matches);
      applyToDom(current.scheme, current.mode, current.prefersDark);
      notifyListeners();
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      mediaListenerAttached = true;
    }
  } catch {
    // ignore environments without matchMedia event listeners
  }
}

function clearPendingHubSave(): void {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  localMutationSeq += 1;
  pendingLocalSeq = 0;
}

function scheduleHubSave(
  scheme: ThemeSchemeId,
  mode: ThemeMode,
  seq: number,
): void {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const originClient = activeClient;
  if (!originClient || typeof originClient.userPreferencesSet !== "function") {
    if (pendingLocalSeq === seq) pendingLocalSeq = 0;
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    if (
      activeClient !== originClient ||
      typeof originClient.userPreferencesSet !== "function"
    ) {
      if (pendingLocalSeq === seq) pendingLocalSeq = 0;
      return;
    }
    void originClient
      .userPreferencesSet({ themeScheme: scheme, themeMode: mode })
      .catch(() => {
        // Offline or transient failure: localStorage keeps the choice locally.
      })
      .finally(() => {
        if (pendingLocalSeq === seq) pendingLocalSeq = 0;
      });
  }, SAVE_DEBOUNCE_MS);
}

function commitLocal(scheme: ThemeSchemeId, mode: ThemeMode): void {
  ensureMediaListener();
  const prefersDark = readPrefersDark();
  const unchanged =
    current.scheme === scheme &&
    current.mode === mode &&
    current.prefersDark === prefersDark;
  current = makeSnapshot(scheme, mode, prefersDark);
  applyToDom(scheme, mode, prefersDark);
  saveLocal(scheme, mode);
  if (!unchanged) notifyListeners();
  localMutationSeq += 1;
  pendingLocalSeq = localMutationSeq;
  scheduleHubSave(scheme, mode, localMutationSeq);
}

function applyRemote(prefs: UiPreferences): void {
  if (pendingLocalSeq !== 0) return;
  const scheme = isThemeSchemeId(prefs.themeScheme)
    ? prefs.themeScheme
    : "default";
  const mode = isThemeMode(prefs.themeMode) ? prefs.themeMode : "system";
  const prefersDark = readPrefersDark();
  if (
    current.scheme === scheme &&
    current.mode === mode &&
    current.prefersDark === prefersDark
  ) {
    return;
  }
  current = makeSnapshot(scheme, mode, prefersDark);
  applyToDom(scheme, mode, prefersDark);
  saveLocal(scheme, mode);
  notifyListeners();
}

/**
 * Applies the theme this browser saved, before the app renders (OB-44): Settings owns the
 * control now, but a saved choice must still be in force on a page that never opens it.
 */
export function applyStoredTheme(): void {
  ensureMediaListener();
  lastPostedAndroidPayload = "";
  const scheme = loadScheme();
  const mode = loadMode();
  const prefersDark = readPrefersDark();
  current = makeSnapshot(scheme, mode, prefersDark);
  applyToDom(scheme, mode, prefersDark);
  notifyListeners();
}

export function setThemeScheme(scheme: ThemeSchemeId): void {
  if (!isThemeSchemeId(scheme)) return;
  commitLocal(scheme, current.mode);
}

export function setThemeMode(mode: ThemeMode): void {
  if (!isThemeMode(mode)) return;
  commitLocal(current.scheme, mode);
}

/** Test helper: resets module state and clears pending debounced Hub writes. */
export function resetThemeStateForTests(): void {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  activeClient = undefined;
  pendingLocalSeq = 0;
  lastPostedAndroidPayload = "";
  const scheme = loadScheme();
  const mode = loadMode();
  const prefersDark = readPrefersDark();
  current = makeSnapshot(scheme, mode, prefersDark);
  applyToDom(scheme, mode, prefersDark);
  notifyListeners();
}

function subscribe(listener: () => void): () => void {
  ensureMediaListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ThemeSnapshot {
  return current;
}

export function useTheme() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    /** Alias for `mode` kept for backward compatibility with existing callers. */
    theme: snap.mode,
    setTheme: setThemeMode,
    mode: snap.mode,
    setMode: setThemeMode,
    scheme: snap.scheme,
    setScheme: setThemeScheme,
    resolved: snap.resolved,
  };
}

/**
 * Reconciles the local browser theme with the Hub's canonical `user_ui_preferences`
 * and subscribes to live `user.preferences.changed` broadcasts across devices.
 * Mount once at the authenticated app root (`boot.tsx`).
 */
export function useHubThemeSync(client: ThemeSyncClient | undefined): void {
  useEffect(() => {
    if (!client) {
      clearPendingHubSave();
      activeClient = undefined;
      return;
    }
    clearPendingHubSave();
    activeClient = client;
    let alive = true;
    let fetchedOnce = false;

    const reconcileFromStore = () => {
      const prefs = client.store?.getState().uiPreferences;
      if (prefs) applyRemote(prefs);
    };

    const maybeFetch = () => {
      if (fetchedOnce || !alive) return;
      const prefs = client.store?.getState().uiPreferences;
      if (prefs) {
        fetchedOnce = true;
        applyRemote(prefs);
        return;
      }
      if (
        client.connection?.state === "live" &&
        typeof client.userPreferencesGet === "function"
      ) {
        fetchedOnce = true;
        void client
          .userPreferencesGet()
          .then((res) => {
            if (alive && res?.preferences) applyRemote(res.preferences);
          })
          .catch(() => {
            fetchedOnce = false;
          });
      }
    };

    reconcileFromStore();
    maybeFetch();

    const offStore = client.store?.subscribe(reconcileFromStore);
    const offConn = client.subscribeConnection?.(() => {
      if (client.connection?.state === "live") {
        maybeFetch();
      }
    });

    return () => {
      alive = false;
      offStore?.();
      offConn?.();
      if (activeClient === client) {
        clearPendingHubSave();
        activeClient = undefined;
      }
    };
  }, [client]);
}
