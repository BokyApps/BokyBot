import { afterEach, describe, expect, test } from "bun:test";
import {
  botManager,
  type ClientConnection,
  configTools,
  createEventStream,
  createGatewayManager,
  createProviderService,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  newId,
  parseTosBanRiskError,
  RpcError,
  TOS_BAN_RISK_ERROR_CODE,
  type UserId,
} from "@bokybot/protocol";

const stores: ReturnType<typeof memoryStorage>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});

function setup(opts?: {
  runtimeAuthMode?: (
    runtimeId: string,
  ) => "subscription" | "api-key" | undefined;
}) {
  const storage = memoryStorage();
  stores.push(storage);
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const secondMember = seedTenant(storage, "second");
  const stream = createEventStream({ storage, logger: silentLogger });

  const openrouter = storage.providers.create(owner.user.id, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: "api_key",
    secretRef: "sec_or",
    models: ["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
    enabled: true,
    createdAt: 1,
  });

  const chatgptSub = storage.providers.create(owner.user.id, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "ChatGPT",
    auth: "oauth",
    subscription: "openai",
    secretRef: "sec_sub_openai",
    models: ["gpt-5"],
    enabled: true,
    createdAt: 2,
  });

  const grokSub = storage.providers.create(owner.user.id, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "Grok",
    auth: "oauth",
    subscription: "xai",
    secretRef: "sec_sub_xai",
    models: ["grok-4"],
    enabled: true,
    createdAt: 3,
  });

  const opencodeGo = storage.providers.create(owner.user.id, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "OpenCode Go",
    baseUrl: "https://opencode.ai/zen/go/v1",
    auth: "api_key",
    secretRef: "sec_oc_go",
    models: ["glm-5"],
    enabled: true,
    createdAt: 4,
  });

  for (const rt of [
    "antigravity",
    "claude-code",
    "codex",
    "grok",
    "commandcode",
    "opencode",
  ] as const) {
    storage.runtimeSettings.setEnabled(rt, true);
  }

  const bots = botManager({
    storage,
    stream,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    isOwner: (id) => id === owner.user.id,
    accountReady: async (_rt, acct) => acct === "default",
    ...(opts?.runtimeAuthMode ? { runtimeAuthMode: opts.runtimeAuthMode } : {}),
  });

  const providers = createProviderService({
    storage,
    stream,
    logger: silentLogger,
    isOwner: (id) => id === owner.user.id,
    vault: {
      get: () => "secret",
      put: () => "sec_put",
      delete: () => true,
    },
    lookup: async () => ["93.184.216.34"],
    fetch: async () => new Response("{}"),
  });

  const vaultStore = new Map<string, string>();
  const gateways = createGatewayManager({
    storage,
    stream,
    vault: {
      put: (_u, _kind, value) => {
        const ref = `vlt_${vaultStore.size + 1}`;
        vaultStore.set(ref, value);
        return ref;
      },
      replace: (_u, ref, _kind, value) => {
        vaultStore.set(ref, value);
        return true;
      },
      get: (_u, ref) => vaultStore.get(ref) ?? null,
      delete: (_u, ref) => vaultStore.delete(ref),
      has: (_u, ref) => vaultStore.has(ref),
    },
    logger: silentLogger,
    ...(opts?.runtimeAuthMode ? { runtimeAuthMode: opts.runtimeAuthMode } : {}),
  });

  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as ClientConnection;

  const methods: Record<
    string,
    (c: ClientConnection, params: unknown) => unknown
  > = {
    ...(bots.client?.methods as Record<
      string,
      (c: ClientConnection, params: unknown) => unknown
    >),
    ...(providers.handler.client?.methods as Record<
      string,
      (c: ClientConnection, params: unknown) => unknown
    >),
    ...(gateways.handler.client?.methods as Record<
      string,
      (c: ClientConnection, params: unknown) => unknown
    >),
  };

  const call = async <M extends keyof typeof ClientToHub>(
    method: M,
    params: unknown,
    userId: UserId = owner.user.id,
  ) => {
    const fn = methods[method];
    if (!fn) throw new Error(`missing method ${method}`);
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    );
  };

  const expectTosConflict = async (fn: () => Promise<unknown>) => {
    let caught: unknown;
    try {
      await fn();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcError);
    const err = caught as RpcError;
    expect(err.code).toBe(ErrorCode.Conflict);
    const data = parseTosBanRiskError(err);
    expect(data).not.toBeNull();
    if (!data) throw new Error("expected ToS ban risk error data");
    expect(data.code).toBe(TOS_BAN_RISK_ERROR_CODE);
    return { err, data };
  };

  return {
    storage,
    owner,
    member,
    secondMember,
    openrouter,
    chatgptSub,
    grokSub,
    opencodeGo,
    call,
    expectTosConflict,
  };
}

describe("multi-user bot sharing ToS account-ban guardrails", () => {
  test("sharing a bot on Antigravity, Claude Code, Codex, Grok, Command Code, or OpenCode requires explicit confirmation, then succeeds and audits", async () => {
    const h = setup();
    for (const [runtimeId, expectedLabel] of [
      ["antigravity", "Antigravity"],
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
      ["grok", "Grok"],
      ["commandcode", "Command Code"],
      ["opencode", "OpenCode"],
    ] as const) {
      const { data } = await h.expectTosConflict(() =>
        h.call("bot.create", {
          name: `${expectedLabel} Shared`,
          brain: { kind: "harness", runtimeId, accountId: "default" },
          sharedWith: [h.member.user.id],
        }),
      );
      expect(data.trigger).toBe("share_bot");
      expect(data.sharedUserCount).toBe(1);
      expect(data.riskyBrains[0]?.label).toBe(expectedLabel);

      const created = await h.call("bot.create", {
        name: `${expectedLabel} Shared`,
        brain: { kind: "harness", runtimeId, accountId: "default" },
        sharedWith: [h.member.user.id],
        acknowledgeTosBanRisk: true,
      });
      if (!("bot" in created)) throw new Error("expected bot");
      expect(created.bot.visibility).toBe("shared");
      expect(created.bot.sharedWith).toEqual([h.member.user.id]);
    }
    const audits = h.storage.audit.list(h.owner.user.id, { limit: 100 });
    expect(
      audits.filter((a) => a.kind === "bot.tos_risk_acknowledged").length,
    ).toBe(6);
  });

  test("sharing a bot on a metered API brain proceeds with no ToS warning, and Claude Code/Codex in api-key mode are safe", async () => {
    const h = setup({
      runtimeAuthMode: (id) =>
        id === "claude-code" || id === "codex" ? "api-key" : "subscription",
    });

    const apiBot = await h.call("bot.create", {
      name: "Family OpenRouter",
      brain: {
        kind: "api",
        providerId: h.openrouter.id,
        model: "openai/gpt-5-mini",
      },
      sharedWith: [h.member.user.id],
    });
    if (!("bot" in apiBot)) throw new Error("expected bot");
    expect(apiBot.bot.visibility).toBe("shared");

    const claudeApiKeyBot = await h.call("bot.create", {
      name: "Family Claude API Key",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      sharedWith: [h.member.user.id],
    });
    if (!("bot" in claudeApiKeyBot)) throw new Error("expected bot");
    expect(claudeApiKeyBot.bot.visibility).toBe("shared");
  });

  test("switching an already-shared bot from safe API to risky primary, backup, OAuth subscription, or bot.setModel requires confirmation", async () => {
    const h = setup();
    const made = await h.call("bot.create", {
      name: "Household Bot",
      brain: {
        kind: "api",
        providerId: h.openrouter.id,
        model: "openai/gpt-5-mini",
      },
      sharedWith: [h.member.user.id],
    });
    if (!("bot" in made)) throw new Error("expected bot");

    // 1. Primary brain -> Claude Code
    const primaryBlock = await h.expectTosConflict(() =>
      h.call("bot.update", {
        botId: made.bot.id,
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      }),
    );
    expect(primaryBlock.data.trigger).toBe("change_brain");
    expect(primaryBlock.data.botName).toBe("Household Bot");
    expect(primaryBlock.data.sharedUserCount).toBe(1);
    expect(primaryBlock.data.riskyBrains[0]?.label).toBe("Claude Code");

    // 2. Backup brain -> Codex (while primary stays safe OpenRouter)
    const backupBlock = await h.expectTosConflict(() =>
      h.call("bot.update", {
        botId: made.bot.id,
        backupBrain: {
          kind: "harness",
          runtimeId: "codex",
          accountId: "default",
        },
      }),
    );
    expect(backupBlock.data.trigger).toBe("change_brain");
    expect(backupBlock.data.riskyBrains[0]?.slot).toBe("backup");
    expect(backupBlock.data.riskyBrains[0]?.label).toBe("Codex");

    // Confirm backup brain succeeds
    const withBackup = await h.call("bot.update", {
      botId: made.bot.id,
      backupBrain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
      },
      acknowledgeTosBanRisk: true,
    });
    if (!("bot" in withBackup)) throw new Error("expected bot");
    expect(withBackup.bot.backupBrain).toMatchObject({
      kind: "harness",
      runtimeId: "codex",
    });

    // 3. bot.setModel -> ChatGPT OAuth subscription requires confirmation
    const setModelBlock = await h.expectTosConflict(() =>
      h.call("bot.setModel", {
        botId: made.bot.id,
        model: { providerId: h.chatgptSub.id, model: "gpt-5" },
      }),
    );
    expect(setModelBlock.data.riskyBrains[0]?.label).toBe(
      "ChatGPT (Plus / Pro)",
    );

    const setModelOk = await h.call("bot.setModel", {
      botId: made.bot.id,
      model: { providerId: h.chatgptSub.id, model: "gpt-5" },
      acknowledgeTosBanRisk: true,
    });
    if (!("bot" in setModelOk)) throw new Error("expected bot");
    expect(setModelOk.bot.model?.providerId).toBe(h.chatgptSub.id);

    // 4. Unrelated edits (name/instructions) on already-shared risky bot do NOT re-prompt
    const renamed = await h.call("bot.update", {
      botId: made.bot.id,
      name: "Household Bot v2",
    });
    if (!("bot" in renamed)) throw new Error("expected bot");
    expect(renamed.bot.name).toBe("Household Bot v2");

    // 5. Adding a NEW recipient to an already-shared risky bot requires confirmation again
    const addRecipientBlock = await h.expectTosConflict(() =>
      h.call("bot.update", {
        botId: made.bot.id,
        sharedWith: [h.member.user.id, h.secondMember.user.id],
      }),
    );
    expect(addRecipientBlock.data.trigger).toBe("share_bot");
    expect(addRecipientBlock.data.sharedUserCount).toBe(2);
  });

  test("unshared personal bot switches to Antigravity/Claude Code without any ToS confirmation", async () => {
    const h = setup();
    const made = await h.call("bot.create", {
      name: "Personal Dev",
      brain: {
        kind: "api",
        providerId: h.openrouter.id,
        model: "openai/gpt-5-mini",
      },
    });
    if (!("bot" in made)) throw new Error("expected bot");

    const switched = await h.call("bot.update", {
      botId: made.bot.id,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    });
    if (!("bot" in switched)) throw new Error("expected bot");
    expect(switched.bot.brain).toMatchObject({
      kind: "harness",
      runtimeId: "antigravity",
    });
  });

  test("updating a modelPreset used by a shared bot from safe API to OAuth/OpenCode Go requires confirmation", async () => {
    const h = setup();
    const presetRes = await h.call("modelPreset.add", {
      name: "Shared Family Model",
      providerId: h.openrouter.id,
      model: "openai/gpt-5-mini",
      shared: false,
    });
    if (!("modelPreset" in presetRes)) throw new Error("expected preset");

    await h.call("bot.create", {
      name: "Preset Bot",
      modelPresetId: presetRes.modelPreset.id,
      sharedWith: [h.member.user.id],
    });

    // Switching the preset to Grok OAuth subscription requires confirmation
    const presetBlock = await h.expectTosConflict(() =>
      h.call("modelPreset.update", {
        modelPresetId: presetRes.modelPreset.id,
        providerId: h.grokSub.id,
        model: "grok-4",
      }),
    );
    expect(presetBlock.data.trigger).toBe("update_preset");
    expect(presetBlock.data.riskyBrains[0]?.label).toBe(
      "Grok (SuperGrok / X Premium)",
    );

    const presetOk = await h.call("modelPreset.update", {
      modelPresetId: presetRes.modelPreset.id,
      providerId: h.grokSub.id,
      model: "grok-4",
      acknowledgeTosBanRisk: true,
    });
    if (!("modelPreset" in presetOk)) throw new Error("expected preset");
    expect(presetOk.modelPreset.providerId).toBe(h.grokSub.id);

    // Creating a Hub-shared preset directly on OpenCode Go also requires confirmation
    const goBlock = await h.expectTosConflict(() =>
      h.call("modelPreset.add", {
        name: "Go Preset",
        providerId: h.opencodeGo.id,
        model: "glm-5",
        shared: true,
      }),
    );
    expect(goBlock.data.riskyBrains[0]?.label).toBe("OpenCode Go");
  });

  test("Boss config tools cannot silently bypass acknowledgeTosBanRisk when sharing a risky bot", async () => {
    const h = setup();
    const agyBot = await h.call("bot.create", {
      name: "My Agy Bot",
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    });
    if (!("bot" in agyBot)) throw new Error("expected bot");

    const boss = h.storage.bots.create(h.owner.user.id, {
      id: newId("bot"),
      primary: true,
      name: "Boss",
      avatar: "preset:boss",
      instructions: "Boss",
      tools: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      sandbox: { mode: "sandboxed" },
      createdAt: 1,
      updatedAt: 1,
    });

    const tools = configTools({
      isOwner: (id) => id === h.owner.user.id,
      dispatch: (userId, method, params) =>
        h.call(method as keyof typeof ClientToHub, params, userId),
      state: {
        bot: (u, id) => h.storage.bots.get(u, id),
        bots: (u) => h.storage.bots.list(u),
        device: () => null,
        provider: (u, id) => h.storage.providers.get(u, id),
        preset: (u, id) => h.storage.modelPresets.get(u, id),
        routine: () => null,
        selections: () => ({}),
        folderRoots: () => [],
        person: (id) => h.storage.users.get(id),
        accountLabel: () => undefined,
      },
      user: (id) => h.storage.users.get(id),
      people: (id) => h.storage.users.list(id),
      devices: () => [],
      runtimeEnabled: () => true,
      audit: () => undefined,
    });
    const changePower = tools.find((t) => t.def.spec.name === "change_power");
    if (!changePower) throw new Error("missing change_power");

    // Even if Boss tries to sneak acknowledgeTosBanRisk: true, config-tools strips/rejects it
    const res = await changePower.run(
      {
        action: "bot.update",
        params: {
          botId: agyBot.bot.id,
          visibility: "shared",
          sharedWith: [h.member.user.id],
          acknowledgeTosBanRisk: true,
        },
      },
      {
        userId: h.owner.user.id,
        bot: boss,
        conversationId: h.owner.conversation.id,
        runId: newId("run"),
        callId: newId("toolCall"),
        unattended: false,
      } as never,
    );
    expect(res.status).toBe("error");
    const stored = h.storage.bots.get(h.owner.user.id, agyBot.bot.id);
    expect(stored?.visibility).toBe("personal");
  });

  test("adding a multi-user gateway group to a bot on a ToS-risky brain requires confirmation, then succeeds", async () => {
    const h = setup();
    const claudeBot = await h.call("bot.create", {
      name: "Claude Group Bot",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    if (!("bot" in claudeBot)) throw new Error("expected bot");

    const blocked = await h.expectTosConflict(() =>
      h.call("gateway.create", {
        botId: claudeBot.bot.id,
        label: "Family Telegram",
        config: { platform: "telegram" },
        enabled: false,
        chatMode: "allowed_groups",
        allowedGroups: [{ chatId: "-100123456", label: "Family Group" }],
      }),
    );
    expect(blocked.data.trigger).toBe("gateway_group");
    expect(blocked.data.riskyBrains[0]?.label).toBe("Claude Code");

    const ok = await h.call("gateway.create", {
      botId: claudeBot.bot.id,
      label: "Family Telegram",
      config: { platform: "telegram" },
      enabled: false,
      chatMode: "allowed_groups",
      allowedGroups: [{ chatId: "-100123456", label: "Family Group" }],
      acknowledgeTosBanRisk: true,
    });
    if (!("gateway" in ok)) throw new Error("expected gateway");
    expect(ok.gateway.chatMode).toBe("allowed_groups");
    expect(ok.gateway.allowedGroups).toHaveLength(1);
  });

  test("passing a legacy safe model alongside sharedWith without clearing brain cannot bypass harness ToS confirmation", async () => {
    const h = setup();
    const claudeBot = await h.call("bot.create", {
      name: "Claude Personal",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    if (!("bot" in claudeBot)) throw new Error("expected bot");

    const blocked = await h.expectTosConflict(() =>
      h.call("bot.update", {
        botId: claudeBot.bot.id,
        sharedWith: [h.member.user.id],
        model: { providerId: h.openrouter.id, model: "openai/gpt-5-mini" },
      }),
    );
    expect(blocked.data.trigger).toBe("share_bot");
    expect(blocked.data.riskyBrains[0]?.label).toBe("Claude Code");
  });
});
