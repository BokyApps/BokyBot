/**
 * OB-28: usage left on the owner's subscriptions, for the sidebar's bars. Every brain reads
 * its own plan straight from its own harness login (Sarel 2026-12-09: no subscription
 * proxy, straight harness only): Claude Code through `claude-usage.ts`, Codex through its
 * app server, Grok, Antigravity, OpenCode Go and Command Code through their own readers.
 *
 * Everything here came off a provider or a child process: untrusted. A window is kept only
 * with a known name and a finite percentage; times that don't parse are dropped (AGENTS.md §4).
 */
import {
  ErrorCode,
  RpcError,
  type SubscriptionId,
  type SubscriptionUsage,
  type UsageWindow,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";

export const USAGE_TTL_MS = 5 * 60_000;
/** The least time between two asked-for refreshes, so a busy button can't hammer providers. */
export const USAGE_MIN_REFRESH_MS = 30_000;
/**
 * The longest one read may take, every source included (Sol, #507). The client gives up on
 * a request after 15 s and the panel then shows nothing at all, so a source that hangs is
 * left out at this mark and the healthy ones are still answered in time.
 */
export const USAGE_READ_DEADLINE_MS = 10_000;

const pct = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.round(Math.min(100, Math.max(0, v)))
    : null;

const when = (v: unknown): number | undefined => {
  const at =
    typeof v === "string"
      ? Date.parse(v)
      : typeof v === "number"
        ? v < 1e12
          ? v * 1000
          : v
        : Number.NaN;
  return Number.isSafeInteger(Math.round(at)) && at > 0
    ? Math.round(at)
    : undefined;
};

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

/** Claude's `/api/oauth/usage`: `utilization` is already a percentage. */
const CLAUDE_WINDOWS: [key: string, name: string][] = [
  ["five_hour", "5-hour"],
  ["seven_day", "Weekly"],
  ["seven_day_opus", "Weekly Opus"],
  ["seven_day_sonnet", "Weekly Sonnet"],
];

export function claudeWindows(body: unknown): UsageWindow[] {
  const root = record(body);
  if (!root) return [];
  const out: UsageWindow[] = [];
  for (const [key, name] of CLAUDE_WINDOWS) {
    const w = record(root[key]);
    const used = pct(w?.utilization);
    if (!w || used === null) continue;
    const resetsAt = when(w.resets_at);
    out.push({ name, usedPercent: used, ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

/** The sidebar's order. */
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

/** One brain's reader: its subscription, or null when it has nothing to show. */
export type UsageSource = () => Promise<SubscriptionUsage | null>;

export function subscriptionUsage(options: {
  /** The owner turned this brain on (DF-49); a brain that's off shows no bars. */
  enabled: (id: SubscriptionId) => boolean;
  /** Each brain's own reader; each is held to the read's deadline on its own. */
  sources: readonly UsageSource[];
  /** Tests shorten it. */
  deadlineMs?: number;
  logger?: Logger;
  now?: () => number;
}): SubscriptionUsageService {
  const now = options.now ?? Date.now;
  /** Which subscriptions were on for a read: one turned on since makes it stale at once. */
  const switches = () => ORDER.filter((id) => options.enabled(id));
  let cached: {
    at: number;
    on: readonly SubscriptionId[];
    value: SubscriptionUsage[];
  } | null = null;
  let inFlight: Promise<SubscriptionUsage[]> | null = null;

  /** `source`'s answer, or nothing once the read's deadline passes or it fails. */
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
      .filter((s): s is SubscriptionUsage => s !== null)
      .filter((s) => s.accounts.length && options.enabled(s.id))
      .filter((s) => !seen.has(s.id) && seen.add(s.id))
      .sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
  }

  return {
    async list(refresh = false) {
      // A brain turned off since the read drops out at once, cached or not (Sol, #407).
      const current = (value: SubscriptionUsage[]) =>
        value.filter((s) => options.enabled(s.id));
      const age = cached ? now() - cached.at : Number.POSITIVE_INFINITY;
      // A subscription switched on that the read didn't include is read for at once, but
      // no sooner than an asked-for refresh may be: flipping switches can't hammer providers
      // (Sol, #411). One switched off needs no read: `current` drops it.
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

/** `usage.subscriptions`: owner only, read only. */
export function usageHandler(
  usage: SubscriptionUsageService,
  storage: Pick<Storage, "users">,
): ConnectionHandler {
  const owner = (conn: ClientConnection) => {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
  };
  return {
    client: {
      methods: {
        "usage.subscriptions": async (conn, params) => {
          owner(conn);
          return { subscriptions: await usage.list(params.refresh === true) };
        },
      },
    },
  };
}
