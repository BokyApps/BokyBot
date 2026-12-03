/**
 * The Hub's VAPID key pair (H-31, S-07). Made once, on first start; the private half lives
 * only in the vault (sealed, H-15), under the bootstrap owner, and `push_config` holds the
 * public half and the vault ref. If the vault has no entry for the key (a restore, or a
 * corrupt row), the Hub makes a new one and drops the subscriptions bound to the old public
 * key rather than refuse to start over a notification key; clients re-subscribe on their
 * next `push.config`.
 */
import type { Database } from "bun:sqlite";
import {
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { fromBase64Url, toBase64Url, type UserId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { Vault } from "../vault/index.ts";
import { vapidJwt } from "./webpush.ts";

export interface Vapid {
  /** base64url of the 65-byte uncompressed public point, for `push.config`. */
  readonly publicKey: string;
  /** The `Authorization` header value for one push-service origin. */
  authorization(audience: string, subject: string, nowMs: number): string;
}

const KIND = "vapid_key";

export function loadVapid(options: {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete">;
  /** Whose vault row holds the key: the bootstrap owner, who always exists. */
  ownerId: UserId;
  logger?: Logger;
  now?: () => number;
}): Vapid {
  const { db, vault, ownerId } = options;
  const row = db
    .query<{ public_key: string; vault_ref: string }, []>(
      "SELECT public_key, vault_ref FROM push_config WHERE id = 1",
    )
    .get();
  let privateKey: KeyObject;
  let publicKey: string;
  if (row) {
    const der = fromBase64Url(vault.get(ownerId, row.vault_ref) ?? "");
    if (der && der.length > 0) {
      privateKey = createPrivateKey({
        key: Buffer.from(der),
        format: "der",
        type: "pkcs8",
      });
      publicKey = row.public_key;
      return {
        publicKey,
        authorization(audience, subject, nowMs) {
          return `vapid t=${vapidJwt(privateKey, audience, subject, nowMs)}, k=${publicKey}`;
        },
      };
    }
    // The vault has no usable entry (a restore, or a corrupt row): every subscription is
    // bound to the old public key and clients re-subscribe on their next `push.config`. Make
    // a new key and drop them, rather than refuse to start the Hub over a notification key.
    options.logger?.warn(
      "the Hub's VAPID key is missing from the vault; making a new one and dropping the subscriptions bound to the old key",
    );
    vault.delete(ownerId, row.vault_ref);
    db.query("DELETE FROM push_subscriptions").run();
    db.query("DELETE FROM push_config WHERE id = 1").run();
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const der = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const ref = vault.put(ownerId, KIND, toBase64Url(new Uint8Array(der)));
  const jwk = pair.publicKey.export({ format: "jwk" });
  const x = fromBase64Url(jwk.x ?? "");
  const y = fromBase64Url(jwk.y ?? "");
  if (!x || !y) throw new Error("the Hub's VAPID public key is unusable");
  const raw = new Uint8Array(65);
  raw[0] = 4;
  raw.set(x, 1);
  raw.set(y, 33);
  publicKey = toBase64Url(raw);
  privateKey = pair.privateKey;
  db.query(
    "INSERT INTO push_config (id, public_key, vault_ref, created_at) VALUES (1, ?, ?, ?)",
  ).run(publicKey, ref, (options.now ?? Date.now)());
  return {
    publicKey,
    authorization(audience, subject, nowMs) {
      return `vapid t=${vapidJwt(privateKey, audience, subject, nowMs)}, k=${publicKey}`;
    },
  };
}
