/**
 * Native `libjpeg-turbo-utils` (`djpeg`, `jpegtran`, `cjpeg`) JPEG strict validator and
 * lossless/tolerant auto-repair runner.
 *
 * Security & resource hardening:
 * - Pure-TS structural pre-check (`inspectJpegStructure`) runs first; >64 MP decompression
 *   bombs, non-JPEGs, and empty scans are rejected before any subprocess is spawned.
 * - Dedicated concurrency semaphore (default 2 active / 8 queued) returns `busy` under load.
 * - Constant argv arrays, minimal sanitized `env`, stdin/stdout pipes only (no temp files).
 * - Hard per-subprocess timeout (default 5s, SIGKILL) and bounded streaming stdout/stderr caps.
 * - Every repaired JPEG must pass `djpeg -strict` (exit 0, empty stderr), dimension match,
 *   PSNR >= 28 dB against the tolerant reference decode, and the non-blank/non-filler gate.
 */
import { LIMITS } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";
import {
  BLANK_GUARD_MIN_ENTROPY_BYTES,
  computePsnr,
  detectDegeneratePixels,
  inspectJpegStructure,
  type JpegNormalizeOptions,
  type JpegNormalizeResult,
  type JpegNormalizer,
  MAX_FULL_RES_REENCODE_PIXELS,
  MIN_REPAIR_PSNR_DB,
  parsePnm,
  reinjectAppSegments,
  structuralJpegNormalizer,
} from "./jpeg.ts";

const DEFAULT_MAX_ACTIVE = 2;
const DEFAULT_MAX_QUEUE = 8;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 15_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;
const MIN_LIBJPEG_MAXMEMORY_MB = 64;
const MAX_LIBJPEG_MAXMEMORY_MB = 256;

function computeMaxMemoryArg(width: number, height: number): string {
  // Progressive decoding and jpegtran buffer all DCT coefficients (~2 bytes * 3 comps/pixel).
  const neededMb = Math.ceil((width * height * 6) / (1024 * 1024)) + 16;
  const clamped = Math.min(
    MAX_LIBJPEG_MAXMEMORY_MB,
    Math.max(MIN_LIBJPEG_MAXMEMORY_MB, neededMb),
  );
  return `${clamped}M`;
}
const STDERR_CAP_BYTES = 4 * 1024;
const FULL_PNM_HARD_CAP_BYTES = 72 * 1024 * 1024;
const JPEG_STDOUT_HEADROOM_BYTES = 4 * 1024 * 1024;
const REENCODE_QUALITIES = [92, 82, 72] as const;

export interface JpegBinaries {
  djpeg: string | null;
  jpegtran: string | null;
  cjpeg: string | null;
}

export interface JpegSubprocessRequest {
  bin: string;
  args: readonly string[];
  stdin: Uint8Array;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  timeoutMs: number;
  /** When true, count and enforce `maxStdoutBytes` without retaining stdout bytes. */
  discardStdout?: boolean;
}

export interface JpegSubprocessResult {
  exitCode: number | null;
  stdout: Uint8Array;
  stderr: string;
  timedOut: boolean;
  stdoutOverflow: boolean;
}

export type JpegSubprocessRunner = (
  req: JpegSubprocessRequest,
) => Promise<JpegSubprocessResult>;

export interface NativeJpegNormalizerOptions {
  logger?: Logger;
  /** Maximum concurrent active JPEG subprocess pipelines. Default 2. */
  maxActive?: number;
  /** Maximum queued normalization requests waiting for a slot. Default 8. */
  maxQueue?: number;
  /** Hard per-subprocess wall-clock timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /** Hard overall wall-clock budget per normalize() call in milliseconds. Default 15000. */
  totalTimeoutMs?: number;
  /** Max time a request may wait in the concurrency queue before returning busy. Default 10000. */
  queueTimeoutMs?: number;
  /** Maximum accepted output JPEG size in bytes. Default `LIMITS.attachmentBytes`. */
  maxOutputBytes?: number;
  /** Override binary discovery (useful for deterministic unit tests). */
  binaries?: JpegBinaries;
  /** Override subprocess execution (useful for deterministic unit tests). */
  runner?: JpegSubprocessRunner;
}

/** Lazily locates `libjpeg-turbo-utils` binaries on `$PATH`. */
export function detectJpegBinaries(): JpegBinaries {
  return {
    djpeg: Bun.which("djpeg"),
    jpegtran: Bun.which("jpegtran"),
    cjpeg: Bun.which("cjpeg"),
  };
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options: {
    discard?: boolean;
    drainPastCap?: boolean;
    onOverflow?: () => void;
  },
): Promise<{ bytes: Uint8Array; overflow: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let kept = 0;
  let overflow = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        if (options.drainPastCap) {
          if (!options.discard && kept < maxBytes) {
            const slice = value.subarray(0, maxBytes - kept);
            chunks.push(slice);
            kept += slice.byteLength;
          }
          continue;
        }
        overflow = true;
        options.onOverflow?.();
        await reader.cancel().catch(() => {});
        break;
      }
      if (!options.discard) {
        chunks.push(value);
        kept += value.byteLength;
      }
    }
  } catch {
    // Subprocess kill/close may abort an in-flight read; caller inspects exitCode/flags.
  } finally {
    reader.releaseLock();
  }
  if (options.discard || chunks.length === 0) {
    return { bytes: new Uint8Array(0), overflow };
  }
  if (chunks.length === 1 && chunks[0]) {
    return { bytes: chunks[0], overflow };
  }
  const out = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, overflow };
}

/**
 * Runs a single `libjpeg-turbo-utils` binary over stdin/stdout pipes with strict timeout,
 * bounded stdout/stderr streaming, constant argv array, and minimal sanitized `env`.
 */
export async function runJpegSubprocess(
  req: JpegSubprocessRequest,
): Promise<JpegSubprocessResult> {
  const proc = Bun.spawn([req.bin, ...req.args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });

  let timedOut = false;
  let killed = false;
  const killHard = () => {
    if (killed) return;
    killed = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process may already have exited.
    }
  };

  const timer = setTimeout(() => {
    if (killed) return;
    timedOut = true;
    killHard();
  }, req.timeoutMs);

  const writeStdin = (async () => {
    try {
      await proc.stdin.write(req.stdin);
      await proc.stdin.end();
    } catch {
      // Child may exit early and close stdin (EPIPE) before consuming all input;
      // handled cleanly via exitCode/stderr without throwing unhandled errors.
    }
  })();

  const stdoutPromise = readBoundedStream(proc.stdout, req.maxStdoutBytes, {
    discard: req.discardStdout === true,
    drainPastCap: false,
    onOverflow: killHard,
  });
  const stderrPromise = readBoundedStream(proc.stderr, req.maxStderrBytes, {
    discard: false,
    drainPastCap: true,
  });

  try {
    const [, stdoutRes, stderrRes, exitCode] = await Promise.all([
      writeStdin,
      stdoutPromise,
      stderrPromise,
      proc.exited,
    ]);
    return {
      exitCode: proc.signalCode ? null : exitCode,
      stdout: stdoutRes.bytes,
      stderr: new TextDecoder("utf-8", { fatal: false }).decode(
        stderrRes.bytes,
      ),
      timedOut,
      stdoutOverflow: stdoutRes.overflow,
    };
  } finally {
    clearTimeout(timer);
  }
}

function isTolerantOk(res: JpegSubprocessResult): boolean {
  return (
    !res.timedOut &&
    !res.stdoutOverflow &&
    (res.exitCode === 0 || res.exitCode === 2)
  );
}

function isStrictOk(res: JpegSubprocessResult): boolean {
  return (
    !res.timedOut &&
    !res.stdoutOverflow &&
    res.exitCode === 0 &&
    res.stderr.trim() === ""
  );
}

/**
 * Transient subprocess termination: either hit our wall-clock timeout or was killed by an
 * external signal (e.g. host OOM SIGKILL, `exitCode === null` without `stdoutOverflow`).
 * Classified as `"busy"` so transient host pressure never poisons the cache as `"rejected"`.
 */
function isTransientSubprocessFailure(res: JpegSubprocessResult): boolean {
  return res.timedOut || (res.exitCode === null && !res.stdoutOverflow);
}

/**
 * Creates a hardened Hub JPEG normalizer backed by `libjpeg-turbo-utils` (`djpeg`, `jpegtran`,
 * `cjpeg`). Lazily detects binaries on first use; if missing on a non-container host, logs a
 * single `jpeg.repair_unavailable` warning and falls back to `structuralJpegNormalizer`.
 */
export function createNativeJpegNormalizer(
  options: NativeJpegNormalizerOptions = {},
): JpegNormalizer {
  const logger = options.logger ?? silentLogger;
  const maxActive = Math.max(1, options.maxActive ?? DEFAULT_MAX_ACTIVE);
  const maxQueue = Math.max(0, options.maxQueue ?? DEFAULT_MAX_QUEUE);
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const totalTimeoutMs = Math.max(
    timeoutMs,
    options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const queueTimeoutMs = Math.max(
    50,
    options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS,
  );
  const defaultMaxOutputBytes =
    options.maxOutputBytes ?? LIMITS.attachmentBytes;
  const runner = options.runner ?? runJpegSubprocess;

  let detected: JpegBinaries | undefined = options.binaries;
  let warnedUnavailable = false;
  let active = 0;
  interface QueuedWaiter {
    grant: () => void;
  }
  const queue: QueuedWaiter[] = [];

  function resolveBinaries(): {
    djpeg: string;
    jpegtran: string;
    cjpeg: string;
  } | null {
    if (detected === undefined) {
      detected = detectJpegBinaries();
    }
    if (!detected.djpeg || !detected.jpegtran || !detected.cjpeg) {
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        logger.warn("jpeg.repair_unavailable", {
          djpeg: Boolean(detected.djpeg),
          jpegtran: Boolean(detected.jpegtran),
          cjpeg: Boolean(detected.cjpeg),
        });
      }
      return null;
    }
    return {
      djpeg: detected.djpeg,
      jpegtran: detected.jpegtran,
      cjpeg: detected.cjpeg,
    };
  }

  async function withSlot<T>(fn: () => Promise<T>): Promise<T | "busy"> {
    if (active >= maxActive) {
      if (queue.length >= maxQueue) return "busy";
      const granted = await new Promise<boolean>((resolve) => {
        let done = false;
        const waiter: QueuedWaiter = {
          grant: () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(true);
          },
        };
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          const idx = queue.indexOf(waiter);
          if (idx !== -1) queue.splice(idx, 1);
          resolve(false);
        }, queueTimeoutMs);
        queue.push(waiter);
      });
      if (!granted) return "busy";
      // Direct slot handoff: `active` stayed incremented for us.
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) {
        // Transfer slot directly without dropping `active` to avoid microtask oversubscription.
        next.grant();
      } else {
        active--;
      }
    }
  }

  return {
    async normalize(
      bytes: Uint8Array,
      callOptions?: JpegNormalizeOptions,
    ): Promise<JpegNormalizeResult> {
      const maxOutputBytes =
        callOptions?.maxOutputBytes ?? defaultMaxOutputBytes;
      const bins = resolveBinaries();
      if (!bins) {
        return structuralJpegNormalizer.normalize(bytes);
      }

      // Step 1: Pure-TS structural pre-check before taking a slot or spawning anything.
      const info = inspectJpegStructure(bytes);
      if (!info.ok) {
        return { status: "rejected", reason: info.reason };
      }

      const slotResult = await withSlot(
        async (): Promise<JpegNormalizeResult> => {
          const deadline = Date.now() + totalTimeoutMs;
          const runBounded = async (
            req: Omit<JpegSubprocessRequest, "timeoutMs">,
          ): Promise<JpegSubprocessResult> => {
            const remaining = Math.min(timeoutMs, deadline - Date.now());
            if (remaining <= 0) {
              return {
                exitCode: null,
                stdout: new Uint8Array(0),
                stderr: "",
                timedOut: true,
                stdoutOverflow: false,
              };
            }
            return await runner({ ...req, timeoutMs: remaining });
          };
          const maxMemoryArg = computeMaxMemoryArg(info.width, info.height);
          const candidate = info.trimmed
            ? bytes.subarray(0, info.eoiEnd)
            : bytes;
          const scaleW = Math.ceil(info.width / 8);
          const scaleH = Math.ceil(info.height / 8);
          const maxScalePnmBytes = scaleW * scaleH * 3 + 256;
          const maxJpegStdoutBytes =
            maxOutputBytes + JPEG_STDOUT_HEADROOM_BYTES;

          // Step 2: Strict Fast Path for Go-compatible EOI-terminated JPEGs.
          let strictFailed = false;
          if (info.goCompatible && info.hasEoi) {
            const strictRes = await runBounded({
              bin: bins.djpeg,
              args: [
                "-strict",
                "-scale",
                "1/8",
                "-maxscans",
                "500",
                "-maxmemory",
                maxMemoryArg,
                "-pnm",
              ],
              stdin: candidate,
              maxStdoutBytes: maxScalePnmBytes,
              maxStderrBytes: STDERR_CAP_BYTES,
              discardStdout: true,
            });
            if (isTransientSubprocessFailure(strictRes)) {
              return {
                status: "busy",
                reason: strictRes.timedOut
                  ? "jpeg strict check timed out"
                  : "jpeg strict check terminated by signal",
              };
            }
            if (isStrictOk(strictRes)) {
              if (candidate.byteLength <= maxOutputBytes) {
                return info.trimmed
                  ? {
                      status: "repaired",
                      bytes: candidate.slice(),
                      method: "trailer-trim",
                    }
                  : { status: "valid", bytes };
              }
            } else {
              strictFailed = true;
            }
          }

          // Step 3: Tolerant reference 1/8-scale decode for PSNR + dimension verification.
          const refRes = await runBounded({
            bin: bins.djpeg,
            args: [
              "-scale",
              "1/8",
              "-maxscans",
              "500",
              "-maxmemory",
              maxMemoryArg,
              "-pnm",
            ],
            stdin: candidate,
            maxStdoutBytes: maxScalePnmBytes,
            maxStderrBytes: STDERR_CAP_BYTES,
          });
          if (isTransientSubprocessFailure(refRes)) {
            return {
              status: "busy",
              reason: refRes.timedOut
                ? "jpeg decode timed out"
                : "jpeg decode terminated by signal",
            };
          }
          if (!isTolerantOk(refRes)) {
            return {
              status: "rejected",
              reason: "jpeg could not be decoded",
            };
          }
          const refPnm = parsePnm(refRes.stdout);
          if (!refPnm || refPnm.width !== scaleW || refPnm.height !== scaleH) {
            return {
              status: "rejected",
              reason: "tolerant reference decode produced invalid dimensions",
            };
          }

          const inputHadWarnings =
            !info.hasEoi ||
            strictFailed ||
            refRes.exitCode === 2 ||
            refRes.stderr.trim() !== "";

          // Step 4 helper: strict verification + PSNR >= 28 dB + non-blank/non-filler gate.
          const verifyRepaired = async (
            repaired: Uint8Array,
          ): Promise<
            | { ok: true }
            | {
                ok: false;
                reason: string;
                blank?: boolean;
                busy?: boolean;
              }
          > => {
            if (
              repaired.byteLength === 0 ||
              repaired.byteLength > maxOutputBytes
            ) {
              return { ok: false, reason: "repaired jpeg exceeded size limit" };
            }
            const checkRes = await runBounded({
              bin: bins.djpeg,
              args: [
                "-strict",
                "-scale",
                "1/8",
                "-maxscans",
                "500",
                "-maxmemory",
                maxMemoryArg,
                "-pnm",
              ],
              stdin: repaired,
              maxStdoutBytes: maxScalePnmBytes,
              maxStderrBytes: STDERR_CAP_BYTES,
            });
            if (isTransientSubprocessFailure(checkRes)) {
              return {
                ok: false,
                reason: checkRes.timedOut
                  ? "strict verification timed out"
                  : "strict verification terminated by signal",
                busy: true,
              };
            }
            if (!isStrictOk(checkRes)) {
              return {
                ok: false,
                reason: "repaired jpeg failed strict verification",
              };
            }
            const repPnm = parsePnm(checkRes.stdout);
            if (
              !repPnm ||
              repPnm.width !== scaleW ||
              repPnm.height !== scaleH ||
              repPnm.channels !== refPnm.channels
            ) {
              return {
                ok: false,
                reason: "repaired jpeg dimensions mismatched reference",
              };
            }
            const psnr = computePsnr(refPnm.pixels, repPnm.pixels);
            if (psnr < MIN_REPAIR_PSNR_DB) {
              return {
                ok: false,
                reason: `repaired jpeg PSNR too low (${psnr.toFixed(1)} dB)`,
              };
            }
            if (
              inputHadWarnings &&
              info.entropyByteLength > BLANK_GUARD_MIN_ENTROPY_BYTES
            ) {
              const blankCheck = detectDegeneratePixels(
                repPnm.pixels,
                repPnm.channels,
              );
              if (blankCheck.degenerate) {
                return {
                  ok: false,
                  reason:
                    blankCheck.reason ??
                    "repaired image decoded blank or all-filler",
                  blank: true,
                };
              }
            }
            return { ok: true };
          };

          let lastReason = "jpeg repair failed";

          // Repair A: lossless DCT-preserving repair via `jpegtran`.
          if (info.goCompatible) {
            const tranRes = await runBounded({
              bin: bins.jpegtran,
              args: [
                "-copy",
                "all",
                "-optimize",
                "-maxscans",
                "500",
                "-maxmemory",
                maxMemoryArg,
              ],
              stdin: candidate,
              maxStdoutBytes: maxJpegStdoutBytes,
              maxStderrBytes: STDERR_CAP_BYTES,
            });
            if (isTransientSubprocessFailure(tranRes)) {
              return {
                status: "busy",
                reason: tranRes.timedOut
                  ? "jpeg lossless repair timed out"
                  : "jpeg lossless repair terminated by signal",
              };
            }
            if (isTolerantOk(tranRes) && tranRes.stdout.byteLength > 0) {
              if (tranRes.stdout.byteLength <= maxOutputBytes) {
                const verified = await verifyRepaired(tranRes.stdout);
                if (verified.ok) {
                  return {
                    status: "repaired",
                    bytes: tranRes.stdout,
                    method: "jpegtran",
                  };
                }
                if (verified.busy) {
                  return { status: "busy", reason: verified.reason };
                }
                if (verified.blank) {
                  return { status: "rejected", reason: verified.reason };
                }
                lastReason = verified.reason;
              } else {
                lastReason = "jpegtran output exceeded size limit";
              }
            }
          }

          // Repair B: tolerant full-resolution decode (`djpeg`) -> baseline re-encode (`cjpeg`)
          // with APP1 EXIF (& APP2 ICC for non-CMYK) segment re-injection.
          // Default `djpeg -pnm` natively converts 4-component CMYK/YCCK to 24-bit P6 RGB PPM,
          // so CMYK JPEGs (including those lacking Adobe APP14) are repaired to clean RGB JPEGs.
          // Skip >24 MP images to cap full-res PNM RAM usage.
          if (info.width * info.height <= MAX_FULL_RES_REENCODE_PIXELS) {
            const maxFullPnmBytes = Math.min(
              info.width * info.height * 3 + 256,
              FULL_PNM_HARD_CAP_BYTES,
            );
            const fullRes = await runBounded({
              bin: bins.djpeg,
              args: ["-maxscans", "500", "-maxmemory", maxMemoryArg, "-pnm"],
              stdin: candidate,
              maxStdoutBytes: maxFullPnmBytes,
              maxStderrBytes: STDERR_CAP_BYTES,
            });
            if (isTransientSubprocessFailure(fullRes)) {
              return {
                status: "busy",
                reason: fullRes.timedOut
                  ? "full-resolution jpeg decode timed out"
                  : "full-resolution jpeg decode terminated by signal",
              };
            }
            const fullPnm = isTolerantOk(fullRes)
              ? parsePnm(fullRes.stdout)
              : null;
            if (
              fullPnm &&
              fullPnm.width === info.width &&
              fullPnm.height === info.height
            ) {
              // When converting 4-component CMYK to RGB, keep EXIF (APP1) but drop CMYK ICC (APP2).
              const segmentsToInject =
                info.components === 4
                  ? info.appSegments.filter((s) => s[1] === 0xe1)
                  : info.appSegments;
              for (const quality of REENCODE_QUALITIES) {
                const encRes = await runBounded({
                  bin: bins.cjpeg,
                  args: [
                    "-quality",
                    String(quality),
                    "-optimize",
                    "-maxmemory",
                    maxMemoryArg,
                  ],
                  stdin: fullRes.stdout,
                  maxStdoutBytes: maxJpegStdoutBytes,
                  maxStderrBytes: STDERR_CAP_BYTES,
                });
                if (isTransientSubprocessFailure(encRes)) {
                  return {
                    status: "busy",
                    reason: encRes.timedOut
                      ? "jpeg re-encode timed out"
                      : "jpeg re-encode terminated by signal",
                  };
                }
                if (!isTolerantOk(encRes) || encRes.stdout.byteLength === 0) {
                  lastReason = "jpeg re-encode failed";
                  break;
                }
                const withMeta =
                  segmentsToInject.length > 0
                    ? reinjectAppSegments(encRes.stdout, segmentsToInject)
                    : encRes.stdout;
                if (withMeta.byteLength > maxOutputBytes) {
                  lastReason = "re-encoded jpeg exceeded size limit";
                  continue;
                }
                const verified = await verifyRepaired(withMeta);
                if (verified.ok) {
                  return {
                    status: "repaired",
                    bytes: withMeta,
                    method: "reencode",
                  };
                }
                if (verified.busy) {
                  return { status: "busy", reason: verified.reason };
                }
                if (verified.blank) {
                  return { status: "rejected", reason: verified.reason };
                }
                lastReason = verified.reason;
                // Lower quality cannot fix a strict-decode or PSNR failure; stop immediately.
                break;
              }
            } else {
              lastReason = "full-resolution jpeg decode failed";
            }
          }

          return { status: "rejected", reason: lastReason };
        },
      );

      if (slotResult === "busy") {
        return { status: "busy", reason: "jpeg normalizer busy" };
      }
      return slotResult;
    },
  };
}
