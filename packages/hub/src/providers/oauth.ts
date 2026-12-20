// H-17: RFC 8628 device authorization grant, refresh-token rotation, and OpenAI device login.
import type { FetchLike } from "./types.ts";
import { asStr, decodeJwtPayload, isObject, readCappedText } from "./wire.ts";

export interface OAuthClient {
  deviceAuthorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  scope: string;
  verificationHosts: readonly string[];
}
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | undefined;
  expiresInMs: number;
  intervalMs: number;
}
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string | undefined;
  idToken?: string | undefined;
  expiresAt: number;
}
export type DevicePoll =
  | { status: "pending" }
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
export interface OAuthCallOptions {
  fetch: FetchLike;
  now: () => number;
  signal?: AbortSignal | undefined;
  redact?: ((secret: string) => () => void) | undefined;
}
export interface OpenAiDeviceClient {
  issuer: string;
  tokenUrl: string;
  clientId: string;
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
const MAX_AUTH_CODE_LENGTH = 4096;
const USER_CODE = /^[A-Za-z0-9-]{4,32}$/;
const TOKEN_RE = /^[A-Za-z0-9\-._~+/=]+$/;
const DEFAULT_INTERVAL_S = 5;
const MIN_OPENAI_INTERVAL_S = 3;
const MAX_INTERVAL_S = 60;
const MAX_DEVICE_EXPIRY_S = 30 * 60;
const OPENAI_DEVICE_EXPIRY_MS = 15 * 60 * 1000;
const DEFAULT_ACCESS_TTL_S = 60 * 60;
const MAX_ACCESS_TTL_S = 30 * 24 * 60 * 60;

const RFC_POLL_STATUS: Record<string, DevicePoll["status"]> = {
  authorization_pending: "pending",
  slow_down: "slow_down",
  access_denied: "denied",
  expired_token: "expired",
};

const seconds = (value: unknown, max: number): number | undefined =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= max
    ? value
    : undefined;

const isToken = (v: string | undefined): v is string =>
  v !== undefined &&
  v.length > 0 &&
  v.length <= MAX_TOKEN_LENGTH &&
  TOKEN_RE.test(v);

function allowedUri(value: string, hosts: readonly string[]): boolean {
  try {
    const u = new URL(value);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      hosts.includes(u.hostname)
    );
  } catch {
    return false;
  }
}

function failureFor(
  status: number,
  body: Record<string, unknown>,
): OAuthFailure {
  if (body.error === "invalid_client" || body.error === "unauthorized_client")
    return "invalid_client";
  if (body.error === "invalid_grant") return "invalid_grant";
  return status >= 200 && status < 300 ? "bad_response" : "http_error";
}

function validateDeviceCodes(
  deviceCode: string | undefined,
  userCode: string | undefined,
  rawInterval: unknown,
): { deviceCode: string; userCode: string; interval: number } {
  const interval =
    rawInterval === undefined
      ? DEFAULT_INTERVAL_S
      : seconds(rawInterval, MAX_INTERVAL_S);
  if (
    !deviceCode ||
    deviceCode.length > MAX_DEVICE_CODE_LENGTH ||
    !userCode ||
    !USER_CODE.test(userCode) ||
    interval === undefined
  )
    throw new OAuthError("bad_response");
  return { deviceCode, userCode, interval };
}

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
  const { deviceCode, userCode, interval } = validateDeviceCodes(
    asStr(body.device_code),
    asStr(body.user_code),
    body.interval,
  );
  const verificationUri = asStr(body.verification_uri);
  const complete = asStr(body.verification_uri_complete);
  const expiresIn = seconds(body.expires_in, MAX_DEVICE_EXPIRY_S);
  if (
    !verificationUri ||
    !allowedUri(verificationUri, client.verificationHosts) ||
    (complete !== undefined &&
      !allowedUri(complete, client.verificationHosts)) ||
    expiresIn === undefined
  )
    throw new OAuthError("bad_response");
  const res: DeviceAuthorization = {
    deviceCode,
    userCode,
    verificationUri,
    expiresInMs: expiresIn * 1000,
    intervalMs: Math.max(1, interval) * 1000,
  };
  if (complete !== undefined) res.verificationUriComplete = complete;
  return res;
}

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
  const rawInterval =
    typeof body.interval === "string" ? Number(body.interval) : body.interval;
  const { deviceCode, userCode, interval } = validateDeviceCodes(
    asStr(body.device_auth_id),
    asStr(body.user_code),
    rawInterval,
  );
  return {
    deviceCode,
    userCode,
    verificationUri: `${client.issuer}/codex/device`,
    expiresInMs: OPENAI_DEVICE_EXPIRY_MS,
    intervalMs: Math.max(MIN_OPENAI_INTERVAL_S, interval) * 1000,
  };
}

const safePoll = async (fn: () => Promise<DevicePoll>): Promise<DevicePoll> => {
  try {
    return await fn();
  } catch (e) {
    return {
      status: "failed",
      reason: e instanceof OAuthError ? e.reason : "unreachable",
    };
  }
};

export const pollDeviceToken = (
  client: OAuthClient,
  deviceCode: string,
  options: OAuthCallOptions,
): Promise<DevicePoll> =>
  safePoll(async () => {
    const { status, body } = await post(
      client.tokenUrl,
      {
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
        client_id: client.clientId,
      },
      options,
    );
    if (status === 200) return tokenPoll(body, options.now());
    const mapped =
      typeof body.error === "string" ? RFC_POLL_STATUS[body.error] : undefined;
    return mapped
      ? ({ status: mapped } as DevicePoll)
      : { status: "failed", reason: failureFor(status, body) };
  });

export const pollOpenAiDevice = (
  client: OpenAiDeviceClient,
  deviceCode: string,
  userCode: string,
  options: OAuthCallOptions,
): Promise<DevicePoll> =>
  safePoll(async () => {
    const { status, body } = await post(
      `${client.issuer}/api/accounts/deviceauth/token`,
      { device_auth_id: deviceCode, user_code: userCode },
      options,
      "json",
    );
    if (status === 403 || status === 404) return { status: "pending" };
    if (status === 429) return { status: "slow_down" };
    if (status !== 200)
      return { status: "failed", reason: failureFor(status, body) };
    const code = asStr(body.authorization_code);
    const verifier = asStr(body.code_verifier);
    if (
      !code ||
      !verifier ||
      code.length > MAX_AUTH_CODE_LENGTH ||
      verifier.length > MAX_AUTH_CODE_LENGTH
    )
      return { status: "failed", reason: "bad_response" };
    const releases = [code, verifier].map(
      (v) => options.redact?.(v) ?? (() => {}),
    );
    try {
      const ex = await post(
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
      return ex.status === 200
        ? tokenPoll(ex.body, options.now())
        : { status: "failed", reason: failureFor(ex.status, ex.body) };
    } finally {
      for (const release of releases) release();
    }
  });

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

const tokenPoll = (body: Record<string, unknown>, now: number): DevicePoll => {
  const tokens = readTokens(body, now);
  return tokens
    ? { status: "ok", tokens }
    : { status: "failed", reason: "bad_response" };
};

function readTokens(
  body: Record<string, unknown>,
  now: number,
): OAuthTokens | null {
  const accessToken = asStr(body.access_token);
  const refreshToken = asStr(body.refresh_token);
  const idToken = asStr(body.id_token);
  const type = asStr(body.token_type);
  if (
    !isToken(accessToken) ||
    (refreshToken !== undefined && !isToken(refreshToken)) ||
    (idToken !== undefined && !isToken(idToken)) ||
    (type !== undefined && type.toLowerCase() !== "bearer")
  )
    return null;
  const exp = decodeJwtPayload(accessToken)?.exp;
  const jwtTtl =
    typeof exp === "number"
      ? seconds(Math.floor(exp - now / 1000), MAX_ACCESS_TTL_S)
      : undefined;
  const ttl =
    body.expires_in === undefined
      ? (jwtTtl ?? DEFAULT_ACCESS_TTL_S)
      : seconds(body.expires_in, MAX_ACCESS_TTL_S);
  if (ttl === undefined) return null;
  const out: OAuthTokens = { accessToken, expiresAt: now + ttl * 1000 };
  if (refreshToken !== undefined) out.refreshToken = refreshToken;
  if (idToken !== undefined) out.idToken = idToken;
  return out;
}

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
    text = await readCappedText(response, MAX_BODY_BYTES);
  } catch {
    throw new OAuthError("bad_response");
  }
  let body: unknown;
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    if (!response.ok) return { status: response.status, body: {} };
    throw new OAuthError("bad_response");
  }
  if (!isObject(body)) throw new OAuthError("bad_response");
  return { status: response.status, body };
}
