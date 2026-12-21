import { lstatSync } from "node:fs";
import { isIP } from "node:net";
import { resolve, sep } from "node:path";
import {
  type ConfigLayer,
  type ConfigProvenanceEntry,
  type ConfigSettingValue,
  type ConfigSource,
  DeviceId,
  type HubConfigDiagnostics,
  LIMITS,
  RUNTIME_CONFIG_KEYS,
  type RuntimeConfigKey,
  SubscriptionName,
} from "@bokybot/protocol";
import { z } from "zod";
import {
  type PriceTable,
  parsePriceTable,
  parsePriceTableValue,
} from "../agent/prices.ts";
import { generateToken } from "../auth.ts";
import { hubChildEnv } from "../child-env.ts";
import { LOG_LEVELS, type LogLevel } from "../log.ts";
import type { RecallConfig } from "../memory/recall/types.ts";
import { egressPolicy } from "../net/egress.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8080;
export const MIN_TOKEN_LENGTH = 16;
export const DEFAULT_PUSH_SUBJECT = "mailto:admin@localhost";
export const MAX_AUTH_TIMEOUT_MS = 10_000;
export const DEFAULT_VAULT_KEY_FILE = "/run/secrets/boky_vault_key";
export const VAULT_KEY_BASE64 = /^[A-Za-z0-9+/_-]{43}=?$/;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const REDACTED_VALUE = "[redacted]" as const;

const VAULT_KEY_MESSAGE =
  "must be 32 bytes, base64-encoded (openssl rand -base64 32)";
const MEMORY_URL_MESSAGE =
  "must be https, or http only to loopback, a private address or a container name, with no credentials, query or fragment";
const DEFAULT_PROJECT_MAX_WORKERS = 4;
const DEFAULT_FILE_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_UI_DIR = resolve(import.meta.dir, "../../../ui/dist");
export const BUNDLED_ANDROID_DIR = resolve(import.meta.dir, "android");

export const DEFAULT_WS: Readonly<WsConfig> = {
  authTimeoutMs: MAX_AUTH_TIMEOUT_MS,
  heartbeatMs: 30_000,
  maxInvalidFrames: 3,
  maxPreAuthFrames: 20,
  maxInflightRequests: 64,
  clientFramesPerSecond: 50,
  nodeFramesPerSecond: 500,
};

export interface ExternalSecretsConfig {
  envFile?: string;
  openbao?: { addr: string; tokenFile: string; mount: string };
  bitwarden?: { accessTokenFile: string; projectId: string };
  vaultKeyRef?: string;
  envVars?: Record<string, string>;
}

export interface VaultKeyConfig {
  secretFile: string;
  secretFileRequired: boolean;
  envSecret: string | undefined;
  previousSecret?: string;
  previousSecretFile?: string;
}

export interface WsConfig {
  authTimeoutMs: number;
  heartbeatMs: number;
  maxInvalidFrames: number;
  maxPreAuthFrames: number;
  maxInflightRequests: number;
  clientFramesPerSecond: number;
  nodeFramesPerSecond: number;
}

export interface HubConfig {
  host: string;
  port: number;
  dataDir: string;
  runtimeEnv?: Record<string, string>;
  uiDir: string;
  resourcesDir?: string | undefined;
  mobileDir?: string | undefined;
  nodeDir?: string | undefined;
  androidDir?: string | undefined;
  allowedOrigins: readonly string[] | undefined;
  token: string;
  tokenSource: "env" | "generated";
  tlsTerminatedUpstream: boolean;
  trustedProxyHops?: number;
  recoverOwner: boolean;
  logLevel: LogLevel;
  maxBodyBytes: number;
  ws: WsConfig;
  vault: VaultKeyConfig;
  memory?: RecallConfig;
  memoryWriteApproval?: boolean;
  claudeCodeAuth?: "subscription" | "api-key";
  codexAuth?: "subscription" | "api-key";
  runtimeDenyAccounts?: string[];
  webSearch?:
    | { provider: "brave" | "tavily"; apiKey: string }
    | { provider: "searxng"; url: string };
  externalSecrets?: ExternalSecretsConfig;
  subscriptions?: {
    disabled: readonly SubscriptionName[];
    clientIds: Partial<Record<SubscriptionName, string>>;
  };
  push: { subject: string };
  sessionTokenBudget?: number;
  modelPrices?: PriceTable;
  httpRequestAllow?: readonly string[];
  projectMaxWorkers: number;
  fileMaxBytes: number;
  uploadMaxBytes: number;
  projectHostDevice?: DeviceId;
  hubNode: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ── Addresses, origins, and URLs ───────────────────────────────────────────────

/** True for `localhost`, 127.0.0.0/8, `::1` and IPv4-mapped loopback. Nothing else. */
export function isLoopbackHost(host: string): boolean {
  const bare =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare.toLowerCase() === "localhost") return true;
  const family = isIP(bare);
  if (family === 4) return bare.startsWith("127.");
  if (family === 6) {
    try {
      const canonical = new URL(`http://[${bare}]/`).hostname;
      return (
        canonical === "[::1]" ||
        /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(canonical)
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function canonicalOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  return url.origin;
}

export function checkMemoryUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "not a URL";
  }
  if (url.username !== "" || url.password !== "") return "carries credentials";
  if (url.search !== "" || url.hash !== "") return "has a query or fragment";
  if (url.protocol === "https:") return null;
  if (url.protocol !== "http:") return "must be http or https";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isLoopbackHost(host)) return null;
  if (isIP(host) === 0) {
    return host.includes(".") ? "plain http to a host name" : null;
  }
  if (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host)
  ) {
    return null;
  }
  return "plain http to a public address";
}

export function loopbackOrigins(port: number): string[] {
  return [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
  ].map((o) => canonicalOrigin(o) ?? o);
}

export function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function hubPageOrigin(
  config: Pick<HubConfig, "host" | "allowedOrigins">,
  port: number,
): string | undefined {
  const first = config.allowedOrigins?.[0];
  if (first) return first;
  return isLoopbackHost(config.host) && port > 0
    ? `http://localhost:${port}`
    : undefined;
}

export function hubPublicOrigin(
  config: Pick<HubConfig, "host" | "port" | "allowedOrigins">,
): string | undefined {
  const first = config.allowedOrigins?.[0];
  if (first !== undefined) {
    if (
      new URL(first).protocol === "https:" ||
      isLoopbackHost(new URL(first).hostname)
    ) {
      return first;
    }
    return undefined;
  }
  return isLoopbackHost(config.host) && config.port > 0
    ? `http://localhost:${config.port}`
    : undefined;
}

export function effectiveAllowedOrigins(
  config: Pick<HubConfig, "host" | "allowedOrigins">,
  port: number,
): ReadonlySet<string> {
  if (config.allowedOrigins) return new Set(config.allowedOrigins);
  if (!isLoopbackHost(config.host)) return new Set();
  const own = canonicalOrigin(`http://${hostForUrl(config.host)}:${port}`);
  return new Set([...loopbackOrigins(port), ...(own ? [own] : [])]);
}

function openbaoAddrOk(addr: string): boolean {
  if (addr.includes("?") || addr.includes("#")) return false;
  let u: URL;
  try {
    u = new URL(addr);
  } catch {
    return false;
  }
  if (
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== ""
  )
    return false;
  if (u.protocol === "https:") return true;
  const host = u.hostname;
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * Decodes a canonical 32-byte base64/base64url vault key, or returns null.
 * Non-canonical spellings are rejected so the logger can redact every spelling.
 */
export function decodeVaultKey(text: string): Buffer | null {
  if (!VAULT_KEY_BASE64.test(text)) return null;
  const bare = text.endsWith("=") ? text.slice(0, -1) : text;
  const encoding = /[-_]/.test(bare) ? "base64url" : "base64";
  const bytes = Buffer.from(bare, encoding);
  const canonical = bytes.toString(encoding).replace(/=+$/, "");
  if (bytes.length !== 32 || canonical !== bare) {
    bytes.fill(0);
    return null;
  }
  return bytes;
}

export function sanitizeDiagnosticUrl(raw: string): string {
  if (raw.startsWith("mailto:")) return raw.split(/[?#]/, 1)[0] ?? raw;
  try {
    const u = new URL(raw);
    if (
      u.username !== "" ||
      u.password !== "" ||
      u.search !== "" ||
      u.hash !== ""
    ) {
      return `${u.protocol}//${u.host}${u.pathname}`;
    }
    return raw;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

// ── Shared field validators ────────────────────────────────────────────────────

const Flag = z
  .enum(["1", "true", "0", "false"])
  .transform((v) => v === "1" || v === "true");

const NonEmpty = z.string().min(1);
const ApiKeyString = z.string().regex(/^(|\S{8,4096})$/, "must be an API key");
const VaultKeyString = z.string().refine((value) => {
  const key = decodeVaultKey(value);
  key?.fill(0);
  return key !== null;
}, VAULT_KEY_MESSAGE);

const intEnv = (
  regex: RegExp,
  msg: string,
  schema: z.ZodType<number, number>,
) => z.string().regex(regex, msg).transform(Number).pipe(schema);

const MemoryUrlString = z
  .string()
  .refine((v) => checkMemoryUrl(v) === null, { message: MEMORY_URL_MESSAGE });

const PushSubjectString = z
  .string()
  .max(512)
  .refine((v) => {
    for (const ch of v) {
      const code = ch.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) return false;
    }
    if (v.includes("?") || v.includes("#")) return false;
    if (v.startsWith("mailto:")) {
      return /^mailto:[^@\s?#]+@[^@\s?#]+$/.test(v);
    }
    if (v.startsWith("https://")) {
      if (/\s/.test(v)) return false;
      try {
        const u = new URL(v);
        return (
          u.protocol === "https:" &&
          u.hostname !== "" &&
          u.username === "" &&
          u.password === "" &&
          u.search === "" &&
          u.hash === ""
        );
      } catch {
        return false;
      }
    }
    return false;
  }, "must be a mailto: or https: contact URI with no credentials, query or fragment");

const XaiClientIdString = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,256}$/, "must be a client id");
const MemoryProviderEnum = z.enum(["mnemosyne", "hindsight", "sqlite", "none"]);
const WebSearchEnum = z.enum(["brave", "tavily", "searxng", "none"]);
const BillingAuthEnum = z.enum(["subscription", "api-key"]);
const HindsightProviderString = z
  .string()
  .regex(/^[A-Za-z0-9._:/@-]{1,64}$/, "must be a provider name");
const HindsightModelString = z
  .string()
  .regex(/^[A-Za-z0-9._:/@-]{1,128}$/, "must be a model name");

const SubscriptionList = z.string().transform((raw, ctx) => {
  const names: SubscriptionName[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    const parsed = SubscriptionName.safeParse(entry);
    if (!parsed.success) {
      ctx.issues.push({
        code: "custom",
        message: `must list only ${SubscriptionName.options.join(", ")}`,
        input: raw,
      });
      return z.NEVER;
    }
    names.push(parsed.data);
  }
  return names;
});

const OriginList = z.string().transform((raw, ctx) => {
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    const origin = canonicalOrigin(entry);
    if (!origin) {
      ctx.issues.push({
        code: "custom",
        message: `"${entry.slice(0, 80)}" is not an origin like https://hub.example.com (wildcards, paths and "null" are not allowed)`,
        input: raw,
      });
      return z.NEVER;
    }
    origins.push(origin);
  }
  return origins;
});

// ── Single declarative config registry (RF-14) ─────────────────────────────────

interface ConfigFieldDef {
  readonly env: string;
  readonly layer: "bootstrap" | "runtime";
  readonly envSchema: z.ZodType;
  readonly settingSchema?: z.ZodType;
  readonly secret?: true;
  readonly url?: true;
}

const boot = <
  const E extends string,
  S extends z.ZodType = typeof NonEmpty,
  const X extends { secret?: true; url?: true } = Record<never, never>,
>(
  env: E,
  envSchema: S = NonEmpty as unknown as S,
  extra?: X,
) => ({ env, layer: "bootstrap" as const, envSchema, ...(extra as X) });

const rt = <
  const E extends string,
  SS extends z.ZodType,
  ES extends z.ZodType = SS,
  const X extends { url?: true } = Record<never, never>,
>(
  env: E,
  settingSchema: SS,
  envSchema: ES = settingSchema as unknown as ES,
  extra?: X,
) => ({
  env,
  layer: "runtime" as const,
  envSchema,
  settingSchema,
  ...(extra as X),
});

const CONFIG_FIELDS = {
  host: boot(
    "BOKY_HOST",
    z
      .string()
      .regex(/^[^\s/?#@\\]+$/, "must be a bare host name or IP address"),
  ),
  port: boot(
    "BOKY_PORT",
    intEnv(
      /^\d{1,5}$/,
      "must be a whole number",
      z.number().int().min(0).max(65535),
    ),
  ),
  dataDir: boot("BOKY_DATA_DIR"),
  uiDir: boot("BOKY_UI_DIR"),
  resourcesDir: boot("BOKY_RESOURCES_DIR"),
  mobileDir: boot("BOKY_MOBILE_DIR"),
  nodeDir: boot("BOKY_NODE_DIR"),
  androidDir: boot("BOKY_ANDROID_DIR"),
  allowedOrigins: boot("BOKY_ALLOWED_ORIGINS", OriginList),
  token: boot(
    "BOKY_TOKEN",
    z
      .string()
      .min(MIN_TOKEN_LENGTH, `must be at least ${MIN_TOKEN_LENGTH} characters`)
      .max(LIMITS.token),
    { secret: true },
  ),
  tlsTerminatedUpstream: boot("BOKY_TLS_TERMINATED_UPSTREAM", Flag),
  trustedProxyHops: boot(
    "BOKY_TRUSTED_PROXY_HOPS",
    z
      .string()
      .regex(/^[0-5]$/, "must be a whole number from 0 to 5")
      .transform(Number),
  ),
  recoverOwner: boot("BOKY_RECOVER_OWNER", Flag),
  vaultKeyFile: boot("BOKY_VAULT_KEY_FILE"),
  vaultKey: boot("BOKY_VAULT_KEY", VaultKeyString, { secret: true }),
  vaultKeyPrevious: boot("BOKY_VAULT_KEY_PREVIOUS", VaultKeyString, {
    secret: true,
  }),
  vaultKeyPreviousFile: boot("BOKY_VAULT_KEY_PREVIOUS_FILE"),
  mnemosyneBin: boot(
    "BOKY_MNEMOSYNE_BIN",
    z
      .string()
      .refine(
        (p) => p.startsWith("/") && !p.includes("\0"),
        "an absolute path",
      ),
  ),
  hindsightUrl: boot("BOKY_HINDSIGHT_URL", MemoryUrlString, { url: true }),
  hindsightApiKey: boot("BOKY_HINDSIGHT_API_KEY", ApiKeyString, {
    secret: true,
  }),
  webSearch: boot("BOKY_WEB_SEARCH", WebSearchEnum),
  webSearchApiKey: boot("BOKY_WEB_SEARCH_API_KEY", ApiKeyString, {
    secret: true,
  }),
  secretsFile: boot("BOKY_SECRETS_FILE"),
  openbaoAddr: boot(
    "BOKY_OPENBAO_ADDR",
    z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .refine(
        openbaoAddrOk,
        "must be https (plain http only for localhost), with no credentials, query or fragment",
      ),
    { url: true },
  ),
  openbaoTokenFile: boot("BOKY_OPENBAO_TOKEN_FILE"),
  openbaoMount: boot(
    "BOKY_OPENBAO_MOUNT",
    z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a mount name"),
  ),
  bwsAccessTokenFile: boot("BOKY_BWS_ACCESS_TOKEN_FILE"),
  bwsProjectId: boot(
    "BOKY_BWS_PROJECT_ID",
    z.string().regex(/^[A-Za-z0-9-]{1,128}$/, "must be a project id"),
  ),
  vaultKeyRef: boot(
    "BOKY_VAULT_KEY_REF",
    z
      .string()
      .regex(/^(env|bao):/, "must be env:NAME or bao:path#field")
      .max(300),
  ),
  httpRequestAllow: boot(
    "BOKY_HTTP_REQUEST_ALLOW",
    z
      .string()
      .max(4096)
      .transform((raw) =>
        raw
          .split(",")
          .map((e) => e.trim())
          .filter((e) => e !== ""),
      )
      .refine((list) => {
        try {
          egressPolicy(list);
          return true;
        } catch {
          return false;
        }
      }, "must be comma-separated addresses or CIDR ranges"),
  ),
  hubNode: boot("BOKY_HUB_NODE", z.enum(["on", "off"])),

  logLevel: rt("BOKY_LOG_LEVEL", z.enum(LOG_LEVELS)),
  xaiClientId: rt("BOKY_XAI_CLIENT_ID", XaiClientIdString),
  subscriptionsOff: rt(
    "BOKY_SUBSCRIPTIONS_OFF",
    z.array(SubscriptionName).max(16),
    SubscriptionList,
  ),
  memoryProvider: rt("BOKY_MEMORY_PROVIDER", MemoryProviderEnum),
  // M-06: shape check runs only when Hindsight is the active provider.
  hindsightLlmProvider: rt(
    "HINDSIGHT_LLM_PROVIDER",
    HindsightProviderString,
    z.string(),
  ),
  hindsightLlmModel: rt(
    "HINDSIGHT_LLM_MODEL",
    HindsightModelString,
    z.string(),
  ),
  memoryWriteApproval: rt("BOKY_MEMORY_WRITE_APPROVAL", z.boolean(), Flag),
  claudeCodeAuth: rt("BOKY_CLAUDE_CODE_AUTH", BillingAuthEnum),
  codexAuth: rt("BOKY_CODEX_AUTH", BillingAuthEnum),
  runtimeDenyAccounts: rt(
    "BOKY_RUNTIME_DENY_ACCOUNTS",
    z
      .array(z.string().transform((e) => e.trim().toLowerCase()))
      .pipe(z.array(z.email()).max(64)),
    z
      .string()
      .max(4096)
      .transform((raw) =>
        raw
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e !== ""),
      )
      .pipe(z.array(z.email()).max(64)),
  ),
  webSearchUrl: rt("BOKY_WEB_SEARCH_URL", MemoryUrlString, MemoryUrlString, {
    url: true,
  }),
  pushSubject: rt("BOKY_PUSH_SUBJECT", PushSubjectString, PushSubjectString, {
    url: true,
  }),
  sessionTokenBudget: rt(
    "BOKY_SESSION_TOKEN_BUDGET",
    z.number().int().min(1).max(999_999_999_999),
    intEnv(
      /^\d{1,12}$/,
      "must be a whole number of tokens",
      z.number().int().min(1),
    ),
  ),
  modelPrices: rt(
    "BOKY_MODEL_PRICES",
    z.unknown().transform((raw, ctx): PriceTable => {
      const encoded = JSON.stringify(raw);
      if (encoded === undefined || encoded.length > 32_768) {
        ctx.issues.push({
          code: "custom",
          message: "must serialize to JSON within 32768 bytes",
          input: raw,
        });
        return z.NEVER;
      }
      try {
        return parsePriceTableValue(raw);
      } catch (err) {
        ctx.issues.push({
          code: "custom",
          message: err instanceof Error ? err.message : "is invalid",
          input: raw,
        });
        return z.NEVER;
      }
    }),
    z.string().max(32_768),
  ),
  projectMaxWorkers: rt(
    "BOKY_PROJECT_MAX_WORKERS",
    z.number().int().min(1).max(16),
    intEnv(
      /^\d{1,3}$/,
      "must be a whole number of workers",
      z.number().int().min(1).max(16),
    ),
  ),
  fileMaxBytes: rt(
    "BOKY_FILE_MAX_BYTES",
    z.number().int().min(1).max(LIMITS.fileBytes),
    intEnv(/^\d{1,10}$/, "must be a whole number of bytes", z.number().int()),
  ),
  uploadMaxBytes: rt(
    "BOKY_UPLOAD_MAX_BYTES",
    z.number().int().min(1).max(LIMITS.fileBytes),
    intEnv(/^\d{1,10}$/, "must be a whole number of bytes", z.number().int()),
  ),
  projectHostDevice: rt("BOKY_PROJECT_HOST_DEVICE", DeviceId),
} as const satisfies Record<string, ConfigFieldDef>;

type Fields = typeof CONFIG_FIELDS;
export type ConfigKey = keyof Fields;
export type BootstrapConfigKey = {
  [K in ConfigKey]: Fields[K]["layer"] extends "bootstrap" ? K : never;
}[ConfigKey];
export type SecretConfigKey = {
  [K in ConfigKey]: Fields[K] extends { secret: true } ? K : never;
}[ConfigKey];

const ALL_KEYS = Object.keys(CONFIG_FIELDS) as ConfigKey[];

export const ENV = Object.fromEntries(
  ALL_KEYS.map((k) => [k, CONFIG_FIELDS[k].env]),
) as { readonly [K in ConfigKey]: Fields[K]["env"] };

export const BOOTSTRAP_KEYS = ALL_KEYS.filter(
  (k): k is BootstrapConfigKey => CONFIG_FIELDS[k].layer === "bootstrap",
);
export const RUNTIME_KEYS = RUNTIME_CONFIG_KEYS;
export const SECRET_KEYS = ALL_KEYS.filter(
  (k): k is SecretConfigKey =>
    "secret" in CONFIG_FIELDS[k] && CONFIG_FIELDS[k].secret === true,
);

const URL_DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set(
  ALL_KEYS.filter((k) => "url" in CONFIG_FIELDS[k] && CONFIG_FIELDS[k].url),
);
const BOOTSTRAP_KEY_SET: ReadonlySet<string> = new Set(BOOTSTRAP_KEYS);
const RUNTIME_KEY_SET: ReadonlySet<string> = new Set(RUNTIME_KEYS);
const BOOTSTRAP_ENV_NAMES: ReadonlySet<string> = new Set(
  BOOTSTRAP_KEYS.map((k) => ENV[k]),
);

type _AssertPartitionExact =
  Exclude<ConfigKey, BootstrapConfigKey | RuntimeConfigKey> extends never
    ? Exclude<BootstrapConfigKey | RuntimeConfigKey, ConfigKey> extends never
      ? true
      : never
    : never;
const _PARTITION_EXHAUSTIVE: _AssertPartitionExact = true;
void _PARTITION_EXHAUSTIVE;

export interface ConfigSpec {
  readonly key: ConfigKey;
  readonly env: (typeof ENV)[ConfigKey];
  readonly layer: ConfigLayer;
  readonly secret: boolean;
}

export const CONFIG_SPECS: Readonly<Record<ConfigKey, ConfigSpec>> =
  Object.fromEntries(
    ALL_KEYS.map((key) => {
      const def = CONFIG_FIELDS[key];
      return [
        key,
        {
          key,
          env: def.env,
          layer: def.layer,
          secret: "secret" in def && def.secret === true,
        } satisfies ConfigSpec,
      ];
    }),
  ) as Readonly<Record<ConfigKey, ConfigSpec>>;

export function sanitizeConfigValueForDisplay(
  key: ConfigKey,
  value: ConfigSettingValue,
): ConfigSettingValue {
  if (CONFIG_SPECS[key].secret) {
    return value !== null ? REDACTED_VALUE : null;
  }
  if (typeof value === "string" && URL_DIAGNOSTIC_KEYS.has(key)) {
    return sanitizeDiagnosticUrl(value);
  }
  return value;
}

export type ConfigProvenance = Record<ConfigKey, ConfigProvenanceEntry>;

export interface ResolvedConfig {
  config: HubConfig;
  provenance: ConfigProvenance;
}

export interface ResolveConfigInput {
  env?: Record<string, string | undefined>;
  settings?: Record<string, unknown>;
  bundledAndroidDir?: string;
}

type RuntimeValueMap = {
  [K in RuntimeConfigKey]: z.output<Fields[K]["settingSchema"]>;
};
type PartialRuntimeValues = Partial<RuntimeValueMap>;

export function validateRuntimeSettingValue<K extends RuntimeConfigKey>(
  key: K,
  value: unknown,
): RuntimeValueMap[K] {
  if (!RUNTIME_KEY_SET.has(key)) {
    throw new ConfigError(
      `settings.${String(key)}: not a writable runtime configuration key`,
    );
  }
  const parsed = CONFIG_FIELDS[key].settingSchema.safeParse(value);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? "is invalid";
    throw new ConfigError(`settings.${key}: ${msg}`);
  }
  return parsed.data as RuntimeValueMap[K];
}

function parseSettingsLayer(
  settings: Record<string, unknown>,
): PartialRuntimeValues {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) continue;
    if (
      BOOTSTRAP_KEY_SET.has(key) ||
      BOOTSTRAP_ENV_NAMES.has(key) ||
      key.startsWith("BOKY_SECRET_")
    ) {
      throw new ConfigError(
        `settings.${key}: bootstrap setting is env-only and cannot be overridden in the database`,
      );
    }
    if (!RUNTIME_KEY_SET.has(key)) {
      throw new ConfigError(
        `settings.${key}: unknown runtime configuration key`,
      );
    }
    out[key] = validateRuntimeSettingValue(key as RuntimeConfigKey, value);
  }
  return out as PartialRuntimeValues;
}

function isRealDirectory(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

type ParsedBootstrap = Pick<
  HubConfig,
  | "host"
  | "port"
  | "dataDir"
  | "runtimeEnv"
  | "uiDir"
  | "resourcesDir"
  | "mobileDir"
  | "nodeDir"
  | "androidDir"
  | "allowedOrigins"
  | "token"
  | "tokenSource"
  | "tlsTerminatedUpstream"
  | "recoverOwner"
  | "maxBodyBytes"
  | "ws"
  | "vault"
  | "externalSecrets"
  | "httpRequestAllow"
  | "hubNode"
> & {
  trustedProxyHops: number;
  mnemosyneBin?: string;
  hindsightUrl?: string;
  hindsightApiKey?: string;
  webSearch?: "brave" | "tavily" | "searxng" | "none";
  webSearchApiKey?: string;
  envPresent: Set<BootstrapConfigKey>;
};

interface ConfigOrigin {
  bootstrap: ParsedBootstrap;
  envRuntime: PartialRuntimeValues;
  lockedRuntime?: PartialRuntimeValues;
}

const configOrigins = new WeakMap<HubConfig, ConfigOrigin>();

function provenanceEntry(
  key: ConfigKey,
  source: ConfigSource,
  rawDisplay: ConfigSettingValue,
): ConfigProvenanceEntry {
  const spec = CONFIG_SPECS[key];
  return {
    key,
    env: spec.env,
    layer: spec.layer,
    source,
    redacted: spec.secret,
    value: sanitizeConfigValueForDisplay(key, rawDisplay),
    restartRequired: false,
  };
}

function buildConfigAndProvenance(
  bootstrap: ParsedBootstrap,
  envRuntime: PartialRuntimeValues,
  dbRuntime: PartialRuntimeValues,
  lockedRuntime?: PartialRuntimeValues,
  options: { skipBindGuard?: boolean } = {},
): ResolvedConfig {
  const pick = <K extends RuntimeConfigKey>(
    key: K,
  ): { value: RuntimeValueMap[K] | undefined; source: ConfigSource } => {
    if (lockedRuntime && Object.hasOwn(lockedRuntime, key)) {
      return { value: lockedRuntime[key], source: "env" };
    }
    if (Object.hasOwn(envRuntime, key)) {
      return { value: envRuntime[key], source: "env" };
    }
    if (Object.hasOwn(dbRuntime, key)) {
      return { value: dbRuntime[key], source: "settings" };
    }
    return { value: undefined, source: "default" };
  };

  const picked = Object.fromEntries(RUNTIME_KEYS.map((k) => [k, pick(k)])) as {
    [K in RuntimeConfigKey]: {
      value: RuntimeValueMap[K] | undefined;
      source: ConfigSource;
    };
  };

  const logLevel = picked.logLevel.value ?? "info";
  const xaiClientId = picked.xaiClientId.value;
  const subscriptionsOff = picked.subscriptionsOff.value ?? [];
  const memoryWriteApproval = picked.memoryWriteApproval.value ?? false;
  const claudeCodeAuth = picked.claudeCodeAuth.value ?? "subscription";
  const codexAuth = picked.codexAuth.value ?? "subscription";
  const denyAccounts = picked.runtimeDenyAccounts.value;

  const searchProvider = bootstrap.webSearch ?? "none";
  const searchUrl = picked.webSearchUrl.value;
  const searchKey = bootstrap.webSearchApiKey || undefined;
  if (searchProvider === "searxng" && !searchUrl) {
    throw new ConfigError(`${ENV.webSearch}=searxng needs ${ENV.webSearchUrl}`);
  }
  if (
    (searchProvider === "brave" || searchProvider === "tavily") &&
    !searchKey
  ) {
    throw new ConfigError(
      `${ENV.webSearch}=${searchProvider} needs ${ENV.webSearchApiKey}`,
    );
  }

  const hindsightUrl = bootstrap.hindsightUrl;
  const hindsightKey = bootstrap.hindsightApiKey;
  const memoryProvider =
    picked.memoryProvider.value ?? (hindsightUrl ? "hindsight" : "mnemosyne");
  if (memoryProvider === "hindsight" && !hindsightUrl) {
    throw new ConfigError(
      `${ENV.memoryProvider}=hindsight needs ${ENV.hindsightUrl}`,
    );
  }
  if (
    memoryProvider === "hindsight" &&
    hindsightUrl &&
    !hindsightKey &&
    !isLoopbackHost(new URL(hindsightUrl).hostname.replace(/^\[|\]$/g, ""))
  ) {
    throw new ConfigError(
      `${ENV.memoryProvider}=hindsight needs ${ENV.hindsightApiKey} unless Hindsight is on loopback: without one, anyone who can reach it can read every user's memory`,
    );
  }

  let extractionModel: { provider: string; model: string } | undefined;
  if (memoryProvider === "hindsight") {
    const provider = picked.hindsightLlmProvider.value ?? "openai";
    const model = picked.hindsightLlmModel.value ?? "gpt-5-mini";
    if (!HindsightProviderString.safeParse(provider).success) {
      throw new ConfigError(
        `${ENV.hindsightLlmProvider}: must be a provider name`,
      );
    }
    if (!HindsightModelString.safeParse(model).success) {
      throw new ConfigError(`${ENV.hindsightLlmModel}: must be a model name`);
    }
    extractionModel = { provider, model };
  }

  const pushSubject = picked.pushSubject.value ?? DEFAULT_PUSH_SUBJECT;
  const sessionTokenBudget = picked.sessionTokenBudget.value;
  const modelPrices = picked.modelPrices.value;
  const projectMaxWorkers =
    picked.projectMaxWorkers.value ?? DEFAULT_PROJECT_MAX_WORKERS;
  const fileMaxBytes = picked.fileMaxBytes.value ?? DEFAULT_FILE_MAX_BYTES;
  const uploadMaxBytes =
    picked.uploadMaxBytes.value ?? DEFAULT_UPLOAD_MAX_BYTES;
  const projectHostDevice = picked.projectHostDevice.value;

  const rawConfig: Record<string, unknown> = {
    host: bootstrap.host,
    port: bootstrap.port,
    dataDir: bootstrap.dataDir,
    uiDir: bootstrap.uiDir,
    allowedOrigins: bootstrap.allowedOrigins,
    token: bootstrap.token,
    tokenSource: bootstrap.tokenSource,
    tlsTerminatedUpstream: bootstrap.tlsTerminatedUpstream,
    trustedProxyHops: bootstrap.trustedProxyHops,
    recoverOwner: bootstrap.recoverOwner,
    logLevel,
    maxBodyBytes: bootstrap.maxBodyBytes,
    ws: { ...bootstrap.ws },
    vault: { ...bootstrap.vault },
    projectMaxWorkers,
    fileMaxBytes,
    uploadMaxBytes,
    hubNode: bootstrap.hubNode,
    subscriptions: {
      disabled: subscriptionsOff,
      clientIds: xaiClientId ? { xai: xaiClientId } : {},
    },
    push: { subject: pushSubject },
  };
  const optionalFields: Record<string, unknown> = {
    runtimeEnv: bootstrap.runtimeEnv,
    resourcesDir: bootstrap.resourcesDir,
    mobileDir: bootstrap.mobileDir,
    nodeDir: bootstrap.nodeDir,
    androidDir: bootstrap.androidDir,
    memoryWriteApproval: memoryWriteApproval ? true : undefined,
    claudeCodeAuth: claudeCodeAuth === "api-key" ? "api-key" : undefined,
    codexAuth: codexAuth === "api-key" ? "api-key" : undefined,
    runtimeDenyAccounts: denyAccounts?.length ? denyAccounts : undefined,
    externalSecrets: bootstrap.externalSecrets,
    sessionTokenBudget: sessionTokenBudget || undefined,
    projectHostDevice,
    modelPrices,
    httpRequestAllow: bootstrap.httpRequestAllow?.length
      ? bootstrap.httpRequestAllow
      : undefined,
    memory:
      memoryProvider === "hindsight" && hindsightUrl && extractionModel
        ? {
            provider: "hindsight",
            url: hindsightUrl,
            ...(hindsightKey ? { apiKey: hindsightKey } : {}),
            llmProvider: extractionModel.provider,
            llmModel: extractionModel.model,
          }
        : memoryProvider === "sqlite"
          ? { provider: "sqlite" }
          : memoryProvider === "mnemosyne"
            ? {
                provider: "mnemosyne",
                ...(bootstrap.mnemosyneBin
                  ? { bin: bootstrap.mnemosyneBin }
                  : {}),
              }
            : undefined,
    webSearch:
      searchProvider === "searxng" && searchUrl
        ? { provider: "searxng", url: searchUrl }
        : (searchProvider === "brave" || searchProvider === "tavily") &&
            searchKey
          ? { provider: searchProvider, apiKey: searchKey }
          : undefined,
  };
  for (const [k, v] of Object.entries(optionalFields)) {
    if (v !== undefined) rawConfig[k] = v;
  }
  const config = validateConfigInternal(
    rawConfig as unknown as HubConfig,
    options,
  );

  const displayOverrides: Partial<Record<ConfigKey, ConfigSettingValue>> = {
    allowedOrigins: config.allowedOrigins ? [...config.allowedOrigins] : null,
    token: REDACTED_VALUE,
    trustedProxyHops: config.trustedProxyHops ?? 0,
    vaultKeyFile: config.vault.secretFile,
    vaultKey: config.vault.envSecret ? REDACTED_VALUE : null,
    vaultKeyPrevious: config.vault.previousSecret ? REDACTED_VALUE : null,
    vaultKeyPreviousFile: config.vault.previousSecretFile ?? null,
    mnemosyneBin: bootstrap.mnemosyneBin ?? null,
    hindsightUrl: hindsightUrl ?? null,
    hindsightApiKey: hindsightKey ? REDACTED_VALUE : null,
    webSearch: searchProvider,
    webSearchApiKey: searchKey ? REDACTED_VALUE : null,
    secretsFile: config.externalSecrets?.envFile ?? null,
    openbaoAddr: config.externalSecrets?.openbao?.addr ?? null,
    openbaoTokenFile: config.externalSecrets?.openbao?.tokenFile ?? null,
    openbaoMount: config.externalSecrets?.openbao?.mount ?? "secret",
    bwsAccessTokenFile:
      config.externalSecrets?.bitwarden?.accessTokenFile ?? null,
    bwsProjectId: config.externalSecrets?.bitwarden?.projectId ?? null,
    vaultKeyRef: config.externalSecrets?.vaultKeyRef ?? null,
    httpRequestAllow: config.httpRequestAllow
      ? [...config.httpRequestAllow]
      : null,
    xaiClientId: xaiClientId ?? null,
    subscriptionsOff: [...subscriptionsOff],
    memoryProvider,
    hindsightLlmProvider:
      extractionModel?.provider ??
      picked.hindsightLlmProvider.value ??
      "openai",
    hindsightLlmModel:
      extractionModel?.model ?? picked.hindsightLlmModel.value ?? "gpt-5-mini",
    memoryWriteApproval,
    claudeCodeAuth,
    codexAuth,
    runtimeDenyAccounts: denyAccounts ? [...denyAccounts] : [],
    webSearchUrl: searchUrl ?? null,
    pushSubject,
    modelPrices: modelPrices ? { ...modelPrices } : null,
  };

  const provenance = {} as ConfigProvenance;
  for (const key of ALL_KEYS) {
    const src =
      CONFIG_FIELDS[key].layer === "runtime"
        ? picked[key as RuntimeConfigKey].source
        : key === "token"
          ? config.tokenSource === "env"
            ? "env"
            : "default"
          : bootstrap.envPresent.has(key as BootstrapConfigKey)
            ? "env"
            : "default";
    const val = Object.hasOwn(displayOverrides, key)
      ? (displayOverrides[key] as ConfigSettingValue)
      : (((config as unknown as Record<string, unknown>)[key] ??
          null) as ConfigSettingValue);
    provenance[key] = provenanceEntry(key, src, val);
  }

  configOrigins.set(config, {
    bootstrap,
    envRuntime,
    ...(lockedRuntime ? { lockedRuntime } : {}),
  });

  return { config, provenance };
}

export function resolveConfig(input: ResolveConfigInput = {}): ResolvedConfig {
  const env = input.env ?? process.env;
  const settings = input.settings ?? {};
  const bootEnvPresent = new Set<BootstrapConfigKey>();
  const problems: string[] = [];
  const parsed: Record<string, unknown> = {};

  for (const key of ALL_KEYS) {
    const def = CONFIG_FIELDS[key];
    const raw = env[def.env]?.trim();
    if (!raw) continue;
    const res = def.envSchema.safeParse(raw);
    if (!res.success) {
      for (const issue of res.error.issues) {
        problems.push(`${def.env}: ${issue.message}`);
      }
      continue;
    }
    parsed[key] = res.data;
    if (def.layer === "bootstrap") {
      bootEnvPresent.add(key as BootstrapConfigKey);
    }
  }

  if (problems.length > 0) {
    throw new ConfigError(`invalid configuration\n  ${problems.join("\n  ")}`);
  }

  const dbRuntime = parseSettingsLayer(settings);

  const pairCheck = (a: unknown, b: unknown, envA: string, envB: string) => {
    if ((a === undefined) !== (b === undefined)) {
      throw new ConfigError(
        `invalid configuration\n  ${envA} and ${envB} go together`,
      );
    }
  };
  const openbaoAddr = parsed.openbaoAddr as string | undefined;
  const openbaoTokenFile = parsed.openbaoTokenFile as string | undefined;
  pairCheck(
    openbaoAddr,
    openbaoTokenFile,
    ENV.openbaoAddr,
    ENV.openbaoTokenFile,
  );
  const bwsAccessTokenFile = parsed.bwsAccessTokenFile as string | undefined;
  const bwsProjectId = parsed.bwsProjectId as string | undefined;
  pairCheck(
    bwsAccessTokenFile,
    bwsProjectId,
    ENV.bwsAccessTokenFile,
    ENV.bwsProjectId,
  );

  const vaultKeyPrevious = parsed.vaultKeyPrevious as string | undefined;
  const vaultKeyPreviousFile = parsed.vaultKeyPreviousFile as
    | string
    | undefined;
  if (vaultKeyPrevious && vaultKeyPreviousFile) {
    throw new ConfigError(
      `set ${ENV.vaultKeyPrevious} or ${ENV.vaultKeyPreviousFile}, not both`,
    );
  }

  const envVars: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("BOKY_SECRET_") && value) envVars[name] = value;
  }
  const externalSecrets = compactObj({
    envFile: parsed.secretsFile
      ? resolve(parsed.secretsFile as string)
      : undefined,
    openbao:
      openbaoAddr && openbaoTokenFile
        ? {
            addr: openbaoAddr.replace(/\/+$/, ""),
            tokenFile: resolve(openbaoTokenFile),
            mount: (parsed.openbaoMount as string | undefined) ?? "secret",
          }
        : undefined,
    bitwarden:
      bwsAccessTokenFile && bwsProjectId
        ? {
            accessTokenFile: resolve(bwsAccessTokenFile),
            projectId: bwsProjectId,
          }
        : undefined,
    vaultKeyRef: parsed.vaultKeyRef as string | undefined,
    envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
  }) as ExternalSecretsConfig;

  const token = parsed.token as string | undefined;
  const vaultKeyFile = parsed.vaultKeyFile as string | undefined;
  const fallbackAndroidDir = input.bundledAndroidDir ?? BUNDLED_ANDROID_DIR;
  const androidDir = parsed.androidDir
    ? resolve(parsed.androidDir as string)
    : isRealDirectory(fallbackAndroidDir)
      ? resolve(fallbackAndroidDir)
      : undefined;
  const httpRequestAllow = parsed.httpRequestAllow as string[] | undefined;

  const bootstrap: ParsedBootstrap = {
    host: (parsed.host as string | undefined) ?? DEFAULT_HOST,
    port: (parsed.port as number | undefined) ?? DEFAULT_PORT,
    dataDir: resolve((parsed.dataDir as string | undefined) ?? "data"),
    runtimeEnv: hubChildEnv(env),
    uiDir: resolve((parsed.uiDir as string | undefined) ?? DEFAULT_UI_DIR),
    allowedOrigins: parsed.allowedOrigins as string[] | undefined,
    token: token ?? generateToken(),
    tokenSource: token ? "env" : "generated",
    tlsTerminatedUpstream:
      (parsed.tlsTerminatedUpstream as boolean | undefined) ?? false,
    trustedProxyHops: (parsed.trustedProxyHops as number | undefined) ?? 0,
    recoverOwner: (parsed.recoverOwner as boolean | undefined) ?? false,
    maxBodyBytes: LIMITS.frameBytes,
    ws: { ...DEFAULT_WS },
    vault: {
      secretFile: resolve(vaultKeyFile ?? DEFAULT_VAULT_KEY_FILE),
      secretFileRequired: vaultKeyFile !== undefined,
      envSecret: parsed.vaultKey as string | undefined,
      ...compactObj({
        previousSecret: vaultKeyPrevious,
        previousSecretFile: vaultKeyPreviousFile
          ? resolve(vaultKeyPreviousFile)
          : undefined,
      }),
    },
    hubNode: parsed.hubNode !== "off",
    envPresent: bootEnvPresent,
    ...compactObj({
      resourcesDir: parsed.resourcesDir
        ? resolve(parsed.resourcesDir as string)
        : undefined,
      mobileDir: parsed.mobileDir
        ? resolve(parsed.mobileDir as string)
        : undefined,
      nodeDir: parsed.nodeDir ? resolve(parsed.nodeDir as string) : undefined,
      androidDir,
      externalSecrets:
        Object.keys(externalSecrets).length > 0 ? externalSecrets : undefined,
      mnemosyneBin: parsed.mnemosyneBin as string | undefined,
      hindsightUrl: parsed.hindsightUrl as string | undefined,
      hindsightApiKey: parsed.hindsightApiKey as string | undefined,
      webSearch: parsed.webSearch as
        | "brave"
        | "tavily"
        | "searxng"
        | "none"
        | undefined,
      webSearchApiKey: parsed.webSearchApiKey as string | undefined,
      httpRequestAllow: httpRequestAllow?.length ? httpRequestAllow : undefined,
    }),
  };

  const envRuntime: PartialRuntimeValues = {};
  for (const key of RUNTIME_KEYS) {
    if (!Object.hasOwn(parsed, key)) continue;
    if (key === "modelPrices") {
      try {
        envRuntime.modelPrices = parsePriceTable(parsed.modelPrices as string);
      } catch (err) {
        throw new ConfigError(
          `${ENV.modelPrices}: ${err instanceof Error ? err.message : "is invalid"}`,
        );
      }
    } else {
      (envRuntime as Record<string, unknown>)[key] = parsed[key];
    }
  }

  return buildConfigAndProvenance(bootstrap, envRuntime, dbRuntime);
}

function compactObj<T extends Record<string, unknown>>(
  obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function bootstrapFromConfig(
  config: HubConfig,
  envPresent: Set<BootstrapConfigKey>,
  webSearchOverride?: "brave" | "tavily" | "searxng" | "none",
): ParsedBootstrap {
  const mnemosyneBin =
    config.memory?.provider === "mnemosyne" ? config.memory.bin : undefined;
  const hindsightUrl =
    config.memory?.provider === "hindsight" ? config.memory.url : undefined;
  const hindsightApiKey =
    config.memory?.provider === "hindsight" ? config.memory.apiKey : undefined;
  const webSearch = webSearchOverride ?? config.webSearch?.provider;
  const webSearchApiKey =
    config.webSearch &&
    (config.webSearch.provider === "brave" ||
      config.webSearch.provider === "tavily")
      ? config.webSearch.apiKey
      : undefined;

  return {
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    uiDir: config.uiDir,
    allowedOrigins: config.allowedOrigins,
    token: config.token,
    tokenSource: config.tokenSource,
    tlsTerminatedUpstream: config.tlsTerminatedUpstream,
    trustedProxyHops: config.trustedProxyHops ?? 0,
    recoverOwner: config.recoverOwner,
    maxBodyBytes: config.maxBodyBytes,
    ws: { ...config.ws },
    vault: { ...config.vault },
    hubNode: config.hubNode,
    envPresent,
    ...compactObj({
      runtimeEnv: config.runtimeEnv,
      resourcesDir: config.resourcesDir,
      mobileDir: config.mobileDir,
      nodeDir: config.nodeDir,
      androidDir: config.androidDir,
      externalSecrets: config.externalSecrets,
      mnemosyneBin,
      hindsightUrl,
      hindsightApiKey,
      webSearch,
      webSearchApiKey,
      httpRequestAllow: config.httpRequestAllow,
    }),
  };
}

function runtimeFromConfig(
  config: HubConfig,
  overrides?: Record<string, unknown>,
): PartialRuntimeValues {
  const has = (k: string) =>
    overrides === undefined || Object.hasOwn(overrides, k);
  const all = overrides === undefined;
  const out: PartialRuntimeValues = {};
  if (has("logLevel") && (!all || config.logLevel !== "info"))
    out.logLevel = config.logLevel;
  if (has("subscriptions")) {
    if (config.subscriptions?.clientIds.xai)
      out.xaiClientId = config.subscriptions.clientIds.xai;
    if (!all ? config.subscriptions : config.subscriptions?.disabled.length)
      out.subscriptionsOff = [...(config.subscriptions?.disabled ?? [])];
  }
  if (has("memory")) {
    if (config.memory === undefined) out.memoryProvider = "none";
    else if (config.memory.provider === "sqlite") out.memoryProvider = "sqlite";
    else if (config.memory.provider === "mnemosyne" && !all)
      out.memoryProvider = "mnemosyne";
    else if (config.memory.provider === "hindsight") {
      out.memoryProvider = "hindsight";
      if (!all || config.memory.llmProvider !== "openai")
        out.hindsightLlmProvider = config.memory.llmProvider;
      if (!all || config.memory.llmModel !== "gpt-5-mini")
        out.hindsightLlmModel = config.memory.llmModel;
    }
  }
  if (has("memoryWriteApproval") && (!all || config.memoryWriteApproval))
    out.memoryWriteApproval = Boolean(config.memoryWriteApproval);
  if (has("claudeCodeAuth") && (!all || config.claudeCodeAuth))
    out.claudeCodeAuth = config.claudeCodeAuth ?? "subscription";
  if (has("codexAuth") && (!all || config.codexAuth))
    out.codexAuth = config.codexAuth ?? "subscription";
  if (
    has("runtimeDenyAccounts") &&
    (!all || config.runtimeDenyAccounts?.length)
  )
    out.runtimeDenyAccounts = [...(config.runtimeDenyAccounts ?? [])];
  if (has("webSearch") && config.webSearch?.provider === "searxng")
    out.webSearchUrl = config.webSearch.url;
  if (has("push") && (!all || config.push.subject !== DEFAULT_PUSH_SUBJECT))
    out.pushSubject = config.push.subject;
  if (has("sessionTokenBudget") && config.sessionTokenBudget !== undefined)
    out.sessionTokenBudget = config.sessionTokenBudget;
  if (has("modelPrices") && config.modelPrices !== undefined)
    out.modelPrices = config.modelPrices;
  if (
    has("projectMaxWorkers") &&
    (!all || config.projectMaxWorkers !== DEFAULT_PROJECT_MAX_WORKERS)
  )
    out.projectMaxWorkers = config.projectMaxWorkers;
  if (
    has("fileMaxBytes") &&
    (!all || config.fileMaxBytes !== DEFAULT_FILE_MAX_BYTES)
  )
    out.fileMaxBytes = config.fileMaxBytes;
  if (
    has("uploadMaxBytes") &&
    (!all || config.uploadMaxBytes !== DEFAULT_UPLOAD_MAX_BYTES)
  )
    out.uploadMaxBytes = config.uploadMaxBytes;
  if (has("projectHostDevice") && config.projectHostDevice !== undefined)
    out.projectHostDevice = config.projectHostDevice;
  return out;
}

function originFromConfig(config: HubConfig): ConfigOrigin {
  const existing = configOrigins.get(config);
  if (existing) return existing;

  const envPresent = new Set<BootstrapConfigKey>();
  const bootstrap = bootstrapFromConfig(config, envPresent);
  const presentChecks: [BootstrapConfigKey, unknown][] = [
    ["host", config.host !== DEFAULT_HOST],
    ["port", config.port !== DEFAULT_PORT],
    ["token", config.tokenSource === "env"],
    ["allowedOrigins", config.allowedOrigins !== undefined],
    ["tlsTerminatedUpstream", config.tlsTerminatedUpstream],
    ["trustedProxyHops", config.trustedProxyHops],
    ["recoverOwner", config.recoverOwner],
    ["resourcesDir", config.resourcesDir !== undefined],
    ["mobileDir", config.mobileDir !== undefined],
    ["nodeDir", config.nodeDir !== undefined],
    ["androidDir", config.androidDir !== undefined],
    ["vaultKeyFile", config.vault.secretFileRequired],
    ["vaultKey", config.vault.envSecret !== undefined],
    ["vaultKeyPrevious", config.vault.previousSecret !== undefined],
    ["vaultKeyPreviousFile", config.vault.previousSecretFile !== undefined],
    ["secretsFile", config.externalSecrets?.envFile],
    ["openbaoAddr", config.externalSecrets?.openbao],
    ["openbaoTokenFile", config.externalSecrets?.openbao],
    [
      "openbaoMount",
      config.externalSecrets?.openbao &&
        config.externalSecrets.openbao.mount !== "secret",
    ],
    ["bwsAccessTokenFile", config.externalSecrets?.bitwarden],
    ["bwsProjectId", config.externalSecrets?.bitwarden],
    ["vaultKeyRef", config.externalSecrets?.vaultKeyRef],
    ["httpRequestAllow", config.httpRequestAllow?.length],
    ["hubNode", !config.hubNode],
    ["mnemosyneBin", bootstrap.mnemosyneBin],
    ["hindsightUrl", bootstrap.hindsightUrl],
    ["hindsightApiKey", bootstrap.hindsightApiKey],
    ["webSearch", bootstrap.webSearch],
    ["webSearchApiKey", bootstrap.webSearchApiKey],
  ];
  for (const [k, on] of presentChecks) if (on) envPresent.add(k);

  const lockedRuntime = runtimeFromConfig(config);
  return {
    bootstrap,
    envRuntime: {},
    ...(Object.keys(lockedRuntime).length > 0 ? { lockedRuntime } : {}),
  };
}

export function registerTestConfigOrigin(
  merged: HubConfig,
  base: HubConfig,
  overrides: Partial<Omit<HubConfig, "ws">> & { ws?: Partial<WsConfig> },
): void {
  const baseOrigin = originFromConfig(base);
  const envPresent = new Set(baseOrigin.bootstrap.envPresent);
  if (merged.memory?.provider === "hindsight" && merged.memory.url) {
    envPresent.add("hindsightUrl");
  }
  if (merged.webSearch) envPresent.add("webSearch");

  const bootstrap = bootstrapFromConfig(
    merged,
    envPresent,
    "webSearch" in overrides
      ? (merged.webSearch?.provider ?? "none")
      : undefined,
  );
  const lockedRuntime = runtimeFromConfig(merged, overrides);
  configOrigins.set(merged, {
    bootstrap,
    envRuntime: { ...baseOrigin.envRuntime },
    ...(Object.keys(lockedRuntime).length > 0 ? { lockedRuntime } : {}),
  });
}

export function resolveConfigWithDbSettings(
  baseConfig: HubConfig,
  dbSettings: Record<string, unknown>,
): ResolvedConfig {
  const origin = originFromConfig(baseConfig);
  return buildConfigAndProvenance(
    origin.bootstrap,
    origin.envRuntime,
    parseSettingsLayer(dbSettings),
    origin.lockedRuntime,
    { skipBindGuard: true },
  );
}

function configValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => configValuesEqual(item, b[i]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  return (
    aKeys.length === Object.keys(bObj).length &&
    aKeys.every(
      (k) => Object.hasOwn(bObj, k) && configValuesEqual(aObj[k], bObj[k]),
    )
  );
}

export function formatProvenanceDiagnostics(
  active: ConfigProvenance,
  pending: ConfigProvenance = active,
): HubConfigDiagnostics {
  const entries = ([...ALL_KEYS].sort() as ConfigKey[]).map((key) => {
    const activeEntry = active[key];
    const pendingEntry = pending[key];
    const spec = CONFIG_SPECS[key];
    const activeValue = sanitizeConfigValueForDisplay(key, activeEntry.value);
    const pendingValue = sanitizeConfigValueForDisplay(key, pendingEntry.value);
    const restartRequired = !configValuesEqual(activeValue, pendingValue);
    return {
      key,
      env: spec.env,
      layer: spec.layer,
      source: activeEntry.source,
      redacted: spec.secret,
      value: activeValue,
      restartRequired,
      ...(restartRequired
        ? { pendingSource: pendingEntry.source, pendingValue }
        : {}),
    };
  });
  return {
    entries,
    restartRequired: entries.some((e) => e.restartRequired),
  };
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): HubConfig {
  return resolveConfig({ env }).config;
}

export function validateConfig(config: HubConfig): HubConfig {
  return validateConfigInternal(config);
}

function validateConfigInternal(
  config: HubConfig,
  options: { skipBindGuard?: boolean } = {},
): HubConfig {
  if (
    !options.skipBindGuard &&
    !isLoopbackHost(config.host) &&
    !config.tlsTerminatedUpstream
  ) {
    throw new ConfigError(
      `refusing to bind ${config.host}: the Hub speaks plain HTTP and WebSocket, so it only ` +
        `listens on loopback by itself.\n` +
        `  - To use it from other machines, put a TLS-terminating proxy, tunnel or private network ` +
        `(Caddy, Cloudflare Tunnel, Tailscale) in front, make that the only way to reach this port, ` +
        `and set ${ENV.tlsTerminatedUpstream}=1.\n` +
        `  - Otherwise leave ${ENV.host} at ${DEFAULT_HOST}.`,
    );
  }
  if (
    config.token.length < MIN_TOKEN_LENGTH ||
    config.token.length > LIMITS.token
  ) {
    throw new ConfigError(
      `${ENV.token} must be ${MIN_TOKEN_LENGTH} to ${LIMITS.token} characters`,
    );
  }
  const ui = resolve(config.uiDir);
  const data = resolve(config.dataDir);
  const withSep = ui.endsWith(sep) ? ui : ui + sep;
  if (data === ui || data.startsWith(withSep)) {
    throw new ConfigError(
      `${ENV.dataDir} must not be inside ${ENV.uiDir}: the UI directory is served to anyone`,
    );
  }
  const { ws } = config;
  const ranges: [string, number, number, number][] = [
    ["ws.authTimeoutMs", ws.authTimeoutMs, 1, MAX_AUTH_TIMEOUT_MS],
    ["ws.heartbeatMs", ws.heartbeatMs, 10, 60_000],
    ["ws.maxInvalidFrames", ws.maxInvalidFrames, 1, 10],
    ["ws.maxPreAuthFrames", ws.maxPreAuthFrames, 3, 64],
    ["ws.maxInflightRequests", ws.maxInflightRequests, 1, 256],
    ["ws.clientFramesPerSecond", ws.clientFramesPerSecond, 1, 10_000],
    ["ws.nodeFramesPerSecond", ws.nodeFramesPerSecond, 1, 10_000],
    ["maxBodyBytes", config.maxBodyBytes, 1, MAX_BODY_BYTES],
    ["port", config.port, 0, 65535],
    ["projectMaxWorkers", config.projectMaxWorkers, 1, 16],
    ["fileMaxBytes", config.fileMaxBytes, 1, LIMITS.fileBytes],
    ["uploadMaxBytes", config.uploadMaxBytes, 1, LIMITS.fileBytes],
  ];
  for (const [name, value, min, max] of ranges) {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ConfigError(
        `${name} must be a whole number from ${min} to ${max}`,
      );
    }
  }
  return config;
}
