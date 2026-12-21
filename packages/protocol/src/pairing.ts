import { z } from "zod";
import { Timestamp } from "./common.ts";
import { DeviceId, UserId } from "./ids.ts";
import {
  Ed25519PublicKey,
  Ed25519Signature,
  KeyFingerprint,
  sha256Hex,
} from "./signing.ts";
import { canonicalJson } from "./tools.ts";

/*
 * Joining a device and what gets signed (P-07, for H-12 and N-05). Threat model PR-10, PR-12,
 * T1.03, T2.01–T2.04.
 *
 * A device joins by **signing in**, RFC 8628 style (decided 2026-10-08): no pairing secret
 * travels from the device to the Hub. The node makes its own key and asks to be registered;
 * a signed-in user approves it in a browser after checking the key fingerprint the node shows.
 *
 *   node                                             Hub                     user's browser
 *    │── node.hello ─────────────────────────────────►│
 *    │◄────────────── { nonce: hubNonce, hubKeyId } ──│
 *    │── device.register { publicKey, nodeNonce,   ──►│
 *    │                     name, sig }                │  sig proves the private key, for this
 *    │◄── { userCode, verificationUri, hub, … } ──────│  connection and this Hub key
 *    │   prints userCode, URL and its own key's       │
 *    │   fingerprint                                  │◄── device.lookup { userCode } ──│
 *    │                                                │─── { name, keyFingerprint } ───►│
 *    │                                                │◄── device.approve { userCode,  ─│
 *    │                                                │     keyFingerprint }  (must match)
 *    │── device.poll ────────────────────────────────►│
 *    │◄── { status: "approved", certificate, … } ─────│
 *    │── node.auth { method: "device-sig", … } ──────►│  registering never authenticates
 *
 * Why the fingerprint check closes the P-07 review's Medium: a TLS-terminating proxy can
 * register *its own* key, but then the fingerprint the browser shows is the proxy's, not the
 * one on the node's screen, and the approval names the fingerprint it approves. There is no
 * code a proxy could take and replay: the user code only points at a pending request, and
 * approving it binds the device to the approving user's account.
 *
 * Every signature is Ed25519 over the UTF-8 of `canonicalJson` (RFC 8785 style) of an
 * object whose `purpose` names what is signed and its version. The purposes differ, so a
 * signature made for one step can't be replayed as another.
 */

export const SIGNING_PURPOSE = {
  session: "bokybot/session/v0",
  nodeAuth: "bokybot/node.auth/v0",
  deviceRegister: "bokybot/device.register/v0",
  devicePoll: "bokybot/device.poll/v0",
  deviceEnroll: "bokybot/device.enroll/v0",
  /** Desktop Local Hub loopback-only one-time bootstrap enrollment proof. */
  deviceLocalBootstrap: "bokybot/device.local-bootstrap/v0",
  /** RA-02: the Hub's per-connection key the node seals its credentials to. */
  deviceEnrollKey: "bokybot/device.enrollKey/v0",
  deviceCheck: "bokybot/device-check/v0",
  toolCall: "bokybot/tool.call/v0",
  deviceCertificate: "bokybot/device-cert/v0",
  llmProxy: "bokybot/llm-proxy/v0",
} as const;

const encoder = new TextEncoder();
const signingInput = (o: Record<string, unknown>): Uint8Array =>
  encoder.encode(canonicalJson(o));

/**
 * The alphabet of a user code: 20 consonants, no vowels (no accidental words) and nothing
 * that reads like a digit, as RFC 8628 §6.1 suggests. Eight of them is ~34.6 bits.
 */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

/**
 * What a registering node shows the user, `XXXX-XXXX`. Not a credential: it only points at
 * a pending request, which a signed-in user then approves after checking the fingerprint.
 * Short-lived and rate limited all the same (T1.03).
 */
export const UserCode = z
  .string()
  .regex(
    /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/,
    "expected a code like BDFG-HJKL",
  );
export type UserCode = z.infer<typeof UserCode>;

/** A code as a person typed it (any case, spaces, with or without the dash), or null. */
export function normalizeUserCode(text: string): UserCode | null {
  if (text.length > 32) return null;
  const bare = text.toUpperCase().replace(/[\s-]/g, "");
  if (bare.length !== 8) return null;
  const code = `${bare.slice(0, 4)}-${bare.slice(4)}`;
  return UserCode.safeParse(code).success ? (code as UserCode) : null;
}

/**
 * `sha256:` plus hex, derived from both nonces. Ties a signed `tool.call` to one
 * connection, so it can't be replayed on another (T2.04).
 */
export const SessionId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type SessionId = z.infer<typeof SessionId>;

export async function deriveSessionId(
  hubNonce: string,
  nodeNonce: string,
): Promise<SessionId> {
  const input = signingInput({
    purpose: SIGNING_PURPOSE.session,
    hubNonce,
    nodeNonce,
  });
  return `sha256:${await sha256Hex(input)}`;
}

/** What a node signs to authenticate (PR-10). The Hub checks it against its device registry. */
export function nodeAuthSigningInput(p: {
  hubNonce: string;
  nodeNonce: string;
  hubKeyId: string;
  deviceId: string;
  protocolVersion: number;
}): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.nodeAuth,
    ...pick(p, NODE_AUTH_FIELDS),
  });
}
const NODE_AUTH_FIELDS = [
  "hubNonce",
  "nodeNonce",
  "hubKeyId",
  "deviceId",
  "protocolVersion",
] as const;

/**
 * What a registering node signs with its new key: proof it holds the private key, made for
 * this connection (`hubNonce`) and for the Hub key it is about to trust (`hubKeyId`), and
 * covering the name the user will be shown.
 */
export function deviceRegisterSigningInput(p: {
  hubNonce: string;
  nodeNonce: string;
  hubKeyId: string;
  publicKey: string;
  name: string;
}): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.deviceRegister,
    ...pick(p, [
      "hubNonce",
      "nodeNonce",
      "hubKeyId",
      "publicKey",
      "name",
    ] as const),
  });
}

/**
 * What a joining node signs to ask about its request from a connection other than the one it
 * registered on (P-07 review M1): the request outlives a pre-auth connection, which the Hub
 * closes after its short auth deadline. Fresh per connection (`hubNonce`), so a captured
 * proof can't be replayed on another.
 */
export function devicePollSigningInput(p: {
  hubNonce: string;
  nodeNonce: string;
  hubKeyId: string;
  publicKey: string;
}): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.devicePoll,
    ...pick(p, ["hubNonce", "nodeNonce", "hubKeyId", "publicKey"] as const),
  });
}

/**
 * What a node signs to join by signing in *on the device itself* (RA-02, `device.enroll`):
 * the register proof under its own purpose, plus the login name, so the signature can't be
 * replayed as a `device.register` (or the reverse) or moved to another account. The
 * password is not in it: it is checked by the Hub and never stored or signed.
 */
export function deviceEnrollSigningInput(p: {
  hubNonce: string;
  nodeNonce: string;
  hubKeyId: string;
  publicKey: string;
  name: string;
  loginName: string;
}): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.deviceEnroll,
    ...pick(p, [
      "hubNonce",
      "nodeNonce",
      "hubKeyId",
      "publicKey",
      "name",
      "loginName",
    ] as const),
  });
}

/**
 * Proof of private-key possession for the Desktop Local Hub loopback-only one-time
 * bootstrap enrollment. Bound strictly to this Local Hub boot's `bootId` so a proof
 * can never be replayed across boots or into interactive `device.register`/`device.enroll`.
 */
export function deviceLocalBootstrapSigningInput(p: {
  bootId: string;
  nodeNonce: string;
  publicKey: string;
  name: string;
}): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.deviceLocalBootstrap,
    ...pick(p, ["bootId", "nodeNonce", "publicKey", "name"] as const),
  });
}

// ── Check codes ─────────────────────────────────────────────────────────────────

/** Crockford base32: no I, L, O or U, so it reads aloud and types without mix-ups. */
const CHECK_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A 40-bit hash of the device's public key under its own purpose (`XXXX-XXXX`, P-07 review
 * M3). The Hub still never sends it (`device.lookup` shows only a fingerprint, from which
 * this can't be computed); under OB-104 the *device* now puts it in the fragment of the link
 * it shows its own user (`#code=…&check=…`), so the approval page fills it in itself, with
 * manual entry as a fallback (`docs/security/decisions.md`, 2026-11-28).
 */
export const KeyCheckCode = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/, "expected XXXX-XXXX");
export type KeyCheckCode = z.infer<typeof KeyCheckCode>;

export async function deviceCheckCode(
  publicKey: string,
): Promise<KeyCheckCode> {
  const hex = await sha256Hex(
    signingInput({ purpose: SIGNING_PURPOSE.deviceCheck, publicKey }),
  );
  let bits = BigInt(`0x${hex.slice(0, 10)}`);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out = (CHECK_ALPHABET[Number(bits & 31n)] ?? "0") + out;
    bits >>= 5n;
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** A check code as a person typed it: any case, spaces or dashes; O reads as 0, I and L as 1. */
export function normalizeCheckCode(text: string): KeyCheckCode | null {
  if (text.length > 32) return null;
  const bare = text
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (bare.length !== 8) return null;
  const code = `${bare.slice(0, 4)}-${bare.slice(4)}`;
  return KeyCheckCode.safeParse(code).success ? code : null;
}

/**
 * The `tool.call` fields the Hub signs (PR-12). An explicit list, not "every field": a
 * receiver strips fields it doesn't know, so signing whatever is present would break the
 * moment a field is added. A new field that matters for safety goes in a new purpose
 * version, or in this list if it is optional: `canonicalJson` drops an absent field, so a
 * call without it signs as before, and a node that predates it strips it, fails the check
 * and refuses the call (SB-03's `sandbox`). `methods.test.ts` fails until a new
 * `ToolCallParams` field is placed on one side of that line.
 */
export const TOOL_CALL_SIGNED_FIELDS = [
  "callId",
  "deviceId",
  "tool",
  "args",
  "risk",
  "issuedAt",
  "expiresAt",
  "timeoutMs",
  "sandbox",
  "bot",
  "sudo",
] as const;

export function toolCallSigningInput(
  call: Record<
    Exclude<
      (typeof TOOL_CALL_SIGNED_FIELDS)[number],
      "sandbox" | "bot" | "sudo"
    >,
    unknown
  > & { sandbox?: unknown; bot?: unknown; sudo?: unknown },
  sessionId: string,
): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.toolCall,
    sessionId,
    ...pick(call, TOOL_CALL_SIGNED_FIELDS),
  });
}

// ── Device certificate ──────────────────────────────────────────────────────────

export const CertSerial = z.string().regex(/^[A-Za-z0-9]{16,64}$/);
export type CertSerial = z.infer<typeof CertSerial>;

/**
 * The Hub's signed statement "this key is device D of user U", returned by `device.poll`
 * once a user approved the device.
 * The node checks it against the Hub key it pinned. The Hub never trusts a certificate on
 * its own: auth checks the key against the device registry, which also knows revocation.
 */
export const DeviceCertificate = z.object({
  v: z.literal(0),
  serial: CertSerial,
  deviceId: DeviceId,
  userId: UserId,
  publicKey: Ed25519PublicKey,
  hubKeyId: KeyFingerprint,
  issuedAt: Timestamp,
  sig: Ed25519Signature,
});
export type DeviceCertificate = z.infer<typeof DeviceCertificate>;

const CERT_FIELDS = [
  "v",
  "serial",
  "deviceId",
  "userId",
  "publicKey",
  "hubKeyId",
  "issuedAt",
] as const;

export function deviceCertificateSigningInput(
  cert: Omit<DeviceCertificate, "sig">,
): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.deviceCertificate,
    ...pick(cert, CERT_FIELDS),
  });
}

// ── Verification links ──────────────────────────────────────────────────────────

/**
 * The page a node tells the user to open: `https://hub.example/device#code=BDFG-HJKL` or,
 * when the device includes its own check code (OB-104), `#code=BDFG-HJKL&check=7K2M-9QXD`.
 * Both codes ride in the fragment, which never reaches a server log, proxy or `Referer`
 * (PR-28), so the page fills them in client-side. The Hub still never sends the check code
 * and still verifies it on `device.approve`. Plain `http:` only for loopback (INV-18).
 */
export function buildVerificationLink(
  hubUrl: string,
  userCode: UserCode,
  checkCode?: KeyCheckCode,
): string {
  const url = new URL(`${hubUrl.replace(/\/+$/, "")}/device`);
  const params = new URLSearchParams({ code: userCode });
  if (checkCode !== undefined) params.set("check", checkCode);
  url.hash = params.toString();
  return url.toString();
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface VerificationLinkParts {
  userCode: UserCode;
  /** Normalized check code from `#…&check=…`, or `null` when absent or malformed (OB-104). */
  checkCode: KeyCheckCode | null;
}

/**
 * The user code and optional check code in a verification link, or `null` for anything that
 * isn't a safe link (OB-104). Pass the Hub's own origin: a link to another host is someone
 * else's join request, however it looks (P-07 review L4). A malformed `check` yields
 * `checkCode: null`, never a throw, so callers fall back to manual entry.
 */
export function parseVerificationLinkParts(
  text: string,
  options: { origin?: string } = {},
): VerificationLinkParts | null {
  if (text.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure || url.username || url.password || url.search) return null;
  if (!url.pathname.endsWith("/device")) return null;
  if (options.origin !== undefined && url.origin !== options.origin)
    return null;
  const params = new URLSearchParams(url.hash.slice(1));
  const rawCode = params.get("code");
  const userCode = rawCode === null ? null : normalizeUserCode(rawCode);
  if (!userCode) return null;
  const rawCheck = params.get("check");
  const checkCode = rawCheck === null ? null : normalizeCheckCode(rawCheck);
  return { userCode, checkCode };
}

/**
 * The user code in a verification link, or null for anything that isn't a safe one. Pass the
 * Hub's own origin: a link to another host is someone else's join request, however it looks
 * (P-07 review L4).
 */
export function parseVerificationLink(
  text: string,
  options: { origin?: string } = {},
): UserCode | null {
  return parseVerificationLinkParts(text, options)?.userCode ?? null;
}

// ── helpers ─────────────────────────────────────────────────────────────────────

function pick<T extends object, K extends keyof T & string>(
  o: T,
  keys: readonly K[],
): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = o[k];
  return out;
}

// ── LLM proxy tokens (H-18) ──────────────────────────────────────────────────────

/**
 * A token a device gives a local program (a coding CLI) as its API key for the Hub's LLM
 * proxy: `bkp1.<deviceId>.<issuedAt>.<expiresAt>.<sig>`. The device signs it with its own
 * key, so the Hub stores and sends nothing secret (T2.13, PR-34). It names this Hub's key,
 * so it is worth nothing at another Hub. Revoking the device ends every token it made
 * (INV-17); the owner can also end the tokens issued so far without unpairing the device
 * (`device.revokeProxyTokens`, which refuses any issued before it). It is a bearer token:
 * whoever reads it spends the device user's budget until then, so it lives at most a day
 * (T6.05).
 */
export const PROXY_TOKEN_MAX_TTL_MS = 24 * 60 * 60_000;
/** Matches a proxy token anywhere in text, for redaction. */
export const PROXY_TOKEN_PATTERN =
  /bkp1\.dev_[A-Za-z0-9]{6,64}\.[0-9]{13}\.[0-9]{13}\.[A-Za-z0-9_-]{86}/g;
const PROXY_TOKEN_RE =
  /^bkp1\.(dev_[A-Za-z0-9]{6,64})\.([0-9]{13})\.([0-9]{13})\.([A-Za-z0-9_-]{86})$/;

export interface ProxyTokenClaims {
  deviceId: string;
  issuedAt: number;
  expiresAt: number;
}

export function proxyTokenSigningInput(
  p: ProxyTokenClaims & { hubKeyId: string },
): Uint8Array {
  return signingInput({
    purpose: SIGNING_PURPOSE.llmProxy,
    hubKeyId: p.hubKeyId,
    deviceId: p.deviceId,
    issuedAt: p.issuedAt,
    expiresAt: p.expiresAt,
  });
}

export function formatProxyToken(
  p: ProxyTokenClaims & { sig: string },
): string {
  return `bkp1.${p.deviceId}.${p.issuedAt}.${p.expiresAt}.${p.sig}`;
}

/** The parts of a well-formed token, or null. Says nothing about whether it is valid. */
export function parseProxyToken(
  token: string,
): (ProxyTokenClaims & { sig: string }) | null {
  const m = PROXY_TOKEN_RE.exec(token);
  if (!m) return null;
  return {
    deviceId: m[1] as string,
    issuedAt: Number(m[2]),
    expiresAt: Number(m[3]),
    sig: m[4] as string,
  };
}
