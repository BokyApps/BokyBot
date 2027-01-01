import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newId,
  type SubscriptionId,
  type SubscriptionUsage,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { ANTIGRAVITY_USAGE_TIMEOUT_MS } from "./antigravity-usage.ts";
import {
  CLAUDE_USAGE_TIMEOUT_MS,
  CLAUDE_USAGE_URL,
  claudePlanUsage,
} from "./claude-usage.ts";
import { GROK_USAGE_TIMEOUT_MS } from "./grok-usage.ts";
import {
  claudeWindows,
  type listApiBrainUsage,
  subscriptionUsage,
  USAGE_MIN_REFRESH_MS,
  USAGE_READ_DEADLINE_MS,
  USAGE_TTL_MS,
  usageHandler,
} from "./usage.ts";

const NOW = Date.parse("2026-11-06T10:00:00Z");

/** Shapes as the provider answered on 2026-11-06 (values made up). */
const CLAUDE = {
  five_hour: { utilization: 37.4, resets_at: "2026-11-06T13:00:00+00:00" },
  seven_day: { utilization: 12, resets_at: "2026-11-10T08:00:00+00:00" },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 3, resets_at: null },
  extra_usage: { is_enabled: false },
};

const sub = (id: SubscriptionId, label = "sarel"): SubscriptionUsage => ({
  id,
  checkedAt: NOW,
  accounts: [{ label, windows: [] }],
});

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

  test("odd values from a provider are clamped or dropped, never passed on", () => {
    expect(
      claudeWindows({
        five_hour: { utilization: 250, resets_at: "not a date" },
        seven_day: { utilization: "12" },
        seven_day_opus: { utilization: Number.NaN },
      }),
    ).toEqual([{ name: "5-hour", usedPercent: 100 }]);
    expect(claudeWindows("<html>")).toEqual([]);
  });
});

describe("OB-28 Claude Code plan usage, straight from the account's login", () => {
  async function home(credentials: unknown) {
    const dir = await mkdtemp(join(tmpdir(), "claude-usage-"));
    if (credentials !== undefined)
      await writeFile(
        join(dir, ".credentials.json"),
        JSON.stringify(credentials),
      );
    return dir;
  }
  const login = (over: Record<string, unknown> = {}) => ({
    claudeAiOauth: {
      accessToken: "sk-ant-oat-secret",
      refreshToken: "sk-ant-ort-secret",
      expiresAt: NOW + 3_600_000,
      ...over,
    },
  });

  test("asks Anthropic's own usage route with the account's token, and reads its windows", async () => {
    const dir = await home(login());
    const asked: { url: string; init: RequestInit }[] = [];
    const windows = await claudePlanUsage({
      home: dir,
      now: () => NOW,
      fetch: async (url, init) => {
        asked.push({ url, init });
        return new Response(JSON.stringify(CLAUDE));
      },
    });
    expect(windows?.map((w) => w.name)).toEqual([
      "5-hour",
      "Weekly",
      "Weekly Sonnet",
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.url).toBe(CLAUDE_USAGE_URL);
    expect(new URL(CLAUDE_USAGE_URL).origin).toBe("https://api.anthropic.com");
    expect(asked[0]?.init.redirect).toBe("error");
    const headers = (asked[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-ant-oat-secret");
    // The refresh token never leaves the file.
    expect(JSON.stringify(asked)).not.toContain("sk-ant-ort-secret");
    await rm(dir, { recursive: true, force: true });
  });

  test("no login, a run-out token, a refusal or an odd answer is null, and nothing is sent without a token", async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response("nope", { status: 401 });
    };
    const none = await home(undefined);
    expect(await claudePlanUsage({ home: none, fetch, now: () => NOW })).toBe(
      null,
    );
    const expired = await home(login({ expiresAt: NOW - 1 }));
    expect(
      await claudePlanUsage({ home: expired, fetch, now: () => NOW }),
    ).toBe(null);
    const apiKey = await home({ primaryApiKey: "x" });
    expect(await claudePlanUsage({ home: apiKey, fetch, now: () => NOW })).toBe(
      null,
    );
    expect(calls).toBe(0);
    const refused = await home(login());
    expect(
      await claudePlanUsage({ home: refused, fetch, now: () => NOW }),
    ).toBe(null);
    expect(
      await claudePlanUsage({
        home: refused,
        now: () => NOW,
        fetch: async () => new Response("<html>"),
      }),
    ).toBe(null);
    for (const d of [none, expired, apiKey, refused])
      await rm(d, { recursive: true, force: true });
  });

  test("a login file that is a link is never followed, so nothing is sent", async () => {
    const elsewhere = await home(login());
    const dir = await home(undefined);
    await symlink(
      join(elsewhere, ".credentials.json"),
      join(dir, ".credentials.json"),
    );
    let calls = 0;
    expect(
      await claudePlanUsage({
        home: dir,
        now: () => NOW,
        fetch: async () => {
          calls++;
          return new Response(JSON.stringify(CLAUDE));
        },
      }),
    ).toBe(null);
    expect(calls).toBe(0);
    for (const d of [elsewhere, dir])
      await rm(d, { recursive: true, force: true });
  });

  test("normalizes expiresAt in epoch seconds as well as milliseconds", async () => {
    const nowSec = Math.floor(NOW / 1000);
    const validSecDir = await home(login({ expiresAt: nowSec + 3600 }));
    const expiredSecDir = await home(login({ expiresAt: nowSec - 10 }));
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response(JSON.stringify(CLAUDE));
    };
    const valid = await claudePlanUsage({
      home: validSecDir,
      fetch,
      now: () => NOW,
    });
    expect(valid?.map((w) => w.name)).toEqual([
      "5-hour",
      "Weekly",
      "Weekly Sonnet",
    ]);
    expect(calls).toBe(1);
    const expired = await claudePlanUsage({
      home: expiredSecDir,
      fetch,
      now: () => NOW,
    });
    expect(expired).toBeNull();
    expect(calls).toBe(1);
    for (const d of [validSecDir, expiredSecDir])
      await rm(d, { recursive: true, force: true });
  });
});

describe("OB-28 subscription usage", () => {
  test("each brain's own reader joins in only when that brain is on, in sidebar order", async () => {
    const on = new Set<SubscriptionId>(["commandcode", "antigravity", "grok"]);
    const usage = subscriptionUsage({
      enabled: (id) => on.has(id),
      now: () => NOW,
      sources: [
        async () => sub("commandcode"),
        async () => ({
          id: "antigravity",
          checkedAt: NOW,
          accounts: [
            {
              label: "Antigravity",
              windows: [{ name: "Gemini 5-hour", usedPercent: 10 }],
            },
          ],
        }),
        async () => sub("grok", "g"),
        async () => sub("claude-code"),
        async () => null,
      ],
    });
    expect((await usage.list()).map((s) => s.id)).toEqual([
      "grok",
      "antigravity",
      "commandcode",
    ]);
    on.delete("antigravity");
    expect((await usage.list()).map((s) => s.id)).toEqual([
      "grok",
      "commandcode",
    ]);
  });

  test("a reader that fails is left out, beside one that answers", async () => {
    const out = await subscriptionUsage({
      enabled: () => true,
      sources: [
        async () => {
          throw new Error("boom");
        },
        async () => sub("codex"),
      ],
    }).list();
    expect(out.map((s) => s.id)).toEqual(["codex"]);
  });

  test("answers are cached for five minutes, and a refresh asks again at most every 30 seconds", async () => {
    let t = NOW;
    let reads = 0;
    const usage = subscriptionUsage({
      enabled: () => true,
      now: () => t,
      sources: [
        async () => {
          reads++;
          return sub("claude-code");
        },
      ],
    });
    await usage.list();
    await usage.list();
    await usage.list(true);
    expect(reads).toBe(1);
    t += USAGE_MIN_REFRESH_MS;
    await usage.list(true);
    expect(reads).toBe(2);
    t += USAGE_TTL_MS;
    await usage.list();
    expect(reads).toBe(3);
  });

  test("a brain turned off after a read loses its bars at once, cached or shared (Sol, #407)", async () => {
    let on = true;
    const usage = subscriptionUsage({
      enabled: () => on,
      now: () => NOW,
      sources: [async () => sub("claude-code")],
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
      enabled: (id) => on.has(id),
      now: () => t,
      sources: [
        async () => {
          reads++;
          return on.has("commandcode") ? sub("commandcode") : null;
        },
        async () => (on.has("codex") ? sub("codex") : null),
      ],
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
    let reads = 0;
    const usage = subscriptionUsage({
      enabled: () => true,
      sources: [
        async () => {
          reads++;
          return sub("claude-code");
        },
      ],
    });
    await Promise.all([usage.list(), usage.list(true)]);
    expect(reads).toBe(1);
  });

  test("a source that hangs is left out at the deadline, through the client's request, and the healthy ones still answer (Sol, #507)", async () => {
    // The client gives up after 15 s (`requestTimeoutMs`); the read must answer before it.
    expect(USAGE_READ_DEADLINE_MS).toBeLessThan(15_000);
    // Each reader gives up on its own first, so a hung read reads as unavailable, not as
    // missing.
    expect(GROK_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);
    expect(ANTIGRAVITY_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);
    expect(CLAUDE_USAGE_TIMEOUT_MS).toBeLessThan(USAGE_READ_DEADLINE_MS);
    const usage = subscriptionUsage({
      enabled: () => true,
      sources: [
        async () => sub("claude-code"),
        () => new Promise<never>(() => {}),
      ],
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

  test("usage.apiBrains gives brain owners combined shared-brain usage, keeps recipients strictly self-scoped, and excludes subscription providers", async () => {
    const storage = memoryStorage();
    try {
      const owner = seedTenant(storage, "owner", "owner");
      const member = seedTenant(storage, "member", "member");
      const carol = seedTenant(storage, "carol", "member");
      const DAY = 86_400_000;
      const AT = T0 + 100 * DAY;

      const openrouter = storage.providers.create(owner.user.id, {
        id: newId("provider"),
        scope: "user",
        kind: "openai-compatible",
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        auth: "api_key",
        models: ["anthropic/claude-sonnet-5-6"],
        enabled: true,
        createdAt: T0 + 1,
      });
      storage.providers.create(owner.user.id, {
        id: newId("provider"),
        scope: "user",
        kind: "openai-compatible",
        name: "Disabled API",
        baseUrl: "https://api.example.com/v1",
        auth: "api_key",
        models: ["m1"],
        enabled: false,
        createdAt: T0 + 2,
      });
      storage.providers.create(owner.user.id, {
        id: newId("provider"),
        scope: "user",
        kind: "openai-compatible",
        name: "ChatGPT Sub",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        auth: "oauth",
        subscription: "openai",
        models: ["gpt-5"],
        enabled: true,
        createdAt: T0 + 3,
      });
      storage.providers.create(owner.user.id, {
        id: newId("provider"),
        scope: "user",
        kind: "openai-compatible",
        name: "OpenCode Go",
        baseUrl: "https://opencode.ai/zen/go/v1",
        auth: "api_key",
        models: ["glm-5"],
        enabled: true,
        createdAt: T0 + 4,
      });

      storage.brainShares.upsert(owner.user.id, {
        brainId: `api:${openrouter.id}`,
        targetKind: "user",
        targetUserId: member.user.id,
        allowedModels: null,
        dailyLimitUsd: null,
        monthlyLimitUsd: null,
        at: T0 + 5,
      });
      const carolShare = storage.brainShares.upsert(owner.user.id, {
        brainId: `api:${openrouter.id}`,
        targetKind: "user",
        targetUserId: carol.user.id,
        allowedModels: null,
        dailyLimitUsd: null,
        monthlyLimitUsd: null,
        at: T0 + 6,
      });

      storage.runs.create(owner.user.id, {
        id: newId("run"),
        conversationId: owner.conversation.id,
        botId: owner.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: AT - 1_000,
        finishedAt: AT,
        brain: {
          kind: "api",
          providerId: openrouter.id,
          model: "anthropic/claude-sonnet-5-6",
        },
        usage: {
          inputTokens: 100_000,
          cachedInputTokens: 80_000,
          outputTokens: 20_000,
          costUsd: 5,
        },
      });

      storage.runs.create(member.user.id, {
        id: newId("run"),
        conversationId: member.conversation.id,
        botId: member.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: AT - 2_000,
        finishedAt: AT,
        brain: {
          kind: "api",
          providerId: openrouter.id,
          model: "anthropic/claude-sonnet-5-6",
        },
        usage: {
          inputTokens: 10_000,
          cachedInputTokens: 9_000,
          outputTokens: 1_000,
          costUsd: 0.25,
        },
      });

      storage.runs.create(carol.user.id, {
        id: newId("run"),
        conversationId: carol.conversation.id,
        botId: carol.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: AT - 3_000,
        finishedAt: AT,
        brain: {
          kind: "api",
          providerId: openrouter.id,
          model: "anthropic/claude-sonnet-5-6",
        },
        usage: {
          inputTokens: 90_000,
          cachedInputTokens: 11_000,
          outputTokens: 9_000,
          costUsd: 1.75,
        },
      });

      // Member's own private provider run -> must never appear for owner or carol.
      storage.runs.create(member.user.id, {
        id: newId("run"),
        conversationId: member.conversation.id,
        botId: member.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: AT - 4_000,
        finishedAt: AT,
        brain: {
          kind: "api",
          providerId: member.provider.id,
          model: "gpt-5",
        },
        usage: {
          inputTokens: 5_000,
          cachedInputTokens: 0,
          outputTokens: 500,
          costUsd: 0.1,
        },
      });

      const handler = usageHandler({ list: async () => [] }, storage, () => AT);
      const callApi = handler.client?.methods?.["usage.apiBrains"] as (
        conn: ClientConnection,
        params: { refresh?: boolean },
      ) => Promise<{
        apiBrains: ReturnType<typeof listApiBrainUsage>;
        checkedAt: number;
      }>;
      const as = (userId: string) =>
        ({ identity: { userId } }) as unknown as ClientConnection;

      // Owner (payer) sees combined spend, tokens, and weighted cache hit across all users.
      const ownerRes = await callApi(as(owner.user.id), {});
      expect(ownerRes.checkedAt).toBe(AT);
      expect(ownerRes.apiBrains.map((b) => b.label)).toEqual([
        owner.provider.name,
        "OpenRouter",
      ]);
      const ownerOr = ownerRes.apiBrains.find(
        (b) => b.providerId === openrouter.id,
      );
      expect(ownerOr?.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(ownerOr?.sharedBy).toBeUndefined();
      expect(ownerOr?.day.runCount).toBe(3);
      expect(ownerOr?.day.costUsd).toBe(7);
      expect(ownerOr?.day.totalTokens).toBe(230_000);
      expect(ownerOr?.day.cacheHitPct).toBe(50);

      // Recipient member sees strictly only their own runs and no private baseUrl.
      const memberRes = await callApi(as(member.user.id), { refresh: true });
      expect(memberRes.apiBrains.map((b) => b.label)).toEqual([
        member.provider.name,
        "OpenRouter",
      ]);
      const memberOr = memberRes.apiBrains.find(
        (b) => b.providerId === openrouter.id,
      );
      expect(memberOr?.baseUrl).toBeUndefined();
      expect(memberOr?.sharedBy).toBe(owner.user.displayName);
      expect(memberOr?.day.runCount).toBe(1);
      expect(memberOr?.day.costUsd).toBe(0.25);
      expect(memberOr?.day.totalTokens).toBe(11_000);
      expect(memberOr?.day.cacheHitPct).toBe(90);

      // Second recipient carol sees strictly only carol's own runs.
      const carolRes = await callApi(as(carol.user.id), {});
      const carolOr = carolRes.apiBrains.find(
        (b) => b.providerId === openrouter.id,
      );
      expect(carolOr?.baseUrl).toBeUndefined();
      expect(carolOr?.sharedBy).toBe(owner.user.displayName);
      expect(carolOr?.day.runCount).toBe(1);
      expect(carolOr?.day.costUsd).toBe(1.75);
      expect(carolOr?.day.totalTokens).toBe(99_000);
      expect(carolOr?.day.cacheHitPct).toBe(12.2);

      // Revoking carol's share hides the brain from carol while preserving owner's historical bill.
      storage.brainShares.remove(owner.user.id, carolShare.id);
      const carolAfterRevoke = await callApi(as(carol.user.id), {});
      expect(
        carolAfterRevoke.apiBrains.some((b) => b.providerId === openrouter.id),
      ).toBe(false);
      const ownerAfterRevoke = await callApi(as(owner.user.id), {});
      expect(
        ownerAfterRevoke.apiBrains.find((b) => b.providerId === openrouter.id)
          ?.day.costUsd,
      ).toBe(7);

      storage.users.update(member.user.id, { disabled: true });
      await expect(callApi(as(member.user.id), {})).rejects.toThrow(
        "not allowed",
      );
    } finally {
      storage.close();
    }
  });
});
