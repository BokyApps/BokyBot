import { expect, test } from "bun:test";
import {
  defaultModelFilter,
  enabledModels,
  ModelFilter,
} from "./model-filter.ts";

test("only lists stay curated as upstream models arrive, while exclusions admit new models", () => {
  expect(
    enabledModels(["a", "b", "new"], { mode: "only", ids: ["a"] }),
  ).toEqual(["a"]);
  expect(
    enabledModels(["a", "b", "new"], { mode: "all_except", ids: ["b"] }),
  ).toEqual(["a", "new"]);
  expect(enabledModels(["a", "b"])).toEqual(["a", "b"]);
});

test("thirty models start enabled and thirty-one start empty except existing selections", () => {
  expect(defaultModelFilter(Array(30).fill("a"))).toEqual({
    mode: "all_except",
    ids: [],
  });
  expect(defaultModelFilter(Array(31).fill("a"))).toEqual({
    mode: "only",
    ids: [],
  });
  expect(defaultModelFilter(Array(31).fill("a"), ["used", "used"])).toEqual({
    mode: "only",
    ids: ["used"],
  });
});

test("filter ids and counts are bounded and control characters are refused", () => {
  expect(ModelFilter.safeParse({ mode: "only", ids: ["a\nb"] }).success).toBe(
    false,
  );
  expect(
    ModelFilter.safeParse({ mode: "only", ids: Array(1025).fill("a") }).success,
  ).toBe(false);
});
