// Provider management (D-06, SEC-60, H-16, H-17, H-19, H-43, DF-21, DF-26/27).
import type { ClientToHub } from "@bokybot/protocol";
import {
  type Bot,
  type BotId,
  type BrainView,
  classifyProviderTosRisk,
  curatedChatModels,
  defaultModelFilter,
  ErrorCode,
  type ErrorInfo,
  enabledModels,
  evaluateBotTosSharingTransition,
  filterVercelTokenPassModels,
  formatTosBanRiskMessage,
  isBotShared,
  isBrainBudgetSpent,
  isChatModel,
  isComputerUseHost,
  isDecisionModel,
  isGoogleGeminiHost,
  isTypeSafeJevModel,
  isVercelAiGatewayUrl,
  isVercelTokenPassProvider,
  LIMITS,
  type ModelFilter,
  type ModelPreset,
  type ModelPresetId,
  type ModelPricing,
  type ModelReasoning,
  type ModelRef,
  newId,
  OPENROUTER_DECISION_MODELS,
  type Provider,
  type ProviderAddParams,
  type ProviderId,
  type ProviderView,
  type ReasoningEffort,
  RpcError,
  type RunId,
  resolveDecisionsEndpoint,
  type SubscriptionUsage,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { brainFieldsChanged, storeBrainBoundaries } from "../agent/boundary.ts";
import type { PriceTable } from "../agent/prices.ts";
import { effectiveBrainId } from "../bots/brain.ts";
import { isXaiProvider } from "../capabilities/xai.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { type PinnedInit, pinnedFetch } from "../net/egress.ts";
import type { BrainSharesRepo, Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/event-stream.ts";
import type { Vault } from "../vault/index.ts";
import {
  AnthropicConfigError,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
} from "./anthropic.ts";
import {
  type AudioInputCapability,
  codexInputModalities,
  NO_AUDIO_INPUT,
  openRouterInputModalities,
  resolveProviderAudioCapability,
} from "./audio.ts";
import {
  apiBrainId,
  apiProviderIdOf,
  type BrainAccess,
  type BrainAccessStorage,
  brainAccess,
  type ReceivedBrain,
} from "./brain-access.ts";
import {
  brainBudgetOf,
  createBrainSpend,
  type SharedBrainUse,
} from "./brain-spend.ts";
import {
  classifyAddress,
  classifyHost,
  defaultLookup,
  type HostClass,
  type Lookup,
  resolveHost,
} from "./hosts.ts";
import {
  extractCatalogLimits,
  type ModelTokenLimits,
  resolveModelLimits,
} from "./limits.ts";
import { OAuthError } from "./oauth.ts";
import {
  isOpenRouterProvider,
  OpenAiCompatibleProvider,
  ProviderConfigError,
  statusCode,
} from "./openai-compatible.ts";
import { createPool, type PoolMember } from "./pool.ts";
import {
  extractCatalogPricing,
  fallbackPricing,
  isNanoGptUrl,
  publishesPricing,
} from "./pricing.ts";
import {
  catalogReasoning,
  clampEffort,
  codexReasoning,
  fallbackReasoning,
  publishesReasoning,
} from "./reasoning.ts";
import { type ProviderToken, ResponsesProvider } from "./responses.ts";
import {
  codexHeaders,
  createSubscriptions,
  DEFAULT_SUBSCRIPTIONS,
  PRESETS,
  SUBSCRIPTIONS,
  type SubscriptionConfig,
  SubscriptionError,
  subscriptionOf,
} from "./subscription.ts";
import type {
  FetchLike,
  LlmEvent,
  LlmProvider,
  LlmReasoningProtocol,
} from "./types.ts";
import { fetchVercelCredits } from "./vercel-token-pass.ts";
import { defaultFetch, readCappedText } from "./wire.ts";

export interface ProviderServiceOptions {
  storage: Pick<Storage, "providers" | "bots" | "modelPresets"> &
    Partial<
      Pick<
        Storage,
        | "audit"
        | "brainShares"
        | "users"
        | "runtimeSettings"
        | "runtimeSessions"
        | "conversations"
        | "messages"
      >
    >;
  stream?: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "get" | "delete">;
  logger: Logger;
  fetch?: FetchLike;
  lookup?: Lookup;
  now?: () => number;
  testTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  lookupTimeoutMs?: number;
  subscriptions?: SubscriptionConfig;
  prices?: PriceTable;
  external?: { load(ref: string): Promise<string | null> };
  isOwner?: (userId: UserId) => boolean;
  onChange?: () => void;
}
export interface ResolvedProviderModel {
  llm: LlmProvider;
  model: string;
  providerId?: ProviderId;
  temperature?: number;
  thinkingBudget?: number;
  providerName?: string;
  reasoningEffort?: ReasoningEffort;
  audioInput?: AudioInputCapability;
  /** Per-model context window & output limits (live `/models` catalog -> known family -> 32K default). */
  limits?: ModelTokenLimits;
  /** Wire protocol dialect for provider-native reasoning replay. */
  protocol?: LlmReasoningProtocol;
  /** Set when someone else shares this brain: its caps, and the adapter that bills a run. */
  sharedBrain?: SharedBrainUse;
  fallbacks?: () => ResolvedProviderModel[];
}

export const MAX_FALLBACK_MODELS = 2;
export const isFreeModel = (model: string) => model.endsWith(":free");

const KEY_KIND = "provider_api_key";
const MAX_MODELS = 1024;
const MAX_MODELS_CHARS = MAX_MODELS * LIMITS.name;
const MAX_PROVIDERS = 64;
const MAX_PRESETS = 64;
const MAX_LISTED_BRAINS = 32;
const MAX_LISTED = 256;
const MAX_LIST_CHARS = 512 * 1024;
const MIN_KEY_LEN = 16;
const LOOKUP_MS = 5_000;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;
const MAX_ANTHROPIC_PAGES = 5;
const TEST_MS = 15_000;
const REASONING_TTL_MS = 60 * 60 * 1000;
const BAD_MODEL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars in model ids
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (msg: string) => new RpcError(ErrorCode.InvalidParams, msg);
const conflict = (msg: string) => new RpcError(ErrorCode.Conflict, msg);
const errInfo = (code: ErrorInfo["code"], message: string): ErrorInfo => ({
  code,
  message,
});
const scrub = (msg: string, key: string | undefined) =>
  key ? msg.replaceAll(key, "[redacted]") : msg;
const presetView = ({ userId: _o, ...rest }: ModelPreset, mine: boolean) => ({
  ...rest,
  mine,
});
const cleanModelId = (v: unknown) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= LIMITS.name &&
  !BAD_MODEL_RE.test(v)
    ? v
    : null;
const apiBase = (p: Provider) =>
  (
    p.baseUrl ?? (p.kind === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : "")
  ).replace(/\/+$/, "");

const isOpenRouterDecisionHost = (p: Provider): boolean => {
  const base = apiBase(p);
  if (!base) return false;
  try {
    return isComputerUseHost(new URL(base).hostname);
  } catch {
    return false;
  }
};

function assertNotDecisionChatModel(model: string): void {
  if (isDecisionModel(model)) {
    throw invalid(
      "model: Decision models use the Decisions API and belong in the Computer Use brain slot, not a chat bot brain",
    );
  }
}

export function checkModel(
  storage: Pick<Storage, "providers">,
  userId: UserId,
  model: ModelRef,
): void {
  const p = storage.providers.getUsable(userId, model.providerId);
  if (!p) throw notFound();
  if (p.models.length > 0 && !p.models.includes(model.model))
    throw invalid(
      "model: not one of this provider's models; test it to refresh the list",
    );
}

/** {@link checkModel} for a bot's own brain, which may also be one shared with its owner. */
export function checkBotModel(
  storage: BrainAccessStorage,
  userId: UserId,
  model: ModelRef,
): BrainAccess {
  const access = brainAccess(storage, userId, model.providerId);
  if (!access) throw notFound();
  if (!access.share) {
    checkModel(storage, userId, model);
  } else if (!access.models.includes(model.model)) {
    throw invalid("model: not one of the models shared with you");
  }
  return access;
}

export const sharedBrainOnSharedBot = () =>
  invalid(
    "brain: a brain someone shares with you works only on your private bots",
  );

export function checkModelPreset(
  storage: Pick<Storage, "modelPresets">,
  userId: UserId,
  id: ModelPresetId,
): void {
  if (!storage.modelPresets.getUsable(userId, id))
    throw invalid("modelPresetId: no such named model");
}

const authHeaders = (
  p: Provider,
  token: ProviderToken | undefined,
  codex = false,
): Record<string, string> =>
  !token
    ? {}
    : p.kind === "anthropic"
      ? {
          "x-api-key": token.access,
          "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
        }
      : {
          ...(codex && codexHeaders(token)),
          authorization: `Bearer ${token.access}`,
        };

const codexModels = (models: unknown) =>
  Array.isArray(models)
    ? models
        .filter(
          (m): m is { slug: unknown; visibility?: unknown } =>
            typeof m === "object" &&
            m !== null &&
            !["hide", "hidden"].includes(
              String(
                (m as { visibility?: unknown }).visibility ?? "",
              ).toLowerCase(),
            ),
        )
        .map((m) => ({ id: m.slug }))
    : undefined;

function signInError(e: unknown): RpcError {
  if (e instanceof SubscriptionError)
    return e.reason === "not_found"
      ? new RpcError(ErrorCode.NotFound, "not found")
      : new RpcError(
          e.reason === "too_many" ? ErrorCode.RateLimited : ErrorCode.Forbidden,
          e.message,
        );
  if (e instanceof OAuthError)
    return new RpcError(
      ErrorCode.Internal,
      "the provider's sign-in server could not start a sign-in",
    );
  return e instanceof RpcError
    ? e
    : new RpcError(ErrorCode.Internal, "the sign-in failed");
}

const withTimeoutLookup =
  (raw: Lookup, ms: number): Lookup =>
  (host) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("lookup timed out")), ms);
      raw(host).then(
        (a) => {
          clearTimeout(t);
          resolve(a);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });

function parseModelList(
  rawText: string,
  p: Provider,
  token: ProviderToken | undefined,
  codex: boolean,
) {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    return {
      error: errInfo(
        "bad_response",
        "the model list was too large, unreadable, or not JSON",
      ),
    };
  }
  const obj =
    typeof data === "object" && data !== null
      ? (data as {
          data?: unknown;
          models?: unknown;
          has_more?: unknown;
          last_id?: unknown;
        })
      : undefined;
  const list =
    obj && "data" in obj
      ? obj.data
      : codex && obj && "models" in obj
        ? codexModels(obj.models)
        : undefined;
  if (!Array.isArray(list))
    return {
      error: errInfo("bad_response", "the model list had no data array"),
    };
  const models = [
    ...new Set([
      ...list
        .map((m) =>
          cleanModelId(
            typeof m === "object" && m !== null
              ? (m as { id?: unknown }).id
              : undefined,
          ),
        )
        .filter(
          (m): m is string =>
            m !== null &&
            !(token && m.includes(token.access)) &&
            !(token?.id && m.includes(token.id)),
        ),
      ...(isOpenRouterDecisionHost(p) ? OPENROUTER_DECISION_MODELS : []),
    ]),
  ]
    .sort()
    .slice(0, MAX_MODELS);
  let chars = 0;
  const kept = models.filter((m) => {
    chars += m.length;
    return chars <= MAX_MODELS_CHARS;
  });
  const filtered = isVercelTokenPassProvider(p)
    ? filterVercelTokenPassModels(kept, list)
    : kept;
  const parsedReasoning = codex
    ? codexReasoning(obj?.models)
    : p.kind === "openai-compatible"
      ? catalogReasoning(list)
      : undefined;
  const live = publishesReasoning(p)
    ? parsedReasoning
    : parsedReasoning && parsedReasoning.size > 0
      ? parsedReasoning
      : undefined;
  const modalities = codex
    ? codexInputModalities(obj?.models)
    : openRouterInputModalities(list);
  const pricing = codex ? undefined : extractCatalogPricing(list, p);
  const limits = extractCatalogLimits(
    codex && obj && "models" in obj ? obj.models : list,
  );
  const nextCursor =
    p.kind === "anthropic" &&
    obj?.has_more === true &&
    typeof obj.last_id === "string" &&
    obj.last_id.length > 0 &&
    obj.last_id.length <= LIMITS.name &&
    !BAD_MODEL_RE.test(obj.last_id)
      ? obj.last_id
      : undefined;
  return {
    models: filtered,
    rawModels: list,
    ...(live ? { reasoning: live } : {}),
    ...(modalities.size > 0 ? { inputModalities: modalities } : {}),
    ...(pricing && pricing.size > 0 ? { pricing } : {}),
    ...(limits.size > 0 ? { limits } : {}),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export function createProviderService(options: ProviderServiceOptions) {
  const { storage, vault, logger } = options;
  const fetchFn = options.fetch ?? defaultFetch;
  const lookup = withTimeoutLookup(
    options.lookup ?? defaultLookup,
    options.lookupTimeoutMs ?? LOOKUP_MS,
  );
  const now = options.now ?? Date.now;
  const timeoutMs = options.testTimeoutMs ?? TEST_MS;
  const subs = createSubscriptions({
    config: options.subscriptions ?? DEFAULT_SUBSCRIPTIONS,
    storage,
    vault,
    logger,
    fetch: fetchFn,
    now,
  });
  const testing = new Set<UserId>();
  const liveReasoning = new Map<
    ProviderId,
    { at: number; models?: Map<string, ModelReasoning> }
  >();
  const liveModalities = new Map<
    ProviderId,
    { at: number; models?: Map<string, readonly string[]> }
  >();
  const livePricing = new Map<
    ProviderId,
    { at: number; models?: Map<string, ModelPricing> }
  >();
  const liveLimits = new Map<
    ProviderId,
    { at: number; models?: Map<string, ModelTokenLimits> }
  >();
  const liveModalitiesFor = (
    providerId: ProviderId,
  ): ReadonlyMap<string, readonly string[]> | undefined => {
    const entry = liveModalities.get(providerId);
    if (!entry?.models) return undefined;
    return now() - entry.at < REASONING_TTL_MS ? entry.models : undefined;
  };
  const refreshing = new Map<ProviderId, Promise<void>>();
  const redactions = new Map<string, () => void>();
  const redacted = new Map<string, string>();
  const slot = (u: UserId, ref: string) => `${u}\u0000${ref}`;

  const isOwner =
    options.isOwner ??
    ((u: UserId) => {
      const user = storage.users?.get(u);
      return user?.role === "owner" && !user.disabled;
    });
  const ownerOnly = (u: UserId) => {
    if (!isOwner(u))
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner can do that with providers",
      );
  };
  const spend = storage.brainShares
    ? createBrainSpend({
        storage: { ...storage, brainShares: storage.brainShares },
        logger,
        now,
        refreshPricing: (p) => refreshReasoning(p),
        pricingOf: (p, model) => pricingFor(p, model),
      })
    : undefined;
  const privateOk = (p: Provider) =>
    p.privateHost === true && isOwner(p.userId) === true;

  const view = (
    p: Provider,
    u: UserId,
    reasoning?: ProviderView["reasoning"],
    pricing?: ProviderView["pricing"],
  ): ProviderView => {
    const { secretRef, userId: owner, ...rest } = p;
    const out: ProviderView = {
      ...rest,
      mine: owner === u,
      hasKey: secretRef !== undefined,
    };
    if (reasoning) out.reasoning = reasoning;
    if (pricing) out.pricing = pricing;
    if (storage.runtimeSettings?.allowSwarm(`api:${p.id}`))
      out.allowSwarm = true;
    return out;
  };

  // Re-check host classification and pin resolved IP on every outbound request (DNS rebinding/SSRF defense).
  const hasHttpProxy = Boolean(
    process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy,
  );
  const severity: Record<HostClass, number> = {
    public: 0,
    proxy: 1,
    private: 2,
    forbidden: 3,
  };
  const guardedFetch =
    (p: Provider): FetchLike =>
    async (url, init) => {
      const target = String(url);
      const addresses = await resolveHost(new URL(target).hostname, lookup);
      if (!addresses) throw new Error("the provider's address is not allowed");
      let cls: HostClass = "public";
      for (const addr of addresses) {
        const c = classifyAddress(addr);
        if (severity[c] > severity[cls]) cls = c;
      }
      if (
        cls === "forbidden" ||
        (cls === "private" && !privateOk(p)) ||
        (cls === "proxy" && !isOwner(p.userId))
      )
        throw new Error("the provider's address is not allowed");
      if (options.fetch || hasHttpProxy) return fetchFn(url, init);
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        method !== "GET" &&
        method !== "POST" &&
        method !== "PATCH" &&
        method !== "DELETE"
      ) {
        return fetchFn(url, init);
      }
      const rawBody = init?.body;
      const body =
        typeof rawBody === "string"
          ? rawBody
          : rawBody instanceof Uint8Array
            ? new Uint8Array(rawBody)
            : rawBody instanceof ArrayBuffer
              ? new Uint8Array(rawBody)
              : undefined;
      if (rawBody !== undefined && body === undefined) {
        return fetchFn(url, init);
      }
      const headers = init?.headers
        ? Object.fromEntries(new Headers(init.headers))
        : {};
      const res = await pinnedFetch(
        target,
        {
          method: method as PinnedInit["method"],
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: "manual",
          signal: init?.signal ?? new AbortController().signal,
        },
        addresses,
      );
      if (res.status >= 300 && res.status < 400 && init?.redirect === "error") {
        await res.body?.cancel().catch(() => {});
        throw new Error("provider redirect refused");
      }
      return res;
    };

  function adapter(
    p: Provider,
    apiKey: string | undefined,
    idleTimeoutMs: number | undefined = options.streamIdleTimeoutMs,
  ): LlmProvider {
    const idle = idleTimeoutMs !== undefined ? { idleTimeoutMs } : {};
    if (p.auth === "oauth") {
      const name = subscriptionOf(p);
      const baseUrl = subs.inferenceBaseUrl(p);
      if (!name || !baseUrl || subs.availability(name) !== "available")
        throw invalid("this subscription is not available on this Hub");
      return new ResponsesProvider({
        baseUrl,
        token: subs.tokenSource(p),
        fetch: guardedFetch(p),
        ...idle,
        logger,
        ...(name === "openai" && {
          headers: codexHeaders,
          defaultInstructions: "You are a helpful assistant.",
        }),
      });
    }
    if (p.kind === "anthropic") {
      if (!apiKey) throw invalid("apiKey: required");
      return new AnthropicProvider({
        baseUrl: p.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
        apiKey,
        fetch: guardedFetch(p),
        ...idle,
      });
    }
    if (!p.baseUrl) throw invalid("baseUrl: required");
    return new OpenAiCompatibleProvider({
      baseUrl: p.baseUrl,
      apiKey,
      isOpenRouter: isOpenRouterProvider(p, apiKey),
      fetch: guardedFetch(p),
      ...idle,
    });
  }

  function validateConfig(p: Provider, key: string | undefined): void {
    try {
      adapter(p, key);
    } catch (e) {
      if (e instanceof ProviderConfigError || e instanceof AnthropicConfigError)
        throw invalid(e.message);
      throw e;
    }
  }

  async function checkHost(
    baseUrl: string,
    allow: { owner: boolean; private: boolean },
  ) {
    const cls = await classifyHost(new URL(baseUrl).hostname, lookup);
    if (cls === "forbidden")
      throw invalid(
        "baseUrl: that address can't be a provider (link-local, metadata, or it doesn't resolve)",
      );
    if ((cls === "private" || cls === "proxy") && !allow.owner)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "baseUrl: only the Hub's owner may use that address",
        { reason: "owner_only" },
      );
    if (cls === "private" && !allow.private)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "baseUrl: on a private network; confirm it is your own server to allow it",
        { reason: "private_host" },
      );
    return cls;
  }

  function keyOf(p: Provider): string | undefined {
    if (!p.secretRef || p.auth === "oauth") return undefined;
    const key = vault.get(p.userId, p.secretRef) ?? undefined;
    const at = slot(p.userId, p.secretRef);
    if (key && redacted.get(at) !== key) {
      const release = logger.addSecret(key);
      redactions.get(at)?.();
      redactions.set(at, release);
      redacted.set(at, key);
    }
    return key;
  }

  function storeKey(u: UserId, apiKey: string): string {
    if (apiKey.length < MIN_KEY_LEN || /\s/.test(apiKey))
      throw invalid(
        `apiKey: at least ${MIN_KEY_LEN} characters and no spaces; leave it out for a server that needs no key`,
      );
    const release = logger.addSecret(apiKey);
    try {
      const ref = vault.put(u, KEY_KIND, apiKey);
      redactions.set(slot(u, ref), release);
      redacted.set(slot(u, ref), apiKey);
      return ref;
    } catch (e) {
      release();
      throw e;
    }
  }

  function dropKey(u: UserId, ref: string) {
    vault.delete(u, ref);
    const at = slot(u, ref);
    redactions.get(at)?.();
    redactions.delete(at);
    redacted.delete(at);
  }

  const endpoint = (row: Provider): Provider => {
    const fixed = row.auth === "oauth" ? subs.inferenceBaseUrl(row) : null;
    return fixed ? { ...row, baseUrl: fixed } : row;
  };
  const reasoningFor = (
    p: Provider,
    model: string,
  ): ModelReasoning | undefined =>
    liveReasoning.get(p.id)?.models
      ? liveReasoning.get(p.id)?.models?.get(model)
      : fallbackReasoning(endpoint(p), model);
  const reasoningView = (p: Provider): ProviderView["reasoning"] => {
    const out: Record<string, ModelReasoning> = Object.create(null);
    for (const m of p.models) {
      const r = reasoningFor(p, m);
      if (r) out[m] = r;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const pricingFor = (p: Provider, model: string): ModelPricing | undefined => {
    const ep = endpoint(p);
    return (
      livePricing.get(p.id)?.models?.get(model) ??
      fallbackPricing(ep, model, options.prices)
    );
  };
  const limitsFor = (p: Provider, model: string): ModelTokenLimits =>
    resolveModelLimits(model, liveLimits.get(p.id)?.models?.get(model));
  const protocolOf = (p: Provider): LlmReasoningProtocol =>
    p.kind === "anthropic"
      ? "anthropic"
      : p.auth === "oauth" && subscriptionOf(p) === "openai"
        ? "responses"
        : "chat";
  const pricingView = (p: Provider): ProviderView["pricing"] => {
    const out: Record<string, ModelPricing> = Object.create(null);
    for (const m of p.models) {
      const pr = pricingFor(p, m);
      if (pr) out[m] = pr;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  async function tokenFor(p: Provider): Promise<ProviderToken | undefined> {
    if (p.auth === "oauth") {
      adapter(p, undefined);
      return subs.tokenSource(p)({ fresh: false });
    }
    const key = keyOf(p);
    return key !== undefined ? { access: key } : undefined;
  }

  async function sendJson(
    p: Provider,
    url: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response | ErrorInfo> {
    try {
      const res = await guardedFetch(p)(url, {
        ...init,
        redirect: "error",
        signal,
      });
      if (res.ok) return res;
      void res.body?.cancel().catch(() => {});
      return errInfo(
        statusCode(res.status),
        `the provider answered HTTP ${res.status}`,
      );
    } catch {
      return signal.aborted
        ? errInfo("timeout", "the provider did not answer in time")
        : errInfo("unreachable", "the provider could not be reached");
    }
  }

  async function listModels(
    p: Provider,
    token: ProviderToken | undefined,
    signal: AbortSignal,
  ) {
    const codex = p.auth === "oauth" && subscriptionOf(p) === "openai";
    const fetchPage = async (afterId?: string) => {
      const query =
        p.kind === "anthropic"
          ? afterId
            ? `?limit=1000&after_id=${encodeURIComponent(afterId)}`
            : "?limit=1000"
          : codex
            ? "?client_version=99.0.0"
            : isNanoGptUrl(p.baseUrl)
              ? "?detailed=true"
              : "";
      const res = await sendJson(
        p,
        `${apiBase(p)}/models${query}`,
        {
          method: "GET",
          headers: {
            accept: "application/json",
            ...authHeaders(p, token, codex),
          },
        },
        signal,
      );
      if (!(res instanceof Response)) return { error: res };
      try {
        return parseModelList(
          await readCappedText(res, MAX_MODELS_BYTES),
          p,
          token,
          codex,
        );
      } catch {
        return {
          error: errInfo(
            "bad_response",
            "the model list was too large, unreadable, or not JSON",
          ),
        };
      }
    };

    const first = await fetchPage();
    if ("error" in first || !first.nextCursor) return first;

    const merged = new Set<string>(first.models);
    const seenCursors = new Set<string>();
    let cursor: string | undefined = first.nextCursor;
    for (
      let page = 1;
      cursor &&
      page < MAX_ANTHROPIC_PAGES &&
      merged.size < MAX_MODELS &&
      !seenCursors.has(cursor);
      page++
    ) {
      seenCursors.add(cursor);
      const next = await fetchPage(cursor);
      if ("error" in next) break;
      for (const m of next.models) merged.add(m);
      cursor = next.nextCursor;
    }
    const sorted = [...merged].sort().slice(0, MAX_MODELS);
    let chars = 0;
    const kept = sorted.filter((m) => {
      chars += m.length;
      return chars <= MAX_MODELS_CHARS;
    });
    return {
      models: kept,
      ...(first.reasoning ? { reasoning: first.reasoning } : {}),
      ...(first.inputModalities
        ? { inputModalities: first.inputModalities }
        : {}),
      ...(first.pricing ? { pricing: first.pricing } : {}),
      ...(first.limits ? { limits: first.limits } : {}),
    };
  }

  function modelsChanged(
    current: readonly string[],
    next: readonly string[],
  ): boolean {
    return (
      current.length !== next.length || next.some((m, i) => current[i] !== m)
    );
  }

  const ERROR_BACKOFF_MS = 30_000;
  async function refreshReasoningImpl(
    row: Provider,
    allowEmptyModels: boolean,
  ): Promise<void> {
    const p = endpoint(row);
    const canRefreshModels = p.kind === "anthropic";
    const wantsReasoning = publishesReasoning(p);
    const wantsPricing = publishesPricing(p);
    if (
      !p.enabled ||
      (!allowEmptyModels && p.models.length === 0) ||
      (!wantsReasoning && !wantsPricing && !canRefreshModels)
    )
      return;
    const pending = refreshing.get(p.id);
    if (pending) return pending;
    const cached = liveReasoning.get(p.id);
    const cachedPrice = livePricing.get(p.id);
    const reasoningFresh =
      (!wantsReasoning && !canRefreshModels) ||
      (cached !== undefined && now() - cached.at < REASONING_TTL_MS);
    const pricingFresh =
      !wantsPricing ||
      (cachedPrice !== undefined && now() - cachedPrice.at < REASONING_TTL_MS);
    if (reasoningFresh && pricingFresh) return;
    const prevModels = cached?.models;
    const prevPricing = cachedPrice?.models;
    if (wantsReasoning || canRefreshModels) {
      liveReasoning.set(p.id, {
        at: now() - REASONING_TTL_MS + ERROR_BACKOFF_MS,
        ...(prevModels && { models: prevModels }),
      });
    }
    if (wantsPricing) {
      livePricing.set(p.id, {
        at: now() - REASONING_TTL_MS + ERROR_BACKOFF_MS,
        ...(prevPricing && { models: prevPricing }),
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const task = (async () => {
      const listed = await listModels(p, await tokenFor(p), controller.signal);
      if ("error" in listed) return;
      if (listed.reasoning && listed.reasoning.size > 0) {
        liveReasoning.set(p.id, { at: now(), models: listed.reasoning });
      } else if (wantsReasoning || canRefreshModels) {
        liveReasoning.set(p.id, {
          at: now(),
          ...(prevModels && { models: prevModels }),
        });
      }
      if (listed.pricing && listed.pricing.size > 0) {
        livePricing.set(p.id, { at: now(), models: listed.pricing });
      } else if (wantsPricing) {
        livePricing.set(p.id, {
          at: now(),
          ...(prevPricing && { models: prevPricing }),
        });
      }
      if (listed.inputModalities) {
        liveModalities.set(p.id, { at: now(), models: listed.inputModalities });
      }
      if (listed.limits && listed.limits.size > 0) {
        liveLimits.set(p.id, { at: now(), models: listed.limits });
      }
      if (
        listed.models.length > 0 &&
        modelsChanged(row.models, listed.models)
      ) {
        storage.providers.update(row.userId, row.id, { models: listed.models });
      }
    })()
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        refreshing.delete(p.id);
      });
    refreshing.set(p.id, task);
    return task;
  }

  function refreshReasoning(row: Provider): Promise<void> {
    return refreshReasoningImpl(row, false);
  }

  async function decisionTest(
    p: Provider,
    key: string | undefined,
    model: string,
    signal: AbortSignal,
  ) {
    const started = now();
    const { endpoint, dialect } = resolveDecisionsEndpoint(apiBase(p));
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
      ...(dialect === "google_gemini"
        ? key
          ? { "x-goog-api-key": key }
          : {}
        : {
            ...authHeaders(p, key ? { access: key } : undefined),
            ...(isTypeSafeJevModel(model)
              ? { "TypeSafe-Danger-Zone-Images": "true" }
              : {}),
          }),
    };
    const questions = {
      ping: {
        type: "choice",
        instructions: "Select yes",
        criteria: { yes: "Confirm ok", no: "Decline" },
      },
    };
    const res = await sendJson(
      p,
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(
          dialect === "google_gemini"
            ? { model, input: "Ping check: select yes.", questions }
            : { model, state: "Ping check: select yes.", questions },
        ),
      },
      signal,
    );
    const latencyMs = Math.max(0, Math.round(now() - started));
    if (!(res instanceof Response)) return { ok: false, latencyMs, error: res };
    void res.body?.cancel().catch(() => {});
    return { ok: true, latencyMs };
  }

  async function chatTest(
    p: Provider,
    key: string | undefined,
    model: string,
    signal: AbortSignal,
  ) {
    const started = now();
    let last: LlmEvent | undefined;
    let text = "";
    for await (const ev of adapter(p, key, timeoutMs).stream({
      model,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
      signal,
    })) {
      if (ev.type === "text") text += ev.text;
      if (ev.type === "done" || ev.type === "error") {
        last = ev;
        break;
      }
    }
    const latencyMs = Math.max(0, Math.round(now() - started));
    if (
      last?.type === "done" &&
      last.reason !== "cancelled" &&
      text.trim() !== ""
    )
      return { ok: true, latencyMs };
    return {
      ok: false,
      latencyMs,
      error: errInfo(
        "chat_failed",
        last?.type === "error"
          ? scrub(last.message, key)
          : "the model sent no answer",
      ),
    };
  }

  async function probeChat(
    p: Provider,
    key: string | undefined,
    model: string,
    signal: AbortSignal,
  ) {
    const started = now();
    const res = await sendJson(
      p,
      `${apiBase(p)}/${p.kind === "anthropic" ? "messages" : "chat/completions"}`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...authHeaders(p, key ? { access: key } : undefined),
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: "user", content: "Hi" }],
        }),
      },
      signal,
    );
    const latencyMs = Math.max(0, Math.round(now() - started));
    if (!(res instanceof Response)) return { ok: false, latencyMs, error: res };
    void res.body?.cancel().catch(() => {});
    return { ok: true, latencyMs };
  }

  async function loadExternalKey(ref: string): Promise<string> {
    if (!options.external)
      throw invalid(
        "apiKeyRef: only the Hub's owner can use the Hub's secret store",
      );
    let key: string | null;
    try {
      key = await options.external.load(ref);
    } catch {
      throw invalid("apiKeyRef: the secret store didn't answer");
    }
    if (!key) throw invalid("apiKeyRef: no such secret");
    if (key.length < MIN_KEY_LEN || /\s/.test(key))
      throw invalid(
        `apiKeyRef: that secret isn't an API key (at least ${MIN_KEY_LEN} characters, no spaces)`,
      );
    return key;
  }

  function createRowWithRollback(
    u: UserId,
    draft: Omit<Provider, "userId">,
    onRollback?: () => void,
  ) {
    try {
      const created = storage.providers.create(u, draft);
      options.onChange?.();
      return view(created, u);
    } catch (e) {
      onRollback?.();
      throw e;
    }
  }

  async function addProvider(
    u: UserId,
    params: z.infer<typeof ProviderAddParams>,
  ): Promise<ProviderView> {
    const hubOwner = isOwner(u);
    if (params.apiKeyRef !== undefined) ownerOnly(u);
    if (storage.providers.list(u).length >= MAX_PROVIDERS)
      throw conflict(`at most ${MAX_PROVIDERS} providers per user`);
    const baseUrl =
      params.baseUrl ??
      (params.kind === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : undefined);
    if (!baseUrl) throw invalid("baseUrl: required");
    if (params.apiKeyRef !== undefined && params.apiKey !== undefined)
      throw invalid("apiKeyRef: give apiKey or apiKeyRef, not both");
    const key =
      params.apiKeyRef !== undefined
        ? await loadExternalKey(params.apiKeyRef)
        : params.apiKey;
    if (params.kind === "anthropic" && !key)
      throw invalid("apiKey: an anthropic provider needs a key");
    if (params.tokenPass === true && !isVercelAiGatewayUrl(baseUrl))
      throw invalid("tokenPass: only supported on Vercel AI Gateway");
    const cls = await checkHost(baseUrl, {
      owner: hubOwner,
      private: hubOwner && params.allowPrivateHost === true,
    });
    const draft: Provider = {
      id: newId("provider") as ProviderId,
      userId: u,
      scope: "user",
      kind: params.kind,
      name: params.name,
      baseUrl,
      auth: key ? "api_key" : "none",
      models: [],
      enabled: true,
      createdAt: now(),
      ...(cls === "private" && { privateHost: true }),
      ...(params.tokenPass !== undefined &&
        isVercelAiGatewayUrl(baseUrl) && { tokenPass: params.tokenPass }),
    };
    validateConfig(draft, key);
    const secretRef = params.apiKey
      ? storeKey(u, params.apiKey)
      : params.apiKeyRef;
    return createRowWithRollback(
      u,
      { ...draft, ...(secretRef && { secretRef }) },
      () => {
        if (secretRef) dropKey(u, secretRef);
      },
    );
  }

  async function runProviderTest(
    u: UserId,
    params: { providerId: ProviderId; chatModel?: string | undefined },
  ) {
    const row = storage.providers.get(u, params.providerId);
    if (!row) throw notFound();
    const p = endpoint(row);
    if (testing.has(u)) throw conflict("a provider test is already running");
    testing.add(u);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fail = (code: ErrorInfo["code"], message: string) => ({
      ok: false,
      models: [] as string[],
      error: errInfo(code, message),
    });
    try {
      try {
        await checkHost(apiBase(p), {
          owner: isOwner(p.userId) === true,
          private: privateOk(p),
        });
      } catch {
        return fail("bad_address", "the provider's address is not allowed");
      }
      let token: ProviderToken | undefined;
      try {
        token = await tokenFor(p);
      } catch {
        return fail(
          "signed_out",
          "the subscription is signed out or turned off; sign in again",
        );
      }
      const checkVercelCredits =
        isVercelAiGatewayUrl(p.baseUrl) && p.auth !== "oauth" && token?.access
          ? fetchVercelCredits(
              apiBase(p),
              token.access,
              guardedFetch(p),
              controller.signal,
            ).catch(() => null)
          : Promise.resolve(null);
      const [listed, credits] = await Promise.all([
        listModels(p, token, controller.signal),
        checkVercelCredits,
      ]);
      if ("error" in listed)
        return p.auth === "oauth" && listed.error.code === "bad_key"
          ? fail(
              "subscription_refused",
              "the provider refused this subscription; add an API-key provider for it instead",
            )
          : { ok: false, models: [], error: listed.error };
      const rawCatalog = "rawModels" in listed ? listed.rawModels : undefined;
      let autoDetectedTokenPass =
        credits?.hasTokenPass === true && p.tokenPass === undefined;
      let effectiveProvider: Provider = autoDetectedTokenPass
        ? { ...p, tokenPass: true }
        : p;
      let resolvedModels = autoDetectedTokenPass
        ? filterVercelTokenPassModels(listed.models, rawCatalog)
        : listed.models;
      const chatty = resolvedModels.filter(
        (m) => isChatModel(m) && !isDecisionModel(m),
      );
      const curated = curatedChatModels(chatty);
      const probeModel =
        chatty.find(isFreeModel) ??
        curated[0] ??
        chatty[0] ??
        resolvedModels[0];
      let probe =
        !params.chatModel && p.auth !== "oauth" && token && probeModel
          ? await probeChat(
              effectiveProvider,
              token.access,
              probeModel,
              controller.signal,
            )
          : undefined;
      // Token Pass-scoped API keys return HTTP 403 on /v1/credits and on non-featured models.
      // If an unset Vercel key fails the initial non-featured probe with bad_key (403), retry
      // once against a Token Pass featured model to auto-detect Token Pass-scoped keys cleanly.
      if (
        !autoDetectedTokenPass &&
        isVercelAiGatewayUrl(p.baseUrl) &&
        p.auth !== "oauth" &&
        p.tokenPass === undefined &&
        credits === null &&
        probe?.error?.code === "bad_key" &&
        token
      ) {
        const tpModels = filterVercelTokenPassModels(listed.models, rawCatalog);
        const tpProbeModel = tpModels.find((m) => m !== probeModel);
        if (tpProbeModel) {
          const tpProvider: Provider = { ...p, tokenPass: true };
          const tpProbe = await probeChat(
            tpProvider,
            token.access,
            tpProbeModel,
            controller.signal,
          );
          if (!tpProbe.error) {
            autoDetectedTokenPass = true;
            effectiveProvider = tpProvider;
            resolvedModels = tpModels;
            probe = tpProbe;
          }
        }
      }
      // When /v1/credits already proved the key valid and confirmed Token Pass is exhausted
      // (remaining === 0), an HTTP 403 on probeChat is monthly quota exhaustion, not a bad key.
      const probeQuotaExhausted =
        credits?.hasTokenPass === true &&
        credits.remainingUsd === 0 &&
        probe?.error?.code === "bad_key";
      if (
        probe?.error &&
        !probeQuotaExhausted &&
        ["bad_key", "timeout", "unreachable"].includes(probe.error.code)
      )
        return { ok: false, models: [], error: probe.error };
      if (p.userId === u) {
        storage.providers.initializeModelFilter(u, p.id, resolvedModels);
        const currentFilter = storage.providers.get(u, p.id)?.modelFilter;
        const resetFilterForTokenPass =
          autoDetectedTokenPass && currentFilter?.mode === "only";
        storage.providers.update(u, p.id, {
          models: resolvedModels,
          ...(autoDetectedTokenPass ? { tokenPass: true } : {}),
          ...(resetFilterForTokenPass
            ? { modelFilter: { mode: "all_except", ids: [] } }
            : {}),
        });
      }
      if (listed.reasoning) {
        liveReasoning.set(p.id, { at: now(), models: listed.reasoning });
      } else if (p.kind === "anthropic") {
        liveReasoning.set(p.id, { at: now() });
      }
      if (listed.inputModalities) {
        liveModalities.set(p.id, { at: now(), models: listed.inputModalities });
      }
      if (listed.limits && listed.limits.size > 0) {
        liveLimits.set(p.id, { at: now(), models: listed.limits });
      } else {
        liveLimits.delete(p.id);
      }
      if (
        !autoDetectedTokenPass &&
        listed.pricing &&
        listed.pricing.size > 0 &&
        publishesPricing(effectiveProvider)
      ) {
        livePricing.set(p.id, { at: now(), models: listed.pricing });
      } else if (publishesPricing(effectiveProvider)) {
        livePricing.set(p.id, { at: now() });
      } else {
        livePricing.delete(p.id);
      }
      if (autoDetectedTokenPass) {
        options.onChange?.();
      }
      const reasoning = reasoningView({
        ...effectiveProvider,
        models: resolvedModels,
      });
      const pricing = pricingView({
        ...effectiveProvider,
        models: resolvedModels,
      });
      const chat = params.chatModel
        ? isDecisionModel(params.chatModel)
          ? await decisionTest(
              effectiveProvider,
              token?.access,
              params.chatModel,
              controller.signal,
            )
          : await chatTest(
              effectiveProvider,
              token?.access,
              params.chatModel,
              controller.signal,
            )
        : undefined;
      const tried = chat ?? (probe?.error ? probe : undefined);
      return {
        ok: true,
        models: resolvedModels,
        modelFilter: storage.providers.get(u, p.id)?.modelFilter,
        ...(effectiveProvider.tokenPass !== undefined && {
          tokenPass: effectiveProvider.tokenPass,
        }),
        ...(reasoning && { reasoning }),
        ...(pricing && { pricing }),
        ...(tried && { chat: tried }),
      };
    } finally {
      clearTimeout(timer);
      testing.delete(u);
    }
  }

  function openAdapter(
    u: UserId,
    ref: ModelRef,
    requester: UserId,
    botId: BotId | undefined,
    label: string,
  ) {
    const access = brainAccess(storage, u, ref.providerId);
    const p = access?.provider;
    if (p?.kind !== "openai-compatible" && p?.kind !== "anthropic") return null;
    const shared = access?.share !== undefined;
    // A lent brain answers only the person it was lent to, never the users of their bot.
    if (
      shared &&
      (!spend || requester !== u || !access.models.includes(ref.model))
    ) {
      return null;
    }
    try {
      const base = adapter(p, keyOf(p));
      const metered = (runId?: RunId): LlmProvider =>
        shared && spend
          ? spend.meter(base, { userId: u, providerId: p.id, botId, runId })
          : base;
      if (p.auth === "oauth" && storage.audit) {
        const ts = now();
        const id = storage.audit.open({
          userId: requester,
          ts,
          kind: "provider.subscription",
          ...(botId && { botId }),
          detail: {
            providerId: p.id,
            subscription: p.subscription ?? null,
            ownerUserId: p.userId,
            shared: p.userId !== requester,
          },
        });
        storage.audit.close(requester, id, { status: "used", closedAt: ts });
      }
      return {
        p,
        llm: metered(),
        ...(shared && spend
          ? {
              shared: {
                check: () => spend.check(u, p.id, ref.model),
                llmFor: metered,
              },
            }
          : {}),
      };
    } catch (e) {
      logger.warn(label, {
        providerId: p.id,
        error: e instanceof Error ? e.name : typeof e,
      });
      return null;
    }
  }

  function presetFields(params: {
    name?: string | undefined;
    providerId?: ProviderId | undefined;
    model?: string | undefined;
    temperature?: number | undefined;
    thinkingBudget?: number | undefined;
    shared?: boolean | undefined;
  }) {
    return {
      ...(params.name !== undefined && { name: params.name }),
      ...(params.providerId !== undefined && { providerId: params.providerId }),
      ...(params.model !== undefined && { model: params.model }),
      ...(params.temperature !== undefined && {
        temperature: params.temperature,
      }),
      ...(params.thinkingBudget !== undefined && {
        thinkingBudget: params.thinkingBudget,
      }),
      ...(params.shared !== undefined && {
        scope: params.shared ? ("hub" as const) : ("user" as const),
      }),
    };
  }

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "provider.list": async (conn) => {
      const u = conn.identity.userId;
      const own = storage.providers.list(u);
      await Promise.all(own.map(refreshReasoning));
      const latest = storage.providers.list(u);
      const providers: ProviderView[] = [];
      for (
        let i = 0, chars = 0;
        i < latest.length && providers.length < MAX_LISTED;
        i++
      ) {
        const p = latest[i] as Provider;
        const v = view(p, u, reasoningView(p), pricingView(p));
        chars += JSON.stringify(v).length;
        if (chars > MAX_LIST_CHARS) break;
        providers.push(v);
      }
      return { providers };
    },
    "reasoning.default.get": () => ({
      effort: storage.providers.getReasoningDefault(),
    }),
    "reasoning.default.set": (conn, { effort }) => {
      ownerOnly(conn.identity.userId);
      storage.providers.setReasoningDefault(effort);
      return { effort };
    },
    "provider.add": async (conn, params) => ({
      provider: await addProvider(conn.identity.userId, params),
    }),
    "provider.update": async (conn, params) => {
      const u = conn.identity.userId;
      const current = storage.providers.get(u, params.providerId);
      if (!current) throw notFound();
      if (current.auth === "oauth" && params.apiKey !== undefined)
        throw invalid(
          "apiKey: a subscription provider signs in; add an API-key provider for a key",
        );
      const isVercel = isVercelAiGatewayUrl(current.baseUrl);
      if (params.tokenPass === true && !isVercel)
        throw invalid("tokenPass: only supported on Vercel AI Gateway");
      let secretRef = current.secretRef;
      if (params.apiKey !== undefined) {
        validateConfig(current, params.apiKey);
        secretRef = storeKey(u, params.apiKey);
      }
      const rekeyed = secretRef !== current.secretRef && secretRef;
      let updated: Provider | null;
      try {
        updated = storage.providers.update(u, params.providerId, {
          ...(params.name !== undefined && { name: params.name }),
          ...(params.modelFilter && { modelFilter: params.modelFilter }),
          ...(params.enabled !== undefined && { enabled: params.enabled }),
          ...(params.tokenPass !== undefined &&
            isVercel && { tokenPass: params.tokenPass }),
          ...(rekeyed && { secretRef: rekeyed, auth: "api_key" as const }),
        });
      } catch (e) {
        if (rekeyed) dropKey(u, rekeyed);
        throw e;
      }
      if (!updated) {
        if (rekeyed) dropKey(u, rekeyed);
        throw notFound();
      }
      if (rekeyed && current.secretRef) dropKey(u, current.secretRef);
      liveReasoning.delete(params.providerId);
      liveModalities.delete(params.providerId);
      liveLimits.delete(params.providerId);
      const tokenPassFlipped =
        isVercel &&
        params.tokenPass !== undefined &&
        (updated.tokenPass === true) !== (current.tokenPass === true);
      if (rekeyed || params.enabled !== undefined || tokenPassFlipped) {
        livePricing.delete(params.providerId);
      }
      if (tokenPassFlipped) {
        const ep = endpoint(updated);
        let refreshed = false;
        if (ep.enabled) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const listed = await listModels(
              ep,
              await tokenFor(ep),
              controller.signal,
            );
            if (!("error" in listed) && listed.models.length > 0) {
              refreshed = true;
              let nextFilter: ModelFilter | undefined;
              if (!params.modelFilter) {
                if (updated.tokenPass === true) {
                  nextFilter = { mode: "all_except", ids: [] };
                } else if (
                  listed.models.length > 30 &&
                  (!updated.modelFilter ||
                    (updated.modelFilter.mode === "all_except" &&
                      updated.modelFilter.ids.length === 0))
                ) {
                  nextFilter = defaultModelFilter(listed.models);
                }
              }
              const synced = storage.providers.update(u, params.providerId, {
                models: listed.models,
                ...(nextFilter ? { modelFilter: nextFilter } : {}),
              });
              if (synced) updated = synced;
              if (listed.reasoning && listed.reasoning.size > 0) {
                liveReasoning.set(ep.id, {
                  at: now(),
                  models: listed.reasoning,
                });
              }
              if (listed.inputModalities) {
                liveModalities.set(ep.id, {
                  at: now(),
                  models: listed.inputModalities,
                });
              }
              if (listed.limits && listed.limits.size > 0) {
                liveLimits.set(ep.id, { at: now(), models: listed.limits });
              }
              if (
                listed.pricing &&
                listed.pricing.size > 0 &&
                publishesPricing(ep)
              ) {
                livePricing.set(ep.id, { at: now(), models: listed.pricing });
              }
            }
          } catch {
            // Fall through to local filtering below.
          } finally {
            clearTimeout(timer);
          }
        }
        if (!refreshed && updated.tokenPass === true) {
          const localFiltered = filterVercelTokenPassModels(updated.models);
          const synced = storage.providers.update(u, params.providerId, {
            ...(localFiltered.length > 0 ? { models: localFiltered } : {}),
            ...(!params.modelFilter
              ? { modelFilter: { mode: "all_except", ids: [] } }
              : {}),
          });
          if (synced) updated = synced;
        }
      }
      options.onChange?.();
      return {
        provider: view(
          updated,
          u,
          reasoningView(updated),
          pricingView(updated),
        ),
      };
    },
    "provider.remove": (conn, params) => {
      const u = conn.identity.userId;
      const current = storage.providers.get(u, params.providerId);
      if (!current) return { removed: false };
      const removed = storage.providers.delete(u, params.providerId);
      if (removed) {
        liveReasoning.delete(params.providerId);
        liveModalities.delete(params.providerId);
        livePricing.delete(params.providerId);
        liveLimits.delete(params.providerId);
        const brainId = apiBrainId(params.providerId);
        storage.runtimeSettings?.deleteBrainSettings(brainId);
        storage.brainShares?.removeForBrain(u, brainId);
        if (current.secretRef) {
          if (current.auth === "oauth") subs.forget(u, current.secretRef);
          else dropKey(u, current.secretRef);
        }
        options.onChange?.();
      }
      return { removed };
    },
    "provider.test": (conn, params) =>
      runProviderTest(conn.identity.userId, params),
    "provider.subscriptions": () => ({
      subscriptions: SUBSCRIPTIONS.map((s) => ({
        subscription: s,
        label: PRESETS[s].label,
        availability: subs.availability(s),
      })),
    }),
    "provider.signIn": async (conn, params) => {
      const u = conn.identity.userId;
      ownerOnly(u);
      if (storage.providers.list(u).length >= MAX_PROVIDERS)
        throw conflict(`at most ${MAX_PROVIDERS} providers per user`);
      try {
        return await subs.begin(u, params.subscription, params.name);
      } catch (e) {
        throw signInError(e);
      }
    },
    "provider.signInPoll": async (conn, params) => {
      const u = conn.identity.userId;
      ownerOnly(u);
      let result: Awaited<ReturnType<typeof subs.poll>>;
      try {
        result = await subs.poll(u, params.signInId);
      } catch (e) {
        throw signInError(e);
      }
      if (result.status === "failed")
        return {
          status: "failed",
          error: {
            code: result.reason,
            message:
              result.reason === "disabled"
                ? "this subscription is turned off on this Hub"
                : "the sign-in could not be finished; try again",
          },
        };
      if (result.status !== "ok") return { status: result.status };
      return {
        status: "ok",
        provider: createRowWithRollback(
          u,
          {
            id: newId("provider") as ProviderId,
            scope: "user",
            kind: "openai-compatible",
            name: result.name,
            baseUrl: PRESETS[result.subscription].inferenceBaseUrl,
            auth: "oauth",
            subscription: result.subscription,
            secretRef: result.secretRef,
            models: [],
            enabled: true,
            createdAt: now(),
          },
          () => subs.forget(u, result.secretRef),
        ),
      };
    },
    "modelPreset.list": (conn) => {
      const u = conn.identity.userId;
      const own = new Set(storage.modelPresets.list(u).map((p) => p.id));
      return {
        modelPresets: storage.modelPresets
          .listUsable(u, MAX_PRESETS * 2)
          .map((p) => presetView(p, own.has(p.id))),
      };
    },
    "modelPreset.add": (conn, params) => {
      const u = conn.identity.userId;
      if (storage.modelPresets.list(u).length >= MAX_PRESETS)
        throw conflict(`at most ${MAX_PRESETS} named models per user`);
      if (params.shared && !isOwner(u))
        throw invalid("shared: only the Hub's owner can share a named model");
      checkModel(storage, u, {
        providerId: params.providerId,
        model: params.model,
      });
      if (params.shared === true) {
        const provider = storage.providers.getUsable(u, params.providerId);
        const risky = classifyProviderTosRisk(
          provider ?? undefined,
          "preset",
          params.name,
        );
        if (risky && params.acknowledgeTosBanRisk !== true) {
          const data: TosBanRiskErrorData = {
            code: TOS_BAN_RISK_ERROR_CODE,
            trigger: "update_preset",
            botName: params.name,
            sharedUserCount: 1,
            riskyBrains: [risky],
          };
          throw new RpcError(
            ErrorCode.Conflict,
            formatTosBanRiskMessage(data),
            data,
          );
        }
      }
      const created = storage.modelPresets.create(u, {
        id: newId("modelPreset") as ModelPresetId,
        ...presetFields(params),
        name: params.name,
        providerId: params.providerId,
        model: params.model,
        scope: params.shared ? "hub" : "user",
        createdAt: now(),
      });
      return { modelPreset: presetView(created, true) };
    },
    "modelPreset.update": (conn, params) => {
      const u = conn.identity.userId;
      const current = storage.modelPresets.get(u, params.modelPresetId);
      if (!current) throw notFound();
      if (params.shared === true && !isOwner(u))
        throw invalid("shared: only the Hub's owner can share a named model");
      const nextProviderId = params.providerId ?? current.providerId;
      if (params.providerId !== undefined || params.model !== undefined)
        checkModel(storage, u, {
          providerId: nextProviderId,
          model: params.model ?? current.model,
        });
      const sharedBots = storage.bots
        .list(u)
        .filter(
          (b) => b.modelPresetId === params.modelPresetId && isBotShared(b),
        );
      const wasShared = current.scope === "hub" || sharedBots.length > 0;
      const nextShared =
        (params.shared ?? current.scope === "hub") || sharedBots.length > 0;
      if (nextShared) {
        const beforeProvider = storage.providers.getUsable(
          u,
          current.providerId,
        );
        const afterProvider = storage.providers.getUsable(u, nextProviderId);
        const beforeRisk = classifyProviderTosRisk(
          beforeProvider ?? undefined,
          "preset",
          current.name,
        );
        const afterRisk = classifyProviderTosRisk(
          afterProvider ?? undefined,
          "preset",
          params.name ?? current.name,
        );
        const becameShared = !wasShared && nextShared;
        const becameRisky =
          afterRisk !== null && beforeRisk?.brainId !== afterRisk.brainId;
        if (
          afterRisk &&
          (becameShared || becameRisky) &&
          params.acknowledgeTosBanRisk !== true
        ) {
          const sharedUsers = new Set<string>();
          for (const b of sharedBots) {
            for (const id of b.sharedWith ?? []) sharedUsers.add(id);
          }
          const data: TosBanRiskErrorData = {
            code: TOS_BAN_RISK_ERROR_CODE,
            trigger: "update_preset",
            botName: params.name ?? current.name,
            sharedUserCount: Math.max(sharedUsers.size, 1),
            riskyBrains: [afterRisk],
          };
          throw new RpcError(
            ErrorCode.Conflict,
            formatTosBanRiskMessage(data),
            data,
          );
        }
      }
      const updated = storage.modelPresets.update(
        u,
        params.modelPresetId,
        presetFields(params),
      );
      if (!updated) throw notFound();
      return { modelPreset: presetView(updated, true) };
    },
    "modelPreset.remove": (conn, params) => ({
      removed: storage.modelPresets.get(
        conn.identity.userId,
        params.modelPresetId,
      )
        ? storage.modelPresets.delete(
            conn.identity.userId,
            params.modelPresetId,
          )
        : false,
    }),
    "bot.setModel": (conn, params) => {
      const u = conn.identity.userId;
      const model = params.model as ModelRef;
      assertNotDecisionChatModel(model.model);
      const access = checkBotModel(storage, u, model);
      const current = storage.bots.get(u, params.botId as BotId);
      if (!current || current.archivedAt !== undefined) throw notFound();
      if (access.share && isBotShared(current)) throw sharedBrainOnSharedBot();
      const transition = evaluateBotTosSharingTransition(
        current,
        {
          ...current,
          brain: undefined,
          model,
          modelPresetId: undefined,
        },
        {
          providers: storage.providers.listUsable(u),
          modelPresets: storage.modelPresets.listUsable(u, 256),
        },
      );
      if (transition && params.acknowledgeTosBanRisk !== true) {
        const data: TosBanRiskErrorData = {
          code: TOS_BAN_RISK_ERROR_CODE,
          trigger: transition.trigger,
          botName: current.name,
          sharedUserCount: transition.sharedUserCount,
          riskyBrains: transition.riskyBrains,
        };
        throw new RpcError(
          ErrorCode.Conflict,
          formatTosBanRiskMessage(data),
          data,
        );
      }
      const bot = storage.bots.update(u, current.id, {
        model,
        modelPresetId: null,
        untrustedModelAck: null,
      });
      if (!bot) throw notFound();
      if (
        effectiveBrainId(storage, u, current) !==
        effectiveBrainId(storage, u, bot)
      )
        storage.runtimeSessions?.dropForBot(current.id);
      const { conversations, messages, modelPresets, runtimeSettings } =
        storage;
      if (
        brainFieldsChanged(current, bot) &&
        options.stream &&
        conversations &&
        messages &&
        modelPresets &&
        runtimeSettings
      ) {
        options.stream.commit((emit) =>
          storeBrainBoundaries({
            storage: {
              bots: storage.bots,
              conversations,
              messages,
              modelPresets,
              runtimeSettings,
            },
            emit,
            userId: u,
            bot,
            at: now(),
          }),
        );
      }
      return { bot };
    },
    "model.trust.list": () => ({ trusted: [] }),
    "model.trust.set": () => ({ trusted: [] }),
  };

  function resolveRef(
    u: UserId,
    ref: ModelRef,
    botId?: BotId,
    preset?: ModelPreset,
    requester: UserId = u,
    reasoningOverride?: ReasoningEffort,
  ): ResolvedProviderModel | null {
    const opened = openAdapter(
      u,
      ref,
      requester,
      botId,
      "a provider could not be used",
    );
    if (!opened) return null;
    const { p } = opened;
    void refreshReasoning(p);
    const preferred =
      (botId ? storage.bots.get(u, botId)?.reasoningEffort : undefined) ??
      storage.providers.getReasoningDefault();
    const withEffort = (base: LlmProvider): LlmProvider =>
      !publishesReasoning(endpoint(p)) && !liveReasoning.get(p.id)?.models
        ? base
        : {
            async *stream(req) {
              if (req.disableReasoning) {
                yield* base.stream(req);
                return;
              }
              await refreshReasoning(p);
              const effort = clampEffort(
                reasoningOverride !== undefined
                  ? reasoningOverride
                  : botId
                    ? preferred
                    : (req.reasoningEffort ?? preferred),
                reasoningFor(p, req.model),
                reasoningOverride !== undefined
                  ? { allowUpgrade: false }
                  : undefined,
              );
              const { reasoningEffort: _drop, ...rest } = req;
              yield* base.stream({
                ...rest,
                ...(effort !== undefined && { reasoningEffort: effort }),
              });
            },
          };
    const effort = clampEffort(
      storage.providers.getReasoningDefault(),
      reasoningFor(p, ref.model),
    );
    const { shared } = opened;
    const out: ResolvedProviderModel = {
      llm: withEffort(opened.llm),
      model: ref.model,
      providerId: ref.providerId,
      providerName: p.name,
      limits: limitsFor(p, ref.model),
      protocol: protocolOf(p),
      audioInput: resolveProviderAudioCapability(
        endpoint(p),
        ref.model,
        liveModalitiesFor(p.id),
      ),
    };
    if (shared) {
      out.sharedBrain = {
        check: shared.check,
        llmFor: (runId) => withEffort(shared.llmFor(runId)),
      };
    }
    if (effort !== undefined) out.reasoningEffort = effort;
    if (preset?.temperature !== undefined) out.temperature = preset.temperature;
    if (preset?.thinkingBudget !== undefined)
      out.thinkingBudget = preset.thinkingBudget;
    return out;
  }

  function resolveModel(u: UserId, bot: Bot): ResolvedProviderModel | null {
    const visible = storage.bots.getVisible(u, bot.id);
    if (!visible) return null;
    const payer = visible.userId;
    const preset = visible.modelPresetId
      ? (storage.modelPresets.getUsable(payer, visible.modelPresetId) ??
        undefined)
      : undefined;
    const ref = preset
      ? { providerId: preset.providerId, model: preset.model }
      : visible.model;
    if (!ref) return null;
    const tag = (
      m: ResolvedProviderModel | null,
    ): ResolvedProviderModel | null => {
      if (!m) return null;
      const provider = brainAccess(storage, payer, ref.providerId)?.provider;
      const effort = provider
        ? clampEffort(
            visible.reasoningEffort ?? storage.providers.getReasoningDefault(),
            reasoningFor(provider, m.model),
          )
        : undefined;
      const { reasoningEffort: _drop, ...base } = m;
      return {
        ...base,
        ...(effort !== undefined && { reasoningEffort: effort }),
      };
    };
    const resolved = tag(resolveRef(payer, ref, visible.id, preset, u));
    if (!resolved) return null;
    return {
      ...resolved,
      fallbacks() {
        const access = brainAccess(storage, payer, ref.providerId);
        const listed = access?.share ? access.models : access?.provider.models;
        const cands: { ref: ModelRef; preset?: ModelPreset }[] = [
          ...(listed ?? [])
            .filter(isFreeModel)
            .map((model) => ({ ref: { providerId: ref.providerId, model } })),
          ...storage.modelPresets
            .listUsable(payer)
            .filter((p) => p.providerId === ref.providerId)
            .map((p) => ({
              ref: { providerId: p.providerId, model: p.model },
              preset: p,
            })),
        ];
        const seen = new Set([ref.model]);
        const out: ResolvedProviderModel[] = [];
        for (const c of cands) {
          if (out.length >= MAX_FALLBACK_MODELS) break;
          if (
            seen.has(c.ref.model) ||
            (isFreeModel(ref.model) && !isFreeModel(c.ref.model))
          )
            continue;
          seen.add(c.ref.model);
          const m = tag(resolveRef(payer, c.ref, visible.id, c.preset, u));
          if (m) out.push(m);
        }
        return out;
      },
    };
  }

  function resolveBrainModel(
    u: UserId,
    bot: Bot,
    brain: {
      kind: "api";
      providerId?: ProviderId | undefined;
      model?: string | undefined;
      reasoning?: ReasoningEffort | undefined;
    },
  ): ResolvedProviderModel | null {
    if (!brain.providerId || !brain.model) return null;
    const visible = storage.bots.getVisible(u, bot.id);
    if (!visible) return null;
    // Match wire/security.ts: backup API keys are only resolved for the bot owner's own runs.
    if (visible.userId !== u) return null;
    const payer = visible.userId;
    const access = brainAccess(storage, payer, brain.providerId);
    if (!access?.models.includes(brain.model)) return null;
    const { provider } = access;
    const ref: ModelRef = { providerId: brain.providerId, model: brain.model };
    const resolved = resolveRef(
      payer,
      ref,
      visible.id,
      undefined,
      u,
      brain.reasoning,
    );
    if (!resolved) return null;
    const effort = clampEffort(
      brain.reasoning ?? storage.providers.getReasoningDefault(),
      reasoningFor(provider, resolved.model),
      brain.reasoning !== undefined ? { allowUpgrade: false } : undefined,
    );
    const { reasoningEffort: _drop, ...base } = resolved;
    return {
      ...base,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    };
  }

  function capabilityFetch(provider: Provider): FetchLike {
    const xai = isXaiProvider(provider);
    return async (url, init) => {
      const target = new URL(url);
      if (
        (xai &&
          (target.origin !== "https://api.x.ai" ||
            !target.pathname.startsWith("/v1/"))) ||
        target.username ||
        target.password
      )
        throw new Error("capability credential destination refused");
      const p = storage.providers.getUsable(provider.userId, provider.id);
      if (!p) throw new Error("capability provider unavailable");
      const sendWith = async (key: string | undefined) => {
        const headers = new Headers(init.headers);
        const useGoogleApiKeyHeader =
          isGoogleGeminiHost(target.hostname) &&
          !target.pathname.startsWith("/v1beta/openai/") &&
          target.pathname !== "/v1beta/openai";
        if (key) {
          if (useGoogleApiKeyHeader) {
            headers.set("x-goog-api-key", key);
          } else {
            headers.set("authorization", `Bearer ${key}`);
          }
        }
        return guardedFetch(p)(url, {
          ...init,
          headers: Object.fromEntries(headers),
          redirect: "error",
        });
      };
      if (!xai) {
        if (
          p.kind !== "openai-compatible" ||
          p.auth === "oauth" ||
          !p.baseUrl ||
          target.origin !== new URL(p.baseUrl).origin
        )
          throw new Error("capability provider unavailable");
        const key = keyOf(p);
        if (p.auth === "none" && key)
          throw new Error("a keyless provider must not receive a key");
        if (p.auth === "api_key" && !key)
          throw new Error("the provider needs a key");
        return sendWith(key);
      }
      if (!isXaiProvider(p)) throw new Error("capability provider unavailable");
      const keyFor = async (fresh: boolean) => {
        const key =
          p.auth === "oauth"
            ? (await subs.tokenSource(p)({ fresh })).access
            : keyOf(p);
        if (!key) throw new Error("capability credential unavailable");
        return key;
      };
      const response = await sendWith(await keyFor(false));
      if (response.status !== 401 || p.auth !== "oauth") return response;
      await response.body?.cancel();
      const sendFresh = async () => sendWith(await keyFor(true));
      return sendFresh().catch(() => response);
    };
  }

  const brainModels = (p: Provider, models: readonly string[]) =>
    models.slice(0, 1024).map((m) => {
      const pricing = pricingFor(p, m);
      return {
        id: m,
        reasoning: reasoningFor(p, m)?.levels ?? [],
        ...(pricing ? { pricing } : {}),
      };
    });

  const ownApiProviders = (u: UserId): Provider[] =>
    storage.providers
      .list(u)
      .filter((p) => p.enabled)
      .slice(0, MAX_LISTED_BRAINS);

  const receivedApiBrains = (u: UserId): ReceivedBrain[] =>
    (storage.brainShares?.received(u) ?? [])
      .flatMap((share) => {
        const providerId = apiProviderIdOf(share.brainId);
        const access = providerId && brainAccess(storage, u, providerId);
        return access && access.share?.id === share.id
          ? [{ ...access, share }]
          : [];
      })
      .slice(0, MAX_LISTED_BRAINS);

  const ownBrainView = (p: Provider): BrainView => {
    const id = apiBrainId(p.id);
    const models = brainModels(p, enabledModels(p.models, p.modelFilter));
    const out: BrainView = {
      id,
      ref: { kind: "api", providerId: p.id },
      label: p.name,
      ready: models.length > 0,
      models,
    };
    if (models.length === 0)
      out.reason =
        p.models.length > 0 ? "No model is turned on for it" : "Test it first";
    if (storage.runtimeSettings?.allowSwarm(id)) out.allowSwarm = true;
    return out;
  };

  /** What a recipient sees of a brain: its name, models and their own budget. */
  const sharedBrainView = (
    brainShares: BrainSharesRepo,
    u: UserId,
    { provider: p, models: usable, share }: ReceivedBrain,
  ): BrainView => {
    const budget = brainBudgetOf({ brainShares }, u, share, now());
    const models = brainModels(p, usable);
    const reason =
      models.length === 0
        ? "None of its models is shared with you right now"
        : isBrainBudgetSpent(budget)
          ? "Your spending limit is used up"
          : undefined;
    return {
      id: share.brainId,
      ref: { kind: "api", providerId: p.id },
      label: p.name,
      ready: reason === undefined,
      ...(reason ? { reason } : {}),
      models,
      sharedBy: {
        ownerName:
          storage.users?.get(share.ownerUserId)?.displayName ??
          "Another member",
        budget,
      },
    };
  };

  const formatApiBrains = (u: UserId): BrainView[] => {
    const own = ownApiProviders(u).map(ownBrainView);
    const { brainShares } = storage;
    if (!brainShares) return own;
    return [
      ...own,
      ...receivedApiBrains(u).map((r) => sharedBrainView(brainShares, u, r)),
    ];
  };

  return {
    handler: { client: { methods } },
    cachedApiBrains: formatApiBrains,
    apiBrains: async (u: UserId): Promise<BrainView[]> => {
      await Promise.all(
        [
          ...ownApiProviders(u),
          ...receivedApiBrains(u).map((r) => r.provider),
        ].map(refreshReasoning),
      );
      return formatApiBrains(u);
    },
    addProvider,
    resolveModel,
    resolveRef,
    resolvePool(u: UserId, refs: readonly ModelRef[]) {
      const members: PoolMember[] = [];
      for (const ref of refs) {
        const opened = openAdapter(
          u,
          ref,
          u,
          undefined,
          "a pooled provider could not be used",
        );
        if (opened) members.push({ llm: opened.llm, model: ref.model });
      }
      return members.length === 0
        ? null
        : { llm: createPool(members), models: members.map((m) => m.model) };
    },
    resolveVoice(u: UserId) {
      for (const p of storage.providers.list(u)) {
        if (!p.enabled || p.auth !== "api_key" || !p.baseUrl || !p.secretRef)
          continue;
        const apiKey = options.vault.get(u, p.secretRef);
        if (apiKey)
          return { baseUrl: p.baseUrl, apiKey, fetch: guardedFetch(p) };
      }
      return null;
    },
    capabilityFetch,
    async vercelTokenPassUsage(
      userIds: readonly UserId[],
    ): Promise<SubscriptionUsage | null> {
      const seen = new Set<ProviderId>();
      const targets: Provider[] = [];
      for (const uid of userIds) {
        for (const p of storage.providers.list(uid)) {
          if (
            !p.enabled ||
            p.auth !== "api_key" ||
            !isVercelTokenPassProvider(p) ||
            seen.has(p.id)
          ) {
            continue;
          }
          seen.add(p.id);
          targets.push(p);
          if (targets.length >= 16) break;
        }
        if (targets.length >= 16) break;
      }
      if (targets.length === 0) return null;

      const accounts = await Promise.all(
        targets.map(
          async (p): Promise<SubscriptionUsage["accounts"][number]> => {
            const label = p.name || "Vercel Token Pass";
            const key = keyOf(p);
            if (!key || !p.baseUrl) {
              return { label, windows: [], unavailable: true };
            }
            try {
              const credits = await fetchVercelCredits(
                apiBase(p),
                key,
                guardedFetch(p),
              );
              if (credits.hasTokenPass && credits.windows.length > 0) {
                return { label, windows: credits.windows };
              }
              logger.warn("subscription usage unavailable", {
                subscription: "vercel-token-pass",
                reason: credits.hasTokenPass
                  ? "no_windows"
                  : "no_active_token_pass",
              });
              return { label, windows: [], unavailable: true };
            } catch (err) {
              logger.warn("subscription usage unavailable", {
                subscription: "vercel-token-pass",
                error: err instanceof Error ? err.message : "unknown",
              });
              return { label, windows: [], unavailable: true };
            }
          },
        ),
      );
      return {
        id: "vercel-token-pass",
        checkedAt: now(),
        accounts,
      };
    },
    pricingOf(
      u: UserId,
      providerId: ProviderId,
      model: string,
    ): ModelPricing | undefined {
      const access = brainAccess(storage, u, providerId);
      if (!access) return undefined;
      return pricingFor(access.provider, model);
    },
    resolveBrainModel,
    async resolveAudioInput(
      u: UserId,
      bot: Bot,
      brainOverride?: {
        kind: "api";
        providerId?: ProviderId | undefined;
        model?: string | undefined;
      },
    ): Promise<AudioInputCapability> {
      const visible = storage.bots.getVisible(u, bot.id);
      if (!visible) return NO_AUDIO_INPUT;
      const payer = visible.userId;
      let ref: ModelRef | undefined;
      if (brainOverride) {
        if (!brainOverride.providerId || !brainOverride.model)
          return NO_AUDIO_INPUT;
        if (visible.userId !== u) return NO_AUDIO_INPUT;
        ref = {
          providerId: brainOverride.providerId,
          model: brainOverride.model,
        };
      } else {
        const preset = visible.modelPresetId
          ? (storage.modelPresets.getUsable(payer, visible.modelPresetId) ??
            undefined)
          : undefined;
        ref = preset
          ? { providerId: preset.providerId, model: preset.model }
          : visible.model;
      }
      if (!ref) return NO_AUDIO_INPUT;
      const access = brainAccess(storage, payer, ref.providerId);
      if (!access || (access.share && payer !== u)) return NO_AUDIO_INPUT;
      if (
        (brainOverride || access.share) &&
        !access.models.includes(ref.model)
      ) {
        return NO_AUDIO_INPUT;
      }
      const p = access.provider;
      const ep = endpoint(p);
      if (publishesReasoning(ep) && !liveModalitiesFor(p.id)?.has(ref.model)) {
        await refreshReasoningImpl(p, true);
      }
      return resolveProviderAudioCapability(
        ep,
        ref.model,
        liveModalitiesFor(p.id),
      );
    },
  };
}

export type ProviderService = ReturnType<typeof createProviderService>;
