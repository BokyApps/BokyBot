/**
 * A destructive approval needs a confirmed user before the app sends it (SEC-30, T3.09).
 *
 * A phone that is lost but unlocked shows the approval card, and one thumb on "Approve" is
 * enough to run `rm -rf ~` on the owner's machine. The Hub asks for a decision; the *app* is
 * the one that can ask the operating system whether the person in front of it is the owner:
 * a biometric prompt (the mobile shell's bridge) or a passkey ceremony (the web app, where
 * the Hub's own re-auth does `userVerification: "required"`).
 *
 * The rule lives here so every app asks the same way: a decision that *approves* a
 * destructive call needs a confirmation first. A denial never does — refusing must always
 * be possible, even when the confirmation is broken, or the call would sit there until it
 * expired.
 */
import type { Approval } from "@bokybot/protocol";

/**
 * Whether this decision needs the person to confirm it's them first.
 *
 * Only an approval asks: a denial is always let through, so a missing or failing
 * confirmation can never hold a refusal back. RD-06's `self_entry` is the same — it
 * refuses by other means (nothing is filled, nothing is approved), so it is never gated.
 */
export function needsUserConfirmation(
  approval: Approval,
  decision: "approve" | "deny" | "self_entry",
): boolean {
  return (
    decision === "approve" &&
    approval.risk === "destructive" &&
    approval.permissionGrant === undefined
  );
}
