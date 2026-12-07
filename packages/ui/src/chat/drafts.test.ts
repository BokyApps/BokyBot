import { describe, expect, test } from "bun:test";
import {
  clearAllDrafts,
  clearDraft,
  DRAFT_STORAGE_KEY,
  DRAFT_TTL_MS,
  type DraftStorage,
  readDraft,
  writeDraft,
} from "./drafts.ts";

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

const T0 = 1_796_000_000_000;

describe("unsent chat drafts", () => {
  test("a saved draft is restored within 10 minutes and expires at 10 minutes", () => {
    const store = memoryStorage();
    writeDraft("cnv_1", "half written message", T0, store);
    expect(readDraft("cnv_1", T0 + DRAFT_TTL_MS - 1, store)).toBe(
      "half written message",
    );
    expect(readDraft("cnv_1", T0 + DRAFT_TTL_MS, store)).toBeUndefined();
    expect(store.data.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  test("clearing a draft or writing empty text removes it immediately", () => {
    const store = memoryStorage();
    writeDraft("cnv_1", "one", T0, store);
    writeDraft("cnv_2", "two", T0, store);
    clearDraft("cnv_1", T0 + 1000, store);
    expect(readDraft("cnv_1", T0 + 2000, store)).toBeUndefined();
    expect(readDraft("cnv_2", T0 + 2000, store)).toBe("two");
    writeDraft("cnv_2", "", T0 + 3000, store);
    expect(store.data.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  test("different conversations and fresh bot chats keep independent drafts", () => {
    const store = memoryStorage();
    writeDraft("cnv_main", "to main", T0, store);
    writeDraft("cnv_topic1", "to topic", T0 + 1000, store);
    writeDraft("new:bot_coder", "to coder", T0 + 2000, store);
    expect(readDraft("cnv_main", T0 + 5000, store)).toBe("to main");
    expect(readDraft("cnv_topic1", T0 + 5000, store)).toBe("to topic");
    expect(readDraft("new:bot_coder", T0 + 5000, store)).toBe("to coder");
  });

  test("corrupted JSON or blocked storage fails closed without throwing", () => {
    const store = memoryStorage();
    store.data.set(DRAFT_STORAGE_KEY, "{not valid json");
    expect(readDraft("cnv_1", T0, store)).toBeUndefined();
    expect(store.data.has(DRAFT_STORAGE_KEY)).toBe(false);

    const broken: DraftStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => writeDraft("cnv_1", "hello", T0, broken)).not.toThrow();
    expect(readDraft("cnv_1", T0, broken)).toBeUndefined();
    expect(() => clearDraft("cnv_1", T0, broken)).not.toThrow();
  });

  test("only the 50 newest drafts are retained", () => {
    const store = memoryStorage();
    for (let i = 0; i < 60; i++) {
      writeDraft(`cnv_${i}`, `draft ${i}`, T0 + i * 1000, store);
    }
    expect(readDraft("cnv_0", T0 + 60_000, store)).toBeUndefined();
    expect(readDraft("cnv_9", T0 + 60_000, store)).toBeUndefined();
    expect(readDraft("cnv_10", T0 + 60_000, store)).toBe("draft 10");
    expect(readDraft("cnv_59", T0 + 60_000, store)).toBe("draft 59");
  });

  test("clearAllDrafts removes all saved drafts and fails closed on broken storage", () => {
    const store = memoryStorage();
    writeDraft("cnv_1", "one", T0, store);
    writeDraft("new:bot_coder", "two", T0, store);
    expect(store.data.has(DRAFT_STORAGE_KEY)).toBe(true);
    clearAllDrafts(store);
    expect(store.data.has(DRAFT_STORAGE_KEY)).toBe(false);
    expect(readDraft("cnv_1", T0 + 1000, store)).toBeUndefined();
    expect(readDraft("new:bot_coder", T0 + 1000, store)).toBeUndefined();

    const broken: DraftStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => clearAllDrafts(broken)).not.toThrow();
  });
});
