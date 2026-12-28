import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { newId, RUNTIME_CONFIG_KEYS } from "@bokybot/protocol";
import { testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { createLogger } from "../log.ts";
import { openStorage } from "../storage/index.ts";
import { v100HubConfigSettings } from "../storage/migrations/v100_hub_config_settings.ts";
import {
  BOOTSTRAP_KEYS,
  CONFIG_SPECS,
  ConfigError,
  type ConfigKey,
  DEFAULT_PUSH_SUBJECT,
  ENV,
  formatProvenanceDiagnostics,
  loadConfig,
  REDACTED_VALUE,
  RUNTIME_KEYS,
  resolveConfig,
  resolveConfigWithDbSettings,
  resolveLiveHistoryRetentionDays,
  SECRET_KEYS,
  sanitizeDiagnosticUrl,
  validateRuntimeSettingValue,
} from "./resolve.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const TOKEN = "rf14-unit-test-token-value-0123456789";

describe("RF-14: exhaustive env var classification", () => {
  test("every key in ENV belongs to exactly one of BOOTSTRAP_KEYS or RUNTIME_KEYS", () => {
    const allEnvKeys = (Object.keys(ENV) as ConfigKey[]).sort();
    const bootstrapSet = new Set<string>(BOOTSTRAP_KEYS);
    const runtimeSet = new Set<string>(RUNTIME_KEYS);

    // Disjointness
    for (const k of BOOTSTRAP_KEYS) {
      expect(runtimeSet.has(k)).toBe(false);
    }
    // Exhaustive union
    const combined = [...BOOTSTRAP_KEYS, ...RUNTIME_KEYS].sort();
    expect(combined).toEqual(allEnvKeys);
    expect(bootstrapSet.size + runtimeSet.size).toBe(allEnvKeys.length);

    // Protocol RUNTIME_CONFIG_KEYS stays in lockstep with RUNTIME_KEYS.
    expect([...RUNTIME_KEYS]).toEqual([...RUNTIME_CONFIG_KEYS]);

    // CONFIG_SPECS covers every ENV key with consistent layer, env name, and secret flag.
    expect(Object.keys(CONFIG_SPECS).sort()).toEqual(allEnvKeys);
    const secretSet = new Set<string>(SECRET_KEYS);
    for (const k of allEnvKeys) {
      const spec = CONFIG_SPECS[k];
      expect(spec.key).toBe(k);
      expect(spec.env).toBe(ENV[k]);
      expect(spec.layer).toBe(bootstrapSet.has(k) ? "bootstrap" : "runtime");
      expect(spec.secret).toBe(secretSet.has(k));
    }

    // Every secret env var and credential-bearing service endpoint/provider selector is strictly Layer 1 (env-only).
    for (const secretKey of SECRET_KEYS) {
      expect(bootstrapSet.has(secretKey)).toBe(true);
      expect(runtimeSet.has(secretKey)).toBe(false);
    }
    expect(bootstrapSet.has("webSearch")).toBe(true);
    expect(runtimeSet.has("webSearch")).toBe(false);
  });
});

describe("RF-14: two-layer precedence (env > settings > default)", () => {
  test("applies DB settings when env is unset, and lets env override DB settings", () => {
    // 1. Default only
    const def = resolveConfig({ env: { BOKY_TOKEN: TOKEN }, settings: {} });
    expect(def.config.logLevel).toBe("info");
    expect(def.config.projectMaxWorkers).toBe(4);
    expect(def.config.fileMaxBytes).toBe(256 * 1024 * 1024);
    expect(def.config.uploadMaxBytes).toBe(25 * 1024 * 1024);
    expect(def.config.memoryWriteApproval).toBeUndefined();
    expect(def.config.claudeCodeAuth).toBeUndefined();
    expect(def.config.codexAuth).toBeUndefined();
    expect(def.config.push.subject).toBe(DEFAULT_PUSH_SUBJECT);
    expect(def.provenance.logLevel.source).toBe("default");
    expect(def.provenance.projectMaxWorkers.source).toBe("default");
    expect(def.provenance.fileMaxBytes.source).toBe("default");

    // 2. DB settings applied when env is unset
    const fromDb = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_WEB_SEARCH: "searxng" },
      settings: {
        logLevel: "debug",
        projectMaxWorkers: 6,
        fileMaxBytes: 1_048_576,
        uploadMaxBytes: 2_097_152,
        memoryWriteApproval: true,
        claudeCodeAuth: "api-key",
        codexAuth: "api-key",
        pushSubject: "mailto:ops@example.com",
        sessionTokenBudget: 250_000,
        subscriptionsOff: ["xai"],
        xaiClientId: "xai-client-from-db",
        runtimeDenyAccounts: ["Blocked@Example.com"],
        webSearchUrl: "https://search.example.com",
        modelPrices: { "gpt-5-mini": { input: 0.25, output: 2 } },
      },
    });
    expect(fromDb.config.logLevel).toBe("debug");
    expect(fromDb.config.projectMaxWorkers).toBe(6);
    expect(fromDb.config.fileMaxBytes).toBe(1_048_576);
    expect(fromDb.config.uploadMaxBytes).toBe(2_097_152);
    expect(fromDb.config.memoryWriteApproval).toBe(true);
    expect(fromDb.config.claudeCodeAuth).toBe("api-key");
    expect(fromDb.config.codexAuth).toBe("api-key");
    expect(fromDb.config.push.subject).toBe("mailto:ops@example.com");
    expect(fromDb.config.sessionTokenBudget).toBe(250_000);
    expect(fromDb.config.subscriptions?.disabled).toEqual(["xai"]);
    expect(fromDb.config.subscriptions?.clientIds.xai).toBe(
      "xai-client-from-db",
    );
    expect(fromDb.config.runtimeDenyAccounts).toEqual(["blocked@example.com"]);
    expect(fromDb.config.webSearch).toEqual({
      provider: "searxng",
      url: "https://search.example.com",
    });
    expect(fromDb.config.modelPrices).toEqual({
      "gpt-5-mini": { input: 0.25, output: 2, cachedInput: 0.25 },
    });
    expect(fromDb.provenance.logLevel).toMatchObject({
      layer: "runtime",
      source: "settings",
      value: "debug",
    });
    expect(fromDb.provenance.projectMaxWorkers).toMatchObject({
      layer: "runtime",
      source: "settings",
      value: 6,
    });

    // 3. Env strictly overrides DB settings — even when env sets the default/falsy value!
    const fromEnv = resolveConfig({
      env: {
        BOKY_TOKEN: TOKEN,
        BOKY_LOG_LEVEL: "warn",
        BOKY_PROJECT_MAX_WORKERS: "3",
        BOKY_MEMORY_WRITE_APPROVAL: "0",
        BOKY_CLAUDE_CODE_AUTH: "subscription",
        BOKY_WEB_SEARCH: "searxng",
        BOKY_WEB_SEARCH_URL: "https://env-search.example.com",
      },
      settings: {
        logLevel: "debug",
        projectMaxWorkers: 8,
        fileMaxBytes: 1_048_576,
        memoryWriteApproval: true,
        claudeCodeAuth: "api-key",
        webSearchUrl: "https://db-search.example.com",
      },
    });
    expect(fromEnv.config.logLevel).toBe("warn");
    expect(fromEnv.provenance.logLevel.source).toBe("env");
    expect(fromEnv.config.projectMaxWorkers).toBe(3);
    expect(fromEnv.provenance.projectMaxWorkers.source).toBe("env");
    expect(fromEnv.config.memoryWriteApproval).toBeUndefined();
    expect(fromEnv.provenance.memoryWriteApproval.source).toBe("env");
    expect(fromEnv.config.claudeCodeAuth).toBeUndefined();
    expect(fromEnv.provenance.claudeCodeAuth.source).toBe("env");
    expect(fromEnv.config.webSearch).toEqual({
      provider: "searxng",
      url: "https://env-search.example.com",
    });
    expect(fromEnv.provenance.webSearchUrl.source).toBe("env");
    // Unoverridden DB setting still applies from settings layer.
    expect(fromEnv.config.fileMaxBytes).toBe(1_048_576);
    expect(fromEnv.provenance.fileMaxBytes.source).toBe("settings");
  });

  test("loadConfig() remains 100% identical to resolveConfig({ env }).config", () => {
    const env = {
      BOKY_TOKEN: TOKEN,
      BOKY_PORT: "9091",
      BOKY_LOG_LEVEL: "debug",
      BOKY_PROJECT_MAX_WORKERS: "5",
    };
    expect(loadConfig(env)).toEqual(resolveConfig({ env }).config);
  });
});

describe("RF-14: bootstrap boundary & validation fail-closed", () => {
  test("rejects every bootstrap key (by config key or ENV name) and BOKY_SECRET_* in DB settings", () => {
    for (const key of BOOTSTRAP_KEYS) {
      expect(() =>
        resolveConfig({
          env: { BOKY_TOKEN: TOKEN },
          settings: { [key]: "tampered" },
        }),
      ).toThrow(ConfigError);

      expect(() =>
        resolveConfig({
          env: { BOKY_TOKEN: TOKEN },
          settings: { [ENV[key]]: "tampered" },
        }),
      ).toThrow(ConfigError);
    }

    expect(() =>
      resolveConfig({
        env: { BOKY_TOKEN: TOKEN },
        settings: { BOKY_SECRET_FOO: "tampered" },
      }),
    ).toThrow(ConfigError);

    // Layer 2 DB cannot redirect `BOKY_WEB_SEARCH_API_KEY` across providers (Brave <-> Tavily).
    expect(() =>
      resolveConfig({
        env: {
          BOKY_TOKEN: TOKEN,
          BOKY_WEB_SEARCH_API_KEY: "secret-brave-api-key-value",
        },
        settings: { webSearch: "tavily" },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveConfig({
        env: {
          BOKY_TOKEN: TOKEN,
          BOKY_WEB_SEARCH: "brave",
          BOKY_WEB_SEARCH_API_KEY: "secret-brave-api-key-value",
        },
        settings: { webSearch: "tavily" },
      }),
    ).toThrow(ConfigError);
  });

  test("rejects unknown keys and invalid DB setting values via Zod", () => {
    expect(() =>
      resolveConfig({
        env: { BOKY_TOKEN: TOKEN },
        settings: { notARealSetting: 123 },
      }),
    ).toThrow(ConfigError);

    const invalidCases: Array<[string, unknown]> = [
      ["logLevel", "verbose"],
      ["projectMaxWorkers", 0],
      ["projectMaxWorkers", 99],
      ["projectMaxWorkers", "4"],
      ["fileMaxBytes", -1],
      ["uploadMaxBytes", 999_999_999_999],
      ["memoryWriteApproval", 1],
      ["pushSubject", "http://not-https.example.com"],
      ["pushSubject", "https://user:pass@example.com/contact"],
      ["pushSubject", "https://example.com/contact?token=secret"],
      ["pushSubject", "https://example.com/contact#frag"],
      ["pushSubject", "mailto:ops@example.com?subject=secret"],
      ["webSearchUrl", "ftp://search.example.com"],
      ["webSearchUrl", "https://user:pass@search.example.com"],
      ["webSearchUrl", "https://search.example.com/?key=secret"],
      ["runtimeDenyAccounts", ["not-an-email"]],
      ["subscriptionsOff", ["unknown-sub"]],
      ["claudeCodeAuth", "oauth"],
      ["sessionTokenBudget", 0],
      ["modelPrices", { bad: { input: -5, output: 1 } }],
      ["projectHostDevice", "not-a-device-id"],
    ];

    for (const [key, value] of invalidCases) {
      expect(() =>
        resolveConfig({
          env: { BOKY_TOKEN: TOKEN },
          settings: { [key]: value },
        }),
      ).toThrow(ConfigError);
    }

    // Cross-field validation: env searxng without webSearchUrl or env brave without API key fails closed.
    expect(() =>
      resolveConfig({
        env: { BOKY_TOKEN: TOKEN, BOKY_WEB_SEARCH: "searxng" },
        settings: {},
      }),
    ).toThrow(ConfigError);

    expect(() =>
      resolveConfig({
        env: { BOKY_TOKEN: TOKEN, BOKY_WEB_SEARCH: "brave" },
        settings: {},
      }),
    ).toThrow(ConfigError);

    // Direct helper rejects bootstrap keys.
    expect(() =>
      validateRuntimeSettingValue("token" as never, "anything"),
    ).toThrow(ConfigError);
    expect(() =>
      validateRuntimeSettingValue("webSearch" as never, "tavily"),
    ).toThrow(ConfigError);
  });

  test("silently ignores retired v100 legacy keys in DB rows and settings without crashing startup", async () => {
    const activeSet = new Set<string>(RUNTIME_CONFIG_KEYS);
    const retiredKeys = Array.from(
      v100HubConfigSettings.sql.matchAll(/'([A-Za-z0-9_]+)'/g),
      (m) => m[1] ?? "",
    ).filter((k) => k !== "" && !activeSet.has(k));
    expect(retiredKeys).toContain("memoryProvider");
    expect(retiredKeys).toContain("cliProxy");
    expect(retiredKeys.length).toBeGreaterThanOrEqual(4);

    const legacySettings: Record<string, unknown> = { logLevel: "warn" };
    for (const key of retiredKeys) legacySettings[key] = "legacy-value";

    // Direct resolveConfig and resolveConfigWithDbSettings ignore retired keys cleanly.
    const resolved = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_MEMORY_PROVIDER: "sqlite" },
      settings: legacySettings,
    });
    expect(resolved.config.logLevel).toBe("warn");

    const base = loadConfig({ BOKY_TOKEN: TOKEN });
    const merged = resolveConfigWithDbSettings(base, legacySettings);
    expect(merged.config.logLevel).toBe("warn");

    // Live SQLite database with legacy v100 rows upgrades cleanly without crashing.
    const dir = mkdtempSync(join(tmpdir(), "rf14-legacy-keys-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const storage = openStorage({ dir });
    const owner = newId("user");
    storage.hubConfigSettings.set("projectMaxWorkers", 5, owner, 1000);
    for (const key of retiredKeys) {
      storage.db
        .query(
          "INSERT INTO hub_config_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)",
        )
        .run(key, '"legacy-value"', 1000, owner);
    }

    // list() and all() skip retired keys while returning active settings.
    expect(storage.hubConfigSettings.list().map((r) => r.key)).toEqual([
      "projectMaxWorkers",
    ]);
    expect(storage.hubConfigSettings.all()).toEqual({ projectMaxWorkers: 5 });

    // Strict validation remains on set() / get() / delete().
    for (const key of retiredKeys) {
      expect(() => storage.hubConfigSettings.get(key as never)).toThrow();
      expect(() =>
        storage.hubConfigSettings.set(key as never, "x", owner, 1001),
      ).toThrow();
      expect(() => storage.hubConfigSettings.delete(key as never)).toThrow();
    }
    storage.close();

    // assembleHub boots cleanly against the DB containing retired rows.
    const hub = await assembleHub(
      loadConfig({
        BOKY_DATA_DIR: dir,
        BOKY_PORT: "0",
        BOKY_TOKEN: TOKEN,
        BOKY_LOG_LEVEL: "silent",
      }),
      { logger: createLogger({ level: "silent" }) },
    );
    cleanups.push(() => hub.close());
    expect(hub.config.projectMaxWorkers).toBe(5);
  });
});

describe("RF-14: secret-safe provenance and diagnostics", () => {
  test("never leaks any secret value in provenance or formatted diagnostics", () => {
    const tokenCanary = "CANARY-BOOTSTRAP-TOKEN-DO-NOT-LEAK-987654";
    const vaultKeyCanary = Buffer.alloc(32, 0x31).toString("base64");
    const vaultPrevCanary = Buffer.alloc(32, 0x32).toString("base64");
    const webSearchKeyCanary = "CANARY-WEB-SEARCH-KEY-DO-NOT-LEAK-445566";
    const extraSecretCanary = "CANARY-EXTERNAL-SECRET-DO-NOT-LEAK-778899";

    const resolved = resolveConfig({
      env: {
        BOKY_TOKEN: tokenCanary,
        BOKY_VAULT_KEY: vaultKeyCanary,
        BOKY_VAULT_KEY_PREVIOUS: vaultPrevCanary,
        BOKY_WEB_SEARCH: "brave",
        BOKY_WEB_SEARCH_API_KEY: webSearchKeyCanary,
        BOKY_SECRET_CUSTOM_CANARY: extraSecretCanary,
      },
      settings: {
        projectMaxWorkers: 4,
      },
    });

    const diagnostics = formatProvenanceDiagnostics(resolved.provenance);
    expect(diagnostics.restartRequired).toBe(false);
    const serialized = `${JSON.stringify(resolved.provenance)}\n${JSON.stringify(diagnostics)}`;

    for (const canary of [
      tokenCanary,
      vaultKeyCanary,
      vaultPrevCanary,
      webSearchKeyCanary,
      extraSecretCanary,
    ]) {
      expect(serialized).not.toContain(canary);
    }

    for (const secretKey of SECRET_KEYS) {
      expect(resolved.provenance[secretKey].redacted).toBe(true);
      expect(resolved.provenance[secretKey].value).toBe(REDACTED_VALUE);
      expect(resolved.provenance[secretKey].source).toBe("env");
      expect(resolved.provenance[secretKey].layer).toBe("bootstrap");
    }

    // Unset optional secrets report `null`, never a string or leaked value.
    const minimal = resolveConfig({ env: {} });
    expect(minimal.provenance.token.source).toBe("default");
    expect(minimal.provenance.token.value).toBe(REDACTED_VALUE);
    expect(minimal.provenance.vaultKey.value).toBeNull();
    expect(minimal.provenance.vaultKeyPrevious.value).toBeNull();
    expect(minimal.provenance.webSearchApiKey.value).toBeNull();
    expect(JSON.stringify(minimal.provenance)).not.toContain(
      minimal.config.token,
    );
  });

  test("rejects credential-bearing URLs and defense-in-depth sanitizes URL diagnostics against secret canaries", () => {
    const urlCanary = "URL-SECRET-CANARY-918273645";

    // Env validators reject query/userinfo secrets on openbaoAddr and pushSubject.
    expect(() =>
      resolveConfig({
        env: {
          BOKY_TOKEN: TOKEN,
          BOKY_OPENBAO_ADDR: `https://bao.example:8200/?token=${urlCanary}`,
          BOKY_OPENBAO_TOKEN_FILE: "/run/secrets/bao",
        },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveConfig({
        env: {
          BOKY_TOKEN: TOKEN,
          BOKY_PUSH_SUBJECT: `https://user:${urlCanary}@example.com/contact?api_key=${urlCanary}`,
        },
      }),
    ).toThrow(ConfigError);

    // Defense-in-depth URL sanitizer strips userinfo, query, and fragment even if passed directly.
    expect(
      sanitizeDiagnosticUrl(
        `https://user:${urlCanary}@bao.example:8200/v1?token=${urlCanary}#${urlCanary}`,
      ),
    ).toBe("https://bao.example:8200/v1");
    expect(
      sanitizeDiagnosticUrl(`mailto:ops@example.com?body=${urlCanary}`),
    ).toBe("mailto:ops@example.com");

    // Formatting crafted provenance with secret-bearing URLs never emits the canary.
    const base = resolveConfig({ env: { BOKY_TOKEN: TOKEN } });
    const crafted = {
      ...base.provenance,
      openbaoAddr: {
        ...base.provenance.openbaoAddr,
        source: "env" as const,
        value: `https://u:${urlCanary}@bao.example:8200/?t=${urlCanary}`,
      },
      pushSubject: {
        ...base.provenance.pushSubject,
        source: "settings" as const,
        value: `https://u:${urlCanary}@push.example/?k=${urlCanary}`,
      },
    };
    const diag = formatProvenanceDiagnostics(base.provenance, crafted);
    expect(JSON.stringify(diag)).not.toContain(urlCanary);
    const pushEntry = diag.entries.find((e) => e.key === "pushSubject");
    expect(pushEntry?.pendingValue).toBe("https://push.example/");
  });

  test("distinguishes active boot configuration from pending DB settings with restartRequired", () => {
    const active = resolveConfig({ env: { BOKY_TOKEN: TOKEN }, settings: {} });
    const pending = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      settings: { memoryWriteApproval: true, projectMaxWorkers: 6 },
    });

    const diag = formatProvenanceDiagnostics(
      active.provenance,
      pending.provenance,
    );
    expect(diag.restartRequired).toBe(true);

    const approval = diag.entries.find((e) => e.key === "memoryWriteApproval");
    expect(approval).toMatchObject({
      source: "default",
      value: false,
      restartRequired: true,
      pendingSource: "settings",
      pendingValue: true,
    });

    const workers = diag.entries.find((e) => e.key === "projectMaxWorkers");
    expect(workers).toMatchObject({
      source: "default",
      value: 4,
      restartRequired: true,
      pendingSource: "settings",
      pendingValue: 6,
    });

    const unchanged = diag.entries.find((e) => e.key === "logLevel");
    expect(unchanged?.restartRequired).toBe(false);
    expect(unchanged?.pendingValue).toBeUndefined();
    expect(unchanged?.pendingSource).toBeUndefined();
  });
});

describe("RF-14: Hub startup DB config merge", () => {
  test("assembleHub merges DB runtime settings while preserving env precedence and explicit testConfig overrides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rf14-boot-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Seed DB settings before assembling the Hub.
    const storage = openStorage({ dir });
    const owner = newId("user");
    storage.hubConfigSettings.set("projectMaxWorkers", 7, owner, 1000);
    storage.hubConfigSettings.set("fileMaxBytes", 1_234_567, owner, 1000);
    storage.hubConfigSettings.set(
      "pushSubject",
      "mailto:db@example.com",
      owner,
      1000,
    );
    storage.close();

    // Case 1: loadConfig with env override on projectMaxWorkers only.
    const envBase = loadConfig({
      BOKY_DATA_DIR: dir,
      BOKY_PORT: "0",
      BOKY_TOKEN: TOKEN,
      BOKY_LOG_LEVEL: "silent",
      BOKY_PROJECT_MAX_WORKERS: "3",
    });
    const logger = createLogger({ level: "silent" });
    const hub1 = await assembleHub(envBase, { logger });
    cleanups.push(() => hub1.close());
    // Env wins for projectMaxWorkers; DB wins for fileMaxBytes & pushSubject.
    expect(hub1.config.projectMaxWorkers).toBe(3);
    expect(hub1.config.fileMaxBytes).toBe(1_234_567);
    expect(hub1.config.push.subject).toBe("mailto:db@example.com");
    // Bootstrap token stays untouched.
    expect(hub1.config.token).toBe(TOKEN);
    await hub1.close();
    cleanups.pop();

    // Case 2: testConfig with explicit programmatic override on fileMaxBytes keeps that override
    // while still merging non-overridden DB settings (projectMaxWorkers, pushSubject).
    const testCfg = testConfig({
      dataDir: dir,
      fileMaxBytes: 555_555,
    });
    const hub2 = await assembleHub(testCfg, { logger });
    cleanups.push(() => hub2.close());
    expect(hub2.config.fileMaxBytes).toBe(555_555);
    expect(hub2.config.projectMaxWorkers).toBe(7);
    expect(hub2.config.push.subject).toBe("mailto:db@example.com");
  });

  test("syncLogLevel applies DB-configured logLevel to the logger on boot (respecting env > settings)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rf14-log-level-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Persist logLevel="silent" in SQLite before startup.
    const storage = openStorage({ dir });
    storage.hubConfigSettings.set("logLevel", "silent", newId("user"), 1000);
    storage.close();

    // Start like `main.ts`: logger begins at boot config default ("info"), then syncs on boot.
    const silentLines: string[] = [];
    const baseCfg = loadConfig({
      BOKY_DATA_DIR: dir,
      BOKY_PORT: "0",
      BOKY_TOKEN: TOKEN,
    });
    expect(baseCfg.logLevel).toBe("info");
    const logger1 = createLogger({
      level: baseCfg.logLevel,
      sink: (line) => silentLines.push(line),
    });
    const hub1 = await assembleHub(baseCfg, {
      logger: logger1,
      syncLogLevel: true,
    });
    cleanups.push(() => hub1.close());
    expect(hub1.config.logLevel).toBe("silent");
    silentLines.length = 0;
    logger1.info("must be silenced");
    logger1.error("errors also silenced");
    expect(silentLines).toEqual([]);
    await hub1.close();
    cleanups.pop();

    // Update DB to logLevel="debug" and restart: debug messages are now emitted.
    const storage2 = openStorage({ dir });
    storage2.hubConfigSettings.set("logLevel", "debug", newId("user"), 2000);
    storage2.close();

    const debugLines: string[] = [];
    const logger2 = createLogger({
      level: baseCfg.logLevel,
      sink: (line) => debugLines.push(line),
    });
    const hub2 = await assembleHub(baseCfg, {
      logger: logger2,
      syncLogLevel: true,
    });
    cleanups.push(() => hub2.close());
    expect(hub2.config.logLevel).toBe("debug");
    debugLines.length = 0;
    logger2.debug("db debug enabled");
    expect(debugLines.some((l) => l.includes("db debug enabled"))).toBe(true);
    await hub2.close();
    cleanups.pop();

    // Env override (`BOKY_LOG_LEVEL=warn`) still beats DB `logLevel="debug"`.
    const warnLines: string[] = [];
    const envCfg = loadConfig({
      BOKY_DATA_DIR: dir,
      BOKY_PORT: "0",
      BOKY_TOKEN: TOKEN,
      BOKY_LOG_LEVEL: "warn",
    });
    const logger3 = createLogger({
      level: envCfg.logLevel,
      sink: (line) => warnLines.push(line),
    });
    const hub3 = await assembleHub(envCfg, {
      logger: logger3,
      syncLogLevel: true,
    });
    cleanups.push(() => hub3.close());
    expect(hub3.config.logLevel).toBe("warn");
    warnLines.length = 0;
    logger3.info("suppressed by env warn");
    logger3.warn("allowed by env warn");
    expect(warnLines.some((l) => l.includes("suppressed by env warn"))).toBe(
      false,
    );
    expect(warnLines.some((l) => l.includes("allowed by env warn"))).toBe(true);
  });

  test("resolveConfigWithDbSettings refuses tampered bootstrap keys even on an existing HubConfig", () => {
    const base = loadConfig({ BOKY_TOKEN: TOKEN });
    expect(() =>
      resolveConfigWithDbSettings(base, { token: "evil-token-value-123456" }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveConfigWithDbSettings(base, {
        allowedOrigins: ["https://evil.example"],
      }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveConfigWithDbSettings(base, {
        webSearch: "tavily",
      }),
    ).toThrow(ConfigError);
  });

  test("BOKY_ANDROID_DIR falls back to bundledAndroidDir when present and non-symlink, while explicit BOKY_ANDROID_DIR always wins", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-cfg-android-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const bundled = join(dir, "bundled-android");
    const explicit = join(dir, "explicit-android");
    const symlinked = join(dir, "symlinked-android");
    mkdirSync(bundled);
    symlinkSync(bundled, symlinked);

    // Unset BOKY_ANDROID_DIR + missing fallback -> undefined.
    const missing = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      bundledAndroidDir: join(dir, "does-not-exist"),
    });
    expect(missing.config.androidDir).toBeUndefined();
    expect(missing.provenance.androidDir.source).toBe("default");

    // Unset BOKY_ANDROID_DIR + symlinked fallback -> undefined (fail-closed).
    const linked = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      bundledAndroidDir: symlinked,
    });
    expect(linked.config.androidDir).toBeUndefined();

    // Unset BOKY_ANDROID_DIR + real bundled dir -> uses bundledAndroidDir as default.
    const fallback = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      bundledAndroidDir: bundled,
    });
    expect(fallback.config.androidDir).toBe(resolve(bundled));
    expect(fallback.provenance.androidDir.source).toBe("default");
    expect(fallback.provenance.androidDir.value).toBe(resolve(bundled));

    // Explicit BOKY_ANDROID_DIR always wins, even if the explicit directory doesn't exist yet.
    const overridden = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_ANDROID_DIR: explicit },
      bundledAndroidDir: bundled,
    });
    expect(overridden.config.androidDir).toBe(resolve(explicit));
    expect(overridden.provenance.androidDir.source).toBe("env");
    expect(overridden.provenance.androidDir.value).toBe(resolve(explicit));
  });

  test("antigravityMaxConcurrent defaults to 6, obeys DB > default and env > DB, and validates range 1..16", () => {
    const def = resolveConfig({ env: { BOKY_TOKEN: TOKEN }, settings: {} });
    expect(def.config.antigravityMaxConcurrent).toBe(6);
    expect(def.provenance.antigravityMaxConcurrent.source).toBe("default");

    const fromDb = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      settings: { antigravityMaxConcurrent: 8 },
    });
    expect(fromDb.config.antigravityMaxConcurrent).toBe(8);
    expect(fromDb.provenance.antigravityMaxConcurrent.source).toBe("settings");

    const fromEnv = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_ANTIGRAVITY_MAX_CONCURRENT: "4" },
      settings: { antigravityMaxConcurrent: 8 },
    });
    expect(fromEnv.config.antigravityMaxConcurrent).toBe(4);
    expect(fromEnv.provenance.antigravityMaxConcurrent.source).toBe("env");

    expect(() =>
      validateRuntimeSettingValue("antigravityMaxConcurrent", 0),
    ).toThrow(ConfigError);
    expect(() =>
      validateRuntimeSettingValue("antigravityMaxConcurrent", 17),
    ).toThrow(ConfigError);
    expect(validateRuntimeSettingValue("antigravityMaxConcurrent", 6)).toBe(6);
  });

  test("historyRetentionDays defaults to 180, obeys DB > default and env > DB, and validates range 7..3650", () => {
    const def = resolveConfig({ env: { BOKY_TOKEN: TOKEN }, settings: {} });
    expect(def.config.historyRetentionDays).toBe(180);
    expect(def.provenance.historyRetentionDays.source).toBe("default");

    const fromDb = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      settings: { historyRetentionDays: 365 },
    });
    expect(fromDb.config.historyRetentionDays).toBe(365);
    expect(fromDb.provenance.historyRetentionDays.source).toBe("settings");

    const fromEnv = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_HISTORY_RETENTION_DAYS: "90" },
      settings: { historyRetentionDays: 365 },
    });
    expect(fromEnv.config.historyRetentionDays).toBe(90);
    expect(fromEnv.provenance.historyRetentionDays.source).toBe("env");

    expect(() =>
      validateRuntimeSettingValue("historyRetentionDays", 6),
    ).toThrow(ConfigError);
    expect(() =>
      validateRuntimeSettingValue("historyRetentionDays", 3651),
    ).toThrow(ConfigError);
    expect(validateRuntimeSettingValue("historyRetentionDays", 180)).toBe(180);

    // Live resolver must honor BOKY_HISTORY_RETENTION_DAYS even though runtimeEnv strips BOKY_*
    // and must return to 180 (not stale boot snapshot) when DB override is reset.
    const envPinned = resolveConfig({
      env: { BOKY_TOKEN: TOKEN, BOKY_HISTORY_RETENTION_DAYS: "30" },
      settings: { historyRetentionDays: 365 },
    });
    const fakeStore = {
      value: 365 as number | null,
      get() {
        return this.value === null ? null : { value: this.value };
      },
    };
    expect(resolveLiveHistoryRetentionDays(envPinned.config, fakeStore)).toBe(
      30,
    );

    const dbBoot = resolveConfig({
      env: { BOKY_TOKEN: TOKEN },
      settings: { historyRetentionDays: 45 },
    });
    fakeStore.value = 90;
    expect(resolveLiveHistoryRetentionDays(dbBoot.config, fakeStore)).toBe(90);
    fakeStore.value = null;
    expect(resolveLiveHistoryRetentionDays(dbBoot.config, fakeStore)).toBe(180);
  });
});
