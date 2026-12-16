/**
 * Pure-TypeScript JPEG structural inspection, metadata preservation, and pixel integrity helpers.
 *
 * Runs before any native subprocess is spawned so non-JPEG payloads, empty scans, malformed
 * headers, and decompression bombs (e.g. 65535×65535 SOF) are rejected in microseconds with zero
 * process overhead. Also provides the structural fallback normalizer when `libjpeg-turbo-utils`
 * is unavailable on a non-container host or in unit tests using minimal stub fixtures.
 */

export type JpegRepairMethod = "trailer-trim" | "jpegtran" | "reencode";

export type JpegNormalizeResult =
  | { status: "valid"; bytes: Uint8Array }
  | { status: "repaired"; bytes: Uint8Array; method: JpegRepairMethod }
  | { status: "rejected"; reason: string }
  | { status: "busy"; reason: string }
  | { status: "unverified"; bytes: Uint8Array };

export interface JpegNormalizeOptions {
  /** Override max accepted output byte size (e.g. for large bot-saved files in readForModel). */
  maxOutputBytes?: number;
}

export interface JpegNormalizer {
  normalize(
    bytes: Uint8Array,
    options?: JpegNormalizeOptions,
  ): Promise<JpegNormalizeResult>;
}

/** 64 MP decompression bomb guard enforced before spawning any decoder. */
export const MAX_JPEG_PIXELS = 64_000_000;
/** 24 MP RAM cap for full-resolution PNM decoding in Repair B (`djpeg | cjpeg`). */
export const MAX_FULL_RES_REENCODE_PIXELS = 24_000_000;
/** Maximum byte length of a preserved APP1 EXIF segment (including marker + length). */
export const MAX_APP1_EXIF_BYTES = 64 * 1024;
/** Maximum byte length of each preserved APP2 ICC_PROFILE segment (including marker + length). */
export const MAX_APP2_ICC_SEGMENT_BYTES = 64 * 1024;
/** Maximum combined byte length of all preserved APP2 ICC_PROFILE segments. */
export const MAX_APP2_ICC_TOTAL_BYTES = 128 * 1024;
/** Minimum PSNR (dB) required between tolerant reference PNM and strictly verified repaired PNM. */
export const MIN_REPAIR_PSNR_DB = 28;
/** Minimum entropy scan size (bytes) above which an all-blank/all-filler repair is rejected. */
export const BLANK_GUARD_MIN_ENTROPY_BYTES = 4096;

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const; // "Exif\0\0"
const ICC_HEADER = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const; // "ICC_PROFILE\0"
const ADOBE_APP14_HEADER = [0x41, 0x64, 0x6f, 0x62, 0x65] as const; // "Adobe"

function hasPrefixAt(
  bytes: Uint8Array,
  offset: number,
  prefix: readonly number[],
): boolean {
  if (offset + prefix.length > bytes.byteLength) return false;
  for (let k = 0; k < prefix.length; k++) {
    if (bytes[offset + k] !== prefix[k]) return false;
  }
  return true;
}

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

/**
 * Checks a complete JPEG buffer for SOI (`0xFF 0xD8`) and EOI (`0xFF 0xD9`),
 * ignoring trailing `0x00` padding bytes. Must only be called on full buffers
 * (never on 64-byte stream sniff prefixes).
 */
export function hasValidJpegEoi(bytes: Uint8Array): boolean {
  let end = bytes.byteLength - 1;
  while (end >= 2 && bytes[end] === 0x00) end--;
  return (
    end >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[end - 1] === 0xff &&
    bytes[end] === 0xd9
  );
}

/**
 * Walks JPEG marker segments and entropy scan streams to locate a valid image
 * (`SOI` + at least one `SOF` + `SOS` + `EOI`) and trims any trailing vendor,
 * XMP, or motion-photo bytes appended after `FF D9`. Returns `null` when the
 * buffer is incomplete/corrupted and never reaches a valid `EOI`.
 */
export function trimJpegTrailingMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let i = 2;
  let sawSof = false;
  let sawSos = false;
  while (i < bytes.byteLength) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.byteLength && bytes[i] === 0xff) i++;
    if (i >= bytes.byteLength) return null;
    const marker = bytes[i++] ?? 0;
    if (marker === 0x00) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8) return null;
    if (marker === 0xd9) {
      return sawSof && sawSos ? bytes.subarray(0, i) : null;
    }
    if (isSofMarker(marker)) {
      sawSof = true;
    }
    if (i + 2 > bytes.byteLength) return null;
    const segLen = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (segLen < 2 || i + segLen > bytes.byteLength) return null;
    i += segLen;
    if (marker === 0xda) {
      sawSos = true;
      while (i < bytes.byteLength) {
        if (bytes[i] !== 0xff) {
          i++;
          continue;
        }
        let j = i + 1;
        while (j < bytes.byteLength && bytes[j] === 0xff) j++;
        if (j >= bytes.byteLength) return null;
        const next = bytes[j] ?? 0;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i = j + 1;
          continue;
        }
        if (next === 0xd9) {
          return sawSof ? bytes.subarray(0, j + 1) : null;
        }
        i = j - 1;
        break;
      }
    }
  }
  return null;
}

/**
 * Trims trailing `0x00` padding or post-EOI vendor metadata from a JPEG buffer.
 * Returns `null` when the buffer does not reach a valid `FF D9` EOI marker.
 */
export function trimValidJpeg(bytes: Uint8Array): Uint8Array | null {
  let end = bytes.byteLength - 1;
  while (end >= 2 && bytes[end] === 0x00) end--;
  if (
    end >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[end - 1] === 0xff &&
    bytes[end] === 0xd9
  ) {
    return end === bytes.byteLength - 1 ? bytes : bytes.subarray(0, end + 1);
  }
  return trimJpegTrailingMetadata(bytes);
}

export type JpegStructureInspection =
  | {
      ok: true;
      width: number;
      height: number;
      precision: number;
      components: number;
      sofMarker: number;
      /**
       * True when coding is 8-bit Huffman baseline/extended/progressive (`SOF0`/`SOF1`/`SOF2`)
       * without hierarchical (`DHP`/`EXP`) markers, which Go `image/jpeg` supports natively.
       */
      goCompatible: boolean;
      hasEoi: boolean;
      /** Byte index immediately after `FF D9` when `hasEoi` is true, else `bytes.byteLength`. */
      eoiEnd: number;
      /** True when `hasEoi` is true and trailing bytes exist after `FF D9`. */
      trimmed: boolean;
      /** Total raw entropy-coded bytes across all scans. */
      entropyByteLength: number;
      /** Preserved APP1 (`Exif\0\0`) and APP2 (`ICC_PROFILE\0`) raw segments (`FF E1/E2 ...`). */
      appSegments: Uint8Array[];
    }
  | { ok: false; reason: string };

/**
 * Pure-TS structural pre-check for a JPEG buffer.
 * Extracts SOF geometry, coding mode, EOI location, entropy scan presence, and safe
 * EXIF/ICC marker segments before spawning any native binary.
 */
export function inspectJpegStructure(
  bytes: Uint8Array,
): JpegStructureInspection {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return { ok: false, reason: "not a valid jpeg header" };
  }

  let sawSof = false;
  let width = 0;
  let height = 0;
  let precision = 0;
  let components = 0;
  let sofMarker = 0;
  let sawHierarchical = false;
  let hasAdobeApp14 = false;
  let sawSos = false;
  let hasEntropyData = false;
  let entropyByteLength = 0;
  let hasEoi = false;
  let eoiEnd = n;
  let savedExif = false;
  let iccTotalBytes = 0;
  const appSegments: Uint8Array[] = [];

  let i = 2;
  outer: while (i < n) {
    if (bytes[i] !== 0xff) {
      if (sawSof && hasEntropyData) break;
      return { ok: false, reason: "invalid jpeg marker prefix" };
    }
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) break;
    const marker = bytes[i++] ?? 0;
    if (marker === 0x00 || marker === 0xd8) {
      if (sawSof && hasEntropyData) break;
      return { ok: false, reason: "unexpected jpeg marker" };
    }
    // TEM (0x01) and RST0..RST7 (0xD0..0xD7) are standalone markers with no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) {
      hasEoi = true;
      eoiEnd = i;
      break;
    }
    if (marker === 0xde || marker === 0xdf) {
      sawHierarchical = true;
    }
    if (i + 2 > n) {
      if (sawSof && hasEntropyData) break;
      return { ok: false, reason: "truncated jpeg marker length" };
    }
    const segLen = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (segLen < 2 || i + segLen > n) {
      if (sawSof && hasEntropyData) break;
      return { ok: false, reason: "truncated jpeg marker segment" };
    }

    if (isSofMarker(marker)) {
      if (segLen < 8) {
        return { ok: false, reason: "malformed SOF segment" };
      }
      const p = bytes[i + 2] ?? 0;
      const h = ((bytes[i + 3] ?? 0) << 8) | (bytes[i + 4] ?? 0);
      const w = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      const nf = bytes[i + 7] ?? 0;
      if (h === 0 || w === 0) {
        return { ok: false, reason: "jpeg has zero width or height" };
      }
      if (w * h > MAX_JPEG_PIXELS) {
        return { ok: false, reason: "jpeg dimensions exceed 64MP limit" };
      }
      if (nf === 0 || segLen !== 8 + 3 * nf) {
        return { ok: false, reason: "malformed SOF component table" };
      }
      if (!sawSof) {
        sawSof = true;
        precision = p;
        height = h;
        width = w;
        components = nf;
        sofMarker = marker;
      } else if (marker !== sofMarker || p !== precision) {
        // Multi-frame / hierarchical stream — force re-encode to baseline 8-bit.
        sawHierarchical = true;
      }
    } else if (marker === 0xe1 && !savedExif) {
      const payloadLen = segLen - 2;
      const totalSegBytes = 2 + segLen;
      if (
        payloadLen >= EXIF_HEADER.length &&
        totalSegBytes <= MAX_APP1_EXIF_BYTES &&
        hasPrefixAt(bytes, i + 2, EXIF_HEADER)
      ) {
        const seg = new Uint8Array(totalSegBytes);
        seg[0] = 0xff;
        seg[1] = 0xe1;
        seg.set(bytes.subarray(i, i + segLen), 2);
        appSegments.push(seg);
        savedExif = true;
      }
    } else if (marker === 0xee) {
      // Adobe APP14 marker ("Adobe" + version/flags/transform, segLen >= 14):
      // Go `image/jpeg` requires this marker to decode 4-component CMYK/YCCK images.
      if (segLen >= 14 && hasPrefixAt(bytes, i + 2, ADOBE_APP14_HEADER)) {
        hasAdobeApp14 = true;
      }
    } else if (marker === 0xe2) {
      const payloadLen = segLen - 2;
      const totalSegBytes = 2 + segLen;
      if (
        payloadLen >= ICC_HEADER.length &&
        totalSegBytes <= MAX_APP2_ICC_SEGMENT_BYTES &&
        iccTotalBytes + totalSegBytes <= MAX_APP2_ICC_TOTAL_BYTES &&
        hasPrefixAt(bytes, i + 2, ICC_HEADER)
      ) {
        const seg = new Uint8Array(totalSegBytes);
        seg[0] = 0xff;
        seg[1] = 0xe2;
        seg.set(bytes.subarray(i, i + segLen), 2);
        appSegments.push(seg);
        iccTotalBytes += totalSegBytes;
      }
    }

    if (marker === 0xda) {
      if (!sawSof) {
        return { ok: false, reason: "SOS marker before SOF" };
      }
      if (segLen < 6) {
        return { ok: false, reason: "malformed SOS segment" };
      }
      const ns = bytes[i + 2] ?? 0;
      if (ns === 0 || segLen !== 6 + 2 * ns) {
        return { ok: false, reason: "malformed SOS component table" };
      }
      i += segLen;
      sawSos = true;
      const scanStart = i;
      let scanHasData = false;
      for (;;) {
        if (i >= n) {
          entropyByteLength += i - scanStart;
          if (scanHasData) hasEntropyData = true;
          break outer;
        }
        const b = bytes[i] ?? 0;
        if (b !== 0xff) {
          if (b !== 0x00) scanHasData = true;
          i++;
          continue;
        }
        const ffStart = i;
        let j = i + 1;
        while (j < n && bytes[j] === 0xff) j++;
        if (j >= n) {
          entropyByteLength += ffStart - scanStart;
          if (scanHasData) hasEntropyData = true;
          break outer;
        }
        const next = bytes[j] ?? 0;
        if (next === 0x00) {
          scanHasData = true;
          i = j + 1;
          continue;
        }
        if (next >= 0xd0 && next <= 0xd7) {
          i = j + 1;
          continue;
        }
        entropyByteLength += ffStart - scanStart;
        if (scanHasData) hasEntropyData = true;
        if (next === 0xd9) {
          hasEoi = true;
          eoiEnd = j + 1;
          break outer;
        }
        i = j - 1;
        break;
      }
      continue;
    }

    i += segLen;
  }

  if (!sawSof) {
    return { ok: false, reason: "missing SOF marker" };
  }
  if (!sawSos) {
    return { ok: false, reason: "missing SOS marker" };
  }
  if (!hasEntropyData) {
    return { ok: false, reason: "empty jpeg entropy scan" };
  }
  if (width * height > MAX_JPEG_PIXELS) {
    return { ok: false, reason: "jpeg dimensions exceed 64MP limit" };
  }

  const goCompatible =
    precision === 8 &&
    (sofMarker === 0xc0 || sofMarker === 0xc1 || sofMarker === 0xc2) &&
    !sawHierarchical &&
    !(components === 4 && !hasAdobeApp14);

  return {
    ok: true,
    width,
    height,
    precision,
    components,
    sofMarker,
    goCompatible,
    hasEoi,
    eoiEnd,
    trimmed: hasEoi && eoiEnd < n,
    entropyByteLength,
    appSegments,
  };
}

/**
 * Re-injects saved APP1 (`Exif\0\0`) and APP2 (`ICC_PROFILE\0`) marker segments into a
 * freshly encoded JPEG right after `SOI` and any leading `APP0` (`JFIF`) segment(s).
 */
export function reinjectAppSegments(
  jpeg: Uint8Array,
  segments: readonly Uint8Array[],
): Uint8Array {
  if (segments.length === 0) return jpeg;
  if (jpeg.byteLength < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;

  // Walk past any leading APP0 (0xFF 0xE0) segment(s) emitted by `cjpeg`.
  let insertAt = 2;
  while (
    insertAt + 4 <= jpeg.byteLength &&
    jpeg[insertAt] === 0xff &&
    jpeg[insertAt + 1] === 0xe0
  ) {
    const segLen = ((jpeg[insertAt + 2] ?? 0) << 8) | (jpeg[insertAt + 3] ?? 0);
    if (segLen < 2 || insertAt + 2 + segLen > jpeg.byteLength) break;
    insertAt += 2 + segLen;
  }

  let extra = 0;
  for (const seg of segments) extra += seg.byteLength;
  const out = new Uint8Array(jpeg.byteLength + extra);
  out.set(jpeg.subarray(0, insertAt), 0);
  let pos = insertAt;
  for (const seg of segments) {
    out.set(seg, pos);
    pos += seg.byteLength;
  }
  out.set(jpeg.subarray(insertAt), pos);
  return out;
}

export interface ParsedPnm {
  magic: "P5" | "P6";
  width: number;
  height: number;
  maxval: number;
  channels: 1 | 3;
  pixels: Uint8Array;
}

function isPnmWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/**
 * Parses a binary Netpbm PGM (`P5`) or PPM (`P6`) buffer produced by `djpeg -pnm`.
 * Returns `null` if the header is malformed, maxval is unsupported, or pixel byte length mismatches.
 */
export function parsePnm(bytes: Uint8Array): ParsedPnm | null {
  const n = bytes.byteLength;
  if (n < 7) return null;

  let i = 0;
  const readToken = (): string | null => {
    while (i < n) {
      const b = bytes[i] ?? 0;
      if (isPnmWhitespace(b)) {
        i++;
        continue;
      }
      if (b === 0x23) {
        // '#' comment runs until newline
        while (i < n && bytes[i] !== 0x0a) i++;
        continue;
      }
      break;
    }
    if (i >= n) return null;
    const start = i;
    while (i < n) {
      const b = bytes[i] ?? 0;
      if (isPnmWhitespace(b) || b === 0x23) break;
      i++;
    }
    if (i === start) return null;
    let tok = "";
    for (let k = start; k < i; k++) {
      tok += String.fromCharCode(bytes[k] ?? 0);
    }
    return tok;
  };

  const magic = readToken();
  if (magic !== "P5" && magic !== "P6") return null;
  const wTok = readToken();
  const hTok = readToken();
  const maxTok = readToken();
  if (!wTok || !hTok || !maxTok) return null;
  if (!/^\d+$/.test(wTok) || !/^\d+$/.test(hTok) || !/^\d+$/.test(maxTok)) {
    return null;
  }
  const width = Number(wTok);
  const height = Number(hTok);
  const maxval = Number(maxTok);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    maxval <= 0 ||
    maxval > 255
  ) {
    return null;
  }
  // Netpbm spec: exactly one whitespace byte separates `maxval` from binary raster bytes.
  if (i >= n || !isPnmWhitespace(bytes[i] ?? 0)) return null;
  i++;

  const channels: 1 | 3 = magic === "P5" ? 1 : 3;
  const expectedBytes = width * height * channels;
  if (n - i !== expectedBytes) return null;

  return {
    magic,
    width,
    height,
    maxval,
    channels,
    pixels: bytes.subarray(i),
  };
}

/**
 * Computes Peak Signal-to-Noise Ratio (PSNR, in dB) between two equal-length 8-bit pixel buffers.
 * Returns `Infinity` for identical buffers and `0` for mismatched or empty buffers.
 */
export function computePsnr(a: Uint8Array, b: Uint8Array): number {
  const n = a.byteLength;
  if (n === 0 || n !== b.byteLength) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    sumSq += diff * diff;
  }
  if (sumSq === 0) return Number.POSITIVE_INFINITY;
  const mse = sumSq / n;
  return 10 * Math.log10((255 * 255) / mse);
}

export interface BlankGuardResult {
  degenerate: boolean;
  reason?: string;
  whiteFraction: number;
  grayFraction: number;
  stddev: number;
}

/**
 * Detects degenerate all-blank white (`>= 99.5%` pixels `>= 250` with `stddev < 0.5`) or
 * all-filler gray (`>= 95%` pixels in `[126..130]` with `stddev < 0.5`) decoded pixel buffers.
 */
export function detectDegeneratePixels(
  pixels: Uint8Array,
  channels: 1 | 3,
): BlankGuardResult {
  const n = pixels.byteLength;
  const pixelCount = Math.floor(n / channels);
  if (pixelCount === 0) {
    return {
      degenerate: true,
      reason: "repaired image decoded empty",
      whiteFraction: 0,
      grayFraction: 0,
      stddev: 0,
    };
  }

  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = pixels[i] ?? 0;
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  const stddev = Math.sqrt(variance);

  let whiteCount = 0;
  let grayCount = 0;
  if (channels === 1) {
    for (let i = 0; i < pixelCount; i++) {
      const v = pixels[i] ?? 0;
      if (v >= 250) whiteCount++;
      if (v >= 126 && v <= 130) grayCount++;
    }
  } else {
    for (let i = 0; i < n; i += 3) {
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      if (r >= 250 && g >= 250 && b >= 250) whiteCount++;
      if (
        r >= 126 &&
        r <= 130 &&
        g >= 126 &&
        g <= 130 &&
        b >= 126 &&
        b <= 130
      ) {
        grayCount++;
      }
    }
  }

  const whiteFraction = whiteCount / pixelCount;
  const grayFraction = grayCount / pixelCount;
  if (whiteFraction >= 0.995 && stddev < 0.5) {
    return {
      degenerate: true,
      reason: "repaired image decoded blank or all-filler",
      whiteFraction,
      grayFraction,
      stddev,
    };
  }
  if (grayFraction >= 0.95) {
    return {
      degenerate: true,
      reason: "repaired image decoded blank or all-filler",
      whiteFraction,
      grayFraction,
      stddev,
    };
  }
  return {
    degenerate: false,
    whiteFraction,
    grayFraction,
    stddev,
  };
}

/**
 * Checks whether any SOF segment in `bytes` declares dimensions exceeding `MAX_JPEG_PIXELS`.
 * Used even in the structural fallback so decompression bombs are rejected without native tools.
 */
function hasOversizedSofDimensions(bytes: Uint8Array): boolean {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let i = 2;
  while (i < n) {
    if (bytes[i] !== 0xff) return false;
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) return false;
    const marker = bytes[i++] ?? 0;
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > n) return false;
    const segLen = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (segLen < 2 || i + segLen > n) return false;
    if (isSofMarker(marker) && segLen >= 8) {
      const h = ((bytes[i + 3] ?? 0) << 8) | (bytes[i + 4] ?? 0);
      const w = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      if (w * h > MAX_JPEG_PIXELS) return true;
    }
    if (marker === 0xda) return false;
    i += segLen;
  }
  return false;
}

/**
 * Pure-TS structural JPEG normalizer used when `libjpeg-turbo-utils` binaries are unavailable
 * on a non-container host, and injectable into unit tests that use minimal stub JPEG fixtures.
 *
 * Accepts EOI-terminated or trailer-trimmed JPEGs as `{ status: "unverified", bytes }` and
 * rejects missing-EOI, non-JPEG, or >64 MP decompression bomb payloads.
 */
export const structuralJpegNormalizer: JpegNormalizer = {
  async normalize(bytes: Uint8Array): Promise<JpegNormalizeResult> {
    if (
      bytes.byteLength < 4 ||
      bytes[0] !== 0xff ||
      bytes[1] !== 0xd8 ||
      bytes[2] !== 0xff
    ) {
      return { status: "rejected", reason: "not a valid jpeg header" };
    }
    if (hasOversizedSofDimensions(bytes)) {
      return {
        status: "rejected",
        reason: "jpeg dimensions exceed 64MP limit",
      };
    }
    if (hasValidJpegEoi(bytes)) {
      return { status: "unverified", bytes };
    }
    const trimmed = trimJpegTrailingMetadata(bytes);
    if (trimmed && hasValidJpegEoi(trimmed)) {
      return { status: "unverified", bytes: trimmed };
    }
    return { status: "rejected", reason: "missing or invalid jpeg EOI" };
  },
};
