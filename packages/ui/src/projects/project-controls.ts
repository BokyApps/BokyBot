/**
 * The token-cap field of Project Mode's controls (U-41), as pure helpers so the parser can be
 * tested on its own. Every other control sends P-11's params straight from the view.
 */
import { ProjectLimits } from "@bokybot/protocol";

export type TokenCapParse =
  | { ok: true; tokenCap?: number }
  | { ok: false; error: string };

/**
 * Reads the token-cap field. Empty is "no cap" (H-76's default, and how the owner clears it);
 * anything but a plain whole number inside P-11's bounds is refused with the rule, never the
 * value, so no float, exponent or hex literal ever travels as a cap.
 */
export function parseTokenCap(raw: string): TokenCapParse {
  const text = raw.trim();
  if (text === "") return { ok: true };
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!ProjectLimits.shape.tokenCap.safeParse(value).success) {
    return {
      ok: false,
      error:
        "Use a whole number of tokens from 1 to 1,000,000,000,000, or leave it empty for no cap.",
    };
  }
  return { ok: true, tokenCap: value };
}

/**
 * The limits to send for a cap: the current ones with `tokenCap` replaced, or left out for no
 * cap, since `project.setLimits` replaces the limits and an absent cap removes it (P-11).
 */
export function limitsWithTokenCap(
  limits: ProjectLimits,
  tokenCap: number | undefined,
): ProjectLimits {
  const { tokenCap: _old, ...rest } = limits;
  return tokenCap === undefined ? rest : { ...rest, tokenCap };
}
