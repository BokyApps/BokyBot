/**
 * Provider management: providers and credentials are private (D-06).
 * Only the Hub owner manages providers. A chosen bot share authorizes the Hub to run that
 * stored bot on its owner's model; direct provider/proxy resolution remains caller-only.
 * Keys go straight to the vault and never appear in ProviderView or a client response.
 */

import type { ClientToHub } from "@bokybot/protocol";
import {
  type Bot,
  type BotId,
  type BrainView,
  ErrorCode,
  type ErrorInfo,
  enabledModels,
  LIMITS,
  type ModelPreset,
  type ModelPresetId,
  type ModelReasoning,
  type ModelRef,
  newId,
  type Provider,
  type ProviderAddParams,
  type ProviderId,
  type ProviderView,
  type ReasoningEffort,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { brainFieldsChanged, storeBrainBoundaries } from "../agent/boundary.ts";
import { effectiveBrainId } from "../bots/brain.ts";
import { isXaiProvider } from "../capabilities/xai.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/event-stream.ts";
import type { Vault } from "../vault/index.ts";
import {
  AnthropicConfigError,
  type AnthropicOptions,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_VERSION,
} from "./anthropic.ts";
import { classifyHost, defaultLookup, type Lookup } from "./hosts.ts";
import { OAuthError } from "./oauth.ts";
import {
  OpenAiCompatibleProvider,
  ProviderConfigError,
} from "./openai-compatible.ts";
import { createPool, type PoolMember } from "./pool.ts";
import {
  clampEffort,
  codexReasoning,
  fallbackReasoning,
  openRouterReasoning,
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
import type { FetchLike, LlmEvent, LlmProvider } from "./types.ts";

export interface ProviderServiceOptions {
  storage: Pick<Storage, "providers" | "bots" | "modelPresets"> &
    Partial<
      Pick<
        Storage,
        | "audit"
        | "users"
        | "runtimeSettings"
        | "runtimeSessions"
        | "conversations"
        | "messages"
      >
    >;
  /**
   * OB-62: where a brain change's divider goes. Test services and read-only callers may omit
   * it (and the conversation repos); `bot.setModel` then saves the bot without a divider.
   */
  stream?: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "get" | "delete">;
  logger: Logger;
  fetch?: FetchLike;
  lookup?: Lookup;
  now?: () => number;
  /** How long a test may take, per request. Default 15 s. */
  testTimeoutMs?: number;
  /** How long one DNS lookup of a provider's host may take. Default 5 s. */
  lookupTimeoutMs?: number;
  /** Which subscriptions this Hub offers (H-17). Default: none. */
  subscriptions?: SubscriptionConfig;
  /**
   * Secrets kept outside the Hub (H-19): a provider's key may be `apiKeyRef` (`env:NAME`,
   * `bao:path#field`) instead of `apiKey`. Only for the owner (`isOwner`).
   */
  external?: { load(ref: string): Promise<string | null> };
  isOwner?: (userId: UserId) => boolean;
  /**
   * OB-58: called after a provider is added, changed or removed. In API-key mode the
   * harness scan reads its sign-in state from the owner's providers, and caches it.
   */
  onChange?: () => void;
}

/** What a run gets: the adapter, with the key already inside it, and the model name. */
export interface ResolvedProviderModel {
  llm: LlmProvider;
  model: string;
  /**
   * OB-57: the provider the model is on, so a run can record which model answered. A
   * fallback is always on the primary's provider (`withFallbacks`).
   */
  providerId?: ProviderId;
  /** A named model's sampling temperature (DA-02), passed to the provider request. */
  temperature?: number;
  /** A named model's reasoning-token budget, where the provider supports one. */
  thinkingBudget?: number;
  providerName?: string;
  reasoningEffort?: ReasoningEffort;
  /** F2: models to retry on when this one fails before any output, best first. */
  fallbacks?: () => ResolvedProviderModel[];
}

/** F2: the most fallback models a run is offered (the agent loop caps its own use too). */
export const MAX_FALLBACK_MODELS = 2;

/** F2: a model the provider serves without charge, by its `:free` suffix (OpenRouter's). */
export const isFreeModel = (model: string): boolean => model.endsWith(":free");

const KEY_KIND = "provider_api_key";
/**
 * A stored model list is capped by count and total size, and `provider.list` by count and
 * encoded size, so no member's shared providers can push everyone's list past the frame
 * limit (H-16 review M1). The cap sits at the protocol's own maximum (`Provider.models`
 * accepts 1 024 entries of `LIMITS.name` chars) rather than 256, which clipped real
 * providers such as Nous at 422 models (BUG-06); the size cap still bounds a single
 * provider, and `provider.list` still clips the total to `MAX_LIST_CHARS`.
 */
const MAX_MODELS = 1024;
const MAX_MODELS_CHARS = MAX_MODELS * LIMITS.name;
const MAX_PROVIDERS_PER_USER = 64;
/** Named models one user may own, like providers. */
const MAX_PRESETS_PER_USER = 64;
const MAX_LISTED = 256;
const MAX_LIST_CHARS = 512 * 1024;
const MIN_KEY_LENGTH = 16;
const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_MODELS_BYTES = 2 * 1024 * 1024;
/** F1: model ids that can't answer a chat completion, so the probe skips them. */
const NOT_CHAT = /embed|whisper|moderation|tts|transcribe|dall-e/i;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
/** DF-21: how long a provider's live effort levels are kept before they are fetched again. */
const REASONING_TTL_MS = 60 * 60 * 1000;
const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

/**
 * Throws unless `model` names a provider `userId` may use and, once that provider has been
 * tested, one of its listed models (`bot.setModel`, `bot.create`, `bot.update`).
 */
export function checkModel(
  storage: Pick<Storage, "providers">,
  userId: UserId,
  model: ModelRef,
): void {
  const p = storage.providers.getUsable(userId, model.providerId);
  if (!p) throw notFound();
  // A tested provider knows its models; until it is tested, trust the user's choice.
  if (p.models.length > 0 && !p.models.includes(model.model)) {
    throw invalid(
      "model: not one of this provider's models; test it to refresh the list",
    );
  }
}

/**
 * Throws unless `id` names a named model `userId` may use (their own, or one shared with
 * the Hub). Used by `bot.create`/`bot.update` when a bot points at a preset (DA-02).
 */
export function checkModelPreset(
  storage: Pick<Storage, "modelPresets">,
  userId: UserId,
  id: ModelPresetId,
): void {
  if (!storage.modelPresets.getUsable(userId, id)) {
    throw invalid("modelPresetId: no such named model");
  }
}

/** A named model as a client sees it: no owner id, just whether the caller owns it. */
function presetView(p: ModelPreset, mine: boolean) {
  const { userId: _owner, ...rest } = p;
  return { ...rest, mine };
}

/** A model id as the provider listed it, if it is a plain printable name. */
function cleanModelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > LIMITS.name) return null;
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    // C0, DEL, C1, the Unicode line separators and the bidi controls (which can make a
    // name every user sees read as something else): a name is one plain printable line.
    if (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0xfeff
    ) {
      return null;
    }
  }
  return value;
}

export function createProviderService(options: ProviderServiceOptions) {
  const { storage, vault, logger } = options;
  const view = (
    p: Provider,
    userId: UserId,
    reasoning?: ProviderView["reasoning"],
  ): ProviderView => {
    const { secretRef, userId: owner, ...rest } = p;
    const allowSwarm = storage.runtimeSettings?.allowSwarm(`api:${p.id}`);
    return {
      ...rest,
      mine: owner === userId,
      hasKey: secretRef !== undefined,
      ...(reasoning ? { reasoning } : {}),
      ...(allowSwarm ? { allowSwarm: true } : {}),
    };
  };
  // Default: the user's role as stored. Without a user store, nobody is the owner.
  const isOwner =
    options.isOwner ??
    ((userId: UserId) => {
      const u = storage.users?.get(userId);
      return u?.role === "owner" && !u.disabled;
    });
  /**
   * V1: providers are set up once, by the owner, for everyone (SEC-60, decisions.md
   * 2026-10-12; members adding their own is H-70). Checked before any lookup, so a
   * member learns nothing about which providers exist.
   */
  const ownerOnly = (userId: UserId): void => {
    if (!isOwner(userId)) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner manages providers",
      );
    }
  };
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const rawLookup = options.lookup ?? defaultLookup;
  // A resolver that never answers would hold a test slot, or a run, forever.
  const lookup: Lookup = (hostname) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("lookup timed out")),
        options.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS,
      );
      rawLookup(hostname).then(
        (a) => {
          clearTimeout(timer);
          resolve(a);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  const now = options.now ?? Date.now;
  const testTimeoutMs = options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const subs = createSubscriptions({
    config: options.subscriptions ?? DEFAULT_SUBSCRIPTIONS,
    storage,
    vault,
    logger,
    fetch: fetchFn,
    now,
  });
  /** One test at a time per user: each one makes the Hub call out to the internet. */
  const testing = new Set<UserId>();
  /**
   * DF-21: each provider's live effort levels, by model, with when they were last asked
   * for. A failed fetch keeps what was there; a provider with none uses the vendored table.
   */
  const liveReasoning = new Map<
    ProviderId,
    { at: number; models?: Map<string, ModelReasoning> }
  >();
  const refreshingReasoning = new Map<ProviderId, Promise<void>>();
  /**
   * Log redactions this service holds, one per stored key (by owner and ref), so a rotated
   * or removed key stops costing every log line a scan (H-16 review M2). The logger counts
   * holders, so releasing one never unredacts a value someone else registered too.
   */
  const redactions = new Map<string, () => void>();
  /** The value each redaction covers: an OpenBao ref keeps its name when the key rotates. */
  const redacted = new Map<string, string>();
  const slot = (userId: UserId, ref: string) => `${userId}\u0000${ref}`;

  /**
   * Every request a provider makes goes through here: the address rule is checked again
   * for each one, with the owner's own confirmation, so a name that moves to a metadata
   * address, or to a private one nobody confirmed, is not reached (review L3). DNS can
   * still change between this check and the connection: SEC-28.
   */
  function guardedFetch(p: Provider): FetchLike {
    return async (url, init) => {
      const cls = await classifyHost(new URL(String(url)).hostname, lookup);
      if (
        cls === "forbidden" ||
        (cls === "private" && !privateAllowed(p)) ||
        (cls === "proxy" && !isOwner(p.userId))
      ) {
        throw new Error("the provider's address is not allowed");
      }
      return fetchFn(url, init);
    };
  }

  /**
   * A private-network address is the owner's call alone (H-11 review MEDIUM 1, T5.10): a
   * member's row can't reach the Hub's loopback or LAN, whatever it says. The fake-IP proxy
   * range is the owner's alone too (BUG-03, decisions.md 2026-10-12): in V1 only the owner
   * manages providers, so a member never reaches it either.
   */
  const privateAllowed = (p: Provider) =>
    p.privateHost === true && isOwner(p.userId) === true;

  /** The adapter for a provider row with its key, or why it can't be built. */
  function adapter(p: Provider, apiKey: string | undefined): LlmProvider {
    if (p.auth === "oauth") {
      const name = subscriptionOf(p);
      const baseUrl = subs.inferenceBaseUrl(p);
      if (!name || !baseUrl || subs.availability(name) !== "available") {
        throw invalid("this subscription is not available on this Hub");
      }
      return new ResponsesProvider({
        // The subscription's own endpoint, never the row's: the token goes nowhere else.
        baseUrl,
        token: subs.tokenSource(p),
        fetch: guardedFetch(p),
        idleTimeoutMs: testTimeoutMs,
        logger,
        ...(name === "openai"
          ? {
              headers: codexHeaders,
              defaultInstructions: "You are a helpful assistant.",
            }
          : {}),
      });
    }
    if (p.kind === "anthropic") {
      if (apiKey === undefined || apiKey === "") {
        throw invalid("apiKey: required");
      }
      return new AnthropicProvider({
        baseUrl: p.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
        apiKey,
        fetch: guardedFetch(p),
        idleTimeoutMs: testTimeoutMs,
      } satisfies AnthropicOptions);
    }
    if (!p.baseUrl) throw invalid("baseUrl: required");
    return new OpenAiCompatibleProvider({
      baseUrl: p.baseUrl,
      apiKey,
      fetch: guardedFetch(p),
      idleTimeoutMs: testTimeoutMs,
    });
  }

  /**
   * The base URL's host passes the address rule (decisions.md, 2026-10-08): forbidden
   * addresses are always refused, a private one only with the owner's confirmation, and the
   * fake-IP proxy range only for the owner (BUG-03, decisions.md 2026-10-12).
   */
  async function checkHost(
    baseUrl: string,
    allow: { owner: boolean; private: boolean },
  ): Promise<"public" | "private" | "proxy"> {
    const host = new URL(baseUrl).hostname;
    const cls = await classifyHost(host, lookup);
    if (cls === "forbidden") {
      throw invalid(
        "baseUrl: that address can't be a provider (link-local, metadata, or it doesn't resolve)",
      );
    }
    // Only the owner reaches a private or proxy address (decisions.md, 2026-10-12): a
    // member's provider never does, whatever the request says. The reason is the UI's, and
    // it never names the address.
    if ((cls === "private" || cls === "proxy") && !allow.owner) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "baseUrl: only the Hub's owner may use that address",
        { reason: "owner_only" },
      );
    }
    if (cls === "private" && !allow.private) {
      // The reason lets the UI tell the person to tick "on my own network", not the
      // generic "The Hub didn't accept that" (BUG-03). The message never names the address.
      throw new RpcError(
        ErrorCode.InvalidParams,
        "baseUrl: on a private network; confirm it is your own server to allow it",
        { reason: "private_host" },
      );
    }
    return cls;
  }

  /** The stored key of a provider, read with the owner's id (never the caller's). */
  function keyOf(p: Provider): string | undefined {
    // A subscription's tokens are read by its token source, never as a key.
    if (!p.secretRef || p.auth === "oauth") return undefined;
    const key = vault.get(p.userId, p.secretRef) ?? undefined;
    // After a restart the logger has never seen the key: register it before it is used.
    // A rotated external key comes back under the same ref (H-19 review L1): register the
    // new value, and stop scanning for the old one.
    const at = slot(p.userId, p.secretRef);
    if (key && redacted.get(at) !== key) {
      const release = logger.addSecret(key);
      redactions.get(at)?.();
      redactions.set(at, release);
      redacted.set(at, key);
    }
    return key;
  }

  /**
   * Puts a key in the vault, redacted from the log before it is stored. A real provider key
   * is long and has no spaces; the floor also stops a user from registering ordinary words
   * ("auth.denied") as secrets to blank them out of everyone's log lines (review M2).
   */
  function storeKey(userId: UserId, apiKey: string): string {
    if (apiKey.length < MIN_KEY_LENGTH || /\s/.test(apiKey)) {
      throw invalid(
        `apiKey: at least ${MIN_KEY_LENGTH} characters and no spaces; leave it out for a server that needs no key`,
      );
    }
    const release = logger.addSecret(apiKey);
    let ref: string;
    try {
      ref = vault.put(userId, KEY_KIND, apiKey);
    } catch (e) {
      release();
      throw e;
    }
    redactions.set(slot(userId, ref), release);
    redacted.set(slot(userId, ref), apiKey);
    return ref;
  }

  /** Deletes a stored key and drops its redaction. */
  function dropKey(userId: UserId, ref: string) {
    vault.delete(userId, ref);
    const at = slot(userId, ref);
    redactions.get(at)?.();
    redactions.delete(at);
    redacted.delete(at);
  }

  /**
   * The API root the test's list and probe both call, and the address it checks first.
   * An Anthropic row without a base URL uses the default root; any other row has one
   * (provider.add requires it), and an empty one fails `checkHost` as `bad_address`, so a
   * relative URL is never fetched (`guardedFetch`'s `new URL` would refuse it anyway).
   */
  const apiBase = (p: Provider) =>
    p.baseUrl ?? (p.kind === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : "");

  /** A subscription is reached at its fixed endpoint, never the row's own address. */
  const endpoint = (row: Provider): Provider => {
    const fixed = row.auth === "oauth" ? subs.inferenceBaseUrl(row) : null;
    return fixed ? { ...row, baseUrl: fixed } : row;
  };

  /** DF-21: the provider's live list where it has one (it is then the whole truth). */
  function reasoningFor(
    p: Provider,
    model: string,
  ): ModelReasoning | undefined {
    const live = liveReasoning.get(p.id)?.models;
    return live ? live.get(model) : fallbackReasoning(endpoint(p), model);
  }

  function reasoningView(p: Provider): ProviderView["reasoning"] {
    const out: Record<string, ModelReasoning> = Object.create(null);
    for (const m of p.models) {
      const r = reasoningFor(p, m);
      if (r) out[m] = r;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** A stored key, or a subscription's token (which may refresh it). */
  async function tokenFor(p: Provider): Promise<ProviderToken | undefined> {
    if (p.auth === "oauth") {
      adapter(p, undefined);
      return subs.tokenSource(p)({ fresh: false });
    }
    const key = keyOf(p);
    return key !== undefined ? { access: key } : undefined;
  }

  /** DF-21: wait for fresh capabilities before showing a picker; coalesce concurrent reads. */
  async function refreshReasoning(row: Provider): Promise<void> {
    const p = endpoint(row);
    if (!p.enabled || p.models.length === 0 || !publishesReasoning(p)) return;
    const pending = refreshingReasoning.get(p.id);
    if (pending) return pending;
    const cached = liveReasoning.get(p.id);
    if (cached && now() - cached.at < REASONING_TTL_MS) return;
    liveReasoning.set(p.id, {
      at: now(),
      ...(cached?.models ? { models: cached.models } : {}),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), testTimeoutMs);
    const refresh = (async () => {
      const listed = await listModels(p, await tokenFor(p), controller.signal);
      if ("reasoning" in listed && listed.reasoning) {
        liveReasoning.set(p.id, { at: now(), models: listed.reasoning });
      }
    })()
      .catch(() => {
        // A failed refresh retains the last known catalog, without exposing provider errors.
      })
      .finally(() => {
        clearTimeout(timer);
        refreshingReasoning.delete(p.id);
        if (!liveReasoning.has(p.id)) liveReasoning.set(p.id, { at: now() });
      });
    refreshingReasoning.set(p.id, refresh);
    return refresh;
  }

  /** Lists the provider's models. Errors are codes, never the body. */
  async function listModels(
    p: Provider,
    token: ProviderToken | undefined,
    signal: AbortSignal,
  ): Promise<
    | { models: string[]; reasoning?: Map<string, ModelReasoning> }
    | { error: ErrorInfo }
  > {
    // Anthropic serves its model list from the same API root (`GET /models`); the
    // OpenAI family serves it from `{baseUrl}/models`. Either way the shape parsed
    // below (`{ data: [{ id }] }`) is what both return.
    const base = apiBase(p);
    // Anthropic pages its list, 20 by default: ask for the most it gives (1 000), or a
    // tested provider would refuse every model past the newest 20 in bot.setModel.
    // ChatGPT's Codex backend lists by client version, and the newest sees every model the
    // account has (as Hermes asks); it answers `{ models: [{ slug, visibility }] }`.
    const codex = p.auth === "oauth" && subscriptionOf(p) === "openai";
    const url = `${base.replace(/\/+$/, "")}/models${p.kind === "anthropic" ? "?limit=1000" : codex ? "?client_version=99.0.0" : ""}`;
    // The native API authenticates with a key header, not a bearer token.
    const authHeaders =
      p.kind === "anthropic"
        ? {
            ...(token
              ? {
                  "x-api-key": token.access,
                  "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
                }
              : {}),
          }
        : {
            ...(codex && token ? codexHeaders(token) : {}),
            ...(token ? { authorization: `Bearer ${token.access}` } : {}),
          };
    let response: Response;
    try {
      response = await guardedFetch(p)(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...authHeaders,
        },
        redirect: "error",
        signal,
      });
    } catch {
      return {
        error: signal.aborted
          ? { code: "timeout", message: "the provider did not answer in time" }
          : {
              code: "unreachable",
              message: "the provider could not be reached",
            },
      };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return {
        error: {
          code:
            response.status === 401 || response.status === 403
              ? "bad_key"
              : "http_error",
          message: `the provider answered HTTP ${response.status}`,
        },
      };
    }
    let text: string;
    try {
      text = await readCapped(response, MAX_MODELS_BYTES);
    } catch {
      return {
        error: {
          code: "bad_response",
          message: "the model list was too large or unreadable",
        },
      };
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        error: { code: "bad_response", message: "the model list was not JSON" },
      };
    }
    const list =
      typeof data === "object" && data !== null && "data" in data
        ? (data as { data: unknown }).data
        : codex && typeof data === "object" && data !== null && "models" in data
          ? codexModels((data as { models: unknown }).models)
          : undefined;
    if (!Array.isArray(list)) {
      return {
        error: {
          code: "bad_response",
          message: "the model list had no data array",
        },
      };
    }
    const models = [
      ...new Set(
        list
          .map((m) =>
            cleanModelId(
              typeof m === "object" && m !== null
                ? (m as { id?: unknown }).id
                : undefined,
            ),
          )
          // A provider that echoes the key it was sent as a "model" would show a shared
          // provider's key to whoever tested it.
          .filter(
            (m): m is string =>
              m !== null &&
              !(token && m.includes(token.access)) &&
              !(token?.id && m.includes(token.id)),
          ),
      ),
    ]
      .sort()
      .slice(0, MAX_MODELS);
    let chars = 0;
    const kept = models.filter((m) => {
      chars += m.length;
      return chars <= MAX_MODELS_CHARS;
    });
    // DF-21: the efforts each model takes, where the list says (Codex, OpenRouter).
    const live = !publishesReasoning(p)
      ? undefined
      : codex
        ? codexReasoning((data as { models?: unknown }).models)
        : openRouterReasoning(list);
    return {
      models: kept,
      ...(live ? { reasoning: live } : {}),
    };
  }

  async function chatTest(
    p: Provider,
    key: string | undefined,
    model: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; error?: ErrorInfo }> {
    const started = now();
    let last: LlmEvent | undefined;
    let text = "";
    for await (const event of adapter(p, key).stream({
      model,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
      signal,
    })) {
      if (event.type === "text") text += event.text;
      if (event.type === "done" || event.type === "error") {
        last = event;
        break;
      }
    }
    const latencyMs = Math.max(0, Math.round(now() - started));
    if (
      last?.type === "done" &&
      last.reason !== "cancelled" &&
      text.trim() !== ""
    ) {
      return { ok: true, latencyMs };
    }
    return {
      ok: false,
      latencyMs,
      error:
        last?.type === "error"
          ? { code: "chat_failed", message: scrub(last.message, key) }
          : { code: "chat_failed", message: "the model sent no answer" },
    };
  }

  /**
   * Adds a provider for `userId` (H-16). The `provider.add` method body, so a Hub tool can
   * add one from a key the user stored in the vault (H-62's `secret_add_provider`) without
   * faking a client connection: the caller's identity is the only identity, and the caller
   * parses `ProviderAddParams` first, exactly as the wire does, so a name is trimmed and a
   * base URL is validated before anything is stored (H-62 review: the parsing lives in
   * `assemble.ts`, not here).
   */
  async function addProvider(
    userId: UserId,
    params: z.infer<typeof ProviderAddParams>,
  ): Promise<ProviderView> {
    ownerOnly(userId);
    if (storage.providers.list(userId).length >= MAX_PROVIDERS_PER_USER) {
      throw new RpcError(
        ErrorCode.Conflict,
        `at most ${MAX_PROVIDERS_PER_USER} providers per user`,
      );
    }
    const baseUrl =
      params.baseUrl ??
      (params.kind === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : undefined);
    if (!baseUrl) throw invalid("baseUrl: required");
    let externalKey: string | undefined;
    if (params.apiKeyRef !== undefined) {
      if (params.apiKey !== undefined) {
        throw invalid("apiKeyRef: give apiKey or apiKeyRef, not both");
      }
      // The operator's secret store is the owner's (H-19); `ownerOnly` already keeps
      // members out of `provider.add` (SEC-60).
      if (!options.external) {
        throw invalid(
          "apiKeyRef: only the Hub's owner can use the Hub's secret store",
        );
      }
      try {
        externalKey =
          (await options.external.load(params.apiKeyRef)) ?? undefined;
      } catch {
        throw invalid("apiKeyRef: the secret store didn't answer");
      }
      if (!externalKey) throw invalid("apiKeyRef: no such secret");
      // The floor a typed key gets (`storeKey`): a short value can't be redacted from
      // the log, and an ordinary word would blank itself out of every line.
      if (externalKey.length < MIN_KEY_LENGTH || /\s/.test(externalKey)) {
        throw invalid(
          `apiKeyRef: that secret isn't an API key (at least ${MIN_KEY_LENGTH} characters, no spaces)`,
        );
      }
    }
    const key = params.apiKey ?? externalKey;
    // The native API has no keyless mode (H-24): refuse before anything is stored.
    if (params.kind === "anthropic" && !key) {
      throw invalid("apiKey: an anthropic provider needs a key");
    }
    // `ownerOnly` already ran: the caller is the owner, so the proxy range is allowed and
    // a private address only needs the toggle (BUG-03).
    const cls = await checkHost(baseUrl, {
      owner: true,
      private: params.allowPrivateHost === true,
    });
    const draft: Provider = {
      id: newId("provider") as ProviderId,
      userId,
      scope: "user",
      kind: params.kind,
      name: params.name,
      baseUrl,
      auth: key ? "api_key" : "none",
      models: [],
      enabled: true,
      createdAt: now(),
      ...(cls === "private" ? { privateHost: true } : {}),
    };
    // The adapter's own rules (a key only over https or to loopback) are checked before
    // anything is stored, so a refused provider leaves no key behind.
    try {
      adapter(draft, key);
    } catch (e) {
      if (
        e instanceof ProviderConfigError ||
        e instanceof AnthropicConfigError
      ) {
        throw invalid(e.message);
      }
      throw e;
    }
    const secretRef = params.apiKey
      ? storeKey(userId, params.apiKey)
      : params.apiKeyRef;
    let created: Provider;
    try {
      created = storage.providers.create(userId, {
        ...draft,
        ...(secretRef ? { secretRef } : {}),
      });
    } catch (e) {
      // Leave no key behind that nothing points at.
      if (secretRef) dropKey(userId, secretRef);
      throw e;
    }
    options.onChange?.();
    return view(created, userId);
  }

  /**
   * F1: one real, tiny completion (`max_tokens: 1`) after the list. Some providers serve
   * their model list without a key (OpenRouter), so listing alone passes a bad key. As
   * with the list, errors are codes and the status, never the body.
   */
  async function probeChat(
    p: Provider,
    key: string | undefined,
    model: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; error?: ErrorInfo }> {
    const started = now();
    const latencyMs = () => Math.max(0, Math.round(now() - started));
    const anthropic = p.kind === "anthropic";
    const url = `${apiBase(p).replace(/\/+$/, "")}/${anthropic ? "messages" : "chat/completions"}`;
    const authHeaders: Record<string, string> = !key
      ? {}
      : anthropic
        ? { "x-api-key": key, "anthropic-version": DEFAULT_ANTHROPIC_VERSION }
        : { authorization: `Bearer ${key}` };
    let response: Response;
    try {
      response = await guardedFetch(p)(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: "user", content: "Hi" }],
        }),
        redirect: "error",
        signal,
      });
    } catch {
      return {
        ok: false,
        latencyMs: latencyMs(),
        error: signal.aborted
          ? { code: "timeout", message: "the provider did not answer in time" }
          : {
              code: "unreachable",
              message: "the provider could not be reached",
            },
      };
    }
    void response.body?.cancel().catch(() => {});
    if (response.ok) return { ok: true, latencyMs: latencyMs() };
    return {
      ok: false,
      latencyMs: latencyMs(),
      error: {
        code:
          response.status === 401 || response.status === 403
            ? "bad_key"
            : response.status === 429
              ? "rate_limited"
              : "http_error",
        message: `the provider answered HTTP ${response.status}`,
      },
    };
  }

  const methods: PeerHandler<typeof ClientToHub, ClientConnection>["methods"] =
    {
      "provider.list": async (conn) => {
        const userId = conn.identity.userId;
        const own = storage.providers.list(userId);
        await Promise.all(own.map(refreshReasoning));
        const providers: ProviderView[] = [];
        let chars = 0;
        for (const p of own) {
          const v = view(p, userId, reasoningView(p));
          chars += JSON.stringify(v).length;
          if (providers.length >= MAX_LISTED || chars > MAX_LIST_CHARS) break;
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

      "provider.update": (conn, params) => {
        const userId = conn.identity.userId;
        ownerOnly(userId);
        // `get` is scoped to the caller, so only the owner gets past this.
        const current = storage.providers.get(userId, params.providerId);
        if (!current) throw notFound();
        if (current.auth === "oauth") {
          if (params.apiKey !== undefined) {
            throw invalid(
              "apiKey: a subscription provider signs in; add an API-key provider for a key",
            );
          }
        }
        let secretRef = current.secretRef;
        if (params.apiKey !== undefined) {
          try {
            adapter(current, params.apiKey);
          } catch (e) {
            if (
              e instanceof ProviderConfigError ||
              e instanceof AnthropicConfigError
            ) {
              throw invalid(e.message);
            }
            throw e;
          }
          secretRef = storeKey(userId, params.apiKey);
        }
        const rekeyed = secretRef !== current.secretRef && secretRef;
        let updated: Provider | null;
        try {
          updated = storage.providers.update(userId, params.providerId, {
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.modelFilter ? { modelFilter: params.modelFilter } : {}),
            ...(params.enabled !== undefined
              ? { enabled: params.enabled }
              : {}),
            ...(rekeyed
              ? { secretRef: rekeyed, auth: "api_key" as const }
              : {}),
          });
        } catch (e) {
          if (rekeyed) dropKey(userId, rekeyed);
          throw e;
        }
        if (!updated) {
          if (rekeyed) dropKey(userId, rekeyed);
          throw notFound();
        }
        // The old key goes only once the new one is stored and the row points at it.
        if (rekeyed && current.secretRef) dropKey(userId, current.secretRef);
        options.onChange?.();
        return { provider: view(updated, userId, reasoningView(updated)) };
      },

      "provider.remove": (conn, params) => {
        const userId = conn.identity.userId;
        ownerOnly(userId);
        const current = storage.providers.get(userId, params.providerId);
        if (!current) return { removed: false };
        const removed = storage.providers.delete(userId, params.providerId);
        if (removed) {
          storage.runtimeSettings?.deleteBrainSettings(
            `api:${params.providerId}`,
          );
          if (current.secretRef) {
            if (current.auth === "oauth")
              subs.forget(userId, current.secretRef);
            else dropKey(userId, current.secretRef);
          }
          options.onChange?.();
        }
        return { removed };
      },

      "provider.test": async (conn, params) => {
        const userId = conn.identity.userId;
        ownerOnly(userId);
        // The owner may test their own provider while it is disabled; others only what they can use.
        const row =
          storage.providers.get(userId, params.providerId) ??
          storage.providers.getUsable(userId, params.providerId);
        if (!row) throw notFound();
        // A subscription is tested where its token goes: the fixed endpoint, never the row's.
        const p = endpoint(row);
        if (testing.has(userId)) {
          throw new RpcError(
            ErrorCode.Conflict,
            "a provider test is already running",
          );
        }
        testing.add(userId);
        // One budget for the list and the F1 probe (or the chat test) together: the
        // client gives up on the whole call after its own 15 s, so a fresh budget per
        // step would only answer a caller that has already left.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), testTimeoutMs);
        try {
          // Re-checked at test time: a name can move after it was added.
          try {
            await checkHost(apiBase(p), {
              owner: isOwner(p.userId) === true,
              private: privateAllowed(p),
            });
          } catch {
            return {
              ok: false,
              models: [],
              error: {
                code: "bad_address",
                message: "the provider's address is not allowed",
              },
            };
          }
          let token: ProviderToken | undefined;
          if (p.auth === "oauth") {
            try {
              token = await tokenFor(p);
            } catch {
              return {
                ok: false,
                models: [],
                error: {
                  code: "signed_out",
                  message:
                    "the subscription is signed out or turned off; sign in again",
                },
              };
            }
          } else {
            token = await tokenFor(p);
          }
          const listed = await listModels(p, token, controller.signal);
          if ("error" in listed) {
            // S-02 guardrail 3: some tiers sign in fine and are then refused the API.
            const refused =
              p.auth === "oauth" && listed.error.code === "bad_key";
            return {
              ok: false,
              models: [],
              error: refused
                ? {
                    code: "subscription_refused",
                    message:
                      "the provider refused this subscription; add an API-key provider for it instead",
                  }
                : listed.error,
            };
          }
          // F1: without a chat model asked for, a provider with a key still answers one
          // tiny completion, on a free model if it lists one. A keyless one (a local
          // Ollama) has no key to prove; a subscription's token was already proven by
          // its list (and its endpoint takes no `max_tokens`).
          // A model that can't chat (an embedding, a transcriber) answers 400 or 404,
          // so a chat-looking one is preferred; the gate below survives either way.
          const chatty = listed.models.filter((m) => !NOT_CHAT.test(m));
          const probeModel =
            chatty.find((m) => m.endsWith(":free")) ??
            chatty[0] ??
            listed.models[0];
          const probe =
            !params.chatModel && p.auth !== "oauth" && token && probeModel
              ? await probeChat(p, token.access, probeModel, controller.signal)
              : undefined;
          // Only a refused key or no answer fails the test. Any other status (429, a
          // 402 out of credits, a 400 or 404 from a model that won't take this call)
          // came past the key check, so it passes and the chat result says why.
          if (
            probe?.error &&
            ["bad_key", "timeout", "unreachable"].includes(probe.error.code)
          ) {
            return { ok: false, models: [], error: probe.error };
          }
          // Only the owner's test updates the stored list; anyone may read it.
          if (p.userId === userId) {
            storage.providers.initializeModelFilter(
              userId,
              p.id,
              listed.models,
            );
            storage.providers.update(userId, p.id, { models: listed.models });
          }
          // DF-21: connecting (testing) a provider refreshes its live effort levels.
          if (listed.reasoning) {
            liveReasoning.set(p.id, { at: now(), models: listed.reasoning });
          }
          const reasoning = reasoningView({ ...p, models: listed.models });
          const chat = params.chatModel
            ? await chatTest(
                p,
                token?.access,
                params.chatModel,
                controller.signal,
              )
            : undefined;
          // A passing probe keeps the result as it was; a failed one says why.
          const tried = chat ?? (probe?.error ? probe : undefined);
          return {
            ok: true,
            models: listed.models,
            modelFilter: storage.providers.get(userId, p.id)?.modelFilter,
            ...(reasoning ? { reasoning } : {}),
            ...(tried ? { chat: tried } : {}),
          };
        } finally {
          clearTimeout(timer);
          testing.delete(userId);
        }
      },

      "provider.subscriptions": () => ({
        subscriptions: SUBSCRIPTIONS.map((subscription) => ({
          subscription,
          label: PRESETS[subscription].label,
          availability: subs.availability(subscription),
        })),
      }),

      "provider.signIn": async (conn, params) => {
        const userId = conn.identity.userId;
        ownerOnly(userId);
        if (storage.providers.list(userId).length >= MAX_PROVIDERS_PER_USER) {
          throw new RpcError(
            ErrorCode.Conflict,
            `at most ${MAX_PROVIDERS_PER_USER} providers per user`,
          );
        }
        try {
          return await subs.begin(userId, params.subscription, params.name);
        } catch (e) {
          throw signInError(e);
        }
      },

      "provider.signInPoll": async (conn, params) => {
        const userId = conn.identity.userId;
        ownerOnly(userId);
        let result: Awaited<ReturnType<typeof subs.poll>>;
        try {
          result = await subs.poll(userId, params.signInId);
        } catch (e) {
          throw signInError(e);
        }
        switch (result.status) {
          case "pending":
          case "denied":
          case "expired":
            return { status: result.status };
          case "failed":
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
          case "ok": {
            let created: Provider;
            try {
              created = storage.providers.create(userId, {
                id: newId("provider") as ProviderId,
                // Private until its owner shares it, with the warning (S-02).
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
              });
            } catch (e) {
              subs.forget(userId, result.secretRef);
              throw e;
            }
            options.onChange?.();
            return { status: "ok", provider: view(created, userId) };
          }
        }
      },

      "modelPreset.list": (conn) => {
        const userId = conn.identity.userId;
        const own = new Set(storage.modelPresets.list(userId).map((p) => p.id));
        const usable = storage.modelPresets.listUsable(
          userId,
          MAX_PRESETS_PER_USER * 2,
        );
        const modelPresets: ReturnType<typeof presetView>[] = [];
        for (const p of usable) {
          modelPresets.push(presetView(p, own.has(p.id)));
        }
        return { modelPresets };
      },

      "modelPreset.add": (conn, params) => {
        const userId = conn.identity.userId;
        if (storage.modelPresets.list(userId).length >= MAX_PRESETS_PER_USER) {
          throw new RpcError(
            ErrorCode.Conflict,
            `at most ${MAX_PRESETS_PER_USER} named models per user`,
          );
        }
        // Sharing with everyone is the owner's, exactly as for a provider.
        if (params.shared && !isOwner(userId)) {
          throw invalid("shared: only the Hub's owner can share a named model");
        }
        checkModel(storage, userId, {
          providerId: params.providerId,
          model: params.model,
        });
        const created = storage.modelPresets.create(userId, {
          id: newId("modelPreset") as ModelPresetId,
          scope: params.shared ? "hub" : "user",
          name: params.name,
          providerId: params.providerId,
          model: params.model,
          ...(params.temperature !== undefined
            ? { temperature: params.temperature }
            : {}),
          ...(params.thinkingBudget !== undefined
            ? { thinkingBudget: params.thinkingBudget }
            : {}),
          createdAt: now(),
        });
        return { modelPreset: presetView(created, true) };
      },

      "modelPreset.update": (conn, params) => {
        const userId = conn.identity.userId;
        // `get` is scoped to the caller, so only the owner gets past this.
        const current = storage.modelPresets.get(userId, params.modelPresetId);
        if (!current) throw notFound();
        if (params.shared === true && isOwner(userId) !== true) {
          throw invalid("shared: only the Hub's owner can share a named model");
        }
        if (params.providerId !== undefined || params.model !== undefined) {
          const ref = {
            providerId: params.providerId ?? current.providerId,
            model: params.model ?? current.model,
          };
          checkModel(storage, userId, ref);
        }
        const updated = storage.modelPresets.update(
          userId,
          params.modelPresetId,
          {
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.providerId !== undefined
              ? { providerId: params.providerId }
              : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.temperature !== undefined
              ? { temperature: params.temperature }
              : {}),
            ...(params.thinkingBudget !== undefined
              ? { thinkingBudget: params.thinkingBudget }
              : {}),
            ...(params.shared !== undefined
              ? { scope: params.shared ? ("hub" as const) : ("user" as const) }
              : {}),
          },
        );
        if (!updated) throw notFound();
        return { modelPreset: presetView(updated, true) };
      },

      "modelPreset.remove": (conn, params) => {
        const userId = conn.identity.userId;
        const current = storage.modelPresets.get(userId, params.modelPresetId);
        if (!current) return { removed: false };
        return {
          removed: storage.modelPresets.delete(userId, params.modelPresetId),
        };
      },

      "bot.setModel": (conn, params) => {
        const userId = conn.identity.userId;
        const model = params.model as ModelRef;
        checkModel(storage, userId, model);
        const current = storage.bots.get(userId, params.botId as BotId);
        if (!current || current.archivedAt !== undefined) throw notFound();
        // OB-96: `params.acceptUntrustedModel` is ignored (model trust is gone); the
        // stale tick an older Hub stored is cleared with the save.
        const bot = storage.bots.update(userId, current.id, {
          model,
          // An inline model replaces a named one; the run must not keep preferring the preset.
          modelPresetId: null,
          untrustedModelAck: null,
        });
        if (!bot) throw notFound();
        // OB-50: a harness bot's model is its brain's, not this column; for an API brain the
        // provider *is* the brain, so a switch to another provider is a brain change and
        // drops the bot's sessions. Another model from the same provider keeps its session.
        const brainChanged =
          effectiveBrainId(storage, userId, current) !==
          effectiveBrainId(storage, userId, { brain: current.brain, model });
        if (brainChanged)
          options.storage.runtimeSessions?.dropForBot(current.id);
        // OB-62: the user's chats with the bot get the lighter "now uses" divider. A caller
        // without the stream or the conversation repos (a read-only test service) skips it.
        const conversations = options.storage.conversations;
        const messages = options.storage.messages;
        const modelPresets = options.storage.modelPresets;
        const runtimeSettings = options.storage.runtimeSettings;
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
              userId,
              bot,
              at: now(),
            }),
          );
        }
        return { bot };
      },

      /**
       * OB-96 (Sarel 2026-11-27): model trust is gone; any brain or model the owner added
       * is trusted. Both methods stay on the wire for older clients: the list is always
       * empty and a set changes nothing.
       */
      "model.trust.list": () => ({ trusted: [] }),
      "model.trust.set": () => ({ trusted: [] }),
    };

  /**
   * D-06: a current bot grant authorizes its owner's model, never direct provider access.
   */
  function resolveModel(
    userId: UserId,
    bot: Bot,
  ): ResolvedProviderModel | null {
    const visible = storage.bots.getVisible(userId, bot.id);
    if (!visible) return null;
    bot = visible;
    const payer = bot.userId;
    const tagged = (
      m: ResolvedProviderModel | null,
    ): ResolvedProviderModel | null => {
      if (!m) return null;
      const refProvider = bot.modelPresetId
        ? storage.modelPresets.getUsable(payer, bot.modelPresetId)?.providerId
        : bot.model?.providerId;
      const provider =
        refProvider && storage.providers.getUsable(payer, refProvider);
      // DF-21: the bot's override, else the Hub default, clamped to what this model takes.
      const effort = provider
        ? clampEffort(
            bot.reasoningEffort ?? storage.providers.getReasoningDefault(),
            reasoningFor(provider, m.model),
          )
        : undefined;
      const { reasoningEffort: _default, ...base } = m;
      m = {
        ...base,
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      };
      return m;
    };
    // A named model carries the owner's defaults, including for selected members (D-06).
    if (bot.modelPresetId) {
      const preset = storage.modelPresets.getUsable(payer, bot.modelPresetId);
      if (!preset) return null;
      const ref = { providerId: preset.providerId, model: preset.model };
      return withFallbacks(
        payer,
        ref,
        tagged(resolveRef(payer, ref, bot.id, preset, userId)),
        bot.id,
        tagged,
        userId,
      );
    }
    // OB-89: a bot with no model of its own has none (the "pick a brain" error); there is no
    // Hub default to borrow at run time.
    const model = bot.model;
    if (!model) return null;
    return withFallbacks(
      payer,
      model,
      tagged(resolveRef(payer, model, bot.id, undefined, userId)),
      bot.id,
      tagged,
      userId,
    );
  }

  /**
   * A provider's address and key for a voice call (U-21): the user's own enabled provider
   * with a stored key. The call goes out through the same address rule as every other
   * provider request (`guardedFetch`), so a provider on a private address needs the
   * owner's confirmation, exactly as it does for chat.
   */
  function resolveVoice(
    userId: UserId,
  ): { baseUrl: string; apiKey: string; fetch: FetchLike } | null {
    for (const p of storage.providers.list(userId)) {
      if (!p.enabled || p.auth !== "api_key") continue;
      if (!p.baseUrl || !p.secretRef) continue;
      const apiKey = options.vault.get(userId, p.secretRef);
      if (!apiKey) continue;
      return { baseUrl: p.baseUrl, apiKey, fetch: guardedFetch(p) };
    }
    return null;
  }

  /** DF-26/27: reuse stored credentials and host policy for the selected adapter. */
  function capabilityFetch(provider: Provider): FetchLike {
    return async (url, init) => {
      const target = new URL(url);
      if (
        (isXaiProvider(provider) &&
          (target.origin !== "https://api.x.ai" ||
            !target.pathname.startsWith("/v1/"))) ||
        target.username ||
        target.password
      ) {
        throw new Error("capability credential destination refused");
      }
      const p = storage.providers.getUsable(provider.userId, provider.id);
      if (!p) throw new Error("capability provider unavailable");
      if (!isXaiProvider(provider)) {
        if (
          p.kind !== "openai-compatible" ||
          p.auth === "oauth" ||
          !p.baseUrl ||
          target.origin !== new URL(p.baseUrl).origin
        ) {
          throw new Error("capability provider unavailable");
        }
        const key = keyOf(p);
        if (p.auth === "none" && key)
          throw new Error("a keyless provider must not receive a key");
        if (p.auth === "api_key" && !key)
          throw new Error("the provider needs a key");
        const headers = new Headers(init.headers);
        if (key) headers.set("authorization", `Bearer ${key}`);
        return guardedFetch(p)(url, {
          ...init,
          headers: Object.fromEntries(headers),
          redirect: "error",
        });
      }
      if (!isXaiProvider(p)) {
        throw new Error("capability provider unavailable");
      }
      const send = async (fresh: boolean) => {
        const key =
          p.auth === "oauth"
            ? (await subs.tokenSource(p)({ fresh })).access
            : keyOf(p);
        if (!key) throw new Error("capability credential unavailable");
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${key}`);
        return guardedFetch(p)(url, {
          ...init,
          headers: Object.fromEntries(headers),
          redirect: "error",
        });
      };
      const response = await send(false);
      if (response.status !== 401 || p.auth !== "oauth") return response;
      await response.body?.cancel();
      // A failed refresh still leaves a known endpoint refusal for the slot to explain.
      return send(true).catch(() => response);
    };
  }

  /**
   * F2: the models a run may retry on, resolved only when a call has failed, and only on the
   * bot's own provider: a retry carries the whole conversation, so it never goes to a
   * provider (and its logging or training terms) the owner did not pick for this bot.
   * Cross-provider fallback would need an explicit opt-in (v2). A `:free` model first (the
   * same key, likely another free pool), then the user's named models on that provider,
   * each with its own defaults. Never a paid model when the primary is free: the user chose
   * not to spend on this bot. A paid primary may fall back to a paid named model: the user
   * already spends on it. The fallback runs with the same reach as the primary.
   */
  function withFallbacks(
    userId: UserId,
    primary: ModelRef,
    resolved: ResolvedProviderModel | null,
    botId: BotId,
    tagged: (m: ResolvedProviderModel | null) => ResolvedProviderModel | null,
    requester: UserId,
  ): ResolvedProviderModel | null {
    if (!resolved) return null;
    const fallbacks = (): ResolvedProviderModel[] => {
      const own = storage.providers.getUsable(userId, primary.providerId);
      const refs: { ref: ModelRef; preset?: ModelPreset }[] = [
        ...(own?.models ?? [])
          .filter(isFreeModel)
          .map((model) => ({ ref: { providerId: primary.providerId, model } })),
        ...storage.modelPresets
          .listUsable(userId)
          .filter((p) => p.providerId === primary.providerId)
          .map((preset) => ({
            ref: { providerId: preset.providerId, model: preset.model },
            preset,
          })),
      ];
      const seen = new Set([primary.model]);
      const out: ResolvedProviderModel[] = [];
      for (const { ref, preset } of refs) {
        if (out.length >= MAX_FALLBACK_MODELS) break;
        if (seen.has(ref.model)) continue;
        seen.add(ref.model);
        if (isFreeModel(primary.model) && !isFreeModel(ref.model)) continue;
        const model = tagged(resolveRef(userId, ref, botId, preset, requester));
        if (model) out.push(model);
      }
      return out;
    };
    return { ...resolved, fallbacks };
  }

  /**
   * A model on a provider `userId` owns, or null; never
   * another user's private provider. The LLM proxy (H-18) resolves what a node asks for
   * through here, so it reaches exactly what a run of that user could.
   */
  function resolveRef(
    userId: UserId,
    ref: ModelRef,
    botId?: BotId,
    preset?: ModelPreset,
    requester: UserId = userId,
  ): ResolvedProviderModel | null {
    const p = storage.providers.getUsable(userId, ref.providerId);
    if (p?.kind !== "openai-compatible" && p?.kind !== "anthropic") return null;
    try {
      const base = adapter(p, keyOf(p));
      void refreshReasoning(p);
      auditSubscription(requester, p, botId);
      const preferredEffort =
        (botId
          ? storage.bots.get(userId, botId)?.reasoningEffort
          : undefined) ?? storage.providers.getReasoningDefault();
      const llm: LlmProvider = !publishesReasoning(endpoint(p))
        ? base
        : {
            async *stream(request) {
              // DF-21: a run can start before any picker read, including after a restart.
              await refreshReasoning(p);
              const effort = clampEffort(
                botId
                  ? preferredEffort
                  : (request.reasoningEffort ?? preferredEffort),
                reasoningFor(p, request.model),
              );
              const { reasoningEffort: _effort, ...rest } = request;
              yield* base.stream({
                ...rest,
                ...(effort !== undefined ? { reasoningEffort: effort } : {}),
              });
            },
          };
      const reasoningEffort = clampEffort(
        storage.providers.getReasoningDefault(),
        reasoningFor(p, ref.model),
      );
      return {
        llm,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        model: ref.model,
        providerId: ref.providerId,
        providerName: p.name,
        ...(preset?.temperature !== undefined
          ? { temperature: preset.temperature }
          : {}),
        ...(preset?.thinkingBudget !== undefined
          ? { thinkingBudget: preset.thinkingBudget }
          : {}),
      };
    } catch (e) {
      logger.warn("a provider could not be used", {
        providerId: p.id,
        error: e instanceof Error ? e.name : typeof e,
      });
      return null;
    }
  }

  /**
   * A credential pool (H-43) for an ordered list of models: each one on a
   * provider the *chatting* user may use, skipped when it cannot build. The
   * pool behind `llm` rotates on rate limits and falls back on errors, so one
   * exhausted key or one down provider does not end the run. Returns null when
   * nothing on the list is usable. Bot pool membership (which models are on a
   * bot's list) is a Bot-schema change and lands with H-16/H-20; this resolves
   * whatever list it is given.
   */
  function resolvePool(
    userId: UserId,
    refs: readonly ModelRef[],
  ): { llm: LlmProvider; models: string[] } | null {
    const members: PoolMember[] = [];
    for (const ref of refs) {
      const p = storage.providers.getUsable(userId, ref.providerId);
      if (p?.kind !== "openai-compatible" && p?.kind !== "anthropic") continue;
      try {
        members.push({ llm: adapter(p, keyOf(p)), model: ref.model });
        auditSubscription(userId, p, undefined);
      } catch (e) {
        logger.warn("a pooled provider could not be used", {
          providerId: p.id,
          error: e instanceof Error ? e.name : typeof e,
        });
      }
    }
    if (members.length === 0) return null;
    return {
      llm: createPool(members),
      models: members.map((m) => m.model),
    };
  }

  /**
   * S-02 guardrail 4: who spent which subscription. One row per resolved run, attributed to
   * the user who spends it; the owner is in `detail`, which never leaves the Hub.
   */
  function auditSubscription(
    userId: UserId,
    p: Provider,
    botId: BotId | undefined,
  ): void {
    if (p.auth !== "oauth" || !storage.audit) return;
    const ts = now();
    const id = storage.audit.open({
      userId,
      ts,
      kind: "provider.subscription",
      ...(botId ? { botId } : {}),
      detail: {
        providerId: p.id,
        subscription: p.subscription ?? null,
        ownerUserId: p.userId,
        shared: p.userId !== userId,
      },
    });
    storage.audit.close(userId, id, { status: "used", closedAt: ts });
  }

  /**
   * DF-57: each of the user's enabled providers as an `api` brain. Its models are the ones the
   * owner enabled (DF-29), each with its effort levels (DF-21); an untested one has none and
   * is not ready.
   */
  async function apiBrains(userId: UserId): Promise<BrainView[]> {
    const own = storage.providers
      .list(userId)
      .filter((p) => p.enabled)
      .slice(0, 32);
    await Promise.all(own.map(refreshReasoning));
    return own.map((p) => {
      const models = enabledModels(p.models, p.modelFilter)
        .slice(0, 1024)
        .map((m) => ({
          id: m,
          reasoning: reasoningFor(p, m)?.levels ?? [],
        }));
      const allowSwarm = storage.runtimeSettings?.allowSwarm(`api:${p.id}`);
      return {
        id: `api:${p.id}`,
        ref: { kind: "api" as const, providerId: p.id },
        label: p.name,
        ready: models.length > 0,
        ...(models.length > 0
          ? {}
          : {
              reason:
                p.models.length > 0
                  ? "No model is turned on for it"
                  : "Test it first",
            }),
        models,
        ...(allowSwarm ? { allowSwarm: true } : {}),
      };
    });
  }

  return {
    handler: { client: { methods } },
    apiBrains,
    addProvider,
    resolveModel,
    resolveRef,
    resolvePool,
    resolveVoice,
    capabilityFetch,
  };
}

/** A sign-in failure as an RPC error. Fixed messages: nothing from the provider's answer. */
function signInError(e: unknown): RpcError {
  if (e instanceof SubscriptionError) {
    switch (e.reason) {
      case "not_found":
        return notFound();
      case "too_many":
        return new RpcError(ErrorCode.RateLimited, e.message);
      default:
        return new RpcError(ErrorCode.Forbidden, e.message);
    }
  }
  if (e instanceof OAuthError) {
    return new RpcError(
      ErrorCode.Internal,
      "the provider's sign-in server could not start a sign-in",
    );
  }
  return e instanceof RpcError
    ? e
    : new RpcError(ErrorCode.Internal, "the sign-in failed");
}

export type ProviderService = ReturnType<typeof createProviderService>;

/**
 * A provider's error text with the key cut out. The provider chose the text: one that echoes
 * the key it was sent would otherwise show a shared provider's key to whoever tested it.
 */
function scrub(message: string, key: string | undefined): string {
  return key ? message.replaceAll(key, "[redacted]") : message;
}

async function readCapped(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The Codex catalog as `{ id }` entries: visible models only. */
function codexModels(models: unknown): { id: unknown }[] | undefined {
  if (!Array.isArray(models)) return undefined;
  return models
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
    .map((m) => ({ id: m.slug }));
}
