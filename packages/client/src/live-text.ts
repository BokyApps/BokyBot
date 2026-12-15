/**
 * Non-persisted live streaming text buffer for active runs (`run.text` live events).
 *
 * Kept strictly separate from `HubStore` and IndexedDB so high-frequency token updates
 * never trigger snapshot serialization or storage writes. Cleared automatically when a
 * run finishes, its conversation is deleted, or the socket disconnects.
 */

export interface LiveTextEntry {
  readonly runId: string;
  readonly conversationId: string;
  readonly text: string;
}

export interface LiveTextStore {
  /** Updates or clears the live reply text for an active run. */
  set(runId: string, conversationId: string, text: string): void;
  /** Clears any buffered live text for a finished/cancelled run. */
  clearRun(runId: string): void;
  /** Clears all buffered live text belonging to a conversation. */
  clearConversation(conversationId: string): void;
  /** Clears all buffered live text (e.g. on disconnect). */
  clearAll(): void;
  /** Current live text for `runId`, or `""` when none. */
  getForRun(runId: string | null | undefined): string;
  /** Current snapshot keyed by `runId` (stable reference when unchanged). */
  getSnapshot(): Readonly<Record<string, LiveTextEntry>>;
  /** Subscribes to changes (`useSyncExternalStore`-compatible). */
  subscribe(listener: () => void): () => void;
}

const EMPTY: Readonly<Record<string, LiveTextEntry>> = Object.freeze({});

export function createLiveTextStore(): LiveTextStore {
  let snapshot: Readonly<Record<string, LiveTextEntry>> = EMPTY;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  return {
    set(runId, conversationId, text) {
      const existing = snapshot[runId];
      if (text === "") {
        if (!existing) return;
        const next = { ...snapshot };
        delete next[runId];
        snapshot = Object.keys(next).length === 0 ? EMPTY : next;
        notify();
        return;
      }
      if (
        existing &&
        existing.conversationId === conversationId &&
        existing.text === text
      ) {
        return;
      }
      snapshot = {
        ...snapshot,
        [runId]: { runId, conversationId, text },
      };
      notify();
    },

    clearRun(runId) {
      if (!Object.hasOwn(snapshot, runId)) return;
      const next = { ...snapshot };
      delete next[runId];
      snapshot = Object.keys(next).length === 0 ? EMPTY : next;
      notify();
    },

    clearConversation(conversationId) {
      let changed = false;
      const next: Record<string, LiveTextEntry> = {};
      for (const [id, entry] of Object.entries(snapshot)) {
        if (entry.conversationId === conversationId) {
          changed = true;
        } else {
          next[id] = entry;
        }
      }
      if (!changed) return;
      snapshot = Object.keys(next).length === 0 ? EMPTY : next;
      notify();
    },

    clearAll() {
      if (snapshot === EMPTY) return;
      snapshot = EMPTY;
      notify();
    },

    getForRun(runId) {
      if (!runId) return "";
      return snapshot[runId]?.text ?? "";
    },

    getSnapshot() {
      return snapshot;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
