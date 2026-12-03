import { describe, expect, test } from "bun:test";
import {
  base32Decode,
  base32Encode,
  newTotpSecret,
  totpAt,
  verifyTotp,
} from "./totp.ts";

describe("TOTP (RFC 6238)", () => {
  // RFC 6238 appendix B, SHA-1 seed "12345678901234567890": the 8-digit codes' last 6 digits.
  const seed = new TextEncoder().encode("12345678901234567890");
  test("matches the RFC's test vectors", () => {
    expect(totpAt(seed, Math.floor(59 / 30))).toBe("287082");
    expect(totpAt(seed, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totpAt(seed, Math.floor(2000000000 / 30))).toBe("279037");
  });

  test("base32 round-trips, and a seed is 160 bits", () => {
    const secret = newTotpSecret();
    expect(base32Decode(secret)?.length).toBe(20);
    expect(base32Decode(base32Encode(seed))).toEqual(seed);
    expect(base32Decode("not base32!")).toBeNull();
  });

  test("a code is accepted within one step of drift, once, and never an older one", () => {
    const secret = base32Encode(seed);
    const now = 1_791_000_000_000;
    const step = Math.floor(now / 30_000);
    const code = totpAt(seed, step);
    expect(verifyTotp(secret, code, now, null)).toBe(step);
    expect(verifyTotp(secret, code, now + 30_000, null)).toBe(step);
    expect(verifyTotp(secret, code, now + 90_000, null)).toBeNull();
    // Single use: once `step` is recorded, the same code (or an older one) is refused.
    expect(verifyTotp(secret, code, now, step)).toBeNull();
    expect(verifyTotp(secret, totpAt(seed, step - 1), now, step)).toBeNull();
    expect(verifyTotp(secret, "12345", now, null)).toBeNull();
    expect(verifyTotp(secret, "abcdef", now, null)).toBeNull();
  });
});
