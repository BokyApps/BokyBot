import type { RuntimeId, RuntimeView } from "@bokybot/protocol";
import type { RuntimeAdapter, RuntimeUsage } from "./types.ts";

/** DF-38: usage is asked of a runtime at most this often, unless the owner refreshes. */
export const USAGE_TTL_MS = 5 * 60_000;
/** The longest wait a runtime can impose: a weekly window plus an hour of slack. */
const MAX_HOLD_MS = 7 * 24 * 3_600_000 + 3_600_000;
const WINDOW_NAME = /^[A-Za-z0-9][\w .-]{0,63}$/;

export type UsageView = NonNullable<RuntimeView["usage"]>;

export interface RuntimeLimits {
  /** The runtime reported a window rejected: its bots' new runs wait until `resetsAt`. */
  hit(id: RuntimeId, resetsAt: number, accountId?: string): void;
  /** When the runtime's limit resets, while one holds. */
  until(id: RuntimeId, accountId?: string): number | undefined;
  /** Resolves once no limit holds for `id`, or as soon as `signal` aborts. */
  wait(id: RuntimeId, signal: AbortSignal, accountId?: string): Promise<void>;
  /** The adapter's usage windows, cached for `USAGE_TTL_MS`; `refresh` asks it now. */
  usage(adapter: RuntimeAdapter, refresh?: boolean): Promise<UsageView | null>;
}

/**
 * What a runtime reported, fit for the wire. It came off a child process, so a window with
 * an odd name is dropped, the percentage is clamped and an impossible reset time is left out.
 */
export function usageView(
  usage: RuntimeUsage | null,
  checkedAt: number,
): UsageView | null {
  const windows = (usage?.windows ?? [])
    .filter((w) => WINDOW_NAME.test(w.name) && Number.isFinite(w.usedPercent))
    .slice(0, 8)
    .map((w) => ({
      name: w.name,
      usedPercent: Math.round(Math.min(100, Math.max(0, w.usedPercent))),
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
  /** "Exposes none" is cached too, so a runtime without usage isn't asked on every list. */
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
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, Math.max(1, at - now()));
          signal.addEventListener("abort", done, { once: true });
        });
      }
    },
    async usage(adapter, refresh = false) {
      const hit = cached.get(adapter.id);
      if (!refresh && hit && now() - hit.at < USAGE_TTL_MS) return hit.view;
      let usage: RuntimeUsage | null = null;
      try {
        usage = await adapter.usage();
      } catch {
        // A runtime that can't say is shown as exposing nothing.
      }
      const at = now();
      const view = usageView(usage, at);
      cached.set(adapter.id, { at, view });
      return view;
    },
  };
}
