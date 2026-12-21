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

test("thirty models start enabled and larger catalogs default to curated chat models plus existing selections", () => {
  expect(defaultModelFilter(Array(30).fill("a"))).toEqual({
    mode: "all_except",
    ids: [],
  });
  expect(
    defaultModelFilter(Array.from({ length: 31 }, (_, i) => `m-${i}`)),
  ).toEqual({
    mode: "only",
    ids: Array.from({ length: 10 }, (_, i) => `m-${i}`),
  });
  expect(
    defaultModelFilter(
      Array.from({ length: 31 }, (_, i) => `m-${i}`),
      ["used", "used"],
    ),
  ).toEqual({
    mode: "only",
    ids: ["used", ...Array.from({ length: 10 }, (_, i) => `m-${i}`)],
  });

  const hugeCatalog = [
    "text-embedding-3-large",
    "tts-1",
    "openai/gpt-4o",
    "openai/gpt-4.1",
    "openai/gpt-5",
    "openai/o3",
    "anthropic/claude-sonnet-4-5",
    "anthropic/claude-opus-4-1",
    "anthropic/claude-haiku-4-5",
    "google/gemini-2.5-pro",
    "google/gemini-2.5-flash",
    "x-ai/grok-4",
    "deepseek/deepseek-r1",
    "qwen/qwen3-235b",
    "meta-llama/llama-4-maverick",
    ...Array.from({ length: 25 }, (_, i) => `misc/model-${i}`),
  ];
  const filtered = defaultModelFilter(hugeCatalog, ["pinned/custom"]);
  expect(filtered.mode).toBe("only");
  expect(filtered.ids).toContain("pinned/custom");
  expect(filtered.ids).toContain("anthropic/claude-sonnet-4-5");
  expect(filtered.ids).toContain("openai/gpt-5");
  expect(filtered.ids).toContain("google/gemini-2.5-pro");
  expect(filtered.ids).not.toContain("text-embedding-3-large");
  expect(filtered.ids).not.toContain("tts-1");
  expect(filtered.ids.length).toBeLessThanOrEqual(13);

  const withDecision = defaultModelFilter([
    ...hugeCatalog,
    "~typesafe/jev-latest",
    "~google/gemini-decision-latest",
  ]);
  expect(withDecision.ids).toContain("~typesafe/jev-latest");
  expect(withDecision.ids).toContain("~google/gemini-decision-latest");
  expect(withDecision.ids).toContain("anthropic/claude-sonnet-4-5");
});

test("filter ids and counts are bounded and control characters are refused", () => {
  expect(ModelFilter.safeParse({ mode: "only", ids: ["a\nb"] }).success).toBe(
    false,
  );
  expect(
    ModelFilter.safeParse({ mode: "only", ids: Array(1025).fill("a") }).success,
  ).toBe(false);
});
