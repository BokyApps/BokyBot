/**
 * Subscription sign-in (H-17): a user spends their own plan (SuperGrok / X Premium today)
 * instead of an API key, through exactly the flows S-02 approved.
 *
 *   const subs = createSubscriptions({ config, storage, vault, logger });
 *   const started = await subs.begin(userId, "xai");     // show userCode + verificationUri
 *   const result = await subs.poll(userId, started.signInId); // until "ok": a vault ref
 *   const token = subs.tokenSource(provider);             // for the Responses adapter
 *
 * What it guarantees, each because a decision or a threat asks for it:
 *
 * - **The client id is the one the provider's own CLI uses** (Sarel, 2026-10-10: do what
 *   Hermes does), so a subscription works with nothing to register (Grok's may be replaced
 *   with `BOKY_XAI_CLIENT_ID`). The endpoints and the inference URL are fixed per preset;
 *   the access token only ever goes to that URL (the row's own `baseUrl` is ignored).
 * - **A kill switch per provider** (S-02 guardrail 2): a disabled preset can't start or
 *   finish a sign-in, and its stored sign-ins stop producing tokens at once, mid-run too.
 * - **Tokens live in the vault** (INV-07), under the user who signed in, as one bundle
 *   (access, refresh, expiry). Every token is registered with the logger before use.
 * - **Refresh rotates** (RFC 6749 §6): a new refresh token replaces the old one in a new
 *   vault entry, the row is pointed at it, and only then is the old entry deleted. One
 *   refresh per sign-in at a time: concurrent runs share it, so a rotating provider never
 *   sees the same refresh token twice (which it may treat as theft and revoke).
 * - **A pending sign-in belongs to the user who started it**: its id is unguessable, and
 *   another user's poll reads exactly like an unknown id (INV-04). Polls faster than the
 *   provider's interval are answered "pending" without calling out.
 */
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

export const SUBSCRIPTIONS: readonly SubscriptionName[] =
  SubscriptionName.options;
export type { SubscriptionName };

export interface SubscriptionPreset {
  /** Shown in the UI's provider list. */
  label: string;
  /** RFC 8628 (xAI), or OpenAI's own device login. */
  flow: "device" | "openai";
  oauth: Omit<OAuthClient, "clientId">;
  /** The public client id of the provider's own CLI, used unless the operator sets one. */
  defaultClientId: string;
  /** The only place the access token is sent. */
  inferenceBaseUrl: string;
}

/**
 * - **xAI:** the device grant against `auth.x.ai` with xAI's shared client (the Grok CLI's,
 *   which Hermes and OpenClaw use too; hence the `grok-cli:access` scope), verification on
 *   `accounts.x.ai`, inference on the Responses API at `api.x.ai/v1`.
 * - **OpenAI (ChatGPT):** OpenAI's device login with the Codex CLI's public client, inference on
 *   the ChatGPT Codex backend (`chatgpt.com/backend-api/codex`), which speaks the Responses API
 *   with a few headers of its own (`codexHeaders`).
 */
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

/**
 * What the ChatGPT Codex backend needs besides the token: who is calling (it asks third-party
 * apps to say so), and the ChatGPT workspace and its data residency, read from the token's own
 * claims. A token that can't be read sends no workspace headers, and the backend answers 401.
 *
 * The claims are read from the id token first (OpenAI's device login issues one, and the Codex
 * CLI takes the account from it), then from the access token: which of the two carries them
 * changes with OpenAI's flow, and the header is required either way.
 *
 * D-01: without the SSE contract every other Codex client sends (`openai-beta:
 * responses=experimental` and a session id per call), the backend answered 200 with a body
 * that wasn't a stream. The model list is not a call, so it has no session id.
 */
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
  const claims = claimsOf(token.id) ?? claimsOf(token.access);
  if (!claims) return headers;
  const auth = namespaced(claims);
  // Header values: plain tokens only, so a claim can't add a header.
  const account =
    stringClaim(auth, "chatgpt_account_id") ??
    stringClaim(claims, "chatgpt_account_id") ??
    organizationId(claims);
  if (account !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(account)) {
    headers["chatgpt-account-id"] = account;
  }
  const residency =
    stringClaim(auth, "chatgpt_compute_residency") ??
    stringClaim(auth, "chatgpt_data_residency") ??
    stringClaim(claims, "chatgpt_compute_residency");
  // "no_constraint" is not a region: sending it as one would pin the run to nowhere.
  if (
    residency !== undefined &&
    residency !== "no_constraint" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(residency)
  ) {
    headers["x-openai-internal-codex-residency"] = residency;
  }
  return headers;
}

/** The claims of a JWT, or null when it isn't one. */
function claimsOf(jwt: string | undefined): Record<string, unknown> | null {
  if (!jwt) return null;
  try {
    const payload = jwt.split(".")[1] ?? "";
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    return typeof claims === "object" && claims !== null
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** OpenAI puts the account's claims under this name (the Codex CLI reads it there). */
function namespaced(
  claims: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const auth = claims["https://api.openai.com/auth"];
  return typeof auth === "object" && auth !== null
    ? (auth as Record<string, unknown>)
    : undefined;
}

function stringClaim(
  claims: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const value = claims?.[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The first organization in the claims, when there is one. */
function organizationId(claims: Record<string, unknown>): string | undefined {
  const organizations = claims.organizations;
  if (!Array.isArray(organizations)) return undefined;
  const first = organizations[0];
  if (typeof first !== "object" || first === null) return undefined;
  return stringClaim(first as Record<string, unknown>, "id");
}

export interface SubscriptionConfig {
  /** The kill switch: presets turned off on this Hub. */
  disabled: readonly SubscriptionName[];
  /** A client id per preset instead of the default (the provider's CLI's). */
  clientIds: Partial<Record<SubscriptionName, string>>;
}

/** Every subscription on, each with its provider's own CLI client (Sarel, 2026-10-10). */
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
      /** The name the user gave it when starting. */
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

/** The vault kind of a token bundle. */
export const TOKEN_KIND = "provider_oauth";
/** Refresh this long before the access token expires (xAI's own CLI uses 5 minutes). */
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
  /** The id token, when the provider issued one (OpenAI's device login does). */
  idToken?: string | undefined;
  expiresAt: number;
}

export function createSubscriptions(options: SubscriptionsOptions) {
  const { config, storage, vault, logger } = options;
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const pending = new Map<string, Pending>();
  /** One refresh per provider at a time (the rotation rule above). */
  const refreshing = new Map<string, Promise<ProviderToken>>();
  /** Log redactions held for stored tokens, by vault ref. */
  const redactions = new Map<string, (() => void)[]>();

  function availability(name: SubscriptionName): Availability {
    return config.disabled.includes(name) ? "disabled" : "available";
  }

  function client(name: SubscriptionName): OAuthClient {
    if (config.disabled.includes(name)) {
      throw new SubscriptionError(
        "disabled",
        "this subscription is turned off on this Hub",
      );
    }
    const clientId = config.clientIds[name] ?? PRESETS[name].defaultClientId;
    return { ...PRESETS[name].oauth, clientId };
  }

  const openAiClient = (oauth: OAuthClient) => ({
    issuer: OPENAI_ISSUER,
    tokenUrl: oauth.tokenUrl,
    clientId: oauth.clientId,
  });

  const call = () => ({
    fetch: fetchFn,
    now,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    // One-time codes in flight (OpenAI's authorization code and verifier) stay out of logs.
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

  function remember(ref: string, bundle: Bundle) {
    const held = redactions.get(ref) ?? [];
    if (held.length > 0) return;
    held.push(logger.addSecret(bundle.accessToken));
    if (bundle.refreshToken) held.push(logger.addSecret(bundle.refreshToken));
    if (bundle.idToken) held.push(logger.addSecret(bundle.idToken));
    redactions.set(ref, held);
  }

  function store(userId: UserId, bundle: Bundle): string {
    // Redact before storing, so not even a failed put can log them.
    const release = [
      logger.addSecret(bundle.accessToken),
      ...(bundle.refreshToken ? [logger.addSecret(bundle.refreshToken)] : []),
      ...(bundle.idToken ? [logger.addSecret(bundle.idToken)] : []),
    ];
    let ref: string;
    try {
      ref = vault.put(userId, TOKEN_KIND, JSON.stringify(bundle));
    } catch (e) {
      for (const r of release) r();
      throw e;
    }
    redactions.set(ref, release);
    return ref;
  }

  function read(userId: UserId, ref: string): Bundle | null {
    const raw = vault.get(userId, ref);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const b = parsed as Partial<Bundle>;
    if (
      b?.v !== 1 ||
      typeof b.accessToken !== "string" ||
      typeof b.expiresAt !== "number" ||
      !SubscriptionName.safeParse(b.subscription).success ||
      (b.refreshToken !== undefined && typeof b.refreshToken !== "string") ||
      (b.idToken !== undefined && typeof b.idToken !== "string")
    ) {
      return null;
    }
    const bundle = b as Bundle;
    remember(ref, bundle);
    return bundle;
  }

  /** Deletes a stored sign-in and drops its redactions. */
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
    const mine = [...pending.values()].filter((p) => p.userId === userId);
    if (mine.length >= MAX_PENDING_PER_USER || pending.size >= MAX_PENDING) {
      throw new SubscriptionError(
        "too_many",
        "too many sign-ins waiting; finish or let one expire first",
      );
    }
    const device =
      PRESETS[name].flow === "openai"
        ? await startOpenAiDevice(openAiClient(oauth), call())
        : await startDeviceAuthorization(oauth, call());
    const signInId = randomBytes(18).toString("base64url");
    const t = now();
    pending.set(signInId, {
      userId,
      subscription: name,
      name: label,
      deviceCode: device.deviceCode,
      userCode: device.userCode,
      expiresAt: t + device.expiresInMs,
      intervalMs: device.intervalMs,
      nextPollAt: t + device.intervalMs,
      polling: false,
      // The device code can be exchanged for the user's tokens until it expires.
      release: logger.addSecret(device.deviceCode),
    });
    return {
      signInId,
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      ...(device.verificationUriComplete
        ? { verificationUriComplete: device.verificationUriComplete }
        : {}),
      expiresAt: t + device.expiresInMs,
      intervalMs: device.intervalMs,
    };
  }

  async function poll(userId: UserId, signInId: string): Promise<SignInPoll> {
    sweep();
    const p = pending.get(signInId);
    // Someone else's sign-in reads like no sign-in.
    if (!p || p.userId !== userId) {
      throw new SubscriptionError("not_found", "no such sign-in");
    }
    const end = (result: SignInPoll): SignInPoll => {
      p.release();
      pending.delete(signInId);
      return result;
    };
    if (availability(p.subscription) !== "available") {
      return end({ status: "failed", reason: "disabled" });
    }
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
    switch (answer.status) {
      case "pending":
        return { status: "pending" };
      case "slow_down":
        p.intervalMs += SLOW_DOWN_MS;
        p.nextPollAt = now() + p.intervalMs;
        return { status: "pending" };
      case "denied":
      case "expired":
        return end({ status: answer.status });
      case "failed":
        return end({ status: "failed", reason: answer.reason });
      case "ok": {
        // Checked again: the switch may have been thrown while the user was approving.
        if (availability(p.subscription) !== "available") {
          return end({ status: "failed", reason: "disabled" });
        }
        const secretRef = store(
          userId,
          bundleOf(p.subscription, answer.tokens),
        );
        return end({
          status: "ok",
          subscription: p.subscription,
          name: p.name,
          secretRef,
        });
      }
    }
  }

  /**
   * The token source for a subscription provider's adapter. Reads the row again on every
   * call, so a rotation by a concurrent run is seen, and checks the switch every time.
   */
  function tokenSource(
    provider: Provider,
  ): (o: { fresh: boolean }) => Promise<ProviderToken> {
    const name = subscriptionOf(provider);
    return async ({ fresh }) => {
      if (!name || availability(name) !== "available") {
        throw new TokenUnavailableError();
      }
      const row = storage.providers.get(provider.userId, provider.id);
      if (!row?.secretRef || row.auth !== "oauth") {
        throw new TokenUnavailableError();
      }
      const bundle = read(row.userId, row.secretRef);
      if (!bundle || bundle.subscription !== name) {
        throw new TokenUnavailableError();
      }
      if (!fresh && bundle.expiresAt - now() > REFRESH_EARLY_MS) {
        return tokenOf(bundle);
      }
      const inflight = refreshing.get(row.id);
      if (inflight) return inflight;
      const next = refresh(row, name, bundle).finally(() => {
        refreshing.delete(row.id);
      });
      refreshing.set(row.id, next);
      return next;
    };
  }

  async function refresh(
    row: Provider,
    name: SubscriptionName,
    bundle: Bundle,
  ): Promise<ProviderToken> {
    if (!bundle.refreshToken || !row.secretRef) {
      throw new TokenUnavailableError();
    }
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
    // A refresh that issues no id token keeps the old one: the account behind it does not
    // change, and the Codex backend still wants its claims.
    const next = bundleOf(name, tokens, bundle.idToken);
    const newRef = store(row.userId, next);
    let updated: Provider | null;
    try {
      updated = storage.providers.update(row.userId, row.id, {
        secretRef: newRef,
      });
    } catch {
      updated = null;
    }
    if (!updated) {
      // The row went away mid-refresh (removed): keep nothing it no longer points at.
      forget(row.userId, newRef);
      throw new TokenUnavailableError();
    }
    // Only now that the row points at the new tokens does the old refresh token go.
    forget(row.userId, oldRef);
    return tokenOf(next);
  }

  return {
    availability,
    begin,
    poll,
    tokenSource,
    forget,
    /** The fixed inference URL for a subscription row, never the row's own. */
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
  const id = tokens.idToken ?? idToken;
  return {
    v: 1,
    subscription: name,
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(id ? { idToken: id } : {}),
    expiresAt: tokens.expiresAt,
  };
}

/** The bearer and the id token beside it, as the adapter wants them. */
function tokenOf(bundle: Bundle): ProviderToken {
  return {
    access: bundle.accessToken,
    ...(bundle.idToken ? { id: bundle.idToken } : {}),
  };
}

/** The preset a subscription row signed in with, if it is one. */
export function subscriptionOf(provider: Provider): SubscriptionName | null {
  return provider.auth === "oauth" && provider.subscription !== undefined
    ? provider.subscription
    : null;
}
