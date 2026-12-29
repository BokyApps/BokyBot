/** Shared quota window normalization and bounded snapshot cache for usage trackers. */
import type { UsageWindow } from "@bokybot/protocol";
import { isRecord } from "./stdio-rpc.ts";

export { isRecord };

export const clampPercent = (value: number): number =>
  Math.round(Math.min(100, Math.max(0, value)));

/** Parses ISO date string or unix epoch (seconds or ms) into positive safe-integer ms. */
export function parseResetMs(value: unknown, minMs = 0): number | undefined {
  const raw =
    typeof value === "string"
      ? Date.parse(value)
      : typeof value === "number"
        ? value < 1e12
          ? value * 1000
          : value
        : Number.NaN;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) && rounded > minMs ? rounded : undefined;
}

export const asPercent = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value)
    ? clampPercent(value)
    : null;

export const asRecordOrNull = (
  value: unknown,
): Record<string, unknown> | null => (isRecord(value) ? value : null);

export function ratioPercent(used: unknown, cap: unknown): number | null {
  return typeof used === "number" &&
    typeof cap === "number" &&
    Number.isFinite(used) &&
    Number.isFinite(cap) &&
    cap > 0
    ? Math.min(100, Math.max(0, (used / cap) * 100))
    : null;
}

export function mapUsageWindows(
  root: Record<string, unknown> | null,
  specs: readonly (readonly [key: string, name: string])[],
  read: (window: Record<string, unknown>) => {
    used: number | null;
    resetsAt?: unknown;
  },
): UsageWindow[] {
  if (!root) return [];
  const out: UsageWindow[] = [];
  for (const [key, name] of specs) {
    const w = asRecordOrNull(root[key]);
    if (!w) continue;
    const { used, resetsAt } = read(w);
    if (used === null) continue;
    const at = parseResetMs(resetsAt);
    out.push({ name, usedPercent: used, ...(at ? { resetsAt: at } : {}) });
  }
  return out;
}

/** Bounded LRU snapshot cache for usage readings. */
export function createUsageCache<T>(maxEntries: number, staleMs: number) {
  const store = new Map<string, { at: number; value: T }>();
  return {
    get(key: string, nowMs: number, maxAgeMs = staleMs): T | undefined {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (nowMs - entry.at > maxAgeMs) {
        if (nowMs - entry.at > staleMs) {
          store.delete(key);
        }
        return undefined;
      }
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T, nowMs: number) {
      if (store.has(key)) {
        store.delete(key);
      } else if (store.size >= maxEntries) {
        for (const [k, entry] of store) {
          if (nowMs - entry.at > staleMs) {
            store.delete(k);
          }
        }
        while (store.size >= maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest === undefined) break;
          store.delete(oldest);
        }
      }
      if (maxEntries > 0) {
        store.set(key, { at: nowMs, value });
      }
    },
    delete: (key: string) => store.delete(key),
  };
}
