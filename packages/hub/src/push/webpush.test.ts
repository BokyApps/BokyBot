import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { fromBase64Url, toBase64Url } from "@bokybot/protocol";
import {
  decryptPushBody,
  newPushTestSubscription,
} from "../../testing/push/testing.ts";
import { buildPushBody, encryptPushMessage, vapidJwt } from "./webpush.ts";

const dec = (s: string): Uint8Array => {
  const bytes = fromBase64Url(s);
  if (!bytes) throw new Error(`not base64url: ${s}`);
  return bytes;
};

describe("RFC 8291 payload encryption", () => {
  // RFC 8291, Appendix A: fixed sender keys and salt, so the body is checkable byte for byte.
  test("reproduces the RFC 8291 test vector exactly", () => {
    const body = encryptPushMessage({
      plaintext: new TextEncoder().encode(
        "When I grow up, I want to be a watermelon",
      ),
      asPrivate: dec("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      asPublic: dec(
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
      ),
      uaPublic: dec(
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      ),
      authSecret: dec("BTBZMqHH6r4Tts7J_aSIgg"),
      salt: dec("DGv6ra1nlYgDCS1FRnbzlw"),
    });
    expect(toBase64Url(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  test("a wake-up body is a fresh, content-free ciphertext (same input, different bytes)", () => {
    const keys = {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    };
    const a = buildPushBody(keys);
    const b = buildPushBody(keys);
    expect(a.length).toBeGreaterThan(100);
    expect(a.equals(b)).toBe(false);
    // The payload never appears in the clear; only the ephemeral key and salt do.
    expect(a.toString("latin1")).not.toContain("wake");
  });

  test("a subscription key that isn't a P-256 point is refused, not sent", () => {
    expect(() =>
      buildPushBody({ p256dh: "AAAA", auth: "BTBZMqHH6r4Tts7J_aSIgg" }),
    ).toThrow();
  });

  test("the default body decrypts to exactly the content-free wake-up", () => {
    const subscription = newPushTestSubscription();
    const body = buildPushBody({
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    });
    expect(
      new TextDecoder().decode(
        decryptPushBody(new Uint8Array(body), subscription),
      ),
    ).toBe('{"v":0,"t":"wake"}');
  });

  test("a preview plaintext round-trips through the envelope", () => {
    const subscription = newPushTestSubscription();
    const plaintext = new TextEncoder().encode(
      '{"v":1,"kind":"message","title":"Boss","body":"Done"}',
    );
    const body = buildPushBody(
      { p256dh: subscription.p256dh, auth: subscription.auth },
      plaintext,
    );
    expect(decryptPushBody(new Uint8Array(body), subscription)).toEqual(
      plaintext,
    );
  });
});

describe("RFC 8292 VAPID", () => {
  test("signs an ES256 JWT that verifies, bound to the push-service origin", () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwt = vapidJwt(
      pair.privateKey,
      "https://fcm.googleapis.com",
      "mailto:admin@example.com",
      1_791_000_000_000,
    );
    const [header, claims, signature] = jwt.split(".") as [
      string,
      string,
      string,
    ];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_791_000_000 + 12 * 3600,
      sub: "mailto:admin@example.com",
    });
    const sig = dec(signature);
    // JWS ES256 wants the raw r||s, which is what node:crypto produces here.
    expect(sig.length).toBe(64);
    const ok = createVerify("SHA256")
      .update(`${header}.${claims}`)
      .verify(
        { key: pair.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(sig),
      );
    expect(ok).toBe(true);
  });
});
