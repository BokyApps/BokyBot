/**
 * RA-02 (Sol's review of #418): the password and TOTP code of a `device.enroll` are sealed to
 * the Hub's key, so they reach only the Hub whose key the node pinned.
 *
 * Comparing the fingerprint in `node.hello` is no proof: an impostor can copy it. So, before
 * any credential leaves the node:
 *
 * 1. `device.enrollKey`: the Hub makes a fresh X25519 key for this connection and signs it,
 *    with this connection's nonce, using its Ed25519 Hub key (`enrollKeySigningInput`).
 * 2. The node checks that the Hub key's fingerprint is the expected one (`--expect-hub-key`,
 *    else the hello's) and that the signature holds. Only then does it seal.
 * 3. The node seals `{password, totp}` to that X25519 key with a fresh ephemeral key: X25519,
 *    then HKDF-SHA-256, then AES-256-GCM, with the enrolment's own fields (connection nonce,
 *    Hub key, device key, device name, login name) as additional data.
 *
 * An impostor holding the copied fingerprint can't sign a key with it, so the node sends it
 * nothing. One that relays to the real Hub sees only ciphertext, and passing it on enrols the
 * node's own key, not the impostor's: the additional data binds it to that key. The X25519
 * private key lives only in the Hub connection that made it, and goes with it.
 *
 * WebCrypto only, so this module runs in the Hub, the node and a browser alike.
 */
import { z } from "zod";
import { SIGNING_PURPOSE } from "./pairing.ts";
import { fromBase64Url, toBase64Url } from "./signing.ts";
import { canonicalJson } from "./tools.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const X25519 = { name: "X25519" } as const;
const SEAL_INFO = encoder.encode("bokybot/enroll-seal/v0");

/** A raw 32-byte X25519 public key, base64url without padding (43 characters). */
export const X25519PublicKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .brand<"X25519PublicKey">();
export type X25519PublicKey = z.infer<typeof X25519PublicKey>;

/** What `device.enroll` carries instead of a password: the sealed credentials. */
export const SealedCredentials = z.object({
  /** The node's ephemeral X25519 public key. */
  epk: X25519PublicKey,
  /** The AES-GCM nonce, 12 bytes. */
  iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  /** Ciphertext and tag. A 1024-character password and a code fit well inside. */
  ct: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(6000),
});
export type SealedCredentials = z.infer<typeof SealedCredentials>;

/** What the Hub signs for `device.enrollKey`: this connection's fresh sealing key. */
export function enrollKeySigningInput(p: {
  hubNonce: string;
  hubKeyId: string;
  sealKey: string;
}): Uint8Array {
  return encoder.encode(
    canonicalJson({
      purpose: SIGNING_PURPOSE.deviceEnrollKey,
      hubNonce: p.hubNonce,
      hubKeyId: p.hubKeyId,
      sealKey: p.sealKey,
    }),
  );
}

/** The enrolment the sealed credentials belong to: their AES-GCM additional data. */
export interface SealBinding {
  hubNonce: string;
  hubKeyId: string;
  /** The joining device's Ed25519 public key. */
  publicKey: string;
  name: string;
  loginName: string;
}

const aad = (b: SealBinding) =>
  encoder.encode(
    canonicalJson({
      purpose: "bokybot/enroll-seal/v0",
      hubNonce: b.hubNonce,
      hubKeyId: b.hubKeyId,
      publicKey: b.publicKey,
      name: b.name,
      loginName: b.loginName,
    }),
  );

const buf = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

async function aesKey(
  privateKey: CryptoKey,
  peer: Uint8Array,
  salt: Uint8Array,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey("raw", buf(peer), X25519, true, []);
  const shared = await crypto.subtle.deriveBits(
    { name: "X25519", public: pub },
    privateKey,
    256,
  );
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(SEAL_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/** The salt: both public keys, so the derived key belongs to this pair alone. */
const saltOf = (epk: Uint8Array, sealKey: Uint8Array) => {
  const s = new Uint8Array(64);
  s.set(epk, 0);
  s.set(sealKey, 32);
  return s;
};

/** The Hub's side: a fresh sealing key pair for one connection. The private half never leaves. */
export async function newSealKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: X25519PublicKey;
}> {
  const pair = (await crypto.subtle.generateKey(X25519, false, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  return {
    privateKey: pair.privateKey,
    publicKey: toBase64Url(raw) as X25519PublicKey,
  };
}

/** The node's side: seals the credentials to the Hub's verified sealing key. */
export async function sealCredentials(
  sealKey: string,
  binding: SealBinding,
  credentials: { password: string; totp?: string | undefined },
): Promise<SealedCredentials> {
  const hub = fromBase64Url(sealKey);
  if (hub?.length !== 32) throw new Error("unusable sealing key");
  const eph = (await crypto.subtle.generateKey(X25519, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const epk = new Uint8Array(
    await crypto.subtle.exportKey("raw", eph.publicKey),
  );
  const key = await aesKey(eph.privateKey, hub, saltOf(epk, hub), "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(
    JSON.stringify({
      password: credentials.password,
      ...(credentials.totp ? { totp: credentials.totp } : {}),
    }),
  );
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: buf(aad(binding)) },
      key,
      plain,
    ),
  );
  plain.fill(0);
  return {
    epk: toBase64Url(epk) as X25519PublicKey,
    iv: toBase64Url(iv),
    ct: toBase64Url(ct),
  };
}

/**
 * The Hub's side: opens sealed credentials, or null if they weren't sealed to this key for
 * this very enrolment (a wrong key, a changed field, a tampered byte). Never throws.
 */
export async function openCredentials(
  privateKey: CryptoKey,
  sealKey: string,
  binding: SealBinding,
  sealed: SealedCredentials,
): Promise<{ password: string; totp?: string } | null> {
  try {
    const epk = fromBase64Url(sealed.epk);
    const hub = fromBase64Url(sealKey);
    const iv = fromBase64Url(sealed.iv);
    const ct = fromBase64Url(sealed.ct);
    if (epk?.length !== 32 || hub?.length !== 32 || iv?.length !== 12 || !ct)
      return null;
    const key = await aesKey(privateKey, epk, saltOf(epk, hub), "decrypt");
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad(binding)) },
        key,
        buf(ct),
      ),
    );
    const parsed = z
      .object({
        password: z.string().min(1).max(1024),
        totp: z
          .string()
          .regex(/^[0-9]{6,8}$/)
          .optional(),
      })
      .strict()
      .safeParse(JSON.parse(decoder.decode(plain)));
    plain.fill(0);
    if (!parsed.success) return null;
    return parsed.data.totp
      ? { password: parsed.data.password, totp: parsed.data.totp }
      : { password: parsed.data.password };
  } catch {
    return null;
  }
}
