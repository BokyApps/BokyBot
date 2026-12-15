/**
 * Basic vs Advanced UI mode persisted in localStorage (`boky.ui.mode`).
 *
 * Defaults to `"basic"` so non-technical users see calm consumer settings (Assistants,
 * AI Accounts, Email & Apps, Devices, Secret Vault, Account) without developer internals
 * (MCP servers, External Bot Bridge, Registry, webhooks, raw diagnostics). Power users can
 * flip to `"advanced"` from the Settings header (or via Cmd+K in Branch 3).
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";

export type UiMode = "basic" | "advanced";

export const UI_MODE_STORAGE_KEY = "boky.ui.mode";

const listeners = new Set<() => void>();
let cachedMode: UiMode | undefined;

function readStoredMode(): UiMode {
  try {
    if (typeof localStorage === "undefined") return "basic";
    const raw =
      localStorage.getItem("bokybot:ui-mode") ??
      localStorage.getItem(UI_MODE_STORAGE_KEY);
    return raw === "advanced" ? "advanced" : "basic";
  } catch {
    return "basic";
  }
}

function getSnapshot(): UiMode {
  if (cachedMode === undefined) cachedMode = readStoredMode();
  return cachedMode;
}

function getServerSnapshot(): UiMode {
  return "basic";
}

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Sets and persists the UI mode globally; works from Settings, Cmd+K, or tests. */
export function setUiMode(next: UiMode): void {
  cachedMode = next;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(UI_MODE_STORAGE_KEY, next);
      localStorage.setItem("bokybot:ui-mode", next);
    }
  } catch {
    // Ignore storage failures (private browsing, opaque origins, tests).
  }
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    try {
      const EventCtor =
        (window as unknown as { CustomEvent?: typeof CustomEvent })
          .CustomEvent ?? globalThis.CustomEvent;
      if (typeof EventCtor === "function") {
        window.dispatchEvent(
          new EventCtor("bokybot:ui-mode", { detail: { mode: next } }),
        );
      }
    } catch {
      // Ignore synthetic event errors in minimal test environments.
    }
  }
  notify();
}

/** Resets cached mode from localStorage (helpful in tests after clearing storage). */
export function syncUiModeFromStorage(): void {
  const next = readStoredMode();
  if (next !== cachedMode) {
    cachedMode = next;
    notify();
  }
}

export interface UiModeValue {
  mode: UiMode;
  isAdvanced: boolean;
  setMode: (mode: UiMode) => void;
  toggleMode: () => void;
}

const UiModeContext = createContext<UiModeValue | null>(null);

export function UiModeProvider({
  initialMode,
  children,
}: {
  initialMode?: UiMode | undefined;
  children: ReactNode;
}) {
  const storeMode = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );

  useEffect(() => {
    if (initialMode !== undefined) setUiMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === UI_MODE_STORAGE_KEY ||
        event.key === "bokybot:ui-mode"
      ) {
        syncUiModeFromStorage();
      }
    };
    const onCustomMode = (ev: Event) => {
      const detail = (ev as CustomEvent<{ mode?: string }>).detail;
      const next: UiMode = detail?.mode === "advanced" ? "advanced" : "basic";
      if (cachedMode !== next) {
        cachedMode = next;
        notify();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("bokybot:ui-mode", onCustomMode);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("bokybot:ui-mode", onCustomMode);
    };
  }, []);

  const mode = storeMode;
  const setMode = useCallback((next: UiMode) => setUiMode(next), []);
  const toggleMode = useCallback(
    () => setUiMode(getSnapshot() === "advanced" ? "basic" : "advanced"),
    [],
  );

  return (
    <UiModeContext.Provider
      value={{
        mode,
        isAdvanced: mode === "advanced",
        setMode,
        toggleMode,
      }}
    >
      {children}
    </UiModeContext.Provider>
  );
}

/**
 * Reads and toggles Basic/Advanced mode. Works both inside `<UiModeProvider>` and
 * standalone (e.g., isolated component tests) by subscribing to the shared localStorage store.
 */
export function useUiMode(): UiModeValue {
  const ctx = useContext(UiModeContext);
  const storeMode = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
  const setMode = useCallback((next: UiMode) => setUiMode(next), []);
  const toggleMode = useCallback(
    () => setUiMode(getSnapshot() === "advanced" ? "basic" : "advanced"),
    [],
  );
  if (ctx) return ctx;
  return {
    mode: storeMode,
    isAdvanced: storeMode === "advanced",
    setMode,
    toggleMode,
  };
}

/** Renders its children only when UI mode is `"advanced"`. */
export function WhenAdvanced({ children }: { children: ReactNode }) {
  return useUiMode().isAdvanced ? children : null;
}
