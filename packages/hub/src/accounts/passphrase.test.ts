import { describe, expect, test } from "bun:test";
import {
  generateTemporaryPassphrase,
  PASSPHRASE_SEPARATOR,
  PASSPHRASE_WORD_COUNT,
  PASSPHRASE_WORDLIST,
} from "./passphrase.ts";
import { MIN_PASSWORD } from "./service.ts";

describe("3-word temporary passphrase generator", () => {
  test("wordlist is a clean curated set of unique everyday lowercase words", () => {
    expect(PASSPHRASE_WORDLIST.length).toBeGreaterThanOrEqual(1000);
    const unique = new Set(PASSPHRASE_WORDLIST);
    expect(unique.size).toBe(PASSPHRASE_WORDLIST.length);
    for (const word of PASSPHRASE_WORDLIST) {
      expect(word).toMatch(/^[a-z]{4,9}$/);
    }
    for (const excluded of [
      "beaver",
      "cougar",
      "cracker",
      "knob",
      "rifle",
      "screw",
      "shaft",
      "swallow",
      "tart",
      "tramp",
    ]) {
      expect(unique.has(excluded)).toBe(false);
    }
  });

  test("generates 3 distinct hyphen-separated English words meeting MIN_PASSWORD", () => {
    const wordlist = new Set(PASSPHRASE_WORDLIST);
    const generated = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const phrase = generateTemporaryPassphrase();
      expect(phrase.length).toBeGreaterThanOrEqual(MIN_PASSWORD);
      const parts = phrase.split(PASSPHRASE_SEPARATOR);
      expect(parts).toHaveLength(PASSPHRASE_WORD_COUNT);
      expect(new Set(parts).size).toBe(PASSPHRASE_WORD_COUNT);
      for (const part of parts) {
        expect(wordlist.has(part)).toBe(true);
      }
      generated.add(phrase);
    }
    // Over 100 draws from >1,000^3 space, collisions should be practically impossible.
    expect(generated.size).toBeGreaterThanOrEqual(99);
  });
});
