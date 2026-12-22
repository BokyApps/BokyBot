/**
 * Resolves the configured Computer Use brain slot (`computer_use_brain`), routing:
 * - OpenRouter decision models (`~typesafe/jev-*`, `~google/gemini-decision-*`) -> `DecisionsClient`
 * - Any other ready API provider model (OpenRouter vision, Anthropic, OpenAI, local VLM) -> `LlmProvider`
 * - Any ready harness account -> falls back cleanly to the running bot's main brain for tool-less grounding
 * - Unset / unavailable -> falls back cleanly to the running bot's main brain
 *
 * Strictly zero gatekeeping: any configured model works.
 */
import {
  type Bot,
  type BotBrain,
  isComputerUseHost,
  isGoogleGeminiDecisionModel,
  isGoogleGeminiHost,
  isOpenRouterDecisionModel,
  modelEnabled,
  normalizeBrain,
  type Provider,
  type UserId,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import type {
  FetchLike,
  LlmProvider,
  ResolvedProviderModel,
} from "../providers/index.ts";
import type { Storage } from "../storage/index.ts";
import {
  createDecisionsClient,
  type DecisionsClient,
} from "./decisions-client.ts";

export type ComputerUseBackend =
  | {
      kind: "decisions";
      model: string;
      providerId: string;
      client: DecisionsClient;
      fromDedicatedSlot: boolean;
    }
  | {
      kind: "vision_llm";
      model: string;
      providerId: string;
      llm: LlmProvider;
      fromDedicatedSlot: boolean;
    };

export interface ComputerUseResolverDeps {
  storage: Pick<Storage, "providers" | "runtimeSettings">;
  capabilityFetch: (provider: Provider) => FetchLike;
  /** Owner userId that owns the Hub-wide `computer_use_brain` singleton (defaults to `BOOTSTRAP_USER_ID`). */
  ownerUserId?: UserId;
  resolveApiModel?: (
    userId: UserId,
    ref: { providerId: Provider["id"]; model: string },
    requester?: UserId,
  ) => ResolvedProviderModel | null;
  resolveHarnessBrain?: (
    brain: BotBrain,
  ) => { model: string; llm: LlmProvider; providerId?: string } | null;
  fallbackMainModel?: (
    bot: Bot,
    userId: UserId,
  ) => { model: string; llm: LlmProvider; providerId?: string } | null;
  decisionsTimeoutMs?: number;
}

function isOpenRouterProvider(p: Provider): boolean {
  if (!p.baseUrl) return false;
  try {
    return isComputerUseHost(new URL(p.baseUrl).hostname);
  } catch {
    return false;
  }
}

function isGoogleGeminiProvider(p: Provider): boolean {
  if (!p.baseUrl) return false;
  try {
    return isGoogleGeminiHost(new URL(p.baseUrl).hostname);
  } catch {
    return false;
  }
}

export function createComputerUseResolver(deps: ComputerUseResolverDeps) {
  const clientCache = new Map<string, DecisionsClient>();

  const decisionsClientFor = (p: Provider): DecisionsClient => {
    const baseUrl = (p.baseUrl ?? "https://openrouter.ai/api/v1").replace(
      /\/+$/,
      "",
    );
    const cacheKey = `${p.id}:${baseUrl}`;
    const existing = clientCache.get(cacheKey);
    if (existing) return existing;
    const client = createDecisionsClient({
      baseUrl,
      fetch: deps.capabilityFetch(p),
      ...(deps.decisionsTimeoutMs !== undefined
        ? { timeoutMs: deps.decisionsTimeoutMs }
        : {}),
    });
    clientCache.set(cacheKey, client);
    return client;
  };

  const ownerUserId = deps.ownerUserId ?? BOOTSTRAP_USER_ID;

  const resolveFromBrain = (
    userId: UserId,
    brain: BotBrain,
    fromDedicatedSlot: boolean,
  ): ComputerUseBackend | null => {
    const norm = normalizeBrain(brain);
    if (norm.kind === "harness") {
      const resolved = deps.resolveHarnessBrain?.(norm);
      if (!resolved) return null;
      return {
        kind: "vision_llm",
        model: resolved.model,
        providerId:
          resolved.providerId ?? `harness:${norm.runtimeId}:${norm.accountId}`,
        llm: resolved.llm,
        fromDedicatedSlot,
      };
    }
    if (norm.kind !== "api" || !norm.providerId || !norm.model) {
      return null;
    }
    const providerOwnerId = fromDedicatedSlot ? ownerUserId : userId;
    const p = deps.storage.providers.getUsable(
      providerOwnerId,
      norm.providerId,
    );
    if (!p) return null;
    if (p.models.length > 0 && !p.models.includes(norm.model)) return null;
    if (!modelEnabled(norm.model, p.modelFilter)) return null;

    if (
      (isOpenRouterProvider(p) && isOpenRouterDecisionModel(norm.model)) ||
      (isGoogleGeminiProvider(p) && isGoogleGeminiDecisionModel(norm.model))
    ) {
      return {
        kind: "decisions",
        model: norm.model,
        providerId: p.id,
        client: decisionsClientFor(p),
        fromDedicatedSlot,
      };
    }

    const resolved = deps.resolveApiModel?.(
      providerOwnerId,
      {
        providerId: norm.providerId,
        model: norm.model,
      },
      userId,
    );
    if (!resolved) return null;
    return {
      kind: "vision_llm",
      model: resolved.model,
      providerId: norm.providerId,
      llm: resolved.llm,
      fromDedicatedSlot,
    };
  };

  return {
    resolve(userId: UserId, bot: Bot): ComputerUseBackend | null {
      const canUseOwnerSlot =
        userId === ownerUserId || bot.userId === ownerUserId;
      const configured = deps.storage.runtimeSettings.computerUseBrainRef();
      if (configured && canUseOwnerSlot) {
        const dedicated = resolveFromBrain(userId, configured, true);
        if (dedicated) return dedicated;
      }
      const fallback = deps.fallbackMainModel?.(bot, userId);
      if (fallback) {
        return {
          kind: "vision_llm",
          model: fallback.model,
          providerId: fallback.providerId ?? "bot_main",
          llm: fallback.llm,
          fromDedicatedSlot: false,
        };
      }
      if (bot.brain) {
        const fromBotBrain = resolveFromBrain(userId, bot.brain, false);
        if (fromBotBrain) return fromBotBrain;
      }
      return null;
    },
    clearCache() {
      clientCache.clear();
    },
  };
}

export type ComputerUseResolver = ReturnType<typeof createComputerUseResolver>;
