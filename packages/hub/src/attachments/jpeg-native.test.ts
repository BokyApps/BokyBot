import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  computePsnr,
  detectDegeneratePixels,
  inspectJpegStructure,
  parsePnm,
} from "./jpeg.ts";
import {
  createNativeJpegNormalizer,
  detectJpegBinaries,
  type JpegSubprocessResult,
  runJpegSubprocess,
} from "./jpeg-native.ts";

const FIXTURE_PATH = join(
  import.meta.dir,
  "__fixtures__",
  "sample-64x48-exif6.jpg",
);
const VALID_JPEG = new Uint8Array(readFileSync(FIXTURE_PATH));

const bins = detectJpegBinaries();
const hasNativeTools = Boolean(bins.djpeg && bins.jpegtran && bins.cjpeg);
const requireNative = process.env.BOKY_REQUIRE_NATIVE_JPEG === "1";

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

/** Reads the EXIF Orientation tag (0x0112) from the first APP1 Exif segment, if present. */
function readExifOrientation(jpeg: Uint8Array): number | null {
  const info = inspectJpegStructure(jpeg);
  if (!info.ok) return null;
  const app1 = info.appSegments.find((s) => s[1] === 0xe1);
  if (!app1 || app1.byteLength < 26) return null;
  // APP1: [FF, E1, lenHi, lenLo, "Exif\0\0" (6 bytes), TIFF header...]
  const tiff = app1.subarray(10);
  const bigEndian = tiff[0] === 0x4d && tiff[1] === 0x4d;
  const littleEndian = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!bigEndian && !littleEndian) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const ifdOffset = view.getUint32(4, littleEndian);
  if (ifdOffset + 2 > tiff.byteLength) return null;
  const entries = view.getUint16(ifdOffset, littleEndian);
  for (let i = 0; i < entries; i++) {
    const pos = ifdOffset + 2 + i * 12;
    if (pos + 12 > tiff.byteLength) break;
    const tag = view.getUint16(pos, littleEndian);
    if (tag === 0x0112) {
      return view.getUint16(pos + 8, littleEndian);
    }
  }
  return null;
}

async function decodeStrictPnm(bytes: Uint8Array) {
  if (!bins.djpeg) throw new Error("djpeg unavailable");
  const res = await runJpegSubprocess({
    bin: bins.djpeg,
    args: ["-strict", "-maxscans", "500", "-maxmemory", "64M", "-pnm"],
    stdin: bytes,
    maxStdoutBytes: 64 * 48 * 3 + 256,
    maxStderrBytes: 4096,
    timeoutMs: 5_000,
  });
  return res;
}

if (requireNative && !hasNativeTools) {
  test("BOKY_REQUIRE_NATIVE_JPEG=1 requires djpeg, jpegtran, and cjpeg in PATH", () => {
    throw new Error(
      `Missing native libjpeg-turbo-utils binaries: ${JSON.stringify(bins)}`,
    );
  });
}

const describeNative = hasNativeTools ? describe : describe.skip;

describeNative(
  "native libjpeg-turbo-utils JPEG validation & auto-repair",
  () => {
    const normalizer = createNativeJpegNormalizer();

    test("accepts valid 64x48 EXIF=6 JPEG byte-for-byte without re-encoding", async () => {
      expect(readExifOrientation(VALID_JPEG)).toBe(6);
      const result = await normalizer.normalize(VALID_JPEG);
      expect(result.status).toBe("valid");
      if (result.status === "valid") {
        expect(Buffer.from(result.bytes).equals(Buffer.from(VALID_JPEG))).toBe(
          true,
        );
      }
    });

    test("repairs Xiaomi-style mid-scan truncated JPEG WITH FF D9 (exact *-edit.jpg pattern) losslessly", async () => {
      const xiaomiWithEoi = concatBytes(
        VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 120),
        new Uint8Array([0xff, 0xd9]),
      );

      // Confirm raw input fails djpeg -strict.
      const rawStrict = await decodeStrictPnm(xiaomiWithEoi);
      expect(rawStrict.exitCode).not.toBe(0);

      const result = await normalizer.normalize(xiaomiWithEoi);
      expect(result.status).toBe("repaired");
      if (result.status !== "repaired") throw new Error("expected repaired");
      expect(result.method).toBe("jpegtran");

      // Repaired bytes pass djpeg -strict with exit 0 and empty stderr.
      const strict = await decodeStrictPnm(result.bytes);
      expect(strict.exitCode).toBe(0);
      expect(strict.stderr.trim()).toBe("");
      const pnm = parsePnm(strict.stdout);
      expect(pnm?.width).toBe(64);
      expect(pnm?.height).toBe(48);
      if (!pnm) throw new Error("expected pnm");
      const blank = detectDegeneratePixels(pnm.pixels, pnm.channels);
      expect(blank.degenerate).toBe(false);
      expect(blank.stddev).toBeGreaterThan(20);
      // EXIF orientation=6 is preserved.
      expect(readExifOrientation(result.bytes)).toBe(6);
    });

    test("repairs Xiaomi-style mid-scan truncated JPEG WITHOUT FF D9", async () => {
      const xiaomiNoEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 120);
      const result = await normalizer.normalize(xiaomiNoEoi);
      expect(result.status).toBe("repaired");
      if (result.status !== "repaired") throw new Error("expected repaired");

      const strict = await decodeStrictPnm(result.bytes);
      expect(strict.exitCode).toBe(0);
      expect(strict.stderr.trim()).toBe("");
      const pnm = parsePnm(strict.stdout);
      expect(pnm?.width).toBe(64);
      expect(pnm?.height).toBe(48);
      if (!pnm) throw new Error("expected pnm");
      expect(detectDegeneratePixels(pnm.pixels, pnm.channels).degenerate).toBe(
        false,
      );
      expect(readExifOrientation(result.bytes)).toBe(6);
    });

    test("trims trailing NUL padding and vendor trailers cleanly via trailer-trim", async () => {
      const nulPadded = concatBytes(VALID_JPEG, new Uint8Array(64).fill(0));
      const nulResult = await normalizer.normalize(nulPadded);
      expect(nulResult.status).toBe("repaired");
      if (nulResult.status === "repaired") {
        expect(nulResult.method).toBe("trailer-trim");
        expect(
          Buffer.from(nulResult.bytes).equals(Buffer.from(VALID_JPEG)),
        ).toBe(true);
      }

      const vendorTail = concatBytes(
        VALID_JPEG,
        new TextEncoder().encode("MIUI_MOTION_PHOTO_TAIL"),
      );
      const tailResult = await normalizer.normalize(vendorTail);
      expect(tailResult.status).toBe("repaired");
      if (tailResult.status === "repaired") {
        expect(tailResult.method).toBe("trailer-trim");
        expect(
          Buffer.from(tailResult.bytes).equals(Buffer.from(VALID_JPEG)),
        ).toBe(true);
      }
    });

    test("Repair B (djpeg | cjpeg) repairs truncated JPEG and preserves EXIF orientation=6 & pixel fidelity", async () => {
      const xiaomiWithEoi = concatBytes(
        VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 120),
        new Uint8Array([0xff, 0xd9]),
      );
      // Force Repair B by simulating a jpegtran failure while running real djpeg & cjpeg.
      const repairBOnly = createNativeJpegNormalizer({
        runner: async (req) => {
          if (req.bin === bins.jpegtran) {
            return {
              exitCode: 1,
              stdout: new Uint8Array(0),
              stderr: "simulated jpegtran failure",
              timedOut: false,
              stdoutOverflow: false,
            };
          }
          return runJpegSubprocess(req);
        },
      });

      const result = await repairBOnly.normalize(xiaomiWithEoi);
      expect(result.status).toBe("repaired");
      if (result.status !== "repaired") throw new Error("expected repaired");
      expect(result.method).toBe("reencode");
      expect(readExifOrientation(result.bytes)).toBe(6);

      const strict = await decodeStrictPnm(result.bytes);
      expect(strict.exitCode).toBe(0);
      expect(strict.stderr.trim()).toBe("");
      const repairedPnm = parsePnm(strict.stdout);
      const origStrict = await decodeStrictPnm(VALID_JPEG);
      const origPnm = parsePnm(origStrict.stdout);
      expect(repairedPnm).not.toBeNull();
      expect(origPnm).not.toBeNull();
      if (repairedPnm && origPnm) {
        // Top portion (above truncated last MCU row) has high fidelity, overall non-blank.
        expect(
          detectDegeneratePixels(repairedPnm.pixels, repairedPnm.channels)
            .degenerate,
        ).toBe(false);
        // Compare top half (intact scan rows) against original: PSNR must be high.
        const half = Math.floor(origPnm.pixels.byteLength / 2);
        expect(
          computePsnr(
            origPnm.pixels.subarray(0, half),
            repairedPnm.pixels.subarray(0, half),
          ),
        ).toBeGreaterThan(28);
      }
    });
  },
);

describe("native JPEG normalizer timeout handling (busy, never rejected)", () => {
  const FAKE_BINS = {
    djpeg: "/usr/bin/djpeg",
    jpegtran: "/usr/bin/jpegtran",
    cjpeg: "/usr/bin/cjpeg",
  };

  function makePpm(width: number, height: number): Uint8Array {
    const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
    const pixels = new Uint8Array(width * height * 3);
    for (let i = 0; i < pixels.length; i += 3) {
      pixels[i] = (30 + (i % 190)) & 0xff;
      pixels[i + 1] = (70 + (i % 150)) & 0xff;
      pixels[i + 2] = (140 + (i % 90)) & 0xff;
    }
    return concatBytes(header, pixels);
  }

  const timedOutResult = (): JpegSubprocessResult => ({
    exitCode: null,
    stdout: new Uint8Array(0),
    stderr: "",
    timedOut: true,
    stdoutOverflow: false,
  });

  const okResult = (stdout: Uint8Array): JpegSubprocessResult => ({
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
    stdoutOverflow: false,
  });

  const failResult = (stderr = "error"): JpegSubprocessResult => ({
    exitCode: 1,
    stdout: new Uint8Array(0),
    stderr,
    timedOut: false,
    stdoutOverflow: false,
  });

  test("returns busy (not rejected) when Step 2 strict fast-path djpeg times out", async () => {
    let calls = 0;
    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => {
        calls++;
        return timedOutResult();
      },
    });
    const res = await normalizer.normalize(VALID_JPEG);
    expect(res.status).toBe("busy");
    expect(calls).toBe(1);
  });

  test("returns busy (not rejected) when Step 3 tolerant reference decode times out", async () => {
    const noEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 2);
    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => timedOutResult(),
    });
    const res = await normalizer.normalize(noEoi);
    expect(res.status).toBe("busy");
  });

  test("returns busy (not rejected) when Repair A jpegtran or its strict verification times out", async () => {
    const noEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 2);
    const refPpm = makePpm(8, 6);

    // Timeout during jpegtran
    const tranTimeout = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return timedOutResult();
        return okResult(refPpm);
      },
    });
    expect((await tranTimeout.normalize(noEoi)).status).toBe("busy");

    // Timeout during verifyRepaired after jpegtran succeeds
    const verifyTimeout = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return okResult(VALID_JPEG);
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          return timedOutResult();
        }
        return okResult(refPpm);
      },
    });
    expect((await verifyTimeout.normalize(noEoi)).status).toBe("busy");
  });

  test("returns busy (not rejected) when Repair B full-res djpeg, cjpeg, or strict verification times out", async () => {
    const noEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 2);
    const refPpm = makePpm(8, 6);
    const fullPpm = makePpm(64, 48);

    // Timeout during Repair B full-res djpeg
    const fullDecodeTimeout = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return failResult("jpegtran fail");
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return okResult(refPpm);
        }
        if (req.bin === FAKE_BINS.djpeg) return timedOutResult();
        return failResult();
      },
    });
    expect((await fullDecodeTimeout.normalize(noEoi)).status).toBe("busy");

    // Timeout during Repair B cjpeg
    const cjpegTimeout = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return failResult("jpegtran fail");
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return okResult(refPpm);
        }
        if (req.bin === FAKE_BINS.djpeg) return okResult(fullPpm);
        if (req.bin === FAKE_BINS.cjpeg) return timedOutResult();
        return failResult();
      },
    });
    expect((await cjpegTimeout.normalize(noEoi)).status).toBe("busy");

    // Timeout during Repair B strict verification
    const verifyTimeout = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return failResult("jpegtran fail");
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("-strict")) {
          return timedOutResult();
        }
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return okResult(refPpm);
        }
        if (req.bin === FAKE_BINS.djpeg) return okResult(fullPpm);
        if (req.bin === FAKE_BINS.cjpeg) return okResult(VALID_JPEG);
        return failResult();
      },
    });
    expect((await verifyTimeout.normalize(noEoi)).status).toBe("busy");
  });

  test("returns busy (not rejected) when overall totalTimeoutMs budget expires mid-pipeline", async () => {
    const noEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 2);
    const refPpm = makePpm(8, 6);
    const normalizer = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      timeoutMs: 50,
      totalTimeoutMs: 60,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          // Consume the entire 60ms totalTimeoutMs budget during Step 3.
          await Bun.sleep(70);
          return okResult(refPpm);
        }
        throw new Error(
          "should not spawn further subprocesses once totalTimeoutMs is exhausted",
        );
      },
    });
    const res = await normalizer.normalize(noEoi);
    expect(res.status).toBe("busy");
  });

  test("returns busy (not rejected) when a subprocess is killed by an external signal (exitCode === null, not stdoutOverflow), while stdoutOverflow stays rejected", async () => {
    const noEoi = VALID_JPEG.subarray(0, VALID_JPEG.byteLength - 2);
    const refPpm = makePpm(8, 6);
    const fullPpm = makePpm(64, 48);
    const signalKillResult = (): JpegSubprocessResult => ({
      exitCode: null,
      stdout: new Uint8Array(0),
      stderr: "",
      timedOut: false,
      stdoutOverflow: false,
    });
    const overflowKillResult = (): JpegSubprocessResult => ({
      exitCode: null,
      stdout: new Uint8Array(0),
      stderr: "",
      timedOut: false,
      stdoutOverflow: true,
    });

    // Signal kill during Step 2 strict check -> busy
    const strictKilled = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => signalKillResult(),
    });
    expect((await strictKilled.normalize(VALID_JPEG)).status).toBe("busy");

    // Signal kill during Step 3 reference decode -> busy
    const refKilled = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => signalKillResult(),
    });
    expect((await refKilled.normalize(noEoi)).status).toBe("busy");

    // Signal kill during Repair A jpegtran -> busy
    const tranKilled = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) =>
        req.bin === FAKE_BINS.jpegtran ? signalKillResult() : okResult(refPpm),
    });
    expect((await tranKilled.normalize(noEoi)).status).toBe("busy");

    // Signal kill during Repair B cjpeg -> busy
    const encKilled = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async (req) => {
        if (req.bin === FAKE_BINS.jpegtran) return failResult();
        if (req.bin === FAKE_BINS.djpeg && req.args.includes("1/8")) {
          return okResult(refPpm);
        }
        if (req.bin === FAKE_BINS.djpeg) return okResult(fullPpm);
        return signalKillResult();
      },
    });
    expect((await encKilled.normalize(noEoi)).status).toBe("busy");

    // Stdout overflow kill (exitCode === null AND stdoutOverflow === true) -> rejected, NOT busy
    const overflowKilled = createNativeJpegNormalizer({
      binaries: FAKE_BINS,
      runner: async () => overflowKillResult(),
    });
    expect((await overflowKilled.normalize(noEoi)).status).toBe("rejected");
  });
});
