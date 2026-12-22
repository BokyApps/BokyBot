/**
 * Loads image attachments produced by a tool call (e.g. `gui_screenshot`, `desktop`, `browser`)
 * so both MCP-bridged harness runtimes and API-brain conversations can directly inspect captured
 * screenshots without exceeding transport or model payload limits.
 */
import type { Attachment, UserId } from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import {
  decodePngRgba,
  encodePngRgba,
  fitImageToDimensionBounds,
} from "../../computer-use/grid-overlay.ts";

export type SupportedToolImageMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/webp";

export interface LoadedToolImage {
  mediaType: SupportedToolImageMediaType;
  bytes: Uint8Array;
  base64: string;
  name?: string | undefined;
}

export const MAX_TOOL_RESULT_IMAGES = 2;
/** Downscale large PNG screenshots to keep JSON-RPC / LLM image blocks fast and bounded. */
const PNG_RESIZE_THRESHOLD_BYTES = 900_000;
const PNG_MAX_DIMENSION = 1440;
/** Hard cap per inline image attachment returned to the model (raw bytes before base64). */
const MAX_INLINE_IMAGE_BYTES = 2_500_000;

function isSupportedImageMediaType(
  mediaType: string,
): mediaType is SupportedToolImageMediaType {
  return (
    mediaType === "image/png" ||
    mediaType === "image/jpeg" ||
    mediaType === "image/webp"
  );
}

function maybeResizePng(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength <= PNG_RESIZE_THRESHOLD_BYTES) {
    // Also check IHDR dimensions so ultra-wide/tall low-byte PNGs still fit comfortably.
    if (bytes.byteLength >= 24) {
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const w = view.getUint32(16, false);
      const h = view.getUint32(20, false);
      if (w <= PNG_MAX_DIMENSION && h <= PNG_MAX_DIMENSION) return bytes;
    } else {
      return bytes;
    }
  }
  try {
    const decoded = decodePngRgba(bytes);
    const fitted = fitImageToDimensionBounds(decoded, 1, PNG_MAX_DIMENSION);
    if (!fitted.resized) return bytes;
    const reencoded = encodePngRgba(fitted.image, { level: 3, rgb: true });
    return reencoded.byteLength < bytes.byteLength ? reencoded : bytes;
  } catch {
    return bytes;
  }
}

export async function loadToolImagesForModel(
  store: Pick<AttachmentStore, "read"> | undefined,
  userId: UserId,
  attachments: readonly Attachment[],
): Promise<LoadedToolImage[]> {
  if (!store || attachments.length === 0) return [];
  const out: LoadedToolImage[] = [];
  for (const att of attachments) {
    if (out.length >= MAX_TOOL_RESULT_IMAGES) break;
    if (!isSupportedImageMediaType(att.mediaType)) continue;
    try {
      const loaded = await store.read(userId, att.id);
      if (!loaded) continue;
      let bytes: Uint8Array = new Uint8Array(loaded.bytes);
      if (att.mediaType === "image/png") {
        bytes = maybeResizePng(bytes);
      }
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
        continue;
      }
      out.push({
        mediaType: att.mediaType,
        bytes,
        base64: Buffer.from(bytes).toString("base64"),
        ...(att.name ? { name: att.name } : {}),
      });
    } catch {
      // Best-effort: skip unreadable attachment without failing the tool result.
    }
  }
  return out;
}
