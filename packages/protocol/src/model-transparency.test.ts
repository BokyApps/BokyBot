import { describe, expect, test } from "bun:test";
import * as f from "../testing/fixtures.ts";
import { Run } from "./domain.ts";
import {
  compareRequestedVsResolvedModel,
  sanitizeUpstreamModelId,
} from "./model-transparency.ts";

describe("sanitizeUpstreamModelId", () => {
  test("accepts valid model identifiers with namespaces, dots, colons, and dates", () => {
    expect(sanitizeUpstreamModelId("  claude-opus-5-6-20260415  ")).toBe(
      "claude-opus-5-6-20260415",
    );
    expect(sanitizeUpstreamModelId("anthropic/claude-sonnet-4-6:free")).toBe(
      "anthropic/claude-sonnet-4-6:free",
    );
    expect(sanitizeUpstreamModelId("us.anthropic.claude-opus-4-6-v1:0")).toBe(
      "us.anthropic.claude-opus-4-6-v1:0",
    );
    expect(sanitizeUpstreamModelId("gemini-4-neon-high")).toBe(
      "gemini-4-neon-high",
    );
  });

  test("rejects empty, whitespace, control/bidi characters, URLs, secret prefixes, and oversized strings", () => {
    expect(sanitizeUpstreamModelId("")).toBeUndefined();
    expect(sanitizeUpstreamModelId("   ")).toBeUndefined();
    expect(sanitizeUpstreamModelId(123)).toBeUndefined();
    expect(sanitizeUpstreamModelId("gpt 5")).toBeUndefined();
    expect(sanitizeUpstreamModelId("gpt-5\nfake")).toBeUndefined();
    expect(sanitizeUpstreamModelId("gpt-5\u202espoof")).toBeUndefined();
    expect(
      sanitizeUpstreamModelId("https://evil.example/model"),
    ).toBeUndefined();
    expect(sanitizeUpstreamModelId("sk-live-secret123")).toBeUndefined();
    expect(sanitizeUpstreamModelId("vlt_secret_handle")).toBeUndefined();
    expect(sanitizeUpstreamModelId("eyJhbGciOiJIUzI1NiJ9")).toBeUndefined();
    expect(sanitizeUpstreamModelId("a".repeat(201))).toBeUndefined();
  });
});

describe("compareRequestedVsResolvedModel", () => {
  test("returns unknown when requested or resolved is missing", () => {
    expect(
      compareRequestedVsResolvedModel({ resolvedModel: "claude-opus-5-6" }),
    ).toEqual({
      kind: "unknown",
      mismatch: false,
      resolved: "claude-opus-5-6",
    });
    expect(
      compareRequestedVsResolvedModel({ requestedModel: "claude-opus-5-6" }),
    ).toEqual({
      kind: "unknown",
      mismatch: false,
      requested: "claude-opus-5-6",
    });
  });

  test("identifies exact matches case-insensitively", () => {
    expect(
      compareRequestedVsResolvedModel({
        requestedModel: "claude-opus-5-6",
        resolvedModel: "Claude-Opus-5-6",
      }),
    ).toEqual({
      kind: "exact",
      mismatch: false,
      requested: "claude-opus-5-6",
      resolved: "Claude-Opus-5-6",
    });
  });

  test("treats generic default/auto routers as expected alias resolutions", () => {
    for (const alias of [
      "default",
      "auto",
      "openrouter/auto",
      "openrouter/free",
      "gateway/auto",
    ]) {
      expect(
        compareRequestedVsResolvedModel({
          requestedModel: alias,
          resolvedModel: "anthropic/claude-sonnet-5-6",
        }),
      ).toMatchObject({ kind: "alias_resolved", mismatch: false });
    }
  });

  test("treats short family aliases as expected when resolving within the requested family", () => {
    expect(
      compareRequestedVsResolvedModel({
        requestedModel: "opus",
        resolvedModel: "claude-opus-5-6-20260415",
      }),
    ).toMatchObject({ kind: "alias_resolved", mismatch: false });
    expect(
      compareRequestedVsResolvedModel({
        requestedModel: "sonnet[1m]",
        resolvedModel: "claude-sonnet-5-6",
      }),
    ).toMatchObject({ kind: "alias_resolved", mismatch: false });
    expect(
      compareRequestedVsResolvedModel({
        requestedModel: "haiku",
        resolvedModel: "claude-haiku-5-5",
      }),
    ).toMatchObject({ kind: "alias_resolved", mismatch: false });
    expect(
      compareRequestedVsResolvedModel({
        requestedModel: "opusplan",
        resolvedModel: "claude-sonnet-5-6",
      }),
    ).toMatchObject({ kind: "alias_resolved", mismatch: false });
  });

  test("treats provider prefixes, routing tags, dated snapshots, and effort suffixes as expected", () => {
    const benignPairs: readonly [string, string][] = [
      ["anthropic/claude-opus-5-6", "claude-opus-5-6"],
      ["claude-sonnet-5-6", "claude-sonnet-5-6-20260415"],
      ["gpt-5.4", "gpt-5.4-2026-03-01"],
      ["openai/gpt-5.4", "gpt-5.4-2026-03-01"],
      ["grok-4", "grok-4-0709"],
      ["deepseek/deepseek-chat:free", "deepseek/deepseek-chat"],
      ["models/gemini-2.5-pro", "gemini-2.5-pro-002"],
      ["gemini-4-neon", "gemini-4-neon-high"],
      ["claude-opus-4-6", "claude-opus-4-6-thinking"],
      ["claude-opus-4.6", "claude-opus-4-6"],
      ["claude-4-5-sonnet", "claude-sonnet-4-5-20260115"],
      ["claude-opus-4-6", "us.anthropic.claude-opus-4-6-v1:0"],
    ];
    for (const [requestedModel, resolvedModel] of benignPairs) {
      expect(
        compareRequestedVsResolvedModel({ requestedModel, resolvedModel }),
      ).toMatchObject({
        kind: "alias_resolved",
        mismatch: false,
      });
    }
  });

  test("flags genuine unexpected upstream substitutions and silent downgrades as mismatches", () => {
    const swapPairs: readonly [string, string][] = [
      ["gemini-4-neon", "gemini-helium"],
      ["gemini-4-neon", "gemini-4-helium-high"],
      ["gemini-4-neon-high", "gemini-4-neon-low"],
      ["claude-opus-5-6", "claude-haiku-5-5"],
      ["claude-opus-5-6", "claude-sonnet-5-6"],
      ["opus", "claude-sonnet-5-6"],
      ["sonnet", "claude-haiku-5-5"],
      ["gpt-5.4", "gpt-5.4-mini"],
      ["deepseek/deepseek-reasoner", "deepseek/deepseek-chat"],
      ["claude-sonnet-4-5", "claude-sonnet-4-6"],
      ["grok-4", "grok-3-mini"],
    ];
    for (const [requestedModel, resolvedModel] of swapPairs) {
      expect(
        compareRequestedVsResolvedModel({ requestedModel, resolvedModel }),
      ).toEqual({
        kind: "mismatch",
        mismatch: true,
        requested: requestedModel,
        resolved: resolvedModel,
      });
    }
  });
});

describe("Run schema model transparency fields", () => {
  test("parses harness and API answering brain, resolvedModel, and modelMismatch", () => {
    const parsed = Run.parse({
      ...f.run,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    });
    expect(parsed.brain?.kind).toBe("harness");
    expect(parsed.resolvedModel).toBe("gemini-helium");
    expect(parsed.modelMismatch).toBe(true);
  });
});
