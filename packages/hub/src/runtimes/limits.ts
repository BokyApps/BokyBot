import type { RuntimeId, RuntimeView } from "@bokybot/protocol";
import { sleepAbortable } from "./stdio-rpc.ts";
import type { RuntimeAdapter, RuntimeUsage } from "./types.ts";
import { clampPercent } from "./usage-store.ts";

export const USAGE_TTL_MS = 5 * 60_000;
const MAX_HOLD_MS = 7 * 24 * 3_600_000 + 3_600_000;
const WINDOW_NAME = /^[A-Za-z0-9][\w .-]{0,63}$/;

export type UsageView = NonNullable<RuntimeView["usage"]>;

export interface RuntimeLimits {
  hit(id: RuntimeId, resetsAt: number, accountId?: string): void;
  until(id: RuntimeId, accountId?: string): number | undefined;
  wait(id: RuntimeId, signal: AbortSignal, accountId?: string): Promise<void>;
  usage(adapter: RuntimeAdapter, refresh?: boolean): Promise<UsageView | null>;
}

/** Sanitizes untrusted runtime usage windows for wire display (drops invalid names/resets). */
export function usageView(
  usage: RuntimeUsage | null,
  checkedAt: number,
): UsageView | null {
  const windows = (usage?.windows ?? [])
    .filter((w) => WINDOW_NAME.test(w.name) && Number.isFinite(w.usedPercent))
    .slice(0, 8)
    .map((w) => ({
      name: w.name,
      usedPercent: clampPercent(w.usedPercent),
      ...(Number.isSafeInteger(w.resetsAt) && (w.resetsAt as number) > 0
        ? { resetsAt: w.resetsAt as number }
        : {}),
    }));
  return windows.length ? { windows, checkedAt } : null;
}

export function runtimeLimits(
  options: { now?: () => number } = {},
): RuntimeLimits {
  const now = options.now ?? Date.now;
  const holds = new Map<RuntimeId, number>();
  const cached = new Map<RuntimeId, { at: number; view: UsageView | null }>();
  const key = (id: RuntimeId, accountId = "default") =>
    `${id}:${accountId}` as RuntimeId;
  const until = (id: RuntimeId, accountId = "default") => {
    const at = holds.get(key(id, accountId));
    if (at === undefined) return undefined;
    if (at > now()) return at;
    holds.delete(key(id, accountId));
    return undefined;
  };
  return {
    hit(id, resetsAt, accountId = "default") {
      const at = Math.min(resetsAt, now() + MAX_HOLD_MS);
      if (!Number.isFinite(at) || at <= now()) return;
      holds.set(
        key(id, accountId),
        Math.max(at, holds.get(key(id, accountId)) ?? 0),
      );
    },
    until,
    async wait(id, signal, accountId = "default") {
      for (
        let at = until(id, accountId);
        at !== undefined;
        at = until(id, accountId)
      ) {
        if (!(await sleepAbortable(Math.max(1, at - now()), signal))) return;
      }
    },
    async usage(adapter, refresh = false) {
      const hit = cached.get(adapter.id);
      if (!refresh && hit && now() - hit.at < USAGE_TTL_MS) return hit.view;
      let usage: RuntimeUsage | null = null;
      try {
        usage = await adapter.usage();
      } catch {
        // Treat unavailable usage as absent.
      }
      const at = now();
      const view = usageView(usage, at);
      cached.set(adapter.id, { at, view });
      return view;
    },
  };
}
