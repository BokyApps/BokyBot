/**
 * OB-28: usage left on the owner's subscriptions, for the sidebar's bars. Pooled Claude Code
 * and Codex accounts are read through the proxy (`management.quota`): the proxy makes the
 * provider's own usage call with the account's token, so the Hub never holds it.
 *
 * Everything here came off a provider's API: untrusted. A window is kept only with a known
 * name and a finite percentage; times that don't parse are dropped (AGENTS.md §4).
 */
import {
  ErrorCode,
  RpcError,
  type SubscriptionId,
  type SubscriptionUsage,
  type UsageWindow,
} from "@bokybot/protocol";
import type { ClientConnection } from "../../connection.ts";
import type { ConnectionHandler } from "../../handler.ts";
import type { Logger } from "../../log.ts";
import type { Storage } from "../../storage/index.ts";
import type { CliProxyManagement } from "./management.ts";

export const USAGE_TTL_MS = 5 * 60_000;
/** The least time between two asked-for refreshes, so a busy button can't hammer providers. */
export const USAGE_MIN_REFRESH_MS = 30_000;
/**
 * The longest one read may take, every source included (Sol, #507). The client gives up on
 * a request after 15 s and the panel then shows nothing at all, so a source that hangs is
 * left out at this mark and the healthy ones are still answered in time.
 */
export const USAGE_READ_DEADLINE_MS = 10_000;
const MAX_ACCOUNTS = 16;

type Account = SubscriptionUsage["accounts"][number];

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

/** A Codex window's name from its length: 5 hours, a week, a month. */
function codexName(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
    return null;
  const hours = Math.round(seconds / 3600);
  if (hours < 24) return `${hours}-hour`;
  const days = Math.round(hours / 24);
  if (days === 7) return "Weekly";
  if (days >= 28 && days <= 31) return "Monthly";
  return `${days}-day`;
}

/** ChatGPT's `/backend-api/wham/usage`: a primary (5-hour) and a secondary (weekly) window. */
export function codexWindows(body: unknown, now: number): UsageWindow[] {
  const limits = record(record(body)?.rate_limit);
  if (!limits) return [];
  const out: UsageWindow[] = [];
  for (const key of ["primary_window", "secondary_window"]) {
    const w = record(limits[key]);
    if (!w) continue;
    const name = codexName(w.limit_window_seconds);
    const used =
      pct(w.used_percent) ?? (limits.limit_reached === true ? 100 : null);
    if (!name || used === null) continue;
    const after =
      typeof w.reset_after_seconds === "number" &&
      Number.isFinite(w.reset_after_seconds)
        ? now + w.reset_after_seconds * 1000
        : undefined;
    const resetsAt = when(w.reset_at) ?? when(after);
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

const POOLED: Record<string, { id: SubscriptionId; kind: "claude" | "codex" }> =
  {
    claude: { id: "claude-code", kind: "claude" },
    codex: { id: "codex", kind: "codex" },
  };

export interface SubscriptionUsageService {
  list(refresh?: boolean): Promise<SubscriptionUsage[]>;
}

export function subscriptionUsage(options: {
  /** The running proxy's management client; null while it is down or off. */
  management: () => CliProxyManagement | null;
  /** The owner turned this brain on (DF-49); a brain that's off shows no bars. */
  enabled: (id: SubscriptionId) => boolean;
  /** Other brains' usage (OB-29 and on); each is asked only when enabled. */
  extra?: () => Promise<SubscriptionUsage[]>;
  /**
   * Sol (#507): each pooled credential's brain name, by its proxy file name, as its Brains
   * card shows it (a renamed account's own name). A credential not listed uses its email.
   */
  labels?: () => Promise<ReadonlyMap<string, string>>;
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

  async function pooled(at: number): Promise<SubscriptionUsage[]> {
    const m = options.management();
    if (!m) return [];
    const [all, labels] = await Promise.all([
      m.credentials(),
      (options.labels?.() ?? Promise.resolve(new Map<string, string>())).catch(
        () => new Map<string, string>(),
      ),
    ]);
    const creds = all
      .filter((c) => !c.disabled && POOLED[c.provider])
      .slice(0, MAX_ACCOUNTS);
    const groups = new Map<SubscriptionId, Account[]>();
    await Promise.all(
      creds.map(async (c) => {
        const pool = POOLED[c.provider];
        if (!pool || !options.enabled(pool.id)) return;
        let windows: UsageWindow[] = [];
        if (c.authIndex)
          try {
            const body = await m.quota(c.authIndex, pool.kind, c.accountId);
            windows =
              pool.kind === "claude"
                ? claudeWindows(body)
                : codexWindows(body, at);
          } catch (err) {
            // The error names the provider and status only (management.ts).
            options.logger?.warn("subscription usage unavailable", {
              subscription: pool.id,
              error: err instanceof Error ? err.message : "unknown",
            });
          }
        const list = groups.get(pool.id) ?? [];
        list.push({
          label: labels.get(c.name) ?? c.email ?? "Account",
          windows,
          ...(windows.length ? {} : { unavailable: true }),
        });
        groups.set(pool.id, list);
      }),
    );
    return [...groups].map(([id, accounts]) => ({
      id,
      accounts: accounts.sort((a, b) => a.label.localeCompare(b.label)),
      checkedAt: at,
    }));
  }

  /** `work`, or nothing once the read's deadline passes. */
  const inTime = (
    work: Promise<SubscriptionUsage[]>,
    source: string,
  ): Promise<SubscriptionUsage[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<SubscriptionUsage[]>((resolve) => {
      timer = setTimeout(() => {
        options.logger?.warn("subscription usage: source too slow", {
          source,
        });
        resolve([]);
      }, options.deadlineMs ?? USAGE_READ_DEADLINE_MS);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };

  async function read(): Promise<SubscriptionUsage[]> {
    const at = now();
    const [pool, extra] = await Promise.all([
      inTime(
        pooled(at).catch((err: unknown) => {
          options.logger?.warn("subscription usage: pool unreadable", {
            error: err instanceof Error ? err.message : "unknown",
          });
          return [] as SubscriptionUsage[];
        }),
        "pool",
      ),
      inTime(
        (options.extra?.() ?? Promise.resolve([])).catch(
          () => [] as SubscriptionUsage[],
        ),
        "extra",
      ),
    ]);
    const seen = new Set<SubscriptionId>();
    return [...pool, ...extra]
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
