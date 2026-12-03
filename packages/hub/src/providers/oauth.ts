/**
 * The OAuth 2.0 client for subscription sign-in (H-17): the device authorization grant
 * (RFC 8628) and refresh-token rotation, with nothing provider-specific in it.
 *
 * Why the device grant: the Hub usually runs on a VM or a home server, not on the device
 * with the browser, so a loopback redirect can't reach it. The device grant has no
 * redirect at all: the Hub shows a short code, the user approves it on the provider's own
 * page in any browser, and the Hub polls for the tokens. No authorization code ever
 * travels, so there is none to intercept (T6.04).
 *
 * Every endpoint answer is untrusted: bodies are capped, fields are checked against strict
 * shapes, redirects are refused (they would carry the client id and device code somewhere
 * nobody configured), and nothing from a body reaches an error message except an RFC 6749
 * error code from the fixed list below. The verification URI the user is sent to must be
 * https on a host the preset names, so a tampered answer can't send the user to a lookalike
 * page to type their password into.
 */
import type { FetchLike } from "./types.ts";

export interface OAuthClient {
  /** RFC 8628 §3.1. */
  deviceAuthorizationUrl: string;
  /** RFC 6749 §3.2: where device codes and refresh tokens are exchanged. */
  tokenUrl: string;
  clientId: string;
  scope: string;
  /** Hosts a verification URI may point at (exact match, https only). */
  verificationHosts: readonly string[];
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** The URI with the code filled in, when the provider offers one. Same host rule. */
  verificationUriComplete?: string | undefined;
  expiresInMs: number;
  intervalMs: number;
}

export interface OAuthTokens {
  accessToken: string;
  /** Absent when the provider issued none: the sign-in then ends when the access token does. */
  refreshToken?: string | undefined;
  /**
   * The id token, when the provider issued one (OpenAI's device login does): it carries the
   * account's claims, which the ChatGPT Codex backend wants in a header (H-17).
   */
  idToken?: string | undefined;
  /** Epoch ms. */
  expiresAt: number;
}

export type DevicePoll =
  | { status: "pending" }
  /** RFC 8628 §3.5: poll 5 s less often from now on. */
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "failed"; reason: OAuthFailure }
  | { status: "ok"; tokens: OAuthTokens };

export type OAuthFailure =
  | "unreachable"
  | "bad_response"
  | "invalid_client"
  | "invalid_grant"
  | "http_error";

export class OAuthError extends Error {
  constructor(readonly reason: OAuthFailure) {
    super(MESSAGES[reason]);
    this.name = "OAuthError";
  }
}

const MESSAGES: Record<OAuthFailure, string> = {
  unreachable: "the sign-in server could not be reached",
  bad_response: "the sign-in server sent an answer that could not be used",
  invalid_client: "the sign-in server does not accept this Hub's client id",
  invalid_grant: "the sign-in is no longer valid; sign in again",
  http_error: "the sign-in server answered with an error",
};

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 16 * 1024;
const MAX_DEVICE_CODE_LENGTH = 1024;
/** RFC 8628 user codes are short and typed by hand: letters, digits, a separator. */
const USER_CODE = /^[A-Za-z0-9-]{4,32}$/;
/** A bearer token is one opaque word (RFC 6750 §2.1's b64token, generously). */
const TOKEN = /^[A-Za-z0-9\-._~+/=]+$/;
const DEFAULT_INTERVAL_S = 5;
const MAX_INTERVAL_S = 60;
const MAX_DEVICE_EXPIRY_S = 30 * 60;
/** Without `expires_in` an access token is assumed short-lived, so it is refreshed early. */
const DEFAULT_ACCESS_TTL_S = 60 * 60;
const MAX_ACCESS_TTL_S = 30 * 24 * 60 * 60;

export interface OAuthCallOptions {
  fetch: FetchLike;
  now: () => number;
  signal?: AbortSignal | undefined;
  /** Keeps a secret out of the logs while it is in use; returns the release. */
  redact?: ((secret: string) => () => void) | undefined;
}

/** RFC 8628 §3.1–3.2: asks for a device code. Throws `OAuthError`. */
export async function startDeviceAuthorization(
  client: OAuthClient,
  options: OAuthCallOptions,
): Promise<DeviceAuthorization> {
  const { status, body } = await post(
    client.deviceAuthorizationUrl,
    { client_id: client.clientId, scope: client.scope },
    options,
  );
  if (status !== 200) throw new OAuthError(failureFor(status, body));
  const deviceCode = str(body.device_code);
  const userCode = str(body.user_code);
  const verificationUri = str(body.verification_uri);
  const complete = str(body.verification_uri_complete);
  const expiresIn = seconds(body.expires_in, MAX_DEVICE_EXPIRY_S);
  if (
    deviceCode === undefined ||
    deviceCode.length === 0 ||
    deviceCode.length > MAX_DEVICE_CODE_LENGTH ||
    userCode === undefined ||
    !USER_CODE.test(userCode) ||
    verificationUri === undefined ||
    !allowedUri(verificationUri, client.verificationHosts) ||
    (complete !== undefined &&
      !allowedUri(complete, client.verificationHosts)) ||
    expiresIn === undefined
  ) {
    throw new OAuthError("bad_response");
  }
  const interval =
    body.interval === undefined
      ? DEFAULT_INTERVAL_S
      : seconds(body.interval, MAX_INTERVAL_S);
  if (interval === undefined) throw new OAuthError("bad_response");
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(complete !== undefined ? { verificationUriComplete: complete } : {}),
    expiresInMs: expiresIn * 1000,
    intervalMs: Math.max(1, interval) * 1000,
  };
}

/** RFC 8628 §3.4–3.5: one poll of the token endpoint. Never throws. */
export async function pollDeviceToken(
  client: OAuthClient,
  deviceCode: string,
  options: OAuthCallOptions,
): Promise<DevicePoll> {
  let answer: { status: number; body: Record<string, unknown> };
  try {
    answer = await post(
      client.tokenUrl,
      {
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
        client_id: client.clientId,
      },
      options,
    );
  } catch (e) {
    return {
      status: "failed",
      reason: e instanceof OAuthError ? e.reason : "unreachable",
    };
  }
  if (answer.status === 200) {
    const tokens = readTokens(answer.body, options.now());
    return tokens
      ? { status: "ok", tokens }
      : { status: "failed", reason: "bad_response" };
  }
  switch (answer.body.error) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down" };
    case "access_denied":
      return { status: "denied" };
    case "expired_token":
      return { status: "expired" };
    default:
      return {
        status: "failed",
        reason: failureFor(answer.status, answer.body),
      };
  }
}

/**
 * RFC 6749 §6: a new access token. The provider may rotate the refresh token: when the
 * answer carries one, it replaces the old one, which must not be used again. When it
 * carries none, the old one stays valid (§6, "MAY issue a new refresh token"). Throws
 * `OAuthError`; `invalid_grant` means the sign-in is over.
 */
export async function refreshTokens(
  client: OAuthClient,
  refreshToken: string,
  options: OAuthCallOptions,
): Promise<OAuthTokens> {
  const { status, body } = await post(
    client.tokenUrl,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: client.clientId,
    },
    options,
  );
  if (status !== 200) throw new OAuthError(failureFor(status, body));
  const tokens = readTokens(body, options.now());
  if (!tokens) throw new OAuthError("bad_response");
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}

// ── OpenAI's device login (H-17, ChatGPT) ────────────────────────────────────────

/**
 * OpenAI's own device login, the one its Codex CLI uses (and Hermes, decided by Sarel
 * 2026-10-10): not RFC 8628. The user code comes from `/api/accounts/deviceauth/usercode`; once
 * the user has entered it at `/codex/device`, polling `/api/accounts/deviceauth/token` answers
 * with an authorization code and its PKCE verifier, exchanged at the token endpoint like a
 * browser sign-in (redirect `/deviceauth/callback`). Until then the poll answers 403 or 404.
 */
export interface OpenAiDeviceClient {
  /** `https://auth.openai.com`. */
  issuer: string;
  tokenUrl: string;
  clientId: string;
}

/** OpenAI's code is good for 15 minutes (its CLI waits that long). */
const OPENAI_DEVICE_EXPIRY_MS = 15 * 60 * 1000;
const MIN_OPENAI_INTERVAL_S = 3;
const MAX_AUTH_CODE_LENGTH = 4096;

export async function startOpenAiDevice(
  client: OpenAiDeviceClient,
  options: OAuthCallOptions,
): Promise<DeviceAuthorization> {
  const { status, body } = await post(
    `${client.issuer}/api/accounts/deviceauth/usercode`,
    { client_id: client.clientId },
    options,
    "json",
  );
  if (status !== 200) throw new OAuthError(failureFor(status, body));
  const deviceCode = str(body.device_auth_id);
  const userCode = str(body.user_code);
  // Sent as a number or a numeric string.
  const rawInterval =
    typeof body.interval === "string" ? Number(body.interval) : body.interval;
  const interval =
    rawInterval === undefined
      ? DEFAULT_INTERVAL_S
      : seconds(rawInterval, MAX_INTERVAL_S);
  if (
    deviceCode === undefined ||
    deviceCode.length === 0 ||
    deviceCode.length > MAX_DEVICE_CODE_LENGTH ||
    userCode === undefined ||
    !USER_CODE.test(userCode) ||
    interval === undefined
  ) {
    throw new OAuthError("bad_response");
  }
  return {
    deviceCode,
    userCode,
    verificationUri: `${client.issuer}/codex/device`,
    expiresInMs: OPENAI_DEVICE_EXPIRY_MS,
    intervalMs: Math.max(MIN_OPENAI_INTERVAL_S, interval) * 1000,
  };
}

/** One poll; on success, the code exchange too. Never throws. */
export async function pollOpenAiDevice(
  client: OpenAiDeviceClient,
  deviceCode: string,
  userCode: string,
  options: OAuthCallOptions,
): Promise<DevicePoll> {
  try {
    const answer = await post(
      `${client.issuer}/api/accounts/deviceauth/token`,
      { device_auth_id: deviceCode, user_code: userCode },
      options,
      "json",
    );
    // Not entered yet.
    if (answer.status === 403 || answer.status === 404) {
      return { status: "pending" };
    }
    if (answer.status === 429) return { status: "slow_down" };
    if (answer.status !== 200) {
      return {
        status: "failed",
        reason: failureFor(answer.status, answer.body),
      };
    }
    const code = str(answer.body.authorization_code);
    const verifier = str(answer.body.code_verifier);
    if (
      !code ||
      !verifier ||
      code.length > MAX_AUTH_CODE_LENGTH ||
      verifier.length > MAX_AUTH_CODE_LENGTH
    ) {
      return { status: "failed", reason: "bad_response" };
    }
    const releases = [code, verifier].map(
      (v) => options.redact?.(v) ?? (() => {}),
    );
    let exchanged: { status: number; body: Record<string, unknown> };
    try {
      exchanged = await post(
        client.tokenUrl,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: `${client.issuer}/deviceauth/callback`,
          client_id: client.clientId,
          code_verifier: verifier,
        },
        options,
      );
    } finally {
      for (const release of releases) release();
    }
    if (exchanged.status !== 200) {
      return {
        status: "failed",
        reason: failureFor(exchanged.status, exchanged.body),
      };
    }
    const tokens = readTokens(exchanged.body, options.now());
    return tokens
      ? { status: "ok", tokens }
      : { status: "failed", reason: "bad_response" };
  } catch (e) {
    return {
      status: "failed",
      reason: e instanceof OAuthError ? e.reason : "unreachable",
    };
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────────

function readTokens(
  body: Record<string, unknown>,
  now: number,
): OAuthTokens | null {
  const accessToken = str(body.access_token);
  const refreshToken = str(body.refresh_token);
  const idToken = str(body.id_token);
  const type = str(body.token_type);
  if (!isToken(accessToken)) return null;
  if (refreshToken !== undefined && !isToken(refreshToken)) return null;
  if (idToken !== undefined && !isToken(idToken)) return null;
  // RFC 6749 §5.1 makes token_type required, but some servers leave it out; anything
  // other than a bearer token is a scheme this client can't use.
  if (type !== undefined && type.toLowerCase() !== "bearer") return null;
  const ttl =
    body.expires_in === undefined
      ? (jwtTtl(accessToken, now) ?? DEFAULT_ACCESS_TTL_S)
      : seconds(body.expires_in, MAX_ACCESS_TTL_S);
  if (ttl === undefined) return null;
  return {
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(idToken !== undefined ? { idToken } : {}),
    expiresAt: now + ttl * 1000,
  };
}

/**
 * Seconds left on a JWT access token (its `exp`), when the server sent no `expires_in`: OpenAI's
 * are JWTs, and guessing an hour would spend a single-use refresh token every hour.
 */
function jwtTtl(token: string, now: number): number | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const exp = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    )?.exp;
    return typeof exp === "number"
      ? seconds(Math.floor(exp - now / 1000), MAX_ACCESS_TTL_S)
      : undefined;
  } catch {
    return undefined;
  }
}

function isToken(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH &&
    TOKEN.test(value)
  );
}

function failureFor(
  status: number,
  body: Record<string, unknown>,
): OAuthFailure {
  if (body.error === "invalid_client" || body.error === "unauthorized_client") {
    return "invalid_client";
  }
  if (body.error === "invalid_grant") return "invalid_grant";
  return status >= 200 && status < 300 ? "bad_response" : "http_error";
}

function allowedUri(value: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    hosts.includes(url.hostname)
  );
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A whole number of seconds in 1..max, or undefined. */
function seconds(value: unknown, max: number): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= max
    ? value
    : undefined;
}

/**
 * A form POST (RFC 6749 §4.1.3), or a JSON one (OpenAI's device login), whose JSON answer is
 * read capped. Throws `OAuthError`.
 */
async function post(
  url: string,
  form: Record<string, string>,
  options: OAuthCallOptions,
  encoding: "form" | "json" = "form",
): Promise<{ status: number; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await options.fetch(url, {
      method: "POST",
      headers: {
        "content-type":
          encoding === "json"
            ? "application/json"
            : "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body:
        encoding === "json"
          ? JSON.stringify(form)
          : new URLSearchParams(form).toString(),
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    throw new OAuthError("unreachable");
  }
  let text: string;
  try {
    text = await readCapped(response);
  } catch {
    throw new OAuthError("bad_response");
  }
  let body: unknown;
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    // An error page that isn't JSON still has a status worth reporting.
    if (!response.ok) return { status: response.status, body: {} };
    throw new OAuthError("bad_response");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new OAuthError("bad_response");
  }
  return { status: response.status, body: body as Record<string, unknown> };
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
