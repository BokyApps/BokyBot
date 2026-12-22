import { z } from "zod";
import { hasControlChars, Timestamp } from "./common.ts";
import { ConversationId, DeviceId } from "./ids.ts";

/** Node `node.hello.features` entry advertised when `BOKY_GUI=on` and GUI tools are registered. */
export const NODE_FEATURE_SCREEN_PREVIEW = "screen.preview";

/** Verified OpenRouter `/api/v1/decisions` models surfaced for the Computer Use brain slot. */
export const OPENROUTER_DECISION_MODELS = [
  "~typesafe/jev-latest",
  "typesafe/jev-1.16",
  "~google/gemini-decision-latest",
  "google/gemini-decision-2",
] as const;

export type OpenRouterDecisionModel =
  (typeof OPENROUTER_DECISION_MODELS)[number];

const TYPESAFE_JEV_PATTERN = /^~?typesafe\/jev-[a-z0-9._-]+$/i;
const GEMINI_DECISION_PATTERN = /^~?google\/gemini-decision-[a-z0-9._-]+$/i;
const GOOGLE_GEMINI_DECISION_PATTERN =
  /^(?:models\/)?gemini-decision-[a-z0-9._-]+$/i;

export type DecisionsApiDialect = "openrouter" | "google_gemini";

/** Returns true for OpenRouter models served on `/api/v1/decisions` instead of `/chat/completions`. */
export function isOpenRouterDecisionModel(model: string): boolean {
  const id = model.trim();
  return TYPESAFE_JEV_PATTERN.test(id) || GEMINI_DECISION_PATTERN.test(id);
}

/** Returns true for native Google Gemini API decision models (`models/gemini-decision-*` or `gemini-decision-*`). */
export function isGoogleGeminiDecisionModel(model: string): boolean {
  return GOOGLE_GEMINI_DECISION_PATTERN.test(model.trim());
}

/** Returns true for any decision-only model served by a Decisions API rather than `/chat/completions`. */
export function isDecisionModel(model: string): boolean {
  return isOpenRouterDecisionModel(model) || isGoogleGeminiDecisionModel(model);
}

/** Returns true when a decision model natively supports `type: "box"` grounding requests. */
export function decisionModelSupportsBox(model: string): boolean {
  return TYPESAFE_JEV_PATTERN.test(model.trim());
}

/** Returns true for TypeSafe Jev models requiring `TypeSafe-Danger-Zone-Images: true` and 280..1568px images. */
export function isTypeSafeJevModel(model: string): boolean {
  return TYPESAFE_JEV_PATTERN.test(model.trim());
}

/** Optional semantic target/grounding string accepted by Hub-augmented GUI & Desktop tool schemas. */
export const ComputerUseTargetSchema = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (s) => !hasControlChars(s),
    "target must not contain control characters",
  );

/** Validated accessibility element reference emitted by grounded actions (`e1`, `e42`, ...). */
export const A11yRefIdSchema = z.string().regex(/^e[1-9]\d{0,4}$/);

export const ScreenPreviewStopReason = z.enum([
  "unwatched",
  "session_ended",
  "run_ended",
  "revoked",
]);
export type ScreenPreviewStopReason = z.infer<typeof ScreenPreviewStopReason>;

export const ScreenPreviewNodeStatus = z.enum([
  "frame",
  "paused_protected",
  "stopped_override",
  "stopped_error",
]);
export type ScreenPreviewNodeStatus = z.infer<typeof ScreenPreviewNodeStatus>;

export const ScreenPreviewClientStatus = z.enum([
  "frame",
  "paused_protected",
  "stopped_override",
  "stopped_error",
  "ended",
]);
export type ScreenPreviewClientStatus = z.infer<
  typeof ScreenPreviewClientStatus
>;

export const ScreenPreviewStartParams = z.object({
  sessionId: z.string().min(1).max(64),
  display: z.string().min(1).max(64).optional(),
  maxFps: z.number().int().min(1).max(5).default(2),
  maxWidth: z.number().int().min(240).max(1280).default(960),
  maxBytes: z.number().int().min(16_384).max(393_216).default(262_144),
});
export type ScreenPreviewStartParams = z.infer<typeof ScreenPreviewStartParams>;

export const ScreenPreviewStartResult = z.object({
  ok: z.boolean(),
});
export type ScreenPreviewStartResult = z.infer<typeof ScreenPreviewStartResult>;

export const ScreenPreviewStopParams = z.object({
  sessionId: z.string().min(1).max(64),
  reason: ScreenPreviewStopReason,
});
export type ScreenPreviewStopParams = z.infer<typeof ScreenPreviewStopParams>;

export const ScreenPreviewStopResult = z.object({
  ok: z.literal(true),
});
export type ScreenPreviewStopResult = z.infer<typeof ScreenPreviewStopResult>;

const base64Regex = /^[A-Za-z0-9+/]*={0,2}$/;

const framePayloadFields = {
  seq: z.number().int().nonnegative(),
  ts: z.number().int().nonnegative(),
  mediaType: z.enum(["image/png", "image/jpeg"]).optional(),
  data: z.string().max(524_288).regex(base64Regex).optional(),
  width: z.number().int().min(1).max(10_000).optional(),
  height: z.number().int().min(1).max(10_000).optional(),
};

function checkFrameFields(
  value: {
    status: string;
    mediaType?: string | undefined;
    data?: string | undefined;
    width?: number | undefined;
    height?: number | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.status !== "frame") {
    if (
      value.data !== undefined ||
      value.mediaType !== undefined ||
      value.width !== undefined ||
      value.height !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "non-frame screen preview status must not carry image fields",
      });
    }
    return;
  }
  if (
    value.data === undefined ||
    value.mediaType === undefined ||
    value.width === undefined ||
    value.height === undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "frame status requires mediaType, data, width, and height",
    });
  }
}

export const ScreenPreviewNodeFrame = z
  .object({
    sessionId: z.string().min(1).max(64),
    status: ScreenPreviewNodeStatus,
    ...framePayloadFields,
  })
  .superRefine(checkFrameFields);
export type ScreenPreviewNodeFrame = z.infer<typeof ScreenPreviewNodeFrame>;

export const ScreenPreviewWatchParams = z.object({
  deviceId: DeviceId,
  conversationId: ConversationId,
});
export type ScreenPreviewWatchParams = z.infer<typeof ScreenPreviewWatchParams>;

export const ScreenPreviewWatchResult = z.object({
  ok: z.boolean(),
  expiresAt: Timestamp.nullable(),
});
export type ScreenPreviewWatchResult = z.infer<typeof ScreenPreviewWatchResult>;

export const ScreenPreviewUnwatchParams = z.object({
  deviceId: DeviceId,
  conversationId: ConversationId,
});
export type ScreenPreviewUnwatchParams = z.infer<
  typeof ScreenPreviewUnwatchParams
>;

export const ScreenPreviewUnwatchResult = z.object({
  ok: z.literal(true),
});
export type ScreenPreviewUnwatchResult = z.infer<
  typeof ScreenPreviewUnwatchResult
>;

export const ScreenPreviewClientFrame = z
  .object({
    deviceId: DeviceId,
    conversationId: ConversationId,
    status: ScreenPreviewClientStatus,
    ...framePayloadFields,
  })
  .superRefine(checkFrameFields);
export type ScreenPreviewClientFrame = z.infer<typeof ScreenPreviewClientFrame>;

export function isComputerUseHost(hostname: string): boolean {
  return hostname.toLowerCase() === "openrouter.ai";
}

export function isGoogleGeminiHost(hostname: string): boolean {
  return hostname.toLowerCase() === "generativelanguage.googleapis.com";
}

export function isDecisionsApiHost(hostname: string): boolean {
  return isComputerUseHost(hostname) || isGoogleGeminiHost(hostname);
}

/**
 * Resolves the Decisions API POST endpoint and wire dialect from a provider's configured `baseUrl`.
 * - OpenRouter (`https://openrouter.ai/api/v1`) -> `.../api/v1/decisions` (`openrouter`)
 * - Google Gemini API (`https://generativelanguage.googleapis.com/v1beta/openai` or `/v1beta`)
 *   -> `https://generativelanguage.googleapis.com/v1beta/decisions` (`google_gemini`)
 */
export function resolveDecisionsEndpoint(baseUrl: string): {
  endpoint: string;
  dialect: DecisionsApiDialect;
} {
  const trimmed = baseUrl.replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (isGoogleGeminiHost(u.hostname)) {
      const cleanedPath = u.pathname
        .replace(/\/+$/, "")
        .replace(/\/openai$/i, "")
        .replace(/\/decisions$/i, "");
      const prefix = cleanedPath || "/v1beta";
      return {
        endpoint: `${u.origin}${prefix}/decisions`,
        dialect: "google_gemini",
      };
    }
  } catch {
    // Fall back to OpenRouter-style URL construction below.
  }
  const withoutSuffix = trimmed.replace(/\/decisions$/i, "");
  return {
    endpoint: `${withoutSuffix}/decisions`,
    dialect: "openrouter",
  };
}
