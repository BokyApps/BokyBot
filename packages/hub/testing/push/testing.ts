/**
 * Test-only helpers for a real Web Push round trip: a throwaway browser key pair, and the
 * RFC 8291 `aes128gcm` decryption of a body the sender produced. Kept next to the code so
 * `tests/security` can assert on the plaintext the device would see, not on a stub.
 */
import {
  createDecipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { toBase64Url } from "@bokybot/protocol";

export interface PushTestSubscription {
  /** What the client sends as `keys.p256dh`. */
  p256dh: string;
  /** What the client sends as `keys.auth`. */
  auth: string;
  privateKey: Buffer;
  publicKey: Buffer;
  authSecret: Buffer;
}

/** A fresh P-256 subscription, as a browser or distributor would create one. */
export function newPushTestSubscription(): PushTestSubscription {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const authSecret = randomBytes(16);
  return {
    p256dh: toBase64Url(ua.getPublicKey()),
    auth: toBase64Url(new Uint8Array(authSecret)),
    privateKey: ua.getPrivateKey(),
    publicKey: ua.getPublicKey(),
    authSecret,
  };
}

/**
 * Decrypts one RFC 8291 `aes128gcm` body the way the subscribing device would. The record
 * layout is `salt || rs || idlen || as_public || sealed`, and the plaintext carries a
 * trailing `0x02` last-record delimiter that is not part of it.
 */
export function decryptPushBody(
  body: Uint8Array,
  subscription: PushTestSubscription,
): Uint8Array {
  const buf = Buffer.from(body);
  if (buf.length < 22) throw new Error("push body is too short");
  const salt = buf.subarray(0, 16);
  const idLength = buf[20] as number;
  const asPublic = buf.subarray(21, 21 + idLength);
  const sealed = buf.subarray(21 + idLength);
  const ua = createECDH("prime256v1");
  ua.setPrivateKey(subscription.privateKey);
  const secret = ua.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    subscription.publicKey,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", secret, subscription.authSecret, keyInfo, 32),
  );
  const cek = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0", "utf8"),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0", "utf8"),
      12,
    ),
  );
  const tag = sealed.subarray(sealed.length - 16);
  const ciphertext = sealed.subarray(0, sealed.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce, {
    authTagLength: 16,
  });
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  // Strip the last-record delimiter, if it is there.
  const end =
    plaintext[plaintext.length - 1] === 0x02
      ? plaintext.length - 1
      : plaintext.length;
  return new Uint8Array(plaintext.subarray(0, end));
}
