/**
 * Standard Web Push on the Hub (H-31, S-07): RFC 8291 `aes128gcm` payload encryption and
 * RFC 8292 VAPID authorization, with node:crypto alone. No push library dependency, and no
 * relay: browsers, Home-Screen PWAs and UnifiedPush distributors all accept the same
 * request.
 *
 * A wake-up is content-free by default (`{"v":0,"t":"wake"}`): the client then fetches the
 * real event from the Hub over its authenticated connection (SEC-31), and the push service
 * and any middlebox see only that something happened. A subscription that explicitly asked
 * for a preview (AA-03) gets the v1 JSON instead, still encrypted to that one device.
 */
import {
  createCipheriv,
  createECDH,
  hkdfSync,
  type KeyObject,
  sign as nodeSign,
  randomBytes,
} from "node:crypto";
import { fromBase64Url, toBase64Url } from "@bokybot/protocol";

const CURVE = "prime256v1";
/** Max plaintext per record; a wake-up or a capped preview never reaches it. */
const RECORD_SIZE = 4096;

/** What a content-free wake-up says: nothing. */
export const PUSH_WAKE_PAYLOAD: Uint8Array = new TextEncoder().encode(
  '{"v":0,"t":"wake"}',
);

const utf8 = (s: string) => Buffer.from(s, "utf8");

/** HKDF-SHA256. Node's argument order is (ikm, salt, info); RFC 8291's is (salt, ikm). */
function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
}

export interface EncryptOptions {
  plaintext: Uint8Array;
  /** The subscription's public key (RFC 8291 `ua_public`). */
  uaPublic: Uint8Array;
  /** The subscription's auth secret. */
  authSecret: Uint8Array;
  /** The sender's ephemeral key pair. Fresh per message in real use. */
  asPrivate: Uint8Array;
  asPublic: Uint8Array;
  salt: Uint8Array;
}

/**
 * The RFC 8291 `aes128gcm` body for one record: `salt || rs || idlen || as_public || sealed`,
 * where `sealed` is the plaintext followed by the `0x02` last-record delimiter, AES-128-GCM
 * under keys derived from the ECDH secret. Matches RFC 8291 Appendix A byte for byte.
 */
export function encryptPushMessage(p: EncryptOptions): Buffer {
  const as = createECDH(CURVE);
  as.setPrivateKey(Buffer.from(p.asPrivate));
  const ecdh = as.computeSecret(Buffer.from(p.uaPublic));
  const keyInfo = Buffer.concat([
    utf8("WebPush: info\0"),
    Buffer.from(p.uaPublic),
    Buffer.from(p.asPublic),
  ]);
  const ikm = hkdf(p.authSecret, ecdh, keyInfo, 32);
  const cek = hkdf(p.salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(p.salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(p.plaintext), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE, 0);
  return Buffer.concat([
    Buffer.from(p.salt),
    rs,
    Buffer.from([p.asPublic.length]),
    Buffer.from(p.asPublic),
    sealed,
  ]);
}

/** A wake-up body for a subscription, with a fresh ephemeral key and salt. */
export function buildPushBody(
  p: { p256dh: string; auth: string },
  plaintext: Uint8Array = PUSH_WAKE_PAYLOAD,
): Buffer {
  const uaPublic = fromBase64Url(p.p256dh);
  const authSecret = fromBase64Url(p.auth);
  if (uaPublic?.length !== 65 || uaPublic[0] !== 4) {
    throw new Error("push: the subscription key is not a P-256 point");
  }
  if (authSecret?.length !== 16) {
    throw new Error("push: the subscription auth secret is not 16 bytes");
  }
  const ephemeral = createECDH(CURVE);
  ephemeral.generateKeys();
  return encryptPushMessage({
    plaintext,
    uaPublic,
    authSecret,
    asPrivate: ephemeral.getPrivateKey(),
    asPublic: ephemeral.getPublicKey(),
    salt: randomBytes(16),
  });
}

/**
 * An RFC 8292 VAPID token (an ES256 JWT) for one push-service origin. `aud` is the
 * endpoint's origin, `sub` the operator's contact URI. WebCrypto's and node:crypto's ECDSA
 * signatures are already the raw `r||s` JWS `ES256` wants.
 */
export function vapidJwt(
  privateKey: KeyObject,
  audience: string,
  subject: string,
  nowMs: number,
): string {
  const header = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const claims = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(nowMs / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const input = `${header}.${claims}`;
  const sig = nodeSign("sha256", Buffer.from(input, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${toBase64Url(new Uint8Array(sig))}`;
}
