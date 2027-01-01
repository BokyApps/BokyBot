/**
 * Spend on shared brains: every model call a recipient makes is authorized again, refused
 * once a cap is used up, and priced into the ledger, whether a run made it or a helper did.
 */
import {
  type BotId,
  BRAIN_PRICE_UNKNOWN_ERROR_CODE,
  BRAIN_SHARE_DENIED_ERROR_CODE,
  BRAIN_SPEND_CAP_ERROR_CODE,
  type BrainBudget,
  type BrainShare,
  type ModelPricing,
  makeBrainBudget,
  type Provider,
  type ProviderId,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { formatMoney, moneyOf } from "../agent/prices.ts";
import type { Logger } from "../log.ts";
import { brainSpendWindows, type Storage } from "../storage/index.ts";
import { brainAccess, type ReceivedBrain } from "./brain-access.ts";
import type { LlmEvent, LlmProvider, LlmRequest } from "./types.ts";

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_ATTACHMENT = 1_000;

export interface BrainSpendRefusal {
  code:
    | typeof BRAIN_SPEND_CAP_ERROR_CODE
    | typeof BRAIN_PRICE_UNKNOWN_ERROR_CODE
    | typeof BRAIN_SHARE_DENIED_ERROR_CODE;
  message: string;
}

/** What a run needs from a shared brain: a cap check, and the adapter that bills to it. */
export interface SharedBrainUse {
  /** Why the next call would be refused now, counting everything this run spent so far. */
  check(): BrainSpendRefusal | null;
  llmFor(runId: RunId): LlmProvider;
}

export interface BrainSpendOptions {
  storage: Pick<Storage, "providers" | "brainShares"> &
    Partial<Pick<Storage, "users">>;
  logger: Pick<Logger, "error">;
  now: () => number;
  /** Brings the provider's published prices up to date before a call is priced. */
  refreshPricing: (provider: Provider) => Promise<void>;
  pricingOf: (provider: Provider, model: string) => ModelPricing | undefined;
}

type UsageEvent = Extract<LlmEvent, { type: "usage" }>;
type CallTokens = Omit<UsageEvent, "type" | "reasoningEffort">;

const isCapped = (share: BrainShare) =>
  share.dailyLimitUsd !== null || share.monthlyLimitUsd !== null;

function promptTokens(request: LlmRequest): number {
  let chars = JSON.stringify(request.tools ?? []).length;
  let attachments = 0;
  for (const m of request.messages) {
    chars += m.content.length;
    if (m.role === "assistant" && m.toolCalls) {
      chars += JSON.stringify(m.toolCalls).length;
    }
    if (m.role === "user") {
      attachments += (m.images?.length ?? 0) + (m.audio?.length ?? 0);
    }
  }
  return (
    Math.ceil(chars / CHARS_PER_TOKEN) + attachments * TOKENS_PER_ATTACHMENT
  );
}

function outputChars(event: LlmEvent): number {
  if (event.type === "text" || event.type === "reasoning") {
    return event.text.length;
  }
  if (event.type === "tool_call") {
    return event.name.length + JSON.stringify(event.args).length;
  }
  return 0;
}

/** What `userId` has spent under a grant in this UTC day and month, against its caps. */
export function brainBudgetOf(
  storage: Pick<Storage, "brainShares">,
  userId: UserId,
  share: BrainShare,
  now: number,
): BrainBudget {
  const spent = storage.brainShares.spent(
    userId,
    share.brainId,
    brainSpendWindows(now),
  );
  return makeBrainBudget({
    dailyLimitUsd: share.dailyLimitUsd,
    monthlyLimitUsd: share.monthlyLimitUsd,
    dailySpentUsd: spent.dailyUsd,
    monthlySpentUsd: spent.monthlyUsd,
  });
}

export function createBrainSpend(options: BrainSpendOptions) {
  const { storage, logger, now } = options;
  /** M5: in-flight spend reservations keyed by `brainId\0consumerUserId` so parallel calls cannot overshoot tight caps. */
  const reserved = new Map<string, number>();
  const reserveKey = (brainId: string, userId: UserId): string =>
    `${brainId}\0${userId}`;
  const reservedFor = (brainId: string, userId: UserId): number =>
    reserved.get(reserveKey(brainId, userId)) ?? 0;
  const adjustReserved = (
    brainId: string,
    userId: UserId,
    deltaUsd: number,
  ): void => {
    if (deltaUsd === 0) return;
    const key = reserveKey(brainId, userId);
    const next = Math.max(0, (reserved.get(key) ?? 0) + deltaUsd);
    if (next <= 1e-12) reserved.delete(key);
    else reserved.set(key, next);
  };

  const ownerName = (share: BrainShare): string =>
    storage.users?.get(share.ownerUserId)?.displayName ?? "its owner";

  function effectiveBudget(userId: UserId, share: BrainShare): BrainBudget {
    const spent = storage.brainShares.spent(
      userId,
      share.brainId,
      brainSpendWindows(now()),
    );
    const inflight = reservedFor(share.brainId, userId);
    return makeBrainBudget({
      dailyLimitUsd: share.dailyLimitUsd,
      monthlyLimitUsd: share.monthlyLimitUsd,
      dailySpentUsd: spent.dailyUsd + inflight,
      monthlySpentUsd: spent.monthlyUsd + inflight,
    });
  }

  function capRefusal(
    userId: UserId,
    share: BrainShare,
    label: string,
  ): BrainSpendRefusal | null {
    if (!isCapped(share)) return null;
    const budget = effectiveBudget(userId, share);
    const window =
      budget.monthlyRemainingUsd === 0
        ? { name: "monthly", limit: budget.monthlyLimitUsd, resets: "month" }
        : budget.dailyRemainingUsd === 0
          ? { name: "daily", limit: budget.dailyLimitUsd, resets: "day" }
          : null;
    if (!window) return null;
    return {
      code: BRAIN_SPEND_CAP_ERROR_CODE,
      message: `your ${window.name} limit of ${formatMoney(window.limit ?? 0)} on the shared brain "${label}" is used up; it resets at the start of the next UTC ${window.resets}, or ask ${ownerName(share)} to raise it`,
    };
  }

  function sharedAccess(
    userId: UserId,
    providerId: ProviderId,
    model: string,
  ): ReceivedBrain | BrainSpendRefusal {
    const access = brainAccess(storage, userId, providerId);
    if (!access?.share || !access.models.includes(model)) {
      return {
        code: BRAIN_SHARE_DENIED_ERROR_CODE,
        message:
          "this brain is no longer shared with you for that model; pick another brain for this bot",
      };
    }
    return { ...access, share: access.share };
  }

  function check(
    userId: UserId,
    providerId: ProviderId,
    model: string,
  ): BrainSpendRefusal | null {
    const access = sharedAccess(userId, providerId, model);
    if ("code" in access) return access;
    return capRefusal(userId, access.share, access.provider.name);
  }

  /** Wraps the owner's adapter for one recipient. Every call through it is checked and billed. */
  function meter(
    base: LlmProvider,
    use: {
      userId: UserId;
      providerId: ProviderId;
      botId?: BotId | undefined;
      runId?: RunId | undefined;
    },
  ): LlmProvider {
    async function* stream(request: LlmRequest): AsyncGenerator<LlmEvent> {
      const access = sharedAccess(use.userId, use.providerId, request.model);
      if ("code" in access) {
        yield { type: "error", ...access };
        return;
      }
      const { provider } = access;
      await options.refreshPricing(provider);
      const pricing = options.pricingOf(provider, request.model);
      // The await above may have outlived a cap or the grant itself.
      const refusal = check(use.userId, use.providerId, request.model);
      if (refusal) {
        yield { type: "error", ...refusal };
        return;
      }
      if (isCapped(access.share) && !pricing && provider.auth !== "none") {
        yield {
          type: "error",
          code: BRAIN_PRICE_UNKNOWN_ERROR_CODE,
          message: `the price of ${request.model} isn't known, so your spend limit can't be kept; pick another model or ask ${ownerName(access.share)} to remove the limit`,
        };
        return;
      }

      // M5: Atomically reserve estimated call cost before streaming so concurrent calls
      // cannot race past a tight daily or monthly cap.
      let reservedUsd = 0;
      if (isCapped(access.share) && pricing) {
        const price = {
          input: pricing.input,
          output: pricing.output,
          cachedInput: pricing.cached ?? pricing.input,
          ...(pricing.cacheWrite !== undefined
            ? { cacheWrite: pricing.cacheWrite }
            : {}),
        };
        const budget = effectiveBudget(use.userId, access.share);
        const remainingCandidates = [
          budget.dailyRemainingUsd,
          budget.monthlyRemainingUsd,
        ].filter((v): v is number => v !== null);
        const remaining =
          remainingCandidates.length > 0
            ? Math.min(...remainingCandidates)
            : Number.POSITIVE_INFINITY;
        const promptCost = moneyOf(
          { inputTokens: promptTokens(request), outputTokens: 0 },
          price,
        ).total;
        if (promptCost > remaining + 1e-12) {
          const cap = capRefusal(use.userId, access.share, provider.name) ?? {
            code: BRAIN_SPEND_CAP_ERROR_CODE,
            message: `your spend limit on the shared brain "${provider.name}" is used up; ask ${ownerName(access.share)} to raise it`,
          };
          yield { type: "error", ...cap };
          return;
        }
        const estimated = moneyOf(
          {
            inputTokens: promptTokens(request),
            outputTokens: Math.min(request.maxTokens ?? 1024, 4096),
          },
          price,
        ).total;
        reservedUsd = Math.max(
          promptCost,
          Math.min(remaining, Math.max(estimated, 0.0001)),
        );
        adjustReserved(access.share.brainId, use.userId, reservedUsd);
      }

      let reported: CallTokens | undefined;
      let resolvedModel: string | undefined;
      let written = 0;
      let refusedUpstream = false;
      let billed = false;
      const bill = () => {
        if (billed) return;
        billed = true;
        // A call stopped halfway reports no usage but was still billed: estimate it.
        const tokens =
          reported ??
          (refusedUpstream
            ? undefined
            : {
                inputTokens: promptTokens(request),
                outputTokens: Math.ceil(written / CHARS_PER_TOKEN),
              });
        const billedModel = resolvedModel ?? request.model;
        const effectivePricing =
          pricing ??
          (resolvedModel
            ? options.pricingOf(provider, resolvedModel)
            : undefined);
        if (tokens) record(access, billedModel, tokens, effectivePricing);
        if (reservedUsd > 0) {
          adjustReserved(access.share.brainId, use.userId, -reservedUsd);
          reservedUsd = 0;
        }
      };
      try {
        for await (const event of base.stream(request)) {
          if (event.type === "usage") {
            reported = event;
            if (event.resolvedModel) resolvedModel = event.resolvedModel;
          } else if (event.type === "done" && event.resolvedModel) {
            resolvedModel = event.resolvedModel;
          }
          written += outputChars(event);
          if (event.type === "error" && written === 0) refusedUpstream = true;
          // Readers stop at the last event and check the cap next, so bill before it.
          if (event.type === "done" || event.type === "error") bill();
          yield event;
        }
      } finally {
        bill();
      }
    }

    function record(
      access: ReceivedBrain,
      model: string,
      tokens: CallTokens,
      pricing: ModelPricing | undefined,
    ): void {
      const price = pricing && {
        input: pricing.input,
        output: pricing.output,
        cachedInput: pricing.cached ?? pricing.input,
        ...(pricing.cacheWrite !== undefined
          ? { cacheWrite: pricing.cacheWrite }
          : {}),
      };
      try {
        storage.brainShares.addSpend({
          brainId: access.share.brainId,
          ownerUserId: access.share.ownerUserId,
          consumerUserId: use.userId,
          runId: use.runId,
          botId: use.botId,
          model,
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          cachedInputTokens: tokens.cachedInputTokens ?? 0,
          costUsd: moneyOf(tokens, price).total,
          at: now(),
        });
      } catch (e) {
        logger.error("could not record a shared brain's spend", {
          brainId: access.share.brainId,
          error: e instanceof Error ? e.name : typeof e,
        });
      }
    }

    return { stream };
  }

  return { check, meter };
}
