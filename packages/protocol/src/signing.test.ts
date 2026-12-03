import { describe, expect, test } from "bun:test";
import {
  Ed25519PublicKey,
  Ed25519Signature,
  exportPublicKey,
  fromBase64Url,
  generateSigningKeyPair,
  importPublicKey,
  keyFingerprint,
  Nonce,
  newNonce,
  publicKeyBytes,
  sign,
  toBase64Url,
  verify,
} from "./index.ts";

const enc = new TextEncoder();
const fromHex = (h: string) =>
  Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));

describe("base64url", () => {
  test("round-trips every byte value, unpadded", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const text = toBase64Url(bytes);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(fromBase64Url(text)).toEqual(bytes);
  });

  test("anything else decodes to null rather than throwing", () => {
    for (const bad of ["a+b/", "abc=", "a", "ab cd", "é"]) {
      expect(fromBase64Url(bad)).toBeNull();
    }
  });
});

describe("keys and signatures", () => {
  test("a signature verifies for its key and message only", async () => {
    const a = await generateSigningKeyPair();
    const b = await generateSigningKeyPair();
    const aPub = await exportPublicKey(a.publicKey);
    const bPub = await exportPublicKey(b.publicKey);
    const sig = await sign(a.privateKey, enc.encode("ls ~"));

    expect(Ed25519PublicKey.safeParse(aPub).success).toBe(true);
    expect(Ed25519Signature.safeParse(sig).success).toBe(true);
    expect(await verify(aPub, enc.encode("ls ~"), sig)).toBe(true);
    expect(await verify(aPub, enc.encode("rm -rf ~"), sig)).toBe(false);
    expect(await verify(bPub, enc.encode("ls ~"), sig)).toBe(false);
  });

  test("a malformed key or signature is false, never a throw", async () => {
    const a = await generateSigningKeyPair();
    const pub = await exportPublicKey(a.publicKey);
    const msg = enc.encode("x");
    const sig = await sign(a.privateKey, msg);
    for (const [k, s] of [
      ["", sig],
      ["not a key", sig],
      [pub, ""],
      [pub, "not a signature"],
      [pub, sig.slice(0, -2)],
      [`${pub}A`, sig],
    ] as const) {
      expect(await verify(k, msg, s)).toBe(false);
    }
  });

  test("only the canonical spelling of a key or signature is accepted", async () => {
    const a = await generateSigningKeyPair();
    const pub = await exportPublicKey(a.publicKey);
    const sig = await sign(a.privateKey, enc.encode("x"));
    // Setting an unused low bit of the last character decodes to the same bytes in a
    // lenient decoder: a second spelling of the same key, which the schema refuses.
    const bump = (s: string) => {
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const last = alphabet.indexOf(s.at(-1) ?? "A");
      return s.slice(0, -1) + alphabet[last + 1];
    };
    expect(Ed25519PublicKey.safeParse(bump(pub)).success).toBe(false);
    expect(Ed25519Signature.safeParse(bump(sig)).success).toBe(false);
    expect(publicKeyBytes(bump(pub))).toBeNull();
    expect(await verify(pub, enc.encode("x"), bump(sig))).toBe(false);
  });

  test("the fingerprint is sha256 of the raw key", async () => {
    const pub = await exportPublicKey(
      (await generateSigningKeyPair()).publicKey,
    );
    const raw = fromBase64Url(pub) as Uint8Array<ArrayBuffer>;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0"));
    expect(await keyFingerprint(pub)).toBe(`sha256:${hex.join("")}`);
  });

  test("nonces are fresh and fit the schema", () => {
    const a = newNonce();
    expect(Nonce.safeParse(a).success).toBe(true);
    expect(newNonce()).not.toBe(a);
  });
});

describe("weak keys are refused (small-order and non-canonical points)", () => {
  // R = identity, S = 0. Against the identity key, plain WebCrypto accepts this for any
  // message, which is what makes these keys dangerous.
  const forged = new Uint8Array(64);
  forged[0] = 1;
  const forgedSig = toBase64Url(forged);

  const smallOrderY = [
    "0100000000000000000000000000000000000000000000000000000000000000",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  ];
  const withSignBit = (h: string) => {
    const b = fromHex(h);
    b[31] = (b[31] ?? 0) | 0x80;
    return b;
  };
  // y = p .. p + 18 encode the same points as y = 0 .. 18.
  const notReduced = Array.from({ length: 19 }, (_, i) => {
    const b = fromHex(
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    );
    b[0] = 0xed + i;
    return b;
  });
  const weak = [
    ...smallOrderY.map(fromHex),
    ...smallOrderY.map(withSignBit),
    ...notReduced,
  ].map(toBase64Url);

  test("the forgery is real: raw WebCrypto accepts it against the identity key", async () => {
    // If this ever fails, the runtime got stricter; the blocklist is still worth keeping.
    const key = await crypto.subtle.importKey(
      "raw",
      fromHex(smallOrderY[0] as string),
      { name: "Ed25519" },
      true,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      forged,
      enc.encode("anything at all"),
    );
    expect(ok).toBe(true);
  });

  test("every weak key is refused at import, so nothing verifies against it", async () => {
    expect(weak.length).toBe(29);
    for (const k of weak) {
      expect(Ed25519PublicKey.safeParse(k).success).toBe(true); // well-formed text…
      expect(publicKeyBytes(k)).toBeNull(); // …but not a usable key
      expect(await importPublicKey(k)).toBeNull();
      expect(await keyFingerprint(k)).toBeNull();
      for (const m of ["a", "rm -rf ~", ""]) {
        expect(await verify(k, enc.encode(m), forgedSig)).toBe(false);
      }
    }
  });

  test("ordinary keys are not caught by the filter", async () => {
    for (let i = 0; i < 20; i++) {
      const kp = await generateSigningKeyPair();
      const pub = await exportPublicKey(kp.publicKey);
      expect(await importPublicKey(pub)).not.toBeNull();
    }
  });
});
