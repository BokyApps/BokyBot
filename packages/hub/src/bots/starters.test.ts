import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type BotId,
  ClientToHub,
  ErrorCode,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createRepos, migrate } from "../storage/index.ts";
import { createEventStream } from "../stream/index.ts";
import { botManager } from "./manage.ts";

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});

function setup() {
  const storage = memoryStorage();
  close.push(() => storage.close());
  const owner = storage.users.create({
    id: newId("user"),
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const provider = storage.providers.create(owner.id, {
    ...f.provider,
    id: newId("provider"),
    models: ["first", "second"],
  });
  const model = { providerId: provider.id, model: "first" };
  const stream = createEventStream({ storage, logger: silentLogger });
  const handler = (stepUp?: () => void) =>
    botManager({
      storage,
      stream,
      isOwner: (u) => u === owner.id,
      toolNames: () => new Set(["todo"]),
      skillNames: () => new Set(),
      // Only "work" is an account this Hub has, besides the runtime's default one.
      accountReady: async (_id, accountId) =>
        accountId === "default" || accountId === "work",
      ...(stepUp ? { stepUp } : {}),
    });
  /**
   * OB-89: setup sends the brain the wizard picked with every starter; here that is `model`,
   * filled in where a pick names neither. `raw` sends the picks exactly as given.
   */
  const call = async (
    bots: unknown,
    userId: UserId = owner.id,
    opts: { raw?: boolean; stepUp?: () => void } = {},
  ) => {
    const fn = handler(opts.stepUp).client?.methods?.["bot.starters.create"];
    if (!fn) throw new Error("missing handler");
    const picks = opts.raw
      ? bots
      : (bots as Record<string, unknown>[]).map((b) =>
          b.model || b.brain ? b : { ...b, model },
        );
    return fn(
      { identity: { role: "client", userId } } as unknown as ClientConnection,
      ClientToHub["bot.starters.create"].params.parse({ bots: picks }),
    );
  };
  const list = (userId: UserId = owner.id) => {
    const fn = handler().client?.methods?.["bot.list"];
    if (!fn) throw new Error("missing handler");
    return ClientToHub["bot.list"].result.parse(
      fn(
        { identity: { role: "client", userId } } as unknown as ClientConnection,
        {},
      ),
    );
  };
  return { storage, owner, provider, model, call, list };
}

test("a new Hub boots with zero bots and restarting keeps existing bots unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w03-boot-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = testConfig({ dataDir: dir });
  const first = await assembleHub(config, { logger: silentLogger });
  try {
    expect(first.storage.bots.list(BOOTSTRAP_USER_ID)).toEqual([]);
    first.storage.bots.create(BOOTSTRAP_USER_ID, {
      ...f.boss,
      name: "My existing Boss",
    });
  } finally {
    await first.close();
  }
  const second = await assembleHub(config, { logger: silentLogger });
  try {
    expect(
      second.storage.bots.list(BOOTSTRAP_USER_ID).map((b) => b.name),
    ).toEqual(["My existing Boss"]);
  } finally {
    await second.close();
  }
});

test("one call creates exactly the chosen presets with Boss first, per-bot models and a durable retry receipt", async () => {
  const h = setup();
  const picks = [
    { preset: "coder", model: { ...h.model, model: "second" } },
    { preset: "assistant" },
    { preset: "boss" },
  ];
  const result = await h.call(picks);
  const saved = ClientToHub["bot.starters.create"].result.parse(result);
  expect(saved.bots.map((b) => b.name)).toEqual([
    "Boss",
    "Coder",
    "Personal assistant",
  ]);
  expect(saved.bots[0]?.id).toBe(saved.primaryBotId);
  expect(saved.bots[1]?.model?.model).toBe("second");
  expect(saved.bots[0]?.model).toEqual(h.model);
  expect(saved.bots[2]?.model).toEqual(h.model);
  expect(
    saved.bots.every(
      (b) => b.sandbox.mode === "sandboxed" && b.skills.length === 0,
    ),
  ).toBe(true);
  expect(h.storage.conversations.list(h.owner.id)).toHaveLength(1);
  expect(await h.call(picks)).toEqual(result);
  expect(h.storage.bots.list(h.owner.id)).toHaveLength(3);
  expect(h.storage.conversations.list(h.owner.id)).toHaveLength(1);
});

test("a starter's chosen avatar is stored on its bot, an omitted one keeps the preset's, and a non-preset avatar is refused before anything is made", async () => {
  const h = setup();
  await expect(
    h.call([{ preset: "boss", avatar: "https://evil.test/a.png" }]),
  ).rejects.toThrow();
  expect(h.storage.bots.list(h.owner.id)).toEqual([]);
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await h.call([
      { preset: "boss", avatar: "preset:px1-1u7k87w75" },
      { preset: "coder" },
    ]),
  );
  expect(saved.bots.map((b) => b.avatar)).toEqual([
    "preset:px1-1u7k87w75",
    "preset:coder",
  ]);
  expect(h.storage.bots.list(h.owner.id).map((b) => b.avatar)).toEqual([
    "preset:px1-1u7k87w75",
    "preset:coder",
  ]);
});

test("Boss is required, presets are unique and unknown selections or models leave no partial setup", async () => {
  const h = setup();
  for (const picks of [
    [{ preset: "coder" }],
    [{ preset: "boss" }, { preset: "boss" }],
    [{ preset: "boss" }, { preset: "unknown" }],
    [
      { preset: "boss" },
      { preset: "coder", model: { ...h.model, model: "missing" } },
    ],
  ]) {
    await expect(h.call(picks)).rejects.toThrow(RpcError);
    expect(h.storage.bots.list(h.owner.id)).toEqual([]);
    expect(h.storage.db.query("SELECT * FROM starter_bots").all()).toEqual([]);
  }
  expect(await h.call([{ preset: "boss" }])).toBeDefined();
});

test("a failure after inserting bots rolls the batch, receipt and conversation back together", async () => {
  const h = setup();
  h.storage.db.exec(
    "CREATE TRIGGER refuse_chat BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
  );
  await expect(
    h.call([{ preset: "boss" }, { preset: "coder" }]),
  ).rejects.toThrow();
  expect(h.storage.bots.list(h.owner.id)).toEqual([]);
  expect(h.storage.db.query("SELECT * FROM starter_bots").all()).toEqual([]);
});

test("an existing Hub cannot accidentally add a second set of starters", async () => {
  const h = setup();
  h.storage.bots.create(h.owner.id, { ...f.boss, id: newId("bot") });
  await expect(h.call([{ preset: "boss" }])).rejects.toThrow(RpcError);
  expect(h.storage.bots.list(h.owner.id)).toHaveLength(1);
});

test("members cannot create or replay an owner's starter receipt", async () => {
  const h = setup();
  await h.call([{ preset: "boss" }]);
  const member = h.storage.users.create({
    id: newId("user"),
    displayName: "Member",
    role: "member",
    createdAt: 1,
  });
  try {
    await h.call([{ preset: "boss" }], member.id);
    throw new Error("accepted member");
  } catch (e) {
    expect(e).toBeInstanceOf(RpcError);
    expect((e as RpcError).code).toBe(ErrorCode.Forbidden);
  }
  expect(h.storage.bots.list(member.id)).toEqual([]);
});

test("a retry after a real Hub restart returns the same bots and primary id without creating another chat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w03-retry-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = testConfig({ dataDir: dir });
  const first = await assembleHub(config, { logger: silentLogger });
  const conn = {
    identity: { role: "client", userId: BOOTSTRAP_USER_ID },
  } as unknown as ClientConnection;
  const provider = first.storage.providers.create(BOOTSTRAP_USER_ID, {
    ...f.provider,
    id: newId("provider"),
  });
  const params = ClientToHub["bot.starters.create"].params.parse({
    bots: [
      {
        preset: "boss",
        model: { providerId: provider.id, model: provider.models[0] },
      },
      {
        preset: "assistant",
        model: { providerId: provider.id, model: provider.models[0] },
      },
    ],
  });
  let original: unknown;
  try {
    const method = first.handler.client?.methods?.["bot.starters.create"];
    if (!method) throw new Error("missing starter method");
    original = await method(conn, params);
  } finally {
    await first.close();
  }
  const second = await assembleHub(config, { logger: silentLogger });
  try {
    const method = second.handler.client?.methods?.["bot.starters.create"];
    if (!method) throw new Error("missing starter method");
    expect(original).toEqual(await method(conn, params));
    expect(second.storage.bots.list(BOOTSTRAP_USER_ID)).toHaveLength(2);
    expect(second.storage.conversations.list(BOOTSTRAP_USER_ID)).toHaveLength(
      1,
    );
  } finally {
    await second.close();
  }
});

for (const version of [71, 73]) {
  test(`DF-60: replaying a version ${version} starter receipt after migration keeps its bots, counts and stored JSON`, async () => {
    const db = new Database(":memory:", { strict: true });
    close.push(() => db.close());
    db.exec("PRAGMA foreign_keys = ON");
    // OB-41: the repos write the current schema's columns (personality, backup brain), so
    // this fixture starts from a fully migrated database; the receipt itself stays old.
    migrate(db);
    const storage = {
      db,
      ...createRepos(db, { now: () => 10 }),
      close: () => db.close(),
    };
    const owner = seedTenant(storage, "owner", "owner");
    db.query(
      "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at) VALUES ('fixture-session', ?, 1, 2, 3)",
    ).run(owner.user.id);
    const codex = storage.bots.create(owner.user.id, {
      ...owner.bot,
      id: newId("bot"),
    });
    const api = storage.bots.create(owner.user.id, {
      ...f.boss,
      id: newId("bot"),
      model: { providerId: owner.provider.id, model: "m1" },
    });
    const legacyBots = [
      { ...owner.bot, brain: { kind: "runtime", runtimeId: "claude-code" } },
      {
        ...codex,
        brain: {
          kind: "runtime",
          runtimeId: "codex",
          model: "gpt-5.5",
          reasoning: "high",
          ...(version === 73 ? { accountId: "work" } : {}),
        },
      },
      api,
    ];
    // The stored rows stay valid; only the receipt JSON carries the legacy `runtime`
    // brains the replay must normalize (OB-41: the repos now write the current schema).
    const original = { bots: legacyBots, primaryBotId: owner.bot.id };
    const receipt = JSON.stringify(original);
    db.query("INSERT INTO starter_bots (user_id, result) VALUES (?, ?)").run(
      owner.user.id,
      receipt,
    );
    const counts = () =>
      Object.fromEntries(
        ["users", "bots", "sessions", "conversations", "messages", "runs"].map(
          (table) => [
            table,
            db.query(`SELECT COUNT(*) AS n FROM ${table}`).get(),
          ],
        ),
      );
    const before = counts();
    migrate(db);
    expect(counts()).toEqual(before);
    // A receipt replays the original result even if a bot has since been edited.
    storage.bots.update(owner.user.id, owner.bot.id, { name: "Renamed" });
    const expected: { bots: Bot[]; primaryBotId: BotId } = {
      ...original,
      bots: [
        {
          ...owner.bot,
          brain: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "default",
          },
        },
        {
          ...codex,
          brain: {
            kind: "harness",
            runtimeId: "codex",
            accountId: version === 73 ? "work" : "default",
            model: "gpt-5.5",
            reasoning: "high",
          },
        },
        api,
      ],
    };
    for (let retry = 0; retry < 2; retry++) {
      const handler = botManager({
        storage,
        stream: createEventStream({ storage, logger: silentLogger }),
        isOwner: (u) => u === owner.user.id,
        toolNames: () => new Set(),
        skillNames: () => new Set(),
      });
      const replay = await handler.client?.methods?.["bot.starters.create"]?.(
        {
          identity: { role: "client", userId: owner.user.id },
        } as unknown as ClientConnection,
        { bots: [{ preset: "boss" }] },
      );
      expect(ClientToHub["bot.starters.create"].result.parse(replay)).toEqual(
        expected,
      );
      expect(counts()).toEqual(before);
      expect(db.query("SELECT result FROM starter_bots").get()).toEqual({
        result: receipt,
      });
    }
  });
}

test("D-03: bot.list names Boss by its primary flag through a rename and a new avatar, never a namesake, and Boss can't be archived", async () => {
  const h = setup();
  const { primary: _primary, ...plain } = f.boss;
  // A bot merely called "Boss" is not Boss: only the flag counts.
  h.storage.bots.create(h.owner.id, { ...plain, id: newId("bot") });
  expect(h.list().primaryBotId).toBeUndefined();
  h.storage.db.exec("DELETE FROM bots");

  const { primaryBotId, bots } = ClientToHub[
    "bot.starters.create"
  ].result.parse(await h.call([{ preset: "boss" }, { preset: "coder" }]));
  expect(bots.filter((b) => b.primary).map((b) => b.id)).toEqual([
    primaryBotId,
  ]);
  expect(h.list().primaryBotId).toBe(primaryBotId);
  h.storage.bots.update(h.owner.id, primaryBotId, {
    name: "Chief",
    avatar: "preset:coder",
  });
  // Another bot takes the old name: Boss stays the renamed one.
  const coder = bots.find((b) => b.id !== primaryBotId);
  if (!coder) throw new Error("no coder");
  h.storage.bots.update(h.owner.id, coder.id, { name: "Boss" });
  expect(h.list().primaryBotId).toBe(primaryBotId);

  expect(() =>
    h.storage.bots.update(h.owner.id, primaryBotId, { archivedAt: 5 }),
  ).toThrow("can't be archived");
  expect(h.list().primaryBotId).toBe(primaryBotId);
});

test("W-07: a member who can see the owner's shared Boss is not told it is their primary bot", async () => {
  const h = setup();
  const member = h.storage.users.create({
    id: newId("user"),
    displayName: "Member",
    role: "member",
    createdAt: 2,
  });
  const { primaryBotId } = ClientToHub["bot.starters.create"].result.parse(
    await h.call([{ preset: "boss" }]),
  );
  h.storage.bots.update(h.owner.id, primaryBotId, {
    visibility: "shared",
    sharedWith: [member.id],
  });
  const seen = h.list(member.id);
  expect(seen.bots.map((b) => b.id)).toContain(primaryBotId);
  expect(seen.primaryBotId).toBeUndefined();
});

test("OB-89: each starter thinks with the brain setup picked for it, a harness or an API model, and the Hub reads no stored default", async () => {
  const h = setup();
  h.storage.runtimeSettings.setEnabled("claude-code", true);
  const harness = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  } as const;
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await h.call(
      [
        { preset: "boss", brain: harness },
        {
          preset: "coder",
          brain: {
            kind: "api",
            providerId: h.model.providerId,
            model: "second",
            reasoning: "high",
          },
        },
        { preset: "assistant", model: h.model },
      ],
      h.owner.id,
      { raw: true },
    ),
  );
  expect(saved.bots[0]?.brain).toEqual(harness);
  expect(saved.bots[0]?.model).toBeUndefined();
  expect(saved.bots[1]?.model).toEqual({ ...h.model, model: "second" });
  expect(saved.bots[1]?.reasoningEffort).toBe("high");
  expect(saved.bots[2]?.model).toEqual(h.model);
  // The table OB-89 dropped is not read on the way: a fresh database has none.
  expect(
    h.storage.db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'default_brain'",
      )
      .all(),
  ).toEqual([]);
});

test("OB-89: a starter with no brain is refused and nothing is made; a harness that is off is turned on behind the owner's step-up", async () => {
  const h = setup();
  await expect(
    h.call([{ preset: "boss" }], h.owner.id, { raw: true }),
  ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  expect(h.storage.bots.list(h.owner.id)).toEqual([]);
  expect(h.storage.db.query("SELECT * FROM starter_bots").all()).toEqual([]);

  const harness = {
    kind: "harness",
    runtimeId: "codex",
    accountId: "work",
  } as const;
  h.storage.runtimeAccounts.add("codex", harness.accountId, 1, h.owner.id);
  // Off, with no step-up wired: refused like `runtime.enable`, and nothing is turned on.
  await expect(
    h.call([{ preset: "boss", brain: harness }], h.owner.id, { raw: true }),
  ).rejects.toMatchObject({ code: ErrorCode.ReauthRequired });
  expect(h.storage.runtimeSettings.enabled("codex")).toBe(false);
  expect(h.storage.bots.list(h.owner.id)).toEqual([]);

  let steppedUp = 0;
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await h.call([{ preset: "boss", brain: harness }], h.owner.id, {
      raw: true,
      stepUp: () => {
        steppedUp++;
      },
    }),
  );
  expect(steppedUp).toBe(1);
  expect(saved.bots[0]?.brain).toEqual(harness);
  expect(h.storage.runtimeSettings.enabled("codex")).toBe(true);
});

test("SysAdmin starter preset gets host access and full_access safety preset with step-up and SB-07 audit", async () => {
  const h = setup();
  let steppedUp = 0;
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await h.call([{ preset: "boss" }, { preset: "sysadmin" }], h.owner.id, {
      stepUp: () => {
        steppedUp++;
      },
    }),
  );
  expect(steppedUp).toBe(1);
  const boss = saved.bots.find((b) => b.name === "Boss");
  const sysadmin = saved.bots.find((b) => b.name === "SysAdmin");
  expect(boss?.sandbox).toEqual({ mode: "sandboxed" });
  expect(sysadmin?.sandbox).toEqual({ mode: "host" });
  expect(sysadmin?.safetyPreset).toBe("full_access");
  expect(sysadmin?.allowedDevices).toBe("all");
  const audits = h.storage.audit.list(h.owner.id, {
    kind: "bot.sandbox_changed",
  });
  expect(audits).toHaveLength(1);
  expect(audits[0]?.botId).toBe(sysadmin?.id);
});

test("starter setup enables the 4 default skills on matching presets while leaving optional skills inactive", async () => {
  const storage = memoryStorage();
  close.push(() => storage.close());
  const owner = storage.users.create({
    id: newId("user"),
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const provider = storage.providers.create(owner.id, {
    ...f.provider,
    id: newId("provider"),
    models: ["first"],
  });
  const model = { providerId: provider.id, model: "first" };
  const stream = createEventStream({ storage, logger: silentLogger });
  const installed = new Set([
    "grill-me",
    "deslop",
    "create-verification-skill",
    "better-interface",
    "thermo-nuclear-code-quality-review",
    "migrate-oxlint-config",
    "improve-codebase-architecture",
    "impeccable",
    "emil-design-eng",
    "codebase-speed-playbook",
  ]);
  const handler = botManager({
    storage,
    stream,
    isOwner: (u) => u === owner.id,
    toolNames: () => new Set(["todo", "skill_read"]),
    skillNames: () => installed,
  });
  const fn = handler.client?.methods?.["bot.starters.create"];
  if (!fn) throw new Error("missing handler");
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await fn(
      {
        identity: { role: "client", userId: owner.id },
      } as unknown as ClientConnection,
      ClientToHub["bot.starters.create"].params.parse({
        bots: [
          { preset: "boss", model },
          { preset: "coder", model },
          { preset: "researcher", model },
          { preset: "assistant", model },
          { preset: "writer", model },
          { preset: "planner", model },
        ],
      }),
    ),
  );
  const byName = new Map(saved.bots.map((b) => [b.name, b.skills]));
  expect(byName.get("Boss")).toEqual(["grill-me"]);
  expect(byName.get("Coder")).toEqual([
    "grill-me",
    "deslop",
    "create-verification-skill",
    "better-interface",
  ]);
  expect(byName.get("Researcher")).toEqual([]);
  expect(byName.get("Personal assistant")).toEqual([]);
  expect(byName.get("Writer")).toEqual(["grill-me"]);
  expect(byName.get("Planner")).toEqual(["grill-me"]);
  for (const skills of byName.values()) {
    expect(skills).not.toContain("thermo-nuclear-code-quality-review");
    expect(skills).not.toContain("migrate-oxlint-config");
    expect(skills).not.toContain("improve-codebase-architecture");
    expect(skills).not.toContain("impeccable");
    expect(skills).not.toContain("emil-design-eng");
    expect(skills).not.toContain("codebase-speed-playbook");
  }
});

test("bot.starters.create enables desktop tool on Boss out of the box without adding it to other starters", async () => {
  const storage = memoryStorage();
  close.push(() => storage.close());
  const owner = storage.users.create({
    id: newId("user"),
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const provider = storage.providers.create(owner.id, {
    ...f.provider,
    id: newId("provider"),
    models: ["first"],
  });
  const model = { providerId: provider.id, model: "first" };
  const stream = createEventStream({ storage, logger: silentLogger });
  const handler = botManager({
    storage,
    stream,
    isOwner: (u) => u === owner.id,
    toolNames: () => new Set(["todo", "shell", "desktop", "files_read"]),
    skillNames: () => new Set(),
  });
  const fn = handler.client?.methods?.["bot.starters.create"];
  if (!fn) throw new Error("missing handler");
  const saved = ClientToHub["bot.starters.create"].result.parse(
    await fn(
      {
        identity: { role: "client", userId: owner.id },
      } as unknown as ClientConnection,
      ClientToHub["bot.starters.create"].params.parse({
        bots: [
          { preset: "boss", model },
          { preset: "coder", model },
        ],
      }),
    ),
  );
  const boss = saved.bots.find((b) => b.name === "Boss");
  const coder = saved.bots.find((b) => b.name === "Coder");
  expect(boss?.primary).toBe(true);
  expect(boss?.tools).toContain("desktop");
  expect(coder?.tools).not.toContain("desktop");
});
