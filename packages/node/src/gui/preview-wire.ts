/**
 * Wire schemas for live screen preview (`screen.preview.*`), re-exported directly from
 * `@bokybot/protocol` so node and Hub always share one authoritative contract (including
 * `checkFrameFields` validation for `status === "frame"`).
 */
import {
  NODE_FEATURE_SCREEN_PREVIEW,
  ScreenPreviewStartParams as ProtocolScreenPreviewStartParams,
  ScreenPreviewStartResult as ProtocolScreenPreviewStartResult,
  ScreenPreviewStopParams as ProtocolScreenPreviewStopParams,
  ScreenPreviewStopReason as ProtocolScreenPreviewStopReason,
  ScreenPreviewStopResult as ProtocolScreenPreviewStopResult,
  ScreenPreviewNodeFrame,
  ScreenPreviewNodeStatus,
} from "@bokybot/protocol";
import type { z } from "zod";

export { NODE_FEATURE_SCREEN_PREVIEW };

export const SCREEN_PREVIEW_START_METHOD = "screen.preview.start" as const;
export const SCREEN_PREVIEW_STOP_METHOD = "screen.preview.stop" as const;
export const SCREEN_PREVIEW_FRAME_METHOD = "screen.preview.frame" as const;

/** Drop preview frames immediately when outbound WS `bufferedAmount` exceeds 512 KiB. */
export const SCREEN_PREVIEW_MAX_BUFFERED_BYTES = 512 * 1024;

export const ScreenPreviewStartParamsSchema = ProtocolScreenPreviewStartParams;
export type ScreenPreviewStartParams = z.output<
  typeof ScreenPreviewStartParamsSchema
>;

export const ScreenPreviewStartResultSchema = ProtocolScreenPreviewStartResult;
export type ScreenPreviewStartResult = z.output<
  typeof ScreenPreviewStartResultSchema
>;

export const ScreenPreviewStopReasonSchema = ProtocolScreenPreviewStopReason;
export type ScreenPreviewStopReason = z.output<
  typeof ScreenPreviewStopReasonSchema
>;

export const ScreenPreviewStopParamsSchema = ProtocolScreenPreviewStopParams;
export type ScreenPreviewStopParams = z.output<
  typeof ScreenPreviewStopParamsSchema
>;

export const ScreenPreviewStopResultSchema = ProtocolScreenPreviewStopResult;
export type ScreenPreviewStopResult = z.output<
  typeof ScreenPreviewStopResultSchema
>;

export const ScreenPreviewFrameStatusSchema = ScreenPreviewNodeStatus;
export type ScreenPreviewFrameStatus = z.output<
  typeof ScreenPreviewFrameStatusSchema
>;

export const ScreenPreviewFrameParamsSchema = ScreenPreviewNodeFrame;
export type ScreenPreviewFrameParams = z.output<
  typeof ScreenPreviewFrameParamsSchema
>;
