/** External Bot Bridge credentials: SHA-256 bearer token digests and HMAC-SHA256 webhook signatures. */
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { BRIDGE_TOKEN_PATTERN, BRIDGE_TOKEN_PREFIX } from "@bokybot/protocol";

export const TOKEN_PREFIX_CHARS = BRIDGE_TOKEN_PREFIX.length + 4;

export const newBridgeToken = (
  random: (n: number) => Uint8Array = randomBytes,
): string =>
  `${BRIDGE_TOKEN_PREFIX}${Buffer.from(random(32)).toString("base64url")}`;

export const newWebhookSecret = (
  random: (n: number) => Uint8Array = randomBytes,
): string => Buffer.from(random(32)).toString("base64url");

export const hashToken = (token: string): string =>
  createHash("sha256").update(token, "utf8").digest("hex");

export const tokenPrefixOf = (token: string): string =>
  token.slice(0, TOKEN_PREFIX_CHARS);

export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function bearerToken(header: string | undefined): string | null {
  const token =
    header !== undefined
      ? /^Bearer[ ]+(\S+)[ ]*$/i.exec(header)?.[1]
      : undefined;
  return token !== undefined && BRIDGE_TOKEN_PATTERN.test(token) ? token : null;
}

export const signWebhook = (
  secret: string,
  timestamp: number,
  body: string,
): string =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;
