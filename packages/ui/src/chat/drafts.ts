/**
 * Unsent chat drafts, kept per conversation (or fresh bot chat) for 10 minutes or until sent.
 * Switching bots, topical chats, or tabs unmounts `Composer`, so keeping drafts in browser
 * storage lets the user come back without losing what they typed while expiring stale text.
 */
import { LIMITS } from "@bokybot/protocol";

export const DRAFT_STORAGE_KEY = "bokybot.chatDrafts.v1";
export const DRAFT_TTL_MS = 10 * 60 * 1000;
const MAX_DRAFTS = 50;

export interface SavedDraft {
  text: string;
  updatedAt: number;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const defaultStorage = (): DraftStorage | undefined => {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    return typeof globalThis.localStorage === "undefined"
      ? undefined
      : globalThis.localStorage;
  } catch {
    return undefined;
  }
};

function readAll(
  now: number,
  storage: DraftStorage | undefined,
): { entries: Map<string, SavedDraft>; pruned: boolean } {
  const entries = new Map<string, SavedDraft>();
  let pruned = false;
  try {
    const raw = storage?.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return { entries, pruned };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { entries, pruned: true };
    }
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        !value ||
        typeof value !== "object" ||
        typeof (value as SavedDraft).text !== "string" ||
        typeof (value as SavedDraft).updatedAt !== "number" ||
        !Number.isFinite((value as SavedDraft).updatedAt)
      ) {
        pruned = true;
        continue;
      }
      const draft = value as SavedDraft;
      if (draft.text === "" || now - draft.updatedAt >= DRAFT_TTL_MS) {
        pruned = true;
        continue;
      }
      entries.set(key, {
        text: draft.text.slice(0, LIMITS.messageText),
        updatedAt: draft.updatedAt,
      });
    }
  } catch {
    return { entries: new Map(), pruned: true };
  }
  return { entries, pruned };
}

function persist(
  entries: Map<string, SavedDraft>,
  storage: DraftStorage | undefined,
) {
  try {
    if (!storage) return;
    if (entries.size === 0) {
      storage.removeItem(DRAFT_STORAGE_KEY);
      return;
    }
    const sorted = [...entries.entries()]
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      .slice(-MAX_DRAFTS);
    storage.setItem(
      DRAFT_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(sorted)),
    );
  } catch {
    /* Private mode or a full store: drafts just don't persist across switches. */
  }
}

/** Returns the unexpired draft for `key`, or `undefined` if absent or past `DRAFT_TTL_MS`. */
export function readDraft(
  key: string,
  now: number = Date.now(),
  storage: DraftStorage | undefined = defaultStorage(),
): string | undefined {
  const { entries, pruned } = readAll(now, storage);
  if (pruned) persist(entries, storage);
  return entries.get(key)?.text;
}

/** Saves a draft for `key` with timestamp `now`, or removes it when `text` is empty. */
export function writeDraft(
  key: string,
  text: string,
  now: number = Date.now(),
  storage: DraftStorage | undefined = defaultStorage(),
): void {
  const { entries } = readAll(now, storage);
  if (text === "") {
    entries.delete(key);
  } else {
    entries.set(key, {
      text: text.slice(0, LIMITS.messageText),
      updatedAt: now,
    });
  }
  persist(entries, storage);
}

/** Clears any saved draft for `key` (called immediately when a message is sent). */
export function clearDraft(
  key: string,
  now: number = Date.now(),
  storage: DraftStorage | undefined = defaultStorage(),
): void {
  writeDraft(key, "", now, storage);
}

/** Removes all saved chat drafts (called on sign-out so shared browsers never leak drafts). */
export function clearAllDrafts(
  storage: DraftStorage | undefined = defaultStorage(),
): void {
  try {
    storage?.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    /* Private mode or a blocked store: nothing to clear. */
  }
}
