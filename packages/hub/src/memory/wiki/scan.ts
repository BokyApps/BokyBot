/**
 * OB-59: why text a bot wants a page to keep is refused, or null when it may be kept. This is
 * the injection scan profile memory applied to a note (SEC-25) and SEC-42 applies to a skill
 * draft, now that the wiki is where what a bot learns lives. A refused page never reaches the
 * wiki, so a later run cannot read an instruction override out of it. The message names the
 * rule, never the text. Hidden and control characters are not refused here: the store's own
 * `wikiBody()` strips them before a page is written (OB-21), so nothing can hide in one.
 *
 * OB-64: `staging.ts` scans a staged write again on approval, so a hand-edited row can't
 * install an injection the tool refused.
 */
import { matchInjectionRules } from "../profile.ts";

export function wikiTextProblem(raw: string): string | null {
  const [rule] = matchInjectionRules(raw);
  return rule !== undefined
    ? `the text looks like ${rule}, which the wiki doesn't keep`
    : null;
}
