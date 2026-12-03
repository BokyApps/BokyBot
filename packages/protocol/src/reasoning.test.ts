import { expect, test } from "bun:test";
import {
  ModelReasoning,
  REASONING_EFFORTS,
  ReasoningEffort,
} from "./reasoning.ts";

test("DF-21 the effort set is the canonical one, lowest first, and a stored or sent off reads as none", () => {
  expect(REASONING_EFFORTS).toEqual([
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  for (const effort of REASONING_EFFORTS)
    expect(ReasoningEffort.parse(effort)).toBe(effort);
  expect(ReasoningEffort.parse("off")).toBe("none");
  expect(ReasoningEffort.safeParse("turbo").success).toBe(false);
  expect(ReasoningEffort.safeParse("High").success).toBe(false);
});

test("DF-21 a model's levels are known efforts only, at least one, and at most the whole set", () => {
  expect(
    ModelReasoning.parse({ levels: ["off", "low"], default: "low" }),
  ).toEqual({ levels: ["none", "low"], default: "low" });
  expect(ModelReasoning.safeParse({ levels: [] }).success).toBe(false);
  expect(ModelReasoning.safeParse({ levels: ["turbo"] }).success).toBe(false);
  expect(
    ModelReasoning.safeParse({
      levels: [...REASONING_EFFORTS, "high"],
    }).success,
  ).toBe(false);
});
