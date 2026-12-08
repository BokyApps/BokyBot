import { describe, expect, test } from "bun:test";
import type { SubscriptionId } from "@bokybot/protocol";
import type { ClientConnection } from "../../connection.ts";
import { ANTIGRAVITY_USAGE_TIMEOUT_MS } from "../antigravity-usage.ts";
import { GROK_USAGE_TIMEOUT_MS } from "../grok-usage.ts";
import type { CliProxyCredential, CliProxyManagement } from "./management.ts";
import {
  claudeWindows,
  codexWindows,
  subscriptionUsage,
  USAGE_MIN_REFRESH_MS,
  USAGE_READ_DEADLINE_MS,
  USAGE_TTL_MS,
  usageHandler,
} from "./usage.ts";

const NOW = Date.parse("2026-11-06T10:00:00Z");

/** Shapes as the providers answered on 2026-11-06 (values made up). */
const CLAUDE = {
  five_hour: { utilization: 37.4, resets_at: "2026-11-06T13:00:00+00:00" },
  seven_day: { utilization: 12, resets_at: "2026-11-10T08:00:00+00:00" },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 3, resets_at: null },
  extra_usage: { is_enabled: false },
};
const CODEX = {
  plan_type: "pro",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 8,
      limit_window_seconds: 18_000,
      reset_after_seconds: 3600,
    },
    secondary_window: {
      used_percent: 41,
      limit_window_seconds: 604_800,
      reset_at: 1_762_700_000,
    },
  },
};

const cred = (over: Partial<CliProxyCredential>): CliProxyCredential => ({
  name: "claude-default.json",
  provider: "claude",
  email: "a@example.com",
  disabled: false,
  status: "active",
  statusMessage: null,
  unavailable: false,
  authIndex: "1",
  accountId: null,
  ...over,
});

function proxy(creds: CliProxyCredential[], fail = new Set<string>()) {
  const asked: string[] = [];
  const m = {
    credentials: async () => creds,
    quota: async (authIndex: string, kind: "claude" | "codex") => {
      asked.push(authIndex);
      if (fail.has(authIndex)) throw new Error("claude usage refused (401)");
      return kind === "claude" ? CLAUDE : CODEX;
    },
  } as unknown as CliProxyManagement;
  return { m, asked };
}

describe("OB-28 provider usage parsing", () => {
  test("Claude's windows keep their order and skip a window it doesn't report", () => {
    expect(claudeWindows(CLAUDE)).toEqual([
      {
        name: "5-hour",
        usedPercent: 37,
        resetsAt: Date.parse("2026-11-06T13:00:00Z"),
      },
      {
        name: "Weekly",
        usedPercent: 12,
        resetsAt: Date.parse("2026-11-10T08:00:00Z"),
      },
      { name: "Weekly Sonnet", usedPercent: 3 },
    ]);
  });

  test("Codex's windows are named by their length, with reset times in milliseconds", () => {
    expect(codexWindows(CODEX, NOW)).toEqual([
      { name: "5-hour", usedPercent: 8, resetsAt: NOW + 3_600_000 },
      { name: "Weekly", usedPercent: 41, resetsAt: 1_762_700_000_000 },
    ]);
  });

  test("odd values from a provider are clamped or dropped, never passed on", () => {
    expect(
      claudeWindows({
        five_hour: { utilization: 250, resets_at: "not a date" },
        seven_day: { utilization: "12" },
        seven_day_opus: { utilization: Number.NaN },
      }),
    ).toEqual([{ name: "5-hour", usedPercent: 100 }]);
    expect(codexWindows("<html>", NOW)).toEqual([]);
    expect(
      codexWindows(
        {
          rate_limit: {
            limit_reached: true,
            primary_window: { limit_window_seconds: 2_592_000 },
            secondary_window: { used_percent: 5 },
          },
        },
        NOW,
      ),
    ).toEqual([{ name: "Monthly", usedPercent: 100 }]);
  });
});

describe("OB-28 subscription usage", () => {
  test("each pooled account gets its own bars, grouped by subscription", async () => {
    const { m } = proxy([
      cred({ email: "b@example.com", authIndex: "2" }),
      cred({ email: "a@example.com", authIndex: "1" }),
      cred({
        name: "codex-default.json",
        provider: "codex",
        email: "c@example.com",
        authIndex: "3",
        accountId: "acc",
      }),
    ]);
    const out = await subscriptionUsage({
      management: () => m,
      enabled: () => true,
      now: () => NOW,
    }).list();
    expect(out.map((s) => s.id)).toEqual(["claude-code", "codex"]);
    expect(out[0]?.accounts.map((a) => a.label)).toEqual([
      "a@example.com",
      "b@example.com",
    ]);
    expect(out[1]?.accounts[0]?.windows).toHaveLength(2);
  });

  test("a brain that's off, or a disabled account, shows no bars", async () => {
    const { m, asked } = proxy([
      cred({ authIndex: "1" }),
      cred({ provider: "codex", authIndex: "2", disabled: true }),
    ]);
    const out = await subscriptionUsage({
      management: () => m,
      enabled: (id: SubscriptionId) => id !== "claude-code",
      now: () => NOW,
    }).list();
    expect(out).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("an account whose usage can't be read is listed as unavailable, beside one that can", async () => {
    const { m } = proxy(
      [cred({ authIndex: "1" }), cred({ authIndex: "2", email: "z@x.io" })],
      new Set(["2"]),
    );
    const [claude] = await subscriptionUsage({
      management: () => m,
      enabled: () => true,
      now: () => NOW,
    }).list();
    expect(claude?.accounts).toEqual([
      expect.objectContaining({ label: "a@example.com" }),
      { label: "z@x.io", windows: [], unavailable: true },
    ]);
  });

  test("with the proxy down there is nothing to show, and nothing throws", async () => {
    const out = await subscriptionUsage({
      management: () => null,
      enabled: () => true,
    }).list();
    expect(out).toEqual([]);
  });

  test("answers are cached for five minutes, and a refresh asks again at most every 30 seconds", async () => {
    let t = NOW;
    const { m, asked } = proxy([cred({})]);
    const usage = subscriptionUsage({
      management: () => m,
      enabled: () => true,
      now: () => t,
    });
    await usage.list();
    await usage.list();
    await usage.list(true);
    expect(asked).toHaveLength(1);
    t += USAGE_MIN_REFRESH_MS;
    await usage.list(true);
    expect(asked).toHaveLength(2);
    t += USAGE_TTL_MS;
    await usage.list();
    expect(asked).toHaveLength(3);
  });

  test("a brain turned off after a read loses its bars at once, cached or shared (Sol, #407)", async () => {
    let on = true;
    const { m } = proxy([cred({})]);
    const usage = subscriptionUsage({
      management: () => m,
      enabled: () => on,
      now: () => NOW,
    });
    expect(await usage.list()).toHaveLength(1);
    on = false;
    expect(await usage.list()).toEqual([]);
    expect(await usage.list(true)).toEqual([]);
    on = true;
    expect(await usage.list()).toHaveLength(1);
  });

  test("a brain switched on after a read shows its bars without waiting out the cache, and flipping switches can't hammer providers (Sol, #411)", async () => {
    const on = new Set<SubscriptionId>(["claude-code"]);
    let t = NOW;
    let reads = 0;
    const usage = subscriptionUsage({
      management: () => null,
      enabled: (id) => on.has(id),
      now: () => t,
      extra: async () => {
        reads++;
        return [...on]
          .filter((id) => id === "commandcode" || id === "codex")
          .map((id) => ({
            id,
            checkedAt: t,
            accounts: [{ label: "sarel", windows: [] }],
          }));
      },
    });
    expect(await usage.list()).toEqual([]);
    expect(reads).toBe(1);
    // Flipped off and on twenty times within the 30 s floor: one read, the first.
    for (let k = 0; k < 20; k++) {
      if (on.has("commandcode")) on.delete("commandcode");
      else on.add("commandcode");
      await usage.list();
      t += 1_000;
    }
    expect(reads).toBe(1);
    // Past the floor, a brain on now and absent from the read is read for, once,
    // long before the 5-minute cache would have run out.
    t = NOW + USAGE_MIN_REFRESH_MS;
    on.add("commandcode");
    expect((await usage.list()).map((s) => s.id)).toEqual(["commandcode"]);
    expect(reads).toBe(2);
    await usage.list();
    expect(reads).toBe(2);
    // Switching one off never reads: it just drops out.
    t += USAGE_MIN_REFRESH_MS;
    on.delete("commandcode");
    expect(await usage.list()).toEqual([]);
    expect(reads).toBe(2);
    // And one switched back on that the read already had is served from it.
    on.add("commandcode");
    expect((await usage.list()).map((s) => s.id)).toEqual(["commandcode"]);
    expect(reads).toBe(2);
    // A different brain, new to the read, does trigger one.
    on.add("codex");
    expect((await usage.list()).map((s) => s.id)).toEqual([
      "codex",
      "commandcode",
    ]);
    expect(reads).toBe(3);
  });

  test("two lists at once share one round of provider calls", async () => {
    const { m, asked } = proxy([cred({})]);
    const usage = subscriptionUsage({
      management: () => m,
      enabled: () => true,
    });
    await Promise.all([usage.list(), usage.list(true)]);
    expect(asked).toHaveLength(1);
  });

  test("other brains' usage joins in only when that brain is on and stays in sidebar order", async () => {
    const on = new Set<SubscriptionId>(["commandcode", "antigravity"]);
    const usage = subscriptionUsage({
      management: () => null,
      enabled: (id) => on.has(id),
      now: () => NOW,
      extra: async () => [
        {
          id: "commandcode",
          checkedAt: NOW,
          accounts: [{ label: "sarel", windows: [] }],
        },
        {
          id: "antigravity",
          checkedAt: NOW,
          accounts: [
            {
              label: "Antigravity",
              windows: [{ name: "Gemini 5-hour", usedPercent: 10 }],
            },
          ],
        },
        {
          id: "grok",
          checkedAt: NOW,
          accounts: [{ label: "g", windows: [] }],
        },
      ],
    });
    expect((await usage.list()).map((s) => s.id)).toEqual([
      "antigravity",
      "commandcode",
    ]);
    on.delete("antigravity");
    expect((await usage.list()).map((s) => s.id)).toEqual(["commandcode"]);
  });

  test("a renamed account is shown under its brain name, and two slots on one login stay two (Sol, #507)", async () => {
    const { m } = proxy([
      cred({ name: "claude-default.json", email: "a@example.com" }),
      cred({ name: "claude-a-2.json", email: "a@example.com", authIndex: "2" }),
      cred({ name: "claude-a-3.json", email: "z@example.com", authIndex: "3" }),
    ]);
    const out = await subscriptionUsage({
      management: () => m,
      enabled: () => true,
      labels: async () =>
        new Map([
          ["claude-default.json", "Work"],
          ["claude-a-2.json", "Home"],
        ]),
      now: () => NOW,
    }).list();
    // A credential the Hub has no name for keeps its email.
    expect(out[0]?.accounts.map((a) => a.label)).toEqual([
      "Home",
      "Work",
      "z@example.com",
    ]);
  });

  test("a source that hangs is left out at the deadline, through the client's request, and the healthy ones still answer (Sol, #507)", async () => {
    // The client gives up after 15 s (`requestTimeoutMs`); the read must answer before it.
    expect(USAGE_READ_DEADLINE_MS).toBeLessThan(15_000);
    // Grok and Antigravity give up on their own first, so a hung read reads as unavailable,
    // not as missing.
    expect(GROK_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);
    expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);
    const { m } = proxy([cred({})]);
    const usage = subscriptionUsage({
      management: () => m,
      enabled: () => true,
      extra: () => new Promise<never>(() => {}),
      deadlineMs: 30,
      now: () => NOW,
    });
    const users = { get: () => ({ role: "owner", disabled: false }) };
    const handler = usageHandler(usage, { users } as never);
    const call = handler.client?.methods?.["usage.subscriptions"] as (
      conn: ClientConnection,
      params: { refresh?: boolean },
    ) => Promise<{ subscriptions: { id: string }[] }>;
    const started = performance.now();
    const out = await call(
      { identity: { userId: "owner" } } as unknown as ClientConnection,
      {},
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(out.subscriptions.map((s) => s.id)).toEqual(["claude-code"]);
  });

  test("only the owner may read usage", async () => {
    const users = {
      get: (id: string) =>
        id === "owner"
          ? { role: "owner", disabled: false }
          : { role: "member", disabled: false },
    };
    const handler = usageHandler({ list: async () => [] }, { users } as never);
    const call = handler.client?.methods?.["usage.subscriptions"] as (
      conn: ClientConnection,
      params: { refresh?: boolean },
    ) => Promise<unknown>;
    const as = (userId: string) =>
      ({ identity: { userId } }) as unknown as ClientConnection;
    expect(await call(as("owner"), {})).toEqual({ subscriptions: [] });
    await expect(call(as("member"), {})).rejects.toThrow("not allowed");
  });
});
