/**
 * The automated injection review of an auto-generated skill (SEC-42, T4.07, INV-14): a
 * learning-loop draft (H-42) or a curator merge (K-03). Either is model output that may have
 * read untrusted text, so it can carry instructions that were injected rather than earned.
 *
 * It uses memory's rules (SEC-25): shapes a skill has no reason to contain either. A skill *is*
 * a set of instructions, so a match flags the draft rather than refusing it; only the owner's
 * approval of the exact text installs it, flagged or not. A finding names the rule, never the
 * matched text: it may be a credential.
 */
import { matchInjectionRules } from "../memory/profile.ts";

/** The names of the rules `content` matches, in rule order; empty when it reads clean. */
export function reviewSkillDraft(content: string): string[] {
  return matchInjectionRules(content);
}
