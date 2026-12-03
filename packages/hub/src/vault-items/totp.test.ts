import { describe, expect, test } from "bun:test";
import { decodeBase32, parseTotp, totpCode, totpNow } from "./totp.ts";

/*
 * RFC 6238 Appendix B: the reference seeds and the code each one produces at the times
 * the RFC names, with 8 digits. A TOTP that matches these is the algorithm; anything else
 * is a lookalike that would fail a real sign-in.
 */
const SEEDS = {
  SHA1: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  SHA256: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA",
  SHA512:
    "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA",
} as const;

const VECTORS: {
  seconds: number;
  sha1: string;
  sha256: string;
  sha512: string;
}[] = [
  { seconds: 59, sha1: "94287082", sha256: "46119246", sha512: "90693936" },
  {
    seconds: 1111111109,
    sha1: "07081804",
    sha256: "68084774",
    sha512: "25091201",
  },
  {
    seconds: 1111111111,
    sha1: "14050471",
    sha256: "67062674",
    sha512: "99943326",
  },
  {
    seconds: 1234567890,
    sha1: "89005924",
    sha256: "91819424",
    sha512: "93441116",
  },
  {
    seconds: 2000000000,
    sha1: "69279037",
    sha256: "90698825",
    sha512: "38618901",
  },
  {
    seconds: 20000000000,
    sha1: "65353130",
    sha256: "77737706",
    sha512: "47863826",
  },
];

const uri = (algorithm: string): string =>
  `otpauth://totp/BokyBot:test?secret=${SEEDS[algorithm as keyof typeof SEEDS]}&digits=8&period=30&algorithm=${algorithm}`;

describe("RFC 6238 Appendix B", () => {
  for (const { seconds, sha1, sha256, sha512 } of VECTORS) {
    const at = seconds * 1000;
    test(`SHA1 at ${seconds}s is ${sha1}`, () => {
      const config = parseTotp(uri("SHA1"));
      expect(config).not.toBeNull();
      expect(config && totpCode(config, at)).toBe(sha1);
    });
    test(`SHA256 at ${seconds}s is ${sha256}`, () => {
      const config = parseTotp(uri("SHA256"));
      expect(config).not.toBeNull();
      expect(config && totpCode(config, at)).toBe(sha256);
    });
    test(`SHA512 at ${seconds}s is ${sha512}`, () => {
      const config = parseTotp(uri("SHA512"));
      expect(config).not.toBeNull();
      expect(config && totpCode(config, at)).toBe(sha512);
    });
  }
});

describe("a seed as a person pastes it", () => {
  test("a bare base32 seed is SHA1, 6 digits, 30 seconds", () => {
    const config = parseTotp(SEEDS.SHA1);
    expect(config).not.toBeNull();
    expect(config?.digits).toBe(6);
    expect(config?.period).toBe(30);
    expect(config?.algorithm).toBe("SHA1");
    // The RFC's own 8-digit code, cut to the last 6 an app shows.
    expect(config && totpCode(config, 59_000)).toBe("287082");
  });

  test("lower case, spaces and padding are accepted, as an app prints them", () => {
    const spaced = "gezd gnbv gy3t qojq gezd gnbv gy3t qojq";
    const seedOf = (text: string) => Array.from(parseTotp(text)?.secret ?? []);
    expect(seedOf(spaced)).toEqual(seedOf(SEEDS.SHA1));
    expect(seedOf(`${SEEDS.SHA1}====`)).toEqual(seedOf(SEEDS.SHA1));
  });

  test("an otpauth URI carries its own digits, period and algorithm", () => {
    const config = parseTotp(
      "otpauth://totp/Example:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example&digits=7&period=60&algorithm=sha256",
    );
    expect(config?.digits).toBe(7);
    expect(config?.period).toBe(60);
    expect(config?.algorithm).toBe("SHA256");
    expect(Array.from(config?.secret ?? [])).toEqual(
      Array.from(decodeBase32("JBSWY3DPEHPK3PXP") ?? []),
    );
  });

  test("an unparseable or impossible seed is null, never a throw", () => {
    for (const bad of [
      "",
      "   ",
      "not base32!",
      "ABC",
      "otpauth://hotp/Example?secret=JBSWY3DPEHPK3PXP&counter=1",
      "otpauth://totp/Example",
      "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&digits=5",
      "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&digits=9",
      "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&period=0",
      "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&period=301",
      "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
      "otpauth://totp/Example?secret=%%%%",
      "http://totp/Example?secret=JBSWY3DPEHPK3PXP",
    ]) {
      expect([bad, parseTotp(bad)]).toEqual([bad, null]);
    }
  });
});

describe("a live code", () => {
  test("lasts its period and names when it stops", () => {
    const config = parseTotp("JBSWY3DPEHPK3PXP");
    expect(config).not.toBeNull();
    if (!config) return;
    const at = 1_700_000_000_000; // 2023-11-14T22:13:20Z, 20 s into a 30 s step
    const now = totpNow(config, at);
    expect(now).toEqual({
      code: totpCode(config, at),
      period: 30,
      validUntil: 1_700_000_010_000,
    });
    // At the boundary the code changes and the new window runs 30 s.
    const next = totpNow(config, now.validUntil);
    expect(next.code).not.toBe(now.code);
    expect(next.validUntil).toBe(now.validUntil + 30_000);
  });

  test("an empty decode is null rather than a zero-length key", () => {
    expect(decodeBase32("")).toBeNull();
    expect(decodeBase32("====")).toBeNull();
  });
});
