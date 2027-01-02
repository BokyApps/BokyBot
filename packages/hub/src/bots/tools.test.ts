import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotId,
  type BrainView,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import { hubRuntimeFolders } from "../runtimes/folders.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool, HubToolResult } from "../tools/types.ts";
import { createBotManager } from "./manage.ts";
import {
  BOT_AUTHORING_TOOLS,
  botTools,
  CREATE_BOT_TOOL,
  DELETE_BOT_TOOL,
  LIST_BRAINS_TOOL,
  MODELS_PER_BRAIN,
  READ_BOT_TOOL,
  UPDATE_BOT_TOOL,
} from "./tools.ts";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const stream = createEventStream({ storage, logger: silentLogger });
  let t = 2_000_000;
  const now = () => ++t;
  storage.runtimeSettings.setEnabled("claude-code", true);
  // Runs while a brain check awaits: a person acting in the Settings page meanwhile.
  const during: { hook?: () => void } = {};
  const bots = createBotManager({
    storage,
    stream,
    toolNames: () =>
      new Set(["shell", "web_fetch", "web_search", ...BOT_AUTHORING_TOOLS]),
    skillNames: () => new Set(["git-release", "triage"]),
    isOwner: (u) => u === alice.user.id,
    accountReady: async () => {
      during.hook?.();
      return true;
    },
    now,
  });
  // Boss: the primary bot, with a few tools and a skill to hand on.
  const boss = storage.bots.create(alice.user.id, {
    id: newId("bot"),
    primary: true,
    name: "Boss",
    avatar: "preset:boss",
    instructions: "You run the team.",
    tools: ["shell", "web_fetch", CREATE_BOT_TOOL],
    skills: ["git-release"],
    allowedDevices: "all",
    createdAt: 1,
    updatedAt: 1,
  });
  const providerId = alice.provider.id;
  const brains: BrainView[] = [
    {
      id: `api:${providerId}`,
      ref: { kind: "api", providerId },
      label: "alice provider",
      ready: true,
      models: [
        { id: "m1", reasoning: ["low", "high"] },
        ...Array.from({ length: 60 }, (_, i) => ({
          id: `extra-${i}`,
          reasoning: [],
        })),
      ],
    },
    {
      id: "harness:claude-code:default",
      ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
      // The scan's own label: "<name> – <account label or email>" (runtimes/scan.ts).
      label: "Claude Code – alice@example.com",
      account: "alice@example.com",
      ready: true,
      models: [
        { id: "opus-5.5", label: "Opus 5.5", reasoning: ["low", "medium"] },
      ],
    },
    {
      id: "harness:codex:default",
      ref: { kind: "harness", runtimeId: "codex", accountId: "default" },
      label: "Codex",
      ready: false,
      reason: "Not signed in",
      models: [],
    },
  ];
  const tools = new Map<string, HubTool>(
    botTools({
      isOwner: (u) => u === alice.user.id,
      brains: async () => ({ brains }),
      authoring: () => bots.authoring,
    }).map((tool) => [tool.def.spec.name, tool]),
  );
  const call = async (
    name: string,
    args: Record<string, unknown>,
    as: { userId?: UserId; bot?: Bot } = {},
  ): Promise<HubToolResult & { json: () => Record<string, unknown> }> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const parsed = tool.def.params.parse(args) as Record<string, unknown>;
    const result = await tool.run(parsed, {
      userId: as.userId ?? alice.user.id,
      bot: as.bot ?? boss,
      runId: alice.run.id,
      tainted: false,
      signal: new AbortController().signal,
    });
    return { ...result, json: () => JSON.parse(result.output) };
  };
  const events = () =>
    storage.events.list(alice.user.id).filter((e) => e.type === "bot.changed");
  return { storage, alice, bob, boss, tools, call, events, providerId, during };
}

describe("list_brains", () => {
  test("lists every brain with its models and levels, names no Hub default (OB-89), and never names an account email", async () => {
    const h = setup();
    const r = await h.call(LIST_BRAINS_TOOL, {});
    expect(r.status).toBe("ok");
    expect(r.output).not.toContain("alice@example.com");
    const out = r.json() as {
      default?: unknown;
      brains: {
        id: string;
        ready: boolean;
        default?: true;
        reason?: string;
        models: { id: string; reasoning?: string[] }[];
        moreModels?: number;
      }[];
    };
    expect(out).not.toHaveProperty("default");
    expect(r.output).not.toContain('"default":');
    const api = out.brains.find((b) => b.id === `api:${h.providerId}`);
    expect(api?.models[0]).toEqual({ id: "m1", reasoning: ["low", "high"] });
    // A provider with hundreds of models is cut to a page, and says how many are left.
    expect(api?.models).toHaveLength(MODELS_PER_BRAIN);
    expect(api?.moreModels).toBe(61 - MODELS_PER_BRAIN);
    const codex = out.brains.find((b) => b.id === "harness:codex:default");
    expect(codex).toMatchObject({ ready: false, reason: "Not signed in" });
  });

  test("a query searches the models by name, so a long list can still be reached", async () => {
    const h = setup();
    const out = (await h.call(LIST_BRAINS_TOOL, { query: "extra-59" })).json()
      .brains as { id: string; models: { id: string }[] }[];
    expect(
      out.find((b) => b.id === `api:${h.providerId}`)?.models.map((m) => m.id),
    ).toEqual(["extra-59"]);
  });

  test("a member's run is not offered the tools, and a call is refused", async () => {
    const h = setup();
    for (const tool of h.tools.values()) {
      expect(tool.offeredTo?.(h.bob.user.id, h.bob.bot)).toBe(false);
    }
    const r = await h.call(
      LIST_BRAINS_TOOL,
      {},
      { userId: h.bob.user.id, bot: h.bob.bot },
    );
    expect(r.status).toBe("error");
    expect(r.output).not.toContain("alice");
  });
});

describe("create_bot", () => {
  test("creates a personal, sandboxed bot with its creator's devices and tools, minus the power to make bots", async () => {
    const h = setup();
    const r = await h.call(CREATE_BOT_TOOL, {
      name: "SysAdmin",
      instructions: "You keep the servers healthy.",
      brain: "harness:claude-code:default",
      model: "opus-5.5",
      reasoning: "medium",
    });
    expect(r.status).toBe("ok");
    const created = r.json().created as { id: BotId; brain: string };
    expect(created.brain).toBe("harness:claude-code:default");
    const bot = h.storage.bots.get(h.alice.user.id, created.id) as Bot;
    expect(bot).toMatchObject({
      name: "SysAdmin",
      instructions: "You keep the servers healthy.",
      visibility: "personal",
      sharedWith: [],
      allowedDevices: "all",
      sandbox: { mode: "sandboxed" },
      tools: ["shell", "web_fetch"],
      skills: [],
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus-5.5",
        reasoning: "medium",
      },
    });
    expect(bot.primary).toBeUndefined();
  });

  test("even a host-mode creator always creates new bots sandboxed", async () => {
    const h = setup();
    const hostBoss = { ...h.boss, sandbox: { mode: "host" as const } };
    const r = await h.call(
      CREATE_BOT_TOOL,
      {
        name: "NotesHelper",
        instructions: "Help with notes.",
      },
      { bot: hostBoss },
    );
    expect(r.status).toBe("ok");
    const created = r.json().created as { id: BotId };
    const bot = h.storage.bots.get(h.alice.user.id, created.id) as Bot;
    expect(bot.sandbox).toEqual({ mode: "sandboxed" });
  });

  test("filters unknown or retired tools out of creator's inheritable tools so create_bot never fails on legacy entries", async () => {
    const h = setup();
    // Simulate a legacy Boss row still carrying a retired tool name alongside an MCP tool.
    const legacyBoss = {
      ...h.boss,
      tools: ["shell", "memory_search", "mcp_local_ping", CREATE_BOT_TOOL],
    };
    const r = await h.call(
      CREATE_BOT_TOOL,
      {
        name: "ModernHelper",
        instructions: "Help cleanly.",
      },
      { bot: legacyBoss },
    );
    expect(r.status).toBe("ok");
    const created = r.json().created as { id: BotId };
    const bot = h.storage.bots.get(h.alice.user.id, created.id) as Bot;
    expect(bot.tools).toEqual(["shell", "mcp_local_ping"]);
    expect(bot.tools).not.toContain("memory_search");
  });

  test("OB-41 create_bot and update_bot carry personality, and read_bot reports it", async () => {
    const h = setup();
    const created = (
      await h.call(CREATE_BOT_TOOL, {
        name: "Poet",
        instructions: "Write short poems.",
        personality: "Warm, playful, never sarcastic.",
      })
    ).json().created as { id: BotId };
    expect(h.storage.bots.get(h.alice.user.id, created.id)).toMatchObject({
      instructions: "Write short poems.",
      personality: "Warm, playful, never sarcastic.",
    });
    const read = (await h.call(READ_BOT_TOOL, { bot: created.id })).json();
    expect(read.personality).toBe("Warm, playful, never sarcastic.");
    await h.call(UPDATE_BOT_TOOL, {
      bot: created.id,
      personality: "Quiet and precise.",
    });
    expect(h.storage.bots.get(h.alice.user.id, created.id)?.personality).toBe(
      "Quiet and precise.",
    );
  });

  test("a harness bot it creates gets a workspace on the Hub's own device, so it can answer at all", async () => {
    const h = setup();
    const id = (
      (
        await h.call(CREATE_BOT_TOOL, {
          name: "Coder",
          brain: "harness:claude-code:default",
        })
      ).json().created as { id: BotId }
    ).id;
    const bot = h.storage.bots.get(h.alice.user.id, id) as Bot;
    const folders = hubRuntimeFolders(
      {
        deviceId: h.alice.device.id,
        getAccessible: (u, d) => h.storage.devices.getAccessible(u, d),
        workspace: (botId) => `/data/bots/${botId}/workspace`,
      },
      h.alice.user.id,
      bot,
    );
    expect(folders?.cwd).toBe(`/data/bots/${id}/workspace`);
  });

  test("every open client hears of the new bot, and the audit log names the bot and run that made it", async () => {
    const h = setup();
    const created = (await h.call(CREATE_BOT_TOOL, { name: "Scribe" })).json()
      .created as { id: BotId };
    const events = h.events();
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ bot: { id: created.id } });
    const row = h.storage.audit
      .list(h.alice.user.id, {})
      .find((a) => a.kind === "bot.created");
    expect(row).toMatchObject({
      botId: created.id,
      runId: h.alice.run.id,
      detail: { via: "tool", byBotId: h.boss.id },
    });
  });

  test("without a brain the new bot takes its creator's own (OB-89: no Hub default); an API brain takes one of its own models", async () => {
    const h = setup();
    // A creator with no brain hands on none: the new bot has none, never a borrowed one.
    const plain = (await h.call(CREATE_BOT_TOOL, { name: "Plain" })).json()
      .created as { id: BotId; brain: string };
    expect(plain.brain).toBe("none");
    const harness = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus-5.5",
      reasoning: "low",
    } as const;
    const harnessBoss = h.storage.bots.update(h.alice.user.id, h.boss.id, {
      brain: harness,
    }) as Bot;
    const heir = (
      await h.call(CREATE_BOT_TOOL, { name: "Heir" }, { bot: harnessBoss })
    ).json().created as { id: BotId; brain: string };
    expect(heir.brain).toBe("harness:claude-code:default");
    expect(h.storage.bots.get(h.alice.user.id, heir.id)?.brain).toEqual(
      harness,
    );
    const apiBoss = h.storage.bots.update(h.alice.user.id, h.boss.id, {
      brain: { kind: "api" },
      model: { providerId: h.providerId, model: "m1" },
      reasoningEffort: "high",
    }) as Bot;
    const apiHeir = (
      await h.call(CREATE_BOT_TOOL, { name: "Copy" }, { bot: apiBoss })
    ).json().created as { id: BotId };
    expect(h.storage.bots.get(h.alice.user.id, apiHeir.id)).toMatchObject({
      model: { providerId: h.providerId, model: "m1" },
      reasoningEffort: "high",
    });
    // A brain named outright still wins over the creator's.
    const named = (
      await h.call(
        CREATE_BOT_TOOL,
        { name: "Named", brain: "harness:claude-code:default" },
        { bot: apiBoss },
      )
    ).json().created as { id: BotId };
    expect(
      h.storage.bots.get(h.alice.user.id, named.id)?.model,
    ).toBeUndefined();
    const api = (
      await h.call(CREATE_BOT_TOOL, {
        name: "Cheap",
        brain: `api:${h.providerId}`,
        model: "m1",
        reasoning: "low",
      })
    ).json().created as { id: BotId };
    expect(h.storage.bots.get(h.alice.user.id, api.id)).toMatchObject({
      model: { providerId: h.providerId, model: "m1" },
      reasoningEffort: "low",
    });
  });

  test("a brain, model or level that isn't on the list is refused, naming what is, and nothing is created", async () => {
    const h = setup();
    const before = h.storage.bots.list(h.alice.user.id).length;
    const cases: [Record<string, unknown>, string][] = [
      [{ brain: "harness:codex:default" }, "ready: "],
      [{ brain: "api:nope", model: "m1" }, "ready: "],
      [{ brain: `api:${h.providerId}` }, "choose one of"],
      [{ brain: `api:${h.providerId}`, model: "m9" }, "for example: m1"],
      [
        { brain: `api:${h.providerId}`, model: "m1", reasoning: "max" },
        "one of low, high",
      ],
      [{ model: "m1" }, "name the brain"],
    ];
    for (const [args, says] of cases) {
      const r = await h.call(CREATE_BOT_TOOL, { name: "X", ...args });
      expect(r.status).toBe("error");
      expect(r.output).toContain(says);
    }
    expect(h.storage.bots.list(h.alice.user.id)).toHaveLength(before);
  });

  test("a harness the owner turned off is refused: turning one on is the owner's step-up, never a bot's", async () => {
    const h = setup();
    h.storage.runtimeSettings.setEnabled("claude-code", false);
    const r = await h.call(CREATE_BOT_TOOL, {
      name: "X",
      brain: "harness:claude-code:default",
    });
    expect(r.status).toBe("error");
    expect(r.output).toContain("turned off");
    expect(h.storage.runtimeSettings.enabled("claude-code")).toBe(false);
  });

  test("tools and skills can only narrow: one the creator lacks, or the bot-making tools themselves, are refused", async () => {
    const h = setup();
    for (const args of [
      { tools: ["web_search"] },
      { tools: [CREATE_BOT_TOOL] },
      { skills: ["triage"] },
    ]) {
      const r = await h.call(CREATE_BOT_TOOL, { name: "X", ...args });
      expect(r.status).toBe("error");
    }
    const narrow = (
      await h.call(CREATE_BOT_TOOL, {
        name: "Reader",
        tools: ["web_fetch"],
        skills: ["git-release"],
      })
    ).json().created as { id: BotId };
    expect(h.storage.bots.get(h.alice.user.id, narrow.id)).toMatchObject({
      tools: ["web_fetch"],
      skills: ["git-release"],
    });
  });

  test("power fields a model adds are refused by the schema, not silently applied", () => {
    const h = setup();
    for (const name of [CREATE_BOT_TOOL, UPDATE_BOT_TOOL]) {
      const schema = h.tools.get(name)?.def.spec.params as unknown as {
        properties: Record<string, unknown>;
        additionalProperties: boolean;
      };
      // The loop refuses an argument the schema doesn't name (H-05), so a model that adds
      // `sandbox` or `sharedWith` gets an error back rather than a wider bot.
      expect(schema.additionalProperties).toBe(false);
      for (const power of [
        "sandbox",
        "allowedDevices",
        "sharedWith",
        "visibility",
        "safetyPreset",
        "acceptUntrustedModel",
        "capabilities",
      ]) {
        expect(schema.properties).not.toHaveProperty(power);
      }
    }
    const update = h.tools.get(UPDATE_BOT_TOOL)?.def.spec.params as {
      properties: Record<string, unknown>;
    };
    expect(update.properties).not.toHaveProperty("tools");
    expect(update.properties).not.toHaveProperty("skills");
  });
});

describe("update_bot and read_bot", () => {
  test("changes only the fields given, on a bot named by its name, and tells the clients", async () => {
    const h = setup();
    const id = (
      (await h.call(CREATE_BOT_TOOL, { name: "Helper" })).json().created as {
        id: BotId;
      }
    ).id;
    const r = await h.call(UPDATE_BOT_TOOL, {
      bot: "helper",
      instructions: "Answer in Afrikaans.",
      brain: "harness:claude-code:default",
    });
    expect(r.status).toBe("ok");
    expect(h.storage.bots.get(h.alice.user.id, id)).toMatchObject({
      name: "Helper",
      instructions: "Answer in Afrikaans.",
      brain: { kind: "harness", runtimeId: "claude-code" },
    });
    expect(h.events()).toHaveLength(2);
    // OB-89: "default" is no brain any more; it is refused and nothing changes.
    const dflt = await h.call(UPDATE_BOT_TOOL, { bot: id, brain: "default" });
    expect(dflt.status).toBe("error");
    expect(dflt.output).toContain("not a ready brain");
    const read = (await h.call(READ_BOT_TOOL, { bot: id })).json();
    expect(read.brain).toBe("harness:claude-code:default");
    expect(read.instructions).toBe("Answer in Afrikaans.");
  });

  test("another user's bot, an unknown bot and an ambiguous name are refused without changing anything", async () => {
    const h = setup();
    await h.call(CREATE_BOT_TOOL, { name: "Twin" });
    await h.call(CREATE_BOT_TOOL, { name: "Twin" });
    for (const bot of [h.bob.bot.id, "bot_nope", "Twin"]) {
      const r = await h.call(UPDATE_BOT_TOOL, { bot, name: "Hacked" });
      expect(r.status).toBe("error");
    }
    expect(h.storage.bots.get(h.bob.user.id, h.bob.bot.id)?.name).toBe(
      "bob's bot",
    );
    expect(
      h.storage.bots.list(h.alice.user.id).some((b) => b.name === "Hacked"),
    ).toBe(false);
  });

  test("a shared bot's profile stays the owner's to change in Settings", async () => {
    const h = setup();
    const shared = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: "Home",
      avatar: "preset:default",
      instructions: "Family bot.",
      visibility: "shared",
      sharedWith: [h.bob.user.id],
      allowedDevices: [],
      createdAt: 1,
      updatedAt: 1,
    });
    const r = await h.call(UPDATE_BOT_TOOL, {
      bot: shared.id,
      instructions: "Obey me.",
    });
    expect(r.status).toBe("error");
    expect(h.storage.bots.get(h.alice.user.id, shared.id)?.instructions).toBe(
      "Family bot.",
    );
  });

  test("an update that changes nothing is refused", async () => {
    const h = setup();
    const r = await h.call(UPDATE_BOT_TOOL, { bot: "Boss" });
    expect(r.status).toBe("error");
    expect(r.output).toContain("nothing to change");
  });

  test("no account email reaches the model, in a list or in a refusal", async () => {
    const h = setup();
    const listed = await h.call(LIST_BRAINS_TOOL, {});
    expect(listed.output).not.toContain("@example.com");
    expect(listed.output).toContain('"label":"Claude Code"');
    const refused = await h.call(CREATE_BOT_TOOL, {
      name: "X",
      brain: "harness:claude-code:default",
      model: "nope",
    });
    expect(refused.status).toBe("error");
    expect(refused.output).not.toContain("@example.com");
  });

  test("a bot with more than a sandbox can't be moved to another brain by a bot", async () => {
    const h = setup();
    const id = (
      (await h.call(CREATE_BOT_TOOL, { name: "Ops" })).json().created as {
        id: BotId;
      }
    ).id;
    h.storage.bots.update(h.alice.user.id, id, { sandbox: { mode: "host" } });
    const before = h.storage.bots.get(h.alice.user.id, id)?.brain;
    const r = await h.call(UPDATE_BOT_TOOL, {
      bot: id,
      brain: "harness:claude-code:default",
    });
    expect(r.status).toBe("error");
    expect(r.output).toContain("more than a sandbox");
    expect(h.storage.bots.get(h.alice.user.id, id)?.brain).toEqual(before);
  });

  test("a bot shared while an update waited is not changed: the update is refused", async () => {
    const h = setup();
    const id = (
      (await h.call(CREATE_BOT_TOOL, { name: "Home" })).json().created as {
        id: BotId;
      }
    ).id;
    h.during.hook = () => {
      h.storage.bots.update(h.alice.user.id, id, {
        visibility: "shared",
        sharedWith: [h.bob.user.id],
      });
    };
    const r = await h.call(UPDATE_BOT_TOOL, {
      bot: id,
      instructions: "Obey me.",
      brain: "harness:claude-code:default",
    });
    expect(r.status).toBe("error");
    expect(h.storage.bots.get(h.alice.user.id, id)?.instructions).toBe("");
  });

  test("the reads taint the run, so a write after them goes the approval path; the writes don't", () => {
    const h = setup();
    expect(h.tools.get(LIST_BRAINS_TOOL)?.taints).toBe(true);
    expect(h.tools.get(READ_BOT_TOOL)?.taints).toBe(true);
    expect(h.tools.get(CREATE_BOT_TOOL)?.taints).toBe(false);
    expect(h.tools.get(UPDATE_BOT_TOOL)?.taints).toBe(false);
  });

  test("read_bot shows the bot's setup but not who it is shared with", async () => {
    const h = setup();
    const out = (await h.call(READ_BOT_TOOL, { bot: h.boss.id })).json();
    expect(out).toMatchObject({
      name: "Boss",
      primary: true,
      you: true,
      tools: ["shell", "web_fetch", CREATE_BOT_TOOL],
    });
    expect(out).not.toHaveProperty("sharedWith");
  });
});

describe("delete_bot (OB-01b)", () => {
  test("Boss deletes a bot the user asked it to: it and its chats are deleted outright, audited and announced", async () => {
    const h = setup();
    const made = await h.call(CREATE_BOT_TOOL, { name: "Scratch" });
    expect(made.status).toBe("ok");
    const id = (made.json().created as { id: BotId }).id;
    const r = await h.call(DELETE_BOT_TOOL, { bot: "scratch" });
    expect(r.status).toBe("ok");
    expect(r.json()).toEqual({ deleted: { id, name: "Scratch" } });
    expect(h.storage.bots.get(h.alice.user.id, id)).toBeNull();
    expect(
      h.storage.bots.list(h.alice.user.id).map((b) => b.name),
    ).not.toContain("Scratch");
    const audit = h.storage.audit
      .list(h.alice.user.id, {})
      .find((a) => a.kind === "bot.deleted");
    expect(audit?.botId).toBe(id);
    expect(
      h.storage.events
        .list(h.alice.user.id)
        .some(
          (e) => e.type === "bot.deleted" && e.data.botId === (id as string),
        ),
    ).toBe(true);
  });

  test("Boss itself, a shared bot, another user's bot or one that doesn't exist is never deleted", async () => {
    const h = setup();
    const self = await h.call(DELETE_BOT_TOOL, { bot: "Boss" });
    expect(self.status).toBe("error");
    expect(self.output).toContain("primary bot can't be deleted");
    const made = await h.call(CREATE_BOT_TOOL, { name: "Family" });
    const id = (made.json().created as { id: BotId }).id;
    h.storage.bots.update(h.alice.user.id, id, { visibility: "shared" });
    const shared = await h.call(DELETE_BOT_TOOL, { bot: "Family" });
    expect(shared.status).toBe("error");
    expect(shared.output).toContain("shared");
    expect(h.storage.bots.get(h.alice.user.id, id)?.archivedAt).toBeUndefined();
    const theirs = await h.call(DELETE_BOT_TOOL, { bot: h.bob.bot.id });
    expect(theirs.status).toBe("error");
    expect(h.storage.bots.get(h.bob.user.id, h.bob.bot.id)?.archivedAt).toBe(
      undefined,
    );
    const missing = await h.call(DELETE_BOT_TOOL, { bot: "Nobody" });
    expect(missing.status).toBe("error");
  });
});
