/**
 * Client-side preparation for large mobile screenshots or non-web image formats (e.g.
 * HEIC/HEIF/AVIF) before posting to `POST /api/uploads`.
 *
 * Files already within `LIMITS.attachmentBytes` in PNG/JPEG/WebP/GIF are left untouched so
 * they start uploading immediately without touching the canvas. Oversized or non-standard
 * images are downscaled and re-encoded as JPEG to fit under the Hub's 5 MiB image cap, with a
 * graceful fallback when browser canvas/image-decode APIs are unavailable.
 *
 * Every draw is proven to have painted before it is encoded (`paintOverWhite`): an image the
 * browser could not decode is left as it was rather than replaced by a blank white JPEG.
 */
import {
  type DecodedImage,
  decodeImageBlob,
  type PaintCoverage,
  paintOverWhite,
  paintSurfaceFactories,
} from "@bokybot/client";
import { LIMITS } from "@bokybot/protocol";

export const SUPPORTED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const DEFAULT_MAX_IMAGE_BYTES = LIMITS.attachmentBytes;
export const DEFAULT_MAX_DIMENSION = 4096;
export const DEFAULT_MAX_CANVAS_PIXELS = 16_000_000;

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif|avif|bmp|tiff?)$/i;
const NEEDS_CONVERSION_EXT_RE = /\.(heic|heif|avif|bmp|tiff?)$/i;

const SCALES = [1, 0.75, 0.5625, 0.42, 0.315] as const;
const FIRST_QUALITIES = [0.9, 0.82, 0.72, 0.6] as const;
const SCALED_QUALITIES = [0.82, 0.72, 0.6] as const;

export interface PreparedImage {
  file: Blob;
  name: string;
  mediaType: string;
  converted: boolean;
}

export type ImageTranscoder = (
  file: Blob,
  options: {
    maxBytes: number;
    maxDimension: number;
    maxCanvasPixels: number;
    name?: string | undefined;
    signal?: AbortSignal | undefined;
  },
) => Promise<Blob | null>;

export interface PrepareImageOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxCanvasPixels?: number;
  signal?: AbortSignal | undefined;
  transcode?: ImageTranscoder;
}

function normalizeMime(type: string): string {
  return type.trim().toLowerCase().split(";")[0]?.trim() ?? "";
}

/** True when a file looks like a raster image (excluding SVG, which stays text on the Hub). */
export function isLikelyImage(file: Pick<Blob, "type">, name: string): boolean {
  const mime = normalizeMime(file.type);
  if (mime === "image/svg+xml") return false;
  if (mime.startsWith("image/")) return true;
  if (mime === "" || mime === "application/octet-stream") {
    return IMAGE_EXT_RE.test(name.trim());
  }
  return false;
}

/**
 * True when an image needs browser downscaling or format conversion before upload:
 * - exceeds `maxBytes` (default 5 MiB), or
 * - uses an image format the Hub does not store inline directly (HEIC, HEIF, AVIF, BMP, TIFF).
 */
export function needsImagePreparation(
  file: Pick<Blob, "type" | "size">,
  name: string,
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
): boolean {
  if (!isLikelyImage(file, name)) return false;
  if (file.size > maxBytes) return true;
  const mime = normalizeMime(file.type);
  if (mime !== "" && mime !== "application/octet-stream") {
    return !SUPPORTED_IMAGE_TYPES.has(mime);
  }
  return NEEDS_CONVERSION_EXT_RE.test(name.trim());
}

/** Replaces or appends the image file extension matching `mediaType`. */
export function replaceImageExtension(name: string, mediaType: string): string {
  const mime = normalizeMime(mediaType);
  const ext =
    mime === "image/jpeg"
      ? ".jpg"
      : mime === "image/webp"
        ? ".webp"
        : mime === "image/png"
          ? ".png"
          : ".jpg";
  const trimmed = name.trim() || "image";
  const dot = trimmed.lastIndexOf(".");
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return `${base}${ext}`;
}

/** Scales `(width, height)` proportionally to fit `maxDimension` and `maxPixels`. */
export function fitDimensions(
  width: number,
  height: number,
  maxDimension: number,
  maxPixels: number,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 1, height: 1 };
  const dimScale = Math.min(1, maxDimension / width, maxDimension / height);
  const pixelScale =
    width * height > maxPixels ? Math.sqrt(maxPixels / (width * height)) : 1;
  const scale = Math.min(dimScale, pixelScale);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const JPEG_EXT_RE = /\.jpe?g$/i;

/**
 * How much of the canvas a draw must cover: a JPEG is opaque, so all of it (a partial
 * decode is refused); any other source may be legitimately transparent, so some of it.
 * Checks MIME (`image/jpeg` and non-standard `image/jpg`), JPEG magic bytes (`FF D8 FF`),
 * and filename fallback when MIME is missing or generic (`application/octet-stream`).
 */
async function coverageFor(
  file: Blob,
  name: string | undefined,
): Promise<PaintCoverage> {
  const mime = normalizeMime(file.type);
  if (mime === "image/jpeg" || mime === "image/jpg") return "full";
  if (file.size >= 3 && typeof file.slice === "function") {
    try {
      const head = new Uint8Array(await file.slice(0, 3).arrayBuffer());
      if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return "full";
      }
    } catch {
      // Fall back to filename inspection below.
    }
  }
  if (
    (mime === "" || mime === "application/octet-stream") &&
    name !== undefined &&
    JPEG_EXT_RE.test(name.trim())
  ) {
    return "full";
  }
  return "any";
}

async function browserTranscode(
  file: Blob,
  options: {
    maxBytes: number;
    maxDimension: number;
    maxCanvasPixels: number;
    name?: string | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<Blob | null> {
  let decoded: DecodedImage | undefined;
  try {
    decoded = await decodeImageBlob(file);
    if (options.signal?.aborted) return null;
    const coverage = await coverageFor(file, options.name);
    if (options.signal?.aborted) return null;
    const base = fitDimensions(
      decoded.width,
      decoded.height,
      options.maxDimension,
      options.maxCanvasPixels,
    );
    for (let scaleIndex = 0; scaleIndex < SCALES.length; scaleIndex += 1) {
      const scale = SCALES[scaleIndex] ?? 1;
      const tw = Math.max(1, Math.round(base.width * scale));
      const th = Math.max(1, Math.round(base.height * scale));
      if (scaleIndex > 0 && Math.max(tw, th) < 320) break;

      const qualities = scaleIndex === 0 ? FIRST_QUALITIES : SCALED_QUALITIES;
      let anySurface = false;
      for (const makeSurface of paintSurfaceFactories(tw, th)) {
        const surface = makeSurface();
        if (!surface) continue;
        anySurface = true;
        try {
          // Throws when the draw painted nothing (or only part for a JPEG): never encode a blank white canvas.
          paintOverWhite(surface, decoded.source, coverage);
          let encodedAny = false;
          for (const quality of qualities) {
            if (options.signal?.aborted) return null;
            const blob = await surface.toBlob("image/jpeg", quality);
            if (!blob || blob.size === 0) continue;
            encodedAny = true;
            if (blob.size <= options.maxBytes) {
              return blob;
            }
          }
          // If this surface produced valid blobs (just over maxBytes), proceed to next scale rather than re-drawing.
          if (encodedAny) break;
        } finally {
          surface.release();
        }
      }
      if (!anySurface) return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    decoded?.release();
  }
}

/**
 * Prepares an image for upload, converting or downscaling oversized or non-web mobile
 * images to fit under `maxBytes` when browser decoding/canvas APIs support it.
 */
export async function prepareImageUpload(
  file: Blob,
  name: string,
  options: PrepareImageOptions = {},
): Promise<PreparedImage> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const maxCanvasPixels = options.maxCanvasPixels ?? DEFAULT_MAX_CANVAS_PIXELS;
  const fallbackType = file.type || "application/octet-stream";

  if (options.signal?.aborted || !needsImagePreparation(file, name, maxBytes)) {
    return { file, name, mediaType: fallbackType, converted: false };
  }

  const transcoder = options.transcode ?? browserTranscode;
  let blob: Blob | null = null;
  try {
    blob = await transcoder(file, {
      maxBytes,
      maxDimension,
      maxCanvasPixels,
      name,
      signal: options.signal,
    });
  } catch {
    blob = null;
  }

  if (
    options.signal?.aborted ||
    !blob ||
    blob.size <= 0 ||
    blob.size > maxBytes
  ) {
    return { file, name, mediaType: fallbackType, converted: false };
  }

  const nextType = blob.type || "image/jpeg";
  const nextName = replaceImageExtension(name, nextType);
  const outFile =
    typeof File === "function"
      ? new File([blob], nextName, { type: nextType })
      : blob;
  return {
    file: outFile,
    name: nextName,
    mediaType: nextType,
    converted: true,
  };
}
