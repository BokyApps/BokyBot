/** SEC-42: automated injection review of auto-generated skill drafts/merges. */
import { matchInjectionRules } from "../memory/profile.ts";

export function reviewSkillDraft(content: string): string[] {
  return matchInjectionRules(content);
}
