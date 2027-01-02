/**
 * Shared brains: a grant lends a model, never the key behind it. These are the abuse cases:
 * reading the owner's credentials, using a brain without a grant or after it was taken back,
 * asking for a model outside the grant, spending past a cap, seeing other people's spend, and
 * sharing a personal subscription without accepting the ban risk.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  botManager,
  type ClientConnection,
  createAccounts,
  createAgentLoop,
  createEventStream,
  createProviderService,
  silentLogger,
  thinkTool,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Bot,
  BRAIN_SHARE_DENIED_ERROR_CODE,
  BRAIN_SPEND_CAP_ERROR_CODE,
  ClientToHub,
  ErrorCode,
  newId,
  type ProviderId,
  RpcError,
  TOS_BAN_RISK_ERROR_CODE,
  type UserId,
  VERCEL_TOKEN_PASS_MODELS,
} from "@bokybot/protocol";
import { brainShareHandler } from "../../packages/hub/src/providers/brain-shares.ts";

const OWNER_KEY = "test-owner-key-0123456789";
const OWNER_URL = "https://owner-gateway.example/v1";
const NOON = Date.UTC(2026, 9, 15, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What one answer reports: 100k tokens in at $10 per 1M is exactly $1. */
const PRICES = {
  m1: { input: 10, output: 0, cachedInput: 10 },
  m2: { input: 10, output: 0, cachedInput: 10 },
};
const USAGE = { prompt_tokens: 100_000, completion_tokens: 1_000 };

type Answer = "text" | "tool";

const stores: ReturnType<typeof memoryStorage>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});

function sse(answer: Answer): Response {
  const delta =
    answer === "text"
      ? { content: "Lent reply" }
      : {
          tool_calls: [
            {
              index: 0,
              id: "call-1",
              function: { name: "think", arguments: '{"thought":"more"}' },
            },
          ],
        };
  const chunks = [
    { choices: [{ delta, finish_reason: null }] },
    {
      choices: [
        { delta: {}, finish_reason: answer === "text" ? "stop" : "tool_calls" },
      ],
    },
    { choices: [], usage: USAGE },
  ];
  const body = [...chunks.map((c) => JSON.stringify(c)), "[DONE]"]
    .map((data) => `data: ${data}\n\n`)
    .join("");
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

function household() {
  const storage = memoryStorage();
  stores.push(storage);
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const other = seedTenant(storage, "other");
  storage.providers.update(owner.user.id, owner.provider.id, {
    baseUrl: OWNER_URL,
    models: ["m1", "m2", "m-off"],
    modelFilter: { mode: "only", ids: ["m1", "m2"] },
  });
  const isOwner = (id: UserId) => id === owner.user.id;
  let clock = NOON;
  const now = () => clock;
  const requests: { key: string | null; body: string }[] = [];
  const answers: Answer[] = [];
  let beforeAnswer: () => void = () => {};
  const stream = createEventStream({ storage, logger: silentLogger });
  const providers = createProviderService({
    storage,
    logger: silentLogger,
    now,
    isOwner,
    prices: PRICES,
    vault: {
      get: (id, ref) =>
        isOwner(id) && ref === owner.provider.secretRef ? OWNER_KEY : null,
      put: () => {
        throw new Error("unexpected write");
      },
      delete: () => false,
    },
    lookup: async () => ["93.184.216.34"],
    fetch: async (_url, init) => {
      requests.push({
        key: new Headers(init?.headers).get("authorization"),
        body: String(init?.body),
      });
      beforeAnswer();
      return sse(answers.shift() ?? "text");
    },
  });
  const manager = botManager({
    storage,
    stream,
    toolNames: () => new Set(["think"]),
    skillNames: () => new Set(),
    isOwner,
    stepUp: () => {},
  });
  const shares = brainShareHandler({
    storage,
    isOwner,
    people: () => storage.users.list(owner.user.id),
    now,
  });
  const methods = {
    ...manager.client?.methods,
    ...providers.handler.client?.methods,
    ...shares.client?.methods,
  } as Record<string, (conn: ClientConnection, params: unknown) => unknown>;
  type Methods = typeof ClientToHub;
  const call = async <M extends keyof Methods>(
    userId: UserId,
    method: M,
    params: unknown = {},
  ) => {
    const conn = { identity: { role: "client", userId } } as ClientConnection;
    return ClientToHub[method].result.parse(
      await methods[method]?.(conn, ClientToHub[method].params.parse(params)),
    ) as ReturnType<Methods[M]["result"]["parse"]>;
  };
  const failure = async (pending: Promise<unknown>): Promise<RpcError> => {
    const error = await pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    if (error instanceof RpcError) return error;
    throw new Error("expected the call to be refused");
  };
  const agent = createAgentLoop({
    storage,
    stream,
    logger: silentLogger,
    router: {
      call: async () => {
        throw new Error("no device tools");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      resolve: () => null,
      prompt: () => "",
    }),
    tools: [],
    hubTools: [thinkTool],
    provider: (bot, userId) => providers.resolveModel(userId, bot),
    authorize: () => ({ decision: "allow" }),
  });

  const brain = { kind: "api", providerId: owner.provider.id } as const;
  const share = async (limits: Record<string, unknown> = {}) =>
    (
      await call(owner.user.id, "brain.share.upsert", {
        brain,
        targetKind: "user",
        targetUserId: member.user.id,
        ...limits,
      })
    ).share;
  const makeBot = async (userId: UserId = member.user.id, model = "m1") =>
    (
      await call(userId, "bot.create", {
        name: "Mine",
        tools: ["think"],
        brain: { ...brain, model },
      })
    ).bot;
  const run = async (bot: Bot, userId: UserId = member.user.id) =>
    (await agent.send(userId, { botId: bot.id, text: "hello" })).done;
  return {
    storage,
    owner,
    member,
    other,
    providers,
    brain,
    brainId: `api:${owner.provider.id}`,
    requests,
    answers,
    call,
    failure,
    share,
    makeBot,
    run,
    at: (time: number) => {
      clock = time;
    },
    onRequest: (fn: () => void) => {
      beforeAnswer = fn;
    },
    ledger: () =>
      storage.db
        .query<{ run_id: string | null; cost_usd: number }, []>(
          "SELECT run_id, cost_usd FROM brain_spend_ledger ORDER BY created_at",
        )
        .all(),
  };
}

describe("the key stays the owner's", () => {
  test("a recipient's bot answers with the owner's key, and nothing they can read names it", async () => {
    const h = household();
    await h.share();
    const bot = await h.makeBot();
    const done = await h.run(bot);
    expect(done.status).toBe("succeeded");
    expect(h.requests.map((r) => r.key)).toEqual([`Bearer ${OWNER_KEY}`]);

    const memberId = h.member.user.id;
    const seen = JSON.stringify([
      await h.providers.apiBrains(memberId),
      await h.call(memberId, "provider.list"),
      await h.call(memberId, "bot.list"),
      await h.call(memberId, "brain.share.list"),
      await h.call(memberId, "brain.spend.summary"),
      h.storage.events.list(memberId),
      h.storage.audit.list(memberId),
      done,
    ]);
    for (const secret of [
      OWNER_KEY,
      h.owner.provider.secretRef ?? "missing",
      OWNER_URL,
    ]) {
      expect(seen).not.toContain(secret);
    }
    expect((await h.call(memberId, "provider.list")).providers).toHaveLength(1);
  });

  test("a recipient can't edit, test, remove or reshare the brain, and it reads like a made-up one", async () => {
    const h = household();
    await h.share();
    const memberId = h.member.user.id;
    for (const providerId of [
      h.owner.provider.id,
      newId("provider") as ProviderId,
    ]) {
      for (const [method, params] of [
        ["provider.update", { providerId, name: "x" }],
        ["provider.test", { providerId }],
        [
          "brain.share.upsert",
          { brain: { kind: "api", providerId }, targetKind: "all_members" },
        ],
      ] as const) {
        const error = await h.failure(h.call(memberId, method, params));
        expect([error.code, error.message]).toEqual([
          ErrorCode.NotFound,
          "not found",
        ]);
      }
      expect(await h.call(memberId, "provider.remove", { providerId })).toEqual(
        { removed: false },
      );
    }
    expect(h.requests).toEqual([]);
  });
});

describe("a grant decides who may use a brain, and which models", () => {
  test("without a grant the brain doesn't exist: not listed, not pickable, not resolvable", async () => {
    const h = household();
    await h.share();
    const otherId = h.other.user.id;
    const listed = await h.providers.apiBrains(otherId);
    expect(listed.map((b) => b.id)).toEqual([`api:${h.other.provider.id}`]);
    expect((await h.failure(h.makeBot(otherId))).code).toBe(ErrorCode.NotFound);
    // Even a stored bot that names it (an old row, a restored backup) gets no model.
    const forged = h.storage.bots.update(otherId, h.other.bot.id, {
      model: { providerId: h.owner.provider.id, model: "m1" },
    });
    if (!forged) throw new Error("missing bot");
    expect(h.providers.resolveModel(otherId, forged)).toBeNull();
    expect((await h.run(forged, otherId)).status).toBe("failed");
    expect(h.requests).toEqual([]);
  });

  test("only the granted models that the owner has turned on are listed, accepted and called", async () => {
    const h = household();
    await h.share({ allowedModels: ["m1"] });
    const memberId = h.member.user.id;
    const lent = (await h.providers.apiBrains(memberId)).find(
      (b) => b.sharedBy,
    );
    expect(lent?.models.map((m) => m.id)).toEqual(["m1"]);
    expect(lent?.sharedBy?.ownerName).toBe("owner");
    for (const model of ["m2", "m-off", "made-up"]) {
      const error = await h.failure(h.makeBot(memberId, model));
      expect(error.code).toBe(ErrorCode.InvalidParams);
    }
    const bot = await h.makeBot();
    expect((await h.run(bot)).status).toBe("succeeded");

    // The owner narrows the grant: a bot already on m1 stops, whatever its row says.
    await h.share({ allowedModels: ["m2"] });
    expect(h.providers.resolveModel(memberId, bot)).toBeNull();
    expect((await h.run(bot)).status).toBe("failed");
    expect(h.requests).toHaveLength(1);
  });

  test("an owner can't grant a model that is off, someone unknown or themselves", async () => {
    const h = household();
    h.storage.users.update(h.other.user.id, { disabled: true });
    for (const bad of [
      { allowedModels: ["m-off"] },
      { targetUserId: newId("user") },
      { targetUserId: h.owner.user.id },
      { targetUserId: h.other.user.id },
    ]) {
      expect((await h.failure(h.share(bad))).code).toBe(
        ErrorCode.InvalidParams,
      );
    }
    expect(h.storage.brainShares.list(h.owner.user.id)).toEqual([]);
  });

  test("taking a grant back mid-run stops the next model call", async () => {
    const h = household();
    const share = await h.share();
    const bot = await h.makeBot();
    h.answers.push("tool");
    h.onRequest(() => {
      h.storage.brainShares.remove(h.owner.user.id, share.id);
    });
    const done = await h.run(bot);
    expect(done).toMatchObject({
      status: "failed",
      error: { code: BRAIN_SHARE_DENIED_ERROR_CODE },
    });
    expect(h.requests).toHaveLength(1);
    // The call that did go out is still on the owner's bill, so it is still counted.
    expect(h.ledger()).toEqual([{ run_id: done.id, cost_usd: 1 }]);
  });

  test("a disabled owner or recipient has no access, and removing the brain removes its grants", async () => {
    const h = household();
    await h.share();
    const bot = await h.makeBot();
    const memberId = h.member.user.id;
    for (const id of [h.owner.user.id, memberId]) {
      h.storage.users.update(id, { disabled: true });
      expect(h.providers.resolveModel(memberId, bot)).toBeNull();
      h.storage.users.update(id, { disabled: false });
    }
    expect(h.providers.resolveModel(memberId, bot)).not.toBeNull();
    await h.call(h.owner.user.id, "provider.remove", {
      providerId: h.owner.provider.id,
    });
    expect(h.storage.brainShares.list(h.owner.user.id)).toEqual([]);
    expect(h.providers.resolveModel(memberId, bot)).toBeNull();
  });

  test("a lent brain never answers for anyone but its recipient", async () => {
    const h = household();
    await h.share();
    const bot = await h.makeBot();
    // A member's bot can't be shared through the API; the row is forced to show the second lock.
    const forced = h.storage.bots.update(h.member.user.id, bot.id, {
      visibility: "shared",
      sharedWith: [h.other.user.id],
    });
    if (!forced) throw new Error("missing bot");
    expect(h.providers.resolveModel(h.other.user.id, forced)).toBeNull();
  });
});

describe("spending limits", () => {
  test("a run past its daily limit stops before the next call, and the next run doesn't start", async () => {
    const h = household();
    await h.share({ dailyLimitUsd: 2 });
    const bot = await h.makeBot();
    h.answers.push("tool", "tool", "tool", "tool");
    const stopped = await h.run(bot);
    expect(stopped).toMatchObject({
      status: "failed",
      error: { code: BRAIN_SPEND_CAP_ERROR_CODE },
    });
    // $1 a call against $2: two calls go out, the third never does.
    expect(h.requests).toHaveLength(2);
    expect(h.ledger()).toEqual([{ run_id: stopped.id, cost_usd: 2 }]);

    const refused = await h.run(bot);
    expect(refused).toMatchObject({
      status: "failed",
      error: { code: BRAIN_SPEND_CAP_ERROR_CODE },
    });
    expect(refused.error?.message).toContain("daily limit of $2 ");
    expect(h.requests).toHaveLength(2);
    expect(h.ledger()).toHaveLength(1);
  });

  test("the daily limit resets at midnight UTC and the monthly one with the month", async () => {
    const h = household();
    await h.share({ dailyLimitUsd: 1, monthlyLimitUsd: 2 });
    const bot = await h.makeBot();
    const outcome = async () => {
      const { status, error } = await h.run(bot);
      return status === "succeeded" ? status : error?.code;
    };
    expect(await outcome()).toBe("succeeded");
    h.at(NOON + 12 * HOUR - 1);
    expect(await outcome()).toBe(BRAIN_SPEND_CAP_ERROR_CODE);
    h.at(NOON + 12 * HOUR);
    expect(await outcome()).toBe("succeeded");
    h.at(NOON + 2 * DAY);
    expect(await outcome()).toBe(BRAIN_SPEND_CAP_ERROR_CODE);
    h.at(Date.UTC(2026, 10, 1));
    expect(await outcome()).toBe("succeeded");
    expect(h.ledger().map((r) => r.cost_usd)).toEqual([1, 1, 1]);
  });

  test("a zero limit lets nothing through, and a model with no known price can't be capped", async () => {
    const h = household();
    await h.share({ monthlyLimitUsd: 0 });
    const bot = await h.makeBot();
    expect((await h.run(bot)).error?.code).toBe(BRAIN_SPEND_CAP_ERROR_CODE);

    h.storage.providers.update(h.owner.user.id, h.owner.provider.id, {
      models: ["m1", "m2", "mystery-model"],
      modelFilter: { mode: "only", ids: ["m1", "mystery-model"] },
    });
    await h.share({ monthlyLimitUsd: 50 });
    const mystery = await h.makeBot(h.member.user.id, "mystery-model");
    expect((await h.run(mystery)).status).toBe("failed");
    expect(h.requests).toEqual([]);
  });

  test("each person has their own limit, a personal grant beats the one for everyone, and the owner is never metered", async () => {
    const h = household();
    await h.call(h.owner.user.id, "brain.share.upsert", {
      brain: h.brain,
      targetKind: "all_members",
      dailyLimitUsd: 1,
    });
    await h.share({ dailyLimitUsd: 5 });
    const mine = await h.makeBot();
    const theirs = await h.makeBot(h.other.user.id);
    for (let i = 0; i < 2; i++) {
      expect((await h.run(mine)).status).toBe("succeeded");
    }
    expect((await h.run(theirs, h.other.user.id)).status).toBe("succeeded");
    expect((await h.run(theirs, h.other.user.id)).error?.code).toBe(
      BRAIN_SPEND_CAP_ERROR_CODE,
    );
    const own = await h.makeBot(h.owner.user.id);
    expect((await h.run(own, h.owner.user.id)).status).toBe("succeeded");
    expect(h.ledger()).toHaveLength(3);
  });
});

describe("who sees the spending", () => {
  test("the owner sees it per person; a recipient sees only their own budget; anyone else nothing", async () => {
    const h = household();
    const share = await h.share({ dailyLimitUsd: 5, monthlyLimitUsd: 20 });
    h.answers.push("tool", "text");
    await h.run(await h.makeBot());

    const owner = await h.call(h.owner.user.id, "brain.spend.summary");
    expect(owner.received).toEqual([]);
    expect(owner.owned).toHaveLength(1);
    expect(owner.owned[0]).toMatchObject({
      brainId: h.brainId,
      label: "owner provider",
      dailySpentUsd: 2,
      monthlySpentUsd: 2,
      totalSpentUsd: 2,
    });
    expect(owner.owned[0]?.recipients).toEqual([
      {
        userId: h.member.user.id,
        displayName: "member",
        active: true,
        dailyLimitUsd: 5,
        monthlyLimitUsd: 20,
        dailySpentUsd: 2,
        monthlySpentUsd: 2,
        dailyRemainingUsd: 3,
        monthlyRemainingUsd: 18,
        totalSpentUsd: 2,
        inputTokens: 200_000,
        outputTokens: 2_000,
        cachedInputTokens: 0,
        runCount: 1,
      },
    ]);

    const recipient = await h.call(h.member.user.id, "brain.spend.summary");
    expect(recipient.owned).toEqual([]);
    expect(recipient.received).toMatchObject([
      { brainId: h.brainId, ownerName: "owner", budget: { dailySpentUsd: 2 } },
    ]);
    expect(await h.call(h.other.user.id, "brain.spend.summary")).toEqual({
      owned: [],
      received: [],
    });

    // Nor can a stranger or the recipient read or remove the grant by its id.
    for (const id of [h.member.user.id, h.other.user.id]) {
      expect((await h.call(id, "brain.share.list")).shares).toEqual([]);
      expect(
        await h.call(id, "brain.share.remove", { shareId: share.id }),
      ).toEqual({ removed: false });
    }
    // Past spend outlives the access.
    await h.call(h.owner.user.id, "brain.share.remove", { shareId: share.id });
    const after = await h.call(h.owner.user.id, "brain.spend.summary");
    expect(after.owned[0]?.recipients[0]).toMatchObject({
      active: false,
      totalSpentUsd: 2,
    });
  });
});

describe("personal subscriptions", () => {
  const claude = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  } as const;

  test("sharing one is refused until the owner accepts the ban risk, which is stored and audited", async () => {
    const h = household();
    const ownerId = h.owner.user.id;
    const goPlan = h.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "OpenCode Go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      auth: "api_key",
      models: ["g1"],
      enabled: true,
      createdAt: NOON,
    });
    const chatgpt = h.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "ChatGPT",
      auth: "oauth",
      subscription: "openai",
      models: ["gpt-5"],
      enabled: true,
      createdAt: NOON,
    });
    for (const brain of [
      claude,
      { kind: "api", providerId: goPlan.id },
      { kind: "api", providerId: chatgpt.id },
    ]) {
      const refused = await h.failure(h.share({ brain }));
      expect(refused.code).toBe(ErrorCode.Conflict);
      expect(refused.data).toMatchObject({
        code: TOS_BAN_RISK_ERROR_CODE,
        trigger: "share_brain",
      });
      const share = await h.share({ brain, confirmTosRisk: true });
      expect(share.tosRiskAckAt).toBe(NOON);
      // Confirmed once: changing that same grant doesn't ask again.
      expect((await h.share({ brain })).id).toBe(share.id);
    }
    const kept = h.storage.brainShares.list(ownerId);
    expect(kept.map((s) => s.tosRiskAckAt)).toEqual([NOON, NOON, NOON]);
    const audited = JSON.stringify(h.storage.audit.list(ownerId));
    for (const s of kept) expect(audited).toContain(s.brainId);
  });

  test("a grant without the recorded confirmation opens nothing", () => {
    const h = household();
    h.storage.providers.update(h.owner.user.id, h.owner.provider.id, {
      baseUrl: "https://opencode.ai/zen/go/v1",
    });
    h.storage.brainShares.upsert(h.owner.user.id, {
      brainId: h.brainId,
      targetKind: "all_members",
      allowedModels: null,
      dailyLimitUsd: null,
      monthlyLimitUsd: null,
      at: NOON,
    });
    const bot = h.storage.bots.update(h.member.user.id, h.member.bot.id, {
      model: { providerId: h.owner.provider.id, model: "m1" },
    });
    if (!bot) throw new Error("missing bot");
    expect(h.providers.resolveModel(h.member.user.id, bot)).toBeNull();
  });

  test("a member can't share the Hub's own sign-ins, confirmed or not", async () => {
    const h = household();
    const refused = await h.failure(
      h.call(h.member.user.id, "brain.share.upsert", {
        brain: claude,
        targetKind: "all_members",
        confirmTosRisk: true,
      }),
    );
    expect(refused.code).toBe(ErrorCode.NotFound);
    expect(h.storage.brainShares.list(h.member.user.id)).toEqual([]);
  });

  test("Vercel Token Pass shares end-to-end with newly created users (before and after first password change), enforces allowed models, never exposes keys, and supports edit + revoke", async () => {
    const h = household();
    const ownerId = h.owner.user.id;
    const vaultStore = new Map<string, string>();
    const accounts = createAccounts({
      db: h.storage.db,
      ownerId,
      vault: {
        put: (_userId, _name, value) => {
          const ref = `vlt_${Math.random().toString(36).slice(2, 14)}`;
          vaultStore.set(ref, value);
          return ref;
        },
        get: (_userId, ref) => vaultStore.get(ref) ?? null,
        delete: (_userId, ref) => vaultStore.delete(ref),
      },
      logger: silentLogger,
    });
    const created = await accounts.createMember({
      loginName: "joe",
      displayName: "Joe",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected member creation to succeed");
    const joeId = created.member.userId;
    expect(created.member.mustChangePassword).toBe(true);

    // Owner configures Vercel AI Gateway in Token Pass mode.
    const vercelTp = h.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Vercel AI Gateway",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      auth: "api_key",
      secretRef: h.owner.provider.secretRef,
      models: [...VERCEL_TOKEN_PASS_MODELS],
      tokenPass: true,
      enabled: true,
      createdAt: NOON,
    });
    const tpRef = { kind: "api" as const, providerId: vercelTp.id };

    // Newly created user appears in recipients BEFORE their first sign-in.
    const listedBefore = await h.call(ownerId, "brain.share.list", {
      brain: tpRef,
    });
    expect(listedBefore.recipients).toContainEqual({
      userId: joeId,
      displayName: "Joe",
    });

    // Sharing without ToS confirmation is refused with clear non-contradictory Vercel Token Pass copy.
    const refused = await h.failure(
      h.call(ownerId, "brain.share.upsert", {
        brain: tpRef,
        targetKind: "user",
        targetUserId: joeId,
        allowedModels: ["zai/glm-5.4"],
      }),
    );
    expect(refused.code).toBe(ErrorCode.Conflict);
    expect(refused.message).toContain("Vercel Token Pass");
    expect(refused.message).not.toContain("(Vercel AI Gateway,");
    expect(refused.data).toMatchObject({
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: "share_brain",
      riskyBrains: [
        {
          label: "Vercel Token Pass",
          sourceKind: "subscription_api",
          providerId: vercelTp.id,
        },
      ],
    });

    // Sharing with confirmTosRisk: true succeeds and records acknowledgment.
    const { share } = await h.call(ownerId, "brain.share.upsert", {
      brain: tpRef,
      targetKind: "user",
      targetUserId: joeId,
      allowedModels: ["zai/glm-5.4"],
      confirmTosRisk: true,
    });
    expect(share.tosRiskAckAt).toBe(NOON);
    expect(share.allowedModels).toEqual(["zai/glm-5.4"]);

    // After Joe completes his forced first-login password change, he remains listed and can use the brain.
    const signedIn = await accounts.login({
      loginName: "joe",
      password: created.temporaryPassphrase,
      ip: "127.0.0.1",
      userAgent: "test",
    });
    expect(signedIn.ok).toBe(true);
    if (signedIn.ok) expect(signedIn.mustChangePassword).toBe(true);
    const changedPw = await accounts.changePassword(
      joeId,
      created.temporaryPassphrase,
      "Strong-New-Passphrase-2027!",
      "127.0.0.1",
      "test",
    );
    expect(changedPw.ok).toBe(true);

    const listedAfter = await h.call(ownerId, "brain.share.list", {
      brain: tpRef,
    });
    expect(listedAfter.recipients).toContainEqual({
      userId: joeId,
      displayName: "Joe",
    });

    // Joe sees ONLY the allowed Token Pass model, never the owner's key or provider row.
    const joeBrains = await h.providers.apiBrains(joeId);
    const sharedView = joeBrains.find((b) => b.id === `api:${vercelTp.id}`);
    expect(sharedView?.ready).toBe(true);
    expect(sharedView?.models.map((m) => m.id)).toEqual(["zai/glm-5.4"]);
    expect(JSON.stringify(sharedView)).not.toContain(OWNER_KEY);
    expect(await h.call(joeId, "provider.list")).toEqual({ providers: [] });

    // Joe creates a private bot on the allowed model and gets a real reply using the owner's key.
    const { bot: joeBot } = await h.call(joeId, "bot.create", {
      name: "Joe's helper",
      model: { providerId: vercelTp.id, model: "zai/glm-5.4" },
    });
    // Disallowed Token Pass model is rejected.
    const wrongModel = await h.failure(
      h.call(joeId, "bot.update", {
        botId: joeBot.id,
        model: { providerId: vercelTp.id, model: "moonshotai/kimi-k3" },
      }),
    );
    expect(wrongModel.code).toBe(ErrorCode.InvalidParams);

    const done = await h.run(joeBot, joeId);
    expect(done.status).toBe("succeeded");
    expect(h.requests.at(-1)?.key).toBe(`Bearer ${OWNER_KEY}`);

    // Metered pay-as-you-go Vercel AI Gateway (tokenPass: false) shares with NO ToS confirmation and supports USD caps.
    const vercelPayg = h.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "Vercel Pay-as-you-go",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      auth: "api_key",
      secretRef: h.owner.provider.secretRef,
      models: ["openai/gpt-5"],
      tokenPass: false,
      enabled: true,
      createdAt: NOON,
    });
    const paygShare = await h.call(ownerId, "brain.share.upsert", {
      brain: { kind: "api", providerId: vercelPayg.id },
      targetKind: "user",
      targetUserId: joeId,
      allowedModels: ["openai/gpt-5"],
      dailyLimitUsd: 5,
      monthlyLimitUsd: 25,
    });
    expect(paygShare.share.tosRiskAckAt).toBeUndefined();
    expect(paygShare.share.dailyLimitUsd).toBe(5);
    expect(paygShare.share.monthlyLimitUsd).toBe(25);

    // Owner edits the share (widens allowed models without re-asking ToS risk) and then revokes it.
    const updated = await h.call(ownerId, "brain.share.upsert", {
      brain: tpRef,
      targetKind: "user",
      targetUserId: joeId,
      allowedModels: ["zai/glm-5.4", "moonshotai/kimi-k3"],
    });
    expect(updated.share.id).toBe(share.id);
    expect(updated.share.allowedModels).toEqual([
      "zai/glm-5.4",
      "moonshotai/kimi-k3",
    ]);

    await h.call(ownerId, "brain.share.remove", { shareId: share.id });
    expect(h.providers.resolveModel(joeId, joeBot)).toBeNull();
  });
});
