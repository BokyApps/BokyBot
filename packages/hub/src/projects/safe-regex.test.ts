import { describe, expect, test } from "bun:test";
import {
  MAX_WATCH_MATCH_CHARS,
  testSafeRegex,
  validateSafeRegex,
} from "./safe-regex.ts";

describe("ReDoS-safe watch regex validator", () => {
  test.each([
    ["BUILD SUCCEEDED"],
    ["^ERROR:\\s+.+$"],
    ["exit code [1-9]\\d*"],
    ["(?:PASS|FAIL):\\s+\\d+"],
    ["\\b(?:done|complete|finished)\\b"],
    ["step\\s+[0-9]{1,3}/[0-9]{1,3}"],
    ["literal\\{brace\\}"],
    ["\\d{4}-\\d{2}-\\d{2}\\s+OK"],
    ["v\\d{1,3}\\.\\d{1,3}\\.?\\d{0,3}\\s+ready"],
  ])("accepts linear-safe pattern %p", (pattern) => {
    const res = validateSafeRegex(pattern);
    expect(res.ok).toBe(true);
  });

  test.each([
    ["", "empty"],
    ["a".repeat(257), "too long"],
    ["foo\x00bar", "control char"],
    ["(a+)+$", "nested quantifier +"],
    ["(a*)*$", "nested quantifier *"],
    ["([a-z]+)*$", "nested charclass quantifier"],
    ["(a+){2,5}$", "nested bounded quantifier"],
    ["(?:a?a?)+$", "optional quantifier inside repeated group"],
    ["(?:(?:a|aa))+$", "nested alternation inside repeated group"],
    [".*.*.*$", "polynomial >2 unbounded quantifiers"],
    ["(a|aa)+$", "quantified alternation"],
    ["(foo|bar)*$", "quantified alternation *"],
    ["(\\w+)\\1", "numeric backreference"],
    ["(?<x>\\w+)\\k<x>", "named backreference"],
    ["(?=secret)foo", "positive lookahead"],
    ["(?!ok)err", "negative lookahead"],
    ["(?<=err)foo", "lookbehind"],
    ["a{1,200}", "repetition bound > 100"],
    ["a{101}", "exact repetition bound > 100"],
    ["(((((((a)))))))", "nesting depth > 6"],
    ["a++", "stacked quantifiers"],
    ["[unclosed", "unclosed char class"],
    ["(unclosed", "unclosed group"],
    [`${"a?".repeat(30)}${"a".repeat(30)}`, "exponential optional chain ReDoS"],
    [
      `${"(?:a)?".repeat(25)}${"a".repeat(25)}`,
      "exponential optional group chain ReDoS",
    ],
    [`${".{0,100}".repeat(6)}X`, "bounded range branching explosion ReDoS"],
    [`${".{0,100}".repeat(3)}X`, "bounded range branching product > cap ReDoS"],
    ["a?b?c?d?e?f?", "more than 5 variable-width quantifiers"],
    [`${"(a|a)".repeat(10)}X`, "sequential unquantified alternation ReDoS"],
    ["(a|aa)?X", "optional alternation group ReDoS"],
    [".*.*.{0,10}X", "2 unbounded + bounded quantifier amplification"],
    [".{0,10}.*.*X", "bounded + 2 unbounded quantifier amplification"],
    [".*.{0,100}.{0,100}X", "1 unbounded + large bounded branching ReDoS"],
  ])("rejects unsafe or invalid pattern %p (%s)", (pattern) => {
    const res = validateSafeRegex(pattern);
    expect(res.ok).toBe(false);
  });

  test("matches against bounded 16 KB tail with ANSI/CR spinner normalization", () => {
    const prefix = `${"x".repeat(500)}\nOLD_DONE_MARKER\n`;
    const suffix = `${"y".repeat(MAX_WATCH_MATCH_CHARS + 50)}\n\x1b[32mspinner\rREAL_DONE\x1b[0m\n`;
    const combined = `${prefix}${suffix}`;
    // Old marker before the 16 KB tail window is ignored; recent ANSI+CR marker matches cleanly.
    expect(testSafeRegex("OLD_DONE_MARKER", combined)).toBe(false);
    expect(testSafeRegex("^REAL_DONE$", combined)).toBe(true);
  });
});
