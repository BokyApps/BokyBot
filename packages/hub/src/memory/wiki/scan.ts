/** OB-59: injection scan shared with memory notes and skill drafts. */
import { matchInjectionRules } from "../profile.ts";

export function wikiTextProblem(raw: string): string | null {
  const [rule] = matchInjectionRules(raw);
  return rule !== undefined
    ? `the text looks like ${rule}, which the wiki doesn't keep`
    : null;
}
