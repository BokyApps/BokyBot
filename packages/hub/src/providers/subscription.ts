// H-17: Subscription sign-in presets, token vaulting/rotation (INV-07), and kill switch.
import { randomBytes } from "node:crypto";
import {
  type Provider,
  SubscriptionName,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { Vault } from "../vault/index.ts";
import {
  type OAuthClient,
  OAuthError,
  type OAuthFailure,
  type OAuthTokens,
  pollDeviceToken,
  pollOpenAiDevice,
  refreshTokens,
  startDeviceAuthorization,
  startOpenAiDevice,
} from "./oauth.ts";
import { type ProviderToken, TokenUnavailableError } from "./responses.ts";
import type { FetchLike } from "./types.ts";
import { decodeJwtPayload, defaultFetch, isObject } from "./wire.ts";

export const SUBSCRIPTIONS: readonly SubscriptionName[] =
  SubscriptionName.options;
export type { SubscriptionName };
export interface SubscriptionPreset {
  label: string;
  flow: "device" | "openai";
  oauth: Omit<OAuthClient, "clientId">;
  defaultClientId: string;
  inferenceBaseUrl: string;
}

export const PRESETS: Readonly<Record<SubscriptionName, SubscriptionPreset>> = {
  xai: {
    label: "Grok (SuperGrok / X Premium)",
    flow: "device",
    oauth: {
      deviceAuthorizationUrl: "https://auth.x.ai/oauth2/device/code",
      tokenUrl: "https://auth.x.ai/oauth2/token",
      scope: "openid profile email offline_access grok-cli:access api:access",
      verificationHosts: ["accounts.x.ai", "auth.x.ai"],
    },
    defaultClientId: "b1a00492-073a-47ea-816f-4c329264a828",
    inferenceBaseUrl: "https://api.x.ai/v1",
  },
  openai: {
    label: "ChatGPT (Plus / Pro)",
    flow: "openai",
    oauth: {
      deviceAuthorizationUrl:
        "https://auth.openai.com/api/accounts/deviceauth/usercode",
      tokenUrl: "https://auth.openai.com/oauth/token",
      scope: "",
      verificationHosts: ["auth.openai.com"],
    },
    defaultClientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    inferenceBaseUrl: "https://chatgpt.com/backend-api/codex",
  },
};

const OPENAI_ISSUER = "https://auth.openai.com";
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RESIDENCY_RE = /^[A-Za-z0-9_-]{1,64}$/;

const strClaim = (
  claims: Record<string, unknown> | undefined,
  name: string,
) => {
  const v = claims?.[name];
  return typeof v === "string" && v !== "" ? v : undefined;
};

export function codexHeaders(
  token: ProviderToken,
  sessionId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    originator: "bokybot",
    "user-agent": "BokyBot",
    "openai-beta": "responses=experimental",
  };
  if (sessionId !== undefined) {
    headers.session_id = sessionId;
    headers["x-client-request-id"] = sessionId;
  }
  const claims = decodeJwtPayload(token.id) ?? decodeJwtPayload(token.access);
  if (!claims) return headers;
  const auth = isObject(claims["https://api.openai.com/auth"])
    ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
    : undefined;
  const orgs = Array.isArray(claims.organizations)
    ? claims.organizations
    : undefined;
  const firstOrg = isObject(orgs?.[0])
    ? (orgs[0] as Record<string, unknown>)
    : undefined;
  const account =
    strClaim(auth, "chatgpt_account_id") ??
    strClaim(claims, "chatgpt_account_id") ??
    strClaim(firstOrg, "id");
  if (account !== undefined && ACCOUNT_ID_RE.test(account))
    headers["chatgpt-account-id"] = account;
  const residency =
    strClaim(auth, "chatgpt_compute_residency") ??
    strClaim(auth, "chatgpt_data_residency") ??
    strClaim(claims, "chatgpt_compute_residency");
  if (
    residency !== undefined &&
    residency !== "no_constraint" &&
    RESIDENCY_RE.test(residency)
  )
    headers["x-openai-internal-codex-residency"] = residency;
  return headers;
}

export interface SubscriptionConfig {
  disabled: readonly SubscriptionName[];
  clientIds: Partial<Record<SubscriptionName, string>>;
}
export const DEFAULT_SUBSCRIPTIONS: SubscriptionConfig = {
  disabled: [],
  clientIds: {},
};
export type Availability = "available" | "disabled";
export interface SignInStarted {
  signInId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | undefined;
  expiresAt: number;
  intervalMs: number;
}
export type SignInPoll =
  | { status: "pending" }
  | { status: "denied" | "expired" }
  | { status: "failed"; reason: OAuthFailure | "disabled" }
  | {
      status: "ok";
      subscription: SubscriptionName;
      name: string;
      secretRef: string;
    };

export class SubscriptionError extends Error {
  constructor(
    readonly reason: "disabled" | "too_many" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "SubscriptionError";
  }
}

export interface SubscriptionsOptions {
  config: SubscriptionConfig;
  storage: Pick<Storage, "providers">;
  vault: Pick<Vault, "put" | "get" | "delete">;
  logger: Logger;
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
}

export const TOKEN_KIND = "provider_oauth";
export const REFRESH_EARLY_MS = 5 * 60 * 1000;
const MAX_PENDING_PER_USER = 3;
const MAX_PENDING = 256;
const SLOW_DOWN_MS = 5_000;
const OAUTH_TIMEOUT_MS = 15_000;

interface Pending {
  userId: UserId;
  subscription: SubscriptionName;
  name: string;
  deviceCode: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  polling: boolean;
  release: () => void;
}
interface Bundle {
  v: 1;
  subscription: SubscriptionName;
  accessToken: string;
  refreshToken?: string | undefined;
  idToken?: string | undefined;
  expiresAt: number;
}

export function createSubscriptions(options: SubscriptionsOptions) {
  const { config, storage, vault, logger } = options;
  const fetchFn: FetchLike = options.fetch ?? defaultFetch;
  const now = options.now ?? Date.now;
  const pending = new Map<string, Pending>();
  // Coalesce concurrent refreshes so single-use refresh tokens are never reused.
  const refreshing = new Map<string, Promise<ProviderToken>>();
  const redactions = new Map<string, (() => void)[]>();

  const availability = (name: SubscriptionName): Availability =>
    config.disabled.includes(name) ? "disabled" : "available";

  const client = (name: SubscriptionName): OAuthClient => {
    if (config.disabled.includes(name))
      throw new SubscriptionError(
        "disabled",
        "this subscription is turned off on this Hub",
      );
    return {
      ...PRESETS[name].oauth,
      clientId: config.clientIds[name] ?? PRESETS[name].defaultClientId,
    };
  };
  const openAiClient = (oauth: OAuthClient) => ({
    issuer: OPENAI_ISSUER,
    tokenUrl: oauth.tokenUrl,
    clientId: oauth.clientId,
  });
  const call = () => ({
    fetch: fetchFn,
    now,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    redact: (secret: string) => logger.addSecret(secret),
  });

  function sweep() {
    const t = now();
    for (const [id, p] of pending) {
      if (p.expiresAt <= t) {
        p.release();
        pending.delete(id);
      }
    }
  }

  const redactBundle = (b: Bundle) =>
    [b.accessToken, b.refreshToken, b.idToken]
      .filter((s): s is string => s !== undefined)
      .map((s) => logger.addSecret(s));

  function store(userId: UserId, bundle: Bundle): string {
    const release = redactBundle(bundle);
    try {
      const ref = vault.put(userId, TOKEN_KIND, JSON.stringify(bundle));
      redactions.set(ref, release);
      return ref;
    } catch (e) {
      for (const r of release) r();
      throw e;
    }
  }

  function read(userId: UserId, ref: string): Bundle | null {
    const raw = vault.get(userId, ref);
    if (raw === null) return null;
    try {
      const b = JSON.parse(raw) as Partial<Bundle>;
      if (
        b?.v !== 1 ||
        typeof b.accessToken !== "string" ||
        typeof b.expiresAt !== "number" ||
        !SubscriptionName.safeParse(b.subscription).success ||
        (b.refreshToken !== undefined && typeof b.refreshToken !== "string") ||
        (b.idToken !== undefined && typeof b.idToken !== "string")
      )
        return null;
      const bundle = b as Bundle;
      if ((redactions.get(ref)?.length ?? 0) === 0)
        redactions.set(ref, redactBundle(bundle));
      return bundle;
    } catch {
      return null;
    }
  }

  function forget(userId: UserId, ref: string) {
    vault.delete(userId, ref);
    for (const release of redactions.get(ref) ?? []) release();
    redactions.delete(ref);
  }

  async function begin(
    userId: UserId,
    name: SubscriptionName,
    label: string,
  ): Promise<SignInStarted> {
    const oauth = client(name);
    sweep();
    let mine = 0;
    for (const p of pending.values()) if (p.userId === userId) mine++;
    if (mine >= MAX_PENDING_PER_USER || pending.size >= MAX_PENDING)
      throw new SubscriptionError(
        "too_many",
        "too many sign-ins waiting; finish or let one expire first",
      );
    const device =
      PRESETS[name].flow === "openai"
        ? await startOpenAiDevice(openAiClient(oauth), call())
        : await startDeviceAuthorization(oauth, call());
    const signInId = randomBytes(18).toString("base64url");
    const expiresAt = now() + device.expiresInMs;
    pending.set(signInId, {
      userId,
      subscription: name,
      name: label,
      deviceCode: device.deviceCode,
      userCode: device.userCode,
      expiresAt,
      intervalMs: device.intervalMs,
      nextPollAt: now() + device.intervalMs,
      polling: false,
      release: logger.addSecret(device.deviceCode),
    });
    const out: SignInStarted = {
      signInId,
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresAt,
      intervalMs: device.intervalMs,
    };
    if (device.verificationUriComplete)
      out.verificationUriComplete = device.verificationUriComplete;
    return out;
  }

  async function poll(userId: UserId, signInId: string): Promise<SignInPoll> {
    sweep();
    const p = pending.get(signInId);
    if (!p || p.userId !== userId)
      throw new SubscriptionError("not_found", "no such sign-in");
    const end = (result: SignInPoll): SignInPoll => {
      p.release();
      pending.delete(signInId);
      return result;
    };
    if (availability(p.subscription) !== "available")
      return end({ status: "failed", reason: "disabled" });
    if (p.polling || now() < p.nextPollAt) return { status: "pending" };
    p.polling = true;
    let answer: Awaited<ReturnType<typeof pollDeviceToken>>;
    try {
      const oauth = client(p.subscription);
      answer =
        PRESETS[p.subscription].flow === "openai"
          ? await pollOpenAiDevice(
              openAiClient(oauth),
              p.deviceCode,
              p.userCode,
              call(),
            )
          : await pollDeviceToken(oauth, p.deviceCode, call());
    } finally {
      p.polling = false;
    }
    p.nextPollAt = now() + p.intervalMs;
    if (answer.status === "pending") return { status: "pending" };
    if (answer.status === "slow_down") {
      p.intervalMs += SLOW_DOWN_MS;
      p.nextPollAt = now() + p.intervalMs;
      return { status: "pending" };
    }
    if (answer.status === "denied" || answer.status === "expired")
      return end({ status: answer.status });
    if (answer.status === "failed")
      return end({ status: "failed", reason: answer.reason });
    if (availability(p.subscription) !== "available")
      return end({ status: "failed", reason: "disabled" });
    return end({
      status: "ok",
      subscription: p.subscription,
      name: p.name,
      secretRef: store(userId, bundleOf(p.subscription, answer.tokens)),
    });
  }

  function tokenSource(provider: Provider) {
    const name = subscriptionOf(provider);
    return async ({ fresh }: { fresh: boolean }): Promise<ProviderToken> => {
      if (!name || availability(name) !== "available")
        throw new TokenUnavailableError();
      const row = storage.providers.get(provider.userId, provider.id);
      if (!row?.secretRef || row.auth !== "oauth")
        throw new TokenUnavailableError();
      const bundle = read(row.userId, row.secretRef);
      if (!bundle || bundle.subscription !== name)
        throw new TokenUnavailableError();
      if (!fresh && bundle.expiresAt - now() > REFRESH_EARLY_MS)
        return tokenOf(bundle);
      const inflight = refreshing.get(row.id);
      if (inflight) return inflight;
      const next = refresh(row, name, bundle).finally(() =>
        refreshing.delete(row.id),
      );
      refreshing.set(row.id, next);
      return next;
    };
  }

  async function refresh(
    row: Provider,
    name: SubscriptionName,
    bundle: Bundle,
  ): Promise<ProviderToken> {
    if (!bundle.refreshToken || !row.secretRef)
      throw new TokenUnavailableError();
    let tokens: OAuthTokens;
    try {
      tokens = await refreshTokens(client(name), bundle.refreshToken, call());
    } catch (e) {
      logger.warn("a subscription sign-in could not be refreshed", {
        providerId: row.id,
        reason: e instanceof OAuthError ? e.reason : "error",
      });
      throw new TokenUnavailableError();
    }
    const oldRef = row.secretRef;
    const next = bundleOf(name, tokens, bundle.idToken);
    const newRef = store(row.userId, next);
    let updated: Provider | null = null;
    try {
      updated = storage.providers.update(row.userId, row.id, {
        secretRef: newRef,
      });
    } catch {
      updated = null;
    }
    if (!updated) {
      forget(row.userId, newRef);
      throw new TokenUnavailableError();
    }
    forget(row.userId, oldRef);
    return tokenOf(next);
  }

  return {
    availability,
    begin,
    poll,
    tokenSource,
    forget,
    inferenceBaseUrl(provider: Provider): string | null {
      const name = subscriptionOf(provider);
      return name ? PRESETS[name].inferenceBaseUrl : null;
    },
  };
}

export type Subscriptions = ReturnType<typeof createSubscriptions>;

function bundleOf(
  name: SubscriptionName,
  tokens: OAuthTokens,
  idToken?: string | undefined,
): Bundle {
  const b: Bundle = {
    v: 1,
    subscription: name,
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
  };
  if (tokens.refreshToken) b.refreshToken = tokens.refreshToken;
  const id = tokens.idToken ?? idToken;
  if (id) b.idToken = id;
  return b;
}

const tokenOf = (b: Bundle): ProviderToken =>
  b.idToken
    ? { access: b.accessToken, id: b.idToken }
    : { access: b.accessToken };

export const subscriptionOf = (provider: Provider): SubscriptionName | null =>
  provider.auth === "oauth" && provider.subscription !== undefined
    ? provider.subscription
    : null;
