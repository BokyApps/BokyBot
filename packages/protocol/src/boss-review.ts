// The reason is already persisted on v127. Keep old cards readable across upgrades.
export const APPROVAL_UNAVAILABLE_LEAD =
  "The Approval brain wasn't available to review this automatically";
export const APPROVAL_NEEDS_CHECK_LEAD =
  "The Approval brain leaves this one to you";
export const APPROVAL_UNCLEAR_LEAD =
  "The Approval brain's reply was unclear or incomplete";

export type ApprovalReviewKind =
  | "deny"
  | "unavailable"
  | "needs-check"
  | "unclear";
export type BossReviewKind = ApprovalReviewKind;

const leads = [
  [
    "unavailable",
    APPROVAL_UNAVAILABLE_LEAD,
    "Boss couldn't review this high-impact action right now",
    "Boss wasn't available to review this automatically",
  ],
  [
    "needs-check",
    APPROVAL_NEEDS_CHECK_LEAD,
    "Boss cannot approve this high-impact action",
    "Boss cannot reliably verify",
    "Boss leaves this one to you",
  ],
  [
    "unclear",
    APPROVAL_UNCLEAR_LEAD,
    "Boss gave an unclear",
    "Boss's reply was unclear or incomplete",
  ],
] as const;

export function approvalReviewKind(reason: string): ApprovalReviewKind {
  const text = reason.trimStart();
  for (const [kind, ...prefixes] of leads) {
    if (prefixes.some((prefix) => text.startsWith(prefix))) return kind;
  }
  return "deny";
}
export const bossReviewKind = approvalReviewKind;
