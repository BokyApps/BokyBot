/**
 * Local wire schemas for live screen preview (`screen.preview.*`) matching Section 5 of
 * the verified Stage 1 architecture plan byte-for-byte so Track A (`packages/node/**`)
 * and Track B (`packages/protocol/**`, `packages/hub/**`, `packages/client/**`,
 * `packages/ui/**`) compile independently and interoperate seamlessly on the wire.
 */
import { z } from "zod";

/** Advertised in `node.hello.features` when GUI control is enabled and a helper is reachable. */
export const NODE_FEATURE_SCREEN_PREVIEW = "screen.preview";

export const SCREEN_PREVIEW_START_METHOD = "screen.preview.start";
export const SCREEN_PREVIEW_STOP_METHOD = "screen.preview.stop";
export const SCREEN_PREVIEW_FRAME_METHOD = "screen.preview.frame";

/** Drop preview frames immediately when outbound WS `bufferedAmount` exceeds 512 KiB. */
export const SCREEN_PREVIEW_MAX_BUFFERED_BYTES = 512 * 1024;

export const ScreenPreviewStartParamsSchema = z.object({
  sessionId: z.string().min(1).max(64),
  display: z.string().min(1).max(64).optional(),
  maxFps: z.number().int().min(1).max(5).default(2),
  maxWidth: z.number().int().min(240).max(1280).default(960),
  maxBytes: z.number().int().min(16_384).max(393_216).default(262_144),
});
export type ScreenPreviewStartParams = z.output<
  typeof ScreenPreviewStartParamsSchema
>;

export const ScreenPreviewStartResultSchema = z.object({
  ok: z.boolean(),
});
export type ScreenPreviewStartResult = z.output<
  typeof ScreenPreviewStartResultSchema
>;

export const ScreenPreviewStopReasonSchema = z.enum([
  "unwatched",
  "session_ended",
  "run_ended",
  "revoked",
]);
export type ScreenPreviewStopReason = z.output<
  typeof ScreenPreviewStopReasonSchema
>;

export const ScreenPreviewStopParamsSchema = z.object({
  sessionId: z.string().min(1).max(64),
  reason: ScreenPreviewStopReasonSchema,
});
export type ScreenPreviewStopParams = z.output<
  typeof ScreenPreviewStopParamsSchema
>;

export const ScreenPreviewStopResultSchema = z.object({
  ok: z.literal(true),
});
export type ScreenPreviewStopResult = z.output<
  typeof ScreenPreviewStopResultSchema
>;

export const ScreenPreviewFrameStatusSchema = z.enum([
  "frame",
  "paused_protected",
  "stopped_override",
  "stopped_error",
]);
export type ScreenPreviewFrameStatus = z.output<
  typeof ScreenPreviewFrameStatusSchema
>;

/**
 * Invariant: when `status !== "frame"`, `data`, `mediaType`, `width`, `height` MUST be omitted.
 */
export const ScreenPreviewFrameParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(64),
    seq: z.number().int().nonnegative(),
    ts: z.number().int().nonnegative(),
    status: ScreenPreviewFrameStatusSchema,
    mediaType: z.enum(["image/png", "image/jpeg"]).optional(),
    data: z
      .string()
      .max(524_288)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/)
      .optional(),
    width: z.number().int().min(1).max(10_000).optional(),
    height: z.number().int().min(1).max(10_000).optional(),
  })
  .refine(
    (v) =>
      v.status === "frame" ||
      (v.data === undefined &&
        v.mediaType === undefined &&
        v.width === undefined &&
        v.height === undefined),
    {
      message:
        "non-frame preview statuses must not carry mediaType, data, width, or height",
    },
  );
export type ScreenPreviewFrameParams = z.output<
  typeof ScreenPreviewFrameParamsSchema
>;
