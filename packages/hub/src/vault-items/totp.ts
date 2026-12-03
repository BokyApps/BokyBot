/**
 * RFC 6238 TOTP (SV-02): the code a login's MFA seed produces now, and the URI or bare
 * seed a person pastes into the card. The Hub computes it for its owner (`vault.reveal`)
 * and, later, for a bot's sign-in (SV-06); the seed never leaves the Hub.
 *
 * No dependency: `node:crypto`'s HMAC and a base32 decoder are the whole algorithm
 * (RFC 4226's HOTP, then RFC 6238's time step). Every parse failure returns null: a
 * message can never carry the seed (AGENTS.md §4, "never leak in an error message").
 */
import { createHmac } from "node:crypto";

/** The HMAC a seed names. `SHA1` is the default every authenticator app uses. */
export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

export interface TotpConfig {
  /** The shared key, decoded from base32. */
  readonly secret: Uint8Array;
  /** 6 to 8, as `VaultTotpCode` carries. */
  readonly digits: number;
  /** Seconds one code lasts, 1 to 300. */
  readonly period: number;
  readonly algorithm: TotpAlgorithm;
}

/** What a code that works now looks like to `vault.reveal`. */
export interface TotpNow {
  code: string;
  period: number;
  /** When this code stops working (epoch ms). */
  validUntil: number;
}

export const TOTP_DIGITS = { min: 6, max: 8 } as const;
export const TOTP_PERIOD = { min: 1, max: 300 } as const;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ALGORITHMS: readonly TotpAlgorithm[] = ["SHA1", "SHA256", "SHA512"];

/**
 * Decodes RFC 4648 base32 as authenticator apps print it: upper or lower case, spaces and
 * dashes allowed anywhere, padding optional. Null for anything that isn't a whole number
 * of bytes (a truncated group would otherwise decode as a different, shorter key).
 */
export function decodeBase32(input: string): Uint8Array | null {
  const text = input.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  if (text.length === 0) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const index = BASE32.indexOf(ch);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
      // Keep only the bits not yet consumed, so the shift above stays small.
      value &= (1 << bits) - 1;
    }
  }
  // A leftover group of five bits or more was a partial character: refuse it. Fewer than
  // five are the padding bits RFC 4648 allows to be dropped.
  if (bits >= 5) return null;
  return Uint8Array.from(out);
}

/** RFC 4226's HOTP for `counter`, as the `digits`-long decimal string. */
function hotp(config: TotpConfig, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(config.algorithm.toLowerCase(), config.secret)
    .update(message)
    .digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const truncated =
    ((mac[offset] ?? 0) & 0x7f) * 0x1000000 +
    ((mac[offset + 1] ?? 0) << 16) +
    ((mac[offset + 2] ?? 0) << 8) +
    (mac[offset + 3] ?? 0);
  const code = String(truncated % 10 ** config.digits);
  return code.padStart(config.digits, "0");
}

/** The code for `at` (epoch ms) under `config`. */
export function totpCode(config: TotpConfig, at: number): string {
  return hotp(config, Math.floor(at / 1000 / config.period));
}

/** The code for `at`, with its period and the moment it stops working. */
export function totpNow(config: TotpConfig, at: number): TotpNow {
  const step = Math.floor(at / 1000 / config.period);
  return {
    code: hotp(config, step),
    period: config.period,
    validUntil: (step + 1) * config.period * 1000,
  };
}

/**
 * A bare base32 seed or an `otpauth://totp/…` URI, as a config. Null when the input is
 * neither: an unparseable seed is a card error, never an exception that could print it.
 */
export function parseTotp(input: string): TotpConfig | null {
  const text = input.trim();
  if (text.length === 0) return null;
  if (/^otpauth:/i.test(text)) return parseUri(text);
  const secret = decodeBase32(text);
  if (!secret || secret.length === 0) return null;
  return { secret, digits: 6, period: 30, algorithm: "SHA1" };
}

function parseUri(text: string): TotpConfig | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "otpauth:" || url.host.toLowerCase() !== "totp") {
    return null;
  }
  const secretText = url.searchParams.get("secret");
  if (secretText === null) return null;
  const secret = decodeBase32(secretText);
  if (!secret || secret.length === 0) return null;
  const digits = parseDigits(url.searchParams.get("digits"));
  const period = parsePeriod(url.searchParams.get("period"));
  const algorithm = parseAlgorithm(url.searchParams.get("algorithm"));
  if (digits === null || period === null || algorithm === null) return null;
  return { secret, digits, period, algorithm };
}

function parseDigits(raw: string | null): number | null {
  if (raw === null) return 6;
  if (!/^[0-9]{1,2}$/.test(raw)) return null;
  const digits = Number(raw);
  return digits >= TOTP_DIGITS.min && digits <= TOTP_DIGITS.max ? digits : null;
}

function parsePeriod(raw: string | null): number | null {
  if (raw === null) return 30;
  if (!/^[0-9]{1,4}$/.test(raw)) return null;
  const period = Number(raw);
  return period >= TOTP_PERIOD.min && period <= TOTP_PERIOD.max ? period : null;
}

function parseAlgorithm(raw: string | null): TotpAlgorithm | null {
  if (raw === null) return "SHA1";
  const upper = raw.toUpperCase();
  return ALGORITHMS.find((a) => a === upper) ?? null;
}

/** A seed as a live code, or null when it isn't one. `at` is the injected clock. */
export function totpAt(input: string, at: number): TotpNow | null {
  const config = parseTotp(input);
  return config ? totpNow(config, at) : null;
}
