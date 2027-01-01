import { describe, expect, test } from "bun:test";
import {
  ClientToHub,
  ErrorCode,
  newId,
  RpcError,
  type RuntimeId,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { createBotManager, MAX_BOTS } from "./manage.ts";

type Method =
  | "bot.list"
  | "bot.create"
  | "bot.update"
  | "bot.delete"
  | "bot.reorder"
  | "tool.catalog";

function setup(opts: { stepUp?: () => void } = {}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const stream = createEventStream({ storage, logger: silentLogger });
  let t = 1_000_000;
  const { handler, authoring } = createBotManager({
    storage,
    stream,
    toolNames: () => new Set(["shell", "files_read", "web_fetch", "subagent"]),
    toolCatalog: () => [
      { name: "shell", summary: "Run a command on a device." },
      { name: "files_read", summary: "Read a file." },
      { name: "web_fetch", summary: "Fetch a web page." },
      { name: "subagent", summary: "Hand a task to a helper." },
    ],
    skillNames: () => new Set(["git-release"]),
    isOwner: (u) => u === alice.user.id,
    ...(opts.stepUp ? { stepUp: opts.stepUp } : {}),
    now: () => ++t,
  });
  const as = (userId: UserId) => {
    const conn = {
      identity: { role: "client", userId },
    } as unknown as ClientConnection;
    return async <M extends Method>(
      method: M,
      params: z.input<(typeof ClientToHub)[M]["params"]>,
    ): Promise<z.infer<(typeof ClientToHub)[M]["result"]>> => {
      const fn = handler.client?.methods?.[method] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      const result = await fn(conn, ClientToHub[method].params.parse(params));
      return ClientToHub[method].result.parse(result) as z.infer<
        (typeof ClientToHub)[M]["result"]
      >;
    };
  };
  return {
    storage,
    alice,
    bob,
    authoring,
    a: as(alice.user.id),
    b: as(bob.user.id),
  };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof RpcError ? e.code : "not an RpcError";
  }
  return "no error";
};

describe("H-20 bot.create", () => {
  test("a new bot is the owner's, personal, gets recommended non-device tools by default, and reaches no device until told to", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", { name: "Chef" });
    expect(bot).toMatchObject({
      userId: h.alice.user.id,
      name: "Chef",
      visibility: "personal",
      skills: [],
      allowedDevices: [],
    });
    expect(bot.tools).not.toContain("shell");
    expect(h.storage.bots.get(h.alice.user.id, bot.id)).toEqual(bot);
    // Explicit empty tools array is still honored.
    const { bot: minimal } = await h.a("bot.create", {
      name: "Minimal",
      tools: [],
    });
    expect(minimal.tools).toEqual([]);
  });

  test("tools, skills, devices and a model are kept when the owner has them", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", {
      name: "Ops",
      tools: ["shell", "mcp_gh", "mcp_gh_create_issue"],
      skills: ["git-release"],
      allowedDevices: [h.alice.device.id],
      model: { providerId: h.alice.provider.id, model: "m1" },
    });
    expect(bot.tools).toEqual(["shell", "mcp_gh", "mcp_gh_create_issue"]);
    expect(bot.allowedDevices).toEqual([h.alice.device.id]);
    expect(bot.model).toEqual({ providerId: h.alice.provider.id, model: "m1" });
  });

  test("a tool-safety preset is kept on create and changed on update", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", {
      name: "Ops",
      safetyPreset: "balanced",
    });
    expect(bot.safetyPreset).toBe("balanced");
    expect(h.storage.bots.get(h.alice.user.id, bot.id)?.safetyPreset).toBe(
      "balanced",
    );
    const { bot: cautious } = await h.a("bot.update", {
      botId: bot.id,
      safetyPreset: "cautious",
    });
    expect(cautious.safetyPreset).toBe("cautious");
    // Omitted keeps it; null (the editor's "Device default") clears it.
    const { bot: kept } = await h.a("bot.update", { botId: bot.id, name: "O" });
    expect(kept.safetyPreset).toBe("cautious");
    const { bot: cleared } = await h.a("bot.update", {
      botId: bot.id,
      safetyPreset: null,
    });
    expect(cleared.safetyPreset).toBeUndefined();
    // The editor sends null on create too: a new bot then has no preset.
    const { bot: plain } = await h.a("bot.create", {
      name: "Plain",
      safetyPreset: null,
    });
    expect(plain.safetyPreset).toBeUndefined();
  });

  test("OB-41 personality and a backup brain are kept on create, changed on update, and cleared", async () => {
    const h = setup();
    const backup = {
      kind: "api" as const,
      providerId: h.alice.provider.id,
      model: "m1",
    };
    const { bot } = await h.a("bot.create", {
      name: "Chef",
      personality: "Dry, warm, concise.",
      backupBrain: backup,
    });
    expect(bot.personality).toBe("Dry, warm, concise.");
    expect(bot.backupBrain).toEqual(backup);
    expect(h.storage.bots.get(h.alice.user.id, bot.id)).toMatchObject({
      personality: "Dry, warm, concise.",
      backupBrain: backup,
    });

    const { bot: changed } = await h.a("bot.update", {
      botId: bot.id,
      personality: "Warmer, with jokes.",
    });
    expect(changed.personality).toBe("Warmer, with jokes.");
    expect(changed.backupBrain).toEqual(backup);

    const { bot: cleared } = await h.a("bot.update", {
      botId: bot.id,
      backupBrain: null,
    });
    expect(cleared.backupBrain).toBeUndefined();
    expect(h.storage.bots.get(h.alice.user.id, bot.id)?.backupBrain).toBe(
      undefined,
    );
  });

  test("OB-41 a backup brain equal to the main brain is refused by field name and changes nothing", async () => {
    const h = setup();
    const model = { providerId: h.alice.provider.id, model: "m1" };
    const { bot } = await h.a("bot.create", { name: "Twin", model });
    expect(
      await code(
        h.a("bot.update", {
          botId: bot.id,
          backupBrain: { kind: "api", ...model },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    expect(h.storage.bots.get(h.alice.user.id, bot.id)?.backupBrain).toBe(
      undefined,
    );
  });

  test("Antigravity can be a backup brain (on another brain or a different model on Antigravity), while exact same brain+model is refused even if reasoning differs", async () => {
    const h = setup();
    h.storage.runtimeSettings.setEnabled("antigravity", true);
    h.storage.runtimeAccounts.add("antigravity", "default", 1, h.alice.user.id);
    const agyNeonHigh = {
      kind: "harness" as const,
      runtimeId: "antigravity" as const,
      accountId: "default",
      model: "gemini-4-neon",
      reasoning: "high" as const,
    };
    const agyNeonLow = {
      ...agyNeonHigh,
      reasoning: "low" as const,
    };
    const agyOpus = {
      kind: "harness" as const,
      runtimeId: "antigravity" as const,
      accountId: "default",
      model: "claude-opus-5-5",
      reasoning: "high" as const,
    };

    // 1. Non-Antigravity primary with Antigravity backup succeeds.
    const { bot: apiBot } = await h.a("bot.create", {
      name: "BackupAgy",
      backupBrain: agyNeonHigh,
    });
    expect(apiBot.backupBrain).toEqual(agyNeonHigh);

    // 2. Antigravity primary with a different Antigravity model as backup succeeds.
    const { bot: sameBrainDiffModel } = await h.a("bot.create", {
      name: "SameBrainDiffModel",
      brain: agyNeonHigh,
      backupBrain: agyOpus,
    });
    expect(sameBrainDiffModel.brain).toEqual(agyNeonHigh);
    expect(sameBrainDiffModel.backupBrain).toEqual(agyOpus);

    // 3. Exact same (brain, model) with different reasoning is refused.
    expect(
      await code(
        h.a("bot.update", {
          botId: sameBrainDiffModel.id,
          backupBrain: agyNeonLow,
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    expect(
      h.storage.bots.get(h.alice.user.id, sameBrainDiffModel.id)?.backupBrain,
    ).toEqual(agyOpus);
  });

  test("OB-41 tool.catalog returns every tool a bot may enable, sorted, with its summary", async () => {
    const h = setup();
    const { tools } = await h.a("tool.catalog", {});
    expect(tools.map((t) => t.name)).toEqual([
      "files_read",
      "shell",
      "subagent",
      "web_fetch",
    ]);
    expect(tools.find((t) => t.name === "shell")?.summary).toBe(
      "Run a command on a device.",
    );
    expect(tools.find((t) => t.name === "files_read")?.summary).toBe(
      "Read a file.",
    );
  });

  test("an unknown tool or skill, or a model the provider doesn't list, is refused by field name", async () => {
    const h = setup();
    for (const params of [
      { name: "x", tools: ["rm_rf_everything"] },
      { name: "x", skills: ["no-such-skill"] },
      { name: "x", model: { providerId: h.alice.provider.id, model: "m9" } },
    ]) {
      const err = await h.a("bot.create", params).catch((e) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).not.toContain("rm_rf");
      expect(err.message).not.toContain("no-such-skill");
    }
    expect(h.storage.bots.list(h.alice.user.id)).toHaveLength(1);
  });

  test(`the owner can own at most ${MAX_BOTS} bots`, async () => {
    const h = setup();
    for (let i = 1; i < MAX_BOTS; i++)
      await h.a("bot.create", { name: `b${i}` });
    expect(await code(h.a("bot.create", { name: "one too many" }))).toBe(
      ErrorCode.Conflict,
    );
  });
});

describe("H-20: everyone manages their own bots", () => {
  test("a member creates, edits and deletes their own bot, which starts sandboxed and private", async () => {
    const h = setup();
    const { bot } = await h.b("bot.create", { name: "Mine" });
    expect(bot).toMatchObject({
      userId: h.bob.user.id,
      sandbox: { mode: "sandboxed" },
      visibility: "personal",
      allowedDevices: [],
    });
    expect(bot.primary).not.toBe(true);
    const edited = await h.b("bot.update", { botId: bot.id, name: "Renamed" });
    expect(edited.bot.name).toBe("Renamed");
    expect(await h.b("bot.delete", { botId: bot.id })).toEqual({
      deleted: true,
    });
    expect(h.storage.bots.list(h.bob.user.id)).toEqual([h.bob.bot]);
  });

  test("a disabled member manages nothing", async () => {
    const h = setup();
    h.storage.users.update(h.bob.user.id, { disabled: true });
    expect(await code(h.b("bot.create", { name: "Mine" }))).toBe(
      ErrorCode.Forbidden,
    );
    expect(
      await code(h.b("bot.update", { botId: h.bob.bot.id, name: "x" })),
    ).toBe(ErrorCode.Forbidden);
    expect(await code(h.b("bot.delete", { botId: h.bob.bot.id }))).toBe(
      ErrorCode.Forbidden,
    );
  });

  test("a member can't use the owner's harness account, share a host bot, or touch the owner's bot", async () => {
    const h = setup();
    const claude = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    } as const;
    for (const invalidInput of [
      {
        visibility: "shared" as const,
        sharedWith: [h.alice.user.id],
        sandbox: { mode: "host" as const },
      },
      { brain: claude },
      { backupBrain: claude },
    ]) {
      expect(
        await code(h.b("bot.create", { name: "Wide", ...invalidInput })),
      ).toBe(ErrorCode.InvalidParams);
      expect(
        await code(h.b("bot.update", { botId: h.bob.bot.id, ...invalidInput })),
      ).toBe(ErrorCode.InvalidParams);
    }
    expect(
      await code(h.b("bot.update", { botId: h.alice.bot.id, name: "x" })),
    ).toBe(ErrorCode.NotFound);
    expect(await h.b("bot.delete", { botId: h.alice.bot.id })).toEqual({
      deleted: false,
    });
    expect(h.storage.bots.list(h.bob.user.id)).toEqual([h.bob.bot]);
    expect(h.storage.bots.get(h.alice.user.id, h.alice.bot.id)).toEqual(
      h.alice.bot,
    );
  });

  test("sharing a bot gives each member a conversation with it, once", async () => {
    const h = setup();
    const before = h.storage.events.headSeq(h.bob.user.id);
    const { bot } = await h.a("bot.create", {
      name: "Finance",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const withBot = () =>
      h.storage.conversations
        .list(h.bob.user.id)
        .filter((c) => c.botId === bot.id);
    expect(withBot()).toHaveLength(1);
    const told = h.storage.events.list(h.bob.user.id, { after: before });
    expect(told.map((e) => e.type)).toEqual(["conversation.created"]);
    // Unsharing and sharing again doesn't stack a second conversation.
    await h.a("bot.update", { botId: bot.id, visibility: "personal" });
    await h.a("bot.update", {
      botId: bot.id,
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    expect(withBot()).toHaveLength(1);
    // A personal bot introduces nobody.
    const { bot: mine } = await h.a("bot.create", { name: "Mine" });
    expect(
      h.storage.conversations
        .list(h.bob.user.id)
        .some((c) => c.botId === mine.id),
    ).toBe(false);
  });
});

describe("H-20 bot.update", () => {
  test("changes only the fields sent, and stamps the change", async () => {
    const h = setup();
    const before = h.alice.bot;
    const { bot } = await h.a("bot.update", {
      botId: before.id,
      name: "Renamed",
      tools: ["files_read"],
    });
    expect(bot.name).toBe("Renamed");
    expect(bot.tools).toEqual(["files_read"]);
    expect(bot.instructions).toBe(before.instructions);
    expect(bot.updatedAt).toBeGreaterThan(before.updatedAt);
  });

  test("re-saving a bot as it is never fails on a name it already carries; adding one does", async () => {
    const h = setup();
    // A tool that isn't configured now (web_search without a key), on a bot already.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      tools: ["web_search", "shell"],
    });
    const { bot } = await h.a("bot.update", {
      botId: h.alice.bot.id,
      tools: ["web_search", "shell"],
      name: "Same tools",
    });
    expect(bot.tools).toEqual(["web_search", "shell"]);
    expect(
      await code(
        h.a("bot.update", {
          botId: h.alice.bot.id,
          tools: ["web_search", "shell", "made_up"],
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
  });
});

describe("OB-50 a brain change hands the bot's sessions over", () => {
  test("update_bot changing only the reasoning on the same provider keeps the session", async () => {
    const h = setup();
    const model = { providerId: h.alice.provider.id, model: "m1" };
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, { model });
    const key = `fake:default:${h.alice.bot.id}` as RuntimeId;
    h.storage.runtimeSessions.put(
      h.alice.user.id,
      h.alice.conversation.id,
      key,
      "sess-1",
    );

    const { bot } = await h.authoring.update(
      h.alice.user.id,
      h.alice.bot.id,
      {
        brain: {
          kind: "api",
          providerId: model.providerId,
          model: model.model,
          reasoning: "low",
        },
      },
      { botId: h.alice.bot.id },
    );

    expect(bot.reasoningEffort).toBe("low");
    // The API choice named its provider in `model`: a level is no brain change.
    expect(
      h.storage.runtimeSessions.get(
        h.alice.user.id,
        h.alice.conversation.id,
        key,
      ),
    ).toBe("sess-1");
  });

  test("bot.update changing tools, instructions, personality, skills, sandbox, or safetyPreset drops the bot's runtime session", async () => {
    const h = setup();
    const key = `fake:default:${h.alice.bot.id}` as RuntimeId;
    for (const patch of [
      { instructions: "New instructions" },
      { personality: "Concise" },
      { tools: [] },
      { skills: [] },
      { allowedDevices: [] },
      { safetyPreset: "balanced" as const },
    ]) {
      h.storage.runtimeSessions.put(
        h.alice.user.id,
        h.alice.conversation.id,
        key,
        "sess-stale",
      );
      const res = await h.a("bot.update", {
        botId: h.alice.bot.id,
        ...patch,
      });
      expect(res.bot.id).toBe(h.alice.bot.id);
      expect(
        h.storage.runtimeSessions.get(
          h.alice.user.id,
          h.alice.conversation.id,
          key,
        ),
      ).toBeNull();
    }
  });
});

describe("SB-02 bot.update sandbox", () => {
  test("a migrated bot keeps its 'pick a mode' flag through other edits, and loses it once the owner saves a mode", async () => {
    const h = setup();
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      sandboxMigrated: true,
    });
    const renamed = await h.a("bot.update", {
      botId: h.alice.bot.id,
      name: "Renamed",
    });
    expect(renamed.bot.sandboxMigrated).toBe(true);
    // Keeping `sandboxed` is a choice too, and needs no step-up: it widens nothing.
    const picked = await h.a("bot.update", {
      botId: h.alice.bot.id,
      sandbox: { mode: "sandboxed" },
    });
    expect(picked.bot.sandboxMigrated).toBeUndefined();
    expect(picked.bot.sandbox).toEqual({ mode: "sandboxed" });
  });

  test("saving Bot Settings fields without security fields preserves sandbox, allowedDevices, repos, and safetyPreset", async () => {
    const h = setup();
    const accountId = newId("gitAccount");
    const scoped = {
      mode: "scoped" as const,
      paths: [
        { device: h.alice.device.id, path: "/home/alice/code", ro: true },
      ],
    };
    const repos = [
      {
        accountId,
        provider: "github" as const,
        baseUrl: "https://github.com",
        owner: "acme",
        name: "demo",
        permission: "branch_pr" as const,
      },
    ];
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      sandbox: scoped,
      allowedDevices: [h.alice.device.id],
      repos,
      safetyPreset: "balanced",
    });
    // Simulate saving from Bot Settings (which omits sandbox, allowedDevices, repos, safetyPreset).
    const updated = await h.a("bot.update", {
      botId: h.alice.bot.id,
      name: "Boss Updated",
      instructions: "Keep replies concise.",
      personality: "Direct.",
      capabilities: {},
      tools: ["files_read"],
      skills: [],
    });
    expect(updated.bot.name).toBe("Boss Updated");
    expect(updated.bot.sandbox).toEqual(scoped);
    expect(updated.bot.allowedDevices).toEqual([h.alice.device.id]);
    expect(updated.bot.repos).toEqual([
      expect.objectContaining({
        accountId,
        owner: "acme",
        name: "demo",
        permission: "branch_pr",
      }),
    ]);
    expect(updated.bot.safetyPreset).toBe("balanced");
  });

  test("widening sandbox requires step-up auth when stepUp refuses", async () => {
    const h = setup();
    expect(
      await code(
        h.a("bot.update", {
          botId: h.alice.bot.id,
          sandbox: { mode: "host" },
        }),
      ),
    ).toBe(ErrorCode.ReauthRequired);
  });
});

describe("OB-96 a Full access bot on any model (SB-11's tick retired)", () => {
  /** Alice's provider lists a curated, a free and an unknown model; step-up is fresh. */
  const trustSetup = () => {
    const h = setup({ stepUp: () => {} });
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: ["gpt-4o", "llama-3.3-70b-instruct:free", "mystery-1"],
    });
    const ref = (model: string) => ({
      providerId: h.alice.provider.id,
      model,
    });
    const overrides = () =>
      h.storage.audit
        .list(h.alice.user.id, {})
        .filter((r) => r.kind === "model.untrusted_accepted");
    return { ...h, ref, overrides };
  };

  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof RpcError) return { code: e.code, data: e.data, e };
    }
    return null;
  };

  test("OB-96 a Full access bot saves on any model with no tick, and nothing is audited as an override", async () => {
    const h = trustSetup();
    const { bot } = await h.a("bot.create", {
      name: "Free",
      model: h.ref("llama-3.3-70b-instruct:free"),
      backupBrain: { kind: "api", ...h.ref("mystery-1") },
      sandbox: { mode: "host" },
    });
    expect(bot.sandbox).toEqual({ mode: "host" });
    expect(bot.untrustedModelAck).toBeUndefined();
    await h.a("bot.update", {
      botId: bot.id,
      brain: { kind: "api", ...h.ref("gpt-4o") },
      backupBrain: { kind: "api", ...h.ref("llama-3.3-70b-instruct:free") },
    });
    const { bot: widened } = await h.a("bot.create", {
      name: "Widened",
      model: h.ref("mystery-1"),
    });
    await h.a("bot.update", { botId: widened.id, sandbox: { mode: "host" } });
    expect(h.storage.bots.get(h.alice.user.id, widened.id)?.sandbox).toEqual({
      mode: "host",
    });
    expect(h.overrides()).toEqual([]);
  });
  test("OB-41 moving the main brain onto the stored backup is refused and changes nothing", async () => {
    const h = trustSetup();
    const { bot } = await h.a("bot.create", {
      name: "Swap",
      model: h.ref("gpt-4o"),
      backupBrain: { kind: "api", ...h.ref("mystery-1") },
    });
    const refused = await refusal(
      h.a("bot.update", {
        botId: bot.id,
        brain: { kind: "api", ...h.ref("mystery-1") },
      }),
    );
    expect(refused?.code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.bots.get(h.alice.user.id, bot.id)?.model?.model).toBe(
      "gpt-4o",
    );
  });

  test("a mainstream model, an unknown one, or a folders bot on a free one needs no tick", async () => {
    const h = trustSetup();
    await h.a("bot.create", {
      name: "Curated",
      model: h.ref("gpt-4o"),
      sandbox: { mode: "host" },
    });
    const listed = await h.a("bot.create", {
      name: "Listed",
      model: h.ref("mystery-1"),
      sandbox: { mode: "host" },
    });
    expect(listed.bot.untrustedModelAck).toBeUndefined();
    await h.a("bot.create", {
      name: "Folders",
      model: h.ref("llama-3.3-70b-instruct:free"),
      sandbox: { mode: "scoped", paths: [] },
    });
    expect(h.overrides()).toEqual([]);
  });
});

describe("SB-07 the access change in the owner's audit log", () => {
  const accessRows = (h: ReturnType<typeof setup>) =>
    h.storage.audit
      .list(h.alice.user.id)
      .filter((e) => e.kind === "bot.sandbox_changed");

  test("a default sandboxed bot logs no access change on create, and a non-sandboxed one logs the delta", async () => {
    const h = setup({ stepUp: () => {} });
    await h.a("bot.create", {
      name: "Boxed",
    });
    expect(accessRows(h)).toHaveLength(0);
    const { bot: root } = await h.a("bot.create", {
      name: "Root",
      sandbox: { mode: "host" },
    });
    expect(accessRows(h)).toHaveLength(1);
    expect(accessRows(h)[0]).toMatchObject({
      botId: root.id,
      detail: { from: { mode: "sandboxed" }, to: { mode: "host" } },
    });
  });

  test("changing the access says where it came from and where it went, and saving it again says nothing", async () => {
    const h = setup({ stepUp: () => {} });
    const botId = h.alice.bot.id;
    await h.a("bot.update", { botId, sandbox: { mode: "host" } });
    expect(accessRows(h)).toHaveLength(1);
    expect(accessRows(h)[0]).toMatchObject({
      botId,
      detail: { from: { mode: "sandboxed" }, to: { mode: "host" } },
    });
    // The same access again: nothing changed, so nothing is said.
    await h.a("bot.update", { botId, sandbox: { mode: "host" } });
    expect(accessRows(h)).toHaveLength(1);
    // Another level: said again, with both levels named.
    await h.a("bot.update", { botId, sandbox: { mode: "sandboxed" } });
    expect(accessRows(h)).toHaveLength(2);
    expect(accessRows(h)[0]).toMatchObject({
      detail: { from: { mode: "host" }, to: { mode: "sandboxed" } },
    });
  });
});

describe("OB-66 bot.delete", () => {
  test("a bot holding a card run's record keeps that record and becomes a hidden carrier (Sol, #483)", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", { name: "Project Mode" });
    const record = h.storage.conversations.create(
      h.alice.user.id,
      {
        id: newId("conversation"),
        botId: bot.id,
        title: "Card run",
        createdAt: 2,
        updatedAt: 2,
        archivedAt: 2,
      },
      { runRecord: true },
    );
    expect(await h.a("bot.delete", { botId: bot.id })).toEqual({
      deleted: true,
    });
    // The card's record and the bot it names stay; the bot is no longer anyone's to see.
    expect(
      h.storage.conversations.isRunRecord(h.alice.user.id, record.id),
    ).toBe(true);
    expect(
      h.storage.bots.get(h.alice.user.id, bot.id)?.archivedAt,
    ).toBeDefined();
    expect(h.storage.bots.getVisible(h.alice.user.id, bot.id)).toBeNull();
    // Its ordinary chats still go.
    expect(
      h.storage.conversations
        .list(h.alice.user.id)
        .some((c) => c.botId === bot.id),
    ).toBe(false);
  });

  test("deletes the bot and every conversation with it, members' included, and tells each user", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const bobsChat = h.storage.conversations
      .list(h.bob.user.id)
      .find((c) => c.botId === bot.id);
    if (!bobsChat) throw new Error("sharing gave Bob no conversation");
    const bobBefore = h.storage.events.headSeq(h.bob.user.id);

    expect(await h.a("bot.delete", { botId: bot.id })).toEqual({
      deleted: true,
    });
    // Gone outright: the bot row and Bob's chat with it, messages and all.
    expect(h.storage.bots.get(h.alice.user.id, bot.id)).toBeNull();
    expect(h.storage.bots.getVisible(h.bob.user.id, bot.id)).toBeNull();
    expect(h.storage.conversations.get(h.bob.user.id, bobsChat.id)).toBeNull();
    const told = h.storage.events.list(h.bob.user.id, { after: bobBefore });
    // Bob's own chat was deleted (a tombstone) and his bot list re-read (bot.deleted).
    expect(told.map((e) => e.type)).toEqual([
      "conversation.deleted",
      "bot.deleted",
    ]);
    // Bob's other conversation is untouched.
    expect(
      h.storage.conversations.get(h.bob.user.id, h.bob.conversation.id),
    ).not.toBeNull();
    // Deleting again is a no.
    expect(await h.a("bot.delete", { botId: bot.id })).toEqual({
      deleted: false,
    });
    expect(await code(h.a("bot.update", { botId: bot.id, name: "back" }))).toBe(
      ErrorCode.NotFound,
    );
  });

  test("its routines and memory rows go, a member's group chat only loses it, and the audit rows stay", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    // A group in Bob's account led by his own bot, with Home as a participant.
    const group = h.storage.conversations.create(h.bob.user.id, {
      id: newId("conversation"),
      botId: h.bob.bot.id,
      title: "Bob and the family bot",
      createdAt: 2,
      updatedAt: 2,
      kind: "topic",
      participantBotIds: [bot.id],
    });
    // Bob's routine on the shared bot, and his private note about it.
    const routine = h.storage.db
      .query(
        `INSERT INTO routines (id, user_id, bot_id, conversation_id, title, prompt, cron,
           timezone, enabled, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Cook', 'cook dinner', '0 18 * * *', 'UTC', 1, 1000, 1, 1)`,
      )
      .run(newId("routine"), h.bob.user.id, bot.id, group.id);
    expect(routine.changes).toBe(1);
    h.storage.memories.write(h.bob.user.id, {
      scope: "bot_user",
      key: "note",
      botId: bot.id,
      content: "Bob likes tea",
      source: "user",
    });
    // An audit row naming the bot: INV-20 keeps it, and nothing may delete it.
    const row = h.storage.audit.open({
      userId: h.alice.user.id,
      ts: 3,
      kind: "bot.deleted",
      botId: bot.id,
    });
    h.storage.audit.close(h.alice.user.id, row, {
      status: "done",
      closedAt: 3,
    });

    expect(await h.a("bot.delete", { botId: bot.id })).toEqual({
      deleted: true,
    });
    // The bot, its chats and its rows are gone; the group it only joined stays, minus it.
    expect(h.storage.bots.get(h.alice.user.id, bot.id)).toBeNull();
    expect(
      h.storage.db
        .query("SELECT id FROM routines WHERE bot_id = ?")
        .all(bot.id),
    ).toEqual([]);
    expect(
      h.storage.db
        .query("SELECT user_id FROM memories WHERE bot_id = ?")
        .all(bot.id),
    ).toEqual([]);
    const kept = h.storage.conversations.get(h.bob.user.id, group.id);
    expect(kept).not.toBeNull();
    expect(kept?.participantBotIds).toEqual([h.bob.bot.id]);
    // The audit log keeps its row (INV-20).
    expect(
      h.storage.audit.list(h.alice.user.id, {}).map((r) => r.kind),
    ).toContain("bot.deleted");
  });
});

describe("D-03 Boss is required but can be renamed", () => {
  const withBoss = () => {
    const h = setup();
    const boss = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      primary: true,
      name: "Boss",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: "all",
      createdAt: 1,
      updatedAt: 1,
    });
    return { ...h, boss };
  };

  test("Boss is renamed and re-avatared in place and stays primary, and a namesake takes nothing from it", async () => {
    const h = withBoss();
    const { bot } = await h.a("bot.update", {
      botId: h.boss.id,
      name: "Chief",
      avatar: "preset:coder",
    });
    expect(bot).toMatchObject({
      id: h.boss.id,
      name: "Chief",
      avatar: "preset:coder",
      primary: true,
    });
    const { bot: namesake } = await h.a("bot.create", { name: "Chief" });
    expect(namesake.primary).toBeUndefined();
    const listed = await h.a("bot.list", {});
    expect(listed.primaryBotId).toBe(h.boss.id);
    expect(listed.bots.filter((b) => b.name === "Chief")).toHaveLength(2);
    // Deleting the namesake leaves Boss alone.
    expect(await h.a("bot.delete", { botId: namesake.id })).toEqual({
      deleted: true,
    });
    expect(h.storage.bots.get(h.alice.user.id, h.boss.id)?.archivedAt).toBe(
      undefined,
    );
  });

  test("deleting Boss is refused with Conflict and changes nothing, renamed or not", async () => {
    const h = withBoss();
    await h.a("bot.update", { botId: h.boss.id, name: "Chief" });
    expect(await code(h.a("bot.delete", { botId: h.boss.id }))).toBe(
      ErrorCode.Conflict,
    );
    const after = h.storage.bots.get(h.alice.user.id, h.boss.id);
    expect(after?.archivedAt).toBeUndefined();
    expect(after?.primary).toBe(true);
  });

  test("a client can't make a bot primary or clear Boss's flag through bot.update", async () => {
    const h = withBoss();
    const { bot } = await h.a("bot.create", { name: "Other" });
    // `primary` isn't a bot field on the wire: the schema drops it.
    const { bot: same } = await h.a("bot.update", {
      botId: bot.id,
      primary: true,
    } as never);
    expect(same.primary).toBeUndefined();
    expect((await h.a("bot.list", {})).primaryBotId).toBe(h.boss.id);
  });
});

describe("H-20 deleting the bot you chat with", () => {
  test("leaves you a conversation with your oldest remaining bot, so the chat still works", async () => {
    const h = setup();
    const { bot: chef } = await h.a("bot.create", { name: "Chef" });
    const before = h.storage.events.headSeq(h.alice.user.id);
    await h.a("bot.delete", { botId: h.alice.bot.id });
    const live = h.storage.conversations.list(h.alice.user.id);
    expect(live.map((c) => c.botId)).toEqual([chef.id]);
    const told = h.storage.events.list(h.alice.user.id, { after: before });
    // OB-66: the chat tombstone, then the bot tombstone, then the replacement main chat.
    expect(told.map((e) => e.type)).toEqual([
      "conversation.deleted",
      "bot.deleted",
      "conversation.created",
    ]);
  });

  test("a member whose only chat was with the deleted bot moves to another bot shared with them", async () => {
    const h = setup();
    h.storage.conversations.update(h.bob.user.id, h.bob.conversation.id, {
      archivedAt: 1,
    });
    const { bot: home } = await h.a("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const { bot: birthdays } = await h.a("bot.create", {
      name: "Birthdays",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    await h.a("bot.delete", { botId: home.id });
    // Bob already had a chat with Birthdays, so nothing new is opened for him.
    expect(
      h.storage.conversations.list(h.bob.user.id).map((c) => c.botId),
    ).toEqual([birthdays.id]);
    await h.a("bot.delete", { botId: birthdays.id });
    // Bob's own legacy bot is all he can still see.
    expect(
      h.storage.conversations.list(h.bob.user.id).map((c) => c.botId),
    ).toEqual([h.bob.bot.id]);
  });

  test("with no bot left there is nothing to chat with, and the defaults don't come back", async () => {
    const h = setup();
    await h.a("bot.delete", { botId: h.alice.bot.id });
    expect(h.storage.conversations.list(h.alice.user.id)).toEqual([]);
    expect(h.storage.bots.list(h.alice.user.id)).toEqual([]);
  });
});

describe("DA-02 a bot may name a model preset", () => {
  test("create and update keep a usable named model's id", async () => {
    const h = setup();
    const preset = h.storage.modelPresets.create(h.alice.user.id, {
      id: newId("modelPreset"),
      scope: "user",
      name: "Fast",
      providerId: h.alice.provider.id,
      model: "m1",
      createdAt: 1,
    });
    const { bot } = await h.a("bot.create", {
      name: "Named",
      modelPresetId: preset.id,
    });
    expect(bot.modelPresetId).toBe(preset.id);
    const { bot: updated } = await h.a("bot.update", {
      botId: h.alice.bot.id,
      modelPresetId: preset.id,
    });
    expect(updated.modelPresetId).toBe(preset.id);
  });

  test("a named model and an inline one are exclusive on update", async () => {
    const h = setup();
    const preset = h.storage.modelPresets.create(h.alice.user.id, {
      id: newId("modelPreset"),
      scope: "user",
      name: "Fast",
      providerId: h.alice.provider.id,
      model: "m1",
      createdAt: 1,
    });
    const inline = { providerId: h.alice.provider.id, model: "m1" };
    await h.a("bot.update", { botId: h.alice.bot.id, model: inline });
    const { bot: named } = await h.a("bot.update", {
      botId: h.alice.bot.id,
      modelPresetId: preset.id,
    });
    expect(named.modelPresetId).toBe(preset.id);
    expect(named.model).toBeUndefined();
    const { bot: back } = await h.a("bot.update", {
      botId: h.alice.bot.id,
      model: inline,
    });
    expect(back.modelPresetId).toBeUndefined();
    expect(back.model).toEqual(inline);
  });

  test("an unknown or another user's named model is refused by field name", async () => {
    const h = setup();
    const bobs = h.storage.modelPresets.create(h.bob.user.id, {
      id: newId("modelPreset"),
      scope: "user",
      name: "Bob's",
      providerId: h.bob.provider.id,
      model: "m1",
      createdAt: 1,
    });
    for (const id of [newId("modelPreset"), bobs.id]) {
      const err = await h
        .a("bot.create", { name: "x", modelPresetId: id })
        .catch((e) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain("modelPresetId");
    }
  });
});

describe("H-20 bot.list", () => {
  test("a member sees their own bots, then shared ones; never others' personal or archived bots", async () => {
    const h = setup();
    const { bot: home } = await h.a("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const { bot: gone } = await h.a("bot.create", {
      name: "Gone",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    await h.a("bot.delete", { botId: gone.id });
    const { bots } = await h.b("bot.list", {});
    expect(bots.map((b) => b.id)).toEqual([h.bob.bot.id, home.id]);
    expect(bots.map((b) => b.id)).not.toContain(h.alice.bot.id);
  });
});

describe("OB-86 bot.reorder", () => {
  test("the order is the caller's own: bot.list follows it, a new bot goes to the bottom, and it survives a reload", async () => {
    const h = setup();
    const { bot: chef } = await h.a("bot.create", { name: "Chef" });
    const { bot: tutor } = await h.a("bot.create", { name: "Tutor" });
    const boss = h.alice.bot.id;
    // The fixture's clock sets the default (creation) order; the test only needs a change.
    const before = (await h.a("bot.list", {})).bots.map((b) => b.id);
    expect(before).not.toEqual([boss, tutor.id, chef.id]);
    expect(
      (await h.a("bot.reorder", { botIds: [boss, tutor.id, chef.id] })).botIds,
    ).toEqual([boss, tutor.id, chef.id]);
    const { bot: late } = await h.a("bot.create", { name: "Late" });
    const listed = await h.a("bot.list", {});
    expect(listed.bots.map((b) => b.id)).toEqual([
      boss,
      tutor.id,
      chef.id,
      late.id,
    ]);
    // Stored, not held in the handler: the repo reads it back.
    expect(h.storage.bots.order(h.alice.user.id)).toEqual([
      boss,
      tutor.id,
      chef.id,
    ]);
  });

  test("a member orders the bots shared with them, and their order never moves the owner's list", async () => {
    const h = setup();
    const { bot: home } = await h.a("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    await h.b("bot.reorder", { botIds: [home.id, h.bob.bot.id] });
    expect((await h.b("bot.list", {})).bots.map((b) => b.id)).toEqual([
      home.id,
      h.bob.bot.id,
    ]);
    // Alice set no order, so hers is the default one, whatever Bob did.
    expect((await h.a("bot.list", {})).bots.map((b) => b.id)).toEqual(
      h.storage.bots.list(h.alice.user.id).map((b) => b.id),
    );
    expect(h.storage.bots.order(h.alice.user.id)).toEqual([]);
  });

  test("an id the caller can't see, or a repeat, is dropped rather than stored or echoed", async () => {
    const h = setup();
    const { bot: chef } = await h.a("bot.create", { name: "Chef" });
    const { botIds } = await h.b("bot.reorder", {
      botIds: [chef.id, h.bob.bot.id, h.bob.bot.id, h.alice.bot.id],
    });
    expect(botIds).toEqual([h.bob.bot.id]);
    expect(h.storage.bots.order(h.bob.user.id)).toEqual([h.bob.bot.id]);
  });

  test("a deleted bot leaves the order with it", async () => {
    const h = setup();
    const { bot: chef } = await h.a("bot.create", { name: "Chef" });
    await h.a("bot.reorder", { botIds: [chef.id, h.alice.bot.id] });
    await h.a("bot.delete", { botId: chef.id });
    expect(h.storage.bots.order(h.alice.user.id)).toEqual([h.alice.bot.id]);
  });
});

test("D-09 a bot effort persists, omitted updates keep it, and null restores Hub inheritance", async () => {
  const h = setup();
  try {
    const { bot } = await h.a("bot.create", {
      name: "Reasoner",
      reasoningEffort: "high",
    });
    expect(bot.reasoningEffort).toBe("high");
    expect(
      (await h.a("bot.update", { botId: bot.id, name: "Renamed" })).bot
        .reasoningEffort,
    ).toBe("high");
    expect(
      (await h.a("bot.list", {})).bots.find((b) => b.id === bot.id)
        ?.reasoningEffort,
    ).toBe("high");
    expect(
      await code(h.b("bot.update", { botId: bot.id, reasoningEffort: "off" })),
    ).toBe(ErrorCode.NotFound);
    expect(
      (await h.a("bot.update", { botId: bot.id, reasoningEffort: null })).bot
        .reasoningEffort,
    ).toBeUndefined();
    expect(h.storage.bots.get(h.alice.user.id, bot.id)?.name).toBe("Renamed");
  } finally {
    h.storage.close();
  }
});

describe("OB-62 a brain change leaves a lighter divider", () => {
  const brain = (h: ReturnType<typeof setup>) => ({
    kind: "api" as const,
    providerId: h.alice.provider.id,
    model: "m1",
    reasoning: "high" as const,
  });
  const markers = (
    h: ReturnType<typeof setup>,
    userId: UserId,
    conversationId: string,
  ) =>
    h.storage.messages
      .listByConversation(userId, conversationId as never)
      .filter((m) => m.boundary !== undefined);

  test("only the owner's conversations with that bot get one, and it names the new brain", async () => {
    const h = setup();
    // Another bot with a conversation, so the marker must choose by bot, not by user.
    const { bot: chef } = await h.a("bot.create", { name: "Chef" });
    const chefChat = h.storage.conversations.create(h.alice.user.id, {
      id: newId("conversation"),
      botId: chef.id,
      title: "chef chat",
      createdAt: 1,
      updatedAt: 1,
    });
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: chefChat.id,
      role: "user",
      text: "hello chef",
      final: true,
      createdAt: 2,
    });

    const { bot } = await h.a("bot.update", {
      botId: h.alice.bot.id,
      brain: brain(h),
    });
    expect(bot.brain?.kind).toBe("api");

    const own = markers(h, h.alice.user.id, h.alice.conversation.id);
    expect(own).toHaveLength(1);
    expect(own[0]?.boundary).toEqual({
      kind: "brain",
      label: `${h.alice.bot.name} now uses m1:high`,
    });
    expect(markers(h, h.alice.user.id, chefChat.id)).toEqual([]);
    // Bob's own chat with his own bot is not the bot that changed.
    expect(markers(h, h.bob.user.id, h.bob.conversation.id)).toEqual([]);

    // A save of the same brain again is no change, so no second divider.
    await h.a("bot.update", { botId: h.alice.bot.id, brain: brain(h) });
    expect(markers(h, h.alice.user.id, h.alice.conversation.id)).toHaveLength(
      1,
    );
    // A profile-only save changes no brain either.
    await h.a("bot.update", { botId: h.alice.bot.id, name: "Renamed" });
    expect(markers(h, h.alice.user.id, h.alice.conversation.id)).toHaveLength(
      1,
    );
  });

  test("a bot-authored update_bot change marks the bot's chats too (OB-52)", async () => {
    const h = setup();
    await h.authoring.update(
      h.alice.user.id,
      h.alice.bot.id,
      { brain: brain(h) },
      { botId: h.alice.bot.id, runId: newId("run") },
    );
    const own = markers(h, h.alice.user.id, h.alice.conversation.id);
    expect(own).toHaveLength(1);
    expect(own[0]?.boundary?.kind).toBe("brain");
  });
});

describe("git repo grants", () => {
  test("validates git account ownership, deduplicates entries, and fires onBotReposChange on update and delete", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const changes: { botId: string; current: number; removed: number }[] = [];
    const accountId = newId("gitAccount");
    const unknownId = newId("gitAccount");
    const { handler } = createBotManager({
      storage,
      stream,
      toolNames: () => new Set(["shell"]),
      skillNames: () => new Set(),
      isOwner: (u) => u === alice.user.id,
      gitAccounts: {
        get: (u, id) =>
          u === alice.user.id && id === accountId
            ? { provider: "forgejo", baseUrl: "https://git.example.com" }
            : null,
      },
      onBotReposChange: (_u, botId, current, removed) => {
        changes.push({
          botId,
          current: current.length,
          removed: removed.length,
        });
      },
    });
    const call = async <M extends Method>(
      method: M,
      params: z.input<(typeof ClientToHub)[M]["params"]>,
    ) => {
      const conn = {
        identity: { role: "client", userId: alice.user.id },
      } as unknown as ClientConnection;
      const fn = handler.client?.methods?.[method] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      const result = await fn(conn, ClientToHub[method].params.parse(params));
      return ClientToHub[method].result.parse(result) as z.infer<
        (typeof ClientToHub)[M]["result"]
      >;
    };

    expect(
      await code(
        call("bot.create", {
          name: "BadRepoBot",
          repos: [
            {
              accountId: unknownId,
              provider: "forgejo",
              baseUrl: "https://git.example.com",
              owner: "acme",
              name: "web-app",
              permission: "read",
            },
          ],
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);

    const { bot } = await call("bot.create", {
      name: "InfraBot",
      repos: [
        {
          accountId,
          provider: "forgejo",
          baseUrl: "https://git.example.com",
          owner: "acme",
          name: "web-app",
          permission: "read",
        },
        {
          accountId,
          provider: "forgejo",
          baseUrl: "https://git.example.com",
          owner: "ACME",
          name: "WEB-APP",
          permission: "branch_pr",
        },
      ],
    });
    expect(bot.repos).toHaveLength(1);
    expect(bot.repos?.[0]?.permission).toBe("read");
    expect(changes.at(-1)).toEqual({
      botId: bot.id,
      current: 1,
      removed: 0,
    });

    const cleared = await call("bot.update", { botId: bot.id, repos: [] });
    expect(cleared.bot.repos).toBeUndefined();
    expect(changes.at(-1)).toEqual({
      botId: bot.id,
      current: 0,
      removed: 1,
    });

    await call("bot.update", {
      botId: bot.id,
      repos: [
        {
          accountId,
          provider: "forgejo",
          baseUrl: "https://git.example.com",
          owner: "acme",
          name: "web-app",
          permission: "write",
        },
      ],
    });
    await call("bot.delete", { botId: bot.id });
    expect(changes.at(-1)).toEqual({
      botId: bot.id,
      current: 0,
      removed: 1,
    });
  });
});

describe("bot proactive settings", () => {
  test("creates, updates, and clears proactive configuration", async () => {
    const h = setup();
    const { bot } = await h.a("bot.create", {
      name: "CheckInBot",
      proactive: {
        mode: "proactive",
        checkInIntervalMinutes: 120,
        maxPerDay: 4,
        quietHoursStart: "22:00",
        quietHoursEnd: "07:00",
        timezone: "Asia/Phnom_Penh",
        guidance: "Only check in for urgent issues",
      },
    });
    expect(bot.proactive).toEqual({
      mode: "proactive",
      checkInIntervalMinutes: 120,
      maxPerDay: 4,
      quietHoursStart: "22:00",
      quietHoursEnd: "07:00",
      timezone: "Asia/Phnom_Penh",
      guidance: "Only check in for urgent issues",
    });

    const clearedByOff = await h.a("bot.update", {
      botId: bot.id,
      proactive: { mode: "off" },
    });
    expect(clearedByOff.bot.proactive).toBeUndefined();

    const updated = await h.a("bot.update", {
      botId: bot.id,
      proactive: { mode: "follow_ups" },
    });
    expect(updated.bot.proactive).toEqual({ mode: "follow_ups" });

    const clearedByNull = await h.a("bot.update", {
      botId: bot.id,
      proactive: null,
    });
    expect(clearedByNull.bot.proactive).toBeUndefined();
  });

  test("rejects invalid timezone, unpaired quiet hours, and control characters in guidance", async () => {
    const h = setup();
    expect(
      await code(
        h.a("bot.create", {
          name: "BadTz",
          proactive: { mode: "proactive", timezone: "Not/AZone" },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);

    expect(
      await code(
        h.a("bot.create", {
          name: "StartOnly",
          proactive: { mode: "proactive", quietHoursStart: "22:00" },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);

    expect(
      await code(
        h.a("bot.create", {
          name: "EndOnly",
          proactive: { mode: "proactive", quietHoursEnd: "07:00" },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);

    expect(
      await code(
        h.a("bot.create", {
          name: "CtrlGuidance",
          proactive: {
            mode: "proactive",
            guidance: "Hello\u0007World",
          },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
  });
});

describe("per-bot subtask routing guardrails (allowSubtaskModels / allowOtherBrains)", () => {
  test("default off on create, require step-up when widening, allow tightening without step-up, and redact from shared-bot recipients", async () => {
    const h = setup();

    // Newly created bots default both toggles off without requiring step-up
    const createdDefault = await h.a("bot.create", { name: "DefaultBot" });
    expect(createdDefault.bot.allowSubtaskModels).toBeUndefined();
    expect(createdDefault.bot.allowOtherBrains).toBeUndefined();

    // Widening on create requires step-up auth
    expect(
      await code(
        h.a("bot.create", {
          name: "PermissiveCreate",
          allowSubtaskModels: true,
        }),
      ),
    ).toBe(ErrorCode.ReauthRequired);
    expect(
      await code(
        h.a("bot.create", {
          name: "OtherBrainsCreate",
          allowOtherBrains: true,
        }),
      ),
    ).toBe(ErrorCode.ReauthRequired);

    // Widening on update requires step-up auth
    expect(
      await code(
        h.a("bot.update", {
          botId: createdDefault.bot.id,
          allowSubtaskModels: true,
        }),
      ),
    ).toBe(ErrorCode.ReauthRequired);
    expect(
      await code(
        h.a("bot.update", {
          botId: createdDefault.bot.id,
          allowOtherBrains: true,
        }),
      ),
    ).toBe(ErrorCode.ReauthRequired);

    // With fresh step-up, both flags persist cleanly
    const fresh = setup({ stepUp: () => {} });
    const shared = await fresh.a("bot.create", {
      name: "SharedTerry",
      allowSubtaskModels: true,
      allowOtherBrains: true,
      visibility: "shared",
      sharedWith: [fresh.bob.user.id],
    });
    expect(shared.bot.allowSubtaskModels).toBe(true);
    expect(shared.bot.allowOtherBrains).toBe(true);

    // Recipient of shared bot never sees the owner's subtask routing flags
    const bobList = await fresh.b("bot.list", {});
    const bobView = bobList.bots.find((b) => b.id === shared.bot.id);
    expect(bobView).toBeDefined();
    expect(bobView?.allowSubtaskModels).toBeUndefined();
    expect(bobView?.allowOtherBrains).toBeUndefined();

    // Recipient cannot update the owner's bot
    expect(
      await code(
        fresh.b("bot.update", {
          botId: shared.bot.id,
          allowOtherBrains: false,
        }),
      ),
    ).toBe(ErrorCode.NotFound);

    // Tightening (turning off) does NOT require step-up
    const locked = setup();
    const bot = locked.storage.bots.update(
      locked.alice.user.id,
      locked.alice.bot.id,
      { allowSubtaskModels: true, allowOtherBrains: true },
    );
    expect(bot?.allowSubtaskModels).toBe(true);
    const tightened = await locked.a("bot.update", {
      botId: locked.alice.bot.id,
      allowSubtaskModels: false,
      allowOtherBrains: false,
    });
    expect(tightened.bot.allowSubtaskModels).toBeUndefined();
    expect(tightened.bot.allowOtherBrains).toBeUndefined();

    // Subtask guardrail changes are recorded in the owner's audit log
    const audits = locked.storage.audit.list(locked.alice.user.id, {
      kind: "bot.subtask_guardrails",
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toEqual({
      allowSubtaskModels: false,
      allowOtherBrains: false,
    });
  });
});
