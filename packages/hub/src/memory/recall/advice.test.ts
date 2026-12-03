import { describe, expect, test } from "bun:test";
import {
  extractionModelAdvice,
  extractionModelLooksReasoning,
} from "./advice.ts";

describe("M-06 extraction-model advice", () => {
  test("a reasoning model is only recommended against, never refused", () => {
    for (const model of [
      "o1",
      "o3-mini",
      "o4-mini",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "deepseek-r1",
      "qwq-32b",
      "magistral-small",
      "some-thinking-model",
    ]) {
      const advice = extractionModelAdvice(model);
      expect(advice.recommended).toBe(false);
      expect(advice.message).toContain(model);
      expect(advice.message).toContain("recommended");
    }
  });

  test("an ordinary model reads as recommended, so the advice never blocks a choice", () => {
    for (const model of ["claude-haiku-4-5", "llama3:8b", "gpt-4o-mini"]) {
      const advice = extractionModelAdvice(model);
      expect(advice.recommended).toBe(true);
      expect(extractionModelLooksReasoning(model)).toBe(false);
    }
  });

  test("the advice reads as the Hub's configured setting, not a claim about Hindsight (M-06 review)", () => {
    const advice = extractionModelAdvice("claude-haiku-4-5");
    expect(advice.message).toContain("configured as");
    expect(advice.message).toContain("HINDSIGHT_LLM_MODEL");
  });

  test("a name that is not a known reasoning scheme is treated as fine, not guessed", () => {
    expect(extractionModelLooksReasoning("future-model-9000")).toBe(false);
  });
});
