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

const STDERR_CAP = 4 * 1024;
const FULL_PNM_CAP = 72 * 1024 * 1024;
const JPEG_HEADROOM = 4 * 1024 * 1024;
const REENCODE_QUALITIES = [92, 82, 72] as const;

const maxMemArg = (w: number, h: number) =>
  `${Math.min(256, Math.max(64, Math.ceil((w * h * 6) / (1024 * 1024)) + 16))}M`;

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
  maxActive?: number;
  maxQueue?: number;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  queueTimeoutMs?: number;
  maxOutputBytes?: number;
  binaries?: JpegBinaries;
  runner?: JpegSubprocessRunner;
}

export const detectJpegBinaries = (): JpegBinaries => ({
  djpeg: Bun.which("djpeg"),
  jpegtran: Bun.which("jpegtran"),
  cjpeg: Bun.which("cjpeg"),
});

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  opts: { discard?: boolean; drainPastCap?: boolean; onOverflow?: () => void },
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
        if (opts.drainPastCap) {
          if (!opts.discard && kept < maxBytes) {
            const slice = value.subarray(0, maxBytes - kept);
            chunks.push(slice);
            kept += slice.byteLength;
          }
          continue;
        }
        overflow = true;
        opts.onOverflow?.();
        await reader.cancel().catch(() => {});
        break;
      }
      if (!opts.discard) {
        chunks.push(value);
        kept += value.byteLength;
      }
    }
  } catch {
  } finally {
    reader.releaseLock();
  }
  if (opts.discard || chunks.length === 0)
    return { bytes: new Uint8Array(0), overflow };
  if (chunks.length === 1 && chunks[0]) return { bytes: chunks[0], overflow };
  const out = new Uint8Array(kept);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { bytes: out, overflow };
}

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
    } catch {}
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
    } catch {}
  })();

  try {
    const [, outRes, errRes, exitCode] = await Promise.all([
      writeStdin,
      readBoundedStream(proc.stdout, req.maxStdoutBytes, {
        discard: req.discardStdout === true,
        drainPastCap: false,
        onOverflow: killHard,
      }),
      readBoundedStream(proc.stderr, req.maxStderrBytes, {
        discard: false,
        drainPastCap: true,
      }),
      proc.exited,
    ]);
    return {
      exitCode: proc.signalCode ? null : exitCode,
      stdout: outRes.bytes,
      stderr: new TextDecoder("utf-8", { fatal: false }).decode(errRes.bytes),
      timedOut,
      stdoutOverflow: outRes.overflow,
    };
  } finally {
    clearTimeout(timer);
  }
}

const isTolerantOk = (r: JpegSubprocessResult) =>
  !r.timedOut && !r.stdoutOverflow && (r.exitCode === 0 || r.exitCode === 2);
const isStrictOk = (r: JpegSubprocessResult) =>
  !r.timedOut &&
  !r.stdoutOverflow &&
  r.exitCode === 0 &&
  r.stderr.trim() === "";
const isTransient = (r: JpegSubprocessResult) =>
  r.timedOut || (r.exitCode === null && !r.stdoutOverflow);

export function createNativeJpegNormalizer(
  options: NativeJpegNormalizerOptions = {},
): JpegNormalizer {
  const logger = options.logger ?? silentLogger;
  const maxActive = Math.max(1, options.maxActive ?? 2);
  const maxQueue = Math.max(0, options.maxQueue ?? 8);
  const timeoutMs = Math.max(50, options.timeoutMs ?? 5_000);
  const totalTimeoutMs = Math.max(timeoutMs, options.totalTimeoutMs ?? 15_000);
  const queueTimeoutMs = Math.max(50, options.queueTimeoutMs ?? 10_000);
  const defaultMaxOutputBytes =
    options.maxOutputBytes ?? LIMITS.attachmentBytes;
  const runner = options.runner ?? runJpegSubprocess;

  let detected: JpegBinaries | undefined = options.binaries;
  let warnedUnavailable = false;
  let active = 0;
  const queue: { grant: () => void }[] = [];

  function resolveBinaries() {
    detected ??= detectJpegBinaries();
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
        const waiter = {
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
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next.grant();
      else active--;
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
      if (!bins) return structuralJpegNormalizer.normalize(bytes);

      const info = inspectJpegStructure(bytes);
      if (!info.ok) return { status: "rejected", reason: info.reason };

      const slotResult = await withSlot(
        async (): Promise<JpegNormalizeResult> => {
          const deadline = Date.now() + totalTimeoutMs;
          const runB = (
            bin: string,
            args: readonly string[],
            stdin: Uint8Array,
            maxStdoutBytes: number,
            discardStdout = false,
          ): Promise<JpegSubprocessResult> => {
            const remaining = Math.min(timeoutMs, deadline - Date.now());
            return remaining <= 0
              ? Promise.resolve({
                  exitCode: null,
                  stdout: new Uint8Array(0),
                  stderr: "",
                  timedOut: true,
                  stdoutOverflow: false,
                })
              : runner({
                  bin,
                  args,
                  stdin,
                  maxStdoutBytes,
                  maxStderrBytes: STDERR_CAP,
                  timeoutMs: remaining,
                  discardStdout,
                });
          };
          const busyFor = (
            r: JpegSubprocessResult,
            label: string,
          ): JpegNormalizeResult => ({
            status: "busy",
            reason: r.timedOut
              ? `${label} timed out`
              : `${label} terminated by signal`,
          });

          const mem = maxMemArg(info.width, info.height);
          const cand = info.trimmed ? bytes.subarray(0, info.eoiEnd) : bytes;
          const [scaleW, scaleH] = [
            Math.ceil(info.width / 8),
            Math.ceil(info.height / 8),
          ];
          const maxScalePnm = scaleW * scaleH * 3 + 256;
          const maxJpegOut = maxOutputBytes + JPEG_HEADROOM;
          const strictArgs = [
            "-strict",
            "-scale",
            "1/8",
            "-maxscans",
            "500",
            "-maxmemory",
            mem,
            "-pnm",
          ];

          let strictFailed = false;
          if (info.goCompatible && info.hasEoi) {
            const s = await runB(
              bins.djpeg,
              strictArgs,
              cand,
              maxScalePnm,
              true,
            );
            if (isTransient(s)) return busyFor(s, "jpeg strict check");
            if (isStrictOk(s)) {
              if (cand.byteLength <= maxOutputBytes) {
                return info.trimmed
                  ? {
                      status: "repaired",
                      bytes: cand.slice(),
                      method: "trailer-trim",
                    }
                  : { status: "valid", bytes };
              }
            } else strictFailed = true;
          }

          const refRes = await runB(
            bins.djpeg,
            ["-scale", "1/8", "-maxscans", "500", "-maxmemory", mem, "-pnm"],
            cand,
            maxScalePnm,
          );
          if (isTransient(refRes)) return busyFor(refRes, "jpeg decode");
          if (!isTolerantOk(refRes))
            return { status: "rejected", reason: "jpeg could not be decoded" };
          const refPnm = parsePnm(refRes.stdout);
          if (!refPnm || refPnm.width !== scaleW || refPnm.height !== scaleH) {
            return {
              status: "rejected",
              reason: "tolerant reference decode produced invalid dimensions",
            };
          }
          const hadWarnings =
            !info.hasEoi ||
            strictFailed ||
            refRes.exitCode === 2 ||
            refRes.stderr.trim() !== "";

          const verifyRepaired = async (
            repaired: Uint8Array,
            method: "jpegtran" | "reencode",
          ): Promise<JpegNormalizeResult | string> => {
            if (!repaired.byteLength || repaired.byteLength > maxOutputBytes)
              return "repaired jpeg exceeded size limit";
            const checkRes = await runB(
              bins.djpeg,
              strictArgs,
              repaired,
              maxScalePnm,
            );
            if (isTransient(checkRes))
              return busyFor(checkRes, "strict verification");
            if (!isStrictOk(checkRes))
              return "repaired jpeg failed strict verification";
            const repPnm = parsePnm(checkRes.stdout);
            if (
              !repPnm ||
              repPnm.width !== scaleW ||
              repPnm.height !== scaleH ||
              repPnm.channels !== refPnm.channels
            ) {
              return "repaired jpeg dimensions mismatched reference";
            }
            const psnr = computePsnr(refPnm.pixels, repPnm.pixels);
            if (psnr < MIN_REPAIR_PSNR_DB)
              return `repaired jpeg PSNR too low (${psnr.toFixed(1)} dB)`;
            if (
              hadWarnings &&
              info.entropyByteLength > BLANK_GUARD_MIN_ENTROPY_BYTES
            ) {
              const blank = detectDegeneratePixels(
                repPnm.pixels,
                repPnm.channels,
              );
              if (blank.degenerate)
                return {
                  status: "rejected",
                  reason:
                    blank.reason ??
                    "repaired image decoded blank or all-filler",
                };
            }
            return { status: "repaired", bytes: repaired, method };
          };

          let lastReason = "jpeg repair failed";
          if (info.goCompatible) {
            const tran = await runB(
              bins.jpegtran,
              [
                "-copy",
                "all",
                "-optimize",
                "-maxscans",
                "500",
                "-maxmemory",
                mem,
              ],
              cand,
              maxJpegOut,
            );
            if (isTransient(tran)) return busyFor(tran, "jpeg lossless repair");
            if (isTolerantOk(tran) && tran.stdout.byteLength > 0) {
              const res = await verifyRepaired(tran.stdout, "jpegtran");
              if (typeof res !== "string") return res;
              lastReason =
                res === "repaired jpeg exceeded size limit"
                  ? "jpegtran output exceeded size limit"
                  : res;
            }
          }

          if (info.width * info.height <= MAX_FULL_RES_REENCODE_PIXELS) {
            const full = await runB(
              bins.djpeg,
              ["-maxscans", "500", "-maxmemory", mem, "-pnm"],
              cand,
              Math.min(info.width * info.height * 3 + 256, FULL_PNM_CAP),
            );
            if (isTransient(full))
              return busyFor(full, "full-resolution jpeg decode");
            const fullPnm = isTolerantOk(full) ? parsePnm(full.stdout) : null;
            if (
              fullPnm &&
              fullPnm.width === info.width &&
              fullPnm.height === info.height
            ) {
              const segs =
                info.components === 4
                  ? info.appSegments.filter((s) => s[1] === 0xe1)
                  : info.appSegments;
              for (const q of REENCODE_QUALITIES) {
                const enc = await runB(
                  bins.cjpeg,
                  ["-quality", String(q), "-optimize", "-maxmemory", mem],
                  full.stdout,
                  maxJpegOut,
                );
                if (isTransient(enc)) return busyFor(enc, "jpeg re-encode");
                if (!isTolerantOk(enc) || !enc.stdout.byteLength) {
                  lastReason = "jpeg re-encode failed";
                  break;
                }
                const withMeta = segs.length
                  ? reinjectAppSegments(enc.stdout, segs)
                  : enc.stdout;
                if (withMeta.byteLength > maxOutputBytes) {
                  lastReason = "re-encoded jpeg exceeded size limit";
                  continue;
                }
                const res = await verifyRepaired(withMeta, "reencode");
                if (typeof res !== "string") return res;
                lastReason = res;
                break;
              }
            } else lastReason = "full-resolution jpeg decode failed";
          }
          return { status: "rejected", reason: lastReason };
        },
      );

      return slotResult === "busy"
        ? { status: "busy", reason: "jpeg normalizer busy" }
        : slotResult;
    },
  };
}
