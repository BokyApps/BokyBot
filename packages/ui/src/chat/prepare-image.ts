/**
 * Client-side preparation for large mobile screenshots or non-web image formats (e.g.
 * HEIC/HEIF/AVIF) before posting to `POST /api/uploads`.
 *
 * Files already within `LIMITS.attachmentBytes` in PNG/JPEG/WebP/GIF are left untouched so
 * they start uploading immediately without touching the canvas. Oversized or non-standard
 * images are downscaled and re-encoded as JPEG to fit under the Hub's 5 MiB image cap, with a
 * graceful fallback when browser canvas/image-decode APIs are unavailable.
 */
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

interface DecodedSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeImage(file: Blob): Promise<DecodedSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement below when createImageBitmap cannot decode.
    }
  }
  if (
    typeof Image !== "function" ||
    typeof URL.createObjectURL !== "function"
  ) {
    throw new Error("image decoding unavailable");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

async function browserTranscode(
  file: Blob,
  options: {
    maxBytes: number;
    maxDimension: number;
    maxCanvasPixels: number;
    signal?: AbortSignal | undefined;
  },
): Promise<Blob | null> {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }
  if (!ctx) return null;

  let decoded: DecodedSource | undefined;
  try {
    decoded = await decodeImage(file);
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

      canvas.width = tw;
      canvas.height = th;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, tw, th);
      ctx.drawImage(decoded.source, 0, 0, tw, th);

      const qualities = scaleIndex === 0 ? FIRST_QUALITIES : SCALED_QUALITIES;
      for (const quality of qualities) {
        if (options.signal?.aborted) return null;
        const blob = await canvasToBlob(canvas, "image/jpeg", quality);
        if (blob && blob.size > 0 && blob.size <= options.maxBytes) {
          return blob;
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    decoded?.cleanup();
    canvas.width = 0;
    canvas.height = 0;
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
