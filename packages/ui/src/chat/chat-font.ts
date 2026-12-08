import { useEffect, useState } from "react";

export type ChatFontSize = "xs" | "sm" | "md" | "lg" | "xl";

export const CHAT_FONT_KEY = "boky.chat.fontSize";
export const DEFAULT_CHAT_FONT_SIZE: ChatFontSize = "md";
export const CHAT_FONT_SIZES: readonly ChatFontSize[] = [
  "xs",
  "sm",
  "md",
  "lg",
  "xl",
];

export const CHAT_FONT_META: Record<
  ChatFontSize,
  { short: string; name: string; px: number }
> = {
  xs: { short: "XS", name: "Extra small", px: 12 },
  sm: { short: "S", name: "Small", px: 13 },
  md: { short: "M", name: "Medium", px: 14 },
  lg: { short: "L", name: "Large", px: 16 },
  xl: { short: "XL", name: "Extra large", px: 18 },
};

/** Parses a stored or raw font-size value, falling back to the default when unknown. */
export function parseChatFontSize(
  raw: string | null | undefined,
): ChatFontSize {
  if (raw && (CHAT_FONT_SIZES as readonly string[]).includes(raw)) {
    return raw as ChatFontSize;
  }
  return DEFAULT_CHAT_FONT_SIZE;
}

function readStorage(): Storage | undefined {
  try {
    return typeof window !== "undefined"
      ? window.localStorage
      : globalThis.localStorage;
  } catch {
    // Private mode or blocked storage can throw on accessing localStorage itself.
    return undefined;
  }
}

/** Loads the browser's saved chat font size, or the default when absent or unreadable. */
export function loadChatFontSize(): ChatFontSize {
  try {
    return parseChatFontSize(readStorage()?.getItem(CHAT_FONT_KEY));
  } catch {
    return DEFAULT_CHAT_FONT_SIZE;
  }
}

/** Applies the chat font size attribute on `document.documentElement` for CSS token overrides. */
export function applyChatFontSize(size: ChatFontSize): void {
  if (typeof document === "undefined") return;
  const el = document.documentElement;
  if (size === DEFAULT_CHAT_FONT_SIZE) {
    el.removeAttribute("data-chat-font");
  } else {
    el.setAttribute("data-chat-font", size);
  }
}

/** Loads and applies the saved chat font size before initial render. */
export function applyStoredChatFontSize(): ChatFontSize {
  const size = loadChatFontSize();
  applyChatFontSize(size);
  return size;
}

const listeners = new Set<(size: ChatFontSize) => void>();

/** Updates the chat font size in the DOM, persists it when possible, and notifies subscribers. */
export function setChatFontSize(next: ChatFontSize): void {
  const size = parseChatFontSize(next);
  applyChatFontSize(size);
  try {
    const storage = readStorage();
    if (size === DEFAULT_CHAT_FONT_SIZE) {
      storage?.removeItem(CHAT_FONT_KEY);
    } else {
      storage?.setItem(CHAT_FONT_KEY, size);
    }
  } catch {
    // Storage unavailable or full: still apply and notify in-session listeners.
  }
  for (const listener of listeners) {
    listener(size);
  }
}

/** Subscribes to the current browser chat font size and returns an updater. */
export function useChatFontSize(): {
  size: ChatFontSize;
  setSize: (next: ChatFontSize) => void;
} {
  const [size, setSizeState] = useState<ChatFontSize>(loadChatFontSize);

  useEffect(() => {
    const current = loadChatFontSize();
    applyChatFontSize(current);
    setSizeState(current);
    listeners.add(setSizeState);

    const onStorage = (event: StorageEvent) => {
      if (event.key !== CHAT_FONT_KEY && event.key !== null) return;
      const next =
        event.key === null
          ? DEFAULT_CHAT_FONT_SIZE
          : parseChatFontSize(event.newValue);
      applyChatFontSize(next);
      setSizeState(next);
    };

    if (typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
    }
    return () => {
      listeners.delete(setSizeState);
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
      }
    };
  }, []);

  return { size, setSize: setChatFontSize };
}
