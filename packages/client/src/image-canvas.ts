/**
 * Browser image decode → canvas → encode, with a guard that a draw really painted.
 *
 * A canvas re-encode can fail without any error: `drawImage` of an image the engine could not
 * (fully) decode is a silent no-op, and a canvas pre-filled with white then encodes as a
 * perfectly valid, perfectly blank JPEG. Android WebView did exactly that to cropped
 * screenshots missing their `FF D9` end marker: `<img>` fired `onload` with the right size,
 * `decode()` resolved, `drawImage` painted nothing, and a 446×368 all-white JPEG was uploaded.
 *
 * So every draw here goes onto a fully transparent canvas first. Image pixels always have
 * alpha > 0 where they were drawn (a JPEG has alpha 255 everywhere), and a draw that did
 * nothing leaves alpha 0. The read-back alpha therefore tells a failed draw from a genuinely
 * white image with certainty. Only after that check is white composited *behind* the
 * pixels, so transparent PNG/WebP regions still become white in the JPEG.
 */

/** A 2D context of either canvas kind: everything here uses only their shared surface. */
export type Context2D =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

/**
 * How much of the canvas a draw must cover to count as painted:
 * - `"full"`: every pixel (an opaque source such as a JPEG; a partial decode is refused);
 * - `"any"`: at least one pixel (a source that may be legitimately transparent).
 */
export type PaintCoverage = "full" | "any";

/** A decoded image ready to draw. `release` frees it (bitmap or object URL). */
export interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

/** A canvas to paint on and encode, whichever kind the environment offers. */
export interface PaintSurface {
  readonly ctx: Context2D;
  readonly width: number;
  readonly height: number;
  toBlob(type: string, quality: number): Promise<Blob | null>;
  release(): void;
}

/** Pixels counted by `countPaintedPixels`. */
export interface PaintCount {
  painted: number;
  total: number;
}

/** Thrown when a draw left the canvas unpainted (or only partly painted). */
export class UnpaintedCanvasError extends Error {
  constructor(readonly count: PaintCount) {
    super(
      `the image did not paint onto the canvas (${count.painted}/${count.total} pixels)`,
    );
    this.name = "UnpaintedCanvasError";
  }
}

/** Rows read back per `getImageData` call: about 1 M pixels (4 MiB) at a time. */
const STRIP_PIXELS = 1 << 20;

/** Counts pixels whose alpha is above zero, reading the canvas back in strips. */
export function countPaintedPixels(
  ctx: Pick<Context2D, "getImageData">,
  width: number,
  height: number,
): PaintCount {
  const total = width * height;
  let painted = 0;
  const rows = Math.max(1, Math.floor(STRIP_PIXELS / Math.max(1, width)));
  for (let y = 0; y < height; y += rows) {
    const h = Math.min(rows, height - y);
    const data = ctx.getImageData(0, y, width, h).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) !== 0) painted++;
    }
  }
  return { painted, total };
}

/** True when `count` meets `coverage` (see `PaintCoverage`). */
export function meetsCoverage(
  count: PaintCount,
  coverage: PaintCoverage,
): boolean {
  if (count.total <= 0) return false;
  return coverage === "full"
    ? count.painted === count.total
    : count.painted > 0;
}

/**
 * Draws `source` at `width`×`height` onto the (transparent) surface, proves it painted,
 * then fills white behind it. Throws `UnpaintedCanvasError` when the draw did not paint.
 */
export function paintOverWhite(
  surface: Pick<PaintSurface, "ctx" | "width" | "height">,
  source: CanvasImageSource,
  coverage: PaintCoverage,
): void {
  const { ctx, width, height } = surface;
  ctx.save();
  try {
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, width, height);
    const count = countPaintedPixels(ctx, width, height);
    if (!meetsCoverage(count, coverage)) throw new UnpaintedCanvasError(count);
    // White goes behind what was drawn, never over it: a JPEG has no alpha.
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  } finally {
    ctx.restore();
  }
}

function createDomPaintSurface(
  width: number,
  height: number,
): PaintSurface | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    ctx = null;
  }
  if (ctx) {
    return {
      ctx,
      width,
      height,
      toBlob: (type, quality) =>
        new Promise<Blob | null>((resolve) => {
          try {
            canvas.toBlob((b) => resolve(b), type, quality);
          } catch {
            resolve(null);
          }
        }),
      release: () => {
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  }
  canvas.width = 0;
  canvas.height = 0;
  return null;
}

function createOffscreenPaintSurface(
  width: number,
  height: number,
): PaintSurface | null {
  if (typeof OffscreenCanvas !== "function") return null;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) {
      return {
        ctx,
        width,
        height,
        toBlob: async (type, quality) => {
          try {
            return await canvas.convertToBlob({ type, quality });
          } catch {
            return null;
          }
        },
        release: () => {
          canvas.width = 0;
          canvas.height = 0;
        },
      };
    }
  } catch {
    // No usable OffscreenCanvas either.
  }
  return null;
}

/**
 * A surface of `width`×`height`: a DOM `<canvas>` where there is a document (the reliable
 * path in Android WebView), else an `OffscreenCanvas`. `null` when neither is available.
 */
export function createPaintSurface(
  width: number,
  height: number,
): PaintSurface | null {
  if (width <= 0 || height <= 0) return null;
  return (
    createDomPaintSurface(width, height) ??
    createOffscreenPaintSurface(width, height)
  );
}

/**
 * Lazily yields available surface kinds in preference order (DOM `<canvas>` first, then
 * `OffscreenCanvas`) so a caller can retry on the alternate surface if the first encoder
 * returns `null` without allocating both up front.
 */
export function* paintSurfaceFactories(
  width: number,
  height: number,
): Generator<() => PaintSurface | null> {
  if (width <= 0 || height <= 0) return;
  if (typeof document !== "undefined") {
    yield () => createDomPaintSurface(width, height);
  }
  if (typeof OffscreenCanvas === "function") {
    yield () => createOffscreenPaintSurface(width, height);
  }
}

/**
 * Decodes `blob`: `createImageBitmap` first (it rejects what it cannot decode), else an
 * `<img>` whose `decode()` must also resolve. Either may still yield an image that does not
 * paint, which is what `paintOverWhite` checks. Rejects when nothing can decode it.
 */
export async function decodeImageBlob(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Fall back to an <img> below.
    }
  }
  if (
    typeof Image !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    throw new Error("image decoding unavailable");
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = url;
    });
    if (typeof img.decode === "function") await img.decode();
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) throw new Error("image has no size");
    return {
      source: img,
      width,
      height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}
