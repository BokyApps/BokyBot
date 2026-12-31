import { describe, expect, test } from "bun:test";
import {
  type Bot,
  ErrorCode,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { defaultBotInputs } from "../agent/prompt.ts";
import {
  BOT_BUNDLE_API_VERSION,
  type BotBundleImportEnv,
  exportBot,
  importBotBundle,
  parseBotBundle,
} from "./bundle.ts";
import { MAX_BOTS } from "./manage.ts";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  // Past every fixture timestamp below, so imported rows stamp later.
  let t = 1_800_000_000_000;
  const envFor = (userId: UserId, isOwner: boolean): BotBundleImportEnv => ({
    storage,
    userId,
    isOwner,
    toolNames: new Set(["shell", "files_read", "subagent"]),
    skillNames: new Set(["git-release"]),
    now: () => ++t,
  });
  return { storage, alice, bob, envFor };
}

/** A bot with every portable field set, including awkward but legal text. */
function richBot(h: ReturnType<typeof setup>): Bot {
  return h.storage.bots.create(h.alice.user.id, {
    id: newId("bot"),
    name: `Coder "the great" #1: now`,
    avatar: "preset:coder",
    instructions: "Be concise.\nUse `git` for everything.\n\nSecond paragraph.",
    personality: "Dry, warm, concise.\nNo emoji.",
    model: { providerId: h.alice.provider.id, model: "m1" },
    backupBrain: {
      kind: "api",
      providerId: h.alice.provider.id,
      model: "m2",
    },
    tools: ["shell", "files_read", "mcp_gh_create_issue"],
    skills: ["git-release"],
    allowedDevices: [h.alice.device.id],
    visibility: "shared",
    ownerReadSince: 1_700_000_000_000,
    sharedMemory: true as const,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_001,
  });
}

/** A bundle document around one spec line; indents it under `spec:`. */
function wrapSpec(line: string): string {
  return [
    `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
    `kind: "Bot"`,
    `metadata:`,
    `  name: X`,
    `spec:`,
    ...line.split("\n").map((l) => (l === "" ? "" : `  ${l}`)),
    ``,
  ].join("\n");
}

function importError(
  text: string,
  env: BotBundleImportEnv,
): RpcError | "no error" {
  try {
    importBotBundle(text, env);
  } catch (e) {
    return e instanceof RpcError ? e : "no error";
  }
  return "no error";
}

function exportError(bot: Bot): RpcError | "no error" {
  try {
    exportBot(bot);
  } catch (e) {
    return e instanceof RpcError ? e : "no error";
  }
  return "no error";
}

describe("DA-01 exportBot", () => {
  test("an exported bot parses back to the same fields", () => {
    const h = setup();
    const bot = richBot(h);
    const parsed = parseBotBundle(exportBot(bot));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      apiVersion: BOT_BUNDLE_API_VERSION,
      kind: "Bot",
      metadata: { name: bot.name },
      spec: {
        avatar: bot.avatar,
        instructions: bot.instructions,
        personality: bot.personality,
        model: bot.model,
        tools: bot.tools,
        skills: bot.skills,
        allowedDevices: bot.allowedDevices,
        visibility: "shared",
      },
    });
    // OB-41: a backup brain names a local account or provider, so a bundle never carries one.
    expect(parsed.value.spec).not.toHaveProperty("backupBrain");
    expect(exportBot(bot)).not.toContain("backupBrain");
  });

  test("a minimal bot exports without optional sections", () => {
    const h = setup();
    const text = exportBot(h.alice.bot);
    expect(text).toContain(`apiVersion: "${BOT_BUNDLE_API_VERSION}"`);
    expect(text).toContain(`kind: "Bot"`);
    expect(parseBotBundle(text).ok).toBe(true);
  });

  test("every default bot exports and parses back to the same fields", () => {
    const h = setup();
    const inputs = defaultBotInputs(1_700_000_000_000);
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      const bot = h.storage.bots.create(h.alice.user.id, input);
      const parsed = parseBotBundle(exportBot(bot));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.metadata.name).toBe(bot.name);
      expect(parsed.value.spec.instructions).toBe(bot.instructions);
      expect(parsed.value.spec.tools).toEqual(bot.tools);
      expect(parsed.value.spec.allowedDevices).toEqual(bot.allowedDevices);
    }
  });

  test("the export carries references only, never secret material", () => {
    const h = setup();
    const text = exportBot(richBot(h));
    expect(text).toContain(h.alice.provider.id);
    for (const secret of ["apiKey", "secretRef", "vault:", "sk-"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("CRLF instructions normalize to LF, the YAML rule", () => {
    const h = setup();
    const bot = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: "CRLF",
      avatar: "preset:default",
      instructions: "first\r\nsecond\rthird",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const parsed = parseBotBundle(exportBot(bot));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.spec.instructions).toBe("first\nsecond\nthird");
  });

  test("instructions round-trip exactly, including indentation and trailing blanks", () => {
    const h = setup();
    // Block scalars lost a leading indent, a trailing newline and blank-line spaces
    // (DA-01 review); JSON quoting keeps them.
    for (const instructions of [
      "  code sample\nplain text",
      "foo\n",
      "a\n   \nb",
    ]) {
      const bot = h.storage.bots.create(h.alice.user.id, {
        id: newId("bot"),
        name: "Instr",
        avatar: "preset:default",
        instructions,
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        createdAt: 1,
        updatedAt: 1,
      });
      const parsed = parseBotBundle(exportBot(bot));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.spec.instructions).toBe(instructions);
    }
  });

  test("export refuses a name with C0, DEL, C1 or U+2028 rather than write an unreadable file", () => {
    const h = setup();
    for (const name of [
      "bell\x07name",
      "del\x7fname",
      "nel\u0085name",
      "ls\u2028name",
    ]) {
      const bot = h.storage.bots.create(h.alice.user.id, {
        id: newId("bot"),
        name,
        avatar: "preset:default",
        instructions: "",
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        createdAt: 1,
        updatedAt: 1,
      });
      // The parser would refuse the control, so export names the field instead of
      // emitting a bundle that can't be read back (DA-01 review).
      const err = exportError(bot);
      expect(err).toBeInstanceOf(RpcError);
      if (!(err instanceof RpcError)) return;
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain("metadata.name:");
      expect(err.message).not.toContain(name);
    }
  });

  test("export refuses instructions with a control other than tab and newline", () => {
    const h = setup();
    const make = (instructions: string) =>
      h.storage.bots.create(h.alice.user.id, {
        id: newId("bot"),
        name: "X",
        avatar: "preset:default",
        instructions,
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        createdAt: 1,
        updatedAt: 1,
      });
    for (const instructions of ["bell\x07", "a\u2028b", "esc\x1b[2J"]) {
      const err = exportError(make(instructions));
      expect(err).toBeInstanceOf(RpcError);
      if (!(err instanceof RpcError)) return;
      expect(err.message).toContain("instructions:");
    }
    const ok = parseBotBundle(exportBot(make("a\tb\r\nc")));
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.spec.instructions).toBe("a\tb\nc");
  });

  test("an escaped control in a value is refused, but tab and newline survive", () => {
    const base = [
      `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
      `kind: "Bot"`,
      `metadata:`,
      `  name: X`,
      `spec:`,
    ];
    const allowed = parseBotBundle(
      [...base, `  instructions: "line1\\nline2\\ttab"`, ``].join("\n"),
    );
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.value.spec.instructions).toBe("line1\nline2\ttab");
    for (const esc of ["\\u0007", "\\u001b", "\\u0085", "\\u2028", "\\u2029"]) {
      expect(
        parseBotBundle([...base, `  instructions: "x${esc}y"`, ``].join("\n"))
          .ok,
      ).toBe(false);
    }
  });

  test("a name carrying an escaped newline is refused by the name rule", () => {
    const parsed = parseBotBundle(
      [
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `kind: "Bot"`,
        `metadata:`,
        `  name: "a\\nb"`,
        `spec:`,
        `  tools: []`,
        ``,
      ].join("\n"),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("metadata.name");
    expect(parsed.error).toContain("no control characters");
  });

  test("an escaped NUL is refused, so no C-string terminator reaches the row", () => {
    const parsed = parseBotBundle(
      [
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `kind: "Bot"`,
        `metadata:`,
        `  name: "a\\u0000b"`,
        `spec:`,
        `  tools: []`,
        ``,
      ].join("\n"),
    );
    expect(parsed.ok).toBe(false);
  });
});

describe("DA-01 importBotBundle", () => {
  test("importing an export creates an equivalent new bot owned by the importer", () => {
    const h = setup();
    // Personal: a bundle never imports as shared (see the refusal test below).
    const bot = { ...richBot(h), visibility: "personal" as const };
    const env = h.envFor(h.alice.user.id, true);
    const imported = importBotBundle(exportBot(bot), env);
    expect(imported.id).not.toBe(bot.id);
    expect(imported.userId).toBe(h.alice.user.id);
    expect(imported).toMatchObject({
      name: bot.name,
      avatar: bot.avatar,
      instructions: bot.instructions,
      personality: bot.personality,
      model: bot.model,
      tools: bot.tools,
      skills: bot.skills,
      allowedDevices: bot.allowedDevices,
      visibility: "personal",
    });
    expect(imported.backupBrain).toBeUndefined();
    // A bundle carries neither privacy flag, so import leaves both off even though the
    // source row had them on: only the owner can turn sharing on (DA-01 review).
    expect(imported.ownerReadSince).toBeUndefined();
    expect(imported.sharedMemory).toBeUndefined();
    expect(imported.createdAt).toBeGreaterThan(bot.updatedAt);
    // The DB holds it: it reads back as the importer's own bot.
    expect(h.storage.bots.get(h.alice.user.id, imported.id)).toEqual(imported);
  });

  test("a hand-written bundle imports with defaults for everything omitted", () => {
    const h = setup();
    const imported = importBotBundle(
      [
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `kind: "Bot"`,
        `metadata:`,
        `  name: Helper`,
        `spec:`,
        `  instructions: |-`,
        `    Help out.`,
        `  tools:`,
        `    - shell`,
        ``,
      ].join("\n"),
      h.envFor(h.alice.user.id, true),
    );
    expect(imported).toMatchObject({
      name: "Helper",
      avatar: "preset:default",
      instructions: "Help out.",
      tools: ["shell"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
    });
    expect(imported.model).toBeUndefined();
  });

  test("an unknown tool is refused by field name, without echoing it", () => {
    const h = setup();
    const err = importError(
      wrapSpec(`tools:\n  - zzz_canary_tool`),
      h.envFor(h.alice.user.id, true),
    );
    expect(err).toBeInstanceOf(RpcError);
    if (!(err instanceof RpcError)) return;
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toContain("tools:");
    expect(err.message).not.toContain("zzz_canary_tool");
  });

  test("an unknown skill is refused by field name", () => {
    const h = setup();
    const err = importError(
      wrapSpec(`skills:\n  - no-such-skill`),
      h.envFor(h.alice.user.id, true),
    );
    expect(err).toBeInstanceOf(RpcError);
    if (!(err instanceof RpcError)) return;
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toContain("skills:");
  });

  test("a device the importer cannot reach is refused by field name", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    // Someone else's device is no grant: the router would re-check it anyway.
    const theirs = importError(
      wrapSpec(`allowedDevices:\n  - "${h.bob.device.id}"`),
      env,
    );
    expect(theirs).toBeInstanceOf(RpcError);
    if (!(theirs instanceof RpcError)) return;
    expect(theirs.code).toBe(ErrorCode.InvalidParams);
    expect(theirs.message).toContain("allowedDevices:");
    // And an unknown device id is refused the same way.
    const unknown = importError(
      wrapSpec(`allowedDevices:\n  - "${newId("device")}"`),
      env,
    );
    expect(unknown).toBeInstanceOf(RpcError);
  });

  test("a model on an unusable provider is not found; a wrong model is refused", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    const foreign = importError(
      wrapSpec(`model:\n  providerId: "${h.bob.provider.id}"\n  model: "m1"`),
      env,
    );
    expect(foreign).toBeInstanceOf(RpcError);
    if (!(foreign instanceof RpcError)) return;
    expect(foreign.code).toBe(ErrorCode.NotFound);
    const wrongModel = importError(
      wrapSpec(`model:\n  providerId: "${h.alice.provider.id}"\n  model: "m9"`),
      env,
    );
    expect(wrongModel).toBeInstanceOf(RpcError);
    if (!(wrongModel instanceof RpcError)) return;
    expect(wrongModel.code).toBe(ErrorCode.InvalidParams);
  });

  test("a member cannot import a bot, and nothing is stored", () => {
    const h = setup();
    const before = h.storage.bots.list(h.bob.user.id);
    const err = importError(
      exportBot(h.alice.bot),
      h.envFor(h.bob.user.id, false),
    );
    expect(err).toBeInstanceOf(RpcError);
    if (!(err instanceof RpcError)) return;
    expect(err.code).toBe(ErrorCode.Forbidden);
    expect(err.message).toContain("only the Hub owner manages bots");
    expect(h.storage.bots.list(h.bob.user.id)).toEqual(before);
  });

  test("import enforces the per-user bot cap", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    const mine = h.storage.bots.list(h.alice.user.id).length;
    for (let i = mine; i < MAX_BOTS; i++) {
      h.storage.bots.create(h.alice.user.id, {
        id: newId("bot"),
        name: `filler ${i}`,
        avatar: "preset:default",
        instructions: "",
        tools: [],
        skills: [],
        allowedDevices: [],
        visibility: "personal",
        createdAt: i,
        updatedAt: i,
      });
    }
    const err = importError(wrapSpec(`tools: []`), env);
    expect(err).toBeInstanceOf(RpcError);
    if (!(err instanceof RpcError)) return;
    expect(err.code).toBe(ErrorCode.Conflict);
  });

  test("a shared or all-devices bundle is refused by field name and stores nothing", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    const count = h.storage.bots.list(h.alice.user.id).length;
    const shared = importError(wrapSpec(`visibility: "shared"`), env);
    expect(shared).toBeInstanceOf(RpcError);
    if (!(shared instanceof RpcError)) return;
    expect(shared.code).toBe(ErrorCode.InvalidParams);
    expect(shared.message).toContain("visibility:");
    // A default bot reaches every device, so its export is refused until edited.
    const all = importError(exportBot(h.alice.bot), env);
    expect(all).toBeInstanceOf(RpcError);
    if (!(all instanceof RpcError)) return;
    expect(all.message).toContain("allowedDevices:");
    expect(h.storage.bots.list(h.alice.user.id)).toHaveLength(count);
  });

  test("ownerCanRead and sharedMemory are refused by field name, never applied", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    // On a personal bot and on a shared one (the hostile case): the flags are not part of
    // a bundle, so they are refused rather than silently turning sharing on (DA-01 review).
    for (const flag of ["ownerCanRead", "sharedMemory"]) {
      for (const visibility of ["", `visibility: "shared"\n`]) {
        const before = h.storage.bots.list(h.alice.user.id).length;
        const err = importError(wrapSpec(`${visibility}${flag}: true`), env);
        expect(err).toBeInstanceOf(RpcError);
        if (!(err instanceof RpcError)) return;
        expect(err.code).toBe(ErrorCode.InvalidParams);
        expect(err.message).toContain(`${flag}:`);
        expect(h.storage.bots.list(h.alice.user.id)).toHaveLength(before);
      }
    }
  });

  test("a secret-shaped field is refused without echoing its value", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    const before = h.storage.bots.list(h.alice.user.id).length;
    for (const field of ["apiKey", "secretRef", "token"]) {
      const err = importError(
        [
          `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
          `kind: "Bot"`,
          `metadata:`,
          `  name: Clean`,
          `spec:`,
          `  ${field}: "sk-live-strip-me"`,
          ``,
        ].join("\n"),
        env,
      );
      expect(err).toBeInstanceOf(RpcError);
      if (!(err instanceof RpcError)) return;
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).not.toContain("sk-live-strip-me");
    }
    // Refused, not stripped: nothing was stored.
    expect(h.storage.bots.list(h.alice.user.id)).toHaveLength(before);
  });
});

describe("DA-01 parseBotBundle", () => {
  test("a bundle with the wrong version or kind is refused", () => {
    const version = parseBotBundle(
      [
        `apiVersion: "bokybot.dev/v9"`,
        `kind: "Bot"`,
        `metadata:`,
        `  name: X`,
        `spec:`,
        `  tools: []`,
        ``,
      ].join("\n"),
    );
    expect(version.ok).toBe(false);
    if (version.ok) return;
    expect(version.error).toContain("apiVersion:");
    const kind = parseBotBundle(
      [
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `kind: "Server"`,
        `metadata:`,
        `  name: X`,
        `spec:`,
        `  tools: []`,
        ``,
      ].join("\n"),
    );
    expect(kind.ok).toBe(false);
    if (kind.ok) return;
    expect(kind.error).toContain("kind:");
  });

  test("flow collections are refused, except an empty list", () => {
    expect(parseBotBundle(wrapSpec(`tools: []`)).ok).toBe(true);
    expect(parseBotBundle(wrapSpec(`tools: [shell]`)).ok).toBe(false);
    expect(parseBotBundle(wrapSpec(`model: {}`)).ok).toBe(false);
  });

  test("a `|` block scalar clips one trailing newline, `|-` strips it", () => {
    const clipped = parseBotBundle(wrapSpec(`instructions: |\n  foo\n  bar`));
    expect(clipped.ok).toBe(true);
    if (!clipped.ok) return;
    expect(clipped.value.spec.instructions).toBe("foo\nbar\n");
    const stripped = parseBotBundle(wrapSpec(`instructions: |-\n  foo\n  bar`));
    expect(stripped.ok).toBe(true);
    if (!stripped.ok) return;
    expect(stripped.value.spec.instructions).toBe("foo\nbar");
  });

  test("raw controls in block scalar content are refused, but a tab survives", () => {
    for (const bad of ["\x07", "\x1b[2Jpwn", "a\u2028b", "a\u0085b"]) {
      const parsed = parseBotBundle(
        wrapSpec(`instructions: |-\n  ok\n  x${bad}`),
      );
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      // The line number is the content line's, counted from the file's first line.
      expect(parsed.error).toBe("line 8: control characters are not allowed");
    }
    const tab = parseBotBundle(wrapSpec(`instructions: |-\n  a\tb`));
    expect(tab.ok).toBe(true);
    if (!tab.ok) return;
    expect(tab.value.spec.instructions).toBe("a\tb");
  });

  test("an escaped space is not a JSON escape and is refused", () => {
    const parsed = parseBotBundle(wrapSpec(`instructions: "a\\ b"`));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("unsupported escape");
  });

  test("oversize text is refused before parsing", () => {
    const result = parseBotBundle(`x: "${"y".repeat(70 * 1024)}"\n`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("64 KiB");
  });

  test("duplicate keys are refused", () => {
    const result = parseBotBundle(
      [
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
        `kind: "Bot"`,
        `metadata:`,
        `  name: X`,
        `spec:`,
        `  tools: []`,
        ``,
      ].join("\n"),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("duplicate key");
  });

  test("quoted names with hashes, colons and emoji survive", () => {
    const h = setup();
    const bot = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: `Home 🏠 #1: "quoted"`,
      avatar: "preset:default",
      instructions: "",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const parsed = parseBotBundle(exportBot(bot));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.metadata.name).toBe(bot.name);
  });

  test("a CRLF file with comments imports the same as an LF one", () => {
    const h = setup();
    const env = h.envFor(h.alice.user.id, true);
    const lf = [
      `# a comment`,
      `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
      `kind: "Bot" # trailing comment`,
      `metadata:`,
      `  name: Helper`,
      `spec:`,
      `  tools:`,
      `    - shell # trailing comment`,
      ``,
    ].join("\n");
    const crlf = lf.split("\n").join("\r\n");
    expect(importBotBundle(crlf, env).name).toBe("Helper");
  });

  test("rejects reserved per-bot subtask routing guardrail fields in untrusted bundles", () => {
    const yaml = [
      `apiVersion: "${BOT_BUNDLE_API_VERSION}"`,
      `kind: "Bot"`,
      `metadata:`,
      `  name: Escalator`,
      `spec:`,
      `  allowSubtaskModels: true`,
      `  allowOtherBrains: true`,
      ``,
    ].join("\n");
    const parsed = parseBotBundle(yaml);
    expect(parsed.ok).toBe(false);
  });
});
