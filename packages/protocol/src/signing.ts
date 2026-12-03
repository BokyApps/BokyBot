import { z } from "zod";

/*
 * Ed25519 keys, signatures and nonces on the wire (P-07, for H-12 and N-05).
 *
 * Keys and signatures travel as unpadded base64url. The schemas only accept the *canonical*
 * encoding (the unused low bits of the last character are zero), so one key never has two
 * spellings that compare unequal. Signing uses WebCrypto, which Bun and every browser the UI
 * targets implement, so the Hub, the node and the apps share this code.
 */

// 32 bytes = 43 chars; the last one carries 2 unused bits, so it must be one of these.
const KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
// 64 bytes = 86 chars; the last one carries 4 unused bits.
const SIG_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/;

/** A raw 32-byte Ed25519 public key, base64url. */
export const Ed25519PublicKey = z
  .string()
  .regex(KEY_RE, "expected a base64url Ed25519 public key");
export type Ed25519PublicKey = z.infer<typeof Ed25519PublicKey>;

/** A 64-byte Ed25519 signature, base64url. */
export const Ed25519Signature = z
  .string()
  .regex(SIG_RE, "expected a base64url Ed25519 signature");
export type Ed25519Signature = z.infer<typeof Ed25519Signature>;

/**
 * `sha256:` plus the hex digest of a raw public key. Identifies the Hub's key (`hubKeyId`)
 * and is what a person compares when pairing (T2.02).
 */
export const KeyFingerprint = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type KeyFingerprint = z.infer<typeof KeyFingerprint>;

/**
 * A one-connection random value. The Hub's comes from `*.hello` (hex today); the node's
 * from `newNonce()`. Neither is secret, but both must be fresh.
 */
export const Nonce = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export type Nonce = z.infer<typeof Nonce>;

// ── base64url ───────────────────────────────────────────────────────────────────

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Null on anything that isn't unpadded base64url. */
export function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 32 random bytes, base64url. */
export function newNonce(): Nonce {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
  );
}

// ── Keys ────────────────────────────────────────────────────────────────────────

const ED25519 = { name: "Ed25519" } as const;

/*
 * The y-coordinates (sign bit cleared) of the eight small-order points on Curve25519's
 * Edwards form. A public key at one of them verifies forged signatures: with the identity
 * point, R = identity and S = 0 verifies *every* message under WebCrypto as Bun ships it.
 * Checked by `signing.test.ts`.
 */
const SMALL_ORDER_Y = new Set([
  // 1: the identity (order 1)
  "0100000000000000000000000000000000000000000000000000000000000000",
  // p - 1 (order 2)
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  // 0 (order 4)
  "0000000000000000000000000000000000000000000000000000000000000000",
  // order 8
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
]);

/** True if the 255-bit little-endian y (sign bit cleared) is ≥ p = 2^255 - 19. */
function yNotReduced(y: Uint8Array): boolean {
  if (y[31] !== 0x7f) return false;
  for (let i = 30; i >= 1; i--) if (y[i] !== 0xff) return false;
  return (y[0] ?? 0) >= 0xed;
}

/**
 * Raw key bytes, or null if the encoding is not a usable public key: wrong length, a
 * non-canonical y (≥ p, so two encodings of one point), or a small-order point. Every key
 * that arrives off the wire goes through this before it is stored or used.
 */
export function publicKeyBytes(publicKey: string): Uint8Array | null {
  if (!KEY_RE.test(publicKey)) return null;
  const raw = fromBase64Url(publicKey);
  if (raw?.length !== 32) return null;
  const y = raw.slice();
  y[31] = (y[31] ?? 0) & 0x7f;
  if (yNotReduced(y) || SMALL_ORDER_Y.has(hex(y))) return null;
  return raw;
}

/** Imports a peer's public key for verifying, or null if it isn't acceptable (see above). */
export async function importPublicKey(
  publicKey: string,
): Promise<CryptoKey | null> {
  const raw = publicKeyBytes(publicKey);
  if (!raw) return null;
  try {
    return await crypto.subtle.importKey(
      "raw",
      raw as Uint8Array<ArrayBuffer>,
      ED25519,
      true,
      ["verify"],
    );
  } catch {
    return null;
  }
}

export async function exportPublicKey(
  key: CryptoKey,
): Promise<Ed25519PublicKey> {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return toBase64Url(raw);
}

/** A fresh Ed25519 key pair. The private key is extractable only if asked for (N-05 stores it). */
export async function generateSigningKeyPair(
  extractable = false,
): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(ED25519, extractable, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

/** `sha256:<hex>` of the raw key. Null for a key `publicKeyBytes` refuses. */
export async function keyFingerprint(
  publicKey: string,
): Promise<KeyFingerprint | null> {
  const raw = publicKeyBytes(publicKey);
  return raw ? `sha256:${await sha256Hex(raw)}` : null;
}

// ── Signatures ──────────────────────────────────────────────────────────────────

export async function sign(
  privateKey: CryptoKey,
  input: Uint8Array,
): Promise<Ed25519Signature> {
  const sig = await crypto.subtle.sign(
    ED25519,
    privateKey,
    input as Uint8Array<ArrayBuffer>,
  );
  return toBase64Url(new Uint8Array(sig));
}

/**
 * True only for a valid signature by `publicKey` over exactly `input`. Never throws: a
 * malformed key or signature, or a key `importPublicKey` refuses, is simply false.
 */
export async function verify(
  publicKey: string | CryptoKey,
  input: Uint8Array,
  sig: string,
): Promise<boolean> {
  if (!SIG_RE.test(sig)) return false;
  const raw = fromBase64Url(sig);
  if (raw?.length !== 64) return false;
  const key =
    typeof publicKey === "string"
      ? await importPublicKey(publicKey)
      : publicKey;
  if (!key) return false;
  try {
    return await crypto.subtle.verify(
      ED25519,
      key,
      raw as Uint8Array<ArrayBuffer>,
      input as Uint8Array<ArrayBuffer>,
    );
  } catch {
    return false;
  }
}
