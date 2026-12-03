import { z } from "zod";

/*
 * The secret primitives that both `secrets.ts` (P-08) and `vault.ts` (SV-01) build on, in
 * their own module so the two can import each other's schemas without a cycle.
 */

/** Longest value `secret.submit` takes: room for a PEM key or a long token, not a file. */
export const SECRET_VALUE_MAX = 16 * 1024;

/**
 * OB-92: the longest password the card types into a terminal: `terminal_send`'s 16,384
 * characters of text, less the Enter the node adds. SV-12: a sudo password the Vault keeps
 * has the same cap, so a saved one can always be typed.
 */
export const MAX_TERMINAL_SECRET_CHARS = 16_383;

/**
 * A host a secret may be sent to: a DNS name or an IPv4 address, lowercase, with an
 * optional port. No scheme, path or userinfo, so the card shows exactly where it goes.
 * It must also be the host a URL parser would connect to: `0x7f.1`, `2130706433` and
 * `0177.0.0.1` all mean 127.0.0.1, and a card must not show loopback as something else.
 */
export const SecretHost = z
  .string()
  .max(260)
  .regex(
    /^(?=[^:]{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[1-9][0-9]{0,4})?$/,
    "a lowercase host name, with an optional port",
  )
  .refine((h) => Number(h.split(":")[1] ?? 1) <= 65_535, "a port up to 65535")
  .refine(isCanonicalHost, "a host written the way a URL parser reads it");

function isCanonicalHost(h: string): boolean {
  try {
    return new URL(`https://${h}`).hostname === h.split(":")[0];
  } catch {
    return false;
  }
}

/**
 * A handle to a secret in the vault: what the model holds instead of the value (H-61). It
 * opens nothing by itself: the Hub dereferences it only for its user, and only for the use
 * it was given for.
 */
export const SecretHandle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);
export type SecretHandle = z.infer<typeof SecretHandle>;
