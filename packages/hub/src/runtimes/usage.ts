/** OB-28: subscription usage aggregator and owner-only `usage.subscriptions` handler. */
import {
  ErrorCode,
  RpcError,
  type SubscriptionId,
  type SubscriptionUsage,
  type UsageWindow,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import { assertOwner } from "./stdio-rpc.ts";
import { asPercent, asRecordOrNull, mapUsageWindows } from "./usage-store.ts";

export const USAGE_TTL_MS = 5 * 60_000;
export const USAGE_MIN_REFRESH_MS = 30_000;
/** Strictly below the client's 15s RPC timeout so hung sources drop out cleanly (#507). */
export const USAGE_READ_DEADLINE_MS = 13_000;

const CLAUDE_WINDOWS: readonly (readonly [string, string])[] = [
  ["five_hour", "5-hour"],
  ["seven_day", "Weekly"],
  ["seven_day_opus", "Weekly Opus"],
  ["seven_day_sonnet", "Weekly Sonnet"],
];

export const claudeWindows = (body: unknown): UsageWindow[] =>
  mapUsageWindows(asRecordOrNull(body), CLAUDE_WINDOWS, (w) => ({
    used: asPercent(w.utilization),
    resetsAt: w.resets_at,
  }));

const ORDER: readonly SubscriptionId[] = [
  "claude-code",
  "codex",
  "grok",
  "antigravity",
  "opencode-go",
  "commandcode",
];

export interface SubscriptionUsageService {
  list(refresh?: boolean): Promise<SubscriptionUsage[]>;
}
export type UsageSource = () => Promise<SubscriptionUsage | null>;

export function subscriptionUsage(options: {
  enabled: (id: SubscriptionId) => boolean;
  sources: readonly UsageSource[];
  deadlineMs?: number;
  logger?: Logger;
  now?: () => number;
}): SubscriptionUsageService {
  const now = options.now ?? Date.now;
  const switches = () => ORDER.filter((id) => options.enabled(id));
  let cached: {
    at: number;
    on: readonly SubscriptionId[];
    value: SubscriptionUsage[];
  } | null = null;
  let inFlight: Promise<SubscriptionUsage[]> | null = null;

  const inTime = (source: UsageSource): Promise<SubscriptionUsage | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        options.logger?.warn("subscription usage: source too slow", {});
        resolve(null);
      }, options.deadlineMs ?? USAGE_READ_DEADLINE_MS);
    });
    return Promise.race([source().catch(() => null), late]).finally(() =>
      clearTimeout(timer),
    );
  };

  async function read(): Promise<SubscriptionUsage[]> {
    const all = await Promise.all(options.sources.map(inTime));
    const seen = new Set<SubscriptionId>();
    return all
      .filter(
        (s): s is SubscriptionUsage =>
          s !== null &&
          s.accounts.length > 0 &&
          options.enabled(s.id) &&
          !seen.has(s.id) &&
          Boolean(seen.add(s.id)),
      )
      .sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
  }

  return {
    async list(refresh = false) {
      const current = (value: SubscriptionUsage[]) =>
        value.filter((s) => options.enabled(s.id));
      const age = cached ? now() - cached.at : Number.POSITIVE_INFINITY;
      const on = switches();
      const added =
        cached !== null && on.some((id) => !cached?.on.includes(id));
      if (
        cached &&
        age < USAGE_TTL_MS &&
        (!(refresh || added) || age < USAGE_MIN_REFRESH_MS)
      )
        return current(cached.value);
      inFlight ??= read()
        .then((value) => {
          cached = { at: now(), on, value };
          return value;
        })
        .finally(() => {
          inFlight = null;
        });
      return current(await inFlight);
    },
  };
}

export function usageHandler(
  usage: SubscriptionUsageService,
  storage: Pick<Storage, "users">,
): ConnectionHandler {
  return {
    client: {
      methods: {
        "usage.subscriptions": async (conn, params) => {
          assertOwner(
            storage.users,
            conn.identity.userId,
            RpcError,
            ErrorCode.Forbidden,
          );
          return { subscriptions: await usage.list(params.refresh === true) };
        },
      },
    },
  };
}
