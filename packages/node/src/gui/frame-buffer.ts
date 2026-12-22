/**
 * Bounded rolling frame buffer, screen-change/settle detector, and SEC-40 fail-closed
 * per-frame security gate inside `bokybot-gui-helper`.
 *
 * SECURITY INVARIANT (SEC-40 Fail-Closed Per-Frame Gate):
 * Every single frame (direct screenshot, `wait_screen` poll tick, `preview_frame` tick):
 * 1. Checks `OverrideMonitor` (+ X11 live pointer drift when available) BEFORE capture.
 * 2. Calls `backend.windows()` BEFORE capture; fails closed if `windows()` fails or if
 *    any visible window matches `windowIsProtected(w, denyApps)`.
 * 3. Re-checks `OverrideMonitor` AND `backend.windows()` AFTER async capture (TOCTOU guard)
 *    BEFORE caching, returning, or emitting pixels.
 * 4. If blocked at any point, immediately zeroes raw pixel buffers (`png.fill(0)`), purges
 *    `RollingFrameBuffer`, and never quotes protected window titles or app names.
 */
import {
  computeFrameLumaDigest,
  diffFrameLuma,
  downscalePng,
} from "../a11y/index.ts";
import { MAX_PNG_BYTES } from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import {
  type BackendScreenshotOptions,
  type GuiBackend,
  GuiBackendError,
} from "./helper-backend.ts";
import type { OverrideMonitor } from "./override.ts";

export const MAX_BUFFERED_FRAMES = 4;
export const DEFAULT_FRAME_TTL_MS = 15_000;
export const DEFAULT_PREVIEW_MAX_WIDTH = 960;
export const DEFAULT_PREVIEW_MAX_BYTES = 262_144;
export const PREVIEW_STATIC_THRESHOLD_PCT = 0.2;
const WINDOW_LIST_CHANGED_DETAIL = "visible window list changed during capture";
const MAX_TRANSIENT_WINDOW_CHANGE_TICKS = 3;

export interface BufferedFrame {
  readonly seq: number;
  readonly capturedAt: number;
  readonly display?: string;
  readonly width: number;
  readonly height: number;
  readonly png: Uint8Array;
  readonly lumaDigest: Uint8Array | undefined;
}

/** Fixed-capacity ring buffer of guarded frames, zeroing pixels on eviction, expiry, or purge. */
export class RollingFrameBuffer {
  private readonly maxFrames: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private frames: BufferedFrame[] = [];

  constructor(
    maxFrames: number = MAX_BUFFERED_FRAMES,
    ttlMs: number = DEFAULT_FRAME_TTL_MS,
    now: () => number = Date.now,
  ) {
    this.maxFrames = Math.max(1, maxFrames);
    this.ttlMs = Math.max(1, ttlMs);
    this.now = now;
  }

  get size(): number {
    this.pruneExpired();
    return this.frames.length;
  }

  /** Zeroes and removes any frame older than `ttlMs`. */
  pruneExpired(nowMs: number = this.now()): void {
    if (this.frames.length === 0) return;
    const kept: BufferedFrame[] = [];
    for (const f of this.frames) {
      if (nowMs - f.capturedAt > this.ttlMs) {
        f.png.fill(0);
        f.lumaDigest?.fill(0);
      } else {
        kept.push(f);
      }
    }
    this.frames = kept;
  }

  push(frame: BufferedFrame): void {
    this.pruneExpired(frame.capturedAt);
    this.frames.push(frame);
    while (this.frames.length > this.maxFrames) {
      const evicted = this.frames.shift();
      evicted?.png.fill(0);
      evicted?.lumaDigest?.fill(0);
    }
  }

  latest(display?: string): BufferedFrame | undefined {
    this.pruneExpired();
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const f = this.frames[i];
      if (f === undefined) continue;
      if (display === undefined || f.display === display) return f;
    }
    return undefined;
  }

  /** Returns the latest non-expired frame with `seq <= maxSeq` matching `display`. */
  atOrBefore(maxSeq: number, display?: string): BufferedFrame | undefined {
    this.pruneExpired();
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const f = this.frames[i];
      if (f === undefined || f.seq > maxSeq) continue;
      if (display === undefined || f.display === display) return f;
    }
    return undefined;
  }

  /** Zeroes every buffered pixel and luma array and drops all references. */
  clear(): void {
    for (const f of this.frames) {
      f.png.fill(0);
      f.lumaDigest?.fill(0);
    }
    this.frames = [];
  }
}

export interface WaitScreenOptions {
  readonly mode: "change" | "settle";
  readonly display?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly thresholdPct?: number | undefined;
  readonly settleMs?: number | undefined;
  readonly baselineSeq?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface WaitScreenResult {
  readonly settled: boolean;
  readonly changed: boolean;
  readonly diffPct: number;
  readonly elapsedMs: number;
  readonly frame: BufferedFrame;
}

export interface PreviewFrameOptions {
  readonly sinceSeq?: number | undefined;
  readonly display?: string | undefined;
  readonly maxWidth?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export type PreviewFrameResult =
  | {
      readonly status: "frame";
      readonly seq: number;
      readonly width: number;
      readonly height: number;
      readonly png: Uint8Array;
    }
  | {
      readonly status: "unchanged" | "paused_protected" | "stopped_override";
      readonly seq: number;
    };

export interface FrameBufferManagerOptions {
  readonly backend: GuiBackend;
  readonly override: OverrideMonitor;
  readonly denyApps?: readonly string[];
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxFrames?: number;
  readonly frameTtlMs?: number;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export class FrameBufferManager {
  private readonly backend: GuiBackend;
  private readonly override: OverrideMonitor;
  private readonly denyApps: readonly string[];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly frameTtlMs: number;
  readonly buffer: RollingFrameBuffer;

  private nextSeq = 1;
  private lastPreviewDigest: Uint8Array | undefined;
  private pendingActionBaseline: BufferedFrame | undefined;
  private ttlTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: FrameBufferManagerOptions) {
    this.backend = options.backend;
    this.override = options.override;
    this.denyApps = options.denyApps ?? [];
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.frameTtlMs = options.frameTtlMs ?? DEFAULT_FRAME_TTL_MS;
    this.buffer = new RollingFrameBuffer(
      options.maxFrames,
      this.frameTtlMs,
      this.now,
    );
  }

  /**
   * Snapshots the latest buffered frame right before a mutating action (`mouse`, `keyboard`,
   * `a11y_act`) so concurrent live-preview ticks cannot advance the rolling buffer past the
   * pre-action frame and mask a real screen change during `wait: "change"`.
   */
  markActionBaseline(display?: string): number | undefined {
    this.clearPendingActionBaseline();
    const current = this.buffer.latest(display);
    if (current === undefined) return undefined;
    this.pendingActionBaseline = {
      ...current,
      png: current.png.slice(),
      lumaDigest: current.lumaDigest?.slice(),
    };
    return current.seq;
  }

  private clearPendingActionBaseline(): void {
    const pending = this.pendingActionBaseline;
    this.pendingActionBaseline = undefined;
    if (pending !== undefined) {
      pending.png.fill(0);
      pending.lumaDigest?.fill(0);
    }
  }

  private consumePendingActionBaseline(
    display?: string,
  ): BufferedFrame | undefined {
    const pending = this.pendingActionBaseline;
    this.pendingActionBaseline = undefined;
    if (pending === undefined) return undefined;
    if (
      this.now() - pending.capturedAt > this.frameTtlMs ||
      (display !== undefined && pending.display !== display)
    ) {
      pending.png.fill(0);
      pending.lumaDigest?.fill(0);
      return undefined;
    }
    return pending;
  }

  /** Zeroes and clears every cached frame, pending action baseline, and preview luma digest. */
  purge(): void {
    if (this.ttlTimer !== undefined) {
      clearTimeout(this.ttlTimer);
      this.ttlTimer = undefined;
    }
    this.clearPendingActionBaseline();
    this.buffer.clear();
    this.lastPreviewDigest?.fill(0);
    this.lastPreviewDigest = undefined;
  }

  private scheduleTtlPurge(): void {
    if (this.ttlTimer !== undefined) {
      clearTimeout(this.ttlTimer);
    }
    this.ttlTimer = setTimeout(() => {
      this.ttlTimer = undefined;
      this.buffer.pruneExpired();
      if (this.buffer.size === 0) {
        this.lastPreviewDigest?.fill(0);
        this.lastPreviewDigest = undefined;
      }
    }, this.frameTtlMs + 50);
    this.ttlTimer.unref?.();
  }

  /**
   * Captures a single screenshot with mandatory pre-capture AND post-capture TOCTOU
   * `OverrideMonitor` + `windowIsProtected` + visible window signature checks. Any
   * violation or mid-capture window change immediately zeroes raw pixel memory, clears
   * the rolling buffer, and fails closed.
   */
  async captureGuarded(
    display?: string,
    options?: BackendScreenshotOptions,
  ): Promise<BufferedFrame> {
    const preSignature = await this.assertSafeToCapture();

    const shot = await this.backend.screenshot(display, options);

    // Post-capture TOCTOU re-verification BEFORE caching or returning any pixel!
    let postSignature: string;
    try {
      postSignature = await this.assertSafeToCapture();
    } catch (error) {
      shot.png.fill(0);
      shot.lumaDigest?.fill(0);
      this.purge();
      throw error;
    }

    if (preSignature !== postSignature) {
      shot.png.fill(0);
      shot.lumaDigest?.fill(0);
      this.purge();
      throw new GuiBackendError(
        "gui_protected_app",
        WINDOW_LIST_CHANGED_DETAIL,
      );
    }

    if (shot.png.byteLength > MAX_PNG_BYTES) {
      shot.png.fill(0);
      shot.lumaDigest?.fill(0);
      throw new GuiBackendError("unsupported", "the capture is too large");
    }

    const seq = this.nextSeq++;
    // A backend that still had the raw RGBA computed the digest there; decoding our own
    // PNG again would only cost an inflate of every pixel (Skydive latency).
    const lumaDigest =
      shot.lumaDigest !== undefined && shot.lumaDigest.byteLength === 256
        ? shot.lumaDigest
        : computeFrameLumaDigest(shot.png);
    const frame: BufferedFrame = {
      seq,
      capturedAt: this.now(),
      ...(shot.display !== undefined ? { display: shot.display } : {}),
      width: shot.width,
      height: shot.height,
      png: shot.png,
      lumaDigest,
    };
    // Push a copy into the ring buffer so caller mutations/GC never corrupt cache,
    // while `purge()` zeroes our retained copy immediately.
    this.buffer.push({
      ...frame,
      png: shot.png.slice(),
      lumaDigest: lumaDigest?.slice(),
    });
    this.scheduleTtlPurge();
    return frame;
  }

  private async sleepAbortable(
    ms: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal === undefined) {
      await this.sleep(ms);
      return;
    }
    if (signal.aborted) {
      throw new GuiBackendError("unsupported", "wait_screen aborted");
    }
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(new GuiBackendError("unsupported", "wait_screen aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.sleep(ms), abortPromise]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  /**
   * Waits for visual change (`mode: "change"`) or UI stabilization (`mode: "settle"`)
   * using 16×16 luma frame diffs, enforcing the SEC-40 gate on every poll tick.
   */
  async waitScreen(options: WaitScreenOptions): Promise<WaitScreenResult> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw new GuiBackendError("unsupported", "wait_screen aborted");
    }
    const startMs = this.now();
    const timeoutMs = clamp(options.timeoutMs ?? 3_000, 100, 15_000);
    const pollMs = clamp(options.pollMs ?? 80, 40, 500);
    const thresholdPct = clamp(
      options.thresholdPct ?? (options.mode === "change" ? 1.0 : 0.5),
      0.1,
      50,
    );
    const settleMs = clamp(options.settleMs ?? 300, 100, 2_000);
    const deadline = startMs + timeoutMs;

    // Capture baseline sequence synchronously at wait start BEFORE any await so
    // concurrent preview ticks cannot advance the baseline and mask a real screen change.
    const baselineFromBuffer =
      options.baselineSeq !== undefined
        ? this.buffer.atOrBefore(options.baselineSeq, options.display)
        : undefined;
    const pendingBase =
      options.mode === "change" && options.baselineSeq === undefined
        ? this.consumePendingActionBaseline(options.display)
        : undefined;
    const latestCached =
      baselineFromBuffer ?? pendingBase ?? this.buffer.latest(options.display);

    // Clone cached frames so ring-buffer eviction or transient purge() cannot zero
    // our local baseline luma digest mid-wait.
    const baseline: BufferedFrame =
      latestCached !== undefined
        ? latestCached === pendingBase
          ? latestCached
          : {
              ...latestCached,
              png: latestCached.png.slice(),
              lumaDigest: latestCached.lumaDigest?.slice(),
            }
        : await this.captureGuarded(options.display);

    if (signal?.aborted) {
      baseline.png.fill(0);
      baseline.lumaDigest?.fill(0);
      throw new GuiBackendError("unsupported", "wait_screen aborted");
    }

    let latest = baseline;
    let prevDigest = baseline.lumaDigest;
    let changed = false;
    let lastDiffPct = 0;
    let stableSince = this.now();
    let consecutiveWindowChangeTicks = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          throw new GuiBackendError("unsupported", "wait_screen aborted");
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          if (latest !== baseline) {
            baseline.png.fill(0);
            baseline.lumaDigest?.fill(0);
          }
          return {
            settled: false,
            changed,
            diffPct: lastDiffPct,
            elapsedMs: Math.max(0, this.now() - startMs),
            frame: latest,
          };
        }
        await this.sleepAbortable(Math.min(pollMs, remaining), signal);
        if (signal?.aborted) {
          throw new GuiBackendError("unsupported", "wait_screen aborted");
        }

        let next: BufferedFrame;
        try {
          next = await this.captureGuarded(options.display);
          consecutiveWindowChangeTicks = 0;
        } catch (error) {
          // Allow up to 3 consecutive harmless mid-capture window-transition ticks
          // (resetting `stableSince` and retrying), while still aborting IMMEDIATELY
          // on any real protected window, override, kill switch, or missing window list.
          if (
            error instanceof GuiBackendError &&
            error.code === "gui_protected_app" &&
            error.detail === WINDOW_LIST_CHANGED_DETAIL &&
            consecutiveWindowChangeTicks < MAX_TRANSIENT_WINDOW_CHANGE_TICKS
          ) {
            consecutiveWindowChangeTicks += 1;
            stableSince = this.now();
            continue;
          }
          throw error;
        }

        const baseDiff =
          diffFrameLuma(baseline.lumaDigest, next.lumaDigest) ?? 0;
        const stepDiff = diffFrameLuma(prevDigest, next.lumaDigest) ?? 0;
        if (latest !== baseline) {
          latest.png.fill(0);
          latest.lumaDigest?.fill(0);
        }
        latest = next;
        prevDigest = next.lumaDigest;

        if (baseDiff >= thresholdPct) {
          changed = true;
        }

        if (options.mode === "change") {
          lastDiffPct = baseDiff;
          if (changed) {
            baseline.png.fill(0);
            baseline.lumaDigest?.fill(0);
            return {
              settled: false,
              changed: true,
              diffPct: baseDiff,
              elapsedMs: Math.max(0, this.now() - startMs),
              frame: latest,
            };
          }
        } else {
          // mode === "settle"
          lastDiffPct = stepDiff;
          const now = this.now();
          if (stepDiff >= thresholdPct) {
            stableSince = now;
          } else if (now - stableSince >= settleMs) {
            if (latest !== baseline) {
              baseline.png.fill(0);
              baseline.lumaDigest?.fill(0);
            }
            return {
              settled: true,
              changed,
              diffPct: baseDiff,
              elapsedMs: Math.max(0, now - startMs),
              frame: latest,
            };
          }
        }
      }
    } catch (error) {
      baseline.png.fill(0);
      baseline.lumaDigest?.fill(0);
      if (latest !== baseline) {
        latest.png.fill(0);
        latest.lumaDigest?.fill(0);
      }
      throw error;
    }
  }

  /**
   * Produces one bounded, guarded preview frame (or a pixel-free status event on
   * static screen, protected window, or physical override).
   */
  async previewFrame(
    options: PreviewFrameOptions = {},
  ): Promise<PreviewFrameResult> {
    const maxWidth = clamp(
      options.maxWidth ?? DEFAULT_PREVIEW_MAX_WIDTH,
      240,
      1280,
    );
    const maxBytes = clamp(
      options.maxBytes ?? DEFAULT_PREVIEW_MAX_BYTES,
      16_384,
      393_216,
    );

    let frame: BufferedFrame;
    try {
      // Live preview ticks MUST NEVER open an interactive portal consent dialog.
      frame = await this.captureGuarded(options.display, {
        nonInteractive: true,
      });
    } catch (error) {
      if (error instanceof GuiBackendError) {
        if (error.code === "kill_switch" || error.code === "user_intervened") {
          this.purge();
          return { status: "stopped_override", seq: this.nextSeq++ };
        }
        if (
          error.code === "gui_protected_app" ||
          error.code === "no_window_list"
        ) {
          this.purge();
          return { status: "paused_protected", seq: this.nextSeq++ };
        }
      }
      throw error;
    }

    // Static-frame suppression: emit zero WS frames when screen hasn't changed.
    if (
      options.sinceSeq !== undefined &&
      this.lastPreviewDigest !== undefined &&
      frame.lumaDigest !== undefined
    ) {
      const diff = diffFrameLuma(this.lastPreviewDigest, frame.lumaDigest);
      if (diff !== undefined && diff < PREVIEW_STATIC_THRESHOLD_PCT) {
        frame.png.fill(0);
        return { status: "unchanged", seq: frame.seq };
      }
    }

    let width = frame.width;
    let height = frame.height;
    let png = frame.png;

    if (width > maxWidth) {
      const targetH = Math.max(1, Math.round((height * maxWidth) / width));
      const scaled = downscalePng(png, maxWidth, targetH, {
        level: 2,
        rgb: true,
      });
      if (scaled.ok) {
        png = scaled.png;
        width = scaled.width;
        height = scaled.height;
      }
    }

    // Step down further if PNG still exceeds the bounded preview byte cap.
    let attempts = 0;
    while (png.byteLength > maxBytes && width > 240 && attempts < 3) {
      attempts += 1;
      const nextW = Math.max(240, Math.floor(width * 0.7));
      const nextH = Math.max(1, Math.round((height * nextW) / width));
      const scaled = downscalePng(png, nextW, nextH, { level: 5, rgb: true });
      if (!scaled.ok) break;
      png = scaled.png;
      width = scaled.width;
      height = scaled.height;
    }

    if (png.byteLength > maxBytes) {
      png.fill(0);
      throw new GuiBackendError("unsupported", "preview frame exceeds cap");
    }

    this.lastPreviewDigest = frame.lumaDigest?.slice();
    return {
      status: "frame",
      seq: frame.seq,
      width,
      height,
      png,
    };
  }

  private async assertSafeToCapture(): Promise<string> {
    const ov = this.override.check();
    if (!ov.ok) {
      this.purge();
      throw new GuiBackendError(ov.code, "override active");
    }
    if (this.backend.pointerPosition !== undefined) {
      const live = await this.backend.pointerPosition();
      const drift = this.override.checkPointerDrift(live.x, live.y);
      if (!drift.ok) {
        this.purge();
        throw new GuiBackendError("user_intervened", "pointer drift detected");
      }
    }
    let listed: Awaited<ReturnType<GuiBackend["windows"]>>;
    try {
      listed = await this.backend.windows();
    } catch (error) {
      this.purge();
      if (error instanceof GuiBackendError) throw error;
      throw new GuiBackendError("no_window_list", "window list unavailable");
    }
    const visible = listed.windows.filter((w) => !w.minimized);
    if (visible.some((w) => windowIsProtected(w, this.denyApps))) {
      this.purge();
      throw new GuiBackendError(
        "gui_protected_app",
        "protected window on screen",
      );
    }
    // Compare window IDs, app, focus, geometry, and protected status — NOT volatile
    // `title` strings — so a media playback timer or changing tab title does not falsely
    // discard safe frames. Protected-title checks still run above via `windowIsProtected`.
    return visible
      .map((w) => {
        const prot = windowIsProtected(w, this.denyApps) ? "1" : "0";
        return `${w.id}\0${w.app}\0${w.focused ? "1" : "0"}\0${w.x},${w.y},${w.width},${w.height}\0${prot}`;
      })
      .join("\n");
  }
}
