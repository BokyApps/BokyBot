/**
 * External Bot Bridge credentials: the bearer token an app authenticates with, and the
 * webhook secret the Hub signs its deliveries with.
 *
 * - A token is `boky_ext_` and 32 random bytes in base64url. The Hub stores only its
 *   SHA-256 (hex) and its first characters for display; the raw token is shown once.
 * - Verifying compares SHA-256 digests in constant time, so a timing difference can't walk
 *   a guess towards a stored digest.
 * - A webhook signature is `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>`, the
 *   timestamp being the `X-BokyBot-Timestamp` header (Unix seconds), so a receiver can
 *   reject a replayed delivery.
 */
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { BRIDGE_TOKEN_PATTERN, BRIDGE_TOKEN_PREFIX } from "@bokybot/protocol";

/** How many characters of a token `token_prefix` keeps: the prefix and four more. */
export const TOKEN_PREFIX_CHARS = BRIDGE_TOKEN_PREFIX.length + 4;

/** A new raw token. Show it once; store `hashToken(token)`. */
export function newBridgeToken(
  random: (n: number) => Uint8Array = randomBytes,
): string {
  return `${BRIDGE_TOKEN_PREFIX}${Buffer.from(random(32)).toString("base64url")}`;
}

/** A new raw webhook signing secret (32 random bytes, base64url). */
export function newWebhookSecret(
  random: (n: number) => Uint8Array = randomBytes,
): string {
  return Buffer.from(random(32)).toString("base64url");
}

/** The stored form of a token: its SHA-256, lowercase hex. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The display prefix kept beside the digest. Not enough to authenticate. */
export function tokenPrefixOf(token: string): string {
  return token.slice(0, TOKEN_PREFIX_CHARS);
}

/** Whether two hex digests are equal, in constant time for equal lengths. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * The bridge token in an `Authorization` header, or null when there is none or it is not
 * shaped like one. Only `Bearer`; never a cookie or a query parameter (they leak to logs).
 */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
  const token = match?.[1];
  if (token === undefined || !BRIDGE_TOKEN_PATTERN.test(token)) return null;
  return token;
}

/** The `X-BokyBot-Signature` value for one delivery. */
export function signWebhook(
  secret: string,
  timestamp: number,
  body: string,
): string {
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`, "utf8")
    .digest("hex");
  return `sha256=${mac}`;
}
