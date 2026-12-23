/**
 * SEC-23: secrets hygiene. The attacker wants a secret the Hub holds (a provider key in the
 * vault, the master key, a token a device printed) to come out somewhere it can be read:
 * the trace, the model's context (and so the provider), the chat, a run's error, the log or
 * the database. Every check here looks at the observable place, in every encoded spelling
 * the redactor claims to cover (`secretForms`, the SEC-13 note), never at whether a
 * function ran.
 *
 * Also here: vault key rotation (one transaction, all or nothing), and that what the Hub
 * spawns gets none of its environment.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHILD_ENV_ALLOW,
  createAgentLoop,
  createEventStream,
  type DeviceDirectory,
  dropSecretEnv,
  hubChildEnv,
  LocalWhisperTranscriber,
  type Logger,
  loadConfig,
  openVault,
  scrubCredentials,
  silentLogger,
  type ToolResult,
  VaultError,
  type VaultKeyConfig,
} from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { secretForms } from "@bokybot/node";
import { LIMITS, newId, type ToolCallId } from "@bokybot/protocol";
import { mockLlm, tools } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;
const POSIX = process.platform !== "win32";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "boky-sec23-"));
  dirs.push(dir);
  return dir;
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
function keyConfig(
  dir: string,
  key: Uint8Array,
  previous?: Uint8Array,
): VaultKeyConfig {
  return {
    secretFile: join(dir, "no-such-secret"),
    secretFileRequired: false,
    envSecret: b64(key),
    ...(previous ? { previousSecret: b64(previous) } : {}),
  };
}

/** Every string stored in every table, blobs left out (the vault's are ciphertext). */
function dumpDatabase(db: Database): string {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    )
    .all();
  const out: string[] = [];
  for (const { name } of tables) {
    for (const row of db
      .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
      .all()) {
      for (const v of Object.values(row))
        if (typeof v === "string") out.push(v);
    }
  }
  return out.join("\n");
}

/**
 * The spellings of `secret` found in `haystack`; empty when it is clean. Line
 * breaks are removed first, raw and JSON-escaped, so a spelling folded over
 * several lines (`base64`, `xxd -p`) counts as a leak too.
 */
const leaks = (haystack: string, secret: string) => {
  const flat = haystack.replace(/\\[nr]|[\r\n]/g, "");
  return secretForms(secret).filter((form) => flat.includes(form));
};

/**
 * One run of the real agent loop against a device whose `shell` prints `toolOutput`, with a
 * real logger and vault on the same database. The model's script is the test's.
 */
function setup(script: mockLlm.Script, toolOutput: (canary: string) => string) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.bots.update(alice.user.id, alice.bot.id, { tools: ["shell"] });
  const { lines, logger } = captureLogs();
  const dataDir = join(tempDir(), "data");
  const vault = openVault({
    db: storage.db,
    dataDir,
    key: keyConfig(dataDir, randomBytes(32)),
    logger,
  });
  // A provider key as the vault holds it. Nothing but the vault registers it here.
  const canary = `canary-provider-key-${randomBytes(12).toString("hex")}`;
  vault.put(alice.user.id, "provider_api_key", canary);

  const stream = createEventStream({ storage, logger });
  const handles = [{ handle: "pc", device: alice.device, shared: false }];
  const directory = (): DeviceDirectory => ({
    handles,
    online: handles,
    prompt: () => "",
    resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
  });
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [tools.shell],
    authorize: () => ({ decision: "allow" }),
    logger,
    router: {
      call: async (req): Promise<ToolResult> => {
        const callId = newId("toolCall") as ToolCallId;
        const deviceId = req.deviceId ?? alice.device.id;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1,
        });
        return {
          callId,
          deviceId,
          status: "ok",
          output: toolOutput(canary),
          truncated: false,
          durationMs: 1,
        };
      },
    },
  });
  const run = async () => {
    const sent = await agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "show me the config",
    });
    return sent.done;
  };
  /** Everything the attacker could read afterwards, as one string. */
  const everywhere = () =>
    [
      JSON.stringify(llm.requests),
      dumpDatabase(storage.db),
      lines.join("\n"),
    ].join("\n");
  return { alice, canary, everywhere, llm, logger, run, storage, vault };
}

/** `text` broken into lines of `width` characters, as `base64 -w` does. */
const fold = (text: string, width: number, eol = "\n") =>
  (text.match(new RegExp(`.{1,${width}}`, "g")) ?? []).join(eol);

describe("SEC-23: a vault secret a tool printed reaches no reader, in any spelling", () => {
  const encodings: Record<string, (canary: string) => string> = {
    raw: (c) => `OPENAI_API_KEY=${c}\n`,
    base64: (c) => Buffer.from(c).toString("base64"),
    // `env | base64`: the canary in the middle of a stream, at an arbitrary alignment.
    "base64 mid-stream": (c) =>
      Buffer.from(`PATH=/usr/bin\nX=${c}\nHOME=/root\n`).toString("base64"),
    "base64 mid-stream, shifted": (c) =>
      Buffer.from(`PATH=/usr/bin\nXY=${c}\nHOME=/root\n`).toString("base64"),
    // `base64` and `openssl base64` wrap at 76 and 64 columns, `xxd -p` at 60.
    "base64, folded at 76 columns": (c) =>
      fold(
        Buffer.from(`PATH=/usr/local/bin:/usr/bin\nX=${c}\n`).toString(
          "base64",
        ),
        76,
      ),
    "base64, folded at 8 columns with CRLF": (c) =>
      fold(Buffer.from(c).toString("base64"), 8, "\r\n"),
    "xxd -p, folded at 60 columns": (c) =>
      fold(Buffer.from(c).toString("hex"), 60),
    base64url: (c) => Buffer.from(c).toString("base64url"),
    hex: (c) => Buffer.from(c).toString("hex"),
    "hex, upper case": (c) => Buffer.from(c).toString("hex").toUpperCase(),
    reversed: (c) => [...c].reverse().join(""),
  };
  for (const [name, encode] of Object.entries(encodings)) {
    test(`${name}: absent from the model's context, the trace, the chat, the audit log and the log`, async () => {
      const h = setup(
        [
          reply({ toolCalls: [{ name: "shell", args: { command: "env" } }] }),
          reply({ text: "Here is what I found." }),
        ],
        encode,
      );
      const run = await h.run();
      expect(run.status).toBe("succeeded");
      expect(leaks(h.everywhere(), h.canary)).toEqual([]);
      // The redaction is visible: the model and the trace saw the marker, not nothing.
      expect(JSON.stringify(h.llm.requests)).toContain("[redacted]");
      // And the vault still hands the real value to the code that needs it.
      expect(JSON.stringify(h.vault)).not.toContain(h.canary);
    });
  }

  test("output at the size cap made of short secrets: scrubbing doesn't push it over the cap and fail the run", async () => {
    let short = "";
    const h = setup(
      [
        reply({ toolCalls: [{ name: "shell", args: { command: "cat" } }] }),
        reply({ text: "done" }),
      ],
      () => short.repeat(Math.floor(LIMITS.toolOutput / short.length)),
    );
    // Eight characters, the shortest the log registers; `[redacted]` is ten. The vault
    // registers only 16 and up, so this one comes straight from another holder.
    short = "Zq8vLm2w";
    h.logger.addSecret(short);
    const run = await h.run();
    expect(run.status).toBe("succeeded");
    expect(dumpDatabase(h.storage.db)).not.toContain(short);
  });

  test("short output with a short secret: the marker grows it, and the real text after it is kept", async () => {
    const short = "Zq8vLm2w";
    const h = setup(
      [
        reply({ toolCalls: [{ name: "shell", args: { command: "cat" } }] }),
        reply({ text: "done" }),
      ],
      () => `${short} tail-marker`,
    );
    h.logger.addSecret(short);
    await h.run();
    const db = dumpDatabase(h.storage.db);
    expect(db).toContain("[redacted] tail-marker");
    expect(db).not.toContain(short);
  });

  test("a model that repeats the secret in its answer: the chat gets the marker, not the key", async () => {
    let seen = "";
    const h = setup(
      [
        reply({ toolCalls: [{ name: "shell", args: { command: "env" } }] }),
        // A provider that already had the key (a user pasted it earlier) echoes it back.
        () => [{ type: "text", text: `The key is ${seen}.` }],
      ],
      (c) => {
        seen = c;
        return "nothing here";
      },
    );
    const run = await h.run();
    expect(run.status).toBe("succeeded");
    const answer = h.storage.messages
      .listByConversation(h.alice.user.id, h.alice.conversation.id)
      .find((m) => m.role === "assistant");
    expect(answer?.text).toBe("The key is [redacted].");
    expect(leaks(dumpDatabase(h.storage.db), h.canary)).toEqual([]);
  });

  test("a provider error that quotes the key: the run's error carries the marker", async () => {
    let seen = "";
    const h = setup(
      [
        reply({ toolCalls: [{ name: "shell", args: { command: "env" } }] }),
        () => [{ type: "error", message: `401: invalid key ${seen}` }],
      ],
      (c) => {
        seen = c;
        return "ok";
      },
    );
    const run = await h.run();
    expect(run.status).toBe("failed");
    expect(leaks(h.everywhere(), h.canary)).toEqual([]);
  });
});

describe("SEC-23: credentials the Hub never saw are still scrubbed by shape", () => {
  // Built at run time, so the repository's own secret scanner has nothing to flag.
  const shapes: Record<string, string> = {
    "GitHub token": `gh${"p_"}${"Ab3".repeat(12)}`,
    "AWS access key id": `AK${"IA"}${"QWERTYUIOPASDFGH"}`,
    "Anthropic key": `sk-${"ant-api03-"}${"x9".repeat(30)}`,
    "xAI key": `xa${"i-"}${"Z7".repeat(20)}`,
    "Slack bot token": `xo${"xb-"}${"1234567890-"}${"abc".repeat(6)}`,
    "PEM private key": `-----BEGIN ${"RSA PRIVATE"} KEY-----\n${"MIIEow".repeat(20)}\n-----END RSA PRIVATE KEY-----`,
    "bearer header": `Authorization: Bearer ${"tok".repeat(10)}`,
    JWT: `ey${"J"}${"hbGciOiJIUzI1NiJ9"}.ey${"J"}${"zdWIiOiJhbGljZSJ9"}.${"Sf1Kx".repeat(8)}`,
  };
  for (const [name, secret] of Object.entries(shapes)) {
    test(`${name} in tool output: not in the model's context or the trace`, async () => {
      const h = setup(
        [
          reply({ toolCalls: [{ name: "shell", args: { command: "cat" } }] }),
          reply({ text: "done" }),
        ],
        () => `config:\n${secret}\nend`,
      );
      await h.run();
      const sensitive =
        name === "bearer header" ? "tok".repeat(10) : secret.slice(0, 40);
      expect(JSON.stringify(h.llm.requests)).not.toContain(sensitive);
      expect(dumpDatabase(h.storage.db)).not.toContain(sensitive);
    });
  }

  test("a flood of PEM BEGIN lines with no END is scrubbed in linear time, not quadratic", () => {
    // About 430 KB; the lazy BEGIN…END regex took seconds on this (review M2).
    const header = `-----BEGIN ${"RSA PRIVATE"} KEY-----\n`;
    const text = header.repeat(Math.floor(432_000 / header.length));
    const started = performance.now();
    const out = scrubCredentials(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect(out).not.toContain("PRIVATE KEY");
  });

  // The same review's other quadratic shapes (re-review): a lookbehind over a
  // whitespace run took 13 s on 128 KB of blanks and a JWT prefix inside one long
  // base64url run took 3 s, each blocking the Hub's one thread for every user.
  // The patterns run on ordinary text first, as they always have in a live Hub:
  // JavaScriptCore hid the lookbehind's quadratic scan when a pattern's first
  // input was all blanks.
  const size = 432_000;
  for (const [name, text] of [
    ["blank output", " ".repeat(size)],
    ["blank lines", "\n".repeat(size)],
    ["blanks after a bearer keyword", `Bearer ${" ".repeat(size)}`],
    ["one long run of JWT prefixes", "eyJ-".repeat(size / 4)],
  ] as const) {
    test(`about 430 KB of ${name} is scanned in linear time, not quadratic`, () => {
      scrubCredentials("ordinary tool output\n");
      const started = performance.now();
      scrubCredentials(text);
      expect(performance.now() - started).toBeLessThan(500);
    });
  }

  test("a bearer header keeps its keyword and loses its token", () => {
    const token = "tok".repeat(10);
    expect(scrubCredentials(`Authorization: Bearer ${token}\n`)).toBe(
      "Authorization: Bearer [redacted]\n",
    );
  });

  test("a PEM key cut off before its END line still loses its body", () => {
    const body = "MIIEow".repeat(20);
    const out = scrubCredentials(
      `before\n-----BEGIN ${"OPENSSH PRIVATE"} KEY-----\n${body}\n`,
    );
    expect(out).not.toContain(body);
    expect(out).toStartWith("before\n[redacted]");
  });

  test("two PEM keys with text between them: both go, the text stays", () => {
    const key = (n: string) =>
      `-----BEGIN ${"EC PRIVATE"} KEY-----\n${n.repeat(40)}\n-----END EC PRIVATE KEY-----`;
    const out = scrubCredentials(`${key("A")}\nkeep me\n${key("B")}`);
    expect(out).toBe("[redacted]\nkeep me\n[redacted]");
  });

  test("ordinary text that merely resembles a prefix is left alone", () => {
    const text =
      "pip install sk-learn; ghp_short; AKIA is a prefix; the skeleton key";
    expect(scrubCredentials(text)).toBe(text);
  });
});

describe("SEC-23: the log scrubs a registered secret in every spelling, until released", () => {
  test("base64, hex and reversed spellings are scrubbed from messages and fields", () => {
    const { lines, logger } = captureLogs();
    const secret = `sekrit-${randomBytes(9).toString("hex")}`;
    const release = logger.addSecret(secret);
    for (const form of secretForms(secret)) {
      logger.warn(`printed ${form}`, { detail: `x${form}y` });
    }
    expect(leaks(lines.join("\n"), secret)).toEqual([]);
    release();
    logger.info(`after release ${secret}`);
    expect(lines.at(-1)).toContain(secret);
  });

  test("a spelling folded over several lines is scrubbed too", () => {
    const { lines, logger } = captureLogs();
    const secret = `folded-${randomBytes(30).toString("hex")}`;
    logger.addSecret(secret);
    const folded = fold(Buffer.from(secret).toString("base64"), 20);
    expect(logger.scrub(`out:\n${folded}\n`)).toBe("out:\n[redacted]\n");
    logger.warn("tool output", { output: folded });
    expect(leaks(lines.join("\n"), secret)).toEqual([]);
  });

  test("two holders: one release doesn't unredact the other's secret", () => {
    const { lines, logger } = captureLogs();
    const secret = `shared-${randomBytes(9).toString("hex")}`;
    const first = logger.addSecret(secret);
    logger.addSecret(secret);
    first();
    logger.info(Buffer.from(secret).toString("base64"));
    expect(leaks(lines.join("\n"), secret)).toEqual([]);
  });
});

describe("SEC-23: what the vault registers for scrubbing", () => {
  function vaultWithLog() {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const { logger } = captureLogs();
    const dataDir = join(tempDir(), "data");
    const vault = openVault({
      db: storage.db,
      dataDir,
      key: keyConfig(dataDir, randomBytes(32)),
      logger,
    });
    return { alice, logger, vault };
  }

  test("a value under 16 characters, or one with spaces, is not registered, so ordinary text survives", () => {
    const { alice, logger, vault } = vaultWithLog();
    vault.put(alice, "provider_api_key", "hunter2hunter2");
    vault.put(alice, "provider_api_key", "the quick brown fox jumps");
    const text = "hunter2hunter2 and the quick brown fox jumps";
    expect(logger.scrub(text)).toBe(text);
  });

  test("a 16-character value is registered", () => {
    const { alice, logger, vault } = vaultWithLog();
    const key = "Zq8vLm2wZq8vLm2w";
    vault.put(alice, "provider_api_key", key);
    expect(logger.scrub(`key=${key}`)).toBe("key=[redacted]");
  });

  test("an OAuth bundle: each token in it is registered, not the JSON as a whole", () => {
    const { alice, logger, vault } = vaultWithLog();
    const access = `at-${randomBytes(16).toString("hex")}`;
    const refresh = `rt-${randomBytes(16).toString("hex")}`;
    vault.put(
      alice,
      "oauth_token",
      JSON.stringify({
        access_token: access,
        refresh_token: refresh,
        expires: 1,
      }),
    );
    expect(logger.scrub(`a=${access} r=${refresh}`)).toBe(
      "a=[redacted] r=[redacted]",
    );
  });
});

describe("SEC-23: vault key rotation", () => {
  function sealed(db: Database): { key_id: string; n: number }[] {
    return db
      .query<{ key_id: string; n: number }, []>(
        "SELECT key_id, COUNT(*) AS n FROM vault_entries GROUP BY key_id",
      )
      .all();
  }

  function seeded() {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const bob = seedTenant(storage, "bob").user.id;
    const dataDir = join(tempDir(), "data");
    const oldKey = randomBytes(32);
    const v = openVault({
      db: storage.db,
      dataDir,
      key: keyConfig(dataDir, oldKey),
      logger: silentLogger,
    });
    const refs = {
      a: v.put(alice, "provider_api_key", "alice-key-0123456789"),
      b: v.put(bob, "oauth_token", "bob-token-0123456789"),
      c: v.put(alice, "provider_api_key", "alice-second-0123456789"),
    };
    return { storage, alice, bob, dataDir, oldKey, oldId: v.keyId, refs };
  }

  test("every row moves to the new key, values intact, and the old key no longer opens the vault", () => {
    const s = seeded();
    const newKey = randomBytes(32);
    const { lines, logger } = captureLogs();
    const v = openVault({
      db: s.storage.db,
      dataDir: s.dataDir,
      key: keyConfig(s.dataDir, newKey, s.oldKey),
      logger,
    });
    expect(sealed(s.storage.db)).toEqual([{ key_id: v.keyId, n: 3 }]);
    expect(v.get(s.alice, s.refs.a)).toBe("alice-key-0123456789");
    expect(v.get(s.bob, s.refs.b)).toBe("bob-token-0123456789");
    expect(v.get(s.alice, s.refs.c)).toBe("alice-second-0123456789");
    // Ownership survived: another user's ref is still nobody's.
    expect(v.get(s.bob, s.refs.a)).toBeNull();
    expect(lines.join("\n")).toContain("re-sealed 3 stored secrets");
    // Neither key appears in the log, in any spelling.
    for (const key of [s.oldKey, newKey]) {
      for (const enc of ["base64", "base64url", "hex"] as const) {
        expect(lines.join("\n")).not.toContain(
          Buffer.from(key).toString(enc).replace(/=+$/, ""),
        );
      }
    }
    // The new key alone opens it now; the old one alone is refused.
    expect(() =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: keyConfig(s.dataDir, newKey),
        logger: silentLogger,
      }),
    ).not.toThrow();
    expect(() =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: keyConfig(s.dataDir, s.oldKey),
        logger: silentLogger,
      }),
    ).toThrow(VaultError);
  });

  test("the previous key can come from a Docker secret file instead of the environment", () => {
    const s = seeded();
    const file = join(tempDir(), "old_key");
    writeFileSync(file, `${b64(s.oldKey)}\n`, { mode: 0o600 });
    const newKey = randomBytes(32);
    const v = openVault({
      db: s.storage.db,
      dataDir: s.dataDir,
      key: { ...keyConfig(s.dataDir, newKey), previousSecretFile: file },
      logger: silentLogger,
    });
    expect(sealed(s.storage.db)).toEqual([{ key_id: v.keyId, n: 3 }]);
    expect(v.get(s.alice, s.refs.a)).toBe("alice-key-0123456789");
  });

  test("a named previous key file that is missing stops the Hub, naming the variable", () => {
    const s = seeded();
    expect(() =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: {
          ...keyConfig(s.dataDir, randomBytes(32)),
          previousSecretFile: join(tempDir(), "missing"),
        },
        logger: silentLogger,
      }),
    ).toThrow(/BOKY_VAULT_KEY_PREVIOUS_FILE/);
  });

  test("one tampered row: nothing is re-sealed, the Hub refuses to start, and the old key still opens everything else", () => {
    const s = seeded();
    s.storage.db
      .query(
        "UPDATE vault_entries SET ciphertext = randomblob(length(ciphertext)) WHERE id = ?",
      )
      .run(s.refs.b);
    const attempt = () =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: keyConfig(s.dataDir, randomBytes(32), s.oldKey),
        logger: silentLogger,
      });
    expect(attempt).toThrow(VaultError);
    try {
      attempt();
    } catch (e) {
      expect((e as VaultError).code).toBe("locked");
    }
    expect(sealed(s.storage.db)).toEqual([{ key_id: s.oldId, n: 3 }]);
    const v = openVault({
      db: s.storage.db,
      dataDir: s.dataDir,
      key: keyConfig(s.dataDir, s.oldKey),
      logger: silentLogger,
    });
    expect(v.get(s.alice, s.refs.a)).toBe("alice-key-0123456789");
  });

  test("a wrong previous key: refused, and the rows stay under the key they were sealed with", () => {
    const s = seeded();
    expect(() =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: keyConfig(s.dataDir, randomBytes(32), randomBytes(32)),
        logger: silentLogger,
      }),
    ).toThrow(VaultError);
    expect(sealed(s.storage.db)).toEqual([{ key_id: s.oldId, n: 3 }]);
  });

  test("a previous key left set after the rotation only earns a warning", () => {
    const s = seeded();
    const newKey = randomBytes(32);
    const open = (logger: Logger) =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: keyConfig(s.dataDir, newKey, s.oldKey),
        logger,
      });
    open(silentLogger);
    const { lines, logger } = captureLogs();
    expect(open(logger).get(s.alice, s.refs.a)).toBe("alice-key-0123456789");
    expect(lines.join("\n")).toContain("BOKY_VAULT_KEY_PREVIOUS is set");
  });

  test("BOKY_VAULT_KEY_PREVIOUS is validated without echoing it", () => {
    const bad = "not-a-key-but-a-secret-looking-value";
    expect(() =>
      loadConfig({ BOKY_VAULT_KEY_PREVIOUS: bad, BOKY_DATA_DIR: tempDir() }),
    ).toThrow(/BOKY_VAULT_KEY_PREVIOUS/);
    try {
      loadConfig({ BOKY_VAULT_KEY_PREVIOUS: bad, BOKY_DATA_DIR: tempDir() });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(bad);
    }
  });
});

describe("SEC-23: what the Hub spawns gets none of its secrets", () => {
  const planted = {
    BOKY_TOKEN: "planted-bootstrap-token-0123456789",
    BOKY_VAULT_KEY: "planted-vault-key",
    BOKY_SECRET_GITHUB: "planted-bws-secret",
    OPENAI_API_KEY: "planted-provider-key",
    LD_PRELOAD: "/tmp/planted.so",
    PATH: "/usr/bin:/bin",
    HOME: "/home/hub",
  };

  test("the allowlist passes PATH and HOME and nothing planted", () => {
    const env = hubChildEnv(planted);
    expect(JSON.stringify(env)).not.toContain("planted");
    expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/hub" });
    expect(CHILD_ENV_ALLOW.some((n) => n.startsWith("BOKY_"))).toBe(false);
  });

  test.skipIf(!POSIX)(
    "a real speech-to-text process sees none of the Hub's environment",
    async () => {
      const dir = tempDir();
      // A stand-in Whisper CLI that writes its environment as the transcript.
      const cli = join(dir, "fake-whisper");
      // Shell parameter expansion, not a template: the transcript path Whisper would write.
      const transcript = `"$${"{"}1%.*}.txt"`;
      writeFileSync(cli, `#!/bin/sh\nenv > ${transcript}\n`);
      chmodSync(cli, 0o755);
      const saved = { ...process.env };
      try {
        Object.assign(process.env, planted, { PATH: process.env.PATH });
        const result = await new LocalWhisperTranscriber({
          command: cli,
          tempDir: dir,
          timeoutMs: 5_000,
        }).transcribe({ audio: new Uint8Array([1, 2, 3]) });
        expect(result.ok).toBe(true);
        const text = result.ok ? result.text : "";
        expect(text).toContain("PATH=");
        expect(text).not.toContain("planted");
      } finally {
        for (const k of Object.keys(process.env)) {
          if (!(k in saved)) delete process.env[k];
        }
        Object.assign(process.env, saved);
      }
    },
  );

  test("after the config is read, the secret-bearing variables are gone and the config still has them", () => {
    const env: Record<string, string | undefined> = {
      BOKY_TOKEN: "planted-bootstrap-token-0123456789",
      BOKY_VAULT_KEY: b64(randomBytes(32)),
      BOKY_SECRET_GITHUB: "planted-bws-secret",
      BOKY_WEB_SEARCH_API_KEY: "planted-web-search-key",
      BOKY_DATA_DIR: tempDir(),
      BOKY_PORT: "8080",
      PATH: "/usr/bin",
    };
    const config = loadConfig(env);
    const dropped = dropSecretEnv(env);
    expect(dropped).toEqual([
      "BOKY_SECRET_GITHUB",
      "BOKY_TOKEN",
      "BOKY_VAULT_KEY",
      "BOKY_WEB_SEARCH_API_KEY",
    ]);
    expect(JSON.stringify(env)).not.toContain("planted");
    expect(env.BOKY_DATA_DIR).toBeDefined();
    expect(env.BOKY_PORT).toBe("8080");
    expect(config.token).toBe("planted-bootstrap-token-0123456789");
    expect(config.externalSecrets?.envVars?.BOKY_SECRET_GITHUB).toBe(
      "planted-bws-secret",
    );
  });
});
