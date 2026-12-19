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
const RECORD_SIZE = 4096;
export const PUSH_WAKE_PAYLOAD: Uint8Array = new TextEncoder().encode(
  '{"v":0,"t":"wake"}',
);

const utf8 = (s: string) => Buffer.from(s, "utf8");

const hkdf = (
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Buffer => Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

export interface EncryptOptions {
  plaintext: Uint8Array;
  uaPublic: Uint8Array;
  authSecret: Uint8Array;
  asPrivate: Uint8Array;
  asPublic: Uint8Array;
  salt: Uint8Array;
}

export function encryptPushMessage(p: EncryptOptions): Buffer {
  const as = createECDH(CURVE);
  as.setPrivateKey(Buffer.from(p.asPrivate));
  const ecdh = as.computeSecret(Buffer.from(p.uaPublic));
  const ikm = hkdf(
    p.authSecret,
    ecdh,
    Buffer.concat([
      utf8("WebPush: info\0"),
      Buffer.from(p.uaPublic),
      Buffer.from(p.asPublic),
    ]),
    32,
  );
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

export function vapidJwt(
  privateKey: KeyObject,
  audience: string,
  subject: string,
  nowMs: number,
): string {
  const enc = (v: unknown) =>
    toBase64Url(new TextEncoder().encode(JSON.stringify(v)));
  const input = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({
    aud: audience,
    exp: Math.floor(nowMs / 1000) + 12 * 3600,
    sub: subject,
  })}`;
  const sig = nodeSign("sha256", Buffer.from(input, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${toBase64Url(new Uint8Array(sig))}`;
}
