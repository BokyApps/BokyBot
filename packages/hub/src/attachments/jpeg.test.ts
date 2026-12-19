import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureLogs } from "../../testing/testing.ts";
import {
  computePsnr,
  detectDegeneratePixels,
  hasValidJpegEoi,
  inspectJpegStructure,
  MAX_APP1_EXIF_BYTES,
  MAX_APP2_ICC_TOTAL_BYTES,
  parsePnm,
  reinjectAppSegments,
  structuralJpegNormalizer,
  trimJpegTrailingMetadata,
  trimValidJpeg,
} from "./jpeg.ts";
import {
  createNativeJpegNormalizer,
  type JpegSubprocessRequest,
  type JpegSubprocessResult,
  runJpegSubprocess,
} from "./jpeg-native.ts";

const FIXTURE_PATH = join(
  import.meta.dir,
  "__fixtures__",
  "sample-64x48-exif6.jpg",
);
const REAL_JPEG = new Uint8Array(readFileSync(FIXTURE_PATH));

function makeSegment(marker: number, payload: Uint8Array): Uint8Array {
  const segLen = payload.byteLength + 2;
  const out = new Uint8Array(2 + segLen);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (segLen >> 8) & 0xff;
  out[3] = segLen & 0xff;
  out.set(payload, 4);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Builds a structurally valid synthetic JPEG with configurable SOF parameters and segments. */
function makeSyntheticJpeg(
  opts: {
    width?: number;
    height?: number;
    precision?: number;
    components?: number;
    sofMarker?: number;
    extraSegments?: Uint8Array[];
    entropy?: Uint8Array;
    includeEoi?: boolean;
    trailer?: Uint8Array;
  } = {},
): Uint8Array {
  const width = opts.width ?? 64;
  const height = opts.height ?? 48;
  const precision = opts.precision ?? 8;
  const components = opts.components ?? 3;
  const sofMarker = opts.sofMarker ?? 0xc0;
  const sofPayload = new Uint8Array(6 + 3 * components);
  sofPayload[0] = precision;
  sofPayload[1] = (height >> 8) & 0xff;
  sofPayload[2] = height & 0xff;
  sofPayload[3] = (width >> 8) & 0xff;
  sofPayload[4] = width & 0xff;
  sofPayload[5] = components;
  for (let c = 0; c < components; c++) {
    sofPayload[6 + c * 3] = c + 1;
    sofPayload[7 + c * 3] = 0x11;
    sofPayload[8 + c * 3] = 0;
  }
  const sosPayload = new Uint8Array(4 + 2 * components);
  sosPayload[0] = components;
  for (let c = 0; c < components; c++) {
    sosPayload[1 + c * 2] = c + 1;
    sosPayload[2 + c * 2] = 0;
  }
  sosPayload[1 + 2 * components] = 0;
  sosPayload[2 + 2 * components] = 63;
  sosPayload[3 + 2 * components] = 0;

  const parts: Uint8Array[] = [
    new Uint8Array([0xff, 0xd8]),
    ...(opts.extraSegments ?? []),
    makeSegment(sofMarker, sofPayload),
    makeSegment(0xda, sosPayload),
    opts.entropy ?? new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x56, 0x78]),
  ];
  if (opts.includeEoi !== false) {
    parts.push(new Uint8Array([0xff, 0xd9]));
  }
  if (opts.trailer) {
    parts.push(opts.trailer);
  }
  return concatBytes(...parts);
}

/** Builds a binary PPM (`P6`) or PGM (`P5`) buffer. */
function makePnm(
  magic: "P5" | "P6",
  width: number,
  height: number,
  pixels: Uint8Array,
  comment?: string,
): Uint8Array {
  const header = comment
    ? `${magic}\n# ${comment}\n${width} ${height}\n255\n`
    : `${magic}\n${width} ${height}\n255\n`;
  return concatBytes(new TextEncoder().encode(header), pixels);
}

/** Builds a colorful non-blank 8x6 RGB pixel buffer (matching 1/8 scale of 64x48). */
function makeColorfulRgb(width = 8, height = 6): Uint8Array {
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      out[i] = (30 + x * 28) & 0xff;
      out[i + 1] = (40 + y * 35) & 0xff;
      out[i + 2] = (180 - x * 15) & 0xff;
    }
  }
  return out;
}

const FAKE_BINS = {
  djpeg: "/usr/bin/djpeg",
  jpegtran: "/usr/bin/jpegtran",
  cjpeg: "/usr/bin/cjpeg",
};

describe("JPEG structural parser & metadata preservation", () => {
  test("parses real 64x48 4:2:0 fixture with APP1 EXIF orientation=6", () => {
    const info = inspectJpegStructure(REAL_JPEG);
    expect(info.ok).toBe(true);
    if (!info.ok) throw new Error("expected ok");
    expect(info.width).toBe(64);
    expect(info.height).toBe(48);
    expect(info.precision).toBe(8);
    expect(info.components).toBe(3);
    expect(info.sofMarker).toBe(0xc0);
    expect(info.goCompatible).toBe(true);
    expect(info.hasEoi).toBe(true);
    expect(info.trimmed).toBe(false);
    expect(info.eoiEnd).toBe(REAL_JPEG.byteLength);
    expect(info.entropyByteLength).toBeGreaterThan(100);
    expect(info.appSegments).toHaveLength(1);
    expect(info.appSegments[0]?.[0]).toBe(0xff);
    expect(info.appSegments[0]?.[1]).toBe(0xe1);
  });

  test("rejects 65535x65535 decompression bomb with ZERO subprocess calls", async () => {
    const bomb = makeSyntheticJpeg({ width: 65535, height: 65535 });
    const info = inspectJpegStructure(bomb);
    expect(info).toEqual({
      ok: false,
      reason: "jpeg dimensions exceed 64MP limit",
    });

    let spawnCalls = 0;
    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => {
        spawnCalls++;
        throw new Error("must not spawn subprocess for 64MP bomb");
      },
    });
    const result = await normalizer.normalize(bomb);
    expect(result).toEqual({
      status: "rejected",
      reason: "jpeg dimensions exceed 64MP limit",
    });
    expect(spawnCalls).toBe(0);

    // Structural fallback also rejects 64MP decompression bombs.
    const fallbackResult = await structuralJpegNormalizer.normalize(bomb);
    expect(fallbackResult.status).toBe("rejected");
  });

  test("rejects non-JPEG, zero-dimension, missing SOF/SOS, and empty entropy scans", () => {
    expect(
      inspectJpegStructure(new Uint8Array([0x89, 0x50, 0x4e, 0x47])).ok,
    ).toBe(false);
    expect(
      inspectJpegStructure(makeSyntheticJpeg({ width: 0, height: 48 })).ok,
    ).toBe(false);
    expect(
      inspectJpegStructure(makeSyntheticJpeg({ width: 64, height: 0 })).ok,
    ).toBe(false);
    // Missing SOF
    expect(
      inspectJpegStructure(
        new Uint8Array([
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9,
        ]),
      ).ok,
    ).toBe(false);
    // Empty entropy scan (all zeros)
    expect(
      inspectJpegStructure(
        makeSyntheticJpeg({ entropy: new Uint8Array(64).fill(0) }),
      ),
    ).toEqual({ ok: false, reason: "empty jpeg entropy scan" });
    // Restart-only scan
    expect(
      inspectJpegStructure(
        makeSyntheticJpeg({
          entropy: new Uint8Array([0xff, 0xd0, 0xff, 0xd1]),
        }),
      ),
    ).toEqual({ ok: false, reason: "empty jpeg entropy scan" });
  });

  test("flags Go-incompatible coding types (12-bit, arithmetic, lossless, hierarchical) as !goCompatible", () => {
    const twelveBit = inspectJpegStructure(
      makeSyntheticJpeg({ precision: 12 }),
    );
    expect(twelveBit.ok && !twelveBit.goCompatible).toBe(true);

    const arithmetic = inspectJpegStructure(
      makeSyntheticJpeg({ sofMarker: 0xc9 }),
    );
    expect(arithmetic.ok && !arithmetic.goCompatible).toBe(true);

    const lossless = inspectJpegStructure(
      makeSyntheticJpeg({ sofMarker: 0xc3 }),
    );
    expect(lossless.ok && !lossless.goCompatible).toBe(true);

    const hierarchical = inspectJpegStructure(
      makeSyntheticJpeg({
        extraSegments: [makeSegment(0xde, new Uint8Array([0, 1, 0, 1]))],
      }),
    );
    expect(hierarchical.ok && !hierarchical.goCompatible).toBe(true);

    // Progressive 8-bit Huffman (SOF2) IS Go-compatible.
    const progressive = inspectJpegStructure(
      makeSyntheticJpeg({ sofMarker: 0xc2 }),
    );
    expect(progressive.ok && progressive.goCompatible).toBe(true);

    // 4-component CMYK without Adobe APP14 is NOT Go-compatible; with Adobe APP14 it IS.
    const cmykNoApp14 = inspectJpegStructure(
      makeSyntheticJpeg({ components: 4 }),
    );
    expect(cmykNoApp14.ok && !cmykNoApp14.goCompatible).toBe(true);

    const adobeApp14 = makeSegment(
      0xee,
      new Uint8Array([
        0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x02,
      ]),
    );
    const cmykWithApp14 = inspectJpegStructure(
      makeSyntheticJpeg({ components: 4, extraSegments: [adobeApp14] }),
    );
    expect(cmykWithApp14.ok && cmykWithApp14.goCompatible).toBe(true);
  });

  test("extracts APP1 EXIF & APP2 ICC within size bounds and re-injects right after SOI+APP0", () => {
    const exifPayload = concatBytes(
      new TextEncoder().encode("Exif\0\0"),
      new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]),
    );
    const iccPayload = concatBytes(
      new TextEncoder().encode("ICC_PROFILE\0"),
      new Uint8Array([1, 1, 0xaa, 0xbb]),
    );
    const nonExifApp1 = makeSegment(
      0xe1,
      new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<xmp/>"),
    );
    const jpegWithMeta = makeSyntheticJpeg({
      extraSegments: [
        nonExifApp1,
        makeSegment(0xe1, exifPayload),
        makeSegment(0xe2, iccPayload),
      ],
    });
    const info = inspectJpegStructure(jpegWithMeta);
    expect(info.ok).toBe(true);
    if (!info.ok) throw new Error("expected ok");
    // Only Exif APP1 and ICC_PROFILE APP2 are preserved (XMP APP1 is skipped).
    expect(info.appSegments).toHaveLength(2);
    expect(info.appSegments[0]?.[1]).toBe(0xe1);
    expect(info.appSegments[1]?.[1]).toBe(0xe2);

    // Re-inject into a fresh cjpeg-like JPEG starting with SOI + APP0 (JFIF).
    const app0 = makeSegment(
      0xe0,
      new TextEncoder().encode("JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00"),
    );
    const freshJpeg = makeSyntheticJpeg({ extraSegments: [app0] });
    const reinjected = reinjectAppSegments(freshJpeg, info.appSegments);
    // APP0 stays immediately after SOI, followed by APP1 and APP2.
    expect(reinjected[0]).toBe(0xff);
    expect(reinjected[1]).toBe(0xd8);
    expect(reinjected[2]).toBe(0xff);
    expect(reinjected[3]).toBe(0xe0);
    const afterApp0 = 2 + app0.byteLength;
    expect(reinjected[afterApp0]).toBe(0xff);
    expect(reinjected[afterApp0 + 1]).toBe(0xe1);

    const reinspected = inspectJpegStructure(reinjected);
    expect(reinspected.ok).toBe(true);
    if (!reinspected.ok) throw new Error("expected ok");
    expect(reinspected.appSegments).toHaveLength(2);
    expect(Buffer.from(reinspected.appSegments[0] ?? [])).toEqual(
      Buffer.from(info.appSegments[0] ?? []),
    );
    expect(Buffer.from(reinspected.appSegments[1] ?? [])).toEqual(
      Buffer.from(info.appSegments[1] ?? []),
    );

    // Oversized ICC profiles exceeding 128 KiB total are capped.
    const bigIccChunk = makeSegment(
      0xe2,
      concatBytes(
        new TextEncoder().encode("ICC_PROFILE\0"),
        new Uint8Array(60 * 1024).fill(0x42),
      ),
    );
    expect(bigIccChunk.byteLength).toBeLessThanOrEqual(MAX_APP1_EXIF_BYTES);
    const threeIcc = makeSyntheticJpeg({
      extraSegments: [bigIccChunk, bigIccChunk, bigIccChunk],
    });
    const cappedInfo = inspectJpegStructure(threeIcc);
    expect(cappedInfo.ok).toBe(true);
    if (!cappedInfo.ok) throw new Error("expected ok");
    // 2 chunks = ~120 KiB <= 128 KiB; 3rd chunk would push over 128 KiB and is skipped.
    expect(cappedInfo.appSegments).toHaveLength(2);
    const totalSaved = cappedInfo.appSegments.reduce(
      (acc, s) => acc + s.byteLength,
      0,
    );
    expect(totalSaved).toBeLessThanOrEqual(MAX_APP2_ICC_TOTAL_BYTES);
  });

  test("trimValidJpeg and trimJpegTrailingMetadata handle NUL padding and vendor trailers", () => {
    const nulPadded = concatBytes(REAL_JPEG, new Uint8Array([0, 0, 0]));
    expect(hasValidJpegEoi(nulPadded)).toBe(true);
    expect(Buffer.from(trimValidJpeg(nulPadded) ?? [])).toEqual(
      Buffer.from(REAL_JPEG),
    );

    const vendorTrailer = concatBytes(
      REAL_JPEG,
      new TextEncoder().encode("MIUI_TRAILER_DATA"),
    );
    expect(hasValidJpegEoi(vendorTrailer)).toBe(false);
    expect(Buffer.from(trimJpegTrailingMetadata(vendorTrailer) ?? [])).toEqual(
      Buffer.from(REAL_JPEG),
    );
    expect(Buffer.from(trimValidJpeg(vendorTrailer) ?? [])).toEqual(
      Buffer.from(REAL_JPEG),
    );
  });
});

describe("PNM parser, PSNR, and degenerate blank/filler detection", () => {
  test("parses valid P5 and P6 buffers including comments and rejects malformed headers", () => {
    const rgb = makeColorfulRgb(4, 3);
    const ppm = makePnm("P6", 4, 3, rgb, "generated by djpeg");
    const parsedP6 = parsePnm(ppm);
    expect(parsedP6).not.toBeNull();
    expect(parsedP6?.magic).toBe("P6");
    expect(parsedP6?.width).toBe(4);
    expect(parsedP6?.height).toBe(3);
    expect(parsedP6?.channels).toBe(3);
    expect(Buffer.from(parsedP6?.pixels ?? [])).toEqual(Buffer.from(rgb));

    const gray = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const pgm = makePnm("P5", 3, 2, gray);
    const parsedP5 = parsePnm(pgm);
    expect(parsedP5?.magic).toBe("P5");
    expect(parsedP5?.channels).toBe(1);
    expect(Buffer.from(parsedP5?.pixels ?? [])).toEqual(Buffer.from(gray));

    // Rejects mismatched length, bad magic, or maxval > 255.
    expect(parsePnm(ppm.subarray(0, ppm.byteLength - 1))).toBeNull();
    expect(
      parsePnm(new TextEncoder().encode("P3\n2 2\n255\n0 0 0 0")),
    ).toBeNull();
    expect(
      parsePnm(
        concatBytes(
          new TextEncoder().encode("P5\n2 2\n65535\n"),
          new Uint8Array(8),
        ),
      ),
    ).toBeNull();
  });

  test("computePsnr distinguishes identical, near-identical, and scrambled pixels", () => {
    const a = makeColorfulRgb(8, 6);
    expect(computePsnr(a, a)).toBe(Number.POSITIVE_INFINITY);

    const slightDiff = a.slice();
    slightDiff[0] = (slightDiff[0] ?? 0) + 2;
    expect(computePsnr(a, slightDiff)).toBeGreaterThan(40);

    const inverted = a.map((v) => 255 - v);
    expect(computePsnr(a, inverted)).toBeLessThan(15);

    expect(computePsnr(a, a.subarray(0, 10))).toBe(0);
  });

  test("detectDegeneratePixels flags blank-white and all-filler-gray while accepting real dark-mode/colorful screenshots", () => {
    const blankWhite = new Uint8Array(8 * 6 * 3).fill(255);
    expect(detectDegeneratePixels(blankWhite, 3).degenerate).toBe(true);

    const fillerGray = new Uint8Array(8 * 6 * 3).fill(128);
    expect(detectDegeneratePixels(fillerGray, 3).degenerate).toBe(true);

    const colorful = makeColorfulRgb(8, 6);
    expect(detectDegeneratePixels(colorful, 3).degenerate).toBe(false);

    // Dark-mode UI screenshot (mostly dark charcoal with bright text/accent blocks)
    const darkUi = new Uint8Array(16 * 12 * 3);
    for (let i = 0; i < darkUi.length; i += 3) {
      darkUi[i] = 18;
      darkUi[i + 1] = 20;
      darkUi[i + 2] = 26;
    }
    for (let i = 0; i < 30; i += 3) {
      darkUi[i] = 240;
      darkUi[i + 1] = 240;
      darkUi[i + 2] = 245;
    }
    expect(detectDegeneratePixels(darkUi, 3).degenerate).toBe(false);
  });
});

describe("native JPEG normalizer orchestration, fallback, concurrency & timeouts", () => {
  test("missing binaries log jpeg.repair_unavailable once and fall back to structural check", async () => {
    const { lines, logger } = captureLogs();
    const normalizer = createNativeJpegNormalizer({
      logger,
      binaries: { djpeg: null, jpegtran: null, cjpeg: null },
    });

    const ok1 = await normalizer.normalize(REAL_JPEG);
    expect(ok1).toEqual({ status: "unverified", bytes: REAL_JPEG });

    const withTrailer = concatBytes(
      REAL_JPEG,
      new TextEncoder().encode("MIUI"),
    );
    const ok2 = await normalizer.normalize(withTrailer);
    expect(ok2.status).toBe("unverified");
    if (ok2.status === "unverified") {
      expect(Buffer.from(ok2.bytes)).toEqual(Buffer.from(REAL_JPEG));
    }

    const noEoi = REAL_JPEG.subarray(0, REAL_JPEG.byteLength - 2);
    const bad = await normalizer.normalize(noEoi);
    expect(bad.status).toBe("rejected");

    const warnLines = lines.filter((l) =>
      l.includes("jpeg.repair_unavailable"),
    );
    expect(warnLines).toHaveLength(1);
  });

  test("strict fast path passes valid JPEG untouched and trims vendor trailers without re-encoding", async () => {
    const calls: string[] = [];
    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        calls.push(`${req.bin} ${req.args.join(" ")}`);
        return {
          exitCode: 0,
          stdout: new Uint8Array(0),
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
        };
      },
    });

    const valid = await normalizer.normalize(REAL_JPEG);
    expect(valid).toEqual({ status: "valid", bytes: REAL_JPEG });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("-strict");

    const withTrailer = concatBytes(
      REAL_JPEG,
      new TextEncoder().encode("VENDOR_TAIL"),
    );
    const trimmed = await normalizer.normalize(withTrailer);
    expect(trimmed.status).toBe("repaired");
    if (trimmed.status === "repaired") {
      expect(trimmed.method).toBe("trailer-trim");
      expect(Buffer.from(trimmed.bytes)).toEqual(Buffer.from(REAL_JPEG));
    }
  });

  test("repairs strict-failing Xiaomi JPEG via Repair A (jpegtran) and verifies strict + PSNR", async () => {
    const broken = concatBytes(
      REAL_JPEG.subarray(0, REAL_JPEG.byteLength - 120),
      new Uint8Array([0xff, 0xd9]),
    );
    const refPpm = makePnm("P6", 8, 6, makeColorfulRgb(8, 6));
    const commands: string[] = [];

    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req): Promise<JpegSubprocessResult> => {
        commands.push(`${req.bin}:${req.args[0] ?? ""}`);
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          // Strict check fails on broken input, succeeds on repaired REAL_JPEG.
          const isRepaired = Buffer.from(req.stdin).equals(
            Buffer.from(REAL_JPEG),
          );
          return isRepaired
            ? {
                exitCode: 0,
                stdout: refPpm,
                stderr: "",
                timedOut: false,
                stdoutOverflow: false,
              }
            : {
                exitCode: 1,
                stdout: new Uint8Array(0),
                stderr: "Corrupt JPEG data: premature end of data segment\n",
                timedOut: false,
                stdoutOverflow: false,
              };
        }
        if (req.bin === FAKE_BINS.djpeg) {
          return {
            exitCode: 2,
            stdout: refPpm,
            stderr: "Corrupt JPEG data: premature end of data segment\n",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.jpegtran) {
          return {
            exitCode: 2,
            stdout: REAL_JPEG,
            stderr: "Corrupt JPEG data: premature end of data segment\n",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        throw new Error(`unexpected binary: ${req.bin}`);
      },
    });

    const result = await normalizer.normalize(broken);
    expect(result.status).toBe("repaired");
    if (result.status === "repaired") {
      expect(result.method).toBe("jpegtran");
      expect(Buffer.from(result.bytes)).toEqual(Buffer.from(REAL_JPEG));
    }
    expect(commands).toEqual([
      `${FAKE_BINS.djpeg}:-strict`,
      `${FAKE_BINS.djpeg}:-scale`,
      `${FAKE_BINS.jpegtran}:-copy`,
      `${FAKE_BINS.djpeg}:-strict`,
    ]);
  });

  test("falls back to Repair B (djpeg | cjpeg) with APP1 EXIF re-injection for non-Go-compatible JPEG and quality step-down", async () => {
    const exifPayload = concatBytes(
      new TextEncoder().encode("Exif\0\0"),
      new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]),
    );
    const twelveBit = makeSyntheticJpeg({
      width: 64,
      height: 48,
      precision: 12,
      extraSegments: [makeSegment(0xe1, exifPayload)],
    });
    const refPpm = makePnm("P6", 8, 6, makeColorfulRgb(8, 6));
    const fullPpm = makePnm("P6", 64, 48, makeColorfulRgb(64, 48));
    const cjpegBody = makeSyntheticJpeg({
      width: 64,
      height: 48,
      extraSegments: [
        makeSegment(
          0xe0,
          new TextEncoder().encode(
            "JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00",
          ),
        ),
      ],
    });
    const seenQualities: string[] = [];

    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      maxOutputBytes: 512,
      runner: async (req): Promise<JpegSubprocessResult> => {
        if (req.bin === FAKE_BINS.jpegtran) {
          throw new Error(
            "jpegtran must be skipped for !goCompatible 12-bit JPEG",
          );
        }
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          return {
            exitCode: 0,
            stdout: refPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return {
            exitCode: 0,
            stdout: refPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.djpeg) {
          return {
            exitCode: 0,
            stdout: fullPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.cjpeg) {
          const qIdx = req.args.indexOf("-quality");
          const q = req.args[qIdx + 1] ?? "";
          seenQualities.push(q);
          // Simulate quality 92 exceeding maxOutputBytes (512), quality 82 fitting.
          const out = q === "92" ? new Uint8Array(600).fill(0x55) : cjpegBody;
          return {
            exitCode: 0,
            stdout: out,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        throw new Error(`unexpected: ${req.bin}`);
      },
    });

    const result = await normalizer.normalize(twelveBit);
    expect(seenQualities).toEqual(["92", "82"]);
    expect(result.status).toBe("repaired");
    if (result.status === "repaired") {
      expect(result.method).toBe("reencode");
      // Saved APP1 EXIF segment was re-injected into the re-encoded output.
      const inspected = inspectJpegStructure(result.bytes);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.appSegments).toHaveLength(1);
        expect(inspected.appSegments[0]?.[1]).toBe(0xe1);
      }
    }
  });

  test("Step 4 rejects low-PSNR repairs and blank-white / all-filler-gray decodes", async () => {
    const bigTruncated = makeSyntheticJpeg({
      width: 64,
      height: 48,
      entropy: new Uint8Array(5000).fill(0x5a),
      includeEoi: false,
    });

    // Case 1: repaired output produces scrambled pixels (PSNR < 28 dB) -> rejected.
    const refRgb = makeColorfulRgb(8, 6);
    const scrambledRgb = refRgb.map((v) => 255 - v);
    const refPpm = makePnm("P6", 8, 6, refRgb);
    const scrambledPpm = makePnm("P6", 8, 6, scrambledRgb);
    const fullPpm = makePnm("P6", 64, 48, makeColorfulRgb(64, 48));

    const lowPsnrNormalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          return {
            exitCode: 0,
            stdout: scrambledPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return {
            exitCode: 2,
            stdout: refPpm,
            stderr: "Premature end of JPEG file\n",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.djpeg) {
          return {
            exitCode: 2,
            stdout: fullPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        return {
          exitCode: 0,
          stdout: REAL_JPEG,
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
        };
      },
    });
    const lowPsnrResult = await lowPsnrNormalizer.normalize(bigTruncated);
    expect(lowPsnrResult.status).toBe("rejected");
    if (lowPsnrResult.status === "rejected") {
      expect(lowPsnrResult.reason).toContain("PSNR");
    }

    // Case 2: damaged input (>4096 entropy bytes) decodes as blank white -> rejected.
    const blankPpm = makePnm("P6", 8, 6, new Uint8Array(8 * 6 * 3).fill(255));
    const blankNormalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          return {
            exitCode: 0,
            stdout: blankPpm,
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        if (req.bin === FAKE_BINS.djpeg) {
          return {
            exitCode: 2,
            stdout: blankPpm,
            stderr: "Premature end of JPEG file\n",
            timedOut: false,
            stdoutOverflow: false,
          };
        }
        return {
          exitCode: 2,
          stdout: REAL_JPEG,
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
        };
      },
    });
    const blankResult = await blankNormalizer.normalize(bigTruncated);
    expect(blankResult).toEqual({
      status: "rejected",
      reason: "repaired image decoded blank or all-filler",
    });
  });

  test("enforces concurrency cap (2 active + 8 queued -> 11th returns busy immediately)", async () => {
    const releases: (() => void)[] = [];
    let currentActive = 0;
    let peakActive = 0;

    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      maxActive: 2,
      maxQueue: 8,
      runner: async (_req: JpegSubprocessRequest) => {
        currentActive++;
        peakActive = Math.max(peakActive, currentActive);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        currentActive--;
        return {
          exitCode: 0,
          stdout: new Uint8Array(0),
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
        };
      },
    });

    // Launch 10 requests: 2 active + 8 queued.
    const inflight = Array.from({ length: 10 }, () =>
      normalizer.normalize(REAL_JPEG),
    );
    // Wait a microtask so the first 2 enter runner and next 8 are queued.
    await Promise.resolve();
    expect(peakActive).toBe(2);

    // 11th request must fail fast with `busy`.
    const eleventh = await normalizer.normalize(REAL_JPEG);
    expect(eleventh).toEqual({
      status: "busy",
      reason: "jpeg normalizer busy",
    });

    // Drain all 10 queued/active requests cleanly.
    while (releases.length > 0) {
      releases.shift()?.();
      await new Promise((r) => setTimeout(r, 1));
    }
    const results = await Promise.all(inflight);
    expect(peakActive).toBe(2);
    expect(results.every((r) => r.status === "valid")).toBe(true);
  });

  test("runJpegSubprocess kills hung subprocess on timeout and enforces stdout byte cap", async () => {
    const bunBin = process.execPath;

    // Timeout kill
    const start = Date.now();
    const timedOut = await runJpegSubprocess({
      bin: bunBin,
      args: ["-e", "await Bun.sleep(10_000)"],
      stdin: new Uint8Array(0),
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      timeoutMs: 120,
    });
    expect(timedOut.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(3_000);

    // Stdout overflow kill
    const overflowed = await runJpegSubprocess({
      bin: bunBin,
      args: ["-e", "process.stdout.write(new Uint8Array(65536))"],
      stdin: new Uint8Array(0),
      maxStdoutBytes: 128,
      maxStderrBytes: 1024,
      timeoutMs: 5_000,
    });
    expect(overflowed.stdoutOverflow).toBe(true);

    // EPIPE safety: child exits immediately while 2 MiB is piped to stdin.
    const epipeSafe = await runJpegSubprocess({
      bin: bunBin,
      args: ["-e", "process.exit(1)"],
      stdin: new Uint8Array(2 * 1024 * 1024).fill(0xab),
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      timeoutMs: 5_000,
    });
    expect(epipeSafe.exitCode).toBe(1);
    expect(epipeSafe.timedOut).toBe(false);
  });
});
