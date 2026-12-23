import { expect, test } from "bun:test";
import {
  approvalModelRejectionReason,
  curatedChatModels,
  defaultModelFilter,
  enabledModels,
  isApprovalChatModel,
  isChatModel,
  isRetiredApprovalModel,
  isTaskChatModel,
  ModelFilter,
  taskBrainModelRejectionReason,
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

test("Google Gemini API catalogs curate working modern chat models and exclude retired 2.5/argon and non-chat models", () => {
  const geminiCatalog = [
    "models/antigravity-preview-05-2026",
    "models/aqa",
    "models/deep-research-preview-04-2026",
    "models/gemini-2.5-computer-use-preview-10-2025",
    "models/gemini-2.5-flash",
    "models/gemini-2.5-flash-image",
    "models/gemini-2.5-pro",
    "models/gemini-3.1-pro-preview",
    "models/gemini-3.5-flash",
    "models/gemini-3.5-flash-lite",
    "models/gemini-3.8-flash",
    "models/gemini-3.8-flash-tts",
    "models/gemini-3.8-live",
    "models/gemini-4-argon",
    "models/gemini-4-carbon",
    "models/gemini-4-helium",
    "models/gemini-4-neon",
    "models/gemini-decision-2",
    "models/gemini-embedding-2",
    "models/gemini-flash-latest",
    "models/gemini-flash-lite-latest",
    "models/gemini-nano-banana-3",
    "models/gemini-pro-latest",
    "models/gemini-robotics-er-2-preview",
    "models/genie-4",
    "models/lyria-4",
    ...Array.from({ length: 10 }, (_, i) => `models/other-${i}`),
  ];

  expect(isChatModel("models/gemini-3.5-flash-lite")).toBe(true);
  expect(isChatModel("models/gemini-flash-latest")).toBe(true);
  expect(isChatModel("models/antigravity-preview-05-2026")).toBe(false);
  expect(isChatModel("models/gemini-2.5-flash-image")).toBe(false);
  expect(isChatModel("models/gemini-decision-2")).toBe(false);
  expect(isChatModel("models/aqa")).toBe(false);

  const filtered = defaultModelFilter(geminiCatalog);
  expect(filtered.mode).toBe("only");
  expect(filtered.ids).toContain("models/gemini-flash-latest");
  expect(filtered.ids).toContain("models/gemini-flash-lite-latest");
  expect(filtered.ids).toContain("models/gemini-pro-latest");
  expect(filtered.ids).toContain("models/gemini-3.5-flash");
  expect(filtered.ids).toContain("models/gemini-3.5-flash-lite");
  expect(filtered.ids).toContain("models/gemini-4-carbon");
  expect(filtered.ids).not.toContain("models/gemini-2.5-flash");
  expect(filtered.ids).not.toContain("models/gemini-2.5-pro");
  expect(filtered.ids).not.toContain("models/gemini-2.5-flash-image");
  expect(filtered.ids).not.toContain("models/gemini-4-argon");
  expect(filtered.ids).not.toContain("models/antigravity-preview-05-2026");
  expect(filtered.ids).not.toContain("models/gemini-decision-2");
  expect(curatedChatModels(geminiCatalog)[0]).toBe(
    "models/gemini-flash-latest",
  );
});

test("approval model eligibility rejects decision-only, non-chat, and retired models while allowing chat models", () => {
  for (const ok of [
    "haiku",
    "sonnet",
    "opus",
    "claude-haiku-4-5-20251001",
    "gpt-5.6-luna",
    "grok-4.7",
    "models/gemini-3.5-flash-lite",
    "anthropic/claude-haiku-4-5",
  ]) {
    expect(isApprovalChatModel(ok)).toBe(true);
    expect(approvalModelRejectionReason(ok)).toBeNull();
  }

  expect(isApprovalChatModel("~typesafe/jev-latest")).toBe(false);
  expect(approvalModelRejectionReason("~typesafe/jev-latest")).toMatch(
    /Computer Use/i,
  );
  expect(isApprovalChatModel("models/gemini-decision-2")).toBe(false);
  expect(approvalModelRejectionReason("models/gemini-decision-2")).toMatch(
    /Computer Use/i,
  );
  expect(isApprovalChatModel("text-embedding-3-large")).toBe(false);
  expect(approvalModelRejectionReason("models/gemini-2.5-flash-image")).toMatch(
    /chat models/i,
  );
  expect(isApprovalChatModel("models/antigravity-preview-05-2026")).toBe(false);
  expect(isRetiredApprovalModel("models/gemini-4-argon")).toBe(true);
  expect(isApprovalChatModel("models/gemini-4-argon")).toBe(false);
  expect(approvalModelRejectionReason("models/gemini-4-argon")).toMatch(
    /retired/i,
  );
});

test("task brain model eligibility rejects decision-only, non-chat, and retired models while allowing chat models", () => {
  for (const ok of [
    "gemini-4-neon",
    "gemini-4-helium",
    "gemini-4-carbon",
    "deepseek/deepseek-r1",
    "claude-sonnet-4-6",
  ]) {
    expect(isTaskChatModel(ok)).toBe(true);
    expect(taskBrainModelRejectionReason(ok)).toBeNull();
  }
  expect(isTaskChatModel("gemini-decision-2")).toBe(false);
  expect(isTaskChatModel("~google/gemini-decision-latest")).toBe(false);
  expect(isTaskChatModel("~typesafe/jev-latest")).toBe(false);
  expect(isTaskChatModel("gemini-4-argon")).toBe(false);
  expect(isTaskChatModel("text-embedding-3-large")).toBe(false);
  expect(taskBrainModelRejectionReason("gemini-decision-2")).toMatch(
    /decision/i,
  );
});

test("curatedChatModels prefers latest Claude 5.6 models over older 4.x/5.5 and skips :batch variants", () => {
  const catalog = [
    "anthropic/claude-fable-5",
    "anthropic/claude-fable-5.1",
    "anthropic/claude-fable-5.2",
    "anthropic/claude-fable-5.2:batch",
    "anthropic/claude-haiku-4.5",
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-haiku-5.5:batch",
    "anthropic/claude-opus-4.1",
    "anthropic/claude-opus-4.5",
    "anthropic/claude-opus-4.8",
    "anthropic/claude-opus-5",
    "anthropic/claude-opus-5.5",
    "anthropic/claude-opus-5.6",
    "anthropic/claude-opus-5.6:batch",
    "anthropic/claude-sonnet-4.5",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-sonnet-5.6",
    "anthropic/claude-sonnet-5.6:batch",
    "openai/gpt-5",
    "google/gemini-4-neon",
    "x-ai/grok-4",
    "deepseek/deepseek-r1",
    ...Array.from({ length: 15 }, (_, i) => `misc/model-${i}`),
  ];
  const filtered = defaultModelFilter(catalog);
  expect(filtered.mode).toBe("only");
  expect(filtered.ids).toContain("anthropic/claude-opus-5.6");
  expect(filtered.ids).toContain("anthropic/claude-sonnet-5.6");
  expect(filtered.ids).toContain("anthropic/claude-fable-5.2");
  expect(filtered.ids).toContain("anthropic/claude-haiku-5.5");
  expect(filtered.ids).not.toContain("anthropic/claude-opus-4.1");
  expect(filtered.ids).not.toContain("anthropic/claude-opus-5.6:batch");
  expect(filtered.ids).not.toContain("anthropic/claude-sonnet-5.6:batch");
  expect(filtered.ids).toContain("openai/gpt-5");

  for (const id of [
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-fable-5-2",
    "claude-haiku-5-5",
    "anthropic/claude-opus-5.6",
    "anthropic/claude-sonnet-5.6",
  ]) {
    expect(isApprovalChatModel(id)).toBe(true);
    expect(isTaskChatModel(id)).toBe(true);
  }
});
