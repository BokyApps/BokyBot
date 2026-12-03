import { describe, expect, test } from "bun:test";
import {
  cleanOutcomeText,
  failedOutcome,
  OUTCOME_TEXT_MAX,
  parseCardOutcome,
} from "./card-outcome.ts";

const SHA = "a".repeat(40);

describe("H-80: the outcome contract's shapes", () => {
  test("the last line of an answer is the outcome, and only that line", () => {
    const parsed = parseCardOutcome(
      `I read the parser and fixed it.\nThe test passes now.\nDONE ${SHA}`,
    );
    expect(parsed).toEqual({ kind: "done", sha: SHA });
  });

  test("an answer with no outcome line has no outcome", () => {
    expect(parseCardOutcome("I read the parser and fixed it.")).toEqual({
      kind: "missing",
    });
    expect(parseCardOutcome("")).toEqual({ kind: "missing" });
    expect(parseCardOutcome(undefined)).toEqual({ kind: "missing" });
  });

  test("an outcome that is not one of the three shapes is malformed", () => {
    expect(parseCardOutcome("DONE")).toEqual({ kind: "malformed" });
    expect(parseCardOutcome("DONE not-a-commit")).toEqual({
      kind: "malformed",
    });
    expect(parseCardOutcome("FAILED")).toEqual({ kind: "malformed" });
    expect(parseCardOutcome("BLOCKED")).toEqual({ kind: "malformed" });
    expect(parseCardOutcome(`DONE ${SHA} and a bit more`)).toEqual({
      kind: "malformed",
    });
  });

  test("repeated or conflicting outcomes are malformed even when DONE is last", () => {
    for (const first of [
      `DONE ${SHA}`,
      "FAILED tests failed",
      "BLOCKED choose a database",
    ]) {
      expect(parseCardOutcome(`${first}\nDONE ${SHA}`)).toEqual({
        kind: "malformed",
      });
      expect(parseCardOutcome(`**${first}**\n\`DONE ${SHA}\``)).toEqual({
        kind: "malformed",
      });
    }
  });

  test("a `FAILED` reason and a `BLOCKED` need are one clean line", () => {
    expect(parseCardOutcome("FAILED the tests do not pass")).toEqual({
      kind: "failed",
      reason: "the tests do not pass",
    });
    expect(
      parseCardOutcome("BLOCKED the owner must pick the database"),
    ).toEqual({
      kind: "blocked",
      need: "the owner must pick the database",
    });
  });

  test("a reason is text, never instructions: control characters are gone", () => {
    const parsed = parseCardOutcome(
      "FAILED the\u0000 parser\u200b ignores the last line",
    );
    expect(parsed).toEqual({
      kind: "failed",
      reason: "the parser ignores the last line",
    });
  });

  test("an outcome spread over two lines is not an outcome", () => {
    expect(
      parseCardOutcome("FAILED the parser\nignores the last line"),
    ).toEqual({ kind: "missing" });
  });

  test("a reason is bounded", () => {
    const parsed = parseCardOutcome(
      `FAILED ${"x".repeat(OUTCOME_TEXT_MAX + 100)}`,
    );
    expect(parsed.kind).toBe("failed");
    if (parsed.kind !== "failed") throw new Error("unreachable");
    expect(parsed.reason).toHaveLength(OUTCOME_TEXT_MAX);
  });

  test("an outcome a model wrapped in backticks or asterisks is the same outcome", () => {
    expect(parseCardOutcome(`\`DONE ${SHA}\``)).toEqual({
      kind: "done",
      sha: SHA,
    });
    expect(parseCardOutcome(`**DONE ${SHA}**`)).toEqual({
      kind: "done",
      sha: SHA,
    });
    expect(parseCardOutcome("`FAILED the tests do not pass`")).toEqual({
      kind: "failed",
      reason: "the tests do not pass",
    });
    // Only the wrapping comes off: what is inside it is read as it is.
    expect(parseCardOutcome(`\`DONE ${SHA} and a bit more\``)).toEqual({
      kind: "malformed",
    });
  });

  test("the Hub's own reason for a run that never got one is a failure", () => {
    expect(failedOutcome("the run reached its deadline")).toEqual({
      kind: "failed",
      reason: "the run reached its deadline",
    });
  });

  test("cleaning an outcome text leaves one line of plain text", () => {
    expect(cleanOutcomeText("a\u0007b\u200bc\n\nd")).toBe("abc d");
  });
});
