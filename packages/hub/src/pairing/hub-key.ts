/**
 * The Hub's own Ed25519 signing key (H-12). It signs device certificates and every
 * `tool.call` to a paired node (PR-12); nodes pin its fingerprint (`hubKeyId`) when they join
 * and refuse a Hub that shows another one (T2.02, INV-18).
 *
 * Made once, on first start. The private half lives only in the vault (sealed, H-15), under
 * the bootstrap owner, and in memory as a non-extractable `CryptoKey`; `hub_identity` holds
 * the public half and the vault ref. A Hub whose vault can't open its key refuses to start
 * rather than make a new one: every paired node would then refuse it anyway.
 */
import type { Database } from "bun:sqlite";
import {
  type Ed25519PublicKey,
  type Ed25519Signature,
  exportPublicKey,
  fromBase64Url,
  generateSigningKeyPair,
  type KeyFingerprint,
  keyFingerprint,
  sign,
  toBase64Url,
  type UserId,
} from "@bokybot/protocol";
import type { Vault } from "../vault/index.ts";

export interface HubKey {
  publicKey: Ed25519PublicKey;
  keyId: KeyFingerprint;
  sign(input: Uint8Array): Promise<Ed25519Signature>;
}

const KIND = "hub_signing_key";

export async function loadHubKey(options: {
  db: Database;
  vault: Pick<Vault, "put" | "get">;
  /** Whose vault row holds the key: the bootstrap owner, who always exists. */
  ownerId: UserId;
  now?: () => number;
}): Promise<HubKey> {
  const { db, vault, ownerId } = options;
  const row = db
    .query<{ public_key: string; vault_ref: string }, []>(
      "SELECT public_key, vault_ref FROM hub_identity WHERE id = 1",
    )
    .get();
  let privateKey: CryptoKey;
  let publicKey: Ed25519PublicKey;
  if (row) {
    const pkcs8 = fromBase64Url(vault.get(ownerId, row.vault_ref) ?? "");
    if (!pkcs8 || pkcs8.length === 0) {
      throw new Error(
        "the Hub's signing key is missing from the vault; paired devices can't trust a new one",
      );
    }
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8 as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    pkcs8.fill(0);
    publicKey = row.public_key;
  } else {
    const pair = await generateSigningKeyPair(true);
    const pkcs8 = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    );
    const ref = vault.put(ownerId, KIND, toBase64Url(pkcs8));
    pkcs8.fill(0);
    publicKey = await exportPublicKey(pair.publicKey);
    db.query(
      "INSERT INTO hub_identity (id, public_key, vault_ref, created_at) VALUES (1, ?, ?, ?)",
    ).run(publicKey, ref, (options.now ?? Date.now)());
    // Re-import non-extractable, so the live key can't be exported from memory by accident.
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      new Uint8Array(
        await crypto.subtle.exportKey("pkcs8", pair.privateKey),
      ) as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  }
  const keyId = await keyFingerprint(publicKey);
  if (!keyId) throw new Error("the Hub's public key is unusable");
  return { publicKey, keyId, sign: (input) => sign(privateKey, input) };
}
