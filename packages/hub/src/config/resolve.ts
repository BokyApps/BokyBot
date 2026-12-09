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

/**
 * Hub configuration, partitioned into two explicit layers (RF-14):
 *
 * - **Layer 1 (`bootstrap`, env-only):** settings required before SQLite/vault open or
 *   holding secrets, host binary paths, or network/TLS/SSRF trust boundaries. NEVER
 *   overridable from the database or RPC.
 * - **Layer 2 (`runtime`, DB-backed with env override):** operator policy knobs (budgets,
 *   file/upload caps, worker caps, recall/search/runtime/push policy). Resolved with strict
 *   precedence **`env > settings > default`** (no `hub.toml`).
 */
export const ENV = {
  host: "BOKY_HOST",
  port: "BOKY_PORT",
  dataDir: "BOKY_DATA_DIR",
  uiDir: "BOKY_UI_DIR",
  mobileDir: "BOKY_MOBILE_DIR",
  nodeDir: "BOKY_NODE_DIR",
  androidDir: "BOKY_ANDROID_DIR",
  allowedOrigins: "BOKY_ALLOWED_ORIGINS",
  token: "BOKY_TOKEN",
  tlsTerminatedUpstream: "BOKY_TLS_TERMINATED_UPSTREAM",
  trustedProxyHops: "BOKY_TRUSTED_PROXY_HOPS",
  recoverOwner: "BOKY_RECOVER_OWNER",
  logLevel: "BOKY_LOG_LEVEL",
  vaultKeyFile: "BOKY_VAULT_KEY_FILE",
  vaultKey: "BOKY_VAULT_KEY",
  vaultKeyPrevious: "BOKY_VAULT_KEY_PREVIOUS",
  vaultKeyPreviousFile: "BOKY_VAULT_KEY_PREVIOUS_FILE",
  xaiClientId: "BOKY_XAI_CLIENT_ID",
  subscriptionsOff: "BOKY_SUBSCRIPTIONS_OFF",
  memoryProvider: "BOKY_MEMORY_PROVIDER",
  mnemosyneBin: "BOKY_MNEMOSYNE_BIN",
  cliProxy: "BOKY_CLIPROXY",
  cliProxyBin: "BOKY_CLIPROXY_BIN",
  hindsightUrl: "BOKY_HINDSIGHT_URL",
  hindsightApiKey: "BOKY_HINDSIGHT_API_KEY",
  // M-06: Hindsight's own extraction LLM. These keep Hindsight's names (compose forwards
  // them to that container) but are read here too, so the Hub validates the operator's
  // choice and says out loud that it is a second egress independent of the bot's model.
  hindsightLlmProvider: "HINDSIGHT_LLM_PROVIDER",
  hindsightLlmModel: "HINDSIGHT_LLM_MODEL",
  memoryWriteApproval: "BOKY_MEMORY_WRITE_APPROVAL",
  claudeCodeAuth: "BOKY_CLAUDE_CODE_AUTH",
  codexAuth: "BOKY_CODEX_AUTH",
  runtimeDenyAccounts: "BOKY_RUNTIME_DENY_ACCOUNTS",
  webSearch: "BOKY_WEB_SEARCH",
  webSearchUrl: "BOKY_WEB_SEARCH_URL",
  webSearchApiKey: "BOKY_WEB_SEARCH_API_KEY",
  pushSubject: "BOKY_PUSH_SUBJECT",
  secretsFile: "BOKY_SECRETS_FILE",
  openbaoAddr: "BOKY_OPENBAO_ADDR",
  openbaoTokenFile: "BOKY_OPENBAO_TOKEN_FILE",
  openbaoMount: "BOKY_OPENBAO_MOUNT",
  bwsAccessTokenFile: "BOKY_BWS_ACCESS_TOKEN_FILE",
  bwsProjectId: "BOKY_BWS_PROJECT_ID",
  vaultKeyRef: "BOKY_VAULT_KEY_REF",
  sessionTokenBudget: "BOKY_SESSION_TOKEN_BUDGET",
  modelPrices: "BOKY_MODEL_PRICES",
  httpRequestAllow: "BOKY_HTTP_REQUEST_ALLOW",
  projectMaxWorkers: "BOKY_PROJECT_MAX_WORKERS",
  fileMaxBytes: "BOKY_FILE_MAX_BYTES",
  uploadMaxBytes: "BOKY_UPLOAD_MAX_BYTES",
  projectHostDevice: "BOKY_PROJECT_HOST_DEVICE",
  hubNode: "BOKY_HUB_NODE",
} as const;

export type ConfigKey = keyof typeof ENV;

/**
 * Layer 1 — Bootstrap / network / storage / secret-ref / host-binary / trust-boundary keys.
 * Strictly env-only: NEVER overridable from `hub_config_settings` or RPC.
 * (`BOKY_SECRET_*` dynamic env vars are also Layer 1, env-only, and secret.)
 */
export const BOOTSTRAP_KEYS = [
  "host",
  "port",
  "dataDir",
  "uiDir",
  "mobileDir",
  "nodeDir",
  "androidDir",
  "allowedOrigins",
  "token",
  "tlsTerminatedUpstream",
  "trustedProxyHops",
  "recoverOwner",
  "vaultKeyFile",
  "vaultKey",
  "vaultKeyPrevious",
  "vaultKeyPreviousFile",
  "mnemosyneBin",
  "cliProxyBin",
  "hindsightUrl",
  "hindsightApiKey",
  "webSearch",
  "webSearchApiKey",
  "secretsFile",
  "openbaoAddr",
  "openbaoTokenFile",
  "openbaoMount",
  "bwsAccessTokenFile",
  "bwsProjectId",
  "vaultKeyRef",
  "httpRequestAllow",
  "hubNode",
] as const;

export type BootstrapConfigKey = (typeof BOOTSTRAP_KEYS)[number];

/**
 * Layer 2 — Runtime policy / operator knobs backed by `hub_config_settings` with strict
 * `env > settings > default` precedence.
 */
export const RUNTIME_KEYS = RUNTIME_CONFIG_KEYS;

/** Keys whose values are secret material and MUST always be redacted in diagnostics. */
export const SECRET_KEYS = [
  "token",
  "vaultKey",
  "vaultKeyPrevious",
  "hindsightApiKey",
  "webSearchApiKey",
] as const;

export type SecretConfigKey = (typeof SECRET_KEYS)[number];

/** Keys that hold URL/URI values whose userinfo, query, and fragment must never appear in diagnostics or audit logs. */
const URL_DIAGNOSTIC_KEYS: ReadonlySet<string> = new Set([
  "openbaoAddr",
  "hindsightUrl",
  "webSearchUrl",
  "pushSubject",
]);

/**
 * Defense-in-depth URL sanitizer for diagnostics and audit entries: strips userinfo,
 * query strings, and fragments so a credential-bearing URL can never leak into logs or
 * RPC responses even if supplied programmatically.
 */
export function sanitizeDiagnosticUrl(raw: string): string {
  if (raw.startsWith("mailto:")) {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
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

/** Sanitizes a configuration value for diagnostics or audit output (redacts secrets and strips URL credentials/query). */
export function sanitizeConfigValueForDisplay(
  key: ConfigKey,
  value: ConfigSettingValue,
): ConfigSettingValue {
  const spec = CONFIG_SPECS[key];
  if (spec.secret) {
    return value !== null ? REDACTED_VALUE : null;
  }
  if (typeof value === "string" && URL_DIAGNOSTIC_KEYS.has(key)) {
    return sanitizeDiagnosticUrl(value);
  }
  return value;
}

const BOOTSTRAP_KEY_SET: ReadonlySet<string> = new Set(BOOTSTRAP_KEYS);
const RUNTIME_KEY_SET: ReadonlySet<string> = new Set(RUNTIME_KEYS);
const SECRET_KEY_SET: ReadonlySet<string> = new Set(SECRET_KEYS);
const BOOTSTRAP_ENV_NAMES: ReadonlySet<string> = new Set(
  BOOTSTRAP_KEYS.map((k) => ENV[k]),
);

/** Static compile-time exhaustiveness check: BOOTSTRAP_KEYS ∪ RUNTIME_KEYS === ConfigKey. */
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

/** Exhaustive classification metadata for every configuration variable in `ENV`. */
export const CONFIG_SPECS: Readonly<Record<ConfigKey, ConfigSpec>> =
  Object.fromEntries(
    (Object.keys(ENV) as ConfigKey[]).map((key) => [
      key,
      {
        key,
        env: ENV[key],
        layer: BOOTSTRAP_KEY_SET.has(key) ? "bootstrap" : "runtime",
        secret: SECRET_KEY_SET.has(key),
      } satisfies ConfigSpec,
    ]),
  ) as Readonly<Record<ConfigKey, ConfigSpec>>;

export const REDACTED_VALUE = "[redacted]" as const;

export type ConfigProvenance = Record<ConfigKey, ConfigProvenanceEntry>;

export interface ResolvedConfig {
  config: HubConfig;
  provenance: ConfigProvenance;
}

export interface ResolveConfigInput {
  env?: Record<string, string | undefined>;
  settings?: Record<string, unknown>;
  /** Optional bundled APK directory override (defaults to `BUNDLED_ANDROID_DIR`, for tests). */
  bundledAndroidDir?: string;
}

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8080;
export const MIN_TOKEN_LENGTH = 16;
/** The VAPID `sub` contact URI when `BOKY_PUSH_SUBJECT` is unset (H-31). */
export const DEFAULT_PUSH_SUBJECT = "mailto:admin@localhost";
/** Auth must complete within this long (PR-04). A config may only make it shorter. */
export const MAX_AUTH_TIMEOUT_MS = 10_000;
/** Where Docker (compose and swarm) mounts a secret named `boky_vault_key`. */
export const DEFAULT_VAULT_KEY_FILE = "/run/secrets/boky_vault_key";
/** The shape of a 32-byte key in base64 or base64url, with or without its one `=`. */
export const VAULT_KEY_BASE64 = /^[A-Za-z0-9+/_-]{43}=?$/;
const VAULT_KEY_MESSAGE =
  "must be 32 bytes, base64-encoded (openssl rand -base64 32)";

const DEFAULT_PROJECT_MAX_WORKERS = 4;
const DEFAULT_FILE_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/**
 * The OpenBao token goes to this address: https, or plain http to this machine only. Judged
 * on the parsed host, so `http://localhost@evil.example` and `http://127.0.0.1.evil.example`
 * don't pass (H-19 review L2). Query strings and fragments are also rejected so credentials
 * cannot ride on the address.
 */
function openbaoAddrOk(addr: string): boolean {
  if (addr.includes("?") || addr.includes("#")) return false;
  let u: URL;
  try {
    u = new URL(addr);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (u.search !== "" || u.hash !== "") return false;
  if (u.protocol === "https:") return true;
  const host = u.hostname;
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * Decodes a vault master key, or returns null. Only the CANONICAL spelling is accepted:
 * one alphabet (base64 or base64url, never a mix) and a last character whose unused low
 * bits are zero, so re-encoding the bytes gives back exactly the input. Decoders accept
 * several spellings of one key, and the logger can only redact the spellings it knows: a
 * key typed in a non-canonical one would slip past redaction. The vault applies the same
 * rule to the Docker secret's content.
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

/** Where the vault's master key comes from, before the data-dir fallback (H-15). */
export interface ExternalSecretsConfig {
  /** A `KEY=value` file the operator keeps (a Docker secret, `bws` output...). */
  envFile?: string;
  /** OpenBao (or Vault) KV v2. The token is read from a file, never from the environment. */
  openbao?: { addr: string; tokenFile: string; mount: string };
  /**
   * H-63: writing to Bitwarden Secrets Manager through the `bws` CLI. The access token
   * comes from a file, and secrets are created in `projectId`.
   */
  bitwarden?: { accessTokenFile: string; projectId: string };
  /** Where the vault's master key lives, as a ref (`env:NAME` or `bao:path#field`). */
  vaultKeyRef?: string;
  /**
   * The Hub's `BOKY_SECRET_*` environment variables (how `bws run` hands over Bitwarden
   * secrets). Nothing else from the environment is ever resolvable by a ref.
   */
  envVars?: Record<string, string>;
}

export interface VaultKeyConfig {
  /**
   * The Docker secret file. A missing file falls through to the next source... On Windows
   * the default path resolves to `C:\run\secrets\...`, which any local user can create, so
   * there the vault reads only a file that `BOKY_VAULT_KEY_FILE` named.
   */
  secretFile: string;
  /** ...unless `BOKY_VAULT_KEY_FILE` named it: then a missing file is an error. */
  secretFileRequired: boolean;
  /**
   * `BOKY_VAULT_KEY`, validated but still base64. Never log it. Named so the logger's
   * field filter redacts it even before the vault registers the key.
   */
  envSecret: string | undefined;
  /**
   * `BOKY_VAULT_KEY_PREVIOUS`, validated but still base64 (SEC-23): the key being rotated
   * away from. Rows sealed under it are re-sealed under the current key at startup.
   */
  previousSecret?: string;
  /**
   * `BOKY_VAULT_KEY_PREVIOUS_FILE`: the same key as a Docker secret, read when the vault
   * opens. Named, so a missing file is an error.
   */
  previousSecretFile?: string;
}

export interface WsConfig {
  /** A connection that hasn't authenticated after this long is closed. At most 10 s. */
  authTimeoutMs: number;
  /** Advertised in `*.hello`: either side pings after this much silence. */
  heartbeatMs: number;
  /** A connection is closed after this many invalid frames. */
  maxInvalidFrames: number;
  /** A connection is closed if it sends more frames than this before authenticating. */
  maxPreAuthFrames: number;
  /** Requests from one connection being handled at once. */
  maxInflightRequests: number;
  /**
   * Frames per second an authenticated connection may send, with bursts of twice that
   * (SEC-05). Nodes get more: they stream tool progress. Past it, requests are answered
   * `RateLimited` and notifications dropped; a peer that keeps going is closed.
   */
  clientFramesPerSecond: number;
  nodeFramesPerSecond: number;
}

/** Largest request body a config may allow (the default is `LIMITS.frameBytes`, 1 MiB). */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

export const DEFAULT_WS: Readonly<WsConfig> = {
  authTimeoutMs: MAX_AUTH_TIMEOUT_MS,
  heartbeatMs: 30_000,
  maxInvalidFrames: 3,
  maxPreAuthFrames: 20,
  maxInflightRequests: 64,
  clientFramesPerSecond: 50,
  nodeFramesPerSecond: 500,
};

export interface HubConfig {
  host: string;
  port: number;
  dataDir: string;
  /** DF-33: captured once; runtime children never inherit Hub credentials. */
  runtimeEnv?: Record<string, string>;
  uiDir: string;
  /**
   * U-21: where the mobile app's web build is, served at `/app/`. It is the browser build
   * of the phone app: the Hub serves it, so it shares the Hub's origin and can sign in
   * with the session cookie. Absent means the route is not there.
   */
  mobileDir?: string | undefined;
  /** D-11: where the node binaries the Hub serves to its installer are. */
  nodeDir?: string | undefined;
  /** AA-07a: where the Android APKs the Hub hands out are. Absent means the route is not there. */
  androidDir?: string | undefined;
  /**
   * Canonical origins (`https://hub.example.com`) allowed to open a browser WebSocket.
   * `undefined` means the default: the Hub's own loopback origins when bound to loopback,
   * otherwise none (so only non-browser peers can connect).
   */
  allowedOrigins: readonly string[] | undefined;
  /** The M1 bootstrap token. Never log it. */
  token: string;
  tokenSource: "env" | "generated";
  tlsTerminatedUpstream: boolean;
  /**
   * H-10: how many reverse proxies front the Hub, so sign-in throttling sees the client's
   * address in `X-Forwarded-For` instead of the proxy's. 0 (default) ignores the header.
   */
  trustedProxyHops?: number;
  /** H-10: drop the owner's login at start, reopening first-run setup (OQ-11, W-01). */
  recoverOwner: boolean;
  logLevel: LogLevel;
  /** Largest HTTP request body the Hub reads. Bigger ones get 413. */
  maxBodyBytes: number;
  ws: WsConfig;
  vault: VaultKeyConfig;
  /** M-04/M-05: long-term recall. Absent means none. */
  memory?: RecallConfig;
  /** OB-25: the bundled subscription proxy; absent means none runs. */
  cliProxy?: { bin?: string };
  /** SEC-25: stage every memory write for approval. Absent means only tainted or unattended ones. */
  memoryWriteApproval?: boolean;
  /**
   * DF-35: how Claude Code bills. `subscription` (the default) is the Hub-managed login and
   * serves only the owner's own bots; `api-key` uses the owner's Anthropic provider key.
   */
  claudeCodeAuth?: "subscription" | "api-key";
  /**
   * DF-36: how Codex bills. `subscription` (the default) is the ChatGPT login in the
   * Hub-managed `CODEX_HOME`; `api-key` uses the owner's OpenAI provider key from the vault.
   */
  codexAuth?: "subscription" | "api-key";
  /** DF-35: runtime account emails never used (the work account), lower-cased. */
  runtimeDenyAccounts?: string[];
  /** H-22: the `web_search` backend. Absent means the tool is not offered. */
  webSearch?:
    | { provider: "brave" | "tavily"; apiKey: string }
    | { provider: "searxng"; url: string };
  /**
   * H-19: secrets kept outside the Hub, for provider keys (`env:NAME`, `bao:path#field`) and
   * the vault's master key. Absent means only the built-in vault.
   */
  externalSecrets?: ExternalSecretsConfig;
  /** H-17: subscription sign-in. Absent means none is offered. */
  subscriptions?: {
    disabled: readonly SubscriptionName[];
    clientIds: Partial<Record<SubscriptionName, string>>;
  };
  /** H-31: Web Push (S-07). `subject` is the VAPID contact URI sent to push services. */
  push: { subject: string };
  /**
   * DA-06: tokens one conversation may spend across its runs, >= 1. Absent: no budget, so a
   * run in any conversation is capped only by its own step, time and subagent limits.
   */
  sessionTokenBudget?: number;
  /**
   * DA-07: what each model costs in money, USD per million tokens. Absent: no model is
   * priced, so every cost note and budget reads in tokens only.
   */
  modelPrices?: PriceTable;
  /** H-62: private ranges the operator lets `secret_http_request` reach (INV-19). */
  httpRequestAllow?: readonly string[];
  /** H-88: the most card workers the host may run at once (default 4). */
  projectMaxWorkers: number;
  /** OB-31: the largest file or zip a bot may send to the chat (default 256 MiB). */
  fileMaxBytes: number;
  /** OB-47: the largest file a person may attach to a chat message (default 25 MiB). */
  uploadMaxBytes: number;
  /** H-72: the Hub host's node, with D-14's rootless Docker. Absent: none. */
  projectHostDevice?: DeviceId;
  /** DF-16: run the Hub's own built-in device (default on). */
  hubNode: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ── Addresses and origins ──────────────────────────────────────────────────────

/** True for `localhost`, 127.0.0.0/8, `::1` and IPv4-mapped loopback. Nothing else. */
export function isLoopbackHost(host: string): boolean {
  const bare =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare.toLowerCase() === "localhost") return true;
  const family = isIP(bare);
  if (family === 4) return bare.startsWith("127.");
  if (family === 6) {
    try {
      // The URL parser gives one canonical spelling of every IPv6 address.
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

/**
 * The canonical form of an origin (`scheme://host[:port]`, lowercase, default port
 * dropped), or null if `value` isn't one. Rejects paths, queries, credentials and any
 * scheme but http(s), so `*` and `null` never match.
 */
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

/**
 * Where the Hub may send conversations for recall (M-04). Conversations are the user's data,
 * so they cross a network only over https; plain http is allowed only where it doesn't leave
 * the machine or the private network: loopback, a private address, or a single-label name
 * (a container on the compose network). Returns the problem, or null.
 */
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
  const ip = isIP(host);
  if (ip === 0) {
    // A single-label name is a container on the compose network. A dotted name is not
    // judged by its spelling: `10.0.0.1.nip.io` resolves wherever its owner likes.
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

/** The origins a browser uses to reach a loopback-bound Hub on `port`. */
export function loopbackOrigins(port: number): string[] {
  return [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
  ].map((o) => canonicalOrigin(o) ?? o);
}

/** `host` as it appears in a URL: IPv6 addresses need brackets. */
export function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Where a browser should open this Hub, for the first-run setup message (W-01): the first configured origin,
 * or `localhost` on a loopback bind (a name, not an IP, so passkeys work there). Undefined
 * when neither says.
 */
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

/**
 * CN-01b: where this Hub is reached from a browser, for an OAuth redirect
 * (`<origin>/oauth/callback`). The first allowed origin (`BOKY_ALLOWED_ORIGINS`), or
 * `http://localhost:<port>` on a loopback bind. Undefined when neither says: a sign-in has
 * nowhere to come back to, so the Hub says the public address must be set.
 */
export function hubPublicOrigin(
  config: Pick<HubConfig, "host" | "port" | "allowedOrigins">,
): string | undefined {
  const first = config.allowedOrigins?.[0];
  if (first !== undefined) {
    // An OAuth redirect is https, or plain http to loopback (RFC 8252 §7.3); anything else
    // can't come back through a browser safely.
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

/**
 * The origins allowed to open a browser WebSocket, given the port actually bound. The
 * default (no `BOKY_ALLOWED_ORIGINS`) on a loopback bind is the Hub's own address under
 * each loopback name; beyond loopback it is nothing, so only non-browser peers connect.
 */
export function effectiveAllowedOrigins(
  config: Pick<HubConfig, "host" | "allowedOrigins">,
  port: number,
): ReadonlySet<string> {
  if (config.allowedOrigins) return new Set(config.allowedOrigins);
  if (!isLoopbackHost(config.host)) return new Set();
  const own = canonicalOrigin(`http://${hostForUrl(config.host)}:${port}`);
  return new Set([...loopbackOrigins(port), ...(own ? [own] : [])]);
}

// ── Shared field validators ────────────────────────────────────────────────────

const Flag = z
  .enum(["1", "true", "0", "false"])
  .transform((v) => v === "1" || v === "true");

const MEMORY_URL_MESSAGE =
  "must be https, or http only to loopback, a private address or a container name, with no credentials, query or fragment";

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

/** A comma-separated list of subscription names; an unknown name is an error, not ignored. */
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

// ── Layer 1 (Bootstrap) & Layer 2 (Runtime) Zod schemas ────────────────────────

const BootstrapEnvSchema = z.object({
  [ENV.host]: z
    .string()
    .regex(/^[^\s/?#@\\]+$/, "must be a bare host name or IP address")
    .default(DEFAULT_HOST),
  [ENV.port]: z
    .string()
    .regex(/^\d{1,5}$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(0).max(65535))
    .default(DEFAULT_PORT),
  [ENV.dataDir]: z.string().min(1).default("data"),
  [ENV.uiDir]: z.string().min(1).optional(),
  [ENV.mobileDir]: z.string().min(1).optional(),
  [ENV.nodeDir]: z.string().min(1).optional(),
  [ENV.androidDir]: z.string().min(1).optional(),
  [ENV.allowedOrigins]: OriginList.optional(),
  [ENV.token]: z
    .string()
    .min(MIN_TOKEN_LENGTH, `must be at least ${MIN_TOKEN_LENGTH} characters`)
    .max(LIMITS.token)
    .optional(),
  [ENV.tlsTerminatedUpstream]: Flag.default(false),
  [ENV.trustedProxyHops]: z
    .string()
    .regex(/^[0-5]$/, "must be a whole number from 0 to 5")
    .transform(Number)
    .default(0),
  [ENV.recoverOwner]: Flag.default(false),
  [ENV.vaultKeyFile]: z.string().min(1).optional(),
  [ENV.vaultKey]: z
    .string()
    .refine((value) => {
      const key = decodeVaultKey(value);
      key?.fill(0);
      return key !== null;
    }, VAULT_KEY_MESSAGE)
    .optional(),
  [ENV.vaultKeyPreviousFile]: z.string().min(1).optional(),
  [ENV.vaultKeyPrevious]: z
    .string()
    .refine((value) => {
      const key = decodeVaultKey(value);
      key?.fill(0);
      return key !== null;
    }, VAULT_KEY_MESSAGE)
    .optional(),
  [ENV.mnemosyneBin]: z
    .string()
    .refine((p) => p.startsWith("/") && !p.includes("\0"), "an absolute path")
    .optional(),
  [ENV.cliProxyBin]: z
    .string()
    .refine((p) => p.startsWith("/") && !p.includes("\0"), "an absolute path")
    .optional(),
  // Layer 1 (env-only): Hindsight receives the bootstrap bearer `HINDSIGHT_API_KEY` and
  // user memories, so its destination cannot be redirected from the database.
  [ENV.hindsightUrl]: MemoryUrlString.optional(),
  [ENV.hindsightApiKey]: z
    .string()
    // Empty is unset: the compose file passes `${HINDSIGHT_API_KEY:-}` through.
    .regex(/^(|\S{8,4096})$/, "must be an API key")
    .optional(),
  // Layer 1 (env-only): `BOKY_WEB_SEARCH` selects which third-party provider receives
  // `BOKY_WEB_SEARCH_API_KEY` (Brave vs Tavily), so DB settings cannot redirect the key.
  [ENV.webSearch]: WebSearchEnum.optional(),
  [ENV.webSearchApiKey]: z
    .string()
    .regex(/^(|\S{8,4096})$/, "must be an API key")
    .optional(),
  [ENV.secretsFile]: z.string().min(1).optional(),
  [ENV.openbaoAddr]: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .refine(
      openbaoAddrOk,
      "must be https (plain http only for localhost), with no credentials, query or fragment",
    )
    .optional(),
  [ENV.openbaoTokenFile]: z.string().min(1).optional(),
  [ENV.openbaoMount]: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a mount name")
    .default("secret"),
  [ENV.bwsAccessTokenFile]: z.string().min(1).optional(),
  [ENV.bwsProjectId]: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,128}$/, "must be a project id")
    .optional(),
  [ENV.vaultKeyRef]: z
    .string()
    .regex(/^(env|bao):/, "must be env:NAME or bao:path#field")
    .max(300)
    .optional(),
  [ENV.httpRequestAllow]: z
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
    }, "must be comma-separated addresses or CIDR ranges")
    .optional(),
  [ENV.hubNode]: z.enum(["on", "off"]).optional(),
});

const RuntimeEnvSchema = z.object({
  [ENV.logLevel]: z.enum(LOG_LEVELS).optional(),
  [ENV.xaiClientId]: XaiClientIdString.optional(),
  [ENV.subscriptionsOff]: SubscriptionList.optional(),
  [ENV.memoryProvider]: MemoryProviderEnum.optional(),
  [ENV.cliProxy]: Flag.optional(),
  // M-06: shape check runs only when Hindsight is the active provider, so a malformed value
  // for an unused env var cannot stop the Hub from starting.
  [ENV.hindsightLlmProvider]: z.string().optional(),
  [ENV.hindsightLlmModel]: z.string().optional(),
  [ENV.memoryWriteApproval]: Flag.optional(),
  [ENV.claudeCodeAuth]: BillingAuthEnum.optional(),
  [ENV.codexAuth]: BillingAuthEnum.optional(),
  [ENV.runtimeDenyAccounts]: z
    .string()
    .max(4096)
    .transform((raw) =>
      raw
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e !== ""),
    )
    .pipe(z.array(z.email()).max(64))
    .optional(),
  [ENV.webSearchUrl]: MemoryUrlString.optional(),
  [ENV.pushSubject]: PushSubjectString.optional(),
  [ENV.sessionTokenBudget]: z
    .string()
    .regex(/^\d{1,12}$/, "must be a whole number of tokens")
    .transform(Number)
    .pipe(z.number().int().min(1))
    .optional(),
  [ENV.modelPrices]: z.string().max(32_768).optional(),
  [ENV.projectMaxWorkers]: z
    .string()
    .regex(/^\d{1,3}$/, "must be a whole number of workers")
    .transform(Number)
    .pipe(z.number().int().min(1).max(16))
    .optional(),
  [ENV.fileMaxBytes]: z
    .string()
    .regex(/^\d{1,10}$/, "must be a whole number of bytes")
    .transform(Number)
    .optional(),
  [ENV.uploadMaxBytes]: z
    .string()
    .regex(/^\d{1,10}$/, "must be a whole number of bytes")
    .transform(Number)
    .optional(),
  [ENV.projectHostDevice]: DeviceId.optional(),
});

/** Per-key Zod validators for Layer 2 values persisted in `hub_config_settings`. */
const RuntimeSettingFieldSchemas = {
  logLevel: z.enum(LOG_LEVELS),
  xaiClientId: XaiClientIdString,
  subscriptionsOff: z.array(SubscriptionName).max(16),
  memoryProvider: MemoryProviderEnum,
  cliProxy: z.boolean(),
  hindsightLlmProvider: HindsightProviderString,
  hindsightLlmModel: HindsightModelString,
  memoryWriteApproval: z.boolean(),
  claudeCodeAuth: BillingAuthEnum,
  codexAuth: BillingAuthEnum,
  runtimeDenyAccounts: z
    .array(z.string().transform((e) => e.trim().toLowerCase()))
    .pipe(z.array(z.email()).max(64)),
  webSearchUrl: MemoryUrlString,
  pushSubject: PushSubjectString,
  sessionTokenBudget: z.number().int().min(1).max(999_999_999_999),
  modelPrices: z.unknown().transform((raw, ctx): PriceTable => {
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
  projectMaxWorkers: z.number().int().min(1).max(16),
  fileMaxBytes: z.number().int().min(1).max(LIMITS.fileBytes),
  uploadMaxBytes: z.number().int().min(1).max(LIMITS.fileBytes),
  projectHostDevice: DeviceId,
} as const satisfies Record<RuntimeConfigKey, z.ZodType>;

type RuntimeValueMap = {
  logLevel: LogLevel;
  xaiClientId: string;
  subscriptionsOff: SubscriptionName[];
  memoryProvider: "mnemosyne" | "hindsight" | "sqlite" | "none";
  cliProxy: boolean;
  hindsightLlmProvider: string;
  hindsightLlmModel: string;
  memoryWriteApproval: boolean;
  claudeCodeAuth: "subscription" | "api-key";
  codexAuth: "subscription" | "api-key";
  runtimeDenyAccounts: string[];
  webSearchUrl: string;
  pushSubject: string;
  sessionTokenBudget: number;
  modelPrices: PriceTable;
  projectMaxWorkers: number;
  fileMaxBytes: number;
  uploadMaxBytes: number;
  projectHostDevice: DeviceId;
};

type PartialRuntimeValues = Partial<RuntimeValueMap>;

/** Validates a single Layer 2 runtime setting value (for DB writes and RPC). Never echoes raw value. */
export function validateRuntimeSettingValue<K extends RuntimeConfigKey>(
  key: K,
  value: unknown,
): RuntimeValueMap[K] {
  if (!RUNTIME_KEY_SET.has(key)) {
    throw new ConfigError(
      `settings.${String(key)}: not a writable runtime configuration key`,
    );
  }
  const parsed = RuntimeSettingFieldSchemas[key].safeParse(value);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? "is invalid";
    throw new ConfigError(`settings.${key}: ${msg}`);
  }
  return parsed.data as RuntimeValueMap[K];
}

/**
 * Parses and validates the DB settings map fail-closed: rejects any Layer 1 bootstrap key
 * (by config key or env var name), rejects any unknown key, and validates every value with
 * Zod without echoing potentially sensitive payloads.
 */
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

/** Where `bun run --filter @bokybot/ui build` puts the UI, relative to this file. */
const DEFAULT_UI_DIR = resolve(import.meta.dir, "../../../ui/dist");

/** Where release images bundle APKs beside `hub.js` (`/app/android`) when `BOKY_ANDROID_DIR` is unset. */
export const BUNDLED_ANDROID_DIR = resolve(import.meta.dir, "android");

function isRealDirectory(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

interface ParsedBootstrap {
  host: string;
  port: number;
  dataDir: string;
  runtimeEnv?: Record<string, string>;
  uiDir: string;
  mobileDir?: string | undefined;
  nodeDir?: string | undefined;
  androidDir?: string | undefined;
  allowedOrigins: readonly string[] | undefined;
  token: string;
  tokenSource: "env" | "generated";
  tlsTerminatedUpstream: boolean;
  trustedProxyHops: number;
  recoverOwner: boolean;
  maxBodyBytes: number;
  ws: WsConfig;
  vault: VaultKeyConfig;
  externalSecrets?: ExternalSecretsConfig;
  mnemosyneBin?: string;
  cliProxyBin?: string;
  hindsightUrl?: string;
  hindsightApiKey?: string;
  webSearch?: "brave" | "tavily" | "searxng" | "none";
  webSearchApiKey?: string;
  httpRequestAllow?: readonly string[];
  hubNode: boolean;
  envPresent: Set<BootstrapConfigKey>;
}

/**
 * Private origin record attached to `HubConfig` instances produced by `resolveConfig()` /
 * `loadConfig()` / `testConfig()`, so `assembleHub()` can merge DB runtime settings after
 * `openStorage()` while preserving Layer 1 bootstrap values (including generated tokens)
 * and honoring `env > settings > default` even after `dropSecretEnv(process.env)`.
 */
interface ConfigOrigin {
  bootstrap: ParsedBootstrap;
  envRuntime: PartialRuntimeValues;
  /** Keys locked by explicit programmatic overrides (e.g. `testConfig({ fileMaxBytes })`). */
  lockedRuntime?: PartialRuntimeValues;
}

const configOrigins = new WeakMap<HubConfig, ConfigOrigin>();

function provenanceEntry(
  key: ConfigKey,
  source: ConfigSource,
  rawDisplay: ConfigSettingValue,
): ConfigProvenanceEntry {
  const spec = CONFIG_SPECS[key];
  const value = sanitizeConfigValueForDisplay(key, rawDisplay);
  return {
    key,
    env: spec.env,
    layer: spec.layer,
    source,
    redacted: spec.secret,
    value,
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

  const logLevelPick = pick("logLevel");
  const logLevel: LogLevel = logLevelPick.value ?? "info";

  const xaiClientIdPick = pick("xaiClientId");
  const xaiClientId = xaiClientIdPick.value;

  const subscriptionsOffPick = pick("subscriptionsOff");
  const subscriptionsOff: SubscriptionName[] = subscriptionsOffPick.value ?? [];

  const cliProxyPick = pick("cliProxy");
  const cliProxyEnabled = cliProxyPick.value ?? true;

  const memoryWriteApprovalPick = pick("memoryWriteApproval");
  const memoryWriteApproval = memoryWriteApprovalPick.value ?? false;

  const claudeCodeAuthPick = pick("claudeCodeAuth");
  const claudeCodeAuth = claudeCodeAuthPick.value ?? "subscription";

  const codexAuthPick = pick("codexAuth");
  const codexAuth = codexAuthPick.value ?? "subscription";

  const denyAccountsPick = pick("runtimeDenyAccounts");
  const denyAccounts = denyAccountsPick.value;

  const searchProvider = bootstrap.webSearch ?? "none";

  const searchUrlPick = pick("webSearchUrl");
  const searchUrl = searchUrlPick.value;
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

  const memoryProviderPick = pick("memoryProvider");
  // OB-20: Mnemosyne is the built-in default; Hindsight when its URL is set; `sqlite` and
  // `none` stay for an operator who wants them.
  const memoryProvider =
    memoryProviderPick.value ?? (hindsightUrl ? "hindsight" : "mnemosyne");
  if (memoryProvider === "hindsight" && !hindsightUrl) {
    throw new ConfigError(
      `${ENV.memoryProvider}=hindsight needs ${ENV.hindsightUrl}`,
    );
  }
  // Hindsight holds every user's memory in one place and answers anyone who can reach it
  // unless its API-key tenant extension is on. A container network is reachable from the
  // host and from anything a node runs there, so only loopback goes without a key.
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

  const hindsightLlmProviderPick = pick("hindsightLlmProvider");
  const hindsightLlmModelPick = pick("hindsightLlmModel");
  // M-06: the shape check runs only when Hindsight is the provider, so a malformed value for
  // an unused env setting can't stop the Hub from starting.
  let extractionModel: { provider: string; model: string } | undefined;
  if (memoryProvider === "hindsight") {
    const provider = hindsightLlmProviderPick.value ?? "openai";
    const model = hindsightLlmModelPick.value ?? "gpt-5-mini";
    if (!/^[A-Za-z0-9._:/@-]{1,64}$/.test(provider)) {
      throw new ConfigError(
        `${ENV.hindsightLlmProvider}: must be a provider name`,
      );
    }
    if (!/^[A-Za-z0-9._:/@-]{1,128}$/.test(model)) {
      throw new ConfigError(`${ENV.hindsightLlmModel}: must be a model name`);
    }
    extractionModel = { provider, model };
  }

  const pushSubjectPick = pick("pushSubject");
  const pushSubject = pushSubjectPick.value ?? DEFAULT_PUSH_SUBJECT;

  const sessionTokenBudgetPick = pick("sessionTokenBudget");
  const sessionTokenBudget = sessionTokenBudgetPick.value;

  const modelPricesPick = pick("modelPrices");
  const modelPrices = modelPricesPick.value;

  const projectMaxWorkersPick = pick("projectMaxWorkers");
  const projectMaxWorkers =
    projectMaxWorkersPick.value ?? DEFAULT_PROJECT_MAX_WORKERS;

  const fileMaxBytesPick = pick("fileMaxBytes");
  const fileMaxBytes = fileMaxBytesPick.value ?? DEFAULT_FILE_MAX_BYTES;

  const uploadMaxBytesPick = pick("uploadMaxBytes");
  const uploadMaxBytes = uploadMaxBytesPick.value ?? DEFAULT_UPLOAD_MAX_BYTES;

  const projectHostDevicePick = pick("projectHostDevice");
  const projectHostDevice = projectHostDevicePick.value;

  const config = validateConfigInternal(
    {
      host: bootstrap.host,
      port: bootstrap.port,
      dataDir: bootstrap.dataDir,
      ...(bootstrap.runtimeEnv !== undefined
        ? { runtimeEnv: bootstrap.runtimeEnv }
        : {}),
      uiDir: bootstrap.uiDir,
      ...(bootstrap.mobileDir !== undefined
        ? { mobileDir: bootstrap.mobileDir }
        : {}),
      ...(bootstrap.nodeDir !== undefined
        ? { nodeDir: bootstrap.nodeDir }
        : {}),
      ...(bootstrap.androidDir !== undefined
        ? { androidDir: bootstrap.androidDir }
        : {}),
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
      ...(memoryWriteApproval ? { memoryWriteApproval: true } : {}),
      ...(cliProxyEnabled
        ? {
            cliProxy: bootstrap.cliProxyBin
              ? { bin: bootstrap.cliProxyBin }
              : {},
          }
        : {}),
      ...(claudeCodeAuth === "api-key"
        ? { claudeCodeAuth: "api-key" as const }
        : {}),
      ...(codexAuth === "api-key" ? { codexAuth: "api-key" as const } : {}),
      ...(denyAccounts?.length ? { runtimeDenyAccounts: denyAccounts } : {}),
      ...(memoryProvider === "hindsight" && hindsightUrl && extractionModel
        ? {
            memory: {
              provider: "hindsight" as const,
              url: hindsightUrl,
              ...(hindsightKey ? { apiKey: hindsightKey } : {}),
              llmProvider: extractionModel.provider,
              llmModel: extractionModel.model,
            },
          }
        : memoryProvider === "sqlite"
          ? { memory: { provider: "sqlite" as const } }
          : memoryProvider === "mnemosyne"
            ? {
                memory: {
                  provider: "mnemosyne" as const,
                  ...(bootstrap.mnemosyneBin
                    ? { bin: bootstrap.mnemosyneBin }
                    : {}),
                },
              }
            : {}),
      ...(searchProvider === "searxng" && searchUrl
        ? { webSearch: { provider: "searxng" as const, url: searchUrl } }
        : (searchProvider === "brave" || searchProvider === "tavily") &&
            searchKey
          ? { webSearch: { provider: searchProvider, apiKey: searchKey } }
          : {}),
      ...(bootstrap.externalSecrets
        ? { externalSecrets: bootstrap.externalSecrets }
        : {}),
      ...(sessionTokenBudget ? { sessionTokenBudget } : {}),
      projectMaxWorkers,
      fileMaxBytes,
      uploadMaxBytes,
      ...(projectHostDevice ? { projectHostDevice } : {}),
      hubNode: bootstrap.hubNode,
      ...(modelPrices ? { modelPrices } : {}),
      ...(bootstrap.httpRequestAllow?.length
        ? { httpRequestAllow: bootstrap.httpRequestAllow }
        : {}),
      subscriptions: {
        disabled: subscriptionsOff,
        clientIds: {
          ...(xaiClientId ? { xai: xaiClientId } : {}),
        },
      },
      push: { subject: pushSubject },
    },
    options,
  );

  const bootSource = (key: BootstrapConfigKey): ConfigSource =>
    bootstrap.envPresent.has(key) ? "env" : "default";

  const provenance: ConfigProvenance = {
    // Layer 1 — Bootstrap (env-only)
    host: provenanceEntry("host", bootSource("host"), config.host),
    port: provenanceEntry("port", bootSource("port"), config.port),
    dataDir: provenanceEntry("dataDir", bootSource("dataDir"), config.dataDir),
    uiDir: provenanceEntry("uiDir", bootSource("uiDir"), config.uiDir),
    mobileDir: provenanceEntry(
      "mobileDir",
      bootSource("mobileDir"),
      config.mobileDir ?? null,
    ),
    nodeDir: provenanceEntry(
      "nodeDir",
      bootSource("nodeDir"),
      config.nodeDir ?? null,
    ),
    androidDir: provenanceEntry(
      "androidDir",
      bootSource("androidDir"),
      config.androidDir ?? null,
    ),
    allowedOrigins: provenanceEntry(
      "allowedOrigins",
      bootSource("allowedOrigins"),
      config.allowedOrigins ? [...config.allowedOrigins] : null,
    ),
    token: provenanceEntry(
      "token",
      config.tokenSource === "env" ? "env" : "default",
      REDACTED_VALUE,
    ),
    tlsTerminatedUpstream: provenanceEntry(
      "tlsTerminatedUpstream",
      bootSource("tlsTerminatedUpstream"),
      config.tlsTerminatedUpstream,
    ),
    trustedProxyHops: provenanceEntry(
      "trustedProxyHops",
      bootSource("trustedProxyHops"),
      config.trustedProxyHops ?? 0,
    ),
    recoverOwner: provenanceEntry(
      "recoverOwner",
      bootSource("recoverOwner"),
      config.recoverOwner,
    ),
    vaultKeyFile: provenanceEntry(
      "vaultKeyFile",
      bootSource("vaultKeyFile"),
      config.vault.secretFile,
    ),
    vaultKey: provenanceEntry(
      "vaultKey",
      bootSource("vaultKey"),
      config.vault.envSecret ? REDACTED_VALUE : null,
    ),
    vaultKeyPrevious: provenanceEntry(
      "vaultKeyPrevious",
      bootSource("vaultKeyPrevious"),
      config.vault.previousSecret ? REDACTED_VALUE : null,
    ),
    vaultKeyPreviousFile: provenanceEntry(
      "vaultKeyPreviousFile",
      bootSource("vaultKeyPreviousFile"),
      config.vault.previousSecretFile ?? null,
    ),
    mnemosyneBin: provenanceEntry(
      "mnemosyneBin",
      bootSource("mnemosyneBin"),
      bootstrap.mnemosyneBin ?? null,
    ),
    cliProxyBin: provenanceEntry(
      "cliProxyBin",
      bootSource("cliProxyBin"),
      bootstrap.cliProxyBin ?? null,
    ),
    hindsightUrl: provenanceEntry(
      "hindsightUrl",
      bootSource("hindsightUrl"),
      hindsightUrl ?? null,
    ),
    hindsightApiKey: provenanceEntry(
      "hindsightApiKey",
      bootSource("hindsightApiKey"),
      hindsightKey ? REDACTED_VALUE : null,
    ),
    webSearch: provenanceEntry(
      "webSearch",
      bootSource("webSearch"),
      searchProvider,
    ),
    webSearchApiKey: provenanceEntry(
      "webSearchApiKey",
      bootSource("webSearchApiKey"),
      searchKey ? REDACTED_VALUE : null,
    ),
    secretsFile: provenanceEntry(
      "secretsFile",
      bootSource("secretsFile"),
      config.externalSecrets?.envFile ?? null,
    ),
    openbaoAddr: provenanceEntry(
      "openbaoAddr",
      bootSource("openbaoAddr"),
      config.externalSecrets?.openbao?.addr ?? null,
    ),
    openbaoTokenFile: provenanceEntry(
      "openbaoTokenFile",
      bootSource("openbaoTokenFile"),
      config.externalSecrets?.openbao?.tokenFile ?? null,
    ),
    openbaoMount: provenanceEntry(
      "openbaoMount",
      bootSource("openbaoMount"),
      config.externalSecrets?.openbao?.mount ?? "secret",
    ),
    bwsAccessTokenFile: provenanceEntry(
      "bwsAccessTokenFile",
      bootSource("bwsAccessTokenFile"),
      config.externalSecrets?.bitwarden?.accessTokenFile ?? null,
    ),
    bwsProjectId: provenanceEntry(
      "bwsProjectId",
      bootSource("bwsProjectId"),
      config.externalSecrets?.bitwarden?.projectId ?? null,
    ),
    vaultKeyRef: provenanceEntry(
      "vaultKeyRef",
      bootSource("vaultKeyRef"),
      config.externalSecrets?.vaultKeyRef ?? null,
    ),
    httpRequestAllow: provenanceEntry(
      "httpRequestAllow",
      bootSource("httpRequestAllow"),
      config.httpRequestAllow ? [...config.httpRequestAllow] : null,
    ),
    hubNode: provenanceEntry("hubNode", bootSource("hubNode"), config.hubNode),

    // Layer 2 — Runtime (env > settings > default)
    logLevel: provenanceEntry("logLevel", logLevelPick.source, config.logLevel),
    xaiClientId: provenanceEntry(
      "xaiClientId",
      xaiClientIdPick.source,
      xaiClientId ?? null,
    ),
    subscriptionsOff: provenanceEntry(
      "subscriptionsOff",
      subscriptionsOffPick.source,
      [...subscriptionsOff],
    ),
    memoryProvider: provenanceEntry(
      "memoryProvider",
      memoryProviderPick.source,
      memoryProvider,
    ),
    cliProxy: provenanceEntry("cliProxy", cliProxyPick.source, cliProxyEnabled),
    hindsightLlmProvider: provenanceEntry(
      "hindsightLlmProvider",
      hindsightLlmProviderPick.source,
      extractionModel?.provider ?? hindsightLlmProviderPick.value ?? "openai",
    ),
    hindsightLlmModel: provenanceEntry(
      "hindsightLlmModel",
      hindsightLlmModelPick.source,
      extractionModel?.model ?? hindsightLlmModelPick.value ?? "gpt-5-mini",
    ),
    memoryWriteApproval: provenanceEntry(
      "memoryWriteApproval",
      memoryWriteApprovalPick.source,
      memoryWriteApproval,
    ),
    claudeCodeAuth: provenanceEntry(
      "claudeCodeAuth",
      claudeCodeAuthPick.source,
      claudeCodeAuth,
    ),
    codexAuth: provenanceEntry("codexAuth", codexAuthPick.source, codexAuth),
    runtimeDenyAccounts: provenanceEntry(
      "runtimeDenyAccounts",
      denyAccountsPick.source,
      denyAccounts ? [...denyAccounts] : [],
    ),
    webSearchUrl: provenanceEntry(
      "webSearchUrl",
      searchUrlPick.source,
      searchUrl ?? null,
    ),
    pushSubject: provenanceEntry(
      "pushSubject",
      pushSubjectPick.source,
      pushSubject,
    ),
    sessionTokenBudget: provenanceEntry(
      "sessionTokenBudget",
      sessionTokenBudgetPick.source,
      sessionTokenBudget ?? null,
    ),
    modelPrices: provenanceEntry(
      "modelPrices",
      modelPricesPick.source,
      modelPrices ? { ...modelPrices } : null,
    ),
    projectMaxWorkers: provenanceEntry(
      "projectMaxWorkers",
      projectMaxWorkersPick.source,
      projectMaxWorkers,
    ),
    fileMaxBytes: provenanceEntry(
      "fileMaxBytes",
      fileMaxBytesPick.source,
      fileMaxBytes,
    ),
    uploadMaxBytes: provenanceEntry(
      "uploadMaxBytes",
      uploadMaxBytesPick.source,
      uploadMaxBytes,
    ),
    projectHostDevice: provenanceEntry(
      "projectHostDevice",
      projectHostDevicePick.source,
      projectHostDevice ?? null,
    ),
  };

  configOrigins.set(config, {
    bootstrap,
    envRuntime,
    ...(lockedRuntime ? { lockedRuntime } : {}),
  });

  return { config, provenance };
}

/**
 * Single two-layer configuration resolver (RF-14):
 * - Validates Layer 1 (`bootstrap`) strictly from `env`.
 * - Validates Layer 2 (`runtime`) from `env` and `settings`, rejecting unknown or
 *   bootstrap keys in `settings` (fail closed).
 * - Merges runtime knobs with strict precedence `env > settings > default`.
 * - Returns `{ config, provenance }` where secret values are always redacted in provenance.
 */
export function resolveConfig(input: ResolveConfigInput = {}): ResolvedConfig {
  const env = input.env ?? process.env;
  const settings = input.settings ?? {};

  const rawBootstrap: Record<string, string> = {};
  const rawRuntime: Record<string, string> = {};
  const bootEnvPresent = new Set<BootstrapConfigKey>();

  for (const key of BOOTSTRAP_KEYS) {
    const envName = ENV[key];
    const value = env[envName]?.trim();
    if (value) {
      rawBootstrap[envName] = value;
      bootEnvPresent.add(key);
    }
  }
  for (const key of RUNTIME_KEYS) {
    const envName = ENV[key];
    const value = env[envName]?.trim();
    if (value) {
      rawRuntime[envName] = value;
    }
  }

  const parsedBoot = BootstrapEnvSchema.safeParse(rawBootstrap);
  const parsedRuntimeEnv = RuntimeEnvSchema.safeParse(rawRuntime);
  if (!parsedBoot.success || !parsedRuntimeEnv.success) {
    const issues = [
      ...(parsedBoot.success ? [] : parsedBoot.error.issues),
      ...(parsedRuntimeEnv.success ? [] : parsedRuntimeEnv.error.issues),
    ];
    // Name the variable and the rule, never the value: it may be the token or key.
    const problems = issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`invalid configuration\n  ${problems.join("\n  ")}`);
  }

  // Validate DB settings layer fail-closed (rejects bootstrap keys, unknown keys, bad values).
  const dbRuntime = parseSettingsLayer(settings);

  const b = parsedBoot.data;
  const r = parsedRuntimeEnv.data;

  const openbaoAddr = b[ENV.openbaoAddr];
  const openbaoTokenFile = b[ENV.openbaoTokenFile];
  if ((openbaoAddr === undefined) !== (openbaoTokenFile === undefined)) {
    throw new ConfigError(
      `invalid configuration\n  ${ENV.openbaoAddr} and ${ENV.openbaoTokenFile} go together`,
    );
  }
  const secretsFile = b[ENV.secretsFile];
  const vaultKeyRef = b[ENV.vaultKeyRef];
  const bwsAccessTokenFile = b[ENV.bwsAccessTokenFile];
  const bwsProjectId = b[ENV.bwsProjectId];
  if ((bwsAccessTokenFile === undefined) !== (bwsProjectId === undefined)) {
    throw new ConfigError(
      `invalid configuration\n  ${ENV.bwsAccessTokenFile} and ${ENV.bwsProjectId} go together`,
    );
  }
  const vaultKeyPrevious = b[ENV.vaultKeyPrevious];
  const vaultKeyPreviousFile = b[ENV.vaultKeyPreviousFile];
  if (vaultKeyPrevious && vaultKeyPreviousFile) {
    // Two old keys would mean guessing which one the rows were sealed under.
    throw new ConfigError(
      `set ${ENV.vaultKeyPrevious} or ${ENV.vaultKeyPreviousFile}, not both`,
    );
  }

  const externalSecrets: ExternalSecretsConfig = {
    ...(secretsFile ? { envFile: resolve(secretsFile) } : {}),
    ...(openbaoAddr && openbaoTokenFile
      ? {
          openbao: {
            addr: openbaoAddr.replace(/\/+$/, ""),
            tokenFile: resolve(openbaoTokenFile),
            mount: b[ENV.openbaoMount],
          },
        }
      : {}),
    ...(bwsAccessTokenFile && bwsProjectId
      ? {
          bitwarden: {
            accessTokenFile: resolve(bwsAccessTokenFile),
            projectId: bwsProjectId,
          },
        }
      : {}),
    ...(vaultKeyRef ? { vaultKeyRef } : {}),
  };
  const envVars: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("BOKY_SECRET_") && value) envVars[name] = value;
  }
  if (Object.keys(envVars).length > 0) externalSecrets.envVars = envVars;

  const token = b[ENV.token];
  const vaultKeyFile = b[ENV.vaultKeyFile];
  const mobileDir = b[ENV.mobileDir];
  const nodeDir = b[ENV.nodeDir];
  const explicitAndroidDir = b[ENV.androidDir];
  const fallbackAndroidDir = input.bundledAndroidDir ?? BUNDLED_ANDROID_DIR;
  const androidDir = explicitAndroidDir
    ? resolve(explicitAndroidDir)
    : isRealDirectory(fallbackAndroidDir)
      ? resolve(fallbackAndroidDir)
      : undefined;
  const mnemosyneBin = b[ENV.mnemosyneBin];
  const cliProxyBin = b[ENV.cliProxyBin];
  const hindsightUrl = b[ENV.hindsightUrl];
  const hindsightApiKey = b[ENV.hindsightApiKey];
  const webSearch = b[ENV.webSearch];
  const webSearchApiKey = b[ENV.webSearchApiKey];
  const httpRequestAllow = b[ENV.httpRequestAllow];

  const bootstrap: ParsedBootstrap = {
    host: b[ENV.host],
    port: b[ENV.port],
    dataDir: resolve(b[ENV.dataDir]),
    runtimeEnv: hubChildEnv(env),
    uiDir: resolve(b[ENV.uiDir] ?? DEFAULT_UI_DIR),
    ...(mobileDir ? { mobileDir: resolve(mobileDir) } : {}),
    ...(nodeDir ? { nodeDir: resolve(nodeDir) } : {}),
    ...(androidDir ? { androidDir: resolve(androidDir) } : {}),
    allowedOrigins: b[ENV.allowedOrigins],
    token: token ?? generateToken(),
    tokenSource: token ? "env" : "generated",
    tlsTerminatedUpstream: b[ENV.tlsTerminatedUpstream],
    trustedProxyHops: b[ENV.trustedProxyHops],
    recoverOwner: b[ENV.recoverOwner],
    maxBodyBytes: LIMITS.frameBytes,
    ws: { ...DEFAULT_WS },
    vault: {
      secretFile: resolve(vaultKeyFile ?? DEFAULT_VAULT_KEY_FILE),
      secretFileRequired: vaultKeyFile !== undefined,
      envSecret: b[ENV.vaultKey],
      ...(vaultKeyPrevious ? { previousSecret: vaultKeyPrevious } : {}),
      ...(vaultKeyPreviousFile
        ? { previousSecretFile: resolve(vaultKeyPreviousFile) }
        : {}),
    },
    ...(Object.keys(externalSecrets).length > 0 ? { externalSecrets } : {}),
    ...(mnemosyneBin ? { mnemosyneBin } : {}),
    ...(cliProxyBin ? { cliProxyBin } : {}),
    ...(hindsightUrl ? { hindsightUrl } : {}),
    ...(hindsightApiKey ? { hindsightApiKey } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(webSearchApiKey ? { webSearchApiKey } : {}),
    ...(httpRequestAllow?.length ? { httpRequestAllow } : {}),
    hubNode: b[ENV.hubNode] !== "off",
    envPresent: bootEnvPresent,
  };

  // Convert parsed runtime env entries into normalized `PartialRuntimeValues`.
  const envRuntime: PartialRuntimeValues = {};
  const setIf = <K extends RuntimeConfigKey>(
    key: K,
    val: RuntimeValueMap[K] | undefined,
  ): void => {
    if (val !== undefined) envRuntime[key] = val;
  };
  setIf("logLevel", r[ENV.logLevel]);
  setIf("xaiClientId", r[ENV.xaiClientId]);
  setIf("subscriptionsOff", r[ENV.subscriptionsOff]);
  setIf("memoryProvider", r[ENV.memoryProvider]);
  setIf("cliProxy", r[ENV.cliProxy]);
  setIf("hindsightLlmProvider", r[ENV.hindsightLlmProvider]);
  setIf("hindsightLlmModel", r[ENV.hindsightLlmModel]);
  setIf("memoryWriteApproval", r[ENV.memoryWriteApproval]);
  setIf("claudeCodeAuth", r[ENV.claudeCodeAuth]);
  setIf("codexAuth", r[ENV.codexAuth]);
  setIf("runtimeDenyAccounts", r[ENV.runtimeDenyAccounts]);
  setIf("webSearchUrl", r[ENV.webSearchUrl]);
  setIf("pushSubject", r[ENV.pushSubject]);
  setIf("sessionTokenBudget", r[ENV.sessionTokenBudget]);
  const rawModelPrices = r[ENV.modelPrices];
  if (rawModelPrices !== undefined) {
    try {
      envRuntime.modelPrices = parsePriceTable(rawModelPrices);
    } catch (err) {
      // Name the variable and the field; never the value.
      throw new ConfigError(
        `${ENV.modelPrices}: ${err instanceof Error ? err.message : "is invalid"}`,
      );
    }
  }
  setIf("projectMaxWorkers", r[ENV.projectMaxWorkers]);
  setIf("fileMaxBytes", r[ENV.fileMaxBytes]);
  setIf("uploadMaxBytes", r[ENV.uploadMaxBytes]);
  setIf("projectHostDevice", r[ENV.projectHostDevice]);

  return buildConfigAndProvenance(bootstrap, envRuntime, dbRuntime);
}

/**
 * Extracts a `ParsedBootstrap` and runtime overrides from a programmatically constructed
 * `HubConfig` (e.g. a test that spread `{ ...testConfig(), ... }`), preserving every Layer 1
 * bootstrap field verbatim.
 */
function originFromConfig(config: HubConfig): ConfigOrigin {
  const existing = configOrigins.get(config);
  if (existing) return existing;

  const envPresent = new Set<BootstrapConfigKey>();
  if (config.host !== DEFAULT_HOST) envPresent.add("host");
  if (config.port !== DEFAULT_PORT) envPresent.add("port");
  if (config.tokenSource === "env") envPresent.add("token");
  if (config.allowedOrigins !== undefined) envPresent.add("allowedOrigins");
  if (config.tlsTerminatedUpstream) envPresent.add("tlsTerminatedUpstream");
  if (config.trustedProxyHops) envPresent.add("trustedProxyHops");
  if (config.recoverOwner) envPresent.add("recoverOwner");
  if (config.mobileDir !== undefined) envPresent.add("mobileDir");
  if (config.nodeDir !== undefined) envPresent.add("nodeDir");
  if (config.androidDir !== undefined) envPresent.add("androidDir");
  if (config.vault.secretFileRequired) envPresent.add("vaultKeyFile");
  if (config.vault.envSecret !== undefined) envPresent.add("vaultKey");
  if (config.vault.previousSecret !== undefined)
    envPresent.add("vaultKeyPrevious");
  if (config.vault.previousSecretFile !== undefined)
    envPresent.add("vaultKeyPreviousFile");
  if (config.externalSecrets?.envFile) envPresent.add("secretsFile");
  if (config.externalSecrets?.openbao) {
    envPresent.add("openbaoAddr");
    envPresent.add("openbaoTokenFile");
    if (config.externalSecrets.openbao.mount !== "secret")
      envPresent.add("openbaoMount");
  }
  if (config.externalSecrets?.bitwarden) {
    envPresent.add("bwsAccessTokenFile");
    envPresent.add("bwsProjectId");
  }
  if (config.externalSecrets?.vaultKeyRef) envPresent.add("vaultKeyRef");
  if (config.httpRequestAllow?.length) envPresent.add("httpRequestAllow");
  if (!config.hubNode) envPresent.add("hubNode");

  const mnemosyneBin =
    config.memory?.provider === "mnemosyne" ? config.memory.bin : undefined;
  if (mnemosyneBin) envPresent.add("mnemosyneBin");
  const cliProxyBin = config.cliProxy?.bin;
  if (cliProxyBin) envPresent.add("cliProxyBin");
  const hindsightUrl =
    config.memory?.provider === "hindsight" ? config.memory.url : undefined;
  if (hindsightUrl) envPresent.add("hindsightUrl");
  const hindsightApiKey =
    config.memory?.provider === "hindsight" ? config.memory.apiKey : undefined;
  if (hindsightApiKey) envPresent.add("hindsightApiKey");
  const webSearch = config.webSearch?.provider;
  if (webSearch) envPresent.add("webSearch");
  const webSearchApiKey =
    config.webSearch &&
    (config.webSearch.provider === "brave" ||
      config.webSearch.provider === "tavily")
      ? config.webSearch.apiKey
      : undefined;
  if (webSearchApiKey) envPresent.add("webSearchApiKey");

  const bootstrap: ParsedBootstrap = {
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    ...(config.runtimeEnv !== undefined
      ? { runtimeEnv: config.runtimeEnv }
      : {}),
    uiDir: config.uiDir,
    ...(config.mobileDir !== undefined ? { mobileDir: config.mobileDir } : {}),
    ...(config.nodeDir !== undefined ? { nodeDir: config.nodeDir } : {}),
    ...(config.androidDir !== undefined
      ? { androidDir: config.androidDir }
      : {}),
    allowedOrigins: config.allowedOrigins,
    token: config.token,
    tokenSource: config.tokenSource,
    tlsTerminatedUpstream: config.tlsTerminatedUpstream,
    trustedProxyHops: config.trustedProxyHops ?? 0,
    recoverOwner: config.recoverOwner,
    maxBodyBytes: config.maxBodyBytes,
    ws: { ...config.ws },
    vault: { ...config.vault },
    ...(config.externalSecrets
      ? { externalSecrets: config.externalSecrets }
      : {}),
    ...(mnemosyneBin ? { mnemosyneBin } : {}),
    ...(cliProxyBin ? { cliProxyBin } : {}),
    ...(hindsightUrl ? { hindsightUrl } : {}),
    ...(hindsightApiKey ? { hindsightApiKey } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(webSearchApiKey ? { webSearchApiKey } : {}),
    ...(config.httpRequestAllow
      ? { httpRequestAllow: config.httpRequestAllow }
      : {}),
    hubNode: config.hubNode,
    envPresent,
  };

  // Capture non-default runtime fields as programmatic overrides so hand-built test configs
  // don't lose explicit fields when DB settings are empty.
  const lockedRuntime: PartialRuntimeValues = {};
  if (config.logLevel !== "info") lockedRuntime.logLevel = config.logLevel;
  if (config.subscriptions?.clientIds.xai)
    lockedRuntime.xaiClientId = config.subscriptions.clientIds.xai;
  if (config.subscriptions?.disabled.length)
    lockedRuntime.subscriptionsOff = [...config.subscriptions.disabled];
  if (config.memory === undefined) lockedRuntime.memoryProvider = "none";
  else if (config.memory.provider === "sqlite")
    lockedRuntime.memoryProvider = "sqlite";
  else if (config.memory.provider === "hindsight") {
    lockedRuntime.memoryProvider = "hindsight";
    if (config.memory.llmProvider !== "openai")
      lockedRuntime.hindsightLlmProvider = config.memory.llmProvider;
    if (config.memory.llmModel !== "gpt-5-mini")
      lockedRuntime.hindsightLlmModel = config.memory.llmModel;
  }
  if (config.cliProxy === undefined) lockedRuntime.cliProxy = false;
  if (config.memoryWriteApproval) lockedRuntime.memoryWriteApproval = true;
  if (config.claudeCodeAuth)
    lockedRuntime.claudeCodeAuth = config.claudeCodeAuth;
  if (config.codexAuth) lockedRuntime.codexAuth = config.codexAuth;
  if (config.runtimeDenyAccounts?.length)
    lockedRuntime.runtimeDenyAccounts = [...config.runtimeDenyAccounts];
  if (config.webSearch?.provider === "searxng") {
    lockedRuntime.webSearchUrl = config.webSearch.url;
  }
  if (config.push.subject !== DEFAULT_PUSH_SUBJECT)
    lockedRuntime.pushSubject = config.push.subject;
  if (config.sessionTokenBudget !== undefined)
    lockedRuntime.sessionTokenBudget = config.sessionTokenBudget;
  if (config.modelPrices !== undefined)
    lockedRuntime.modelPrices = config.modelPrices;
  if (config.projectMaxWorkers !== DEFAULT_PROJECT_MAX_WORKERS)
    lockedRuntime.projectMaxWorkers = config.projectMaxWorkers;
  if (config.fileMaxBytes !== DEFAULT_FILE_MAX_BYTES)
    lockedRuntime.fileMaxBytes = config.fileMaxBytes;
  if (config.uploadMaxBytes !== DEFAULT_UPLOAD_MAX_BYTES)
    lockedRuntime.uploadMaxBytes = config.uploadMaxBytes;
  if (config.projectHostDevice !== undefined)
    lockedRuntime.projectHostDevice = config.projectHostDevice;

  return {
    bootstrap,
    envRuntime: {},
    ...(Object.keys(lockedRuntime).length > 0 ? { lockedRuntime } : {}),
  };
}

/**
 * Registers origin metadata for a config produced by `testConfig(overrides)`: preserves
 * `base`'s env provenance plus any explicitly overridden fields in `overrides` while
 * leaving all non-overridden Layer 2 runtime keys open to DB settings.
 */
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
  if (merged.webSearch) {
    envPresent.add("webSearch");
  }
  const bootstrap: ParsedBootstrap = {
    ...baseOrigin.bootstrap,
    host: merged.host,
    port: merged.port,
    dataDir: merged.dataDir,
    ...(merged.runtimeEnv !== undefined
      ? { runtimeEnv: merged.runtimeEnv }
      : {}),
    uiDir: merged.uiDir,
    ...(merged.mobileDir !== undefined ? { mobileDir: merged.mobileDir } : {}),
    ...(merged.nodeDir !== undefined ? { nodeDir: merged.nodeDir } : {}),
    ...(merged.androidDir !== undefined
      ? { androidDir: merged.androidDir }
      : {}),
    allowedOrigins: merged.allowedOrigins,
    token: merged.token,
    tokenSource: merged.tokenSource,
    tlsTerminatedUpstream: merged.tlsTerminatedUpstream,
    trustedProxyHops: merged.trustedProxyHops ?? 0,
    recoverOwner: merged.recoverOwner,
    maxBodyBytes: merged.maxBodyBytes,
    ws: { ...merged.ws },
    vault: { ...merged.vault },
    ...(merged.externalSecrets
      ? { externalSecrets: merged.externalSecrets }
      : {}),
    ...(merged.memory?.provider === "mnemosyne" && merged.memory.bin
      ? { mnemosyneBin: merged.memory.bin }
      : {}),
    ...(merged.cliProxy?.bin ? { cliProxyBin: merged.cliProxy.bin } : {}),
    ...(merged.memory?.provider === "hindsight"
      ? { hindsightUrl: merged.memory.url }
      : {}),
    ...(merged.memory?.provider === "hindsight" && merged.memory.apiKey
      ? { hindsightApiKey: merged.memory.apiKey }
      : {}),
    ...("webSearch" in overrides
      ? { webSearch: merged.webSearch?.provider ?? "none" }
      : merged.webSearch
        ? { webSearch: merged.webSearch.provider }
        : {}),
    ...(merged.webSearch &&
    (merged.webSearch.provider === "brave" ||
      merged.webSearch.provider === "tavily")
      ? { webSearchApiKey: merged.webSearch.apiKey }
      : {}),
    ...(merged.httpRequestAllow
      ? { httpRequestAllow: merged.httpRequestAllow }
      : {}),
    hubNode: merged.hubNode,
    envPresent,
  };

  const lockedRuntime: PartialRuntimeValues = {};
  if ("logLevel" in overrides && overrides.logLevel !== undefined)
    lockedRuntime.logLevel = overrides.logLevel;
  if ("subscriptions" in overrides && overrides.subscriptions) {
    lockedRuntime.subscriptionsOff = [...overrides.subscriptions.disabled];
    if (overrides.subscriptions.clientIds.xai)
      lockedRuntime.xaiClientId = overrides.subscriptions.clientIds.xai;
  }
  if ("memory" in overrides) {
    if (overrides.memory === undefined) lockedRuntime.memoryProvider = "none";
    else if (overrides.memory.provider === "sqlite")
      lockedRuntime.memoryProvider = "sqlite";
    else if (overrides.memory.provider === "mnemosyne")
      lockedRuntime.memoryProvider = "mnemosyne";
    else if (overrides.memory.provider === "hindsight") {
      lockedRuntime.memoryProvider = "hindsight";
      lockedRuntime.hindsightLlmProvider = overrides.memory.llmProvider;
      lockedRuntime.hindsightLlmModel = overrides.memory.llmModel;
    }
  }
  if ("cliProxy" in overrides)
    lockedRuntime.cliProxy = overrides.cliProxy !== undefined;
  if ("memoryWriteApproval" in overrides)
    lockedRuntime.memoryWriteApproval = Boolean(overrides.memoryWriteApproval);
  if ("claudeCodeAuth" in overrides)
    lockedRuntime.claudeCodeAuth = overrides.claudeCodeAuth ?? "subscription";
  if ("codexAuth" in overrides)
    lockedRuntime.codexAuth = overrides.codexAuth ?? "subscription";
  if ("runtimeDenyAccounts" in overrides)
    lockedRuntime.runtimeDenyAccounts = [
      ...(overrides.runtimeDenyAccounts ?? []),
    ];
  if ("webSearch" in overrides && overrides.webSearch?.provider === "searxng") {
    lockedRuntime.webSearchUrl = overrides.webSearch.url;
  }
  if ("push" in overrides && overrides.push)
    lockedRuntime.pushSubject = overrides.push.subject;
  if (
    "sessionTokenBudget" in overrides &&
    overrides.sessionTokenBudget !== undefined
  )
    lockedRuntime.sessionTokenBudget = overrides.sessionTokenBudget;
  if ("modelPrices" in overrides && overrides.modelPrices !== undefined)
    lockedRuntime.modelPrices = overrides.modelPrices;
  if (
    "projectMaxWorkers" in overrides &&
    overrides.projectMaxWorkers !== undefined
  )
    lockedRuntime.projectMaxWorkers = overrides.projectMaxWorkers;
  if ("fileMaxBytes" in overrides && overrides.fileMaxBytes !== undefined)
    lockedRuntime.fileMaxBytes = overrides.fileMaxBytes;
  if ("uploadMaxBytes" in overrides && overrides.uploadMaxBytes !== undefined)
    lockedRuntime.uploadMaxBytes = overrides.uploadMaxBytes;
  if (
    "projectHostDevice" in overrides &&
    overrides.projectHostDevice !== undefined
  )
    lockedRuntime.projectHostDevice = overrides.projectHostDevice;

  configOrigins.set(merged, {
    bootstrap,
    envRuntime: { ...baseOrigin.envRuntime },
    ...(Object.keys(lockedRuntime).length > 0 ? { lockedRuntime } : {}),
  });
}

/**
 * Merges DB-backed Layer 2 runtime settings onto an already-bootstrapped `HubConfig` (after
 * SQLite opens and migrates). Layer 1 bootstrap fields are NEVER altered; Layer 2 fields
 * obey `env > settings > default`. Rejects unknown, bootstrap, or invalid DB rows.
 */
export function resolveConfigWithDbSettings(
  baseConfig: HubConfig,
  dbSettings: Record<string, unknown>,
): ResolvedConfig {
  const origin = originFromConfig(baseConfig);
  const parsedDb = parseSettingsLayer(dbSettings);
  // Layer 1 bootstrap fields (`host`, `tlsTerminatedUpstream`, `hindsightUrl`, …) are never
  // altered by DB settings; defer the bind guard to `resolveConfig()` / `loadConfig()` /
  // `startHub()` so callers assembling a Hub with a synthetic bind host (e.g. DF-19 node
  // tests) aren't rejected before `startHub()` binds its actual listener.
  return buildConfigAndProvenance(
    origin.bootstrap,
    origin.envRuntime,
    parsedDb,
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
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => configValuesEqual(item, b[i]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (k) => Object.hasOwn(bObj, k) && configValuesEqual(aObj[k], bObj[k]),
  );
}

/**
 * Formats provenance into the protocol's secret-safe diagnostic array (ordered by key).
 * `active` is the boot-resolved configuration currently in force; `pending` (when provided)
 * is the configuration that will take effect on the next restart from env + current DB rows.
 * Keys whose effective value differs between `active` and `pending` keep their active
 * `source`/`value` and report `restartRequired: true` alongside `pendingSource`/`pendingValue`.
 */
export function formatProvenanceDiagnostics(
  active: ConfigProvenance,
  pending: ConfigProvenance = active,
): HubConfigDiagnostics {
  const entries = (Object.keys(ENV) as ConfigKey[]).sort().map((key) => {
    const activeEntry = active[key];
    const pendingEntry = pending[key];
    const spec = CONFIG_SPECS[key];
    // Belt-and-suspenders redaction & URL sanitization: secret keys and URL credentials/query
    // strings can NEVER appear in diagnostics.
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

/**
 * Reads the environment. Unset and empty variables are the same thing. Throws `ConfigError`.
 * Backward-compatible wrapper over `resolveConfig({ env })`.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): HubConfig {
  return resolveConfig({ env }).config;
}

/**
 * Checks a config, whether it came from the environment or was built in code. `startHub`
 * runs this too, so no caller can skip the bind guard or loosen a limit past its cap.
 */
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
  // The UI directory is served before auth: if it holds the data directory, the database and
  // the vault key are downloadable (SEC-G1 G1-T6). Resolved first, so the comparison uses this
  // platform's separator on both sides: `loadConfig` resolves, but a caller (or a test) that
  // hands over `a/b` on Windows would otherwise compare `\`-joined against `/`-separated text.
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
