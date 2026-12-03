import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { UserId } from "@bokybot/protocol";
import {
  BOOTSTRAP_USER_ID,
  constantTimeEqual,
  createTokenAuthenticator,
  generateToken,
} from "./auth.ts";
import {
  ConfigError,
  canonicalOrigin,
  checkMemoryUrl,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_VAULT_KEY_FILE,
  effectiveAllowedOrigins,
  hubPublicOrigin,
  isLoopbackHost,
  loadConfig,
  validateConfig,
} from "./config.ts";
import { createLogger } from "./log.ts";
import { startHub } from "./server.ts";
import { TEST_DEVICE, TEST_TOKEN, testConfig } from "./testing.ts";

describe("config: defaults", () => {
  test("binds loopback only, on 8080, and generates a token", () => {
    const config = loadConfig({});
    expect(config.host).toBe(DEFAULT_HOST);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.tlsTerminatedUpstream).toBe(false);
    expect(config.allowedOrigins).toBeUndefined();
    expect(config.logLevel).toBe("info");
    expect(config.tokenSource).toBe("generated");
    expect(config.token.length).toBeGreaterThanOrEqual(43);
    expect(config.dataDir).toBe(resolve("data"));
    expect(config.uiDir).toMatch(/packages[/\\]ui[/\\]dist$/);
    expect(config.ws.authTimeoutMs).toBe(10_000);
    expect(config.ws.maxInvalidFrames).toBe(3);
  });

  test("DF-16: the Hub runs its own device unless BOKY_HUB_NODE is off; anything else is refused", () => {
    expect(loadConfig({}).hubNode).toBe(true);
    expect(loadConfig({ BOKY_HUB_NODE: "on" }).hubNode).toBe(true);
    expect(loadConfig({ BOKY_HUB_NODE: "off" }).hubNode).toBe(false);
    expect(() => loadConfig({ BOKY_HUB_NODE: "no" })).toThrow(ConfigError);
  });

  test("a generated token is different every time", () => {
    expect(loadConfig({}).token).not.toBe(loadConfig({}).token);
  });

  test("reads every variable, and treats empty ones as unset", () => {
    const config = loadConfig({
      BOKY_HOST: "localhost",
      BOKY_PORT: "9001",
      BOKY_DATA_DIR: "/tmp/boky-data",
      BOKY_UI_DIR: "/tmp/boky-ui",
      BOKY_ALLOWED_ORIGINS:
        "https://Hub.Example.com:443, http://localhost:5173/ ,",
      BOKY_TOKEN: "an-operator-chosen-token",
      BOKY_TLS_TERMINATED_UPSTREAM: "true",
      BOKY_LOG_LEVEL: "debug",
    });
    expect(config).toMatchObject({
      host: "localhost",
      port: 9001,
      // Resolved the way the config resolves it, so this asserts the variable was honoured
      // rather than that the test runs on a POSIX filesystem. (Windows: `D:\tmp\boky-data`.)
      dataDir: resolve("/tmp/boky-data"),
      uiDir: resolve("/tmp/boky-ui"),
      allowedOrigins: ["https://hub.example.com", "http://localhost:5173"],
      token: "an-operator-chosen-token",
      tokenSource: "env",
      tlsTerminatedUpstream: true,
      logLevel: "debug",
    });

    const empty = loadConfig({
      BOKY_HOST: "",
      BOKY_PORT: "  ",
      BOKY_TOKEN: "",
      BOKY_ALLOWED_ORIGINS: "",
    });
    expect(empty.host).toBe(DEFAULT_HOST);
    expect(empty.port).toBe(DEFAULT_PORT);
    expect(empty.tokenSource).toBe("generated");
    expect(empty.allowedOrigins).toBeUndefined();
  });

  test("bad values are refused by variable name", () => {
    const cases: [Record<string, string>, string][] = [
      [{ BOKY_PORT: "abc" }, "BOKY_PORT"],
      [{ BOKY_PORT: "-1" }, "BOKY_PORT"],
      [{ BOKY_PORT: "65536" }, "BOKY_PORT"],
      [{ BOKY_PORT: "80.5" }, "BOKY_PORT"],
      [{ BOKY_PORT: "0x50" }, "BOKY_PORT"],
      [{ BOKY_HOST: "http://localhost" }, "BOKY_HOST"],
      [{ BOKY_HOST: "a b" }, "BOKY_HOST"],
      [{ BOKY_HOST: "host/path" }, "BOKY_HOST"],
      [{ BOKY_LOG_LEVEL: "verbose" }, "BOKY_LOG_LEVEL"],
      [{ BOKY_TLS_TERMINATED_UPSTREAM: "yes" }, "BOKY_TLS_TERMINATED_UPSTREAM"],
    ];
    for (const [env, name] of cases) {
      expect(() => loadConfig(env), JSON.stringify(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow(name);
    }
  });

  test("port 0 (pick a free one) is allowed", () => {
    expect(loadConfig({ BOKY_PORT: "0" }).port).toBe(0);
  });

  test("the session token budget is off unless set, and a budget of 0 is refused rather than read as off (DA-06)", () => {
    expect(loadConfig({}).sessionTokenBudget).toBeUndefined();
    expect(
      loadConfig({ BOKY_SESSION_TOKEN_BUDGET: "5000" }).sessionTokenBudget,
    ).toBe(5000);
    for (const bad of ["0", "-1", "1.5", "lots"]) {
      expect(() => loadConfig({ BOKY_SESSION_TOKEN_BUDGET: bad }), bad).toThrow(
        ConfigError,
      );
    }
  });

  test("secret_http_request reaches public hosts only unless the operator lists ranges, and a bad range stops startup (H-62, INV-19)", () => {
    expect(loadConfig({}).httpRequestAllow).toBeUndefined();
    expect(
      loadConfig({ BOKY_HTTP_REQUEST_ALLOW: " 192.168.1.0/24, 127.0.0.1 " })
        .httpRequestAllow,
    ).toEqual(["192.168.1.0/24", "127.0.0.1"]);
    for (const bad of ["router.lan", "10.0.0.0/33", "10.0.0.0/x"]) {
      expect(() => loadConfig({ BOKY_HTTP_REQUEST_ALLOW: bad }), bad).toThrow(
        ConfigError,
      );
    }
  });

  test("model prices are off unless set, read from JSON, and bad input is refused naming the field (DA-07)", () => {
    expect(loadConfig({}).modelPrices).toBeUndefined();
    const prices = loadConfig({
      BOKY_MODEL_PRICES: JSON.stringify({
        "gpt-x": { input: 3, output: 15, cachedInput: 0.3 },
      }),
    }).modelPrices;
    expect(prices?.["gpt-x"]).toEqual({
      input: 3,
      output: 15,
      cachedInput: 0.3,
    });
    for (const bad of [
      "{not json",
      JSON.stringify({ m: { input: -1, output: 1 } }),
      JSON.stringify({ m: { input: 1 } }),
    ]) {
      expect(() => loadConfig({ BOKY_MODEL_PRICES: bad }), bad).toThrow(
        ConfigError,
      );
      expect(() => loadConfig({ BOKY_MODEL_PRICES: bad }), bad).toThrow(
        "BOKY_MODEL_PRICES",
      );
    }
  });
});

describe("config: the bootstrap token", () => {
  test("a short token is refused, and the message never shows it", () => {
    const secret = "short-secret";
    try {
      loadConfig({ BOKY_TOKEN: secret });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain("BOKY_TOKEN");
      expect((err as Error).message).not.toContain(secret);
    }
  });

  test("a token over the protocol's limit is refused", () => {
    expect(() => loadConfig({ BOKY_TOKEN: "x".repeat(5000) })).toThrow(
      ConfigError,
    );
  });

  test("validateConfig catches a weak token in a hand-built config", () => {
    expect(() => validateConfig({ ...loadConfig({}), token: "weak" })).toThrow(
      ConfigError,
    );
  });
});

describe("config: the vault master key (H-15)", () => {
  // 32 bytes, base64: what `openssl rand -base64 32` prints.
  const KEY = Buffer.alloc(32, 7).toString("base64");

  test("by default, looks for the conventional Docker secret without requiring it, and has no env key", () => {
    expect(loadConfig({}).vault).toEqual({
      secretFile: resolve(DEFAULT_VAULT_KEY_FILE),
      secretFileRequired: false,
      envSecret: undefined,
    });
    expect(DEFAULT_VAULT_KEY_FILE).toBe("/run/secrets/boky_vault_key");
  });

  test("the previous key can come from a file instead, but not from both at once", () => {
    expect(
      loadConfig({ BOKY_VAULT_KEY_PREVIOUS_FILE: "/run/secrets/old" }).vault
        .previousSecretFile,
    ).toBe(resolve("/run/secrets/old"));
    expect(() =>
      loadConfig({
        BOKY_VAULT_KEY_PREVIOUS: KEY,
        BOKY_VAULT_KEY_PREVIOUS_FILE: "/run/secrets/old",
      }),
    ).toThrow(ConfigError);
  });

  test("naming a secret file makes it required; a base64 or base64url key is accepted", () => {
    const config = loadConfig({
      BOKY_VAULT_KEY_FILE: "/run/secrets/other",
      BOKY_VAULT_KEY: KEY,
    });
    expect(config.vault).toEqual({
      secretFile: resolve("/run/secrets/other"),
      secretFileRequired: true,
      envSecret: KEY,
    });
    const url = Buffer.alloc(32, 0xfb).toString("base64url");
    expect(loadConfig({ BOKY_VAULT_KEY: url }).vault.envSecret).toBe(url);
  });

  test("a key that isn't 32 bytes of base64 is refused by name, never echoed", () => {
    for (const bad of [
      "a-passphrase-not-a-key",
      Buffer.alloc(16, 1).toString("base64"),
      Buffer.alloc(33, 1).toString("base64"),
      `${KEY.slice(0, -2)}!=`,
    ]) {
      try {
        loadConfig({ BOKY_VAULT_KEY: bad });
        throw new Error("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as Error).message).toContain("BOKY_VAULT_KEY");
        expect((err as Error).message).not.toContain(bad);
      }
    }
  });

  test("only the canonical spelling of a key is accepted, so redaction knows every spelling", () => {
    // 0xfb 0xef 0xbe encodes as "++++" and 0xff 0xff 0xff as "////", so this key's base64
    // uses both of the characters base64url replaces.
    const bytes = Buffer.from([
      0xfb,
      0xef,
      0xbe,
      0xff,
      0xff,
      0xff,
      ...Array(26).fill(7),
    ]);
    const std = bytes.toString("base64");
    const url = bytes.toString("base64url");
    for (const ok of [std, std.slice(0, -1), url, `${url}=`]) {
      expect(loadConfig({ BOKY_VAULT_KEY: ok }).vault.envSecret).toBe(ok);
    }
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = alphabet.indexOf(std.at(-2) ?? "A");
    const nonCanonical = [
      // The last character's two unused bits set: decodes to the same bytes.
      `${std.slice(0, -2)}${alphabet[last ^ 1]}=`,
      `${std.slice(0, -2)}${alphabet[last ^ 3]}=`,
      // Both alphabets in one key: decodes to the same bytes too.
      std.replace("/", "_"),
      url.replace("-", "+"),
    ];
    for (const bad of nonCanonical) {
      expect(Buffer.from(bad, "base64").equals(bytes)).toBe(true);
      try {
        loadConfig({ BOKY_VAULT_KEY: bad });
        throw new Error("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as Error).message).toContain("BOKY_VAULT_KEY");
        expect((err as Error).message).not.toContain(bad.slice(0, 16));
      }
    }
  });
});

describe("config: loopback by default, remote bind needs an explicit opt-in", () => {
  const loopback = [
    "127.0.0.1",
    "127.1.2.3",
    "localhost",
    "LOCALHOST",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "::ffff:127.0.0.1",
  ];
  const remote = [
    "0.0.0.0",
    "::",
    "[::]",
    "192.168.1.10",
    "10.0.0.5",
    "8.8.8.8",
    "128.0.0.1",
    "hub.example.com",
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    "::ffff:192.168.0.1",
    "fe80::1",
    "",
  ];

  test.each(loopback)("%s counts as loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
    expect(() => loadConfig({ BOKY_HOST: host })).not.toThrow();
  });

  test.each(remote.filter(Boolean))(
    "%s is refused without the opt-in",
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
      expect(() => loadConfig({ BOKY_HOST: host })).toThrow(ConfigError);
      try {
        loadConfig({ BOKY_HOST: host });
      } catch (err) {
        // The error explains what to do instead.
        expect((err as Error).message).toContain(
          "BOKY_TLS_TERMINATED_UPSTREAM",
        );
        expect((err as Error).message).toContain("TLS");
      }
    },
  );

  test.each(["1", "true"])(
    "BOKY_TLS_TERMINATED_UPSTREAM=%s allows a remote bind",
    (flag) => {
      const config = loadConfig({
        BOKY_HOST: "0.0.0.0",
        BOKY_TLS_TERMINATED_UPSTREAM: flag,
      });
      expect(config.host).toBe("0.0.0.0");
      expect(config.tlsTerminatedUpstream).toBe(true);
    },
  );

  test.each(["0", "false"])(
    "BOKY_TLS_TERMINATED_UPSTREAM=%s does not",
    (flag) => {
      expect(() =>
        loadConfig({
          BOKY_HOST: "0.0.0.0",
          BOKY_TLS_TERMINATED_UPSTREAM: flag,
        }),
      ).toThrow(ConfigError);
    },
  );

  test("startHub applies the same guard to a config built in code", async () => {
    await expect(
      startHub({ ...testConfig(), host: "0.0.0.0" }),
    ).rejects.toThrow(ConfigError);
  });
});

describe("config: origins", () => {
  test("canonicalOrigin accepts only scheme://host[:port]", () => {
    expect(canonicalOrigin("https://Hub.Example.com")).toBe(
      "https://hub.example.com",
    );
    expect(canonicalOrigin("https://hub.example.com:443")).toBe(
      "https://hub.example.com",
    );
    expect(canonicalOrigin("http://localhost:5173/")).toBe(
      "http://localhost:5173",
    );
    expect(canonicalOrigin("http://[::1]:8080")).toBe("http://[::1]:8080");
    for (const bad of [
      "*",
      "null",
      "",
      "hub.example.com",
      "//hub.example.com",
      "ftp://hub.example.com",
      "file:///tmp",
      "https://hub.example.com/path",
      "https://hub.example.com?x=1",
      "https://hub.example.com#frag",
      "https://user:pw@hub.example.com",
      "https://hub.example.com//",
    ]) {
      expect(canonicalOrigin(bad), bad).toBeNull();
    }
  });

  test("a wildcard or malformed list is refused", () => {
    for (const list of [
      "*",
      "https://ok.example,*",
      "null",
      "https://hub.example.com/app",
      "hub.example.com",
    ]) {
      expect(() => loadConfig({ BOKY_ALLOWED_ORIGINS: list }), list).toThrow(
        ConfigError,
      );
    }
  });

  test("the default origins are the hub's own on loopback, and none beyond it", () => {
    const local = loadConfig({});
    expect([...effectiveAllowedOrigins(local, 8123)].sort()).toEqual([
      "http://127.0.0.1:8123",
      "http://[::1]:8123",
      "http://localhost:8123",
    ]);
    const remote = loadConfig({
      BOKY_HOST: "0.0.0.0",
      BOKY_TLS_TERMINATED_UPSTREAM: "1",
    });
    expect(effectiveAllowedOrigins(remote, 8123).size).toBe(0);
    const explicit = loadConfig({
      BOKY_ALLOWED_ORIGINS: "https://hub.example.com",
    });
    expect([...effectiveAllowedOrigins(explicit, 8123)]).toEqual([
      "https://hub.example.com",
    ]);
  });

  // CN-01b: an OAuth redirect comes back to this origin, so it must be an address a
  // browser can actually reach: https, or plain http only on loopback.
  test("the public origin for an MCP sign-in is the first allowed origin or loopback", () => {
    expect(
      hubPublicOrigin(
        loadConfig({ BOKY_ALLOWED_ORIGINS: "https://hub.example.com" }),
      ),
    ).toBe("https://hub.example.com");
    expect(
      hubPublicOrigin(
        loadConfig({
          BOKY_ALLOWED_ORIGINS:
            "https://hub.example.com,https://other.example.com",
        }),
      ),
    ).toBe("https://hub.example.com");
    expect(
      hubPublicOrigin(
        loadConfig({ BOKY_ALLOWED_ORIGINS: "http://127.0.0.1:8123" }),
      ),
    ).toBe("http://127.0.0.1:8123");
    // Beyond loopback with nothing configured, a sign-in has nowhere to come back to.
    expect(
      hubPublicOrigin(
        loadConfig({
          BOKY_HOST: "0.0.0.0",
          BOKY_TLS_TERMINATED_UPSTREAM: "1",
        }),
      ),
    ).toBeUndefined();
    // A plain-http address off loopback can't be an OAuth redirect.
    expect(
      hubPublicOrigin({
        host: "127.0.0.1",
        port: 8080,
        allowedOrigins: ["http://192.168.1.5:8080"],
      }),
    ).toBeUndefined();
    // A loopback Hub's own name.
    expect(
      hubPublicOrigin({
        host: "127.0.0.1",
        port: 8123,
        allowedOrigins: undefined,
      }),
    ).toBe("http://localhost:8123");
  });
});

describe("config: limits can be tightened but never loosened", () => {
  const base = loadConfig({});
  const loosen: [string, Parameters<typeof validateConfig>[0]][] = [
    [
      "auth timeout over 10 s",
      { ...base, ws: { ...base.ws, authTimeoutMs: 10_001 } },
    ],
    ["no auth timeout", { ...base, ws: { ...base.ws, authTimeoutMs: 0 } }],
    ["too many strikes", { ...base, ws: { ...base.ws, maxInvalidFrames: 11 } }],
    ["no strikes", { ...base, ws: { ...base.ws, maxInvalidFrames: 0 } }],
    [
      "unbounded pre-auth frames",
      { ...base, ws: { ...base.ws, maxPreAuthFrames: 10_000 } },
    ],
    [
      "unbounded in-flight",
      { ...base, ws: { ...base.ws, maxInflightRequests: 100_000 } },
    ],
    ["huge request bodies", { ...base, maxBodyBytes: 2 ** 31 }],
    [
      "a fractional value",
      { ...base, ws: { ...base.ws, heartbeatMs: 1000.5 } },
    ],
  ];
  test.each(loosen)("%s", (_name, config) => {
    expect(() => validateConfig(config)).toThrow(ConfigError);
  });
});

describe("auth: the bootstrap token authenticator", () => {
  const ctx = { nonce: "n".repeat(32), remoteAddress: "127.0.0.1" };

  test("accepts the token as a client and returns the bootstrap owner", async () => {
    const auth = createTokenAuthenticator({ token: TEST_TOKEN });
    const id = await auth.authenticate("client", TEST_TOKEN, ctx);
    expect(id?.role).toBe("client");
    expect(id?.userId).toBe(BOOTSTRAP_USER_ID);
    if (id?.role === "client") expect(id.user.role).toBe("owner");
  });

  test("refuses anything else", async () => {
    const auth = createTokenAuthenticator({ token: TEST_TOKEN });
    for (const wrong of [
      "",
      "x",
      TEST_TOKEN.slice(1),
      `${TEST_TOKEN}!`,
      TEST_TOKEN.toUpperCase(),
      "\0",
    ]) {
      expect(await auth.authenticate("client", wrong, ctx)).toBeNull();
      expect(
        await auth.authenticate("node", wrong, { ...ctx, device: TEST_DEVICE }),
      ).toBeNull();
    }
  });

  test("a node needs to have said who it is; its device id is stable and per-host", async () => {
    const auth = createTokenAuthenticator({ token: TEST_TOKEN });
    expect(await auth.authenticate("node", TEST_TOKEN, ctx)).toBeNull();
    const a = await auth.authenticate("node", TEST_TOKEN, {
      ...ctx,
      device: TEST_DEVICE,
    });
    const again = await auth.authenticate("node", TEST_TOKEN, {
      ...ctx,
      device: { ...TEST_DEVICE, nodeVersion: "9.9.9" },
    });
    const other = await auth.authenticate("node", TEST_TOKEN, {
      ...ctx,
      device: { ...TEST_DEVICE, hostname: "elsewhere" },
    });
    if (a?.role !== "node" || again?.role !== "node" || other?.role !== "node")
      throw new Error("expected nodes");
    expect(a.deviceId).toMatch(/^dev_[0-9a-f]{32}$/);
    expect(again.deviceId).toBe(a.deviceId);
    expect(other.deviceId).not.toBe(a.deviceId);
    expect(a.deviceName).toBe("test-vm");
  });

  test("a disabled user can't authenticate", async () => {
    const auth = createTokenAuthenticator({
      token: TEST_TOKEN,
      user: {
        id: UserId.parse("usr_disabled001"),
        displayName: "Gone",
        role: "member",
        createdAt: 1,
        disabled: true,
      },
    });
    expect(await auth.authenticate("client", TEST_TOKEN, ctx)).toBeNull();
  });

  test("constantTimeEqual compares by value for any lengths", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("", "a")).toBe(false);
  });

  test("generated tokens are long and unique", () => {
    const tokens = new Set(Array.from({ length: 50 }, generateToken));
    expect(tokens.size).toBe(50);
    for (const t of tokens) expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("log: tokens never reach the log", () => {
  const capture = () => {
    const lines: string[] = [];
    const log = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    return { lines, log };
  };

  test("fields that look secret are replaced, at any depth", () => {
    const { lines, log } = capture();
    log.info("auth", {
      token: "abc12345",
      Authorization: "Bearer abc12345",
      nested: { password: "hunter2hunter2", cookie: "sid=1", fine: "ok" },
      list: [{ apiKey: "k" }],
    });
    const entry = JSON.parse(lines[0] as string);
    expect(entry.token).toBe("[redacted]");
    expect(entry.Authorization).toBe("[redacted]");
    expect(entry.nested).toEqual({
      password: "[redacted]",
      cookie: "[redacted]",
      fine: "ok",
    });
    expect(entry.list).toEqual([{ apiKey: "[redacted]" }]);
  });

  test("a registered secret is scrubbed from messages, fields and error messages", () => {
    const { lines, log } = capture();
    const secret = "s3cret-value-123456";
    log.addSecret(secret);
    log.info(`got ${secret} here`, {
      detail: `x${secret}y`,
      deep: { a: [secret] },
    });
    log.error("failed", { err: new Error(`bad token ${secret}`) });
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).toContain("[redacted]");
  });

  test("a secret that was never registered is not magically known (so register the token)", () => {
    const { lines, log } = capture();
    log.info("plain", { value: "abcdefghij" });
    expect(lines[0]).toContain("abcdefghij");
  });

  test("startHub registers the bootstrap token with the logger", async () => {
    const { lines, log } = capture();
    const hub = await startHub(testConfig(), { logger: log });
    try {
      log.warn(`oops the token is ${TEST_TOKEN}`, { more: TEST_TOKEN });
      expect(lines.join("\n")).not.toContain(TEST_TOKEN);
    } finally {
      await hub.stop();
    }
  });

  test("log injection: a hostile string stays inside one JSON line", () => {
    const { lines, log } = capture();
    log.warn('rejected origin\n{"level":"error","msg":"forged"}', {
      origin: "a\r\nb c",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0] as string).level).toBe("warn");
  });

  test("a secret that JSON escaping would rewrite is redacted too", () => {
    const { lines, log } = capture();
    const secrets = [
      'quote"and\\backslash-1234567890',
      "new\nline-secret-1234567890",
      "tab\tsecret-1234567890",
    ];
    for (const secret of secrets) {
      log.addSecret(secret);
      log.warn(`offered ${secret} here`, {
        detail: `x${secret}y`,
        deep: { list: [secret] },
      });
      log.error("failed", { err: new Error(`bad ${secret}`) });
    }
    const text = lines.join("\n");
    for (const secret of secrets) {
      // Neither verbatim nor in the escaped form the serializer would produce.
      expect(text).not.toContain(secret);
      expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
    }
    expect(text).toContain("[redacted]");
  });

  test("a secret longer than the field cap is redacted, not truncated into the log", () => {
    const { lines, log } = capture();
    const secret = `x${"z".repeat(600)}`;
    log.addSecret(secret);
    log.info(`prefix ${secret} suffix`, { detail: `a${secret}b` });
    const text = lines.join("\n");
    // Scrubbing after truncation would leave 500 readable characters of it behind.
    expect(text).not.toContain("z".repeat(100));
    expect(text).toContain("prefix [redacted] suffix");
    expect(text).toContain("a[redacted]b");
  });

  test("a secret in a field name is redacted, escaped or not", () => {
    const { lines, log } = capture();
    const secret = 'key"secret\\-1234567890';
    log.addSecret(secret);
    // A key is serialized with the same escaping a value gets, so the finished-line scrub
    // alone would miss the escaped form; `sanitize` and `emit` scrub it where it is written.
    log.warn("key case", { [`pre${secret}post`]: 1 });
    log.warn("nested key case", { outer: { [`a${secret}b`]: 2 } });
    const text = lines.join("\n");
    expect(text).not.toContain(secret);
    expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(text).toContain("[redacted]");
  });

  test("errors are logged as name and message, without a stack", () => {
    const { lines, log } = capture();
    log.error("boom", { err: new TypeError("nope") });
    const entry = JSON.parse(lines[0] as string);
    expect(entry.err).toEqual({ name: "TypeError", message: "nope" });
  });

  test("levels filter, and a failing sink never throws", () => {
    const lines: string[] = [];
    const quiet = createLogger({ level: "warn", sink: (l) => lines.push(l) });
    quiet.debug("d");
    quiet.info("i");
    quiet.warn("w");
    quiet.error("e");
    expect(lines).toHaveLength(2);
    const broken = createLogger({
      sink: () => {
        throw new Error("disk full");
      },
    });
    expect(() => broken.info("x")).not.toThrow();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      createLogger({ sink: () => {} }).info("c", { circular }),
    ).not.toThrow();
  });
});

describe("main.ts (the CLI)", () => {
  const main = resolve(import.meta.dir, "main.ts");
  // main.ts assembles the whole Hub (I-01), database and vault key included: never in the
  // checkout.
  const dataDir = mkdtempSync(join(tmpdir(), "hub-main-"));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  function env(extra: Record<string, string>): Record<string, string> {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("BOKY_")) clean[k] = v;
    }
    return { ...clean, BOKY_PORT: "0", BOKY_DATA_DIR: dataDir, ...extra };
  }

  async function run(extra: Record<string, string>) {
    const proc = Bun.spawn([process.execPath, "run", main], {
      env: env(extra),
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    let stderr = "";
    let port = 0;
    while (!port) {
      const { value, done } = await reader.read();
      if (done) break;
      stderr += decoder.decode(value);
      const match = stderr.match(/"msg":"hub listening"[^\n]*?"port":(\d+)/);
      if (match) port = Number(match[1]);
    }
    return { proc, reader, decoder, port, stderr: () => stderr };
  }

  test("prints a generated token once on stdout, never in the log, and shuts down on SIGTERM", async () => {
    const { proc, reader, decoder, port, stderr } = await run({
      BOKY_LOG_LEVEL: "debug",
    });
    expect(port).toBeGreaterThan(0);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    proc.kill("SIGTERM");
    // Windows has no SIGTERM: `kill` terminates the process rather than asking it to stop, so a
    // graceful exit is not observable there and is not a property this test can hold on every
    // platform. The token assertions below still run everywhere.
    if (process.platform === "win32") {
      await proc.exited;
    } else {
      expect(await proc.exited).toBe(0);
    }
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      void decoder.decode(value);
    }
    const out = await new Response(proc.stdout).text();
    const token = out.match(/^ {2}(\S{43})$/m)?.[1];
    expect(token).toBeDefined();
    expect(out.split(token as string)).toHaveLength(2); // exactly once
    expect(stderr()).not.toContain(token as string);
  });

  test("a token from the environment is not printed anywhere", async () => {
    const token = "an-operator-chosen-token";
    const { proc, port, stderr } = await run({
      BOKY_TOKEN: token,
      BOKY_LOG_LEVEL: "debug",
    });
    expect(port).toBeGreaterThan(0);
    proc.kill("SIGTERM");
    await proc.exited;
    const out = await new Response(proc.stdout).text();
    expect(out).not.toContain(token);
    expect(stderr()).not.toContain(token);
  });

  test("an unsafe bind exits with a clear message and starts nothing", async () => {
    const proc = Bun.spawn([process.execPath, "run", main], {
      env: env({ BOKY_HOST: "0.0.0.0" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(2);
    const err = await new Response(proc.stderr).text();
    expect(err).toContain("refusing to bind 0.0.0.0");
    expect(err).toContain("BOKY_TLS_TERMINATED_UPSTREAM");
    expect(await new Response(proc.stdout).text()).toBe("");
  });
});

test("a data directory inside the served UI directory is refused (SEC-G1 G1-T6)", () => {
  const base = loadConfig({ BOKY_TOKEN: "a".repeat(32) });
  expect(() =>
    validateConfig({ ...base, uiDir: "/app/ui", dataDir: "/app/ui/data" }),
  ).toThrow(/must not be inside/);
  expect(() =>
    validateConfig({ ...base, uiDir: "/app/ui", dataDir: "/app/ui" }),
  ).toThrow(/must not be inside/);
  expect(() =>
    validateConfig({ ...base, uiDir: "/app/ui", dataDir: "/app/ui-data" }),
  ).not.toThrow();
});

describe("config: subscription sign-in (H-17)", () => {
  test("none is offered by default: no client id, nothing turned off", () => {
    expect(loadConfig({}).subscriptions).toEqual({
      disabled: [],
      clientIds: {},
    });
  });

  test("a client id makes Grok sign-in available; the kill switch lists what is off", () => {
    const config = loadConfig({
      BOKY_XAI_CLIENT_ID: "b1a00492-073a-47ea-816f-4c329264a828",
      BOKY_SUBSCRIPTIONS_OFF: " xai , ",
    });
    expect(config.subscriptions).toEqual({
      disabled: ["xai"],
      clientIds: { xai: "b1a00492-073a-47ea-816f-4c329264a828" },
    });
  });

  test("an unknown subscription in the kill switch is refused, not silently ignored", () => {
    // A typo would otherwise leave the switch off while the operator thinks it is on.
    expect(() => loadConfig({ BOKY_SUBSCRIPTIONS_OFF: "xai,grok" })).toThrow(
      /BOKY_SUBSCRIPTIONS_OFF/,
    );
  });

  test("a client id with spaces or control characters is refused", () => {
    expect(() => loadConfig({ BOKY_XAI_CLIENT_ID: "a b" })).toThrow(
      /BOKY_XAI_CLIENT_ID/,
    );
  });
});

describe("config: push notifications (H-31)", () => {
  test("defaults to a local mailto contact for the VAPID sub claim", () => {
    expect(loadConfig({}).push).toEqual({ subject: "mailto:admin@localhost" });
  });

  test("accepts a mailto: or https: subject, and refuses anything else by name", () => {
    expect(
      loadConfig({ BOKY_PUSH_SUBJECT: "https://example.com/contact" }).push
        .subject,
    ).toBe("https://example.com/contact");
    expect(
      loadConfig({ BOKY_PUSH_SUBJECT: "mailto:me@example.com" }).push,
    ).toEqual({ subject: "mailto:me@example.com" });
    for (const bad of [
      "not a uri",
      "mailto:nobody",
      "ftp://example.com/x",
      "mailto:a@b\u0001",
    ]) {
      expect(() => loadConfig({ BOKY_PUSH_SUBJECT: bad }), bad).toThrow(
        /BOKY_PUSH_SUBJECT/,
      );
    }
  });

  test("a subject over the length cap is refused", () => {
    expect(() =>
      loadConfig({
        BOKY_PUSH_SUBJECT: `mailto:${"a".repeat(600)}@example.com`,
      }),
    ).toThrow(/BOKY_PUSH_SUBJECT/);
  });
});

describe("config: long-term recall (M-04)", () => {
  test("the bundled Mnemosyne by default (OB-20); a Hindsight URL picks Hindsight; none turns it off", () => {
    expect(loadConfig({}).memory).toEqual({ provider: "mnemosyne" });
    expect(
      loadConfig({ BOKY_MNEMOSYNE_BIN: "/usr/local/bin/mnemosyne" }).memory,
    ).toEqual({ provider: "mnemosyne", bin: "/usr/local/bin/mnemosyne" });
    expect(loadConfig({ BOKY_MEMORY_PROVIDER: "none" }).memory).toBeUndefined();
    // A relative binary would resolve against whatever directory the Hub started in.
    expect(() => loadConfig({ BOKY_MNEMOSYNE_BIN: "mnemosyne" })).toThrow(
      /BOKY_MNEMOSYNE_BIN/,
    );
    expect(
      loadConfig({
        BOKY_HINDSIGHT_URL: "http://hindsight:8888",
        BOKY_HINDSIGHT_API_KEY: "hs-secret-key-value",
      }).memory,
    ).toEqual({
      provider: "hindsight",
      url: "http://hindsight:8888",
      apiKey: "hs-secret-key-value",
      llmProvider: "openai",
      llmModel: "gpt-5-mini",
    });
    expect(
      loadConfig({ BOKY_HINDSIGHT_URL: "http://127.0.0.1:8888" }).memory,
    ).toEqual({
      provider: "hindsight",
      url: "http://127.0.0.1:8888",
      llmProvider: "openai",
      llmModel: "gpt-5-mini",
    });
    expect(
      loadConfig({
        BOKY_HINDSIGHT_URL: "http://hindsight:8888",
        BOKY_MEMORY_PROVIDER: "none",
      }).memory,
    ).toBeUndefined();
  });

  test("a Hindsight beyond loopback without an API key is refused: anyone who reaches it could read every bank", () => {
    for (const url of [
      "http://hindsight:8888",
      "http://10.0.0.5:8888",
      "https://api.hindsight.example",
    ]) {
      expect(() => loadConfig({ BOKY_HINDSIGHT_URL: url })).toThrow(
        /BOKY_HINDSIGHT_API_KEY/,
      );
      // The compose file passes an empty key through when none is set: still no key.
      expect(() =>
        loadConfig({ BOKY_HINDSIGHT_URL: url, BOKY_HINDSIGHT_API_KEY: "" }),
      ).toThrow(/BOKY_HINDSIGHT_API_KEY/);
    }
  });

  test("plain http to a dotted host name is refused whatever its spelling suggests", () => {
    for (const url of [
      "http://10.0.0.1.nip.io",
      "http://192.168.evil.com",
      "http://172.16.attacker.net",
    ]) {
      expect(checkMemoryUrl(url)).not.toBeNull();
    }
    for (const url of [
      "http://hindsight:8888",
      "http://10.0.0.1:8888",
      "http://[fd00::1]:8888",
      "https://hindsight.example",
    ]) {
      expect(checkMemoryUrl(url)).toBeNull();
    }
  });

  test("hindsight without a URL, or plain http to a public host, is refused; the key is never echoed", () => {
    expect(() => loadConfig({ BOKY_MEMORY_PROVIDER: "hindsight" })).toThrow(
      /BOKY_HINDSIGHT_URL/,
    );
    let message = "";
    try {
      loadConfig({
        BOKY_HINDSIGHT_URL: "http://hindsight.example.com",
        BOKY_HINDSIGHT_API_KEY: "hs-secret-key-value",
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("BOKY_HINDSIGHT_URL");
    expect(message).not.toContain("hs-secret-key-value");
  });

  test("the local SQLite provider needs no URL, key or extra service (M-05)", () => {
    expect(loadConfig({ BOKY_MEMORY_PROVIDER: "sqlite" }).memory).toEqual({
      provider: "sqlite",
    });
    // A leftover Hindsight URL does not turn the local provider into a service call.
    expect(
      loadConfig({
        BOKY_MEMORY_PROVIDER: "sqlite",
        BOKY_HINDSIGHT_URL: "http://hindsight:8888",
      }).memory,
    ).toEqual({ provider: "sqlite" });
  });

  test("an unknown provider is refused rather than silently turning recall off", () => {
    expect(() => loadConfig({ BOKY_MEMORY_PROVIDER: "mem0" })).toThrow(
      /BOKY_MEMORY_PROVIDER/,
    );
  });

  test("the extraction model is the operator's choice, carried as set, reasoning models included (M-06)", () => {
    const memory = (model: string) =>
      loadConfig({
        BOKY_HINDSIGHT_URL: "http://127.0.0.1:8888",
        HINDSIGHT_LLM_PROVIDER: "ollama",
        HINDSIGHT_LLM_MODEL: model,
      }).memory;
    // Any model is accepted, a reasoning one included: M-06 refuses nothing.
    for (const model of [
      "gpt-5-mini",
      "o3",
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5@20251001",
      "meta-llama/Llama-3.1-8B",
      "llama3:8b",
      "deepseek-r1",
    ]) {
      expect(memory(model)).toMatchObject({
        provider: "hindsight",
        llmProvider: "ollama",
        llmModel: model,
      });
    }
  });

  test("a malformed extraction model is refused, and the value is never echoed (M-06)", () => {
    for (const model of ["two words", "line\nbreak", "x".repeat(200)]) {
      let message = "";
      try {
        loadConfig({
          BOKY_HINDSIGHT_URL: "http://127.0.0.1:8888",
          HINDSIGHT_LLM_MODEL: model,
        });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("HINDSIGHT_LLM_MODEL");
      expect(message).not.toContain(model);
    }
  });

  test("the local provider ignores the Hindsight extraction model, even a malformed one (M-06)", () => {
    expect(
      loadConfig({
        BOKY_MEMORY_PROVIDER: "sqlite",
        HINDSIGHT_LLM_PROVIDER: "ollama",
        HINDSIGHT_LLM_MODEL: "o3",
      }).memory,
    ).toEqual({ provider: "sqlite" });
    // An unused setting, however malformed, can't stop the Hub from starting (review finding 3).
    for (const env of [
      { BOKY_MEMORY_PROVIDER: "sqlite", HINDSIGHT_LLM_MODEL: "my model" },
      { BOKY_MEMORY_PROVIDER: "none", HINDSIGHT_LLM_MODEL: "my model" },
    ]) {
      expect(loadConfig(env).memory?.provider).not.toBe("hindsight");
    }
    expect(loadConfig({ BOKY_MEMORY_PROVIDER: "none" }).memory).toBeUndefined();
  });
});

test("BOKY_OPENBAO_ADDR is judged on its parsed host: a lookalike or userinfo can't pass as localhost (H-19 review L2)", () => {
  const load = (addr: string) => () =>
    loadConfig({
      BOKY_OPENBAO_ADDR: addr,
      BOKY_OPENBAO_TOKEN_FILE: "/run/secrets/bao",
    });
  for (const addr of [
    "http://localhost@evil.example:8200",
    "http://localhost.evil.example",
    "http://127.0.0.1.evil.example",
    "https://user:pw@bao.example",
    "https://bao.example:8200/?token=secret",
    "https://bao.example:8200/#frag",
    "https://bao.example:8200?",
  ]) {
    expect(load(addr)).toThrow(ConfigError);
  }
  for (const addr of [
    "https://bao.example:8200",
    "http://localhost:8200",
    "http://127.0.0.1:8200",
    "http://[::1]:8200",
  ]) {
    expect(load(addr)().externalSecrets?.openbao?.addr).toBe(addr);
  }
});

describe("config: secrets kept outside the Hub (H-19 follow-up)", () => {
  test("only BOKY_SECRET_* variables reach the secret store from the environment", () => {
    const config = loadConfig({
      BOKY_SECRETS_FILE: "/run/secrets.env",
      BOKY_TOKEN: "a-hub-token-0123456789abcdef0123456789",
      BOKY_VAULT_KEY: Buffer.alloc(32, 1).toString("base64"),
      PATH: "/usr/bin",
      AWS_SECRET_ACCESS_KEY: "aws-0123456789",
      BOKY_SECRET_OPENAI: "sk-from-bws-0123456789",
    });
    expect(config.externalSecrets?.envVars).toEqual({
      BOKY_SECRET_OPENAI: "sk-from-bws-0123456789",
    });
  });
});

describe("config: the external secret store write (H-63)", () => {
  test("Bitwarden write settings go together, and are absent by default", () => {
    expect(loadConfig({}).externalSecrets?.bitwarden).toBeUndefined();
    expect(() =>
      loadConfig({ BOKY_BWS_ACCESS_TOKEN_FILE: "/run/secrets/bws" }),
    ).toThrow(ConfigError);
    const config = loadConfig({
      BOKY_BWS_ACCESS_TOKEN_FILE: "/run/secrets/bws",
      BOKY_BWS_PROJECT_ID: "project-1",
    });
    expect(config.externalSecrets?.bitwarden).toEqual({
      accessTokenFile: "/run/secrets/bws",
      projectId: "project-1",
    });
  });
});

describe("config: web search (H-22, H-21)", () => {
  test("off by default, and with the compose file's empty values", () => {
    expect(loadConfig({}).webSearch).toBeUndefined();
    expect(
      loadConfig({
        BOKY_WEB_SEARCH: "none",
        BOKY_WEB_SEARCH_URL: "",
        BOKY_WEB_SEARCH_API_KEY: "",
      }).webSearch,
    ).toBeUndefined();
  });

  test("each backend gets what it needs, and a missing key or URL is named, never echoed", () => {
    expect(
      loadConfig({
        BOKY_WEB_SEARCH: "brave",
        BOKY_WEB_SEARCH_API_KEY: "brave-key-0123456789",
      }).webSearch,
    ).toEqual({ provider: "brave", apiKey: "brave-key-0123456789" });
    expect(
      loadConfig({
        BOKY_WEB_SEARCH: "searxng",
        BOKY_WEB_SEARCH_URL: "http://searxng:8080",
      }).webSearch,
    ).toEqual({ provider: "searxng", url: "http://searxng:8080" });
    expect(() =>
      loadConfig({ BOKY_WEB_SEARCH: "tavily", BOKY_WEB_SEARCH_API_KEY: "" }),
    ).toThrow(/BOKY_WEB_SEARCH_API_KEY/);
    expect(() => loadConfig({ BOKY_WEB_SEARCH: "searxng" })).toThrow(
      /BOKY_WEB_SEARCH_URL/,
    );
    let message = "";
    try {
      loadConfig({
        BOKY_WEB_SEARCH: "searxng",
        BOKY_WEB_SEARCH_URL: "http://user:pw-secret@searx.example.com",
      });
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain("BOKY_WEB_SEARCH_URL");
    expect(message).not.toContain("pw-secret");
  });
});

describe("config: Codex billing mode (DF-36)", () => {
  test("Subscription is the default and API key is explicit; an unknown mode is refused, naming the variable", () => {
    expect(loadConfig({}).codexAuth).toBeUndefined();
    expect(loadConfig({ BOKY_CODEX_AUTH: "api-key" }).codexAuth).toBe(
      "api-key",
    );
    expect(
      loadConfig({ BOKY_CODEX_AUTH: "subscription" }).codexAuth,
    ).toBeUndefined();
    expect(() => loadConfig({ BOKY_CODEX_AUTH: "both" })).toThrow(
      /BOKY_CODEX_AUTH/,
    );
  });
});

describe("config: Claude Code billing mode (DF-35)", () => {
  test("Subscription is the default; API key and the account deny list are explicit", () => {
    const base = loadConfig({});
    expect(base.claudeCodeAuth).toBeUndefined();
    expect(base.runtimeDenyAccounts).toBeUndefined();
    const set = loadConfig({
      BOKY_CLAUDE_CODE_AUTH: "api-key",
      BOKY_RUNTIME_DENY_ACCOUNTS: " Work@Example.com, ,other@example.com",
    });
    expect(set.claudeCodeAuth).toBe("api-key");
    expect(set.runtimeDenyAccounts).toEqual([
      "work@example.com",
      "other@example.com",
    ]);
  });

  test("the removed Claude Code env gate has no effect on the config: the owner's stored switch replaced it (DF-49)", () => {
    const base = { BOKY_TOKEN: "an-operator-chosen-token" };
    for (const value of ["1", "0", "yes"])
      expect(
        loadConfig({ ...base, BOKY_EXPERIMENTAL_CLAUDE_CODE: value }),
      ).toEqual(loadConfig(base));
  });

  test("an unknown mode or a non-email deny entry is refused, naming the variable", () => {
    expect(() => loadConfig({ BOKY_CLAUDE_CODE_AUTH: "both" })).toThrow(
      /BOKY_CLAUDE_CODE_AUTH/,
    );
    expect(() =>
      loadConfig({ BOKY_RUNTIME_DENY_ACCOUNTS: "not-an-email" }),
    ).toThrow(/BOKY_RUNTIME_DENY_ACCOUNTS/);
  });
});

describe("config: subscription proxy (OB-25)", () => {
  test("the bundled CLIProxyAPI runs by default; an operator binary must be absolute; false runs none", () => {
    expect(loadConfig({}).cliProxy).toEqual({});
    expect(
      loadConfig({ BOKY_CLIPROXY_BIN: "/opt/cliproxy/cli-proxy-api" }).cliProxy,
    ).toEqual({ bin: "/opt/cliproxy/cli-proxy-api" });
    expect(loadConfig({ BOKY_CLIPROXY: "false" }).cliProxy).toBeUndefined();
    expect(() => loadConfig({ BOKY_CLIPROXY_BIN: "cli-proxy-api" })).toThrow(
      /BOKY_CLIPROXY_BIN/,
    );
    expect(() => loadConfig({ BOKY_CLIPROXY: "maybe" })).toThrow(
      /BOKY_CLIPROXY/,
    );
  });
});
