/**
 * OB-99: Google Antigravity CLI (`agy acp`, >= 1.5.12) brain via `acp-core.ts`.
 * - Honest `clientInfo`; never sends a system prompt or first-turn instructions (rules go via AGENTS.md, OB-98).
 * - Never reads tokens or calls Google endpoints (`antigravity-paths.ts` checks existence only).
 * - Guarded: single `default` account, owner's unshared bots only, never served proxy or approval brain.
 * - `SSH_CONNECTION` + `AGY_ACP_FORCE_FILE_STORAGE` keep auth in files; ambient Google/Gemini keys scrubbed.
 * - Per-turn read-only SQLite inspection catches masked `step_type = 17` errors returned with `end_turn`.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type BotId, sanitizeUpstreamModelId } from "@bokybot/protocol";
import { z } from "zod";
import { trimValidJpeg } from "../attachments/jpeg.ts";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import {
  ALL_AUDIO_MEDIA_TYPES,
  NO_AUDIO_INPUT,
  STDIO_AUDIO_INPUT,
} from "../providers/audio.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import { type AcpSpawn, type AcpTransport, acpSpawn } from "./acp.ts";
import {
  ACP_AUTH_REQUIRED,
  ACP_PROTOCOL_VERSION,
  type AcpConfigOptions,
  AcpConfigured,
  AcpCreated,
  AcpInit,
  type AcpModels,
  AcpOpened,
  AcpPrompted,
  type AcpPromptItem,
  type AcpRpc,
  AcpRpcError,
  type AcpTurnState,
  acpMcpEntry,
  acpModelOption,
  acpThoughtOption,
  buildAcpPrompt,
  connectAcp,
  createAcpHandlers,
  drainAcpTurn,
  extractAcpModels,
  extractAcpReportedModel,
  flattenChoices,
} from "./acp-core.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
  antigravitySignedIn,
} from "./antigravity-paths.ts";
import { readAntigravityTranscriptUsage } from "./antigravity-transcript.ts";
import {
  ANTIGRAVITY_USAGE_TIMEOUT_MS,
  type AntigravityUsageRun,
  antigravityPlanUsage,
  cachedAntigravityUsage,
} from "./antigravity-usage.ts";
import {
  createEventQueue,
  formatHandoff,
  semverAtLeast,
  sleepAbortable,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

const SETUP_MS = 90_000;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const NO_BROWSER_PREFIX = "No browser is available here";
const INVALID_IMAGE_ERROR_RE =
  /\bimage\b.*(invalid|corrupt|huffman|decode|unsupported|malformed)|(invalid|corrupt|malformed)\s+image|invalid\s+jpeg/i;
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
]);
const MIN_VERSION = [1, 5, 12] as const;
export const ANTIGRAVITY_MIN_VERSION = MIN_VERSION.join(".");
export const ANTIGRAVITY_CLIENT_INFO = Object.freeze({
  name: "bokybot",
  title: "BokyBot",
  version: "0.0.1",
});
/** The Hub owner's first account. Every other user signs in to their own `a-…` account. */
export const ANTIGRAVITY_ACCOUNT = "default";
export const ANTIGRAVITY_SIGN_IN_REQUIRED =
  "Sign in to Antigravity in Settings before you continue.";
export const ANTIGRAVITY_AUTH_TRANSIENT =
  "Antigravity authentication timed out while refreshing your session; please try again.";
export const ANTIGRAVITY_INVALID_IMAGE =
  "Antigravity could not decode the attached image (malformed or incomplete image file). Try re-saving or sending it as PNG.";
export const ANTIGRAVITY_CODE_REDIRECT_URI =
  "https://antigravity.google/oauth-callback";
const MAX_AUTH_URL_LENGTH = 16_384;

const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export const antigravitySupported = (version: string | null | undefined) =>
  semverAtLeast(version, MIN_VERSION);

/** OB-99: provenance-based refusal for runs Antigravity may not serve (INV-03). */
export function antigravityRunRefusal(
  spec: Pick<
    SessionSpec,
    "ownerOnly" | "personTyped" | "servedProxy" | "accountId"
  >,
): string | null {
  if (spec.ownerOnly !== true)
    return "Antigravity serves only its account owner's own bots, not one owned by or shared with another user";
  if (spec.servedProxy === true)
    return "Antigravity cannot be served as an OpenAI-compatible model proxy; it must run its own official agent loop";
  return null;
}

function linuxCaBundle(baseEnv: Readonly<Record<string, string | undefined>>) {
  if (
    process.platform !== "linux" ||
    baseEnv.SSL_CERT_FILE !== undefined ||
    baseEnv.SSL_CERT_DIR !== undefined
  )
    return undefined;
  for (const c of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (c && isAbsolute(c) && existsSync(c)) return c;
  }
  return undefined;
}

export function antigravityEnv(
  home: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: { tempDir?: string; login?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(hubChildEnv(baseEnv))) {
    if (REMOVED_ENV_KEYS.has(k.toUpperCase())) continue;
    if (options.login && (k === "DISPLAY" || k === "WAYLAND_DISPLAY")) continue;
    env[k] = v;
  }
  const ca = linuxCaBundle(baseEnv);
  return {
    ...env,
    ...(ca ? { SSL_CERT_FILE: ca } : {}),
    HOME: home,
    GEMINI_HOME: home,
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    PYTHONUNBUFFERED: "1",
    ...(options.tempDir ? { TMPDIR: options.tempDir } : {}),
  };
}

const ANTIGRAVITY_SETTINGS_JSON = `${JSON.stringify({ auth: { type: "oauth-personal" } })}\n`;

export async function prepareAntigravityProfile(home: string): Promise<string> {
  const acpDir = join(home, "antigravity-acp");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(acpDir, { recursive: true, mode: 0o700 });
  const settingsPath = join(acpDir, "settings.json");
  if (
    (await readFile(settingsPath, "utf8").catch(() => undefined)) !==
    ANTIGRAVITY_SETTINGS_JSON
  ) {
    const tmpPath = join(
      acpDir,
      `.settings.json.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      await writeFile(tmpPath, ANTIGRAVITY_SETTINGS_JSON, { mode: 0o600 });
      await rename(tmpPath, settingsPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
  return acpDir;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

export function parseAntigravityAuthorizationUrl(
  authorizationUrl: string,
): AntigravityAuthorizationUrl | undefined {
  if (
    authorizationUrl.length > MAX_AUTH_URL_LENGTH ||
    /\s/.test(authorizationUrl)
  )
    return undefined;
  const url = URL.parse(authorizationUrl);
  if (!url) return undefined;
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (
    url.origin !== "https://accounts.google.com" ||
    url.pathname !== "/o/oauth2/auth" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    !state ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI
  )
    return undefined;
  return { authorizationUrl, redirectUri, state };
}

export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > MAX_AUTH_URL_LENGTH || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  )
    return undefined;
  return value;
}

// Masked turn outcome inspection (step_type = 17 in SQLite conversation log)
const PLANNER_RESPONSE_STEP_TYPE = 15;
const ERROR_STEP_TYPE = 17;
const TOOL_CALL_STEP_TYPE = 132;
const STEP_STATUS_CANCELLED = 6;
const STEP_STATUS_ERROR = 7;
const NORMAL_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
]);
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const MAX_ATTEMPT_TEXT_BYTES = 4_096;
const KNOWN_STATUS_NAMES = [
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "RESOURCE_EXHAUSTED",
  "PERMISSION_DENIED",
  "DEADLINE_EXCEEDED",
  "INTERNAL_SERVER_ERROR",
  "SERVICE_UNAVAILABLE",
  "UNPROCESSABLE_ENTITY",
  "TOO_MANY_REQUESTS",
  "PAYLOAD_TOO_LARGE",
  "ALREADY_EXISTS",
  "UNAUTHENTICATED",
  "GATEWAY_TIMEOUT",
  "REQUEST_TIMEOUT",
  "UNIMPLEMENTED",
  "UNAUTHORIZED",
  "OUT_OF_RANGE",
  "BAD_REQUEST",
  "BAD_GATEWAY",
  "UNAVAILABLE",
  "NOT_FOUND",
  "CANCELLED",
  "FORBIDDEN",
  "DATA_LOSS",
  "INTERNAL",
  "CONFLICT",
  "ABORTED",
  "UNKNOWN",
  "GONE",
] as const;
const API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]{2,40})/s;
const STATUS_ERROR = new RegExp(
  `(${KNOWN_STATUS_NAMES.join("|")}) \\(code (\\d{3})\\): (\\P{Cc}+)`,
  "u",
);
const STATUS_ERROR_FALLBACK =
  /(?<![A-Z_])([A-Z_]{2,40}) \(code (\d{3})\): (\P{Cc}+)/u;
const TRANSPORT_ERROR =
  /\btransport error \(([A-Za-z_]{2,40}),\s*HTTP (\d{3})\)/;
const STATUS_NAME = /^[A-Z][A-Z_]{1,39}$/;
const ERROR_HEADER =
  "(?:Error:(?:\\s|$)|Agent execution terminated due to error\\b|Your AI credits balance is too low\\b|There was a network issue connecting to the server\\b|[Aa]gent executor error:(?:\\s|$))";
const ANTIGRAVITY_ERROR_CHUNK = new RegExp(`^\\s*${ERROR_HEADER}`);
const ANTIGRAVITY_ERROR_START = new RegExp(
  `^\\s*(?:${ERROR_HEADER}|API Error: \\d{3}\\b|transport error \\([A-Za-z_]{2,40},\\s*HTTP \\d{3}\\)|(?:${KNOWN_STATUS_NAMES.join("|")}|[A-Z_]{2,40}) \\(code \\d{3}\\):)`,
);

export const isAntigravityErrorChunk = (text: string) =>
  text.trim() !== "" &&
  (ANTIGRAVITY_ERROR_CHUNK.test(text) ||
    API_ERROR.test(text) ||
    STATUS_ERROR.test(text) ||
    TRANSPORT_ERROR.test(text));

const hasRealAssistantText = (attemptText: string) =>
  attemptText.trim() !== "" && !ANTIGRAVITY_ERROR_START.test(attemptText);

const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
const NO_CAPACITY_AVAILABLE = /\bNo capacity available\b/i;
const UNSPECIFIED_STOP_REASON = /\bunspecified provider stop reason\b/i;
const OUTPUT_RETRIES_EXHAUSTED = /\bOutput retries exhausted\b/i;
const SQLITE_BUSY_ERROR =
  /\b(?:database (?:is|table is) locked|SQLITE_BUSY)\b/i;
const SQLITE_READONLY_OR_CORRUPT_ERROR =
  /\b(?:attempt to write a readonly database|SQLITE_READONLY|database disk image is malformed|SQLITE_CORRUPT|file is not a database)\b/i;
const MCP_STARTUP_ERROR =
  /\b(?:failed to preload[^\n]{0,120}mcp|preload(?:ing)?[^\n]{0,80}mcp servers?|mcp server[^\n]{0,80}(?:failed|deadline|timeout|closed|eof)|calling "tools\/list")\b/i;
const TRANSIENT_TIMEOUT =
  /\b(?:context deadline exceeded|TLS handshake timeout|ETIMEDOUT|i\/o timeout)\b/i;
const TRANSIENT_NETWORK =
  /(?:stream reading error|connection reset(?: by peer)?|unexpected EOF|broken pipe|ECONNRESET|ECONNREFUSED|connection refused|socket hang up|client transport closed|dial tcp|\blookup\b[^\n]{1,120}\bon\b|no such host|temporary failure in name resolution|server misbehaving|network is unreachable|There was a network issue connecting to the server)/i;
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const NON_RETRYABLE_ERROR_HTTP = new Set(["401", "403", "404", "413", "422"]);
const NON_RETRYABLE_ERROR_STATUS = new Set([
  "PERMISSION_DENIED",
  "FORBIDDEN",
  "UNAUTHENTICATED",
  "UNAUTHORIZED",
  "UNIMPLEMENTED",
  "PAYLOAD_TOO_LARGE",
  "NOT_FOUND",
  "UNPROCESSABLE_ENTITY",
]);
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)/;
const RESET_DELAY =
  /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]]|$)/;
const RETRY_DELAY =
  /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]]|$)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;
const CONVERSATION_SEGMENTS = ["antigravity-acp", "conversations"] as const;

export type AntigravityTransientReason =
  | "provider_unavailable"
  | "output_retries_exhausted"
  | "upstream_internal"
  | "upstream_timeout"
  | "sqlite_busy"
  | "mcp_startup";
export type AntigravityBrokenReason =
  | "invalid_thinking_signature"
  | "sqlite_readonly";
type AntigravityErrorMeta = { httpStatus?: string; statusName?: string };
export type AntigravityTurnFailure =
  | ({
      kind: "quota";
      message: string;
      resetsAt?: number;
    } & AntigravityErrorMeta)
  | ({
      kind: "transient";
      reason: AntigravityTransientReason;
      message: string;
      resetsAt?: number;
    } & AntigravityErrorMeta)
  | ({ kind: "invalid_argument"; message: string } & AntigravityErrorMeta)
  | ({
      kind: "broken";
      reason?: AntigravityBrokenReason;
      message: string;
    } & AntigravityErrorMeta)
  | ({ kind: "error"; message: string } & AntigravityErrorMeta);

function resetAtMsFrom(text: string, nowMs: number): number | undefined {
  const ts = RESET_TIMESTAMP.exec(text)?.[1];
  if (ts !== undefined) {
    const parsed = Date.parse(ts);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1];
  if (!delay) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART))
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit ?? ""] ?? 0);
  return delayMs > 0 ? Math.round(nowMs + delayMs) : undefined;
}

const FAIL_RULES: readonly {
  match: (
    http: string | undefined,
    status: string | undefined,
    text: string,
  ) => boolean;
  failure: AntigravityTurnFailure;
  reset?: boolean;
}[] = [
  {
    match: (_, __, t) => INVALID_THINKING_SIGNATURE.test(t),
    failure: {
      kind: "broken",
      message:
        "Antigravity's saved session can no longer be resumed. The next message starts a fresh session.",
    },
  },
  {
    match: (_, __, t) => SQLITE_READONLY_OR_CORRUPT_ERROR.test(t),
    failure: {
      kind: "broken",
      reason: "sqlite_readonly",
      message:
        "Antigravity's saved session database could not be written. The next message starts a fresh session.",
    },
  },
  {
    match: (_, __, t) => SQLITE_BUSY_ERROR.test(t),
    failure: {
      kind: "transient",
      reason: "sqlite_busy",
      message:
        "Antigravity hit temporary local session storage contention. Try again shortly.",
    },
  },
  {
    match: (_, __, t) => MCP_STARTUP_ERROR.test(t),
    failure: {
      kind: "transient",
      reason: "mcp_startup",
      message:
        "Antigravity timed out starting its tool bridge. Try again shortly.",
    },
  },
  {
    match: (h, s) => h === "429" || s === "RESOURCE_EXHAUSTED",
    failure: {
      kind: "quota",
      message: "Antigravity rate limit reached. Try again shortly.",
    },
    reset: true,
  },
  {
    match: (h, s, t) =>
      h === "503" ||
      s === "UNAVAILABLE" ||
      s === "SERVICE_UNAVAILABLE" ||
      NO_CAPACITY_AVAILABLE.test(t),
    failure: {
      kind: "transient",
      reason: "provider_unavailable",
      message:
        "Antigravity is temporarily out of capacity for this model. Try again shortly.",
    },
    reset: true,
  },
  {
    match: (_, __, t) =>
      UNSPECIFIED_STOP_REASON.test(t) || OUTPUT_RETRIES_EXHAUSTED.test(t),
    failure: {
      kind: "transient",
      reason: "output_retries_exhausted",
      message:
        "Antigravity hit a temporary model output error after retries. Try again shortly.",
    },
  },
  {
    match: (h, s, t) =>
      h === "504" ||
      s === "DEADLINE_EXCEEDED" ||
      s === "GATEWAY_TIMEOUT" ||
      TRANSIENT_TIMEOUT.test(t),
    failure: {
      kind: "transient",
      reason: "upstream_timeout",
      message:
        "Antigravity timed out waiting for the upstream model. Try again shortly.",
    },
    reset: true,
  },
  {
    match: (h, s) =>
      h === "500" ||
      h === "502" ||
      s === "INTERNAL" ||
      s === "INTERNAL_SERVER_ERROR" ||
      s === "BAD_GATEWAY",
    failure: {
      kind: "transient",
      reason: "upstream_internal",
      message: "Antigravity hit a temporary upstream error. Try again shortly.",
    },
    reset: true,
  },
  {
    match: (_, __, t) => TRANSIENT_NETWORK.test(t),
    failure: {
      kind: "transient",
      reason: "provider_unavailable",
      message:
        "Antigravity lost its connection to the upstream model. Try again shortly.",
    },
  },
  {
    match: (h, s) =>
      h === "400" || s === "INVALID_ARGUMENT" || s === "BAD_REQUEST",
    failure: {
      kind: "invalid_argument",
      message:
        "Antigravity rejected this turn (invalid request). The session was reset; try again.",
    },
  },
];

/** Classifies `stopReason` and optional `step_type = 17` payload into safe Hub-authored failures. */
export function parseAntigravityErrorStep(
  stopReason: string,
  errorStepText: string | undefined,
  nowMs: number,
): AntigravityTurnFailure | undefined {
  if (errorStepText === undefined && stopReason !== "refusal") return undefined;
  const text = errorStepText ?? "";
  const apiMatch = API_ERROR.exec(text);
  const statusMatch = apiMatch
    ? null
    : (STATUS_ERROR.exec(text) ?? STATUS_ERROR_FALLBACK.exec(text));
  const transportMatch =
    apiMatch || statusMatch ? null : TRANSPORT_ERROR.exec(text);
  const httpStatus = apiMatch?.[1] ?? statusMatch?.[2] ?? transportMatch?.[2];
  const rawStatus =
    apiMatch?.[3] ??
    statusMatch?.[1] ??
    transportMatch?.[1]?.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
  const statusName =
    rawStatus && STATUS_NAME.test(rawStatus) ? rawStatus : undefined;
  const meta: AntigravityErrorMeta = {
    ...(httpStatus ? { httpStatus } : {}),
    ...(statusName ? { statusName } : {}),
  };
  const withReset = () => {
    const resetsAt = resetAtMsFrom(text, nowMs);
    return resetsAt !== undefined ? { resetsAt } : {};
  };
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text))
    return {
      kind: "quota",
      message: "You have reached your Antigravity quota for this period.",
      ...withReset(),
      ...meta,
    };
  const rule = FAIL_RULES.find((r) => r.match(httpStatus, statusName, text));
  if (!rule)
    return {
      kind: "error",
      message: "Antigravity stopped this turn because of an error.",
      ...meta,
    };
  return {
    ...rule.failure,
    ...(rule.reset ? withReset() : {}),
    ...meta,
  } as AntigravityTurnFailure;
}

function readSqliteSteps<T>(
  file: string,
  fn: (db: Database) => T,
): T | undefined {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    db.exec("PRAGMA busy_timeout = 750");
    if (
      !db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'",
        )
        .get()
    )
      return undefined;
    return fn(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function isPrintableProtoString(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      code === 0xfffd ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
      return false;
    }
  }
  return true;
}

function extractProtoStrings(bytes: Uint8Array, depth = 0): string[] {
  if (depth > 8) return [];
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    let tag = 0;
    let shift = 0;
    while (i < bytes.length && shift < 35) {
      const b = bytes[i++] ?? 0;
      tag |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    const wire = tag & 7;
    const field = tag >>> 3;
    if (field === 0) return [];
    if (wire === 0) {
      while (i < bytes.length && ((bytes[i++] ?? 0) & 0x80) !== 0) {}
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 2) {
      let len = 0;
      let s = 0;
      while (i < bytes.length && s < 35) {
        const b = bytes[i++] ?? 0;
        len |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) break;
        s += 7;
      }
      if (len < 0 || i + len > bytes.length) return [];
      const slice = bytes.subarray(i, i + len);
      i += len;
      const nested = extractProtoStrings(slice, depth + 1);
      if (nested.length > 0) out.push(...nested);
      else if (slice.length > 0) {
        const txt = new TextDecoder("utf-8", { fatal: false }).decode(slice);
        if (isPrintableProtoString(txt)) out.push(txt);
      }
    } else if (wire === 5) {
      i += 4;
    } else {
      return [];
    }
  }
  return i === bytes.length ? out : [];
}

function decodeAntigravityErrorPayload(payload: unknown): string {
  if (payload instanceof Uint8Array) {
    if (
      payload.length >= 2 &&
      payload[0] === 0x08 &&
      payload[1] === ERROR_STEP_TYPE
    ) {
      const extracted = extractProtoStrings(payload);
      if (extracted.length > 0) return extracted.join("\n");
    }
    return new TextDecoder().decode(payload);
  }
  return typeof payload === "string" ? payload : "";
}

function isCompletedPlannerStep(head: unknown): boolean {
  if (
    head instanceof Uint8Array &&
    head.length >= 4 &&
    head[0] === 0x08 &&
    head[1] === PLANNER_RESPONSE_STEP_TYPE &&
    head[2] === 0x20
  ) {
    const status = head[3];
    return status !== STEP_STATUS_CANCELLED && status !== STEP_STATUS_ERROR;
  }
  return true;
}

export interface AntigravityTurnOutcomeOptions {
  /** True when the turn emitted real assistant text (not an error chunk). Defaults to true when omitted. */
  hasAssistantResponse?: boolean;
}

export async function watchAntigravityTurnOutcome(
  profileDirectory: string,
  sessionId: string,
  now: () => number = Date.now,
): Promise<
  (
    stopReason: string,
    outcomeOpts?: AntigravityTurnOutcomeOptions,
  ) => Promise<AntigravityTurnFailure | undefined>
> {
  const typedOnly = async (
    stopReason: string,
    _outcomeOpts?: AntigravityTurnOutcomeOptions,
  ) => parseAntigravityErrorStep(stopReason, undefined, now());
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...CONVERSATION_SEGMENTS, `${sessionId}.db`];
  const root = await antigravityProfileRoot(profileDirectory);
  if (!root) return typedOnly;
  if (
    !(await antigravityManagedPath(root, CONVERSATION_SEGMENTS, "directory")) &&
    !(await antigravityManagedPath(root, ["antigravity-acp"], "directory"))
  )
    return typedOnly;

  const existing = await antigravityManagedPath(root, segments, "file");
  let beforeId: { dev: number; ino: number } | undefined;
  let startIndex = -1;
  if (existing) {
    beforeId = { dev: existing.info.dev, ino: existing.info.ino };
    const idx = readSqliteSteps(existing.path, (db) => {
      const row = db.query("SELECT max(idx) AS idx FROM steps").get() as {
        idx?: unknown;
      } | null;
      return typeof row?.idx === "number" ? row.idx : -1;
    });
    if (idx === undefined) return typedOnly;
    startIndex = idx;
  } else if (
    await lstat(join(root, ...segments)).then(
      () => true,
      () => false,
    )
  ) {
    return typedOnly;
  }

  return async (
    stopReason: string,
    outcomeOpts?: AntigravityTurnOutcomeOptions,
  ) => {
    const after = await antigravityManagedPath(root, segments, "file");
    const sameFile =
      after !== undefined &&
      (beforeId === undefined ||
        (after.info.dev === beforeId.dev && after.info.ino === beforeId.ino));
    let errorStepText: string | undefined;
    if (sameFile) {
      const allowRecovery =
        NORMAL_STOP_REASONS.has(stopReason) &&
        outcomeOpts?.hasAssistantResponse !== false;
      const step = readSqliteSteps(after.path, (db) => {
        const row = db
          .query(
            `SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload
             FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx DESC LIMIT 1`,
          )
          .get(MAX_ERROR_PAYLOAD_BYTES, startIndex, ERROR_STEP_TYPE) as {
          idx?: unknown;
          type?: unknown;
          payload?: unknown;
        } | null;
        if (typeof row?.type !== "number" || typeof row.idx !== "number")
          return undefined;
        if (allowRecovery) {
          const later = db
            .query(
              `SELECT step_type AS type, substr(step_payload, 1, 16) AS head
               FROM steps WHERE idx > ? AND step_type IN (?, ?) ORDER BY idx DESC LIMIT 1`,
            )
            .get(row.idx, PLANNER_RESPONSE_STEP_TYPE, TOOL_CALL_STEP_TYPE) as {
            type?: unknown;
            head?: unknown;
          } | null;
          if (
            later?.type === PLANNER_RESPONSE_STEP_TYPE &&
            isCompletedPlannerStep(later.head)
          ) {
            return undefined;
          }
        }
        return {
          type: row.type,
          payload: decodeAntigravityErrorPayload(row.payload),
        };
      });
      if (step?.type === ERROR_STEP_TYPE) errorStepText = step.payload;
    }
    return parseAntigravityErrorStep(stopReason, errorStepText, now());
  };
}

// Antigravity ACP error helpers
function clipErrorData(data: unknown): string | undefined {
  if (data === null || data === undefined) return undefined;
  let raw: string;
  try {
    raw = typeof data === "string" ? data : JSON.stringify(data);
  } catch {
    return undefined;
  }
  const cleaned = raw
    .replace(/[\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 512);
  return cleaned || undefined;
}

class AntigravityAcpError extends AcpRpcError {
  readonly errorData?: string;
  constructor(
    code: number,
    readonly errorMessage?: string,
    rawData?: unknown,
  ) {
    super(code, undefined, "antigravity acp request failed");
    const clipped = clipErrorData(rawData);
    if (clipped !== undefined) this.errorData = clipped;
  }
}

const isNoBrowserAuthError = (err: unknown) =>
  err instanceof AntigravityAcpError &&
  err.code === INTERNAL_ERROR &&
  (err.errorMessage?.startsWith(NO_BROWSER_PREFIX) ?? false);
const isSignInRequiredError = (err: unknown) =>
  err instanceof AntigravityAcpError &&
  (err.code === ACP_AUTH_REQUIRED || isNoBrowserAuthError(err));
const isInvalidImagePromptError = (err: unknown): err is AntigravityAcpError =>
  err instanceof AntigravityAcpError &&
  err.code === INVALID_PARAMS &&
  (INVALID_IMAGE_ERROR_RE.test(err.errorMessage ?? "") ||
    INVALID_IMAGE_ERROR_RE.test(err.errorData ?? ""));
const isSetupTimeoutError = (err: unknown) =>
  err instanceof Error &&
  (err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    err.message === "antigravity acp aborted");
const isRetryableSetupError = (err: unknown, signedIn: boolean) =>
  (signedIn && isNoBrowserAuthError(err)) ||
  isSetupTimeoutError(err) ||
  (err instanceof Error && err.message === "antigravity acp exited");

function classifyAntigravityError(err: unknown): string {
  if (isNoBrowserAuthError(err)) return "no_browser_auth";
  if (isSignInRequiredError(err)) return "auth_required";
  if (isInvalidImagePromptError(err)) return "invalid_image";
  if (isSetupTimeoutError(err)) return "timeout";
  if (err instanceof AntigravityAcpError) return "acp_error";
  if (err instanceof RuntimeRefused) return "refused";
  if (err instanceof z.ZodError) return "invalid_response";
  if (err instanceof Error) {
    if (err.message === "antigravity acp exited") return "process_exited";
    if (err.message === "antigravity acp protocol version unsupported")
      return "protocol_unsupported";
    if (err.message === "model not offered") return "model_not_offered";
    if (err.message === "model not applied") return "model_not_applied";
  }
  return "unexpected_error";
}

const connect = (
  transport: AcpTransport,
  serve: {
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
  },
) =>
  connectAcp(transport, serve, {
    exitedMessage: "antigravity acp exited",
    abortedMessage: "antigravity acp aborted",
    makeError: (err) => {
      const e = err as { code: number; message?: string; data?: unknown };
      return new AntigravityAcpError(e.code, e.message, e.data);
    },
  });

const legacyFamilyFor = (offeredIds: readonly string[], model: string) =>
  offeredIds
    .filter((f) => model.startsWith(`${f}-`))
    .sort((a, b) => b.length - a.length)[0];

/** DF-39's hand-over, fenced as untrusted data (INV-15). */
export const antigravityHandoff = (handoff: string) =>
  formatHandoff(handoff, { stripFence: true, sep: "\n" });

const DEFAULT_TRANSIENT_BACKOFF_MS = [1_500, 3_000] as const;
const TASK_TRANSIENT_BACKOFF_MS = [5_000, 15_000] as const;
const TASK_SETUP_BACKOFF_MS = [15_000, 45_000, 90_000] as const;
const MAX_TURN_RETRY_BACKOFF_MS = 5_000;
const MAX_TASK_TURN_RETRY_BACKOFF_MS = 30_000;
const MAX_RETRY_BACKOFF_MS = 90_000;
const TRANSIENT_CONTINUATION_PROMPT =
  "Continue from where the previous step stopped due to a temporary provider error.";
const RECOVERY_CONTINUATION_PROMPT =
  "Continue from where the previous step stopped.";

/**
 * Default simultaneous active Antigravity ACP processes per account.
 * Raised from 3 (2 tasks + 1 interactive) to 6 (4 workers + 1 reserved coordinator/supervision
 * slot + 1 reserved interactive chat slot). Configurable 1..16 via `BOKY_ANTIGRAVITY_MAX_CONCURRENT`
 * or the `antigravityMaxConcurrent` Hub runtime setting.
 */
export const DEFAULT_ANTIGRAVITY_MAX_CONCURRENT = 6;
export const MAX_ANTIGRAVITY_MAX_CONCURRENT = 16;
export const ANTIGRAVITY_RATE_LIMIT_THROTTLE_DEFAULT_MS = 60_000;
export const ANTIGRAVITY_RATE_LIMIT_THROTTLE_MIN_MS = 15_000;
export const ANTIGRAVITY_RATE_LIMIT_THROTTLE_MAX_MS = 120_000;
export const DEFAULT_ANTIGRAVITY_PRUNE_GRACE_MS = 60_000;
const STALE_SESSION_TMP_MS = 60 * 60_000;
const MAX_STANDALONE_CONVERSATION_DBS = 32;

export function resolveAntigravityMaxConcurrent(
  explicit: number | undefined,
  env: Readonly<Record<string, string | undefined>>,
): number {
  if (explicit !== undefined)
    return Number.isInteger(explicit) && explicit >= 1
      ? Math.min(MAX_ANTIGRAVITY_MAX_CONCURRENT, explicit)
      : DEFAULT_ANTIGRAVITY_MAX_CONCURRENT;
  const raw = (
    env.BOKY_ANTIGRAVITY_MAX_CONCURRENT ??
    process.env.BOKY_ANTIGRAVITY_MAX_CONCURRENT
  )?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_ANTIGRAVITY_MAX_CONCURRENT;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1
    ? Math.min(MAX_ANTIGRAVITY_MAX_CONCURRENT, parsed)
    : DEFAULT_ANTIGRAVITY_MAX_CONCURRENT;
}

const abortErrorFrom = (signal: AbortSignal) =>
  signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");

export interface AntigravitySlotCaps {
  readonly maxConcurrent: number;
  /** Maximum active task sessions (coordinators + workers); reserves 1 slot for interactive chat when maxConcurrent >= 2. */
  readonly maxTaskConcurrent: number;
  /** Maximum active non-coordinator worker sessions; reserves 1 dedicated coordinator/supervision slot when maxConcurrent >= 4. */
  readonly maxWorkerConcurrent: number;
}

export function computeAntigravitySlotCaps(
  maxConcurrent: number,
  rateLimited = false,
): AntigravitySlotCaps {
  const total = Math.max(
    1,
    Math.min(MAX_ANTIGRAVITY_MAX_CONCURRENT, Math.trunc(maxConcurrent)),
  );
  const maxTaskConcurrent = Math.max(1, total - 1);
  const baseWorkerConcurrent =
    total >= 4 ? Math.max(1, maxTaskConcurrent - 1) : maxTaskConcurrent;
  const maxWorkerConcurrent = rateLimited
    ? Math.min(
        baseWorkerConcurrent,
        Math.max(1, Math.min(2, Math.floor(baseWorkerConcurrent / 2) || 1)),
      )
    : baseWorkerConcurrent;
  return {
    maxConcurrent: total,
    maxTaskConcurrent,
    maxWorkerConcurrent,
  };
}

interface PriorityWaiter {
  readonly priority: number;
  readonly isTaskRun?: boolean;
  readonly isCoordinator?: boolean;
  grant(): void;
}
interface AccountCoordinator {
  maxConcurrent: number;
  maxTaskConcurrent: number;
  maxWorkerConcurrent: number;
  activeCount: number;
  activeTaskCount: number;
  activeWorkerCount: number;
  rateLimitedUntil: number;
  pinCount: number;
  readonly protectedSessions: Map<string, number>;
  readonly slotWaiters: PriorityWaiter[];
  startupBusy: boolean;
  readonly startupWaiters: PriorityWaiter[];
  pin(): () => void;
  retainSession(id: string): void;
  releaseSession(id: string): void;
  noteRateLimit(nowMs: number, resetsAt?: number): void;
  acquireSlot(
    maxConcurrent: number,
    opts: {
      signal?: AbortSignal | undefined;
      isTaskRun: boolean;
      isCoordinator: boolean;
      isDelegation: boolean;
      nowMs?: number | undefined;
    },
  ): Promise<() => void>;
  withSessionOpenGate<T>(
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal | undefined; priority?: number },
  ): Promise<T>;
}

const coordinatorsByHome = new Map<string, AccountCoordinator>();

function enqueueByPriority(queue: PriorityWaiter[], waiter: PriorityWaiter) {
  const idx = queue.findIndex((w) => w.priority > waiter.priority);
  if (idx >= 0) queue.splice(idx, 0, waiter);
  else queue.push(waiter);
}

function waitPriority(
  queue: PriorityWaiter[],
  priority: number,
  signal: AbortSignal | undefined,
  onEvict: () => void,
  opts?: { isTaskRun?: boolean; isCoordinator?: boolean },
) {
  return new Promise<void>((resolveWait, rejectWait) => {
    if (signal?.aborted) return rejectWait(abortErrorFrom(signal));
    const onAbort = () => {
      const idx = queue.indexOf(waiter);
      if (idx >= 0) queue.splice(idx, 1);
      onEvict();
      rejectWait(abortErrorFrom(signal as AbortSignal));
    };
    const waiter: PriorityWaiter = {
      priority,
      ...(opts?.isTaskRun !== undefined ? { isTaskRun: opts.isTaskRun } : {}),
      ...(opts?.isCoordinator !== undefined
        ? { isCoordinator: opts.isCoordinator }
        : {}),
      grant() {
        signal?.removeEventListener("abort", onAbort);
        resolveWait();
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    enqueueByPriority(queue, waiter);
  });
}

function getAccountCoordinator(home: string): AccountCoordinator {
  const key = resolve(home);
  const existing = coordinatorsByHome.get(key);
  if (existing) return existing;

  let rateLimitTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRateLimitTimer = () => {
    if (rateLimitTimer !== undefined) {
      clearTimeout(rateLimitTimer);
      rateLimitTimer = undefined;
    }
  };
  const evictIfIdle = () => {
    if (
      c.activeCount === 0 &&
      c.activeTaskCount === 0 &&
      c.activeWorkerCount === 0 &&
      c.pinCount === 0 &&
      c.slotWaiters.length === 0 &&
      !c.startupBusy &&
      c.startupWaiters.length === 0 &&
      c.protectedSessions.size === 0
    ) {
      clearRateLimitTimer();
      coordinatorsByHome.delete(key);
    }
  };

  const syncCaps = (maxConcurrent: number, nowMs: number) => {
    const throttled = c.rateLimitedUntil > nowMs;
    const caps = computeAntigravitySlotCaps(maxConcurrent, throttled);
    c.maxConcurrent = caps.maxConcurrent;
    c.maxTaskConcurrent = caps.maxTaskConcurrent;
    c.maxWorkerConcurrent = caps.maxWorkerConcurrent;
  };

  const canWaiterStart = (w: PriorityWaiter): boolean => {
    if (c.activeCount >= c.maxConcurrent) return false;
    if (!w.isTaskRun) return true;
    if (c.activeTaskCount >= c.maxTaskConcurrent) return false;
    if (w.isCoordinator) return true;
    return c.activeWorkerCount < c.maxWorkerConcurrent;
  };

  const drainSlotWaiters = (nowMs = Date.now()) => {
    syncCaps(c.maxConcurrent, nowMs);
    while (c.activeCount < c.maxConcurrent) {
      const nextIdx = c.slotWaiters.findIndex(canWaiterStart);
      if (nextIdx < 0) break;
      const [next] = c.slotWaiters.splice(nextIdx, 1);
      if (!next) break;
      c.activeCount++;
      if (next.isTaskRun) {
        c.activeTaskCount++;
        if (!next.isCoordinator) c.activeWorkerCount++;
      }
      next.grant();
    }
  };

  const makeSlotRelease = (
    countedAsTask: boolean,
    countedAsWorker: boolean,
  ) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      c.activeCount = Math.max(0, c.activeCount - 1);
      if (countedAsTask) c.activeTaskCount = Math.max(0, c.activeTaskCount - 1);
      if (countedAsWorker)
        c.activeWorkerCount = Math.max(0, c.activeWorkerCount - 1);
      drainSlotWaiters();
      evictIfIdle();
    };
  };

  const defaultCaps = computeAntigravitySlotCaps(
    DEFAULT_ANTIGRAVITY_MAX_CONCURRENT,
  );
  const c: AccountCoordinator = {
    maxConcurrent: defaultCaps.maxConcurrent,
    maxTaskConcurrent: defaultCaps.maxTaskConcurrent,
    maxWorkerConcurrent: defaultCaps.maxWorkerConcurrent,
    activeCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
    rateLimitedUntil: 0,
    pinCount: 0,
    protectedSessions: new Map(),
    slotWaiters: [],
    startupBusy: false,
    startupWaiters: [],
    pin() {
      c.pinCount++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        c.pinCount = Math.max(0, c.pinCount - 1);
        evictIfIdle();
      };
    },
    retainSession(id) {
      if (id)
        c.protectedSessions.set(id, (c.protectedSessions.get(id) ?? 0) + 1);
    },
    releaseSession(id) {
      const cur = c.protectedSessions.get(id);
      if (cur === undefined) return;
      if (cur <= 1) c.protectedSessions.delete(id);
      else c.protectedSessions.set(id, cur - 1);
      evictIfIdle();
    },
    noteRateLimit(nowMs, resetsAt) {
      const delta =
        resetsAt !== undefined && Number.isFinite(resetsAt)
          ? resetsAt - nowMs
          : ANTIGRAVITY_RATE_LIMIT_THROTTLE_DEFAULT_MS;
      const bounded = Math.max(
        ANTIGRAVITY_RATE_LIMIT_THROTTLE_MIN_MS,
        Math.min(ANTIGRAVITY_RATE_LIMIT_THROTTLE_MAX_MS, delta),
      );
      c.rateLimitedUntil = Math.max(c.rateLimitedUntil, nowMs + bounded);
      syncCaps(c.maxConcurrent, nowMs);
      clearRateLimitTimer();
      const waitMs = Math.max(1, c.rateLimitedUntil - nowMs);
      rateLimitTimer = setTimeout(() => {
        rateLimitTimer = undefined;
        drainSlotWaiters();
        evictIfIdle();
      }, waitMs);
      rateLimitTimer.unref?.();
    },
    async acquireSlot(maxConcurrent, opts) {
      opts.signal?.throwIfAborted();
      const nowMs = opts.nowMs ?? Date.now();
      syncCaps(maxConcurrent, nowMs);
      if (opts.isDelegation) {
        c.activeCount++;
        return makeSlotRelease(false, false);
      }
      const priority = !opts.isTaskRun ? 0 : opts.isCoordinator ? 1 : 2;
      const countedAsWorker = opts.isTaskRun && !opts.isCoordinator;
      const higherOrEqualQueued = c.slotWaiters.some(
        (w) => w.priority <= priority,
      );
      const canNow =
        !higherOrEqualQueued &&
        c.activeCount < c.maxConcurrent &&
        (!opts.isTaskRun ||
          (c.activeTaskCount < c.maxTaskConcurrent &&
            (opts.isCoordinator ||
              c.activeWorkerCount < c.maxWorkerConcurrent)));
      if (canNow) {
        c.activeCount++;
        if (opts.isTaskRun) {
          c.activeTaskCount++;
          if (countedAsWorker) c.activeWorkerCount++;
        }
        return makeSlotRelease(opts.isTaskRun, countedAsWorker);
      }
      await waitPriority(c.slotWaiters, priority, opts.signal, evictIfIdle, {
        isTaskRun: opts.isTaskRun,
        isCoordinator: opts.isCoordinator,
      });
      const release = makeSlotRelease(opts.isTaskRun, countedAsWorker);
      if (opts.signal?.aborted) {
        release();
        throw abortErrorFrom(opts.signal);
      }
      return release;
    },
    async withSessionOpenGate<T>(
      fn: () => Promise<T>,
      opts?: { signal?: AbortSignal | undefined; priority?: number },
    ) {
      opts?.signal?.throwIfAborted();
      if (c.startupBusy || c.startupWaiters.length > 0)
        await waitPriority(
          c.startupWaiters,
          opts?.priority ?? 0,
          opts?.signal,
          evictIfIdle,
        );
      else c.startupBusy = true;
      try {
        opts?.signal?.throwIfAborted();
        return await fn();
      } finally {
        const next = c.startupWaiters.shift();
        if (next) next.grant();
        else {
          c.startupBusy = false;
          evictIfIdle();
        }
      }
    },
  };
  coordinatorsByHome.set(key, c);
  return c;
}

const CONVERSATION_DB_FILE = /^([\w-]+)\.db$/;
const CONVERSATION_SIDECAR_FILE = /^([\w-]+)\.db-(?:wal|shm|journal)$/;
const DB_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function isHealthySqliteDatabase(file: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    db.exec("PRAGMA busy_timeout = 250");
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return true;
  } catch (err) {
    return /locked|busy/i.test(err instanceof Error ? err.message : "");
  } finally {
    db?.close();
  }
}

async function unlinkRegularIfPresent(filePath: string): Promise<boolean> {
  const st = await lstat(filePath).catch(() => undefined);
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  await rm(filePath, { force: true }).catch(() => {});
  return true;
}

async function ensureOwnerReadWrite(filePath: string): Promise<boolean> {
  const st = await lstat(filePath).catch(() => undefined);
  if (!st || st.isSymbolicLink() || !st.isFile() || (st.mode & 0o600) === 0o600)
    return false;
  await chmod(filePath, 0o600).catch(() => {});
  return true;
}

async function removeConversationDbBundle(
  convDirPath: string,
  sessionId: string,
) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return false;
  const base = join(convDirPath, `${sessionId}.db`);
  const removed = await unlinkRegularIfPresent(base);
  for (const s of DB_SUFFIXES) await unlinkRegularIfPresent(`${base}${s}`);
  return removed;
}

export interface AntigravityRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  /** Absent: only the `default` account exists. */
  accountExists?(accountId: string): boolean;
  logger: Pick<Logger, "warn">;
  spawn?: AcpSpawn;
  bwrap?: () => Promise<string | undefined>;
  setupMs?: number;
  maxConcurrent?: number | (() => number | undefined);
  referencedSessions?: () => Iterable<string>;
  pruneGraceMs?: number;
  retryBackoffMs?: readonly number[];
  retrySleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  usageRun?: AntigravityUsageRun;
  usageTimeoutMs?: number;
  now?: () => number;
}

/** OB-99 (#566): only the Hub's managed, SHA-512-verified, supported copy may run. */
export const verifiedAntigravityInstall = (
  install: RuntimeInstall,
): install is RuntimeInstall & { path: string; version: string } =>
  install.status === "managed" &&
  !!install.path &&
  !!install.version &&
  antigravitySupported(install.version);

export function antigravityRuntime(
  options: AntigravityRuntimeOptions,
): RuntimeAdapter {
  const spawn = options.spawn ?? acpSpawn;
  const setupMs = options.setupMs ?? SETUP_MS;
  const retrySleep = options.retrySleep ?? sleepAbortable;
  const now = options.now ?? Date.now;
  const resolveLiveMaxConcurrent = () =>
    resolveAntigravityMaxConcurrent(
      typeof options.maxConcurrent === "function"
        ? options.maxConcurrent()
        : options.maxConcurrent,
      options.env,
    );
  const pruneGraceMs =
    options.pruneGraceMs ?? DEFAULT_ANTIGRAVITY_PRUNE_GRACE_MS;
  const catalogs = new Map<string, RuntimeModel[]>();
  const reasoningByModel = new Map<string, string[]>();
  const probedModels = new Map<string, Set<string>>();
  const probing = new Map<string, Promise<RuntimeModel[]>>();
  let probedTakesAudio: boolean | undefined;
  const MAX_PROBED_MODELS = 64;
  const MODEL_PROBE_SWITCH_MS = 5_000;

  async function maintainAntigravityStorage(
    home: string,
    coordinator: AccountCoordinator,
    extraProtectedId?: string,
  ): Promise<void> {
    const root = await antigravityProfileRoot(home);
    if (!root) return;
    const acpDir = await antigravityManagedPath(
      root,
      ["antigravity-acp"],
      "directory",
    );
    if (!acpDir) return;
    const liveIds = new Set(coordinator.protectedSessions.keys());
    if (extraProtectedId) liveIds.add(extraProtectedId);
    const alone =
      coordinator.protectedSessions.size === 0 ||
      (coordinator.protectedSessions.size === 1 &&
        extraProtectedId !== undefined &&
        coordinator.protectedSessions.get(extraProtectedId) === 1);
    const protectedIds = new Set(liveIds);
    const hasRefSource = options.referencedSessions !== undefined;
    if (options.referencedSessions) {
      try {
        for (const id of options.referencedSessions())
          if (id) protectedIds.add(id);
      } catch {
        return;
      }
    }
    const summaryBase = join(acpDir.path, "conversation_summaries.db");
    for (const s of ["", ...DB_SUFFIXES])
      await ensureOwnerReadWrite(`${summaryBase}${s}`);
    if (alone) {
      const st = await lstat(summaryBase).catch(() => undefined);
      if (
        st &&
        !st.isSymbolicLink() &&
        st.isFile() &&
        (st.size === 0 || !isHealthySqliteDatabase(summaryBase))
      ) {
        for (const s of ["", ...DB_SUFFIXES])
          await unlinkRegularIfPresent(`${summaryBase}${s}`);
        options.logger.warn("antigravity removed corrupt summary database", {});
      }
    }
    const convDir = await antigravityManagedPath(
      root,
      CONVERSATION_SEGMENTS,
      "directory",
    );
    if (convDir) {
      const entries = await readdir(convDir.path).catch(() => [] as string[]);
      const nowMs = now();
      let prunedUnreferenced = 0;
      let prunedCorrupt = 0;
      let repairedReadonly = 0;
      const keptStandalone: { id: string; mtimeMs: number }[] = [];
      const remaining = new Set<string>();
      for (const name of entries) {
        if (CONVERSATION_SIDECAR_FILE.test(name)) {
          if (await ensureOwnerReadWrite(join(convDir.path, name)))
            repairedReadonly++;
          continue;
        }
        const id = CONVERSATION_DB_FILE.exec(name)?.[1];
        if (!id) continue;
        const filePath = join(convDir.path, name);
        const st = await lstat(filePath).catch(() => undefined);
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        if ((st.mode & 0o600) !== 0o600) {
          await chmod(filePath, 0o600).catch(() => {});
          repairedReadonly++;
        }
        const isActive =
          coordinator.protectedSessions.has(id) &&
          !(alone && id === extraProtectedId);
        let latestMtime = st.mtimeMs;
        for (const s of DB_SUFFIXES) {
          const side = await lstat(`${filePath}${s}`).catch(() => undefined);
          if (
            side &&
            !side.isSymbolicLink() &&
            side.isFile() &&
            side.mtimeMs > latestMtime
          )
            latestMtime = side.mtimeMs;
        }
        if (
          !isActive &&
          (alone || id === extraProtectedId) &&
          (st.size === 0 || !isHealthySqliteDatabase(filePath))
        ) {
          if (await removeConversationDbBundle(convDir.path, id))
            prunedCorrupt++;
          continue;
        }
        if (alone && !protectedIds.has(id)) {
          if (hasRefSource) {
            if (nowMs - latestMtime >= pruneGraceMs) {
              if (await removeConversationDbBundle(convDir.path, id))
                prunedUnreferenced++;
              continue;
            }
          } else {
            keptStandalone.push({ id, mtimeMs: latestMtime });
          }
        }
        remaining.add(id);
      }
      if (
        alone &&
        !hasRefSource &&
        keptStandalone.length > MAX_STANDALONE_CONVERSATION_DBS
      ) {
        keptStandalone.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of keptStandalone.slice(
          0,
          keptStandalone.length - MAX_STANDALONE_CONVERSATION_DBS,
        )) {
          if (nowMs - item.mtimeMs < pruneGraceMs) continue;
          if (await removeConversationDbBundle(convDir.path, item.id)) {
            remaining.delete(item.id);
            prunedUnreferenced++;
          }
        }
      }
      if (alone) {
        for (const name of entries) {
          const id = CONVERSATION_SIDECAR_FILE.exec(name)?.[1];
          if (id && !remaining.has(id) && !liveIds.has(id))
            await unlinkRegularIfPresent(join(convDir.path, name));
        }
      }
      if (prunedCorrupt > 0 || prunedUnreferenced > 0 || repairedReadonly > 0)
        options.logger.warn("antigravity conversation storage hygiene", {
          prunedCorrupt,
          prunedUnreferenced,
          repairedReadonly,
        });
    }
    if (alone) {
      const tmpDir = await antigravityManagedPath(
        root,
        ["antigravity-acp", "tmp"],
        "directory",
      );
      if (tmpDir) {
        const cutoff = now() - STALE_SESSION_TMP_MS;
        for (const name of await readdir(tmpDir.path).catch(
          () => [] as string[],
        )) {
          const p = join(tmpDir.path, name);
          const st = await lstat(p).catch(() => undefined);
          if (st && !st.isSymbolicLink() && st.mtimeMs <= cutoff)
            await rm(p, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  async function makeSessionTemp(home: string) {
    const tmpRoot = join(home, "antigravity-acp", "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    const dir = join(tmpRoot, `s-${randomBytes(8).toString("hex")}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  const spawnAcp = (
    install: RuntimeInstall,
    home: string,
    cwd: string,
    tempDir: string,
    extraArgs: readonly string[] = [],
  ) => {
    if (!install.path)
      throw new RuntimeRefused("Antigravity is not installed on this Hub");
    return spawn({
      path: install.path,
      args: [
        "acp",
        "--gemini-dir",
        home,
        "--app-data-dir",
        "antigravity-acp",
        ...extraArgs,
      ],
      env: antigravityEnv(home, options.env, { tempDir }),
      cwd,
    });
  };

  /** The account's own folders, refusing an unknown account or a home that was moved. */
  async function readyAccount(accountId: string) {
    if (
      accountId !== ANTIGRAVITY_ACCOUNT &&
      !options.accountExists?.(accountId)
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    await checkedAccountHome(options.dataDir, "antigravity", accountId).catch(
      () => {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      },
    );
    return accountDirs(options.dataDir, "antigravity", accountId);
  }

  async function probeModels(accountId: string): Promise<RuntimeModel[]> {
    const existing = probing.get(accountId);
    if (existing) return existing;
    let run: Promise<RuntimeModel[]> | undefined;
    run = (async (): Promise<RuntimeModel[]> => {
      const install = await options.detect();
      if (!verifiedAntigravityInstall(install)) return [];
      const dirs = await readyAccount(accountId).catch(() => undefined);
      if (!dirs) return [];
      if (!(await antigravitySignedIn(dirs.home))) return [];
      const coordinator = getAccountCoordinator(dirs.home);
      try {
        return await coordinator.withSessionOpenGate(
          async () => {
            await prepareAntigravityProfile(dirs.home);
            const probeCwd = await mkdtemp(join(tmpdir(), "boky-agy-probe-"));
            const tempDir = await makeSessionTemp(dirs.home);
            let transport: AcpTransport | undefined;
            let probeSessionId: string | undefined;
            try {
              transport = spawnAcp(install, dirs.home, probeCwd, tempDir);
              const rpc = connect(transport, {
                request: () => Promise.reject(new Error("unsupported")),
                notify: () => {},
              });
              const init = AcpInit.parse(
                await rpc.request(
                  "initialize",
                  {
                    protocolVersion: ACP_PROTOCOL_VERSION,
                    clientCapabilities: {
                      fs: { readTextFile: false, writeTextFile: false },
                      terminal: false,
                    },
                    clientInfo: ANTIGRAVITY_CLIENT_INFO,
                  },
                  AbortSignal.timeout(setupMs),
                ),
              );
              if (init.protocolVersion !== ACP_PROTOCOL_VERSION) return [];
              probedTakesAudio =
                init.agentCapabilities?.promptCapabilities?.audio === true;
              await rpc.request(
                "authenticate",
                { methodId: "oauth-personal" },
                AbortSignal.timeout(setupMs),
              );
              const created = AcpCreated.parse(
                await rpc.request(
                  "session/new",
                  { cwd: probeCwd, mcpServers: [] },
                  AbortSignal.timeout(setupMs),
                ),
              );
              probeSessionId = created.sessionId;
              extractAcpModels(
                created.configOptions,
                created.models,
                reasoningByModel,
              );
              const mOpt = acpModelOption(created.configOptions);
              const initialModel =
                typeof mOpt?.currentValue === "string"
                  ? mOpt.currentValue
                  : undefined;
              const choices = flattenChoices(mOpt).slice(0, MAX_PROBED_MODELS);
              if (mOpt && choices.length > 0) {
                const probeDeadline = now() + setupMs;
                let switched = false;
                for (const choice of choices) {
                  if (choice.value === initialModel) continue;
                  const remainingMs = probeDeadline - now();
                  if (remainingMs <= 0) break;
                  try {
                    const res = AcpConfigured.parse(
                      await rpc.request(
                        "session/set_config_option",
                        {
                          sessionId: probeSessionId,
                          configId: mOpt.id,
                          value: choice.value,
                        },
                        AbortSignal.timeout(
                          Math.min(remainingMs, MODEL_PROBE_SWITCH_MS),
                        ),
                      ),
                    );
                    switched = true;
                    if (res?.configOptions) {
                      extractAcpModels(
                        res.configOptions,
                        created.models,
                        reasoningByModel,
                      );
                    }
                  } catch {
                    // Best effort: keep reasoning levels already discovered for other models.
                  }
                }
                if (switched && initialModel) {
                  const remainingMs = probeDeadline - now();
                  if (remainingMs > 0) {
                    await rpc
                      .request(
                        "session/set_config_option",
                        {
                          sessionId: probeSessionId,
                          configId: mOpt.id,
                          value: initialModel,
                        },
                        AbortSignal.timeout(
                          Math.min(remainingMs, MODEL_PROBE_SWITCH_MS),
                        ),
                      )
                      .catch(() => {});
                  }
                }
              }
              const list = extractAcpModels(
                created.configOptions,
                created.models,
                reasoningByModel,
              );
              if (list.length) {
                catalogs.set(accountId, list);
                probedModels.set(accountId, new Set(list.map((m) => m.id)));
              }
              return list;
            } finally {
              await transport?.close();
              if (probeSessionId) {
                const root = await antigravityProfileRoot(dirs.home);
                const convDir = root
                  ? await antigravityManagedPath(
                      root,
                      CONVERSATION_SEGMENTS,
                      "directory",
                    )
                  : undefined;
                if (convDir)
                  await removeConversationDbBundle(
                    convDir.path,
                    probeSessionId,
                  );
              }
              await rm(probeCwd, { recursive: true, force: true }).catch(
                () => {},
              );
              await rm(tempDir, { recursive: true, force: true }).catch(
                () => {},
              );
            }
          },
          { signal: AbortSignal.timeout(setupMs), priority: 2 },
        );
      } catch {
        return [];
      } finally {
        if (run !== undefined && probing.get(accountId) === run)
          probing.delete(accountId);
      }
    })();
    probing.set(accountId, run);
    return run;
  }

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const refused = antigravityRunRefusal(spec);
    if (refused) throw new RuntimeRefused(refused);
    const accountId = spec.accountId ?? ANTIGRAVITY_ACCOUNT;
    const dirs = await readyAccount(accountId);
    if (!options.enabled())
      throw new RuntimeRefused(
        "Antigravity is off on this Hub; the Hub admin can turn it on in Settings",
      );
    if (!options.ownerOnly(spec.botId, accountId))
      throw new RuntimeRefused(
        "Antigravity serves only its account owner's own bots, not one owned by or shared with another user",
      );
    const install = await options.detect();
    if (!install.path || install.status !== "managed")
      throw new RuntimeRefused(
        "Antigravity is not installed on this Hub: install it in Settings",
      );
    if (!verifiedAntigravityInstall(install))
      throw new RuntimeRefused(
        `Antigravity is too old: update it in Settings to ${ANTIGRAVITY_MIN_VERSION} or newer`,
      );

    spec.signal?.throwIfAborted();
    const isTaskRun = spec.isTaskRun === true;
    const isCoordinator = isTaskRun && spec.isCoordinator === true;
    const gatePriority = !isTaskRun ? 0 : isCoordinator ? 1 : 2;
    const coordinator = getAccountCoordinator(dirs.home);
    const unpin = coordinator.pin();
    const slotOpts = {
      signal: spec.signal,
      isTaskRun,
      isCoordinator,
      isDelegation: spec.isDelegation === true,
      nowMs: now(),
    };
    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await coordinator.acquireSlot(
        resolveLiveMaxConcurrent(),
        slotOpts,
      );
    } catch (err) {
      unpin();
      throw err;
    }

    const held = new Set<string>();
    const hold = (id: string | undefined) => {
      if (!id || held.has(id)) return;
      held.add(id);
      coordinator.retainSession(id);
    };
    const dropAttempt = () => {
      for (const id of [...held]) {
        if (id === spec.resumeId) continue;
        coordinator.releaseSession(id);
        held.delete(id);
      }
    };
    hold(spec.resumeId);
    // Also list folders the run may only read (its screenshots). agy has no read-only grant and
    // runs unsandboxed, so this is visibility, not enforcement: reads stay `"screen"`-tainted.
    const realCwd = await realpath(spec.cwd).catch(() => spec.cwd);
    const visibleDirs = [
      ...spec.roots,
      ...(spec.sandbox.readOnly ?? []).filter(
        (d) => d !== spec.cwd && d !== realCwd,
      ),
    ];

    const timed = (signal = spec.signal) =>
      signal
        ? AbortSignal.any([AbortSignal.timeout(setupMs), signal])
        : AbortSignal.timeout(setupMs);
    let mcpConfig: ReturnType<SessionSpec["mcp"]["stdio"]> | undefined;
    let tempDir = "";
    let transport: AcpTransport | undefined;
    const cleanupTransport = async () => {
      const t = transport;
      const d = tempDir;
      transport = undefined;
      tempDir = "";
      await t?.close();
      if (d) await rm(d, { recursive: true, force: true }).catch(() => {});
    };
    const closeSession = async () => {
      try {
        await cleanupTransport();
      } finally {
        for (const id of held) coordinator.releaseSession(id);
        held.clear();
        releaseSlot?.();
        releaseSlot = undefined;
        unpin();
      }
    };

    interface AgyTurn extends AcpTurnState {
      emittedText: boolean;
      bufferedAttemptText: boolean;
      attemptText: string;
      ranTools: boolean;
    }
    let sessionId = "";
    let currentResumeId: string | undefined;
    let configOptions: AcpConfigOptions;
    let offeredModels: z.infer<typeof AcpModels>;
    let activeModel = spec.model;
    let activeReasoning = spec.reasoning;
    let turn: AgyTurn | undefined;
    let rpc!: AcpRpc;
    let fresh = true;
    let takesImages = false;
    let takesAudio = false;
    let where!: {
      cwd: string;
      additionalDirectories?: string[];
      mcpServers: ReturnType<typeof acpMcpEntry>[];
      _meta: { antigravity: { eagerMcpServers: string[] } };
    };

    const refreshCatalog = () => {
      const list = extractAcpModels(
        configOptions,
        offeredModels,
        reasoningByModel,
      );
      if (list.length) catalogs.set(accountId, list);
    };

    const connectRpc = (t: AcpTransport) =>
      connect(
        t,
        createAcpHandlers<AgyTurn>({
          getSessionId: () => sessionId,
          getTurn: () => turn,
          ignorePermission: (call) =>
            spec.disableNativeTools === true ||
            call.toolCallId.startsWith("interaction_"),
          onConfigUpdate: (cfg) => {
            configOptions = cfg;
            refreshCatalog();
          },
          onFirstToolCall: (cur) => {
            cur.ranTools = true;
            cur.emittedText = false;
            cur.bufferedAttemptText = false;
            cur.attemptText = "";
          },
          onTextChunk: (cur, kind, text) => {
            if (kind === "text") {
              cur.bufferedAttemptText = true;
              if (cur.attemptText.length < MAX_ATTEMPT_TEXT_BYTES)
                cur.attemptText += text.slice(
                  0,
                  MAX_ATTEMPT_TEXT_BYTES - cur.attemptText.length,
                );
            }
            cur.push({ type: kind, text });
          },
        }),
      );

    const maxSetupAttempts = isTaskRun ? 4 : 3;
    const maxTimeoutSetupAttempts = isTaskRun ? 4 : 2;
    const setupBackoffMs =
      options.retryBackoffMs ??
      (isTaskRun ? TASK_SETUP_BACKOFF_MS : DEFAULT_TRANSIENT_BACKOFF_MS);
    const maxSetupBackoffMs = isTaskRun
      ? MAX_RETRY_BACKOFF_MS
      : MAX_TURN_RETRY_BACKOFF_MS;
    const turnRetryBackoffMs =
      options.retryBackoffMs ??
      (isTaskRun ? TASK_TRANSIENT_BACKOFF_MS : DEFAULT_TRANSIENT_BACKOFF_MS);
    const maxTurnRetryBackoffMs = isTaskRun
      ? MAX_TASK_TURN_RETRY_BACKOFF_MS
      : MAX_TURN_RETRY_BACKOFF_MS;

    try {
      for (let attempt = 1; attempt <= maxSetupAttempts; attempt++) {
        let stage:
          | "spawn"
          | "initialize"
          | "authenticate"
          | "session/resume"
          | "session/new" = "spawn";
        let gateEntered = false;
        fresh = true;
        sessionId = "";
        currentResumeId = undefined;
        configOptions = undefined;
        offeredModels = undefined;
        try {
          await coordinator.withSessionOpenGate(
            async () => {
              gateEntered = true;
              try {
                await prepareAntigravityProfile(dirs.home);
                await maintainAntigravityStorage(
                  dirs.home,
                  coordinator,
                  spec.resumeId,
                );
                mcpConfig ??= spec.mcp.stdio();
                tempDir = await makeSessionTemp(dirs.home);
                transport = spawnAcp(
                  install,
                  dirs.home,
                  spec.cwd,
                  tempDir,
                  spec.disableNativeTools === true
                    ? []
                    : ["--dangerously-skip-permissions"],
                );
                rpc = connectRpc(transport);
                stage = "initialize";
                const init = AcpInit.parse(
                  await rpc.request(
                    "initialize",
                    {
                      protocolVersion: ACP_PROTOCOL_VERSION,
                      clientCapabilities: {
                        fs: { readTextFile: false, writeTextFile: false },
                        terminal: false,
                      },
                      clientInfo: ANTIGRAVITY_CLIENT_INFO,
                    },
                    timed(),
                  ),
                );
                if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
                  throw new Error(
                    "antigravity acp protocol version unsupported",
                  );
                takesImages =
                  init.agentCapabilities?.promptCapabilities?.image === true;
                takesAudio =
                  init.agentCapabilities?.promptCapabilities?.audio === true;
                probedTakesAudio = takesAudio;
                stage = "authenticate";
                await rpc.request(
                  "authenticate",
                  { methodId: "oauth-personal" },
                  timed(),
                );
                // OB-99: no `_meta` system prompt; register `boky` eagerly for direct declarations.
                where = {
                  cwd: spec.cwd,
                  ...(init.agentCapabilities?.sessionCapabilities
                    ?.additionalDirectories !== undefined &&
                  visibleDirs.length > 0
                    ? { additionalDirectories: visibleDirs }
                    : {}),
                  mcpServers: [acpMcpEntry(mcpConfig)],
                  _meta: { antigravity: { eagerMcpServers: ["boky"] } },
                };
                if (spec.resumeId) {
                  stage = "session/resume";
                  try {
                    const opened = AcpOpened.parse(
                      await rpc.request(
                        "session/resume",
                        { sessionId: spec.resumeId, ...where },
                        timed(),
                      ),
                    );
                    offeredModels = opened?.models;
                    configOptions = opened?.configOptions;
                    sessionId = spec.resumeId;
                    currentResumeId = sessionId;
                    fresh = false;
                  } catch (err) {
                    if (
                      isSignInRequiredError(err) ||
                      isRetryableSetupError(err, true) ||
                      spec.signal?.aborted
                    )
                      throw err;
                  }
                }
                if (fresh) {
                  stage = "session/new";
                  const created = AcpCreated.parse(
                    await rpc.request("session/new", where, timed()),
                  );
                  sessionId = created.sessionId;
                  currentResumeId = sessionId;
                  offeredModels = created.models;
                  configOptions = created.configOptions;
                }
                hold(sessionId);
                refreshCatalog();
              } catch (err) {
                await cleanupTransport();
                throw err;
              }
            },
            { signal: spec.signal, priority: gatePriority },
          );
          break;
        } catch (err) {
          await cleanupTransport();
          if (!gateEntered || err instanceof RuntimeRefused) throw err;
          const signedInNow = await antigravitySignedIn(dirs.home);
          const maxForErr = isSetupTimeoutError(err)
            ? maxTimeoutSetupAttempts
            : maxSetupAttempts;
          const canRetry =
            !spec.signal?.aborted &&
            attempt < maxForErr &&
            stage !== "spawn" &&
            isRetryableSetupError(err, signedInNow);
          options.logger.warn(
            canRetry
              ? "antigravity session setup failed; retrying"
              : "antigravity session setup failed",
            {
              stage,
              attempt,
              maxAttempts: maxForErr,
              isTaskRun,
              signedIn: signedInNow,
              reason: classifyAntigravityError(err),
              ...(err instanceof AntigravityAcpError ? { code: err.code } : {}),
              noBrowserFallback: isNoBrowserAuthError(err),
            },
          );
          if (canRetry) {
            const backoff = Math.min(
              maxSetupBackoffMs,
              setupBackoffMs[
                Math.min(attempt - 1, setupBackoffMs.length - 1)
              ] ?? 1_500,
            );
            dropAttempt();
            releaseSlot?.();
            releaseSlot = undefined;
            const slept = await retrySleep(
              backoff,
              spec.signal ?? new AbortController().signal,
            );
            if (!slept || spec.signal?.aborted)
              throw new Error("Antigravity did not open a session");
            try {
              releaseSlot = await coordinator.acquireSlot(
                resolveLiveMaxConcurrent(),
                { ...slotOpts, nowMs: now() },
              );
            } catch {
              throw new Error("Antigravity did not open a session");
            }
            continue;
          }
          if (isNoBrowserAuthError(err))
            throw new RuntimeRefused(
              signedInNow
                ? ANTIGRAVITY_AUTH_TRANSIENT
                : ANTIGRAVITY_SIGN_IN_REQUIRED,
            );
          if (isSignInRequiredError(err))
            throw new RuntimeRefused(ANTIGRAVITY_SIGN_IN_REQUIRED);
          if (stage === "spawn") throw err;
          throw new Error("Antigravity did not open a session");
        }
      }
    } catch (err) {
      await closeSession();
      throw err;
    }

    const pendingWarnings: string[] = [];
    const queueWarning = (msg: string) => {
      if (!pendingWarnings.includes(msg)) pendingWarnings.push(msg);
    };
    let pendingEffortUpdate: { value: string | null } | undefined;

    const setReasoning = async (reasoning: string, signal?: AbortSignal) => {
      const opt = acpThoughtOption(configOptions);
      if (!opt) {
        activeReasoning = undefined;
        pendingEffortUpdate = { value: null };
        queueWarning(
          `Antigravity does not offer a reasoning level setting for ${activeModel ?? "this model"}; using Antigravity's default instead.`,
        );
        return;
      }
      const choices = flattenChoices(opt).map((c) => c.value);
      if (choices.length && !choices.includes(reasoning)) {
        const currentVal =
          typeof opt.currentValue === "string" &&
          choices.includes(opt.currentValue)
            ? opt.currentValue
            : undefined;
        activeReasoning = currentVal;
        pendingEffortUpdate = { value: currentVal ?? null };
        queueWarning(
          `Antigravity no longer offers reasoning level "${reasoning}" for ${activeModel ?? "this model"} (available: ${choices.join(", ")}); using ${currentVal ? `"${currentVal}"` : "Antigravity's default"} instead.`,
        );
        return;
      }
      const res = AcpConfigured.parse(
        await rpc.request(
          "session/set_config_option",
          { sessionId, configId: opt.id, value: reasoning },
          timed(signal),
        ),
      );
      if (res?.configOptions) {
        configOptions = res.configOptions;
        refreshCatalog();
      }
      activeReasoning = reasoning;
      pendingEffortUpdate = undefined;
    };

    const setModel = async (
      model: string,
      reasoning?: string,
      signal?: AbortSignal,
    ) => {
      const mOpt = acpModelOption(configOptions);
      const offeredIds = flattenChoices(mOpt).length
        ? flattenChoices(mOpt).map((c) => c.value)
        : (offeredModels?.availableModels.map((m) => m.modelId) ?? []);
      if (offeredIds.length) {
        const legacy = offeredIds.includes(model)
          ? undefined
          : legacyFamilyFor(offeredIds, model);
        if (!offeredIds.includes(model) && !legacy)
          throw new Error("model not offered");
        if (mOpt) {
          const res = AcpConfigured.parse(
            await rpc.request(
              "session/set_config_option",
              { sessionId, configId: mOpt.id, value: model },
              timed(signal),
            ),
          );
          if (res?.configOptions) {
            configOptions = res.configOptions;
            refreshCatalog();
          }
          const applied = acpModelOption(configOptions);
          if (
            applied &&
            applied.currentValue !== model &&
            (!legacy || applied.currentValue !== legacy)
          )
            throw new Error("model not applied");
        } else {
          await rpc.request(
            "session/set_model",
            { sessionId, modelId: model },
            timed(signal),
          );
        }
      }
      activeModel = model;
      if (reasoning) await setReasoning(reasoning, signal);
    };

    const openFreshSession = async (signal?: AbortSignal) => {
      const created = await coordinator.withSessionOpenGate(
        async () =>
          AcpCreated.parse(
            await rpc.request("session/new", where, timed(signal)),
          ),
        { signal, priority: gatePriority },
      );
      sessionId = created.sessionId;
      hold(sessionId);
      offeredModels = created.models;
      configOptions = created.configOptions;
      refreshCatalog();
      try {
        if (activeModel) await setModel(activeModel, activeReasoning, signal);
        else if (activeReasoning) await setReasoning(activeReasoning, signal);
      } catch (err) {
        currentResumeId = undefined;
        throw err;
      }
      currentResumeId = sessionId;
    };

    try {
      if (spec.model) await setModel(spec.model, spec.reasoning, spec.signal);
      else if (spec.reasoning) await setReasoning(spec.reasoning, spec.signal);
    } catch (err) {
      options.logger.warn("antigravity model setup failed", {
        reason: classifyAntigravityError(err),
        ...(err instanceof AntigravityAcpError ? { code: err.code } : {}),
      });
      await closeSession();
      throw new Error("Antigravity did not take the selected model");
    }

    return {
      get resumeId() {
        return currentResumeId;
      },
      async *turn(input, signal) {
        if (turn) throw new Error("a turn is already running");
        const events = createEventQueue<RuntimeEvent>();
        for (const msg of pendingWarnings.splice(0)) {
          events.push({ type: "warning", message: msg });
        }
        if (pendingEffortUpdate !== undefined) {
          events.push({
            type: "model_info",
            effectiveReasoning: pendingEffortUpdate.value,
          });
          pendingEffortUpdate = undefined;
        }
        let transcriptWatermark = -1;
        let lastReportedModel: string | undefined;
        const reportModel = (raw: unknown) => {
          const clean = sanitizeUpstreamModelId(raw);
          if (!clean || clean === lastReportedModel) return;
          lastReportedModel = clean;
          events.push({ type: "model_info", resolvedModel: clean });
        };
        const transcriptEmitted = {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningTokens: 0,
        };
        let transcriptFlushInFlight: Promise<void> | undefined;
        let transcriptFlushQueued = false;
        const flushTranscriptUsage = async () => {
          if (!sessionId) return;
          if (transcriptFlushInFlight) {
            transcriptFlushQueued = true;
            await transcriptFlushInFlight;
            return;
          }
          const runFlush = async () => {
            do {
              transcriptFlushQueued = false;
              const snap = await readAntigravityTranscriptUsage(
                dirs.home,
                sessionId,
                { afterStepIndex: transcriptWatermark },
              );
              if (!snap) continue;
              if (snap.maxStepIndex > transcriptWatermark) {
                transcriptWatermark = snap.maxStepIndex;
              }
              if (snap.model) {
                reportModel(snap.model);
              }
              if (snap.usage.inputTokens > 0 || snap.usage.outputTokens > 0) {
                transcriptEmitted.inputTokens += snap.usage.inputTokens;
                transcriptEmitted.outputTokens += snap.usage.outputTokens;
                transcriptEmitted.cachedInputTokens +=
                  snap.usage.cachedInputTokens ?? 0;
                transcriptEmitted.cacheWriteInputTokens +=
                  snap.usage.cacheWriteInputTokens ?? 0;
                transcriptEmitted.reasoningTokens +=
                  snap.usage.reasoningTokens ?? 0;
                events.push({
                  type: "usage",
                  inputTokens: snap.usage.inputTokens,
                  outputTokens: snap.usage.outputTokens,
                  ...(snap.usage.cachedInputTokens !== undefined
                    ? { cachedInputTokens: snap.usage.cachedInputTokens }
                    : {}),
                  ...(snap.usage.cacheWriteInputTokens !== undefined
                    ? {
                        cacheWriteInputTokens: snap.usage.cacheWriteInputTokens,
                      }
                    : {}),
                  ...(snap.usage.reasoningTokens !== undefined
                    ? { reasoningTokens: snap.usage.reasoningTokens }
                    : {}),
                });
              }
            } while (transcriptFlushQueued);
          };
          transcriptFlushInFlight = runFlush().finally(() => {
            transcriptFlushInFlight = undefined;
          });
          await transcriptFlushInFlight;
        };
        const activeTurn: AgyTurn = {
          push(ev) {
            events.push(ev);
            if (ev.type === "tool_call" || ev.type === "tool_result") {
              void flushTranscriptUsage();
            }
          },
          signal,
          calls: new Map(),
          reported: new Set(),
          denied: new Set(),
          emittedText: false,
          bufferedAttemptText: false,
          attemptText: "",
          ranTools: false,
        };
        turn = activeTurn;
        const transcriptPoll = setInterval(() => {
          void flushTranscriptUsage();
        }, 10_000);
        transcriptPoll.unref?.();
        const cancel = () => {
          rpc.notify("session/cancel", { sessionId });
          void flushTranscriptUsage().finally(() => events.wake());
        };
        signal.addEventListener("abort", cancel, { once: true });

        const unreadableNote = (name?: string) =>
          `[An attached image "${name?.trim() || "attached image"}" could not be decoded by Antigravity because the file appears malformed or incomplete (e.g. missing JPEG end-of-image marker). Let the user know so they can re-save or re-send it as PNG.]`;
        const buildPrompt = (
          includeHandoff: boolean,
          stripImages = false,
        ): AcpPromptItem[] =>
          buildAcpPrompt({
            text: input.text,
            images: input.images,
            takesImages,
            supportedTypes: SUPPORTED_IMAGE_MEDIA_TYPES,
            audio: input.audio,
            takesAudio,
            supportedAudioTypes: ALL_AUDIO_MEDIA_TYPES,
            ...(includeHandoff && spec.handoff
              ? { handoff: spec.handoff, stripFence: true, handoffSep: "\n" }
              : {}),
            prepareImage: (img) =>
              stripImages
                ? null
                : img.mediaType === "image/jpeg"
                  ? trimValidJpeg(img.bytes)
                  : img.bytes,
            unreadableNote,
          });
        const stripImageBlocks = (items: AcpPromptItem[]): AcpPromptItem[] => {
          const sent = (input.images ?? []).filter(
            (img) =>
              takesImages &&
              SUPPORTED_IMAGE_MEDIA_TYPES.has(img.mediaType) &&
              (img.mediaType !== "image/jpeg" ||
                trimValidJpeg(img.bytes) !== null),
          );
          let i = 0;
          return items.map((item) =>
            item.type === "image"
              ? { type: "text", text: unreadableNote(sent[i++]?.name) }
              : item,
          );
        };
        const unreadableAudioNote = (name?: string) =>
          `[An attached audio clip "${name?.trim() || "attached audio"}" could not be processed natively by Antigravity. Let the user know so they can try a standard format like MP3 or WAV.]`;
        const stripAudioBlocks = (items: AcpPromptItem[]): AcpPromptItem[] => {
          const sent = (input.audio ?? []).filter(
            (clip) => takesAudio && ALL_AUDIO_MEDIA_TYPES.has(clip.mediaType),
          );
          let i = 0;
          return items.map((item) =>
            item.type === "audio"
              ? { type: "text", text: unreadableAudioNote(sent[i++]?.name) }
              : item,
          );
        };

        let promptForSession = buildPrompt(fresh);
        fresh = false;

        const runTurn = async () => {
          try {
            let transientRetries = 0;
            let resetRetries = 0;
            let earlyErrorRetries = 0;
            let retriedNoImages = false;
            let retriedNoAudio = false;
            let activePrompt = promptForSession;
            for (;;) {
              const attempt =
                transientRetries +
                resetRetries +
                earlyErrorRetries +
                (retriedNoImages ? 1 : 0) +
                (retriedNoAudio ? 1 : 0) +
                1;
              const checkOutcome = await watchAntigravityTurnOutcome(
                dirs.home,
                sessionId,
                now,
              );
              const baseline = await readAntigravityTranscriptUsage(
                dirs.home,
                sessionId,
              );
              transcriptWatermark = baseline?.maxStepIndex ?? -1;
              transcriptEmitted.inputTokens = 0;
              transcriptEmitted.outputTokens = 0;
              transcriptEmitted.cachedInputTokens = 0;
              transcriptEmitted.cacheWriteInputTokens = 0;
              transcriptEmitted.reasoningTokens = 0;
              let value: unknown;
              try {
                value = await rpc.request("session/prompt", {
                  sessionId,
                  prompt: activePrompt,
                });
              } catch (err: unknown) {
                if (signal.aborted || turn !== activeTurn) return;
                const invalidImage = isInvalidImagePromptError(err);
                const invalidParams =
                  err instanceof AntigravityAcpError &&
                  err.code === INVALID_PARAMS;
                const imageCount = activePrompt.filter(
                  (item) => item.type === "image",
                ).length;
                const audioCount = activePrompt.filter(
                  (item) => item.type === "audio",
                ).length;
                if (
                  (invalidImage || (invalidParams && audioCount === 0)) &&
                  !retriedNoImages &&
                  imageCount > 0
                ) {
                  retriedNoImages = true;
                  options.logger.warn(
                    "antigravity rejected image payload; retrying turn without unreadable images",
                    {
                      reason: invalidImage
                        ? "invalid_image"
                        : "acp_invalid_params",
                      code:
                        err instanceof AntigravityAcpError
                          ? err.code
                          : undefined,
                      imageCount,
                      attempt,
                    },
                  );
                  activePrompt = stripImageBlocks(activePrompt);
                  promptForSession = stripImageBlocks(promptForSession);
                  continue;
                }
                if (invalidParams && !retriedNoAudio && audioCount > 0) {
                  retriedNoAudio = true;
                  options.logger.warn(
                    "antigravity rejected audio payload; retrying turn without inline audio",
                    {
                      reason: "acp_invalid_params",
                      code: err.code,
                      audioCount,
                      attempt,
                    },
                  );
                  activePrompt = stripAudioBlocks(activePrompt);
                  promptForSession = stripAudioBlocks(promptForSession);
                  continue;
                }
                const noBrowser = isNoBrowserAuthError(err);
                const signedInNow = noBrowser
                  ? await antigravitySignedIn(dirs.home)
                  : undefined;
                if (signal.aborted || turn !== activeTurn) return;
                options.logger.warn("antigravity prompt failed", {
                  reason: classifyAntigravityError(err),
                  ...(err instanceof AntigravityAcpError
                    ? { code: err.code }
                    : {}),
                  ...(err instanceof AntigravityAcpError &&
                  err.errorData !== undefined
                    ? { hasErrorData: true }
                    : {}),
                  ...(signedInNow !== undefined
                    ? { signedIn: signedInNow }
                    : {}),
                  noBrowserFallback: noBrowser,
                  attempt,
                });
                events.push({
                  type: "error",
                  message: noBrowser
                    ? signedInNow
                      ? ANTIGRAVITY_AUTH_TRANSIENT
                      : ANTIGRAVITY_SIGN_IN_REQUIRED
                    : isSignInRequiredError(err)
                      ? ANTIGRAVITY_SIGN_IN_REQUIRED
                      : invalidImage
                        ? ANTIGRAVITY_INVALID_IMAGE
                        : "Antigravity failed this turn",
                });
                return;
              }
              if (signal.aborted || turn !== activeTurn) {
                await flushTranscriptUsage();
                return;
              }
              const done = AcpPrompted.safeParse(value);
              if (!done.success) {
                await flushTranscriptUsage();
                return events.push({
                  type: "error",
                  message: "Antigravity failed this turn",
                });
              }
              await flushTranscriptUsage();
              if (!lastReportedModel) {
                const acpModel = extractAcpReportedModel(done.data);
                if (acpModel) reportModel(acpModel);
              }
              if (done.data.usage) {
                const remInput = Math.max(
                  0,
                  done.data.usage.inputTokens - transcriptEmitted.inputTokens,
                );
                const remOutput = Math.max(
                  0,
                  done.data.usage.outputTokens - transcriptEmitted.outputTokens,
                );
                const remCached =
                  done.data.usage.cachedReadTokens !== undefined
                    ? Math.max(
                        0,
                        done.data.usage.cachedReadTokens -
                          transcriptEmitted.cachedInputTokens,
                      )
                    : 0;
                const noneEmittedYet =
                  transcriptEmitted.inputTokens === 0 &&
                  transcriptEmitted.outputTokens === 0;
                if (remInput > 0 || remOutput > 0 || noneEmittedYet) {
                  events.push({
                    type: "usage",
                    inputTokens: noneEmittedYet
                      ? done.data.usage.inputTokens
                      : remInput,
                    outputTokens: noneEmittedYet
                      ? done.data.usage.outputTokens
                      : remOutput,
                    ...(done.data.usage.cachedReadTokens !== undefined &&
                    (noneEmittedYet || remCached > 0)
                      ? {
                          cachedInputTokens: noneEmittedYet
                            ? done.data.usage.cachedReadTokens
                            : remCached,
                        }
                      : {}),
                  });
                }
              }
              const stopReason = done.data.stopReason;
              const emittedRealText =
                activeTurn.emittedText ||
                hasRealAssistantText(activeTurn.attemptText);
              const failure = await checkOutcome(stopReason, {
                hasAssistantResponse: emittedRealText,
              });
              if (signal.aborted || turn !== activeTurn) return;
              if (failure) {
                const canRetry = !signal.aborted && !emittedRealText;
                const canRetryEarlyError =
                  failure.kind === "error" &&
                  canRetry &&
                  !activeTurn.ranTools &&
                  earlyErrorRetries < 1 &&
                  !NON_RETRYABLE_ERROR_HTTP.has(failure.httpStatus ?? "") &&
                  !NON_RETRYABLE_ERROR_STATUS.has(failure.statusName ?? "");
                const willRetry =
                  canRetry &&
                  (failure.kind === "transient"
                    ? transientRetries < 2
                    : failure.kind === "invalid_argument" ||
                        failure.kind === "broken"
                      ? resetRetries < 1
                      : canRetryEarlyError);
                options.logger.warn("antigravity turn failed", {
                  kind: failure.kind,
                  ...(failure.kind === "transient" ||
                  (failure.kind === "broken" && failure.reason !== undefined)
                    ? { reason: failure.reason }
                    : {}),
                  ...(failure.httpStatus
                    ? { httpStatus: failure.httpStatus }
                    : {}),
                  ...(failure.statusName
                    ? { statusName: failure.statusName }
                    : {}),
                  ...(failure.kind === "error"
                    ? {
                        stage:
                          activeTurn.ranTools || emittedRealText
                            ? "mid_turn"
                            : "early_turn",
                        ranTools: activeTurn.ranTools,
                        emittedText: emittedRealText,
                      }
                    : {}),
                  stopReason,
                  attempt,
                  willRetry,
                });
                if (willRetry) {
                  activeTurn.attemptText = "";
                  activeTurn.emittedText = false;
                  if (activeTurn.bufferedAttemptText) {
                    activeTurn.bufferedAttemptText = false;
                    events.push({ type: "reset_text" });
                  }
                  const retryFresh = async () => {
                    try {
                      await openFreshSession(signal);
                      if (signal.aborted || turn !== activeTurn) return false;
                      promptForSession = buildPrompt(true, retriedNoImages);
                      activePrompt = promptForSession;
                      return true;
                    } catch {
                      if (!signal.aborted && turn === activeTurn)
                        events.push({
                          type: "error",
                          message: failure.message,
                        });
                      return false;
                    }
                  };
                  if (failure.kind === "transient") {
                    const base =
                      turnRetryBackoffMs[transientRetries] ??
                      turnRetryBackoffMs.at(-1) ??
                      3_000;
                    const resetDelay =
                      failure.resetsAt !== undefined
                        ? Math.max(
                            0,
                            Math.min(
                              maxTurnRetryBackoffMs,
                              failure.resetsAt - now(),
                            ),
                          )
                        : 0;
                    if (
                      !(await retrySleep(Math.max(base, resetDelay), signal)) ||
                      signal.aborted ||
                      turn !== activeTurn
                    )
                      return;
                    if (
                      failure.reason === "mcp_startup" &&
                      !activeTurn.ranTools
                    ) {
                      if (!(await retryFresh())) return;
                    } else {
                      activePrompt = activeTurn.ranTools
                        ? [
                            {
                              type: "text",
                              text: TRANSIENT_CONTINUATION_PROMPT,
                            },
                          ]
                        : promptForSession;
                    }
                    transientRetries++;
                    continue;
                  }
                  if (failure.kind === "error") {
                    if (
                      !(await retrySleep(
                        turnRetryBackoffMs[0] ??
                          turnRetryBackoffMs.at(-1) ??
                          1_500,
                        signal,
                      )) ||
                      signal.aborted ||
                      turn !== activeTurn
                    )
                      return;
                    if (!(await retryFresh())) return;
                    earlyErrorRetries++;
                    continue;
                  }
                  if (!activeTurn.ranTools) {
                    currentResumeId = undefined;
                    if (!(await retryFresh())) return;
                  } else {
                    activePrompt = [
                      { type: "text", text: RECOVERY_CONTINUATION_PROMPT },
                    ];
                  }
                  resetRetries++;
                  continue;
                }
                if (failure.kind === "quota") {
                  coordinator.noteRateLimit(now(), failure.resetsAt);
                  events.push({
                    type: "rate_limit",
                    window: "antigravity",
                    status: "rejected",
                    ...(failure.resetsAt !== undefined
                      ? { resetsAt: failure.resetsAt }
                      : {}),
                  });
                } else if (
                  failure.kind === "invalid_argument" ||
                  failure.kind === "broken"
                )
                  currentResumeId = undefined;
                return events.push({ type: "error", message: failure.message });
              }
              return events.push(
                ["end_turn", "max_tokens", "max_turn_requests"].includes(
                  stopReason,
                )
                  ? { type: "done" }
                  : {
                      type: "error",
                      message:
                        stopReason === "refusal"
                          ? "Antigravity refused this turn"
                          : "Antigravity stopped this turn",
                    },
              );
            }
          } catch {
            if (!signal.aborted && turn === activeTurn)
              events.push({
                type: "error",
                message: "Antigravity failed this turn",
              });
          }
        };
        void runTurn();
        yield* drainAcpTurn(events, signal, () => {
          clearInterval(transcriptPoll);
          signal.removeEventListener("abort", cancel);
          turn = undefined;
        });
      },
      setModel: (model, reasoning) => setModel(model, reasoning),
      close: closeSession,
    };
  }

  return {
    id: "antigravity",
    detect: options.detect,
    authStatus: async () => ({
      status: (await antigravitySignedIn(
        accountDirs(options.dataDir, "antigravity", ANTIGRAVITY_ACCOUNT).home,
      ))
        ? "signed-in"
        : "signed-out",
    }),
    async *signIn() {
      yield {
        kind: "error",
        message: "Use Settings to sign in to Antigravity with Google.",
      };
    },
    models: async (accountId = ANTIGRAVITY_ACCOUNT) => {
      const cached = catalogs.get(accountId);
      const probed = probedModels.get(accountId);
      if (cached?.length && probed && cached.every((m) => probed.has(m.id))) {
        return cached.map((m) => ({ ...m, reasoning: [...m.reasoning] }));
      }
      const fresh = await probeModels(accountId);
      if (fresh.length) {
        return fresh.map((m) => ({ ...m, reasoning: [...m.reasoning] }));
      }
      return cached?.length
        ? cached.map((m) => ({ ...m, reasoning: [...m.reasoning] }))
        : [];
    },
    usage: async (accountId = ANTIGRAVITY_ACCOUNT) => {
      const startedAt = now();
      const timeoutMs = options.usageTimeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS;
      const install = await options.detect();
      if (!verifiedAntigravityInstall(install)) return null;
      const dirs = await readyAccount(accountId);
      const staleFallback = async () => {
        const cached = await cachedAntigravityUsage(dirs.home, { now });
        return cached ? { windows: cached } : null;
      };
      try {
        return await getAccountCoordinator(dirs.home).withSessionOpenGate(
          async () => {
            const remainingMs = timeoutMs - (now() - startedAt);
            if (remainingMs <= 0) return staleFallback();
            const windows = await antigravityPlanUsage({
              path: install.path,
              home: dirs.home,
              env: options.env,
              ...(options.usageRun ? { run: options.usageRun } : {}),
              timeoutMs: remainingMs,
              now,
            });
            return windows ? { windows } : null;
          },
          { signal: AbortSignal.timeout(timeoutMs), priority: 2 },
        );
      } catch (err) {
        if (isSetupTimeoutError(err)) return staleFallback();
        throw err;
      }
    },
    // Empirically verified: Antigravity ACP ships native `search_web`.
    nativeWebSearch: true,
    audioInput: async (_model, accountId = ANTIGRAVITY_ACCOUNT) => {
      if (probedTakesAudio === undefined) {
        if (!options.enabled()) return NO_AUDIO_INPUT;
        // Fail closed until ACP `initialize` actually advertises `promptCapabilities.audio: true`.
        await probeModels(accountId).catch(() => []);
      }
      return probedTakesAudio === true ? STDIO_AUDIO_INPUT : NO_AUDIO_INPUT;
    },
    openSession,
  };
}
