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
  readonly publicKey: string;
  authorization(audience: string, subject: string, nowMs: number): string;
}

const KIND = "vapid_key";

export function loadVapid(options: {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete">;
  ownerId: UserId;
  logger?: Logger;
  now?: () => number;
}): Vapid {
  const { db, vault, ownerId } = options;
  const wrap = (privateKey: KeyObject, publicKey: string): Vapid => ({
    publicKey,
    authorization: (audience, subject, nowMs) =>
      `vapid t=${vapidJwt(privateKey, audience, subject, nowMs)}, k=${publicKey}`,
  });

  const row = db
    .query<{ public_key: string; vault_ref: string }, []>(
      "SELECT public_key, vault_ref FROM push_config WHERE id = 1",
    )
    .get();
  if (row) {
    const der = fromBase64Url(vault.get(ownerId, row.vault_ref) ?? "");
    if (der && der.length > 0) {
      return wrap(
        createPrivateKey({
          key: Buffer.from(der),
          format: "der",
          type: "pkcs8",
        }),
        row.public_key,
      );
    }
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
  const publicKey = toBase64Url(raw);
  db.query(
    "INSERT INTO push_config (id, public_key, vault_ref, created_at) VALUES (1, ?, ?, ?)",
  ).run(publicKey, ref, (options.now ?? Date.now)());
  return wrap(pair.privateKey, publicKey);
}
