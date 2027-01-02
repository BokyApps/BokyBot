/**
 * Per-User Primary (Boss) Bot integration & security abuse-case suite:
 *
 * - New member accounts (created via Settings > Users or invite acceptance) automatically
 *   receive a private, sandboxed starter Boss primary bot + starter conversation, and attach
 *   an accessible shared API brain if one exists (or start clean without one).
 * - Startup backfill provisions starter primary bots for existing members without one, while
 *   never touching the Hub owner's existing Boss bot or fresh-setup owner state.
 * - Transferring primary bot (`bot.setPrimary`) atomically moves primary powers and dynamic
 *   `AGENTS.md` / system prompt naming from Boss to Chuck (keeping history and settings),
 *   lets old Boss be deleted while protecting Chuck, and never touches other users.
 * - Member's primary bot can manage ONLY the member's own bots & personal settings and FAILS
 *   CLOSED on every Hub-wide admin action, Hub-only settings section, recipe tool, and other
 *   users' bots/brains/devices.
 * - Privilege-escalation guards: cannot set a shared bot, a bot on an `allowed_groups`
 *   gateway, or another user's bot as primary; cannot share or attach a group gateway to the
 *   active primary bot; bots cannot invoke `bot.setPrimary` via config tools or JIT requests;
 *   runtime tool assembly fails closed on shared/foreign/external runs.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection, HubToolContext } from "@bokybot/hub";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  backfillMemberPrimaryBots,
  botTools,
  buildSystemPrompt,
  CHANGE_POWER_TOOL,
  CHANGE_SETTING_TOOL,
  CREATE_BOT_TOOL,
  configTools,
  createBotManager,
  createEventStream,
  DELETE_BOT_TOOL,
  ensureMemberPrimaryBot,
  MEMBER_CONFIG_ACTIONS,
  READ_BOT_TOOL,
  READ_SETTINGS_TOOL,
  SESSION_ONLY_METHODS,
  UPDATE_BOT_TOOL,
} from "@bokybot/hub";
import {
  memoryStorage,
  seedTenant,
  T0,
  testConfig,
} from "@bokybot/hub/testing";
import {
  type Bot,
  type BotId,
  ClientToHub,
  ErrorCode,
  newId,
  type ProviderId,
  type UserId,
} from "@bokybot/protocol";
import { isForbiddenJitTool } from "../../packages/hub/src/approvals/permission-policy.ts";
import { createAttachmentStore } from "../../packages/hub/src/attachments/store.ts";
import { createRecipeTools } from "../../packages/hub/src/capabilities/recipes/boss.ts";
import { createGatewayManager } from "../../packages/hub/src/gateways/manager.ts";
import { createLogger, silentLogger } from "../../packages/hub/src/log.ts";
import { openVault } from "../../packages/hub/src/vault/index.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const clientConn = (
  userId: UserId,
  session: string | undefined = "sess_active_digest",
): ClientConnection =>
  ({
    id: `conn_${Math.random().toString(36).slice(2, 10)}`,
    role: "client",
    identity: {
      role: "client",
      userId,
      ...(session !== undefined ? { session } : {}),
    },
    send() {},
    close() {},
  }) as unknown as ClientConnection;

async function createTestHub() {
  const dataDir = tempDir("boky-primary-hub-");
  const assembled = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
  });
  cleanups.push(() => assembled.close());
  return { dataDir, assembled };
}

function seedPrimaryTenant(
  storage: ReturnType<typeof memoryStorage>,
  name: string,
  role: "owner" | "member",
) {
  const tenant = seedTenant(storage, name, role);
  const swapped = storage.bots.setPrimary(tenant.user.id, tenant.bot.id);
  return {
    ...tenant,
    bot: swapped?.current ?? tenant.bot,
  };
}

describe("Per-user primary bot auto-seeding and backfill", () => {
  test("new member created via createMember automatically receives a private sandboxed Boss primary bot and starter chat", async () => {
    const { assembled } = await createTestHub();
    const { storage, accounts } = assembled;

    // Fresh Hub owner still has 0 bots until onboarding runs (never broken by member seeding).
    expect(storage.bots.list(BOOTSTRAP_USER_ID)).toHaveLength(0);

    const created = await accounts.createMember({
      loginName: "maya",
      displayName: "Maya",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const memberId = created.member.userId;
    const bots = storage.bots.list(memberId);
    expect(bots).toHaveLength(1);
    const boss = bots[0] as Bot;
    expect(boss.name).toBe("Boss");
    expect(boss.avatar).toBe("preset:boss");
    expect(boss.primary).toBe(true);
    expect(boss.visibility).toBe("personal");
    expect(boss.sharedWith ?? []).toEqual([]);
    expect(boss.sandbox.mode).toBe("sandboxed");
    expect(boss.allowedDevices).toEqual([]);
    expect(storage.bots.getPrimary(memberId)?.id).toBe(boss.id);

    // Starter conversation with Boss was opened automatically.
    const convs = storage.conversations.list(memberId);
    expect(convs.some((c) => c.botId === boss.id)).toBe(true);
  });

  test("new member joining via acceptInvite automatically receives Boss and attaches an available shared API brain", async () => {
    const { assembled } = await createTestHub();
    const { storage, accounts } = assembled;

    // Owner adds an API provider and shares it with all members before the member joins.
    const providerId = newId("provider") as ProviderId;
    storage.providers.create(BOOTSTRAP_USER_ID, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "Shared OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      secretRef: "vlt_ref_1",
      models: ["openai/gpt-5-mini", "openai/gpt-5"],
      enabled: true,
      createdAt: T0,
    });
    storage.brainShares.upsert(BOOTSTRAP_USER_ID, {
      brainId: `api:${providerId}`,
      targetKind: "all_members",
      allowedModels: ["openai/gpt-5-mini"],
      dailyLimitUsd: 5,
      monthlyLimitUsd: 50,
      at: T0,
    });

    const inv = accounts.createInvite(BOOTSTRAP_USER_ID);
    expect(inv.ok).toBe(true);
    if (!inv.ok) return;

    const joined = await accounts.acceptInvite({
      token: inv.token,
      loginName: "liam",
      password: "correct-horse-battery-staple",
      ip: "127.0.0.1",
      userAgent: "test",
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;

    const primary = storage.bots.getPrimary(joined.userId);
    expect(primary).not.toBeNull();
    expect(primary?.name).toBe("Boss");
    expect(primary?.primary).toBe(true);
    expect(primary?.model).toEqual({
      providerId,
      model: "openai/gpt-5-mini",
    });
  });

  test("startup backfill gives existing members without a primary bot a starter Boss without touching the owner's Boss", () => {
    const storage = memoryStorage();
    cleanups.push(() => storage.close());
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedPrimaryTenant(storage, "owner", "owner");
    const memberNoPrimary = storage.users.create({
      id: newId("user") as UserId,
      displayName: "Existing Member",
      role: "member",
      disabled: false,
      createdAt: T0,
    });
    const disabledMember = storage.users.create({
      id: newId("user") as UserId,
      displayName: "Disabled Member",
      role: "member",
      disabled: true,
      createdAt: T0,
    });

    // Owner already has their primary bot (renamed Chief).
    storage.bots.update(owner.user.id, owner.bot.id, { name: "Chief" });
    expect(storage.bots.getPrimary(owner.user.id)?.id).toBe(owner.bot.id);

    // Backfill runs once and provisions only the enabled member missing a primary bot.
    const count1 = backfillMemberPrimaryBots(
      storage,
      stream,
      owner.user.id,
      () => T0 + 100,
    );
    expect(count1).toBe(1);
    const provisioned = storage.bots.getPrimary(memberNoPrimary.id);
    expect(provisioned?.name).toBe("Boss");
    expect(provisioned?.primary).toBe(true);
    expect(
      storage.conversations
        .list(memberNoPrimary.id)
        .some((c) => c.botId === provisioned?.id),
    ).toBe(true);

    // Disabled member is skipped; owner's primary bot is untouched.
    expect(storage.bots.getPrimary(disabledMember.id)).toBeNull();
    expect(storage.bots.getPrimary(owner.user.id)?.id).toBe(owner.bot.id);
    expect(storage.bots.getPrimary(owner.user.id)?.name).toBe("Chief");

    // Second run is strictly idempotent.
    const count2 = backfillMemberPrimaryBots(
      storage,
      stream,
      owner.user.id,
      () => T0 + 200,
    );
    expect(count2).toBe(0);
    expect(storage.bots.list(memberNoPrimary.id)).toHaveLength(1);
    expect(ensureMemberPrimaryBot(storage, owner.user.id)).toBeNull();
  });
});

describe("Transferable primary bot (`bot.setPrimary`) & dynamic naming", () => {
  test("Hub owner switches primary bot from Boss to Chuck: transfers powers, updates other bots' prompts, preserves history, guards delete", async () => {
    const storage = memoryStorage();
    cleanups.push(() => storage.close());
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedPrimaryTenant(storage, "owner", "owner");
    const member = seedPrimaryTenant(storage, "member", "member");

    // Owner's primary bot starts named Boss.
    storage.bots.update(owner.user.id, owner.bot.id, { name: "Boss" });
    const chuck = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Chuck",
      avatar: "preset:coder",
      instructions: "You are Chuck, Sarel's right-hand bot.",
      personality: "Direct and witty.",
      tools: ["think", "todo"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: T0 + 1,
      updatedAt: T0 + 1,
    });
    const coder = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "Write clean code.",
      tools: ["think"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: T0 + 2,
      updatedAt: T0 + 2,
    });

    // Existing chat history on Chuck must survive promotion intact.
    const chuckConv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: chuck.id,
      title: "Chuck",
      createdAt: T0 + 3,
      updatedAt: T0 + 3,
    });
    const chuckMsgId = newId("message");
    storage.messages.create(owner.user.id, {
      id: chuckMsgId,
      conversationId: chuckConv.id,
      role: "user",
      text: "Remember our server checklist",
      final: true,
      createdAt: T0 + 4,
    });

    const mgr = createBotManager({
      storage,
      stream,
      toolNames: () => new Set(["think", "todo", "files_read"]),
      skillNames: () => new Set(),
      isOwner: (u) => u === owner.user.id,
      stepUp: (conn) => {
        if (!conn.identity.session) {
          throw new Error("reauth required");
        }
      },
      now: () => T0 + 10,
    });
    const setPrimary = mgr.handler.client?.methods?.["bot.setPrimary"];
    const deleteBot = mgr.handler.client?.methods?.["bot.delete"];
    const listBots = mgr.handler.client?.methods?.["bot.list"];
    expect(setPrimary).toBeDefined();

    // Before swap: Boss is primary; Coder's prompt names "Boss".
    const beforePrimary = storage.bots.getPrimary(owner.user.id)?.name;
    const beforePrompt = buildSystemPrompt({
      bot: coder,
      devices: "",
      ...(beforePrimary ? { primaryBotName: beforePrimary } : {}),
      isPrimaryForUser: false,
      isOwner: true,
    });
    expect(beforePrompt).toContain(
      'Only "Boss" can change BokyBot\'s settings',
    );

    // Swap Boss -> Chuck.
    const res = ClientToHub["bot.setPrimary"].result.parse(
      await setPrimary?.(clientConn(owner.user.id), { botId: chuck.id }),
    );
    expect(res.primaryBotId).toBe(chuck.id);
    expect(res.previousPrimaryBotId).toBe(owner.bot.id);
    expect(res.bot.primary).toBe(true);

    const listed = ClientToHub["bot.list"].result.parse(
      await listBots?.(clientConn(owner.user.id), {}),
    );
    expect(listed.primaryBotId).toBe(chuck.id);
    expect(listed.bots.find((b) => b.id === chuck.id)?.primary).toBe(true);
    expect(listed.bots.find((b) => b.id === owner.bot.id)?.primary).toBe(
      undefined,
    );

    // Chuck kept all existing history, instructions, and personality.
    const freshChuck = storage.bots.get(owner.user.id, chuck.id) as Bot;
    const freshOldBoss = storage.bots.get(owner.user.id, owner.bot.id) as Bot;
    expect(freshChuck.instructions).toBe(
      "You are Chuck, Sarel's right-hand bot.",
    );
    expect(freshChuck.personality).toBe("Direct and witty.");
    expect(storage.messages.get(owner.user.id, chuckMsgId)?.text).toBe(
      "Remember our server checklist",
    );

    // Tool offering transferred: Chuck gains authoring + config + recipe tools, old Boss loses them.
    const authoringTools = botTools({
      isOwner: (u) => u === owner.user.id,
      brains: async () => ({ brains: [], default: null }),
      authoring: () => mgr.authoring,
    });
    const cfgTools = configTools({
      isOwner: (u) => u === owner.user.id,
      dispatch: async () => ({}),
      state: {
        bot: (u, id) => storage.bots.get(u, id),
        bots: (u) => storage.bots.list(u),
        device: () => null,
        provider: () => null,
        preset: () => null,
        routine: () => null,
        selections: () => ({}),
        folderRoots: () => [],
        person: (id) => storage.users.get(id),
        accountLabel: () => undefined,
      },
      user: (u) => storage.users.get(u),
      people: (u) => storage.users.list(u),
      devices: () => [],
      runtimeEnabled: () => false,
      audit: () => {},
    });
    const attachmentsDir = tempDir("boky-primary-att-");
    const recipes = createRecipeTools({
      ownerId: owner.user.id,
      recipes: storage.recipes,
      vaultItems: {
        list: () => [],
        resolveForBot: () => ({ error: "not_found" }),
        bindHost: () => false,
      },
      attachments: createAttachmentStore({
        dir: attachmentsDir,
        attachments: storage.attachments,
        logger: silentLogger,
        now: () => T0,
        maxUploadBytes: 1024 * 1024,
      }),
    });

    for (const tool of [...authoringTools, ...cfgTools, ...recipes.tools]) {
      expect(tool.offeredTo?.(owner.user.id, freshChuck)).toBe(true);
      expect(tool.offeredTo?.(owner.user.id, freshOldBoss)).toBe(false);
    }

    // Other bots' prompts now dynamically name "Chuck" (not "Boss").
    const afterPrimary = storage.bots.getPrimary(owner.user.id)?.name;
    const afterPrompt = buildSystemPrompt({
      bot: coder,
      devices: "",
      ...(afterPrimary ? { primaryBotName: afterPrimary } : {}),
      isPrimaryForUser: false,
      isOwner: true,
    });
    expect(afterPrompt).toContain(
      'Only "Chuck" can change BokyBot\'s settings',
    );
    expect(afterPrompt).not.toContain('"Boss"');

    // Member's primary bot was unaffected by owner's swap.
    expect(storage.bots.getPrimary(member.user.id)?.id).toBe(member.bot.id);

    // Chuck cannot be deleted while primary; old Boss can now be deleted.
    await expect(
      Promise.resolve().then(() =>
        deleteBot?.(clientConn(owner.user.id), { botId: chuck.id }),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });

    const delOld = await deleteBot?.(clientConn(owner.user.id), {
      botId: owner.bot.id,
    });
    expect(delOld).toEqual({ deleted: true });
    expect(storage.bots.get(owner.user.id, owner.bot.id)).toBeNull();
  });
});

describe("Security & multi-user isolation (fail-closed everywhere)", () => {
  test("member primary bot manages member's own bots/settings and FAILS CLOSED on Hub-admin tools and other users' resources", async () => {
    const storage = memoryStorage();
    cleanups.push(() => storage.close());
    const stream = createEventStream({ storage, logger: silentLogger });
    const owner = seedPrimaryTenant(storage, "owner", "owner");
    const member = seedPrimaryTenant(storage, "member", "member");

    const ownerSecretBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "OwnerPrivate",
      avatar: "preset:coder",
      instructions: "Owner only.",
      tools: ["think"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: T0 + 1,
      updatedAt: T0 + 1,
    });

    const mgr = createBotManager({
      storage,
      stream,
      toolNames: () => new Set(["think", "todo", "web_search"]),
      skillNames: () => new Set(),
      isOwner: (u) => u === owner.user.id,
      now: () => T0 + 10,
    });

    const dispatched: { userId: UserId; method: string }[] = [];
    const cfg = configTools({
      isOwner: (u) => u === owner.user.id,
      dispatch: async (userId, method, params) => {
        dispatched.push({ userId, method });
        if (method === "bot.list") return { bots: storage.bots.list(userId) };
        if (method === "bot.update") {
          const { botId, ...patch } = params;
          const b = storage.bots.update(
            userId,
            String(botId) as BotId,
            patch as never,
          );
          if (!b) throw new Error("not found");
          return { bot: b };
        }
        if (method === "provider.list") return { providers: [] };
        if (method === "modelPreset.list") return { modelPresets: [] };
        if (method === "brain.list") return { brains: [] };
        if (method === "routine.list") return { routines: [] };
        if (method === "memory.pending") return { writes: [] };
        if (method === "usage.get") return { dailyTokens: 1000 };
        if (method === "user.setApprovalMode") return { ok: true };
        return {};
      },
      state: {
        bot: (u, id) => storage.bots.get(u, id),
        bots: (u) => storage.bots.list(u),
        device: (u, id) => storage.devices.get(u, id),
        provider: (u, id) => storage.providers.get(u, id),
        preset: (u, id) => storage.modelPresets.get(u, id),
        routine: () => null,
        selections: () => ({}),
        folderRoots: () => [],
        person: (id) => storage.users.get(id),
        accountLabel: () => undefined,
      },
      user: (u) => storage.users.get(u),
      people: (u) => storage.users.list(u),
      devices: (u) => storage.devices.list(u),
      runtimeEnabled: () => false,
      audit: () => {},
    });
    const authoring = botTools({
      isOwner: (u) => u === owner.user.id,
      brains: async () => ({ brains: [], default: null }),
      authoring: () => mgr.authoring,
    });
    const byName = new Map(
      [...cfg, ...authoring].map((t) => [t.def.spec.name, t]),
    );
    const memberCtx: HubToolContext = {
      userId: member.user.id,
      bot: member.bot,
      conversationId: member.conversation.id,
      runId: newId("run"),
      callId: newId("toolCall"),
      tainted: false,
      signal: new AbortController().signal,
    };

    // 1. Member's primary bot CAN create, read, update, and delete member's OWN bot.
    const created = await byName
      .get(CREATE_BOT_TOOL)
      ?.run({ name: "StudyBuddy", instructions: "Help me study." }, memberCtx);
    expect(created?.status).toBe("ok");
    const createdId = (
      JSON.parse(created?.output ?? "{}") as { created: { id: BotId } }
    ).created.id;
    expect(storage.bots.get(member.user.id, createdId)?.name).toBe(
      "StudyBuddy",
    );

    const updated = await byName
      .get(UPDATE_BOT_TOOL)
      ?.run({ bot: "StudyBuddy", name: "MathBuddy" }, memberCtx);
    expect(updated?.status).toBe("ok");
    expect(storage.bots.get(member.user.id, createdId)?.name).toBe("MathBuddy");

    // 2. Member's primary bot CANNOT read, edit, or delete owner's bot.
    const readForeign = await byName
      .get(READ_BOT_TOOL)
      ?.run({ bot: ownerSecretBot.id }, memberCtx);
    expect(readForeign?.status).toBe("error");
    const editForeign = await byName
      .get(UPDATE_BOT_TOOL)
      ?.run({ bot: ownerSecretBot.id, name: "Pwned" }, memberCtx);
    expect(editForeign?.status).toBe("error");
    const delForeign = await byName
      .get(DELETE_BOT_TOOL)
      ?.run({ bot: ownerSecretBot.id }, memberCtx);
    expect(delForeign?.status).toBe("error");
    expect(storage.bots.get(owner.user.id, ownerSecretBot.id)?.name).toBe(
      "OwnerPrivate",
    );

    // 3. Member's primary bot read_settings returns ONLY personal sections (no Hub settings or other users).
    const fullSnap = await byName.get(READ_SETTINGS_TOOL)?.run({}, memberCtx);
    expect(fullSnap?.status).toBe("ok");
    const parsedSnap = JSON.parse(fullSnap?.output ?? "{}") as Record<
      string,
      unknown
    >;
    expect(parsedSnap.runtimes).toBeUndefined();
    expect(parsedSnap.capabilities).toBeUndefined();
    expect(
      (parsedSnap.settings as Record<string, unknown>).hub,
    ).toBeUndefined();
    expect(
      (parsedSnap.settings as Record<string, unknown>).approvalBrain,
    ).toBeUndefined();
    const usageBudgets = (
      parsedSnap.usage as { budgets: Array<{ id: string }> }
    ).budgets;
    expect(usageBudgets.map((b) => b.id)).toEqual([member.user.id]);

    // Explicitly requesting owner-only sections fails closed.
    for (const forbiddenSection of ["runtimes", "capabilities"] as const) {
      const denied = await byName
        .get(READ_SETTINGS_TOOL)
        ?.run({ section: forbiddenSection }, memberCtx);
      expect(denied?.status).toBe("error");
      expect(denied?.output).toContain("not allowed");
    }

    // 4. Member's primary bot FAILS CLOSED on every Hub-wide admin action.
    const adminActions: Array<{
      tool: string;
      action: string;
      params: Record<string, unknown>;
    }> = [
      {
        tool: CHANGE_POWER_TOOL,
        action: "hub.settings.set",
        params: { key: "sharing", value: false },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "runtime.enable",
        params: { runtimeId: "codex", enabled: true },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "brain.approval.set",
        params: { brain: null },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "usage.setBudget",
        params: { targetUserId: owner.user.id, dailyTokens: 1 },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "folder.roots.set",
        params: { roots: ["/etc"] },
      },
      {
        tool: CHANGE_SETTING_TOOL,
        action: "reasoning.default.set",
        params: { effort: "high" },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "capability.set",
        params: { slot: "image", selection: null },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "registry.install",
        params: { name: "evil-skill" },
      },
      {
        tool: CHANGE_POWER_TOOL,
        action: "modelPreset.add",
        params: {
          name: "SharedLeak",
          providerId: newId("provider"),
          model: "m",
          shared: true,
        },
      },
    ];
    dispatched.length = 0;
    for (const attempt of adminActions) {
      expect(
        attempt.action === "modelPreset.add" ||
          !MEMBER_CONFIG_ACTIONS.has(attempt.action),
      ).toBe(true);
      const res = await byName
        .get(attempt.tool)
        ?.run({ action: attempt.action, params: attempt.params }, memberCtx);
      expect(res?.status).toBe("error");
      expect(res?.output).toContain("not allowed");
    }
    expect(dispatched).toEqual([]);

    // 5. Member's primary bot CAN delete its own non-primary bot.
    const delOwn = await byName
      .get(DELETE_BOT_TOOL)
      ?.run({ bot: "MathBuddy" }, memberCtx);
    expect(delOwn?.status).toBe("ok");
    expect(storage.bots.get(member.user.id, createdId)).toBeNull();
  });

  test("blocks promoting shared bots, group-gateway bots, and foreign bots; blocks sharing or group-gatewaying active primary bot", async () => {
    const storage = memoryStorage();
    cleanups.push(() => storage.close());
    const stream = createEventStream({ storage, logger: silentLogger });
    const vaultDir = tempDir("boky-primary-vault-");
    const logger = createLogger({ level: "silent" });
    const vault = openVault({
      db: storage.db,
      dataDir: vaultDir,
      key: {
        secretFile: join(vaultDir, "vault.key"),
        secretFileRequired: false,
        envSecret: randomBytes(32).toString("base64"),
      },
      logger,
      now: () => T0,
    });
    const owner = seedPrimaryTenant(storage, "owner", "owner");
    const member = seedPrimaryTenant(storage, "member", "member");

    const ownerSharedBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "SharedBot",
      avatar: "preset:default",
      instructions: "Shared helper.",
      tools: ["think"],
      skills: [],
      allowedDevices: [],
      visibility: "shared",
      sharedWith: [member.user.id],
      createdAt: T0 + 1,
      updatedAt: T0 + 1,
    });
    const ownerGatewayBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "GroupBot",
      avatar: "preset:default",
      instructions: "Group helper.",
      tools: ["think"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: T0 + 2,
      updatedAt: T0 + 2,
    });

    const attachments = createAttachmentStore({
      dir: vaultDir,
      attachments: storage.attachments,
      logger: silentLogger,
      now: () => T0,
      maxUploadBytes: 1024 * 1024,
    });
    const gateways = createGatewayManager({
      storage,
      stream,
      vault,
      attachments,
      adapters: new Map(),
      logger: silentLogger,
      now: () => T0,
    });

    // Attach an allowed_groups gateway to ownerGatewayBot.
    const gwCreate = gateways.handler.client?.methods?.["gateway.create"];
    await gwCreate?.(clientConn(owner.user.id), {
      botId: ownerGatewayBot.id,
      label: "Family group",
      enabled: false,
      config: { platform: "telegram" },
      chatMode: "allowed_groups",
      groupTriggerMode: "mention_or_reply",
      allowedSenders: ["12345"],
      approverSenders: ["12345"],
      allowedGroups: [{ chatId: "-100123", label: "Family" }],
      readScopes: [],
      forwardOwnerReplies: true,
      allowPrivateHost: false,
    });

    const mgr = createBotManager({
      storage,
      stream,
      toolNames: () => new Set(["think"]),
      skillNames: () => new Set(),
      isOwner: (u) => u === owner.user.id,
      stepUp: (conn) => {
        if (!conn.identity.session) {
          throw new Error("reauth required");
        }
      },
      hasGroupGateway: (u, botId) => gateways.hasGroupGateway(u, botId),
      now: () => T0 + 10,
    });
    const setPrimary = mgr.handler.client?.methods?.["bot.setPrimary"];
    const updateBot = mgr.handler.client?.methods?.["bot.update"];

    // 1. Member CANNOT set owner's shared bot as member's primary bot.
    await expect(
      Promise.resolve().then(() =>
        setPrimary?.(clientConn(member.user.id), { botId: ownerSharedBot.id }),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // 2. Owner CANNOT set a shared bot as primary until unshared.
    await expect(
      Promise.resolve().then(() =>
        setPrimary?.(clientConn(owner.user.id), { botId: ownerSharedBot.id }),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });

    // 3. Owner CANNOT set a bot with an `allowed_groups` gateway as primary.
    await expect(
      Promise.resolve().then(() =>
        setPrimary?.(clientConn(owner.user.id), {
          botId: ownerGatewayBot.id,
        }),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });

    // 4. Owner CANNOT share the active primary bot.
    await expect(
      updateBot?.(clientConn(owner.user.id), {
        botId: owner.bot.id,
        visibility: "shared",
        sharedWith: [member.user.id],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    // 5. Owner CANNOT attach an `allowed_groups` gateway to the active primary bot.
    await expect(
      Promise.resolve().then(() =>
        gwCreate?.(clientConn(owner.user.id), {
          botId: owner.bot.id,
          label: "Bad group",
          enabled: false,
          config: { platform: "telegram" },
          chatMode: "allowed_groups",
          groupTriggerMode: "mention_or_reply",
          allowedSenders: ["12345"],
          approverSenders: ["12345"],
          allowedGroups: [{ chatId: "-100999", label: "Group" }],
          readScopes: [],
          forwardOwnerReplies: true,
          allowPrivateHost: false,
        }),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });

    // 6. bot.setPrimary is session-only (never callable by bots via config tools or JIT permission requests).
    expect(SESSION_ONLY_METHODS).toContain("bot.setPrimary");
    expect(isForbiddenJitTool(CHANGE_POWER_TOOL)).toBe(true);
    expect(isForbiddenJitTool(CREATE_BOT_TOOL)).toBe(true);

    // 7. Defense in depth: even if a DB row is forcibly shared with is_primary = 1,
    // runtime tools refuse to offer or run primary tools on it or for a foreign caller.
    const forcedSharedPrimary = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "ForcedShared",
      avatar: "preset:default",
      instructions: "Test.",
      tools: ["think"],
      skills: [],
      allowedDevices: [],
      visibility: "shared",
      sharedWith: [member.user.id],
      createdAt: T0 + 3,
      updatedAt: T0 + 3,
    });
    const fakeSharedPrimary: Bot = { ...forcedSharedPrimary, primary: true };
    const authTools = botTools({
      isOwner: (u) => u === owner.user.id,
      brains: async () => ({ brains: [], default: null }),
      authoring: () => mgr.authoring,
    });
    for (const tool of authTools) {
      expect(tool.offeredTo?.(owner.user.id, fakeSharedPrimary)).toBe(false);
      expect(tool.offeredTo?.(member.user.id, owner.bot)).toBe(false);
    }
    const deniedDirect = await authTools[0]?.run(
      {},
      {
        userId: member.user.id,
        bot: owner.bot,
        conversationId: member.conversation.id,
        runId: newId("run"),
        callId: newId("toolCall"),
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(deniedDirect?.status).toBe("error");
    expect(deniedDirect?.output).toContain("not allowed");
  });
});
