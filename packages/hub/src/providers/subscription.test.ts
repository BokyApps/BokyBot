import { describe, expect, test } from "bun:test";
import {
  type Bot,
  ClientToHub,
  ErrorCode,
  type Provider,
  type ProviderId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  type FakeChatGptOptions,
  type FakeSubscriptionOptions,
  fakeChatGptServer,
  fakeSubscriptionServer,
} from "../../testing/providers/fake-subscription.ts";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { buildModelIdentity } from "../agent/prompt.ts";
import type { ClientConnection } from "../connection.ts";
import { createProviderService } from "./manage.ts";
import {
  REFRESH_EARLY_MS,
  type SubscriptionConfig,
  TOKEN_KIND,
} from "./subscription.ts";

const { collect } = mockLlm;
const T0 = 1_800_000_000_000;
const ON: SubscriptionConfig = {
  disabled: [],
  clientIds: { xai: "hub-xai-client" },
};

function fakeVault() {
  const store = new Map<string, { kind: string; value: string }>();
  let n = 0;
  return {
    store,
    put(userId: UserId, kind: string, value: string) {
      const ref = `vault:${++n}`;
      store.set(`${userId} ${ref}`, { kind, value });
      return ref;
    },
    get: (userId: UserId, ref: string) =>
      store.get(`${userId} ${ref}`)?.value ?? null,
    delete: (userId: UserId, ref: string) => store.delete(`${userId} ${ref}`),
  };
}

function harness(
  opts: {
    config?: SubscriptionConfig;
    server?: FakeSubscriptionOptions;
    codex?: FakeChatGptOptions;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const vault = fakeVault();
  const { lines, logger } = captureLogs();
  const xai = fakeSubscriptionServer(opts.server);
  const clock = { t: T0 };
  const openai = fakeChatGptServer({ ...opts.codex, now: () => clock.t });
  const make = (config: SubscriptionConfig) =>
    createProviderService({
      storage,
      vault,
      logger,
      fetch: (url, init) =>
        /(^|\.)(openai|chatgpt)\.com$/.test(new URL(url).hostname)
          ? openai.fetch(url, init)
          : xai.fetch(url, init),
      lookup: async () => ["93.184.216.34"],
      now: () => clock.t,
      subscriptions: config,
      testTimeoutMs: 2000,
    });
  let service = make(opts.config ?? ON);
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;

  async function call<M extends keyof typeof ClientToHub>(
    userId: UserId,
    method: M,
    params: unknown,
  ): Promise<ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>> {
    const handler = (
      service.handler.client.methods as Record<
        string,
        (c: ClientConnection, p: unknown) => unknown
      >
    )[method];
    if (!handler) throw new Error(`no handler for ${method}`);
    const result = await handler(
      conn(userId),
      ClientToHub[method].params.parse(params),
    );
    return ClientToHub[method].result.parse(result) as ReturnType<
      (typeof ClientToHub)[M]["result"]["parse"]
    >;
  }

  async function failure(fn: () => Promise<unknown>): Promise<RpcError> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
    throw new Error("expected an RpcError");
  }

  /** Starts and finishes a sign-in for `userId`; returns the new provider's view. */
  async function signIn(
    userId: UserId,
    name = "My Grok",
    subscription: "xai" | "openai" = "xai",
  ) {
    const started = await call(userId, "provider.signIn", {
      subscription,
      name,
    });
    clock.t += started.intervalMs;
    for (let i = 0; i < 10; i++) {
      const polled = await call(userId, "provider.signInPoll", {
        signInId: started.signInId,
      });
      if (polled.status === "ok") return polled.provider;
      if (polled.status !== "pending")
        throw new Error(`sign-in ${polled.status}`);
      clock.t += started.intervalMs;
    }
    throw new Error("sign-in never finished");
  }

  /** Points `userId`'s seeded bot at `providerId` and resolves the model a run would use. */
  function resolve(userId: UserId, providerId: ProviderId) {
    const tenant = userId === alice.user.id ? alice : bob;
    storage.bots.update(userId, tenant.bot.id, {
      model: { providerId, model: "grok-4" },
    });
    const bot = storage.bots.get(userId, tenant.bot.id);
    if (!bot) throw new Error("no bot");
    return service.resolveModel(userId, bot);
  }

  return {
    storage,
    alice,
    bob,
    vault,
    lines,
    xai,
    openai,
    clock,
    call,
    failure,
    signIn,
    resolve,
    resolveBot: (userId: UserId, bot: Bot) => service.resolveModel(userId, bot),
    capabilityFetch: (p: Provider) => service.capabilityFetch(p),
    restart(config: SubscriptionConfig) {
      service = make(config);
    },
  };
}

const ask = {
  model: "grok-4",
  messages: [{ role: "user" as const, content: "hi" }],
};

/** The resolved model, or a failed test: a null here is the bug under test, not a skip. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error("expected a value");
  return value;
}

describe("H-17 provider.subscriptions", () => {
  test("lists Grok and ChatGPT, available with the providers' own CLI clients unless switched off (Sarel 2026-10-10)", async () => {
    const plain = harness({ config: { disabled: [], clientIds: {} } });
    expect(
      await plain.call(plain.alice.user.id, "provider.subscriptions", {}),
    ).toEqual({
      subscriptions: [
        {
          subscription: "xai",
          label: "Grok (SuperGrok / X Premium)",
          availability: "available",
        },
        {
          subscription: "openai",
          label: "ChatGPT (Plus / Pro)",
          availability: "available",
        },
      ],
    });
    const killed = harness({
      config: { disabled: ["xai"], clientIds: ON.clientIds },
    });
    const k = await killed.call(
      killed.alice.user.id,
      "provider.subscriptions",
      {},
    );
    expect(k.subscriptions[0]?.availability).toBe("disabled");
    expect(k.subscriptions[1]?.availability).toBe("available");
  });
});

describe("H-17 sign-in (device grant)", () => {
  test("start shows the provider's code and page; polling finishes with a private oauth provider", async () => {
    const h = harness({ server: { pendingPolls: 1 } });
    const started = await h.call(h.alice.user.id, "provider.signIn", {
      subscription: "xai",
      name: "My Grok",
    });
    expect(started).toMatchObject({
      userCode: "WXYZ-1234",
      verificationUri: "https://accounts.x.ai/device",
      intervalMs: 5000,
      expiresAt: T0 + 900_000,
    });
    const deviceCall = h.xai.requests[0];
    expect(deviceCall?.form?.get("client_id")).toBe("hub-xai-client");

    h.clock.t += 5000;
    expect(
      await h.call(h.alice.user.id, "provider.signInPoll", {
        signInId: started.signInId,
      }),
    ).toEqual({ status: "pending" });
    h.clock.t += 5000;
    const done = await h.call(h.alice.user.id, "provider.signInPoll", {
      signInId: started.signInId,
    });
    expect(done).toMatchObject({
      status: "ok",
      provider: {
        name: "My Grok",
        kind: "openai-compatible",
        auth: "oauth",
        subscription: "xai",
        baseUrl: "https://api.x.ai/v1",
        scope: "user",
        mine: true,
        hasKey: true,
      },
    });
    // The tokens are in the vault, as one bundle under the user who signed in.
    const entries = [...h.vault.store.entries()];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.[0].startsWith(h.alice.user.id)).toBe(true);
    expect(entries[0]?.[1].kind).toBe(TOKEN_KIND);
    // A finished sign-in can't be polled again.
    const again = await h.failure(() =>
      h.call(h.alice.user.id, "provider.signInPoll", {
        signInId: started.signInId,
      }),
    );
    expect(again.code).toBe(ErrorCode.NotFound);
  });

  test("polling faster than the provider's interval never calls the token endpoint", async () => {
    const h = harness({ server: { pendingPolls: 5 } });
    const started = await h.call(h.alice.user.id, "provider.signIn", {
      subscription: "xai",
      name: "g",
    });
    for (let i = 0; i < 20; i++) {
      expect(
        await h.call(h.alice.user.id, "provider.signInPoll", {
          signInId: started.signInId,
        }),
      ).toEqual({ status: "pending" });
    }
    const tokenCalls = h.xai.requests.filter((r) =>
      r.url.endsWith("/oauth2/token"),
    );
    expect(tokenCalls).toHaveLength(0);
  });

  test("switched off: sign-in is Forbidden and nothing is sent", async () => {
    for (const config of [
      { disabled: ["xai" as const], clientIds: ON.clientIds },
      { disabled: ["xai" as const], clientIds: {} },
    ]) {
      const h = harness({ config });
      const err = await h.failure(() =>
        h.call(h.alice.user.id, "provider.signIn", {
          subscription: "xai",
          name: "g",
        }),
      );
      expect(err.code).toBe(ErrorCode.Forbidden);
      expect(h.xai.requests).toHaveLength(0);
    }
  });
});

describe("H-17 using a subscription", () => {
  test("provider.test lists the models with the access token, against the fixed endpoint", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
      chatModel: "grok-4",
    });
    expect(result).toMatchObject({
      ok: true,
      models: ["grok-4", "grok-4-mini"],
      chat: { ok: true },
    });
    const models = h.xai.requests.find(
      (r) => r.url === "https://api.x.ai/v1/models",
    );
    expect(models?.authorization).toBe(`Bearer ${h.xai.access}`);
  });

  test("provider.test sends no F1 probe for a subscription: its list already proved the token", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    const before = h.xai.requests.length;
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toEqual({
      ok: true,
      models: ["grok-4", "grok-4-mini"],
      modelFilter: { mode: "all_except", ids: [] },
    });
    expect(h.xai.requests.slice(before).map((r) => r.url)).toEqual([
      "https://api.x.ai/v1/models",
    ]);
  });

  test("a run streams through the Responses API and is audited under the user who spends it", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    const resolved = h.resolve(h.alice.user.id, provider.id as ProviderId);
    expect(resolved).not.toBeNull();
    const events = await collect(must(resolved).llm.stream(ask));
    expect(events).toContainEqual({ type: "text", text: "OK" });
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    const rows = h.storage.audit.list(h.alice.user.id, {});
    const row = rows.find((r) => r.kind === "provider.subscription");
    expect(row).toMatchObject({ status: "used", botId: h.alice.bot.id });
    expect(row?.detail).toMatchObject({
      providerId: provider.id,
      subscription: "xai",
      shared: false,
    });
  });

  test("near expiry the token is refreshed once, rotated in the vault, and the old entry deleted", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    const before = h.storage.providers.get(
      h.alice.user.id,
      provider.id as ProviderId,
    );
    const firstAccess = h.xai.access;
    h.clock.t += 3600_000 - REFRESH_EARLY_MS + 1;
    const resolved = h.resolve(h.alice.user.id, provider.id as ProviderId);
    // Two runs at once share one refresh: a rotating provider must never see one twice.
    const [a, b] = await Promise.all([
      collect(must(resolved).llm.stream(ask)),
      collect(must(resolved).llm.stream(ask)),
    ]);
    expect(a.at(-1)).toEqual({ type: "done", reason: "stop" });
    expect(b.at(-1)).toEqual({ type: "done", reason: "stop" });
    expect(h.xai.refreshesPresented).toHaveLength(1);
    expect(h.xai.reuseDetected).toBe(false);
    expect(h.xai.access).not.toBe(firstAccess);
    const after = h.storage.providers.get(
      h.alice.user.id,
      provider.id as ProviderId,
    );
    expect(after?.secretRef).not.toBe(before?.secretRef);
    expect(h.vault.get(h.alice.user.id, before?.secretRef ?? "")).toBeNull();
    expect(h.vault.store.size).toBe(1);
  });

  test("a token the provider stopped accepting (401) is refreshed and the call retried", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    h.xai.expireAccess();
    const resolved = h.resolve(h.alice.user.id, provider.id as ProviderId);
    const events = await collect(must(resolved).llm.stream(ask));
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    expect(h.xai.refreshesPresented).toHaveLength(1);
  });

  test("a revoked sign-in ends the run with 'sign in again', and later runs too", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    h.xai.state.revoked = true;
    h.xai.expireAccess();
    const resolved = h.resolve(h.alice.user.id, provider.id as ProviderId);
    const events = await collect(must(resolved).llm.stream(ask));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "bad_key" });
    expect(JSON.stringify(events)).toContain("sign in again");
  });

  test("a tier refused at inference (403) tells the user to add an API key (S-02)", async () => {
    const h = harness({ server: { forbidInference: true } });
    const provider = await h.signIn(h.alice.user.id);
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested).toMatchObject({
      ok: false,
      error: { code: "subscription_refused" },
    });
    const resolved = h.resolve(h.alice.user.id, provider.id as ProviderId);
    const events = await collect(must(resolved).llm.stream(ask));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "bad_key" });
    expect(JSON.stringify(events.at(-1))).toContain("API key");
  });

  test("the kill switch stops a stored sign-in from producing tokens after a restart", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    h.restart({ disabled: ["xai"], clientIds: ON.clientIds });
    expect(h.resolve(h.alice.user.id, provider.id as ProviderId)).toBeNull();
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested).toMatchObject({ ok: false, error: { code: "signed_out" } });
  });

  test("removing the provider deletes its tokens", async () => {
    const h = harness();
    const provider = await h.signIn(h.alice.user.id);
    expect(h.vault.store.size).toBe(1);
    expect(
      await h.call(h.alice.user.id, "provider.remove", {
        providerId: provider.id,
      }),
    ).toEqual({ removed: true });
    expect(h.vault.store.size).toBe(0);
  });
});

describe("DF-11 reasoning effort on a ChatGPT subscription", () => {
  test("a bot set to high keeps it across a restart and the Codex backend is sent reasoning.effort high", async () => {
    const h = harness();
    const user = h.alice.user.id;
    const provider = await h.signIn(user, "ChatGPT", "openai");
    h.storage.bots.update(user, h.alice.bot.id, {
      model: { providerId: provider.id as ProviderId, model: "gpt-6-luna" },
      reasoningEffort: "high",
    });
    // A fresh service reads only what was stored, as after a Hub restart.
    h.restart(ON);
    const bot = must(h.storage.bots.get(user, h.alice.bot.id));
    expect(bot.reasoningEffort).toBe("high");
    const resolved = must(h.resolveBot(user, bot));
    expect(resolved.reasoningEffort).toBe("high");
    const events = await collect(
      resolved.llm.stream({
        model: resolved.model,
        reasoningEffort: must(resolved.reasoningEffort),
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    const call = h.openai.requests.find(
      (r) => r.url === "https://chatgpt.com/backend-api/codex/responses",
    );
    expect(JSON.parse(must(call).body)).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "high" },
    });
  });
});

describe("DF-21 live subscription capabilities", () => {
  test("the first run after restart waits for live levels and clamps a saved override without a picker read", async () => {
    const models = [
      {
        slug: "gpt-6-luna",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        default_reasoning_level: "high",
      },
    ];
    const h = harness({ codex: { models } });
    try {
      const user = h.alice.user.id;
      const provider = await h.signIn(user, "ChatGPT", "openai");
      await h.call(user, "provider.test", { providerId: provider.id });
      const bot = must(
        h.storage.bots.update(user, h.alice.bot.id, {
          model: { providerId: provider.id, model: "gpt-6-luna" },
          reasoningEffort: "max",
        }),
      );
      h.restart(ON);
      const resolved = must(h.resolveBot(user, bot));
      const events = await collect(
        resolved.llm.stream({
          model: resolved.model,
          reasoningEffort: must(resolved.reasoningEffort),
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
      const sent = must(
        h.openai.requests.find((r) => r.url.endsWith("/codex/responses")),
      );
      expect(JSON.parse(sent.body).reasoning).toEqual({ effort: "high" });
      expect(h.storage.bots.get(user, bot.id)?.reasoningEffort).toBe("max");

      // A later run must also wait when the catalog expires, without visiting Settings.
      models[0] = {
        slug: "gpt-6-luna",
        supported_reasoning_levels: [{ effort: "low" }],
        default_reasoning_level: "low",
      };
      h.clock.t += 60 * 60 * 1000;
      const next = must(h.resolveBot(user, bot));
      await collect(
        next.llm.stream({
          model: next.model,
          reasoningEffort: must(next.reasoningEffort),
          messages: [{ role: "user", content: "hi again" }],
        }),
      );
      const requests = h.openai.requests.filter((r) =>
        r.url.endsWith("/codex/responses"),
      );
      expect(requests).toHaveLength(2);
      expect(JSON.parse(must(requests.at(-1)).body).reasoning).toEqual({
        effort: "low",
      });
    } finally {
      h.storage.close();
    }
  });

  test("the catalog controls the picker, sent effort and self-knowledge, survives a restart and refreshes after its TTL", async () => {
    const models: unknown[] = [
      {
        slug: "gpt-6-luna",
        supported_reasoning_levels: [
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ].map((effort) => ({ effort, description: "provider label" })),
        default_reasoning_level: "medium",
      },
    ];
    const h = harness({ codex: { models } });
    try {
      const user = h.alice.user.id;
      const provider = await h.signIn(user, "ChatGPT", "openai");
      const listed = await h.call(user, "provider.test", {
        providerId: provider.id,
      });
      expect(listed.reasoning?.["gpt-6-luna"]).toEqual({
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        default: "medium",
      });
      const bot = must(
        h.storage.bots.update(user, h.alice.bot.id, {
          model: { providerId: provider.id, model: "gpt-6-luna" },
          reasoningEffort: "max",
        }),
      );
      h.restart(ON);
      const fresh = await h.call(user, "provider.list", {});
      expect(
        fresh.providers.find((p) => p.id === provider.id)?.reasoning,
      ).toEqual(listed.reasoning);
      const inherited = must(
        h.storage.bots.update(user, bot.id, { reasoningEffort: null }),
      );
      const inheritedModel = must(h.resolveBot(user, inherited));
      expect(inheritedModel.reasoningEffort).toBe("medium");
      expect(buildModelIdentity(bot.name, inheritedModel)).toContain(
        "Effective reasoning effort: medium",
      );
      h.storage.bots.update(user, bot.id, { reasoningEffort: "max" });
      const count = () =>
        h.openai.requests.filter((r) => r.url.includes("/codex/models")).length;
      const reads = count();
      await h.call(user, "provider.list", {});
      expect(count()).toBe(reads);
      const resolved = must(h.resolveBot(user, bot));
      expect(buildModelIdentity(bot.name, resolved)).toContain(
        "Effective reasoning effort: max",
      );
      await collect(
        resolved.llm.stream({
          model: resolved.model,
          reasoningEffort: must(resolved.reasoningEffort),
          messages: [
            { role: "user", content: "what reasoning level are you on?" },
          ],
        }),
      );
      const sent = must(
        h.openai.requests.find((r) => r.url.endsWith("/codex/responses")),
      );
      expect(JSON.parse(sent.body).reasoning).toEqual({ effort: "max" });
      models[0] = {
        slug: "gpt-6-luna",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        default_reasoning_level: "high",
      };
      h.clock.t += 60 * 60 * 1000;
      const refreshed = await h.call(user, "provider.list", {});
      expect(count()).toBe(reads + 1);
      expect(
        refreshed.providers.find((p) => p.id === provider.id)?.reasoning?.[
          "gpt-6-luna"
        ],
      ).toEqual({ levels: ["low", "high"], default: "high" });
      expect(h.resolveBot(user, bot)?.reasoningEffort).toBe("high");
      expect(h.storage.bots.get(user, bot.id)?.reasoningEffort).toBe("max");
      // An empty live list is authoritative too: it must clear the old capabilities.
      models[0] = { slug: "gpt-6-luna", supported_reasoning_levels: [] };
      const cleared = await h.call(user, "provider.test", {
        providerId: provider.id,
      });
      expect(cleared.reasoning).toBeUndefined();
      expect(h.resolveBot(user, bot)?.reasoningEffort).toBeUndefined();
      expect(h.storage.bots.get(user, bot.id)?.reasoningEffort).toBe("max");
    } finally {
      h.storage.close();
    }
  });
});

test("capabilities share the subscription token refresh and kill switch and ignore the row's URL", async () => {
  const h = harness();
  const view = await h.signIn(h.alice.user.id);
  const p = h.storage.providers.get(h.alice.user.id, view.id);
  if (!p) throw new Error("missing provider");
  h.storage.providers.update(h.alice.user.id, p.id, {
    baseUrl: "https://evil.example/v1",
  });
  const fetch = h.capabilityFetch(p);
  await fetch("https://api.x.ai/v1/models", {});
  expect(h.xai.requests.at(-1)?.authorization).toBe(`Bearer ${h.xai.access}`);
  h.xai.expireAccess();
  await fetch("https://api.x.ai/v1/models", {});
  expect(h.xai.refreshesPresented).toHaveLength(1);
  expect(h.xai.requests.at(-1)?.authorization).toBe(`Bearer ${h.xai.access}`);
  expect(h.xai.reuseDetected).toBe(false);
  h.xai.state.revoked = true;
  h.xai.expireAccess();
  expect((await fetch("https://api.x.ai/v1/models", {})).status).toBe(401);
  h.restart({ ...ON, disabled: ["xai"] });
  await expect(
    h.capabilityFetch(p)("https://api.x.ai/v1/tts", {}),
  ).rejects.toThrow();
  expect(h.lines.join(" ")).not.toContain(h.xai.access);
});
