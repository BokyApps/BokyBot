/**
 * Shareable brains: an owner lends just a brain to other Hub users, never its key.
 *
 * A grant names the brain, who may use it, an optional model subset and optional
 * per-person USD caps. Nothing here can carry a credential: the key stays in the
 * owner's vault and the Hub resolves it only while a grant authorizes the caller.
 */
import { z } from "zod";
import { LIMITS, Timestamp } from "./common.ts";
import { BrainRef } from "./domain.ts";
import { BrainShareId, UserId } from "./ids.ts";

/** `ErrorInfo.code` of a run refused or halted because its shared-brain budget is used up. */
export const BRAIN_SPEND_CAP_ERROR_CODE = "brain_spend_cap_exceeded" as const;

/** `ErrorInfo.code` when a capped share is asked for a model whose price isn't known. */
export const BRAIN_PRICE_UNKNOWN_ERROR_CODE = "brain_price_unknown" as const;

/** `ErrorInfo.code` when the grant no longer covers this person or model. */
export const BRAIN_SHARE_DENIED_ERROR_CODE = "brain_share_denied" as const;

export const BRAIN_SHARE_LIMITS = {
  sharesPerBrain: 64,
  allowedModels: 256,
  maxUsd: 1_000_000,
} as const;

export const BrainShareTargetKind = z.enum(["user", "all_members"]);
export type BrainShareTargetKind = z.infer<typeof BrainShareTargetKind>;

/** A USD spend cap. `0` pauses the recipient without removing the share. */
export const BrainSpendLimitUsd = z
  .number()
  .nonnegative()
  .max(BRAIN_SHARE_LIMITS.maxUsd);

const AllowedModels = z
  .array(z.string().min(1).max(LIMITS.name))
  .min(1)
  .max(BRAIN_SHARE_LIMITS.allowedModels);

const BrainKey = z.string().min(3).max(160);
const Usd = z.number().nonnegative();
const Count = z.number().int().nonnegative();
const PersonName = z.string().max(LIMITS.name);

/** A stored grant (`brain_shares`). */
export const BrainShare = z.object({
  id: BrainShareId,
  brainId: BrainKey,
  ownerUserId: UserId,
  targetKind: BrainShareTargetKind,
  targetUserId: UserId.optional(),
  /** Null: every model the owner has turned on. */
  allowedModels: AllowedModels.nullable(),
  dailyLimitUsd: BrainSpendLimitUsd.nullable(),
  monthlyLimitUsd: BrainSpendLimitUsd.nullable(),
  tosRiskAckAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BrainShare = z.infer<typeof BrainShare>;

/** A grant as its owner sees it. */
export const BrainShareView = BrainShare.omit({ ownerUserId: true }).extend({
  brain: BrainRef,
  /** The recipient's display name; absent for all members. */
  targetName: PersonName.optional(),
});
export type BrainShareView = z.infer<typeof BrainShareView>;

/** Someone a brain can be shared with: just enough to pick them. */
export const BrainShareRecipient = z.object({
  userId: UserId,
  displayName: PersonName,
});
export type BrainShareRecipient = z.infer<typeof BrainShareRecipient>;

/** One person's spend on a shared brain in the current UTC day and month, against their caps. */
export const BrainBudget = z.object({
  dailyLimitUsd: BrainSpendLimitUsd.nullable(),
  monthlyLimitUsd: BrainSpendLimitUsd.nullable(),
  dailySpentUsd: Usd,
  monthlySpentUsd: Usd,
  /** Null: no cap for that window. */
  dailyRemainingUsd: Usd.nullable(),
  monthlyRemainingUsd: Usd.nullable(),
});
export type BrainBudget = z.infer<typeof BrainBudget>;

/** Who shares a brain with the viewer, and what they may still spend on it. */
export const BrainSharedBy = z.object({
  ownerName: PersonName,
  budget: BrainBudget,
});
export type BrainSharedBy = z.infer<typeof BrainSharedBy>;

export const BrainShareListParams = z.object({ brain: BrainRef.optional() });

export const BrainShareListResult = z.object({
  shares: z.array(BrainShareView).max(4096),
  recipients: z.array(BrainShareRecipient).max(1024),
});

export const BrainShareUpsertParams = z
  .object({
    brain: BrainRef,
    targetKind: BrainShareTargetKind,
    targetUserId: UserId.optional(),
    allowedModels: AllowedModels.nullable().default(null),
    dailyLimitUsd: BrainSpendLimitUsd.nullable().default(null),
    monthlyLimitUsd: BrainSpendLimitUsd.nullable().default(null),
    /** The owner accepts the account-ban risk of sharing a personal subscription. */
    confirmTosRisk: z.boolean().optional(),
  })
  .refine((p) => (p.targetKind === "user") === (p.targetUserId !== undefined), {
    path: ["targetUserId"],
    message: "name a user for a user share, and none for all members",
  });
export type BrainShareUpsertParams = z.infer<typeof BrainShareUpsertParams>;

export const BrainShareRemoveParams = z.object({ shareId: BrainShareId });

/** What one recipient has spent on one of the owner's brains. */
export const BrainRecipientSpend = BrainBudget.extend({
  userId: UserId,
  displayName: PersonName,
  /** False once their access was removed: past spend stays visible. */
  active: z.boolean(),
  totalSpentUsd: Usd,
  inputTokens: Count,
  outputTokens: Count,
  cachedInputTokens: Count,
  runCount: Count,
});
export type BrainRecipientSpend = z.infer<typeof BrainRecipientSpend>;

export const OwnedBrainSpend = z.object({
  brainId: BrainKey,
  label: z.string().max(LIMITS.name),
  dailySpentUsd: Usd,
  monthlySpentUsd: Usd,
  totalSpentUsd: Usd,
  recipients: z.array(BrainRecipientSpend).max(1024),
});
export type OwnedBrainSpend = z.infer<typeof OwnedBrainSpend>;

export const ReceivedBrainBudget = z.object({
  brainId: BrainKey,
  label: z.string().max(LIMITS.name),
  ownerName: PersonName,
  budget: BrainBudget,
});
export type ReceivedBrainBudget = z.infer<typeof ReceivedBrainBudget>;

export const BrainSpendSummaryParams = z.object({ brain: BrainRef.optional() });

export const BrainSpendSummary = z.object({
  /** The caller's own brains, broken down by the people they share them with. */
  owned: z.array(OwnedBrainSpend).max(256),
  /** Brains others share with the caller: only the caller's own numbers. */
  received: z.array(ReceivedBrainBudget).max(256),
});
export type BrainSpendSummary = z.infer<typeof BrainSpendSummary>;

export function makeBrainBudget(input: {
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  dailySpentUsd: number;
  monthlySpentUsd: number;
}): BrainBudget {
  const left = (limit: number | null, spent: number) =>
    limit === null ? null : Math.max(0, limit - spent);
  return {
    ...input,
    dailyRemainingUsd: left(input.dailyLimitUsd, input.dailySpentUsd),
    monthlyRemainingUsd: left(input.monthlyLimitUsd, input.monthlySpentUsd),
  };
}

/** True when either window's cap is used up. */
export function isBrainBudgetSpent(budget: BrainBudget): boolean {
  return budget.dailyRemainingUsd === 0 || budget.monthlyRemainingUsd === 0;
}
