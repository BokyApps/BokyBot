/** DF-57: `brain.list`, OB-88's `brain.approval.*` and `bot.update`'s `brain`, against fake harnesses. */
import { expect, test } from "bun:test";
import {
  type BotBrain,
  type BrainView,
  ClientToHub,
  ErrorCode,
  type HarnessView,
  type ProviderId,
  type RpcError,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { botManager } from "../bots/manage.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { brainHandler, createBrains, harnessNotReady } from "./brains.ts";

const ready = (
  id: HarnessView["id"],
  over: Partial<HarnessView> = {},
): HarnessView => ({
  id,
  found: "managed",
  version: "2.1.299",
  tooOld: false,
  signIn: "signed-in",
  adapter: "ready",
  ...over,
});

function setup(harnesses: HarnessView[] = []) {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member", "member");
  // The seeded provider is tested: it lists its models, all enabled.
  const provider = storage.providers.update(owner.user.id, owner.provider.id, {
    models: ["deepseek-chat", "deepseek-reasoner"],
    modelFilter: { mode: "all_except", ids: [] },
  });
  if (!provider) throw new Error("no provider");
  let modelReads = 0;
  const scan = { harnesses };
  const stream = createEventStream({ storage, logger: silentLogger });
  const handler = brainHandler({
    storage,
    scan: async () => scan.harnesses,
    adapter: (id) => ({
      models: async () => {
        modelReads++;
        return id === "codex"
          ? [{ id: "gpt-5.5", reasoning: ["low", "medium", "high"] }]
          : [
              { id: "opus", label: "Opus", reasoning: ["low", "high"] },
              // Out of a child process: a model id outside the caps is dropped.
              { id: "x".repeat(300), reasoning: [] },
            ];
      },
    }),
    apiBrains: async (): Promise<BrainView[]> => [
      {
        id: `api:${provider.id}`,
        ref: { kind: "api", providerId: provider.id },
        label: provider.name,
        ready: true,
        models: [{ id: "deepseek-chat", reasoning: [] }],
      },
    ],
    onChange: () => {
      onChangeCalls++;
    },
  });
  let onChangeCalls = 0;
  const steppedUp: UserId[] = [];
  const bots = botManager({
    storage,
    stream,
    isOwner: (u) => u === owner.user.id,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    stepUp: (conn) => {
      steppedUp.push(conn.identity.userId);
    },
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  type Methods = typeof ClientToHub;
  const call = async <M extends keyof Methods>(
    method: M,
    params: unknown,
    userId: UserId = owner.user.id,
  ) => {
    const methods = {
      ...handler.client?.methods,
      ...bots.client?.methods,
    } as Record<string, unknown>;
    const fn = methods[method] as
      | ((c: ClientConnection, p: unknown) => unknown)
      | undefined;
    if (!fn) throw new Error(`no ${method}`);
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    ) as ReturnType<Methods[M]["result"]["parse"]>;
  };
  const failure = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      return e as RpcError;
    }
    throw new Error("expected a failure");
  };
  return {
    storage,
    owner,
    member,
    provider,
    scan,
    call,
    failure,
    steppedUp,
    modelReads: () => modelReads,
    onChangeCalls: () => onChangeCalls,
    handler,
    conn,
  };
}

test("brain.list lists each ready harness with its own models and levels, a harness that isn't ready with why, then each API provider, and no Hub default (OB-89)", async () => {
  const h = setup([
    ready("claude-code", { account: "me@example.com" }),
    ready("codex", { signIn: "signed-out" }),
    ready("opencode", { adapter: "coming-soon" }),
  ]);
  const r = await h.call("brain.list", {});
  expect(r.brains.map((b) => [b.id, b.ready, b.reason])).toEqual([
    ["harness:claude-code:default", true, undefined],
    ["harness:codex:default", false, "Not signed in"],
    [`api:${h.provider.id}`, true, undefined],
  ]);
  expect(r.brains[0]).toMatchObject({
    label: "Claude Code",
    account: "me@example.com",
    ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
    models: [{ id: "opus", label: "Opus", reasoning: ["low", "high"] }],
  });
  // A brain that can't be picked has nothing to pick from, and isn't asked for its list.
  expect(r.brains[1]?.models).toEqual([]);
  expect(r).not.toHaveProperty("default");
  // The harness's list is cached: a second read doesn't start the CLI again.
  await h.call("brain.list", {});
  expect(h.modelReads()).toBe(1);
});

test("a member never sees the owner's harness accounts unless explicitly shared, and the Hub default's methods are gone (OB-89)", async () => {
  const h = setup([ready("claude-code", { account: "me@example.com" })]);
  h.storage.runtimeSettings.setEnabled("claude-code", true);
  const harnesses = async (userId: UserId = h.member.user.id) =>
    (await h.call("brain.list", {}, userId)).brains.filter(
      (b) => b.ref.kind === "harness",
    );
  expect(await harnesses(h.owner.user.id)).toHaveLength(1);
  expect(await harnesses(h.member.user.id)).toEqual([]);
  h.storage.brainShares.upsert(h.owner.user.id, {
    brainId: "harness:claude-code:default",
    targetKind: "user",
    targetUserId: h.member.user.id,
    allowedModels: null,
    dailyLimitUsd: null,
    monthlyLimitUsd: null,
    tosRiskAckAt: 1,
    at: 1,
  });
  const [lent, ...rest] = await harnesses(h.member.user.id);
  expect(rest).toEqual([]);
  expect(lent).toMatchObject({
    id: "harness:claude-code:default",
    ready: false,
    models: [],
    sharedBy: { ownerName: "owner" },
  });
  expect(JSON.stringify(lent)).not.toContain("me@example.com");
  for (const method of ["brain.default.get", "brain.default.set"]) {
    expect(Object.keys(ClientToHub)).not.toContain(method);
    await expect(h.call(method as never, {})).rejects.toThrow(`no ${method}`);
  }
});

test("bot.update's brain sets a harness (turning it on after a step-up), an API model with effort, or none of its own, and replaces the bot's own model", async () => {
  const h = setup([ready("claude-code")]);
  const botId = h.owner.bot.id;
  const update = (brain: unknown) =>
    h.call("bot.update", { botId, brain }).then((r) => r.bot);

  const claude = await update({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "opus",
    reasoning: "high",
  });
  expect(claude.brain).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "opus",
    reasoning: "high",
  });
  expect(claude.model).toBeUndefined();
  expect(h.storage.runtimeSettings.enabled("claude-code")).toBe(true);
  expect(h.steppedUp).toEqual([h.owner.user.id]);
  // Already on: no second step-up.
  await update({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  });
  expect(h.steppedUp).toHaveLength(1);

  const api = await update({
    kind: "api",
    providerId: h.provider.id,
    model: "deepseek-reasoner",
    reasoning: "medium",
  });
  expect(api.model).toEqual({
    providerId: h.provider.id,
    model: "deepseek-reasoner",
  });
  expect(api.reasoningEffort).toBe("medium");
  expect(api.brain).toEqual({
    kind: "api",
    providerId: h.provider.id,
    model: "deepseek-reasoner",
    reasoning: "medium",
  });

  // DF-60: a DF-32 `runtime` brain must name its account; then it is stored as that
  // harness brain. Without one it is refused and the bot keeps its brain.
  await expect(
    update({ kind: "runtime", runtimeId: "claude-code" }),
  ).rejects.toThrow("accountId: a runtime brain names its harness account");
  expect(h.storage.bots.get(h.owner.user.id, botId)?.brain?.kind).toBe("api");
  const legacy = await update({
    kind: "runtime",
    runtimeId: "claude-code",
    accountId: "default",
  });
  expect(legacy.brain).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  });

  // OB-89: null leaves the bot nothing of its own; it borrows nothing at run time.
  const none = await update(null);
  expect(none.brain).toEqual({ kind: "api" });
  expect(none.model).toBeUndefined();
  expect(none.reasoningEffort).toBeUndefined();
});

test("bot.update refuses a brain the Hub doesn't have, a model the provider doesn't list, or someone else's provider, and changes nothing", async () => {
  const h = setup([ready("claude-code")]);
  const botId = h.owner.bot.id;
  const before = h.storage.bots.get(h.owner.user.id, botId);
  const refused = async (brain: unknown) =>
    (await h.failure(() => h.call("bot.update", { botId, brain }))).code;
  expect(
    await refused({
      kind: "harness",
      runtimeId: "acp:x",
      accountId: "default",
    }),
  ).toBe(ErrorCode.InvalidParams);
  expect(
    await refused({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "work",
    }),
  ).toBe(ErrorCode.InvalidParams);
  expect(await refused({ kind: "api", providerId: h.provider.id })).toBe(
    ErrorCode.InvalidParams,
  );
  expect(
    await refused({ kind: "api", providerId: h.provider.id, model: "gone" }),
  ).toBe(ErrorCode.InvalidParams);
  expect(
    await refused({
      kind: "api",
      providerId: h.member.provider.id as ProviderId,
      model: "m1",
    }),
  ).toBe(ErrorCode.NotFound);
  expect(h.storage.bots.get(h.owner.user.id, botId)).toEqual(before);
  expect(h.storage.runtimeSettings.enabled("claude-code")).toBe(false);
});

test("a harness that can't list its models is not asked again on every read", async () => {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  let reads = 0;
  let at = 0;
  const handler = brainHandler({
    storage,
    scan: async () => [ready("claude-code")],
    adapter: () => ({
      models: async () => {
        reads++;
        throw new Error("the CLI failed");
      },
    }),
    apiBrains: async () => [],
    now: () => at,
  });
  const list = handler.client?.methods?.["brain.list"] as (
    c: ClientConnection,
    p: object,
  ) => Promise<{ brains: BrainView[] }>;
  const conn = {
    identity: { role: "client", userId: owner.user.id },
  } as unknown as ClientConnection;
  expect((await list(conn, {})).brains[0]?.models).toEqual([]);
  await list(conn, {});
  expect(reads).toBe(1);
  at += 61_000;
  await list(conn, {});
  expect(reads).toBe(2);
});

test("OB-58: every ready account's model list is fetched at once, not one after another", async () => {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const called: string[] = [];
  let release = () => {};
  const bothCalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler = brainHandler({
    storage,
    scan: async () => [ready("claude-code"), ready("codex")],
    adapter: (id) => ({
      models: async () => {
        called.push(id);
        // The first lookup waits for the second: a serial loop never gets there.
        if (called.length === 2) release();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            bothCalled,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("the second list was never asked for")),
                1000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return [{ id: `${id}-model`, reasoning: [] }];
      },
    }),
    apiBrains: async () => [],
  });
  const list = handler.client?.methods?.["brain.list"] as (
    c: ClientConnection,
    p: object,
  ) => Promise<{ brains: BrainView[] }>;
  const conn = {
    identity: { role: "client", userId: owner.user.id },
  } as unknown as ClientConnection;
  const r = await list(conn, {});
  expect(called).toEqual(["claude-code", "codex"]);
  expect(r.brains.map((b) => b.models[0]?.id)).toEqual([
    "claude-code-model",
    "codex-model",
  ]);
});

test("brain.approval.get and brain.approval.set manage the Hub-wide Approval Brain with owner-only and fail-closed validation", async () => {
  const h = setup([
    ready("claude-code"),
    ready("codex"),
    ready("grok"),
    ready("opencode"),
    ready("commandcode"),
  ]);

  // Starts as null (Automatic).
  expect(await h.call("brain.approval.get", {})).toEqual({ brain: null });

  // Non-owners cannot read or write the Approval Brain.
  for (const [method, params] of [
    ["brain.approval.get", {}],
    ["brain.approval.set", { brain: null }],
  ] as const) {
    const e = await h.failure(() => h.call(method, params, h.member.user.id));
    expect(e.code).toBe(ErrorCode.Forbidden);
  }

  // Setting a ready Codex harness enables it and audits `brain.approval`.
  const codex: BotBrain = {
    kind: "harness",
    runtimeId: "codex",
    accountId: "default",
    model: "gpt-5.5",
    reasoning: "medium",
  };
  expect(await h.call("brain.approval.set", { brain: codex })).toEqual({
    brain: codex,
  });
  expect(h.storage.runtimeSettings.enabled("codex")).toBe(true);
  expect(await h.call("brain.approval.get", {})).toEqual({ brain: codex });
  expect(
    h.storage.audit.list(h.owner.user.id, { kind: "brain.approval" }),
  ).toHaveLength(1);

  const grok = {
    kind: "harness",
    runtimeId: "grok",
    accountId: "default",
  } as const;
  const beforeAutoEnable = h.onChangeCalls();
  expect(h.storage.runtimeSettings.enabled("grok")).toBe(false);
  expect(await h.call("brain.approval.set", { brain: grok })).toEqual({
    brain: grok,
  });
  expect(h.storage.runtimeSettings.enabled("grok")).toBe(true);
  expect(h.onChangeCalls()).toBe(beforeAutoEnable + 1);
  const error = await h.failure(() =>
    h.call("brain.approval.set", {
      brain: { ...grok, runtimeId: "antigravity" },
    }),
  );
  expect(error.code).toBe(ErrorCode.InvalidParams);
  expect(error.message).toContain(
    "risks breaching Google's Terms of Service — choose Claude Code, Codex, Grok, or an API brain instead",
  );

  // Setting a tested API model with reasoning works and replaces the harness.
  const api: BotBrain = {
    kind: "api",
    providerId: h.provider.id,
    model: "deepseek-reasoner",
    reasoning: "high",
  };
  expect(await h.call("brain.approval.set", { brain: api })).toEqual({
    brain: api,
  });
  expect(await h.call("brain.approval.get", {})).toEqual({ brain: api });

  // Unsupported harnesses (OpenCode, Command Code) are refused fail-closed.
  const refused = async (brain: unknown) =>
    (await h.failure(() => h.call("brain.approval.set", { brain }))).code;
  for (const runtimeId of ["opencode", "commandcode"]) {
    expect(
      await refused({ kind: "harness", runtimeId, accountId: "default" }),
    ).toBe(ErrorCode.InvalidParams);
  }

  // Unready harness, unknown model, foreign provider, and disabled model are refused.
  h.scan.harnesses = [ready("claude-code", { signIn: "signed-out" })];
  expect(
    await refused({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    }),
  ).toBe(ErrorCode.Conflict);
  expect(
    await refused({ kind: "api", providerId: h.provider.id, model: "nope" }),
  ).toBe(ErrorCode.InvalidParams);
  expect(
    await refused({
      kind: "api",
      providerId: h.member.provider.id,
      model: "m1",
    }),
  ).toBe(ErrorCode.NotFound);
  h.storage.providers.update(h.owner.user.id, h.provider.id, {
    modelFilter: { mode: "all_except", ids: ["deepseek-chat"] },
  });
  expect(
    await refused({
      kind: "api",
      providerId: h.provider.id,
      model: "deepseek-chat",
    }),
  ).toBe(ErrorCode.InvalidParams);
  // Refused changes leave the existing Approval Brain untouched.
  expect((await h.call("brain.approval.get", {})).brain).toEqual(api);

  // Resetting to null restores Automatic.
  expect(await h.call("brain.approval.set", { brain: null })).toEqual({
    brain: null,
  });
  expect((await h.call("brain.approval.get", {})).brain).toBeNull();
});

test("brain.computerUse.get and brain.computerUse.set allow any ready API or harness brain without gatekeeping", async () => {
  const h = setup([ready("codex"), ready("opencode")]);
  expect(await h.call("brain.computerUse.get", {})).toEqual({ brain: null });

  // Non-owner is refused.
  expect(
    (
      await h.failure(() =>
        h.call("brain.computerUse.set", { brain: null }, h.member.user.id),
      )
    ).code,
  ).toBe(ErrorCode.Forbidden);

  // Ready API brain works (including standard models and OpenRouter decision models).
  const api = {
    kind: "api" as const,
    providerId: h.provider.id,
    model: "deepseek-chat",
  };
  expect(await h.call("brain.computerUse.set", { brain: api })).toEqual({
    brain: api,
  });
  expect((await h.call("brain.computerUse.get", {})).brain).toEqual(api);

  // Ready harness account works (zero APPROVAL_RUNTIMES gatekeeping).
  const codex = {
    kind: "harness" as const,
    runtimeId: "codex" as const,
    accountId: "default",
  };
  expect(await h.call("brain.computerUse.set", { brain: codex })).toEqual({
    brain: codex,
  });
  expect(h.storage.runtimeSettings.enabled("codex")).toBe(true);

  // OpenRouter and direct Gemini decision models are refused as an approval brain with a clear message.
  h.storage.providers.update(h.owner.user.id, h.provider.id, {
    models: [
      "deepseek-chat",
      "~typesafe/jev-latest",
      "models/gemini-decision-2",
      "models/gemini-3.5-flash-lite",
    ],
  });
  const decisionErr = await h.failure(() =>
    h.call("brain.approval.set", {
      brain: {
        kind: "api",
        providerId: h.provider.id,
        model: "~typesafe/jev-latest",
      },
    }),
  );
  expect(decisionErr.code).toBe(ErrorCode.InvalidParams);
  expect(decisionErr.message).toMatch(/Computer Use/i);

  const geminiDecisionErr = await h.failure(() =>
    h.call("brain.approval.set", {
      brain: {
        kind: "api",
        providerId: h.provider.id,
        model: "models/gemini-decision-2",
      },
    }),
  );
  expect(geminiDecisionErr.code).toBe(ErrorCode.InvalidParams);
  expect(geminiDecisionErr.message).toMatch(/Computer Use/i);

  // Direct Gemini chat model IS accepted as an approval brain.
  const geminiApproval = {
    kind: "api" as const,
    providerId: h.provider.id,
    model: "models/gemini-3.5-flash-lite",
  };
  expect(await h.call("brain.approval.set", { brain: geminiApproval })).toEqual(
    { brain: geminiApproval },
  );

  // Antigravity is refused for Computer Use (ToS parity with brain.approval.set).
  const agErr = await h.failure(() =>
    h.call("brain.computerUse.set", {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    }),
  );
  expect(agErr.code).toBe(ErrorCode.InvalidParams);
  expect(agErr.message).toContain("Terms of Service");

  // Decision model IS allowed as Computer Use brain and includes model in audit log.
  const decisionBrain = {
    kind: "api" as const,
    providerId: h.provider.id,
    model: "~typesafe/jev-latest",
  };
  expect(
    await h.call("brain.computerUse.set", { brain: decisionBrain }),
  ).toEqual({ brain: decisionBrain });
  const cuAudits = h.storage.audit.list(h.owner.user.id, {
    kind: "brain.computer_use",
    limit: 10,
  });
  expect(
    cuAudits.some(
      (row) =>
        (row.detail as Record<string, unknown> | undefined)?.model ===
        "~typesafe/jev-latest",
    ),
  ).toBe(true);

  // Resetting to null restores Automatic.
  expect(await h.call("brain.computerUse.set", { brain: null })).toEqual({
    brain: null,
  });
});

test("OB-88: deleting the selected API Approval Brain provider keeps the stale selection", async () => {
  const h = setup();
  const chosen = {
    kind: "api" as const,
    providerId: h.provider.id,
    model: "deepseek-chat",
  };
  await h.call("brain.approval.set", { brain: chosen });
  h.storage.providers.delete(h.owner.user.id, h.provider.id);
  expect((await h.call("brain.approval.get", {})).brain).toEqual(chosen);
});

test("M5: concurrent brain.list calls coalesce adapter.models probes and brains.summary() skips them", async () => {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  let modelCalls = 0;
  let release!: () => void;
  const barrier = new Promise<void>((r) => {
    release = r;
  });
  const { createBrains } = await import("./brains.ts");
  const brains = createBrains({
    storage,
    scan: async () => [ready("claude-code")],
    adapter: () => ({
      models: async () => {
        modelCalls++;
        await barrier;
        return [{ id: "claude-opus-4-6", reasoning: ["high"] }];
      },
    }),
    apiBrains: async () => [],
  });

  const pSummary = await brains.summary(owner.user.id);
  expect(
    pSummary.brains.find((b) => b.id === "harness:claude-code:default")?.models,
  ).toEqual([]);
  expect(modelCalls).toBe(0);

  const first = brains.list(owner.user.id);
  const second = brains.list(owner.user.id);
  release();
  const [r1, r2] = await Promise.all([first, second]);
  expect(modelCalls).toBe(1);
  expect(r1).toEqual(r2);
});

test("brain.swarm.set toggles per-brain allowSwarm with owner-only validation, audit, onChange, and BrainView projection", async () => {
  const h = setup([
    ready("claude-code", {
      accounts: [
        {
          id: "default",
          label: "Personal",
          email: "me@example.com",
          createdAt: 1,
          signIn: "signed-in",
          refused: false,
          ready: true,
        },
      ],
    }),
  ]);
  h.storage.runtimeAccounts.add("claude-code", "a-work", 10);
  const untested = h.storage.providers.create(h.owner.user.id, {
    id: "prv_untested01" as ProviderId,
    scope: "user",
    kind: "openai-compatible",
    name: "Paused untested",
    baseUrl: "https://example.invalid/v1",
    auth: "none",
    models: [],
    enabled: false,
    createdAt: 20,
  });

  // Member is refused before reading anything.
  const memberErr = await h.failure(() =>
    h.call(
      "brain.swarm.set",
      {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
        allowSwarm: true,
      },
      h.member.user.id,
    ),
  );
  expect(memberErr.code).toBe(ErrorCode.Forbidden);

  // Unknown runtime / unknown account / foreign or missing API provider are refused.
  expect(
    (
      await h.failure(() =>
        h.call("brain.swarm.set", {
          brain: {
            kind: "harness",
            runtimeId: "acp:other",
            accountId: "default",
          },
          allowSwarm: true,
        }),
      )
    ).code,
  ).toBe(ErrorCode.InvalidParams);
  expect(
    (
      await h.failure(() =>
        h.call("brain.swarm.set", {
          brain: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "a-missing",
          },
          allowSwarm: true,
        }),
      )
    ).code,
  ).toBe(ErrorCode.NotFound);
  expect(
    (
      await h.failure(() =>
        h.call("brain.swarm.set", {
          brain: {
            kind: "api",
            providerId: h.member.provider.id as ProviderId,
          },
          allowSwarm: true,
        }),
      )
    ).code,
  ).toBe(ErrorCode.NotFound);

  // Setting on default, added account, and disabled/untested owner API provider succeeds;
  // the old pool slot is no account (Sarel 2026-12-09: no subscription proxy).
  const defaultRef = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "default",
  };
  const poolRef = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "pool",
  };
  const workRef = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "a-work",
  };
  const apiRef = { kind: "api" as const, providerId: untested.id };

  expect(
    await h.call("brain.swarm.set", { brain: defaultRef, allowSwarm: true }),
  ).toEqual({ brain: defaultRef, allowSwarm: true });
  expect(
    (
      await h.failure(() =>
        h.call("brain.swarm.set", { brain: poolRef, allowSwarm: true }),
      )
    ).code,
  ).toBe(ErrorCode.NotFound);
  expect(
    await h.call("brain.swarm.set", { brain: workRef, allowSwarm: true }),
  ).toEqual({ brain: workRef, allowSwarm: true });
  expect(
    await h.call("brain.swarm.set", { brain: apiRef, allowSwarm: true }),
  ).toEqual({ brain: apiRef, allowSwarm: true });
  expect(h.onChangeCalls()).toBe(3);
  expect(
    h.storage.runtimeSettings.allowSwarm("harness:claude-code:default"),
  ).toBe(true);
  expect(h.storage.runtimeSettings.allowSwarm("harness:claude-code:pool")).toBe(
    false,
  );
  expect(
    h.storage.runtimeSettings.allowSwarm("harness:claude-code:a-work"),
  ).toBe(true);
  expect(h.storage.runtimeSettings.allowSwarm(`api:${untested.id}`)).toBe(true);

  const listed = await h.call("brain.list", {});
  const defaultBrain = listed.brains.find(
    (b) => b.id === "harness:claude-code:default",
  );
  const poolBrain = listed.brains.find(
    (b) => b.id === "harness:claude-code:pool",
  );
  expect(poolBrain).toBeUndefined();
  const apiBrain = listed.brains.find((b) => b.id === `api:${h.provider.id}`);
  expect(defaultBrain?.allowSwarm).toBe(true);
  expect(apiBrain).not.toHaveProperty("allowSwarm");

  // Turning off removes allowSwarm from BrainView and writes an audit row.
  expect(
    await h.call("brain.swarm.set", { brain: defaultRef, allowSwarm: false }),
  ).toEqual({ brain: defaultRef, allowSwarm: false });
  expect(h.onChangeCalls()).toBe(4);
  const after = await h.call("brain.list", {});
  expect(
    after.brains.find((b) => b.id === "harness:claude-code:default"),
  ).not.toHaveProperty("allowSwarm");
  const audits = h.storage.audit.list(h.owner.user.id, { kind: "brain.swarm" });
  expect(audits).toHaveLength(4);
  expect(audits[0]?.detail).toEqual({
    brain: "harness:claude-code:default",
    allowSwarm: false,
  });
});

test("brain.swarm.set: an active session may widen or narrow without a recent sign-in; a dead session can do neither", async () => {
  const {
    DIRECTIONAL_STEP_UP,
    requireRecentAuth,
    STEP_UP_METHODS,
    widensBrainSwarm,
  } = await import("../accounts/step-up.ts");
  expect(STEP_UP_METHODS as readonly string[]).toContain("brain.swarm.set");
  expect(DIRECTIONAL_STEP_UP["brain.swarm.set"]).toBeDefined();

  expect(widensBrainSwarm({ allowSwarm: true })).toBe(true);
  expect(widensBrainSwarm({ allowSwarm: false })).toBe(false);
  expect(widensBrainSwarm({})).toBe(true);
  expect(widensBrainSwarm(null)).toBe(true);
  expect(widensBrainSwarm({ allowSwarm: "false" })).toBe(true);

  const h = setup();
  const recentState = { recent: false, trusted: true };
  const gated = requireRecentAuth(h.handler, {
    recent: () => recentState.recent,
    trusted: () => recentState.trusted,
    claimed: () => true,
  });
  const setSwarm = gated.client?.methods?.["brain.swarm.set"] as (
    c: ClientConnection,
    p: unknown,
  ) => unknown;
  const conn = {
    identity: { role: "client", userId: h.owner.user.id, session: "digest" },
  } as unknown as ClientConnection;
  const brain = { kind: "api", providerId: h.provider.id };

  // An active session signed in long ago widens (`allowSwarm: true`) and narrows.
  expect(setSwarm(conn, { brain, allowSwarm: true })).toEqual({
    brain,
    allowSwarm: true,
  });
  expect(setSwarm(conn, { brain, allowSwarm: false })).toEqual({
    brain,
    allowSwarm: false,
  });
  // A dead session can do neither, even if it once signed in recently.
  recentState.trusted = false;
  recentState.recent = true;
  for (const allowSwarm of [true, false]) {
    expect(() => setSwarm(conn, { brain, allowSwarm })).toThrow(
      "sign in again",
    );
  }
});

test("harnessNotReady tells Command Code users to update the Hub image or CLI when too old", () => {
  expect(harnessNotReady(ready("commandcode", { tooOld: true }))).toBe(
    "Too old: update the Hub image or Command Code CLI",
  );
  expect(harnessNotReady(ready("claude-code", { tooOld: true }))).toBe(
    "Too old: update it in Settings",
  );
});

test("brain.list hides harnesses that are neither installed nor configured, while keeping installed, configured, or bot-assigned ones", async () => {
  const uninstalled = (
    id: HarnessView["id"],
    over: Partial<HarnessView> = {},
  ): HarnessView => ({
    id,
    found: "none",
    tooOld: false,
    signIn: "unknown",
    adapter: "ready",
    accounts: [
      {
        id: "default",
        label: "default",
        email: null,
        createdAt: 1,
        signIn: "unknown",
        refused: false,
        ready: false,
        reason: "Not installed",
      },
    ],
    ...over,
  });

  const h = setup([
    ready("claude-code", { account: "me@example.com" }),
    ready("codex", { signIn: "signed-out" }),
    uninstalled("opencode"),
    uninstalled("grok", {
      accounts: [
        {
          id: "default",
          label: "Personal",
          email: null,
          createdAt: 1,
          signIn: "unknown",
          refused: false,
          ready: false,
          reason: "Not installed",
        },
      ],
    }),
    uninstalled("commandcode"),
    uninstalled("antigravity"),
  ]);

  // Assigned to a bot (primary or backup) or enabled keeps an uninstalled brain visible.
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    backupBrain: {
      kind: "harness",
      runtimeId: "commandcode",
      accountId: "default",
    },
  });
  h.storage.runtimeSettings.setEnabled("antigravity", true);

  const r = await h.call("brain.list", {});
  expect(r.brains.map((b) => [b.id, b.ready, b.reason])).toEqual([
    ["harness:claude-code:default", true, undefined],
    ["harness:codex:default", false, "Not signed in"],
    ["harness:grok:default", false, "Not installed"],
    ["harness:commandcode:default", false, "Not installed"],
    ["harness:antigravity:default", false, "Not installed"],
    [`api:${h.provider.id}`, true, undefined],
  ]);
});

test("brain.approval.set saves and clears specific models on both harness and API brains, rejecting non-chat/decision/retired/flag models", async () => {
  const h = setup([ready("claude-code"), ready("codex"), ready("grok")]);
  h.storage.providers.update(h.owner.user.id, h.provider.id, {
    models: [
      "deepseek-chat",
      "deepseek-reasoner",
      "text-embedding-3-large",
      "models/gemini-4-argon",
      "models/gemini-2.5-flash-image",
      "~typesafe/jev-latest",
      "models/gemini-decision-2",
    ],
  });

  // Pin a specific Claude Code model, verify persistence & audit log, then clear back to Auto.
  const pinnedClaude: BotBrain = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "haiku",
  };
  expect(await h.call("brain.approval.set", { brain: pinnedClaude })).toEqual({
    brain: pinnedClaude,
  });
  expect((await h.call("brain.approval.get", {})).brain).toEqual(pinnedClaude);
  const audits = h.storage.audit.list(h.owner.user.id, {
    kind: "brain.approval",
    limit: 10,
  });
  expect(
    audits.some(
      (row) =>
        (row.detail as Record<string, unknown> | undefined)?.model === "haiku",
    ),
  ).toBe(true);

  const autoClaude: BotBrain = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  };
  expect(await h.call("brain.approval.set", { brain: autoClaude })).toEqual({
    brain: autoClaude,
  });
  expect((await h.call("brain.approval.get", {})).brain).toEqual(autoClaude);

  // Pin a specific API model, then clear back to Auto (recommended) on the same provider.
  const pinnedApi: BotBrain = {
    kind: "api",
    providerId: h.provider.id,
    model: "deepseek-reasoner",
  };
  expect(await h.call("brain.approval.set", { brain: pinnedApi })).toEqual({
    brain: pinnedApi,
  });
  const autoApi: BotBrain = {
    kind: "api",
    providerId: h.provider.id,
  };
  expect(await h.call("brain.approval.set", { brain: autoApi })).toEqual({
    brain: autoApi,
  });
  expect((await h.call("brain.approval.get", {})).brain).toEqual(autoApi);

  // Reject non-chat, retired, decision-only, and flag-shaped models for both API and harness brains.
  for (const badModel of [
    "text-embedding-3-large",
    "models/gemini-4-argon",
    "models/gemini-2.5-flash-image",
    "~typesafe/jev-latest",
    "models/gemini-decision-2",
  ]) {
    const err = await h.failure(() =>
      h.call("brain.approval.set", {
        brain: { kind: "api", providerId: h.provider.id, model: badModel },
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
  }
  for (const badHarnessModel of [
    "--evil-flag",
    "bad model",
    "gemini-4-argon",
    "~typesafe/jev-latest",
    "text-embedding-3-large",
  ]) {
    const err = await h.failure(() =>
      h.call("brain.approval.set", {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model: badHarnessModel,
        },
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
  }

  // Reject Auto on an API provider that has ONLY non-chat / decision models enabled.
  h.storage.providers.update(h.owner.user.id, h.provider.id, {
    modelFilter: {
      mode: "only",
      ids: ["~typesafe/jev-latest", "models/gemini-4-argon"],
    },
  });
  const noEligibleErr = await h.failure(() =>
    h.call("brain.approval.set", {
      brain: { kind: "api", providerId: h.provider.id },
    }),
  );
  expect(noEligibleErr.code).toBe(ErrorCode.InvalidParams);
});

test("brain.backup.get and brain.backup.set persist Hub default backup brain, reject Antigravity, and enforce owner-only", async () => {
  const h = setup([ready("claude-code"), ready("antigravity")]);
  expect((await h.call("brain.backup.get", {})).brain).toBeNull();

  const claude = {
    kind: "harness" as const,
    runtimeId: "claude-code" as const,
    accountId: "default",
  };
  expect(await h.call("brain.backup.set", { brain: claude })).toEqual({
    brain: claude,
  });
  expect((await h.call("brain.backup.get", {})).brain).toEqual(claude);

  const agyErr = await h.failure(() =>
    h.call("brain.backup.set", {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    }),
  );
  expect(agyErr.code).toBe(ErrorCode.InvalidParams);

  const memberErr = await h.failure(() =>
    h.call("brain.backup.set", { brain: null }, h.member.user.id),
  );
  expect(memberErr.code).toBe(ErrorCode.Forbidden);

  expect(await h.call("brain.backup.set", { brain: null })).toEqual({
    brain: null,
  });
  expect((await h.call("brain.backup.get", {})).brain).toBeNull();
});

test("brain.subtaskGuardrails.set persists both toggles independently, preserves allowSwarm, audits, enforces owner-only, and projects onto BrainView", async () => {
  const h = setup([ready("antigravity"), ready("claude-code")]);
  const apiRef = {
    kind: "api" as const,
    providerId: h.owner.provider.id as ProviderId,
  };
  const agyRef = {
    kind: "harness" as const,
    runtimeId: "antigravity" as const,
    accountId: "default",
  };

  // Safe conservative defaults: both toggles off
  expect(
    h.storage.runtimeSettings.subtaskGuardrails("harness:antigravity:default"),
  ).toEqual({
    allowSubtaskModels: false,
    allowOtherBrains: false,
  });

  // Enable allowSwarm first to prove guardrail updates preserve it
  await h.call("brain.swarm.set", { brain: agyRef, allowSwarm: true });

  // Non-owner is refused
  const memberErr = await h.failure(() =>
    h.call(
      "brain.subtaskGuardrails.set",
      { brain: agyRef, allowSubtaskModels: true },
      h.member.user.id,
    ),
  );
  expect(memberErr.code).toBe(ErrorCode.Forbidden);

  // Foreign/missing provider, invalid runtimeId, and unknown account are refused
  const missingErr = await h.failure(() =>
    h.call("brain.subtaskGuardrails.set", {
      brain: {
        kind: "api",
        providerId: h.member.provider.id as ProviderId,
      },
      allowOtherBrains: true,
    }),
  );
  expect(missingErr.code).toBe(ErrorCode.NotFound);

  const badRuntimeErr = await h.failure(() =>
    h.call("brain.subtaskGuardrails.set", {
      brain: {
        kind: "harness",
        runtimeId: "acp:other",
        accountId: "default",
      },
      allowSubtaskModels: true,
    }),
  );
  expect(badRuntimeErr.code).toBe(ErrorCode.InvalidParams);

  const missingAcctErr = await h.failure(() =>
    h.call("brain.subtaskGuardrails.set", {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "a-missing",
      },
      allowSubtaskModels: true,
    }),
  );
  expect(missingAcctErr.code).toBe(ErrorCode.NotFound);

  // Partial toggle 1: allowSubtaskModels = true
  expect(
    await h.call("brain.subtaskGuardrails.set", {
      brain: agyRef,
      allowSubtaskModels: true,
    }),
  ).toEqual({
    brain: agyRef,
    allowSubtaskModels: true,
    allowOtherBrains: false,
  });
  expect(
    h.storage.runtimeSettings.allowSwarm("harness:antigravity:default"),
  ).toBe(true);

  // Partial toggle 2: allowOtherBrains = true preserves allowSubtaskModels = true
  expect(
    await h.call("brain.subtaskGuardrails.set", {
      brain: agyRef,
      allowOtherBrains: true,
    }),
  ).toEqual({
    brain: agyRef,
    allowSubtaskModels: true,
    allowOtherBrains: true,
  });

  // API brain toggle works too
  expect(
    await h.call("brain.subtaskGuardrails.set", {
      brain: apiRef,
      allowSubtaskModels: true,
    }),
  ).toEqual({
    brain: apiRef,
    allowSubtaskModels: true,
    allowOtherBrains: false,
  });

  // Projected onto brain.list BrainView
  const listed = await h.call("brain.list", {});
  const agyView = listed.brains.find(
    (b) => b.id === "harness:antigravity:default",
  );
  expect(agyView?.allowSwarm).toBe(true);
  expect(agyView?.allowSubtaskModels).toBe(true);
  expect(agyView?.allowOtherBrains).toBe(true);

  // Turn off allowSubtaskModels while preserving allowOtherBrains
  expect(
    await h.call("brain.subtaskGuardrails.set", {
      brain: agyRef,
      allowSubtaskModels: false,
    }),
  ).toEqual({
    brain: agyRef,
    allowSubtaskModels: false,
    allowOtherBrains: true,
  });

  // Audit entries recorded
  const audits = h.storage.audit.list(h.owner.user.id, {
    kind: "brain.subtask_guardrails",
  });
  expect(audits.length).toBeGreaterThanOrEqual(4);

  // Step-up metadata: widening vs narrowing directional predicate
  const { DIRECTIONAL_STEP_UP, STEP_UP_METHODS } = await import(
    "../accounts/step-up.ts"
  );
  expect(STEP_UP_METHODS as readonly string[]).toContain(
    "brain.subtaskGuardrails.set",
  );
  const directional = DIRECTIONAL_STEP_UP["brain.subtaskGuardrails.set"];
  expect(directional).toBeDefined();
  const fakeConn = {} as never;
  expect(directional?.(fakeConn, { allowSubtaskModels: true }, undefined)).toBe(
    true,
  );
  expect(directional?.(fakeConn, { allowOtherBrains: true }, undefined)).toBe(
    true,
  );
  expect(
    directional?.(
      fakeConn,
      { allowSubtaskModels: false, allowOtherBrains: true },
      undefined,
    ),
  ).toBe(true);
  expect(
    directional?.(fakeConn, { allowSubtaskModels: false }, undefined),
  ).toBe(false);
  expect(
    directional?.(
      fakeConn,
      { allowSubtaskModels: false, allowOtherBrains: false },
      undefined,
    ),
  ).toBe(false);
  // Malformed/empty patch fails closed to widening
  expect(directional?.(fakeConn, {}, undefined)).toBe(true);
});

test("invalidateModels clears cached harness models immediately so upgraded Claude Code 5.6 models appear without waiting for TTL", async () => {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  let claudeModels = [
    {
      id: "opus",
      label: "Opus 5.5",
      reasoning: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "sonnet",
      label: "Sonnet 5.5",
      reasoning: ["low", "medium", "high", "xhigh", "max"],
    },
  ];
  let codexReads = 0;
  let claudeReads = 0;
  const brains = createBrains({
    storage,
    scan: async () => [ready("claude-code"), ready("codex")],
    adapter: (id) => ({
      models: async () => {
        if (id === "claude-code") {
          claudeReads++;
          return claudeModels;
        }
        codexReads++;
        return [{ id: "gpt-5.6-luna", reasoning: ["low", "medium", "high"] }];
      },
    }),
    apiBrains: async () => [],
  });

  const before = await brains.list(owner.user.id);
  const ccBefore = before.brains.find(
    (b) => b.id === "harness:claude-code:default",
  );
  expect(ccBefore?.models.map((m) => m.label)).toEqual([
    "Opus 5.5",
    "Sonnet 5.5",
  ]);
  expect(claudeReads).toBe(1);
  expect(codexReads).toBe(1);

  // Runtime updates to 2.1.357; without invalidation the TTL cache would still return 5.5.
  claudeModels = [
    {
      id: "opus",
      label: "Opus 5.6",
      reasoning: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "sonnet",
      label: "Sonnet 5.6",
      reasoning: ["low", "medium", "high", "xhigh", "max"],
    },
  ];
  brains.invalidateModels("claude-code");

  const after = await brains.list(owner.user.id);
  const ccAfter = after.brains.find(
    (b) => b.id === "harness:claude-code:default",
  );
  expect(ccAfter?.models.map((m) => m.label)).toEqual([
    "Opus 5.6",
    "Sonnet 5.6",
  ]);
  expect(claudeReads).toBe(2);
  expect(codexReads).toBe(1);
});

test("P1-3: a member's own signed-in harness account appears in brain.list for that member", async () => {
  const storage = memoryStorage();
  seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  storage.runtimeSettings.setEnabled("claude-code", true);
  storage.runtimeAccounts.add(
    "claude-code",
    "a-member1234",
    1_700_000_000_000,
    member.user.id,
  );
  const scan = async (): Promise<HarnessView[]> => [
    {
      ...ready("claude-code"),
      accounts: [
        {
          id: "default",
          label: "Personal",
          email: "owner@example.com",
          createdAt: 1_700_000_000_000,
          signIn: "signed-in",
          refused: false,
          ready: true,
        },
        {
          id: "a-member1234",
          label: "Member Claude",
          email: "member@example.com",
          createdAt: 1_700_000_000_000,
          signIn: "signed-in",
          refused: false,
          ready: true,
        },
      ],
    },
  ];
  const brains = createBrains({
    storage,
    scan,
    adapter: () => ({ models: async () => [] }),
    apiBrains: async () => [],
  });

  const memberList = await brains.list(member.user.id);
  expect(memberList.brains.map((b) => b.id)).toContain(
    "harness:claude-code:a-member1234",
  );
  expect(memberList.brains.map((b) => b.id)).not.toContain(
    "harness:claude-code:default",
  );
});
