import { deflateSync, inflateSync } from "node:zlib";
import type { A11yBounds } from "./types.ts";

/** Maximum decoded pixel count (e.g. 4096×4096) to prevent decompression bombs. */
export const MAX_PNG_PIXELS = 16_777_216;
/** Maximum inflated raw scanline buffer size (~68 MiB). */
export const MAX_PNG_INFLATE_BYTES = 68 * 1024 * 1024;
/** Width and height of the downsampled frame-diff luminance grid (16×16 = 256 bytes). */
export const LUMA_GRID_SIZE = 16;

const PNG_SIG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

type Rgb = readonly [number, number, number];
const SOM_COLOR: Rgb = [255, 69, 0]; // #FF4500 high-contrast coral/orange-red
const GUIDE_COLOR: Rgb = [0, 212, 255]; // #00D4FF bright cyan
const DARK_BG: Rgb = [20, 20, 24];
const WHITE: Rgb = [255, 255, 255];

export interface OverlayBox {
  ref: string;
  bounds: A11yBounds;
  label?: string;
}

export interface AnnotateSomOptions {
  mode: "som";
  boxes: readonly OverlayBox[];
  /** Spacing in pixels for edge coordinate ruler when `boxes` is empty (default 200). */
  gridStepPx?: number;
}

export interface AnnotateGuideOptions {
  mode: "guide";
  box?: OverlayBox;
  point?: { x: number; y: number };
  label?: string;
}

export type AnnotatePngOptions = AnnotateSomOptions | AnnotateGuideOptions;

export interface AnnotatePngResult {
  png: Uint8Array;
  annotated: boolean;
  width?: number;
  height?: number;
  reason?: string;
}

export type DecodedPng =
  | { ok: true; width: number; height: number; rgba: Uint8Array }
  | { ok: false; reason: string };

// Precomputed IEEE 802.3 CRC32 lookup table.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    (((buf[offset] as number) << 24) |
      ((buf[offset + 1] as number) << 16) |
      ((buf[offset + 2] as number) << 8) |
      (buf[offset + 3] as number)) >>>
    0
  );
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function bppForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return 0;
  }
}

/**
 * Decodes an 8-bit non-interlaced PNG (color types 0, 2, 3, 4, 6; filter modes 0..4)
 * into tightly packed RGBA bytes, enforcing strict pixel and inflation caps.
 * Never throws; returns `{ ok: false, reason }` for malformed or unsupported input.
 */
export function decodePngRgba(png: Uint8Array): DecodedPng {
  if (png.length < 33) return { ok: false, reason: "png too short" };
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (png[i] !== PNG_SIG[i]) {
      return { ok: false, reason: "invalid png signature" };
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let seenIhdr = false;
  let seenIend = false;
  let plte: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatChunks: Uint8Array[] = [];
  let idatTotalBytes = 0;

  while (offset + 12 <= png.length) {
    const length = readU32BE(png, offset);
    if (length > 0x7fffffff || offset + 12 + length > png.length) {
      return { ok: false, reason: "truncated png chunk" };
    }
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const type = String.fromCharCode(
      png[typeStart] as number,
      png[typeStart + 1] as number,
      png[typeStart + 2] as number,
      png[typeStart + 3] as number,
    );
    const expectedCrc = readU32BE(png, dataEnd);
    const isCritical = ((png[typeStart] as number) & 0x20) === 0;
    if (isCritical || type === "tRNS") {
      if (crc32(png, typeStart, dataEnd) !== expectedCrc) {
        return { ok: false, reason: `crc mismatch in ${type}` };
      }
    }

    if (!seenIhdr) {
      if (type !== "IHDR" || length !== 13) {
        return { ok: false, reason: "missing or invalid IHDR" };
      }
      width = readU32BE(png, dataStart);
      height = readU32BE(png, dataStart + 4);
      const bitDepth = png[dataStart + 8] as number;
      colorType = png[dataStart + 9] as number;
      const compression = png[dataStart + 10] as number;
      const filter = png[dataStart + 11] as number;
      const interlace = png[dataStart + 12] as number;

      if (
        width === 0 ||
        height === 0 ||
        width > MAX_PNG_PIXELS ||
        height > MAX_PNG_PIXELS ||
        width * height > MAX_PNG_PIXELS
      ) {
        return { ok: false, reason: "png dimensions exceed cap" };
      }
      if (bitDepth !== 8) {
        return { ok: false, reason: `unsupported bit depth ${bitDepth}` };
      }
      if (bppForColorType(colorType) === 0) {
        return { ok: false, reason: `unsupported color type ${colorType}` };
      }
      if (compression !== 0 || filter !== 0) {
        return {
          ok: false,
          reason: "unsupported compression or filter method",
        };
      }
      if (interlace !== 0) {
        return { ok: false, reason: "interlaced png unsupported" };
      }
      seenIhdr = true;
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0 || length > 768) {
        return { ok: false, reason: "invalid PLTE chunk" };
      }
      plte = png.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = png.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatTotalBytes += length;
      if (idatTotalBytes > MAX_PNG_INFLATE_BYTES) {
        return { ok: false, reason: "IDAT stream exceeds cap" };
      }
      idatChunks.push(png.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      seenIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!seenIhdr || !seenIend || idatChunks.length === 0) {
    return { ok: false, reason: "incomplete png stream" };
  }
  if (colorType === 3 && plte === undefined) {
    return { ok: false, reason: "indexed png missing PLTE" };
  }

  const bpp = bppForColorType(colorType);
  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  if (expectedRawBytes > MAX_PNG_INFLATE_BYTES) {
    return { ok: false, reason: "inflated png exceeds cap" };
  }

  const compressed =
    idatChunks.length === 1
      ? (idatChunks[0] as Uint8Array)
      : (() => {
          const merged = new Uint8Array(idatTotalBytes);
          let pos = 0;
          for (const chunk of idatChunks) {
            merged.set(chunk, pos);
            pos += chunk.length;
          }
          return merged;
        })();

  let raw: Uint8Array;
  try {
    raw = inflateSync(compressed, { maxOutputLength: MAX_PNG_INFLATE_BYTES });
  } catch {
    return { ok: false, reason: "zlib inflate failed" };
  }
  if (raw.length !== expectedRawBytes) {
    return { ok: false, reason: "unexpected inflated byte length" };
  }

  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);

  const trnsGray =
    colorType === 0 && trns !== undefined && trns.length >= 2
      ? (trns[1] as number)
      : -1;
  const trnsRgb =
    colorType === 2 && trns !== undefined && trns.length >= 6
      ? trns
      : undefined;
  const hasTrnsRgb = trnsRgb !== undefined;
  const trnsR = trnsRgb !== undefined ? (trnsRgb[1] as number) : -1;
  const trnsG = trnsRgb !== undefined ? (trnsRgb[3] as number) : -1;
  const trnsB = trnsRgb !== undefined ? (trnsRgb[5] as number) : -1;
  const paletteCount = plte !== undefined ? plte.length / 3 : 0;

  let rawPos = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[rawPos++] as number;
    for (let x = 0; x < stride; x++) {
      const byte = raw[rawPos++] as number;
      const left = x >= bpp ? (curr[x - bpp] as number) : 0;
      const up = prev[x] as number;
      const upLeft = x >= bpp ? (prev[x - bpp] as number) : 0;
      switch (filterType) {
        case 0:
          curr[x] = byte;
          break;
        case 1:
          curr[x] = (byte + left) & 0xff;
          break;
        case 2:
          curr[x] = (byte + up) & 0xff;
          break;
        case 3:
          curr[x] = (byte + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          curr[x] = (byte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          return { ok: false, reason: `invalid scanline filter ${filterType}` };
      }
    }

    const rowOut = y * width * 4;
    if (colorType === 6) {
      rgba.set(curr, rowOut);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = rowOut + x * 4;
        const r = curr[s] as number;
        const g = curr[s + 1] as number;
        const b = curr[s + 2] as number;
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] =
          hasTrnsRgb && r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const v = curr[x] as number;
        const d = rowOut + x * 4;
        rgba[d] = v;
        rgba[d + 1] = v;
        rgba[d + 2] = v;
        rgba[d + 3] = v === trnsGray ? 0 : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const v = curr[x * 2] as number;
        const a = curr[x * 2 + 1] as number;
        const d = rowOut + x * 4;
        rgba[d] = v;
        rgba[d + 1] = v;
        rgba[d + 2] = v;
        rgba[d + 3] = a;
      }
    } else if (colorType === 3 && plte !== undefined) {
      for (let x = 0; x < width; x++) {
        const idx = curr[x] as number;
        if (idx >= paletteCount) {
          return { ok: false, reason: "palette index out of range" };
        }
        const d = rowOut + x * 4;
        rgba[d] = plte[idx * 3] as number;
        rgba[d + 1] = plte[idx * 3 + 1] as number;
        rgba[d + 2] = plte[idx * 3 + 2] as number;
        rgba[d + 3] =
          trns !== undefined && idx < trns.length ? (trns[idx] as number) : 255;
      }
    }

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return { ok: true, width, height, rgba };
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  writeU32BE(chunk, 8 + data.length, crc32(chunk, 4, 8 + data.length));
  return chunk;
}

export interface EncodePngOptions {
  /** Zlib compression level (1..9). Default 2: UI screenshots compress well even at fast levels. */
  level?: number;
  /** Encode as 24-bit RGB (colorType 2) when alpha is unused (25% smaller scanlines). */
  rgb?: boolean;
}

/** Encodes tightly packed RGBA pixels into a valid 8-bit non-interlaced PNG. */
export function encodePngRgba(
  width: number,
  height: number,
  rgba: Uint8Array,
  options?: EncodePngOptions,
): Uint8Array {
  const rgb = options?.rgb === true;
  const level = options?.level ?? 2;
  const bpp = rgb ? 3 : 4;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (1 + stride));
  let pos = 0;
  if (rgb) {
    for (let y = 0; y < height; y++) {
      raw[pos++] = 1; // PNG Sub filter for compact output
      const rowStart = y * width * 4;
      let prevR = 0;
      let prevG = 0;
      let prevB = 0;
      for (let x = 0; x < width; x++) {
        const s = rowStart + x * 4;
        const r = rgba[s] as number;
        const g = rgba[s + 1] as number;
        const b = rgba[s + 2] as number;
        raw[pos++] = (r - prevR) & 0xff;
        raw[pos++] = (g - prevG) & 0xff;
        raw[pos++] = (b - prevB) & 0xff;
        prevR = r;
        prevG = g;
        prevB = b;
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      raw[pos++] = 1; // PNG Sub filter for compact output
      const rowStart = y * stride;
      for (let x = 0; x < stride; x++) {
        const cur = rgba[rowStart + x] as number;
        const left = x >= 4 ? (rgba[rowStart + x - 4] as number) : 0;
        raw[pos++] = (cur - left) & 0xff;
      }
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rgb ? 2 : 6; // RGB or RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idatData = deflateSync(raw, { level });
  const ihdrChunk = makeChunk("IHDR", ihdr);
  const idatChunk = makeChunk("IDAT", idatData);
  const iendChunk = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIG.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let outPos = 0;
  out.set(PNG_SIG, outPos);
  outPos += PNG_SIG.length;
  out.set(ihdrChunk, outPos);
  outPos += ihdrChunk.length;
  out.set(idatChunk, outPos);
  outPos += idatChunk.length;
  out.set(iendChunk, outPos);
  return out;
}

/**
 * Pure-TS area-averaged box downscaling directly on tightly packed 8-bit RGBA pixels.
 * Avoids an intermediate full-resolution PNG encode/decode round-trip when scaling
 * HiDPI captures (e.g. 2880×1800 -> 1734×1084) or preview frames.
 */
export function downscaleRgba(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const outW = Math.max(1, Math.round(dstW));
  const outH = Math.max(1, Math.round(dstH));
  if (
    srcW <= 0 ||
    srcH <= 0 ||
    srcRgba.byteLength < srcW * srcH * 4 ||
    outW * outH > MAX_PNG_PIXELS
  ) {
    throw new Error("invalid RGBA dimensions for downscaleRgba");
  }
  if (outW === srcW && outH === srcH) {
    return srcRgba.slice(0, srcW * srcH * 4);
  }
  const out = new Uint8Array(outW * outH * 4);
  const scaleX = srcW / outW;
  const scaleY = srcH / outH;
  for (let dy = 0; dy < outH; dy++) {
    const sy0 = Math.floor(dy * scaleY);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));
    for (let dx = 0; dx < outW; dx++) {
      const sx0 = Math.floor(dx * scaleX);
      const sx1 = Math.min(
        srcW,
        Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)),
      );
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const rowOff = sy * srcW * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const p = rowOff + sx * 4;
          r += srcRgba[p] as number;
          g += srcRgba[p + 1] as number;
          b += srcRgba[p + 2] as number;
          a += srcRgba[p + 3] as number;
          count++;
        }
      }
      const dst = (dy * outW + dx) * 4;
      out[dst] = Math.round(r / count);
      out[dst + 1] = Math.round(g / count);
      out[dst + 2] = Math.round(b / count);
      out[dst + 3] = Math.round(a / count);
    }
  }
  return out;
}

export type DownscalePngResult =
  | { ok: true; png: Uint8Array; width: number; height: number }
  | { ok: false; reason: string };

/**
 * Pure-TS area-averaged downscaling of an 8-bit PNG to `(targetWidth, targetHeight)`.
 * Used to align HiDPI Wayland portal captures with logical display coordinates and keep
 * screenshots compact and fast for LLM vision turns. Never upscales; fail-safe.
 */
export function downscalePng(
  inputPng: Uint8Array,
  targetWidth: number,
  targetHeight: number,
  options?: EncodePngOptions,
): DownscalePngResult {
  const dstW = Math.round(targetWidth);
  const dstH = Math.round(targetHeight);
  if (
    !Number.isFinite(dstW) ||
    !Number.isFinite(dstH) ||
    dstW <= 0 ||
    dstH <= 0 ||
    dstW * dstH > MAX_PNG_PIXELS
  ) {
    return { ok: false, reason: "invalid target dimensions" };
  }
  const decoded = decodePngRgba(inputPng);
  if (!decoded.ok) return decoded;
  const { width: srcW, height: srcH, rgba: src } = decoded;
  if (dstW >= srcW && dstH >= srcH) {
    return { ok: true, png: inputPng, width: srcW, height: srcH };
  }

  const out = downscaleRgba(src, srcW, srcH, dstW, dstH);
  return {
    ok: true,
    png: encodePngRgba(dstW, dstH, out, {
      level: options?.level ?? 2,
      rgb: options?.rgb ?? true,
    }),
    width: dstW,
    height: dstH,
  };
}

// 5×7 bitmap font (7 rows, MSB = bit 4 on left, LSB = bit 0 on right).
const FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  "3": [0x0e, 0x11, 0x01, 0x06, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  "[": [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  "]": [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ":": [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ",": [0x00, 0x00, 0x00, 0x00, 0x0c, 0x04, 0x08],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
};

function blendPixel(
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  color: Rgb,
  alpha: number,
): void {
  if (x < 0 || y < 0 || x >= w || y >= h || alpha <= 0) return;
  const idx = (y * w + x) * 4;
  if (alpha >= 255) {
    rgba[idx] = color[0];
    rgba[idx + 1] = color[1];
    rgba[idx + 2] = color[2];
    rgba[idx + 3] = 255;
    return;
  }
  const inv = 255 - alpha;
  rgba[idx] = Math.round(
    ((rgba[idx] as number) * inv + color[0] * alpha) / 255,
  );
  rgba[idx + 1] = Math.round(
    ((rgba[idx + 1] as number) * inv + color[1] * alpha) / 255,
  );
  rgba[idx + 2] = Math.round(
    ((rgba[idx + 2] as number) * inv + color[2] * alpha) / 255,
  );
  rgba[idx + 3] = Math.min(255, Math.round((rgba[idx + 3] as number) + alpha));
}

function fillRect(
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  rw: number,
  rh: number,
  color: Rgb,
  alpha = 255,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(w, Math.floor(x + rw));
  const y1 = Math.min(h, Math.floor(y + rh));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      blendPixel(rgba, w, h, px, py, color, alpha);
    }
  }
}

function strokeRect(
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  rw: number,
  rh: number,
  thickness: number,
  color: Rgb,
  alpha = 255,
): void {
  if (rw <= 0 || rh <= 0 || thickness <= 0) return;
  fillRect(rgba, w, h, x, y, rw, thickness, color, alpha);
  fillRect(rgba, w, h, x, y + rh - thickness, rw, thickness, color, alpha);
  fillRect(rgba, w, h, x, y, thickness, rh, color, alpha);
  fillRect(rgba, w, h, x + rw - thickness, y, thickness, rh, color, alpha);
}

function drawText5x7(
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  text: string,
  color: Rgb,
): void {
  let cursorX = x;
  for (let i = 0; i < text.length; i++) {
    const rawCh = text[i] as string;
    const glyph =
      FONT_5X7[rawCh] ?? FONT_5X7[rawCh.toUpperCase()] ?? FONT_5X7[" "];
    if (glyph !== undefined) {
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row] as number;
        for (let col = 0; col < 5; col++) {
          if ((bits & (1 << (4 - col))) !== 0) {
            blendPixel(rgba, w, h, cursorX + col, y + row, color, 255);
          }
        }
      }
    }
    cursorX += 6;
  }
}

function drawBadge(
  rgba: Uint8Array,
  w: number,
  h: number,
  anchorX: number,
  anchorY: number,
  text: string,
  borderColor: Rgb,
): void {
  if (text.length === 0) return;
  const padX = 3;
  const padY = 2;
  const textW = text.length * 6 - 1;
  const badgeW = textW + padX * 2;
  const badgeH = 7 + padY * 2;

  const preferredY = anchorY >= badgeH ? anchorY - badgeH : anchorY;
  const bx = Math.max(
    0,
    Math.min(Math.max(0, w - badgeW), Math.round(anchorX)),
  );
  const by = Math.max(
    0,
    Math.min(Math.max(0, h - badgeH), Math.round(preferredY)),
  );

  fillRect(rgba, w, h, bx, by, badgeW, badgeH, DARK_BG, 235);
  strokeRect(rgba, w, h, bx, by, badgeW, badgeH, 1, borderColor, 255);
  drawText5x7(rgba, w, h, bx + padX, by + padY, text, WHITE);
}

function somBadgeLabel(box: OverlayBox): string {
  if (box.label !== undefined && box.label.trim() !== "") return box.label;
  const stripped = box.ref.startsWith("e") ? box.ref.slice(1) : box.ref;
  return `[${stripped}]`;
}

function drawCoordinateRuler(
  rgba: Uint8Array,
  w: number,
  h: number,
  stepPx: number,
): void {
  const step = Math.max(40, Math.floor(stepPx));
  for (let x = step; x < w; x += step) {
    fillRect(rgba, w, h, x, 0, 1, h, SOM_COLOR, 55);
    fillRect(rgba, w, h, x, 0, 2, 10, SOM_COLOR, 220);
    drawBadge(rgba, w, h, x + 2, 2, String(x), SOM_COLOR);
  }
  for (let y = step; y < h; y += step) {
    fillRect(rgba, w, h, 0, y, w, 1, SOM_COLOR, 55);
    fillRect(rgba, w, h, 0, y, 10, 2, SOM_COLOR, 220);
    drawBadge(rgba, w, h, 2, y + 2, String(y), SOM_COLOR);
  }
}

function drawCornerReticles(
  rgba: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  rw: number,
  rh: number,
): void {
  const arm = Math.max(6, Math.min(12, Math.floor(Math.min(rw, rh) / 3)));
  const t = 2;
  const corners: readonly (readonly [number, number, number, number])[] = [
    [x - 2, y - 2, 1, 1],
    [x + rw + 1, y - 2, -1, 1],
    [x - 2, y + rh + 1, 1, -1],
    [x + rw + 1, y + rh + 1, -1, -1],
  ];
  for (const [cx, cy, dx, dy] of corners) {
    const hx = dx > 0 ? cx : cx - arm + 1;
    const hy = dy > 0 ? cy : cy - t + 1;
    fillRect(rgba, w, h, hx, hy, arm, t, GUIDE_COLOR, 255);
    const vx = dx > 0 ? cx : cx - t + 1;
    const vy = dy > 0 ? cy : cy - arm + 1;
    fillRect(rgba, w, h, vx, vy, t, arm, GUIDE_COLOR, 255);
  }
}

function drawCrosshair(
  rgba: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
): void {
  const arm = 14;
  const gap = 4;
  fillRect(rgba, w, h, cx - arm, cy - 1, arm - gap, 3, DARK_BG, 220);
  fillRect(rgba, w, h, cx + gap + 1, cy - 1, arm - gap, 3, DARK_BG, 220);
  fillRect(rgba, w, h, cx - 1, cy - arm, 3, arm - gap, DARK_BG, 220);
  fillRect(rgba, w, h, cx - 1, cy + gap + 1, 3, arm - gap, DARK_BG, 220);

  fillRect(rgba, w, h, cx - arm, cy, arm - gap, 1, GUIDE_COLOR, 255);
  fillRect(rgba, w, h, cx + gap + 1, cy, arm - gap, 1, GUIDE_COLOR, 255);
  fillRect(rgba, w, h, cx, cy - arm, 1, arm - gap, GUIDE_COLOR, 255);
  fillRect(rgba, w, h, cx, cy + gap + 1, 1, arm - gap, GUIDE_COLOR, 255);
  blendPixel(rgba, w, h, cx, cy, GUIDE_COLOR, 255);
}

/**
 * Draws Set-of-Mark (`mode: "som"`) or single-target Guide (`mode: "guide"`) visual
 * annotations onto a PNG image using pure TypeScript + `node:zlib`.
 *
 * Fail-safe: any malformed, interlaced, 16-bit, or oversized PNG returns
 * `{ png: inputPng, annotated: false, reason }` without throwing.
 */
export function annotatePng(
  inputPng: Uint8Array,
  options: AnnotatePngOptions,
): AnnotatePngResult {
  try {
    const decoded = decodePngRgba(inputPng);
    if (!decoded.ok) {
      return { png: inputPng, annotated: false, reason: decoded.reason };
    }
    const { width, height, rgba } = decoded;

    if (options.mode === "som") {
      if (options.boxes.length === 0) {
        drawCoordinateRuler(rgba, width, height, options.gridStepPx ?? 200);
      } else {
        for (const box of options.boxes) {
          const bx = Math.round(box.bounds.x);
          const by = Math.round(box.bounds.y);
          const bw = Math.round(box.bounds.width);
          const bh = Math.round(box.bounds.height);
          if (bw <= 0 || bh <= 0) continue;
          strokeRect(rgba, width, height, bx, by, bw, bh, 2, SOM_COLOR, 255);
          drawBadge(rgba, width, height, bx, by, somBadgeLabel(box), SOM_COLOR);
        }
      }
    } else if (options.box !== undefined) {
      const bx = Math.round(options.box.bounds.x);
      const by = Math.round(options.box.bounds.y);
      const bw = Math.round(options.box.bounds.width);
      const bh = Math.round(options.box.bounds.height);
      if (bw <= 0 || bh <= 0) {
        return {
          png: inputPng,
          annotated: false,
          width,
          height,
          reason: "invalid guide bounds",
        };
      }
      strokeRect(rgba, width, height, bx, by, bw, bh, 3, GUIDE_COLOR, 255);
      drawCornerReticles(rgba, width, height, bx, by, bw, bh);
      const label =
        options.label ?? options.box.label ?? `[${options.box.ref}]`;
      drawBadge(rgba, width, height, bx, by, label, GUIDE_COLOR);
    } else if (options.point !== undefined) {
      const px = Math.round(options.point.x);
      const py = Math.round(options.point.y);
      drawCrosshair(rgba, width, height, px, py);
      if (options.label !== undefined && options.label.trim() !== "") {
        drawBadge(
          rgba,
          width,
          height,
          px + 8,
          py - 6,
          options.label,
          GUIDE_COLOR,
        );
      }
    } else {
      return {
        png: inputPng,
        annotated: false,
        width,
        height,
        reason: "no guide target",
      };
    }

    return {
      // Screenshots are opaque: 24-bit RGB at a fast zlib level is 25% fewer bytes to
      // deflate and noticeably quicker than RGBA at level 3.
      png: encodePngRgba(width, height, rgba, { level: 2, rgb: true }),
      annotated: true,
      width,
      height,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "annotate failed";
    return { png: inputPng, annotated: false, reason };
  }
}

/**
 * Downsamples tightly packed 8-bit RGBA pixels directly into a 16×16 (256-byte) mean
 * luminance grid (`0..255`, Rec. 601 luma) without decoding PNG bytes. Produces the
 * exact same digest as {@link computeFrameLumaDigest}.
 */
export function computeFrameLumaDigestFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array | undefined {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    rgba.byteLength < width * height * 4
  ) {
    return undefined;
  }
  const digest = new Uint8Array(LUMA_GRID_SIZE * LUMA_GRID_SIZE);

  for (let gy = 0; gy < LUMA_GRID_SIZE; gy++) {
    const y0 = Math.floor((gy * height) / LUMA_GRID_SIZE);
    const y1 = Math.max(
      y0 + 1,
      Math.floor(((gy + 1) * height) / LUMA_GRID_SIZE),
    );
    const yEnd = Math.min(height, y1);
    for (let gx = 0; gx < LUMA_GRID_SIZE; gx++) {
      const x0 = Math.floor((gx * width) / LUMA_GRID_SIZE);
      const x1 = Math.max(
        x0 + 1,
        Math.floor(((gx + 1) * width) / LUMA_GRID_SIZE),
      );
      const xEnd = Math.min(width, x1);

      let sum = 0;
      let count = 0;
      for (let py = y0; py < yEnd; py++) {
        const rowOffset = py * width * 4;
        for (let px = x0; px < xEnd; px++) {
          const i = rowOffset + px * 4;
          const r = rgba[i] as number;
          const g = rgba[i + 1] as number;
          const b = rgba[i + 2] as number;
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          count += 1;
        }
      }
      const mean = count > 0 ? Math.round(sum / count) : 0;
      digest[gy * LUMA_GRID_SIZE + gx] = Math.max(0, Math.min(255, mean));
    }
  }

  return digest;
}

/**
 * Safely decodes a PNG and downsamples it into a 16×16 (256-byte) mean luminance grid
 * (`0..255`, Rec. 601 luma) for fast, allocation-light post-action visual change detection.
 */
export function computeFrameLumaDigest(
  png: Uint8Array,
): Uint8Array | undefined {
  const decoded = decodePngRgba(png);
  if (!decoded.ok) return undefined;
  return computeFrameLumaDigestFromRgba(
    decoded.rgba,
    decoded.width,
    decoded.height,
  );
}

/**
 * Returns the mean absolute luminance difference percentage (`0..100`, rounded to 1 decimal
 * place) between two equal-length luma digests, or `undefined` if either is missing.
 */
export function diffFrameLuma(
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
): number | undefined {
  if (
    a === undefined ||
    b === undefined ||
    a.length === 0 ||
    a.length !== b.length
  ) {
    return undefined;
  }
  let totalAbsDiff = 0;
  for (let i = 0; i < a.length; i++) {
    totalAbsDiff += Math.abs((a[i] as number) - (b[i] as number));
  }
  const pct = (totalAbsDiff / (a.length * 255)) * 100;
  return Math.round(pct * 10) / 10;
}
