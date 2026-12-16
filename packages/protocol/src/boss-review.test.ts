import { expect, test } from "bun:test";
import {
  approvalReviewKind,
  type BossReviewKind,
  bossReviewKind,
} from "./index.ts";

const cases: Record<BossReviewKind, string[]> = {
  unavailable: [
    "The Approval brain wasn't available to review this automatically",
    "Boss couldn't review this high-impact action right now",
    "Boss wasn't available to review this automatically",
  ],
  "needs-check": [
    "The Approval brain leaves this one to you",
    "Boss cannot approve this high-impact action",
    "Boss cannot reliably verify",
    "Boss leaves this one to you",
  ],
  unclear: [
    "The Approval brain's reply was unclear or incomplete",
    "Boss gave an unclear",
    "Boss's reply was unclear or incomplete",
  ],
  deny: [
    "This could wipe your home folder",
    "Approval brain says: Boss cannot reliably verify",
  ],
};
for (const [kind, prefixes] of Object.entries(cases) as [
  BossReviewKind,
  string[],
][]) {
  test(`current and stored review reasons classify as ${kind}`, () => {
    for (const prefix of prefixes) {
      expect(approvalReviewKind(`  ${prefix}. More detail.`)).toBe(kind);
      expect(bossReviewKind(prefix)).toBe(kind);
    }
  });
}
