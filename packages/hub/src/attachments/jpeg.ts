export type JpegRepairMethod = "trailer-trim" | "jpegtran" | "reencode";

export type JpegNormalizeResult =
  | { status: "valid"; bytes: Uint8Array }
  | { status: "repaired"; bytes: Uint8Array; method: JpegRepairMethod }
  | { status: "rejected"; reason: string }
  | { status: "busy"; reason: string }
  | { status: "unverified"; bytes: Uint8Array };

export interface JpegNormalizeOptions {
  maxOutputBytes?: number;
}

export interface JpegNormalizer {
  normalize(
    bytes: Uint8Array,
    options?: JpegNormalizeOptions,
  ): Promise<JpegNormalizeResult>;
}

export const MAX_JPEG_PIXELS = 64_000_000;
export const MAX_FULL_RES_REENCODE_PIXELS = 24_000_000;
export const MAX_APP1_EXIF_BYTES = 64 * 1024;
export const MAX_APP2_ICC_SEGMENT_BYTES = 64 * 1024;
export const MAX_APP2_ICC_TOTAL_BYTES = 128 * 1024;
export const MIN_REPAIR_PSNR_DB = 28;
export const BLANK_GUARD_MIN_ENTROPY_BYTES = 4096;

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const;
const ICC_HEADER = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const;
const ADOBE_HEADER = [0x41, 0x64, 0x6f, 0x62, 0x65] as const;

const hasPrefixAt = (b: Uint8Array, off: number, p: readonly number[]) =>
  off + p.length <= b.byteLength && p.every((v, k) => b[off + k] === v);

const isSof = (m: number) =>
  (m >= 0xc0 && m <= 0xc3) ||
  (m >= 0xc5 && m <= 0xc7) ||
  (m >= 0xc9 && m <= 0xcb) ||
  (m >= 0xcd && m <= 0xcf);

const isRst = (m: number) => m === 0x01 || (m >= 0xd0 && m <= 0xd7);
const u16 = (b: Uint8Array, i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);

function trimTrailingNullEoi(b: Uint8Array): Uint8Array | null {
  let end = b.byteLength - 1;
  while (end >= 2 && b[end] === 0x00) end--;
  return end >= 3 &&
    b[0] === 0xff &&
    b[1] === 0xd8 &&
    b[end - 1] === 0xff &&
    b[end] === 0xd9
    ? b.subarray(0, end + 1)
    : null;
}

export const hasValidJpegEoi = (bytes: Uint8Array) =>
  trimTrailingNullEoi(bytes) !== null;

export function trimJpegTrailingMetadata(bytes: Uint8Array): Uint8Array | null {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  let sawSof = false;
  let sawSos = false;
  while (i < n) {
    if (bytes[i] !== 0xff) return null;
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) return null;
    const m = bytes[i++] ?? 0;
    if (m === 0x00 || m === 0xd8) return null;
    if (isRst(m)) continue;
    if (m === 0xd9) return sawSof && sawSos ? bytes.subarray(0, i) : null;
    if (isSof(m)) sawSof = true;
    if (i + 2 > n) return null;
    const segLen = u16(bytes, i);
    if (segLen < 2 || i + segLen > n) return null;
    i += segLen;
    if (m === 0xda) {
      sawSos = true;
      while (i < n) {
        if (bytes[i] !== 0xff) {
          i++;
          continue;
        }
        let j = i + 1;
        while (j < n && bytes[j] === 0xff) j++;
        if (j >= n) return null;
        const next = bytes[j] ?? 0;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i = j + 1;
          continue;
        }
        if (next === 0xd9) return sawSof ? bytes.subarray(0, j + 1) : null;
        i = j - 1;
        break;
      }
    }
  }
  return null;
}

export function trimValidJpeg(bytes: Uint8Array): Uint8Array | null {
  const fast = trimTrailingNullEoi(bytes);
  return fast
    ? fast.byteLength === bytes.byteLength
      ? bytes
      : fast
    : trimJpegTrailingMetadata(bytes);
}

export type JpegStructureInspection =
  | {
      ok: true;
      width: number;
      height: number;
      precision: number;
      components: number;
      sofMarker: number;
      goCompatible: boolean;
      hasEoi: boolean;
      eoiEnd: number;
      trimmed: boolean;
      entropyByteLength: number;
      appSegments: Uint8Array[];
    }
  | { ok: false; reason: string };

export function inspectJpegStructure(
  bytes: Uint8Array,
): JpegStructureInspection {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return { ok: false, reason: "not a valid jpeg header" };
  }
  const fail = (reason: string): JpegStructureInspection => ({
    ok: false,
    reason,
  });
  let sawSof = false;
  let width = 0;
  let height = 0;
  let precision = 0;
  let components = 0;
  let sofMarker = 0;
  let sawHier = false;
  let adobe14 = false;
  let sawSos = false;
  let hasEntropy = false;
  let entropyBytes = 0;
  let hasEoi = false;
  let eoiEnd = n;
  let savedExif = false;
  let iccTotal = 0;
  const appSegments: Uint8Array[] = [];
  const copySeg = (m: number, off: number, len: number) => {
    const seg = new Uint8Array(2 + len);
    seg[0] = 0xff;
    seg[1] = m;
    seg.set(bytes.subarray(off, off + len), 2);
    return seg;
  };

  let i = 2;
  outer: while (i < n) {
    if (bytes[i] !== 0xff) {
      if (sawSof && hasEntropy) break;
      return fail("invalid jpeg marker prefix");
    }
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) break;
    const m = bytes[i++] ?? 0;
    if (m === 0x00 || m === 0xd8) {
      if (sawSof && hasEntropy) break;
      return fail("unexpected jpeg marker");
    }
    if (isRst(m)) continue;
    if (m === 0xd9) {
      hasEoi = true;
      eoiEnd = i;
      break;
    }
    if (m === 0xde || m === 0xdf) sawHier = true;
    if (i + 2 > n) {
      if (sawSof && hasEntropy) break;
      return fail("truncated jpeg marker length");
    }
    const segLen = u16(bytes, i);
    if (segLen < 2 || i + segLen > n) {
      if (sawSof && hasEntropy) break;
      return fail("truncated jpeg marker segment");
    }

    if (isSof(m)) {
      if (segLen < 8) return fail("malformed SOF segment");
      const p = bytes[i + 2] ?? 0;
      const h = u16(bytes, i + 3);
      const w = u16(bytes, i + 5);
      const nf = bytes[i + 7] ?? 0;
      if (h === 0 || w === 0) return fail("jpeg has zero width or height");
      if (w * h > MAX_JPEG_PIXELS)
        return fail("jpeg dimensions exceed 64MP limit");
      if (nf === 0 || segLen !== 8 + 3 * nf)
        return fail("malformed SOF component table");
      if (!sawSof) {
        sawSof = true;
        precision = p;
        height = h;
        width = w;
        components = nf;
        sofMarker = m;
      } else if (m !== sofMarker || p !== precision) {
        sawHier = true;
      }
    } else if (m === 0xe1 && !savedExif) {
      if (
        segLen - 2 >= EXIF_HEADER.length &&
        2 + segLen <= MAX_APP1_EXIF_BYTES &&
        hasPrefixAt(bytes, i + 2, EXIF_HEADER)
      ) {
        appSegments.push(copySeg(0xe1, i, segLen));
        savedExif = true;
      }
    } else if (
      m === 0xee &&
      segLen >= 14 &&
      hasPrefixAt(bytes, i + 2, ADOBE_HEADER)
    ) {
      adobe14 = true;
    } else if (m === 0xe2) {
      const totalSeg = 2 + segLen;
      if (
        segLen - 2 >= ICC_HEADER.length &&
        totalSeg <= MAX_APP2_ICC_SEGMENT_BYTES &&
        iccTotal + totalSeg <= MAX_APP2_ICC_TOTAL_BYTES &&
        hasPrefixAt(bytes, i + 2, ICC_HEADER)
      ) {
        appSegments.push(copySeg(0xe2, i, segLen));
        iccTotal += totalSeg;
      }
    }

    if (m === 0xda) {
      if (!sawSof) return fail("SOS marker before SOF");
      if (segLen < 6) return fail("malformed SOS segment");
      const ns = bytes[i + 2] ?? 0;
      if (ns === 0 || segLen !== 6 + 2 * ns)
        return fail("malformed SOS component table");
      i += segLen;
      sawSos = true;
      const scanStart = i;
      let scanData = false;
      for (;;) {
        if (i >= n) {
          entropyBytes += i - scanStart;
          if (scanData) hasEntropy = true;
          break outer;
        }
        const b = bytes[i] ?? 0;
        if (b !== 0xff) {
          if (b !== 0x00) scanData = true;
          i++;
          continue;
        }
        const ff = i;
        let j = i + 1;
        while (j < n && bytes[j] === 0xff) j++;
        if (j >= n) {
          entropyBytes += ff - scanStart;
          if (scanData) hasEntropy = true;
          break outer;
        }
        const next = bytes[j] ?? 0;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          if (next === 0x00) scanData = true;
          i = j + 1;
          continue;
        }
        entropyBytes += ff - scanStart;
        if (scanData) hasEntropy = true;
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

  if (!sawSof) return fail("missing SOF marker");
  if (!sawSos) return fail("missing SOS marker");
  if (!hasEntropy) return fail("empty jpeg entropy scan");
  if (width * height > MAX_JPEG_PIXELS)
    return fail("jpeg dimensions exceed 64MP limit");

  return {
    ok: true,
    width,
    height,
    precision,
    components,
    sofMarker,
    goCompatible:
      precision === 8 &&
      (sofMarker === 0xc0 || sofMarker === 0xc1 || sofMarker === 0xc2) &&
      !sawHier &&
      !(components === 4 && !adobe14),
    hasEoi,
    eoiEnd,
    trimmed: hasEoi && eoiEnd < n,
    entropyByteLength: entropyBytes,
    appSegments,
  };
}

export function reinjectAppSegments(
  jpeg: Uint8Array,
  segments: readonly Uint8Array[],
): Uint8Array {
  if (
    !segments.length ||
    jpeg.byteLength < 4 ||
    jpeg[0] !== 0xff ||
    jpeg[1] !== 0xd8
  )
    return jpeg;
  let insertAt = 2;
  while (
    insertAt + 4 <= jpeg.byteLength &&
    jpeg[insertAt] === 0xff &&
    jpeg[insertAt + 1] === 0xe0
  ) {
    const segLen = u16(jpeg, insertAt + 2);
    if (segLen < 2 || insertAt + 2 + segLen > jpeg.byteLength) break;
    insertAt += 2 + segLen;
  }
  const extra = segments.reduce((sum, s) => sum + s.byteLength, 0);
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

const isWs = (b: number) =>
  b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

export function parsePnm(bytes: Uint8Array): ParsedPnm | null {
  const n = bytes.byteLength;
  if (n < 7) return null;
  let i = 0;
  const tok = () => {
    while (i < n) {
      const b = bytes[i] ?? 0;
      if (isWs(b)) i++;
      else if (b === 0x23) while (i < n && bytes[i] !== 0x0a) i++;
      else break;
    }
    const start = i;
    while (i < n && !isWs(bytes[i] ?? 0) && bytes[i] !== 0x23) i++;
    return i === start
      ? null
      : String.fromCharCode(...bytes.subarray(start, i));
  };
  const magic = tok();
  if (magic !== "P5" && magic !== "P6") return null;
  const [wT, hT, mT] = [tok(), tok(), tok()];
  if (
    !wT ||
    !hT ||
    !mT ||
    !/^\d+$/.test(wT) ||
    !/^\d+$/.test(hT) ||
    !/^\d+$/.test(mT)
  )
    return null;
  const [width, height, maxval] = [Number(wT), Number(hT), Number(mT)];
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    maxval <= 0 ||
    maxval > 255 ||
    i >= n ||
    !isWs(bytes[i] ?? 0)
  ) {
    return null;
  }
  i++;
  const channels: 1 | 3 = magic === "P5" ? 1 : 3;
  return n - i === width * height * channels
    ? { magic, width, height, maxval, channels, pixels: bytes.subarray(i) }
    : null;
}

export function computePsnr(a: Uint8Array, b: Uint8Array): number {
  const n = a.byteLength;
  if (n === 0 || n !== b.byteLength) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    sumSq += d * d;
  }
  return sumSq === 0
    ? Number.POSITIVE_INFINITY
    : 10 * Math.log10((255 * 255) / (sumSq / n));
}

export interface BlankGuardResult {
  degenerate: boolean;
  reason?: string;
  whiteFraction: number;
  grayFraction: number;
  stddev: number;
}

export function detectDegeneratePixels(
  pixels: Uint8Array,
  channels: 1 | 3,
): BlankGuardResult {
  const n = pixels.byteLength;
  const pxCount = Math.floor(n / channels);
  if (pxCount === 0)
    return {
      degenerate: true,
      reason: "repaired image decoded empty",
      whiteFraction: 0,
      grayFraction: 0,
      stddev: 0,
    };
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = pixels[i] ?? 0;
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / n;
  const stddev = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  let white = 0;
  let gray = 0;
  for (let i = 0; i < pxCount * channels; i += channels) {
    const r = pixels[i] ?? 0;
    const g = channels === 1 ? r : (pixels[i + 1] ?? 0);
    const b = channels === 1 ? r : (pixels[i + 2] ?? 0);
    if (r >= 250 && g >= 250 && b >= 250) white++;
    if (r >= 126 && r <= 130 && g >= 126 && g <= 130 && b >= 126 && b <= 130)
      gray++;
  }
  const whiteFraction = white / pxCount;
  const grayFraction = gray / pxCount;
  const degenerate =
    (whiteFraction >= 0.995 && stddev < 0.5) || grayFraction >= 0.95;
  return {
    degenerate,
    ...(degenerate
      ? { reason: "repaired image decoded blank or all-filler" }
      : {}),
    whiteFraction,
    grayFraction,
    stddev,
  };
}

function hasOversizedSofDimensions(bytes: Uint8Array): boolean {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  for (let i = 2; i < n && bytes[i] === 0xff; ) {
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) return false;
    const m = bytes[i++] ?? 0;
    if (m === 0x00 || m === 0xd8 || m === 0xd9) return false;
    if (isRst(m)) continue;
    if (i + 2 > n) return false;
    const segLen = u16(bytes, i);
    if (segLen < 2 || i + segLen > n) return false;
    if (
      isSof(m) &&
      segLen >= 8 &&
      u16(bytes, i + 5) * u16(bytes, i + 3) > MAX_JPEG_PIXELS
    )
      return true;
    if (m === 0xda) return false;
    i += segLen;
  }
  return false;
}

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
    if (hasOversizedSofDimensions(bytes))
      return {
        status: "rejected",
        reason: "jpeg dimensions exceed 64MP limit",
      };
    if (hasValidJpegEoi(bytes)) return { status: "unverified", bytes };
    const trimmed = trimJpegTrailingMetadata(bytes);
    if (trimmed && hasValidJpegEoi(trimmed))
      return { status: "unverified", bytes: trimmed };
    return { status: "rejected", reason: "missing or invalid jpeg EOI" };
  },
};
