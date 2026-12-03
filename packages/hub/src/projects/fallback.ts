/**
 * Model fallback and limit awareness for card runs (H-83, PLAN.md §6).
 *
 *   const chain = fallbackChain(team, card.tier, { shield: card.tags.includes("security") });
 *   const run = streamWithFallbacks(chain, { providerFor, limits, sleep });
 *   for await (const event of run.stream(request)) …
 *
 * - Each tier's ordered fallback list is the owner's (`DevTeam.fallbacks`); the default,
 *   when none is set, is the next tier down. The chain never holds a lower tier for a
 *   🛡 card (`shield`): it waits instead of dropping below its planned tier.
 * - A timeout or a 5xx retries the same model once, with a back-off, then falls to the
 *   next model in the chain. A 429 (or a quota/credits error) limits the model until its
 *   reset instead of retrying it, and the tracker says so once per limited episode: that
 *   one is the owner's one limit item.
 * - Never on `bad_key` or any other hard error: another model on the same key fails the
 *   same way, and a key problem must reach the owner, not be hidden (as chat's F2 does).
 * - Never after output: a run that has already taken reasoning or text in must not switch
 *   models mid-answer (F2's transcript rule).
 */

import type { DevTeam, DevTier, ModelRef } from "@bokybot/protocol";
import { fallbackReason } from "../agent/fallback.ts";
import type { ResolvedModel } from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type {
  LlmErrorCode,
  LlmEvent,
  LlmProvider,
  LlmRequest,
} from "../providers/index.ts";

/**
 * The back-off between a model's first try and its one retry (H-83), and how many tries
 * each chain entry gets. Two: a try, a retry — then the fallback, never a third swing.
 */
export const RETRY_BACKOFF_MS = 2_000;
export const RETRY_ATTEMPTS = 2;

/**
 * How long a model is limited on a 429, quota or credits error without a provider reset
 * time (H-83): 30 minutes.
 */
export const LIMIT_DEFAULT_MS = 30 * 60_000;

const TIER_ORDER = ["high", "medium", "low", "trivial"] as const;

/**
 * Why a pre-output failure may be retried or fall back (H-83): `retry` for a timeout or
 * a 5xx, `limited` for a 429/quota/credits error, `final` for anything else.
 */
export type FailureKind = "retry" | "limited" | "final";

export function failureKind(
  code: LlmErrorCode | undefined,
  message: string,
): FailureKind {
  if (code === "rate_limited") return "limited";
  // F2's own rule for what may follow a failure (`agent/fallback.ts`): a timeout, a
  // provider error or a 5xx may; a bad key, a 4xx or an unnamed failure may not.
  const event: Extract<LlmEvent, { type: "error" }> = {
    type: "error",
    message,
    ...(code === undefined ? {} : { code }),
  };
  return fallbackReason(event) ? "retry" : "final";
}

/**
 * The chain for one card run (H-83): the tier's own model, then the owner's fallback
 * list for the tier, or — with none set — the next tier down's model. A 🛡 card
 * (`shield`) gets its planned tier alone: it never runs below its tier, and its card
 * waits instead of falling to a lesser one.
 */
export function fallbackChain(
  team: DevTeam,
  tier: DevTier,
  options: { shield?: boolean } = {},
): readonly ModelRef[] {
  const planned = team.tiers[tier];
  if (!planned) return [];
  if (options.shield) return [planned];
  const ownerList = team.fallbacks?.[tier];
  if (ownerList) {
    // An empty list is the owner's "this tier has no fallback"; an absent one is the
    // default: the next tier down.
    return ownerList.length > 0 ? [planned, ...ownerList] : [planned];
  }
  // Default: the next tier down. Nothing is below `trivial`.
  const lower = TIER_ORDER.at(TIER_ORDER.indexOf(tier) + 1);
  const model = lower ? team.tiers[lower] : undefined;
  return model ? [planned, model] : [planned];
}

/**
 * Which models are limited right now (H-83): in memory, keyed `provider/model`. The
 * caller re-checks before every dispatch, so nothing is scheduled on a limited model
 * until its reset; persistence across a restart is H-83's wiring slice (DRAFT-NOTES).
 */
export class ModelLimits {
  readonly #now: () => number;
  readonly #limited = new Map<string, number>();

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
  }

  static keyOf(ref: ModelRef): string {
    return `${ref.providerId}/${ref.model}`;
  }

  /**
   * Marks the model limited until `untilMs` — the provider's reset time; without one,
   * 30 minutes (H-83). Returns true when this started or reset an expired episode: a
   * single return of true is the owner's one limit item for the episode.
   */
  markLimited(ref: ModelRef, untilMs?: number): boolean {
    const now = this.#now();
    const reset =
      untilMs !== undefined && untilMs > now ? untilMs : now + LIMIT_DEFAULT_MS;
    const key = ModelLimits.keyOf(ref);
    const current = this.#limited.get(key);
    if (current === undefined || current <= now) {
      this.#limited.set(key, reset);
      return true;
    }
    if (reset > current) this.#limited.set(key, reset);
    return false;
  }

  /** True while the model is limited; a reset in the past means it isn't. */
  isLimited(ref: ModelRef): boolean {
    const until = this.#limited.get(ModelLimits.keyOf(ref));
    return until !== undefined && until > this.#now();
  }

  /** When the model's limit ends, in epoch milliseconds; undefined when it isn't limited. */
  untilMs(ref: ModelRef): number | undefined {
    const until = this.#limited.get(ModelLimits.keyOf(ref));
    return until !== undefined && until > this.#now() ? until : undefined;
  }
}

export type ProviderFor = (model: ModelRef) => LlmProvider | null;

export interface StreamWithFallbacksOptions {
  /** Resolves a chain entry to its provider; null is a broken team, a failed hop. */
  providerFor: ProviderFor;
  /** Marks a 429 (H-83) and skips models already limited. */
  limits?: ModelLimits;
  /** The back-off between a model's two tries; injected so tests are deterministic. */
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  /** Passed on to the provider; cancelling ends the stream like any model call. */
  signal?: AbortSignal;
  logger?: Logger;
  /** Called once per newly limited episode: the owner's one limit item (H-83). */
  onLimited?: (ref: ModelRef, untilMs: number | undefined) => void;
}

/**
 * The card run's model attempts with fallback (H-83): the events of the attempt that
 * ends up answering, or — once every candidate is spent without one — the last model's
 * failure and no more. A failed attempt's own error is held back until the chain knows
 * whether it falls back, so a swallowed timeout or 429 never reads as the model's answer.
 * `model` names the model whose events came out, null until one did.
 */
export interface FallbackRun {
  stream(
    request: Omit<LlmRequest, "model">,
  ): AsyncGenerator<LlmEvent, void, undefined>;
  readonly model: ModelRef | null;
}

/** The provider broke the contract: its stream ended without `done` or `error`. */
const ENDED_EARLY: Extract<LlmEvent, { type: "error" }> = {
  type: "error",
  code: "provider_error",
  message: "the model's stream ended early",
};

export function streamWithFallbacks(
  chain: readonly ModelRef[],
  options: StreamWithFallbacksOptions,
): FallbackRun {
  const { providerFor, limits, signal, logger } = options;
  const retryDelayMs = options.retryDelayMs ?? RETRY_BACKOFF_MS;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** The model whose events streamed out, once there is one (for the trace). */
  let answered: ModelRef | null = null;

  async function* run(
    request: Omit<LlmRequest, "model">,
  ): AsyncGenerator<LlmEvent, void, undefined> {
    let lastFailure:
      | { model: ModelRef; message: string; code: LlmErrorCode | undefined }
      | undefined;
    for (const [index, model] of chain.entries()) {
      // H-83: a model limited until its reset hears no call — not from the scheduler,
      // not from the chain.
      if (limits?.isLimited(model)) continue;
      const provider = providerFor(model);
      if (!provider) {
        // The no-fake-runs rule at run time (H-83): a gone provider fails the hop.
        logger?.warn("fallback: no provider for a chain model", {
          model: model.model,
        });
        continue;
      }
      for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
        /** The attempt said something: it is the run's answer, so no hop may follow. */
        let output = false;
        let terminal: LlmEvent | undefined;
        for await (const event of provider.stream({
          ...request,
          model: model.model,
          ...(signal ? { signal } : {}),
        })) {
          if (event.type === "done" || event.type === "error") {
            terminal = event;
            break;
          }
          output = true;
          yield event;
        }
        if (terminal?.type === "done") {
          answered = model;
          yield terminal;
          return;
        }
        const failure = terminal?.type === "error" ? terminal : ENDED_EARLY;
        lastFailure = {
          model,
          message: failure.message,
          code: failure.code,
        };
        // The provider's contract: the stream ends after `done` or `error`. One that ends
        // without either is a broken transport, not a model failure to fall back from.
        if (failure === ENDED_EARLY) {
          yield failure;
          return;
        }
        // After output the attempt is already the run's answer (F2's transcript rule).
        if (output) {
          yield failure;
          return;
        }
        const kind = failureKind(failure.code, failure.message);
        if (kind === "limited") {
          // One limited episode is one owner item (H-83); the run itself moves to the
          // next chain entry.
          const newlyLimited = limits?.markLimited(model) ?? true;
          if (newlyLimited && limits) {
            options.onLimited?.(model, limits.untilMs(model));
          }
          logger?.warn("fallback: the model is limited, falling back", {
            model: model.model,
            newlyLimited,
          });
          break;
        }
        if (kind === "final") {
          // A key problem or any other hard error is reported, never hidden.
          yield index > 0
            ? { ...failure, message: `${model.model}: ${failure.message}` }
            : failure;
          return;
        }
        if (attempt < RETRY_ATTEMPTS - 1 && !signal?.aborted) {
          await sleep(retryDelayMs);
          continue;
        }
        break;
      }
    }
    // Every model this card may use is limited until its reset: the card waits (H-83),
    // it does not fail. Checked over the whole chain, so a 429 that limited the first
    // model and an already-limited second one still waits instead of failing.
    if (chain.length > 0 && chain.every((m) => limits?.isLimited(m) === true)) {
      yield {
        type: "error",
        code: "rate_limited",
        message: "every model this card may use is limited until its reset",
      };
      return;
    }
    if (lastFailure) {
      yield {
        type: "error",
        code: lastFailure.code ?? "provider_error",
        message: `${lastFailure.model.model}: ${lastFailure.message}`,
      };
      return;
    }
    // The chain is empty or every entry lacked a provider: nothing ever ran.
    yield {
      type: "error",
      code: "provider_error",
      message: "the card has no model to run on",
    };
  }

  return {
    stream: (request) => run(request),
    get model() {
      return answered;
    },
  };
}

/** True when at least one model in the chain may run now (H-83). */
export function chainAvailable(
  chain: readonly ModelRef[],
  limits: ModelLimits,
): boolean {
  // An empty chain has no limited model; the run fails with `no_model`, not a wait.
  return !(chain.length > 0 && chain.every((m) => limits.isLimited(m)));
}

/**
 * A card run's resolved model with H-83's chain behind it: the loop sees one
 * `ResolvedModel`, and its stream retries and falls back inside. `resolve` is the Hub's
 * resolver for the owner; a chain entry it cannot resolve is a hop that never runs.
 */
export function resolvedWithFallbacks(
  chain: readonly ModelRef[],
  resolve: (ref: ModelRef) => ResolvedModel | null,
  options: {
    limits?: ModelLimits;
    onLimited?: (ref: ModelRef, untilMs: number | undefined) => void;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
    logger?: Logger;
  } = {},
): ResolvedModel | null {
  const first = chain.find((ref) => resolve(ref) !== null);
  if (!first) return null;
  const primary = resolve(first);
  if (!primary) return null;
  const run = streamWithFallbacks(chain, {
    providerFor: (ref) => {
      const resolved = resolve(ref);
      if (!resolved) return null;
      return {
        stream: (request) =>
          resolved.llm.stream({
            ...request,
            model: resolved.model,
            ...(resolved.temperature === undefined
              ? {}
              : { temperature: resolved.temperature }),
            ...(resolved.thinkingBudget === undefined
              ? {}
              : { thinkingBudget: resolved.thinkingBudget }),
          }),
      };
    },
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.onLimited ? { onLimited: options.onLimited } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  // F2's own fallback must not run on top of this chain: one switch, H-83's.
  const { fallbacks: _fallbacks, ...rest } = primary;
  const answered = (): string => run.model?.model ?? primary.model;
  return {
    ...rest,
    get model() {
      return answered();
    },
    llm: {
      stream: (request) => run.stream(request),
    },
  };
}
