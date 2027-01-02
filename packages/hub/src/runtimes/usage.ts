/** OB-28: subscription usage aggregator and `usage.subscriptions` / `usage.apiBrains` handler. */
import {
  type ApiBrainUsage,
  type ApiBrainUsageWindow,
  ErrorCode,
  type ProviderId,
  RpcError,
  type SubscriptionId,
  type SubscriptionUsage,
  type UsageWindow,
  type UserId,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { apiProviderIdOf, brainAccess } from "../providers/brain-access.ts";
import { isSubscriptionApiProvider } from "../providers/pricing.ts";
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
  "vercel-token-pass",
];

export interface SubscriptionUsageService {
  list(refresh?: boolean): Promise<SubscriptionUsage[]>;
  invalidate?(): void;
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
    invalidate() {
      cached = null;
    },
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

const MS_PER_DAY = 86_400_000;
const MAX_API_BRAIN_USAGE_ITEMS = 128;

const EMPTY_API_WINDOW: ApiBrainUsageWindow = {
  runCount: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: null,
  hasUnpriced: false,
  cacheHitPct: null,
};

type ApiBrainUsageStorage = Pick<Storage, "users"> &
  Partial<Pick<Storage, "providers" | "brainShares" | "runs">>;

/**
 * Rolling Day (24h) / Week (7d) / Month (30d) / Year (365d) usage totals for the signed-in
 * user's own enabled API brains and active shared API brains.
 *
 * Brain owners (payers) see combined usage across everyone who ran on their owned API brains;
 * shared-brain recipients see strictly their own runs.
 */
export function listApiBrainUsage(
  storage: ApiBrainUsageStorage,
  userId: UserId,
  nowMs: number,
): ApiBrainUsage[] {
  if (!storage.providers || !storage.runs) return [];

  const entries: {
    providerId: ProviderId;
    label: string;
    baseUrl?: string;
    sharedBy?: string;
  }[] = [];
  const seen = new Set<ProviderId>();

  for (const p of storage.providers.list(userId)) {
    if (!p.enabled || isSubscriptionApiProvider(p)) continue;
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    entries.push({
      providerId: p.id,
      label: p.name,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
    });
    if (entries.length >= MAX_API_BRAIN_USAGE_ITEMS) break;
  }

  if (storage.brainShares && entries.length < MAX_API_BRAIN_USAGE_ITEMS) {
    for (const share of storage.brainShares.received(userId)) {
      const providerId = apiProviderIdOf(share.brainId);
      if (!providerId || seen.has(providerId)) continue;
      const access = brainAccess(
        { providers: storage.providers, brainShares: storage.brainShares },
        userId,
        providerId,
      );
      if (!access || access.share?.id !== share.id) continue;
      if (isSubscriptionApiProvider(access.provider)) continue;
      seen.add(providerId);
      const ownerName =
        storage.users.get(share.ownerUserId)?.displayName ?? "Another member";
      entries.push({
        providerId,
        label: access.provider.name,
        sharedBy: ownerName,
      });
      if (entries.length >= MAX_API_BRAIN_USAGE_ITEMS) break;
    }
  }

  if (entries.length === 0) return [];

  const totals = storage.runs.summarizeApiBrainUsage(userId, {
    daySince: nowMs - MS_PER_DAY,
    weekSince: nowMs - 7 * MS_PER_DAY,
    monthSince: nowMs - 30 * MS_PER_DAY,
    yearSince: nowMs - 365 * MS_PER_DAY,
  });

  return entries.map((entry) => {
    const summary = totals.get(entry.providerId);
    return {
      providerId: entry.providerId,
      label: entry.label,
      ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
      ...(entry.sharedBy ? { sharedBy: entry.sharedBy } : {}),
      day: summary?.day ?? EMPTY_API_WINDOW,
      week: summary?.week ?? EMPTY_API_WINDOW,
      month: summary?.month ?? EMPTY_API_WINDOW,
      year: summary?.year ?? EMPTY_API_WINDOW,
    };
  });
}

export function usageHandler(
  usage: SubscriptionUsageService,
  storage: ApiBrainUsageStorage,
  now: () => number = Date.now,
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
        "usage.apiBrains": async (conn) => {
          const user = storage.users.get(conn.identity.userId);
          if (!user || user.disabled) {
            throw new RpcError(ErrorCode.Forbidden, "not allowed");
          }
          const checkedAt = now();
          return {
            apiBrains: listApiBrainUsage(
              storage,
              conn.identity.userId,
              checkedAt,
            ),
            checkedAt,
          };
        },
      },
    },
  };
}
