/**
 * Pure-TS PNG decoder/encoder, proportional resizer (for TypeSafe Jev's [280, 1568] bounds),
 * coarse 12x8 / fine 9x9 labeled-grid annotator (for Gemini Decision 2 and non-box models),
 * and 200px coordinate ruler overlay (for standard Vision LLMs).
 *
 * Zero external npm packages — uses only `node:zlib` (MIT-clean).
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  /** Length = width * height * 4 (R, G, B, A). */
  data: Uint8Array;
}

export interface CropRegion {
  /** Logical pixel origin (inclusive) in the original image. */
  x: number;
  y: number;
  /** Logical pixel dimensions in the original image. */
  width: number;
  height: number;
}

export interface GridCell {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed CRC-32 table for PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff;
  out[offset + 1] = (val >>> 16) & 0xff;
  out[offset + 2] = (val >>> 8) & 0xff;
  out[offset + 3] = val & 0xff;
}

function readU32(buf: Uint8Array, offset: number): number {
  return (
    (((buf[offset] ?? 0) << 24) |
      ((buf[offset + 1] ?? 0) << 16) |
      ((buf[offset + 2] ?? 0) << 8) |
      (buf[offset + 3] ?? 0)) >>>
    0
  );
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Encodes an RGBA image buffer to PNG (color type 6 or RGB color type 2). */
export function encodePngRgba(
  img: RgbaImage,
  opts?: { level?: number; rgb?: boolean },
): Uint8Array {
  const { width, height, data } = img;
  if (width < 1 || height < 1 || data.length !== width * height * 4) {
    throw new Error("encodePngRgba: invalid image dimensions or buffer");
  }
  const rgb = opts?.rgb === true;
  const bpp = rgb ? 3 : 4;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (1 + stride);
    raw[rowOut] = 0; // filter: None
    const rowIn = y * width * 4;
    if (rgb) {
      for (let x = 0; x < width; x++) {
        raw[rowOut + 1 + x * 3] = data[rowIn + x * 4] ?? 0;
        raw[rowOut + 2 + x * 3] = data[rowIn + x * 4 + 1] ?? 0;
        raw[rowOut + 3 + x * 3] = data[rowIn + x * 4 + 2] ?? 0;
      }
    } else {
      raw.set(data.subarray(rowIn, rowIn + stride), rowOut + 1);
    }
  }
  const idat = deflateSync(raw, { level: opts?.level ?? 2 });
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rgb ? 2 : 6; // RGB or RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const cIhdr = makeChunk("IHDR", ihdr);
  const cIdat = makeChunk("IDAT", idat);
  const cIend = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIG.length + cIhdr.length + cIdat.length + cIend.length,
  );
  let off = 0;
  out.set(PNG_SIG, off);
  off += PNG_SIG.length;
  out.set(cIhdr, off);
  off += cIhdr.length;
  out.set(cIdat, off);
  off += cIdat.length;
  out.set(cIend, off);
  return out;
}

/** Decodes a non-interlaced 8-bit PNG (grayscale, RGB, RGBA, grayscale+alpha, indexed) to RGBA. */
export function decodePngRgba(png: Uint8Array): RgbaImage {
  if (png.length < 24) throw new Error("decodePngRgba: truncated PNG");
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (png[i] !== PNG_SIG[i]) {
      throw new Error("decodePngRgba: invalid PNG signature");
    }
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatChunks: Uint8Array[] = [];

  let off = 8;
  while (off + 8 <= png.length) {
    const len = readU32(png, off);
    const type = String.fromCharCode(
      png[off + 4] ?? 0,
      png[off + 5] ?? 0,
      png[off + 6] ?? 0,
      png[off + 7] ?? 0,
    );
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > png.length) {
      throw new Error("decodePngRgba: truncated chunk");
    }
    const chunk = png.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (chunk.length < 13) throw new Error("decodePngRgba: invalid IHDR");
      width = readU32(chunk, 0);
      height = readU32(chunk, 4);
      bitDepth = chunk[8] ?? 0;
      colorType = chunk[9] ?? 0;
      interlace = chunk[12] ?? 0;
      if (width < 1 || height < 1 || width > 10_000 || height > 10_000) {
        throw new Error("decodePngRgba: unsupported dimensions");
      }
      if (bitDepth !== 8) {
        throw new Error(`decodePngRgba: unsupported bit depth ${bitDepth}`);
      }
      if (interlace !== 0) {
        throw new Error("decodePngRgba: interlaced PNG not supported");
      }
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    off = dataEnd + 4;
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) {
    throw new Error("decodePngRgba: missing IHDR or IDAT");
  }
  const channels =
    colorType === 6
      ? 4
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 0 || colorType === 3
            ? 1
            : 0;
  if (channels === 0) {
    throw new Error(`decodePngRgba: unsupported color type ${colorType}`);
  }

  const totalIdat = idatChunks.reduce((n, c) => n + c.length, 0);
  const compressed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const c of idatChunks) {
    compressed.set(c, pos);
    pos += c.length;
  }
  const raw = inflateSync(compressed, {
    maxOutputLength: height * (1 + width * channels) + 64,
  });
  const stride = width * channels;
  const expected = height * (1 + stride);
  if (raw.length < expected) {
    throw new Error("decodePngRgba: inflated image data truncated");
  }

  const unfilt = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (1 + stride)] ?? 0;
    const srcOff = y * (1 + stride) + 1;
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[srcOff + x] ?? 0;
      const a = x >= channels ? (unfilt[dstOff + x - channels] ?? 0) : 0;
      const b = y > 0 ? (unfilt[prevOff + x] ?? 0) : 0;
      const c =
        y > 0 && x >= channels ? (unfilt[prevOff + x - channels] ?? 0) : 0;
      let val: number;
      if (f === 0) val = byte;
      else if (f === 1) val = (byte + a) & 0xff;
      else if (f === 2) val = (byte + b) & 0xff;
      else if (f === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (f === 4) val = (byte + paeth(a, b, c)) & 0xff;
      else throw new Error(`decodePngRgba: unsupported filter ${f}`);
      unfilt[dstOff + x] = val;
    }
  }

  const out = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    out.set(unfilt);
  } else if (colorType === 2) {
    for (let i = 0; i < width * height; i++) {
      out[i * 4] = unfilt[i * 3] ?? 0;
      out[i * 4 + 1] = unfilt[i * 3 + 1] ?? 0;
      out[i * 4 + 2] = unfilt[i * 3 + 2] ?? 0;
      out[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < width * height; i++) {
      const g = unfilt[i * 2] ?? 0;
      out[i * 4] = g;
      out[i * 4 + 1] = g;
      out[i * 4 + 2] = g;
      out[i * 4 + 3] = unfilt[i * 2 + 1] ?? 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < width * height; i++) {
      const g = unfilt[i] ?? 0;
      out[i * 4] = g;
      out[i * 4 + 1] = g;
      out[i * 4 + 2] = g;
      out[i * 4 + 3] = 255;
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error("decodePngRgba: missing PLTE");
    for (let i = 0; i < width * height; i++) {
      const idx = unfilt[i] ?? 0;
      out[i * 4] = palette[idx * 3] ?? 0;
      out[i * 4 + 1] = palette[idx * 3 + 1] ?? 0;
      out[i * 4 + 2] = palette[idx * 3 + 2] ?? 0;
      out[i * 4 + 3] = trns && idx < trns.length ? (trns[idx] ?? 255) : 255;
    }
  }
  return { width, height, data: out };
}

/** Clones an RGBA image buffer so overlays never mutate the original clean capture. */
export function cloneRgba(img: RgbaImage): RgbaImage {
  return {
    width: img.width,
    height: img.height,
    data: new Uint8Array(img.data),
  };
}

/** Area-averaged (or bilinear for upscale) resize of an RGBA image. */
export function resizeRgba(
  src: RgbaImage,
  dstW: number,
  dstH: number,
): RgbaImage {
  const w = Math.max(1, Math.round(dstW));
  const h = Math.max(1, Math.round(dstH));
  if (w === src.width && h === src.height) return cloneRgba(src);
  const out = new Uint8Array(w * h * 4);
  const xRatio = src.width / w;
  const yRatio = src.height / h;

  if (w <= src.width && h <= src.height) {
    for (let dy = 0; dy < h; dy++) {
      const sy0 = dy * yRatio;
      const sy1 = Math.min(src.height, (dy + 1) * yRatio);
      const yStart = Math.floor(sy0);
      const yEnd = Math.min(src.height - 1, Math.ceil(sy1) - 1);
      for (let dx = 0; dx < w; dx++) {
        const sx0 = dx * xRatio;
        const sx1 = Math.min(src.width, (dx + 1) * xRatio);
        const xStart = Math.floor(sx0);
        const xEnd = Math.min(src.width - 1, Math.ceil(sx1) - 1);
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let total = 0;
        for (let sy = yStart; sy <= yEnd; sy++) {
          const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
          for (let sx = xStart; sx <= xEnd; sx++) {
            const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
            const weight = wx * wy;
            const i = (sy * src.width + sx) * 4;
            r += (src.data[i] ?? 0) * weight;
            g += (src.data[i + 1] ?? 0) * weight;
            b += (src.data[i + 2] ?? 0) * weight;
            a += (src.data[i + 3] ?? 255) * weight;
            total += weight;
          }
        }
        const oi = (dy * w + dx) * 4;
        const inv = total > 0 ? 1 / total : 0;
        out[oi] = Math.round(r * inv);
        out[oi + 1] = Math.round(g * inv);
        out[oi + 2] = Math.round(b * inv);
        out[oi + 3] = Math.round(a * inv);
      }
    }
    return { width: w, height: h, data: out };
  }

  // Bilinear interpolation for upscaling (e.g. cropped fine grid or tiny images).
  for (let dy = 0; dy < h; dy++) {
    const fy = Math.max(0, Math.min(src.height - 1, (dy + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const wy = fy - y0;
    for (let dx = 0; dx < w; dx++) {
      const fx = Math.max(
        0,
        Math.min(src.width - 1, (dx + 0.5) * xRatio - 0.5),
      );
      const x0 = Math.floor(fx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;
      const oi = (dy * w + dx) * 4;
      for (let c = 0; c < 4; c++) {
        const top =
          (src.data[i00 + c] ?? 0) * (1 - wx) + (src.data[i10 + c] ?? 0) * wx;
        const bot =
          (src.data[i01 + c] ?? 0) * (1 - wx) + (src.data[i11 + c] ?? 0) * wx;
        out[oi + c] = Math.round(top * (1 - wy) + bot * wy);
      }
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Ensures image width and height are both inside `[minDim, maxDim]` (default `[280, 1568]`,
 * required by TypeSafe Jev on OpenRouter `/api/v1/decisions`).
 * Preserves aspect ratio whenever possible; clamps extreme aspect ratios cleanly.
 */
export function fitImageToDimensionBounds(
  img: RgbaImage,
  minDim = 280,
  maxDim = 1568,
): { image: RgbaImage; resized: boolean } {
  const { width, height } = img;
  if (
    width >= minDim &&
    height >= minDim &&
    width <= maxDim &&
    height <= maxDim
  ) {
    return { image: img, resized: false };
  }
  let scale = 1;
  const maxSide = Math.max(width, height);
  const minSide = Math.min(width, height);
  if (maxSide > maxDim) {
    scale = maxDim / maxSide;
  } else if (minSide < minDim) {
    scale = minDim / minSide;
  }
  const targetW = Math.max(minDim, Math.min(maxDim, Math.round(width * scale)));
  const targetH = Math.max(
    minDim,
    Math.min(maxDim, Math.round(height * scale)),
  );
  return { image: resizeRgba(img, targetW, targetH), resized: true };
}

/** Crops a rectangular region from an RGBA image. */
export function cropRgba(src: RgbaImage, region: CropRegion): RgbaImage {
  const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(region.x)));
  const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(region.y)));
  const w = Math.max(1, Math.min(src.width - x0, Math.round(region.width)));
  const h = Math.max(1, Math.min(src.height - y0, Math.round(region.height)));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcOff = ((y0 + y) * src.width + x0) * 4;
    out.set(src.data.subarray(srcOff, srcOff + w * 4), y * w * 4);
  }
  return { width: w, height: h, data: out };
}

// Minimal crisp 5x7 uppercase + digit bitmap font for cell labels & ruler ticks.
const FONT_5X7: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  "0": ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

function blendPixel(
  img: RgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  const inv = 1 - alpha;
  img.data[i] = Math.round((img.data[i] ?? 0) * inv + r * alpha);
  img.data[i + 1] = Math.round((img.data[i + 1] ?? 0) * inv + g * alpha);
  img.data[i + 2] = Math.round((img.data[i + 2] ?? 0) * inv + b * alpha);
  img.data[i + 3] = 255;
}

function drawLabelBadge(
  img: RgbaImage,
  label: string,
  cx: number,
  cy: number,
  scale = 1,
  opts?: { bgAlpha?: number; textAlpha?: number },
): void {
  const charW = 5 * scale;
  const gap = scale;
  const textW = label.length * charW + Math.max(0, label.length - 1) * gap;
  const textH = 7 * scale;
  const padX = Math.max(2, scale * 2);
  const padY = Math.max(1, scale);
  const boxW = textW + padX * 2;
  const boxH = textH + padY * 2;
  const x0 = Math.max(0, Math.min(img.width - boxW, Math.round(cx - boxW / 2)));
  const y0 = Math.max(
    0,
    Math.min(img.height - boxH, Math.round(cy - boxH / 2)),
  );
  const bgAlpha = opts?.bgAlpha ?? 0.72;
  const textAlpha = opts?.textAlpha ?? 0.98;

  // Dark translucent pill background for legibility on both light and dark UIs.
  if (bgAlpha > 0) {
    for (let py = y0; py < y0 + boxH; py++) {
      for (let px = x0; px < x0 + boxW; px++) {
        blendPixel(img, px, py, 15, 23, 42, bgAlpha);
      }
    }
  }
  let cursorX = x0 + padX;
  const startY = y0 + padY;
  for (const ch of label.toUpperCase()) {
    const glyph = FONT_5X7[ch];
    if (glyph) {
      for (let gy = 0; gy < 7; gy++) {
        const row = glyph[gy] ?? "";
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              blendPixel(
                img,
                cursorX + gx * scale + sx,
                startY + gy * scale + sy,
                255,
                255,
                255,
                textAlpha,
              );
            }
          }
        }
      }
    }
    cursorX += charW + gap;
  }
}

function drawDualContrastGridLines(
  img: RgbaImage,
  cols: number,
  rows: number,
  color: readonly [number, number, number],
  alpha: number,
  shadowAlpha = 0.5,
  bounds?: { x: number; y: number; width: number; height: number },
): void {
  const bx = bounds?.x ?? 0;
  const by = bounds?.y ?? 0;
  const bw = bounds?.width ?? img.width;
  const bh = bounds?.height ?? img.height;
  for (let c = 1; c < cols; c++) {
    const x = bx + Math.round((c * bw) / cols);
    const sx = x + 1 < bx + bw ? x + 1 : x - 1;
    for (let y = by; y < by + bh; y++) {
      blendPixel(img, x, y, color[0], color[1], color[2], alpha);
      if (sx >= bx && sx < bx + bw) {
        blendPixel(img, sx, y, 0, 0, 0, shadowAlpha);
      }
    }
  }
  for (let r = 1; r < rows; r++) {
    const y = by + Math.round((r * bh) / rows);
    const sy = y + 1 < by + bh ? y + 1 : y - 1;
    for (let x = bx; x < bx + bw; x++) {
      blendPixel(img, x, y, color[0], color[1], color[2], alpha);
      if (sy >= by && sy < by + bh) {
        blendPixel(img, x, sy, 0, 0, 0, shadowAlpha);
      }
    }
  }
}

export const COARSE_GRID_COLS = 12;
export const COARSE_GRID_ROWS = 8;
export const COARSE_GRID_MAX_EDGE = 960;
export const COARSE_NEIGHBORHOOD_PAD_CELLS = 0.55;
export const FINE_GRID_COLS = 9;
export const FINE_GRID_ROWS = 9;
export const FINE_GRID_MARGIN = 24;
export const FINE_GRID_UPSCALE = 2;
export const FINE_GRID_MAX_DIM = 768;

const COL_LETTERS = "ABCDEFGHIJKL";

/**
 * Overlays a coarse 12x8 grid (`A1..L8`, 96 cells) onto a proportionally downscaled
 * copy of the image (default `maxEdge = 960` for fast encoding and Decisions upload)
 * with dual-contrast yellow+shadow lines and centered compact `scale = 1` labels.
 * Returns the annotated PNG and exact cell bounds in original logical pixels.
 */
export function buildCoarseGrid(
  clean: RgbaImage,
  opts?: { cols?: number; rows?: number; maxEdge?: number },
): { png: Uint8Array; cells: GridCell[]; cols: number; rows: number } {
  const cols = Math.min(12, Math.max(2, opts?.cols ?? COARSE_GRID_COLS));
  const rows = Math.min(12, Math.max(2, opts?.rows ?? COARSE_GRID_ROWS));
  const maxEdge = Math.max(
    128,
    Math.round(opts?.maxEdge ?? COARSE_GRID_MAX_EDGE),
  );
  const longest = Math.max(clean.width, clean.height);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const annotated =
    scale < 1
      ? resizeRgba(
          clean,
          Math.max(1, Math.round(clean.width * scale)),
          Math.max(1, Math.round(clean.height * scale)),
        )
      : cloneRgba(clean);
  drawDualContrastGridLines(annotated, cols, rows, [250, 204, 21], 0.75, 0.5);

  const cells: GridCell[] = [];
  const cellW = clean.width / cols;
  const cellH = clean.height / rows;
  const drawCellW = annotated.width / cols;
  const drawCellH = annotated.height / rows;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const label = `${COL_LETTERS[c] ?? String(c + 1)}${r + 1}`;
      const x = Math.round(c * cellW);
      const y = Math.round(r * cellH);
      const width = Math.round((c + 1) * cellW) - x;
      const height = Math.round((r + 1) * cellH) - y;
      const cx = Math.round(x + width / 2);
      const cy = Math.round(y + height / 2);
      cells.push({ label, x, y, width, height, cx, cy });
      // Center compact scale=1 badges so every point in a cell is closest to its own label.
      drawLabelBadge(
        annotated,
        label,
        Math.round((c + 0.5) * drawCellW),
        Math.round((r + 0.5) * drawCellH),
        1,
        {
          bgAlpha: 0.55,
          textAlpha: 0.95,
        },
      );
    }
  }
  return {
    png: encodePngRgba(annotated, { level: 2, rgb: true }),
    cells,
    cols,
    rows,
  };
}

/**
 * Computes the neighborhood crop around a coarse cell (default `padCells = 0.55`,
 * i.e. 2.1x2.1 coarse cells) clamped to image bounds for fine Pass 2 grounding.
 */
export function coarseNeighborhoodCrop(
  clean: RgbaImage,
  cellLabel: string,
  cols = COARSE_GRID_COLS,
  rows = COARSE_GRID_ROWS,
  padCells = COARSE_NEIGHBORHOOD_PAD_CELLS,
): CropRegion | null {
  const upper = cellLabel.trim().toUpperCase();
  const match = /^([A-L])(\d{1,2})$/.exec(upper);
  if (!match) return null;
  const cIdx = COL_LETTERS.indexOf(match[1] ?? "");
  const rIdx = Number.parseInt(match[2] ?? "", 10) - 1;
  if (
    cIdx < 0 ||
    cIdx >= cols ||
    !Number.isFinite(rIdx) ||
    rIdx < 0 ||
    rIdx >= rows
  ) {
    return null;
  }
  const pad = Math.max(0, padCells);
  const cStart = Math.max(0, cIdx - pad);
  const cEnd = Math.min(cols, cIdx + 1 + pad);
  const rStart = Math.max(0, rIdx - pad);
  const rEnd = Math.min(rows, rIdx + 1 + pad);
  const cellW = clean.width / cols;
  const cellH = clean.height / rows;
  const x = Math.floor(cStart * cellW);
  const y = Math.floor(rStart * cellH);
  const right = Math.min(clean.width, Math.ceil(cEnd * cellW));
  const bottom = Math.min(clean.height, Math.ceil(rEnd * cellH));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

/**
 * Crops `region` from the clean unannotated image, upscales (default 3x, proportionally clamped
 * so the canvas fits within 1568px), surrounds it with a dark-slate margin gutter carrying
 * `C1..C9` (top/bottom) and `R1..R9` (left/right) labels with ZERO interior label occlusion,
 * overlays dual-contrast cyan+shadow grid lines, and maps cell centers back to original pixels.
 */
export function buildFineGrid(
  clean: RgbaImage,
  region: CropRegion,
  opts?: { cols?: number; rows?: number; upscale?: number; margin?: number },
): {
  png: Uint8Array;
  cells: GridCell[];
  crop: CropRegion;
  cols: number;
  rows: number;
  margin: number;
} {
  const cols = opts?.cols ?? FINE_GRID_COLS;
  const rows = opts?.rows ?? FINE_GRID_ROWS;
  const upscale = opts?.upscale ?? FINE_GRID_UPSCALE;
  const margin = Math.max(0, Math.round(opts?.margin ?? FINE_GRID_MARGIN));

  const actualX = Math.max(0, Math.min(clean.width - 1, Math.floor(region.x)));
  const actualY = Math.max(0, Math.min(clean.height - 1, Math.floor(region.y)));
  const actualW = Math.max(
    1,
    Math.min(clean.width - actualX, Math.round(region.width)),
  );
  const actualH = Math.max(
    1,
    Math.min(clean.height - actualY, Math.round(region.height)),
  );
  const actualCrop: CropRegion = {
    x: actualX,
    y: actualY,
    width: actualW,
    height: actualH,
  };

  const cropped = cropRgba(clean, actualCrop);
  const maxDim = FINE_GRID_MAX_DIM;
  const innerMaxDim = Math.max(1, maxDim - margin * 2);
  const scale = Math.min(
    upscale,
    innerMaxDim / Math.max(cropped.width, cropped.height),
  );
  const targetW = Math.max(1, Math.round(cropped.width * scale));
  const targetH = Math.max(1, Math.round(cropped.height * scale));
  const zoomed = resizeRgba(cropped, targetW, targetH);

  // Compose zoomed crop inside a dark-slate margin gutter so zero pills occlude interior pixels.
  const canvasW = zoomed.width + margin * 2;
  const canvasH = zoomed.height + margin * 2;
  const canvasData = new Uint8Array(canvasW * canvasH * 4);
  for (let i = 0; i < canvasW * canvasH; i++) {
    canvasData[i * 4] = 15;
    canvasData[i * 4 + 1] = 23;
    canvasData[i * 4 + 2] = 42;
    canvasData[i * 4 + 3] = 255;
  }
  const canvas: RgbaImage = {
    width: canvasW,
    height: canvasH,
    data: canvasData,
  };
  for (let y = 0; y < zoomed.height; y++) {
    const srcOff = y * zoomed.width * 4;
    const dstOff = ((margin + y) * canvasW + margin) * 4;
    canvas.data.set(
      zoomed.data.subarray(srcOff, srcOff + zoomed.width * 4),
      dstOff,
    );
  }

  // Subtle 1px frame on the gutter side to separate image edge from the margin.
  if (margin > 0) {
    const frameX0 = margin - 1;
    const frameX1 = margin + zoomed.width;
    const frameY0 = margin - 1;
    const frameY1 = margin + zoomed.height;
    for (let x = frameX0; x <= frameX1; x++) {
      blendPixel(canvas, x, frameY0, 71, 85, 105, 0.9);
      blendPixel(canvas, x, frameY1, 71, 85, 105, 0.9);
    }
    for (let y = frameY0; y <= frameY1; y++) {
      blendPixel(canvas, frameX0, y, 71, 85, 105, 0.9);
      blendPixel(canvas, frameX1, y, 71, 85, 105, 0.9);
    }
  }

  drawDualContrastGridLines(canvas, cols, rows, [56, 189, 248], 0.75, 0.5, {
    x: margin,
    y: margin,
    width: zoomed.width,
    height: zoomed.height,
  });

  // Outer-margin labels only (zero pills drawn inside the interior image).
  if (margin >= 10) {
    const topCy = Math.floor(margin / 2);
    const botCy = margin + zoomed.height + Math.floor(margin / 2);
    for (let c = 0; c < cols; c++) {
      const colLabel = `C${c + 1}`;
      const cx = margin + Math.round(((c + 0.5) * zoomed.width) / cols);
      drawLabelBadge(canvas, colLabel, cx, topCy, 1, {
        bgAlpha: 0,
        textAlpha: 0.98,
      });
      drawLabelBadge(canvas, colLabel, cx, botCy, 1, {
        bgAlpha: 0,
        textAlpha: 0.98,
      });
    }
    const leftCx = Math.floor(margin / 2);
    const rightCx = margin + zoomed.width + Math.floor(margin / 2);
    for (let r = 0; r < rows; r++) {
      const rowLabel = `R${r + 1}`;
      const cy = margin + Math.round(((r + 0.5) * zoomed.height) / rows);
      drawLabelBadge(canvas, rowLabel, leftCx, cy, 1, {
        bgAlpha: 0,
        textAlpha: 0.98,
      });
      drawLabelBadge(canvas, rowLabel, rightCx, cy, 1, {
        bgAlpha: 0,
        textAlpha: 0.98,
      });
    }
  }

  const cells: GridCell[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const label = `R${r + 1}C${c + 1}`;
      // Map cell bounds purely in original crop space (margin gutter never shifts coordinates).
      const x = actualCrop.x + (c * actualCrop.width) / cols;
      const y = actualCrop.y + (r * actualCrop.height) / rows;
      const width = actualCrop.width / cols;
      const height = actualCrop.height / rows;
      cells.push({
        label,
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
        cx: Math.round(x + width / 2),
        cy: Math.round(y + height / 2),
      });
    }
  }
  return {
    png: encodePngRgba(canvas, { level: 2, rgb: true }),
    cells,
    crop: actualCrop,
    cols,
    rows,
    margin,
  };
}

/** Stamps a clean 200px coordinate ruler grid onto an image for standard Vision LLMs. */
export function buildCoordinateRulerPng(
  clean: RgbaImage,
  step = 200,
): Uint8Array {
  const img = cloneRgba(clean);
  const s = Math.max(50, step);
  for (let x = s; x < img.width; x += s) {
    for (let y = 0; y < img.height; y++) {
      blendPixel(img, x, y, 250, 204, 21, 0.35);
    }
    drawLabelBadge(img, String(x), x, 10, 1);
  }
  for (let y = s; y < img.height; y += s) {
    for (let x = 0; x < img.width; x++) {
      blendPixel(img, x, y, 250, 204, 21, 0.35);
    }
    drawLabelBadge(img, String(y), 18, y, 1);
  }
  return encodePngRgba(img, { level: 2, rgb: true });
}
