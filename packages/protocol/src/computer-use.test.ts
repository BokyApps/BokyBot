import { expect, test } from "bun:test";
import {
  A11yRefIdSchema,
  ComputerUseTargetSchema,
  decisionModelSupportsBox,
  isDecisionModel,
  isDecisionsApiHost,
  isGoogleGeminiDecisionModel,
  isGoogleGeminiHost,
  isOpenRouterDecisionModel,
  isTypeSafeJevModel,
  NODE_FEATURE_SCREEN_PREVIEW,
  OPENROUTER_DECISION_MODELS,
  resolveDecisionsEndpoint,
  ScreenPreviewClientFrame,
  ScreenPreviewNodeFrame,
  ScreenPreviewStartParams,
} from "./computer-use.ts";
import { ConversationId, DeviceId } from "./ids.ts";

test("recognizes verified OpenRouter decision models and box support", () => {
  expect(NODE_FEATURE_SCREEN_PREVIEW).toBe("screen.preview");
  for (const model of OPENROUTER_DECISION_MODELS) {
    expect(isOpenRouterDecisionModel(model)).toBe(true);
  }
  expect(decisionModelSupportsBox("~typesafe/jev-latest")).toBe(true);
  expect(decisionModelSupportsBox("typesafe/jev-1.16")).toBe(true);
  expect(decisionModelSupportsBox("~google/gemini-decision-latest")).toBe(
    false,
  );
  expect(decisionModelSupportsBox("google/gemini-decision-2")).toBe(false);
  expect(isTypeSafeJevModel("~typesafe/jev-latest")).toBe(true);
  expect(isTypeSafeJevModel("google/gemini-decision-2")).toBe(false);
  expect(isOpenRouterDecisionModel("anthropic/claude-sonnet-4")).toBe(false);
  expect(isOpenRouterDecisionModel("google/gemini-2.5-flash")).toBe(false);
});

test("validates screen preview frame invariants and bounds", () => {
  const start = ScreenPreviewStartParams.parse({ sessionId: "sess-1" });
  expect(start.maxFps).toBe(2);
  expect(start.maxWidth).toBe(960);
  expect(start.maxBytes).toBe(262_144);

  expect(
    ScreenPreviewNodeFrame.safeParse({
      sessionId: "sess-1",
      seq: 1,
      ts: 1000,
      status: "frame",
      mediaType: "image/png",
      data: "iVBORw0KGgo=",
      width: 640,
      height: 360,
    }).success,
  ).toBe(true);

  expect(
    ScreenPreviewNodeFrame.safeParse({
      sessionId: "sess-1",
      seq: 2,
      ts: 1500,
      status: "paused_protected",
    }).success,
  ).toBe(true);

  // Non-frame status MUST NOT carry image bytes or metadata
  expect(
    ScreenPreviewNodeFrame.safeParse({
      sessionId: "sess-1",
      seq: 3,
      ts: 2000,
      status: "paused_protected",
      data: "iVBORw0KGgo=",
    }).success,
  ).toBe(false);

  // Frame status MUST carry all image fields
  expect(
    ScreenPreviewNodeFrame.safeParse({
      sessionId: "sess-1",
      seq: 4,
      ts: 2500,
      status: "frame",
      data: "iVBORw0KGgo=",
    }).success,
  ).toBe(false);

  expect(
    ScreenPreviewClientFrame.safeParse({
      deviceId: DeviceId.parse("dev_00000001"),
      conversationId: ConversationId.parse("cnv_00000001"),
      seq: 5,
      ts: 3000,
      status: "ended",
    }).success,
  ).toBe(true);
});

test("validates target text and a11y ref ids", () => {
  expect(ComputerUseTargetSchema.safeParse("Save button").success).toBe(true);
  expect(ComputerUseTargetSchema.safeParse("bad\nline").success).toBe(false);
  expect(A11yRefIdSchema.safeParse("e1").success).toBe(true);
  expect(A11yRefIdSchema.safeParse("e12345").success).toBe(true);
  expect(A11yRefIdSchema.safeParse("e0").success).toBe(false);
  expect(A11yRefIdSchema.safeParse("e123456").success).toBe(false);
  expect(A11yRefIdSchema.safeParse("btn-1").success).toBe(false);
});

test("recognizes Google Gemini Decisions models, hosts, and endpoint resolution", () => {
  expect(isGoogleGeminiHost("generativelanguage.googleapis.com")).toBe(true);
  expect(isGoogleGeminiHost("openrouter.ai")).toBe(false);
  expect(isDecisionsApiHost("generativelanguage.googleapis.com")).toBe(true);
  expect(isDecisionsApiHost("openrouter.ai")).toBe(true);
  expect(isDecisionsApiHost("api.openai.com")).toBe(false);

  expect(isGoogleGeminiDecisionModel("models/gemini-decision-2")).toBe(true);
  expect(isGoogleGeminiDecisionModel("gemini-decision-2")).toBe(true);
  expect(isGoogleGeminiDecisionModel("models/gemini-decision-1")).toBe(true);
  expect(isGoogleGeminiDecisionModel("models/gemini-2.5-flash")).toBe(false);
  expect(isDecisionModel("models/gemini-decision-2")).toBe(true);
  expect(isDecisionModel("~google/gemini-decision-latest")).toBe(true);
  expect(isDecisionModel("models/gemini-2.5-flash")).toBe(false);

  expect(
    resolveDecisionsEndpoint(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    ),
  ).toEqual({
    endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
    dialect: "google_gemini",
  });
  expect(
    resolveDecisionsEndpoint(
      "https://generativelanguage.googleapis.com/v1beta",
    ),
  ).toEqual({
    endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
    dialect: "google_gemini",
  });
  expect(resolveDecisionsEndpoint("https://openrouter.ai/api/v1")).toEqual({
    endpoint: "https://openrouter.ai/api/v1/decisions",
    dialect: "openrouter",
  });
});
