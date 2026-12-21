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
import { type GuiBackend, GuiBackendError } from "./helper-backend.ts";
import type { OverrideMonitor } from "./override.ts";

export const MAX_BUFFERED_FRAMES = 4;
export const DEFAULT_PREVIEW_MAX_WIDTH = 960;
export const DEFAULT_PREVIEW_MAX_BYTES = 262_144;
export const PREVIEW_STATIC_THRESHOLD_PCT = 0.2;

export interface BufferedFrame {
  readonly seq: number;
  readonly capturedAt: number;
  readonly display?: string;
  readonly width: number;
  readonly height: number;
  readonly png: Uint8Array;
  readonly lumaDigest: Uint8Array | undefined;
}

/** Fixed-capacity ring buffer of guarded frames, zeroing pixels on eviction or purge. */
export class RollingFrameBuffer {
  private readonly maxFrames: number;
  private frames: BufferedFrame[] = [];

  constructor(maxFrames: number = MAX_BUFFERED_FRAMES) {
    this.maxFrames = Math.max(1, maxFrames);
  }

  get size(): number {
    return this.frames.length;
  }

  push(frame: BufferedFrame): void {
    this.frames.push(frame);
    while (this.frames.length > this.maxFrames) {
      const evicted = this.frames.shift();
      evicted?.png.fill(0);
      evicted?.lumaDigest?.fill(0);
    }
  }

  latest(display?: string): BufferedFrame | undefined {
    for (let i = this.frames.length - 1; i >= 0; i -= 1) {
      const f = this.frames[i];
      if (f === undefined) continue;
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
  readonly buffer: RollingFrameBuffer;

  private nextSeq = 1;
  private lastPreviewDigest: Uint8Array | undefined;

  constructor(options: FrameBufferManagerOptions) {
    this.backend = options.backend;
    this.override = options.override;
    this.denyApps = options.denyApps ?? [];
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.buffer = new RollingFrameBuffer(options.maxFrames);
  }

  /** Zeroes and clears every cached frame and preview luma digest. */
  purge(): void {
    this.buffer.clear();
    this.lastPreviewDigest?.fill(0);
    this.lastPreviewDigest = undefined;
  }

  /**
   * Captures a single screenshot with mandatory pre-capture AND post-capture TOCTOU
   * `OverrideMonitor` + `windowIsProtected` checks. Any violation immediately zeroes
   * raw pixel memory, clears the rolling buffer, and fails closed.
   */
  async captureGuarded(display?: string): Promise<BufferedFrame> {
    await this.assertSafeToCapture();

    const shot = await this.backend.screenshot(display);

    // Post-capture TOCTOU re-verification BEFORE caching or returning any pixel!
    try {
      await this.assertSafeToCapture();
    } catch (error) {
      shot.png.fill(0);
      this.purge();
      throw error;
    }

    if (shot.png.byteLength > MAX_PNG_BYTES) {
      shot.png.fill(0);
      throw new GuiBackendError("unsupported", "the capture is too large");
    }

    const seq = this.nextSeq++;
    const lumaDigest = computeFrameLumaDigest(shot.png);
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
    return frame;
  }

  /**
   * Waits for visual change (`mode: "change"`) or UI stabilization (`mode: "settle"`)
   * using 16×16 luma frame diffs, enforcing the SEC-40 gate on every poll tick.
   */
  async waitScreen(options: WaitScreenOptions): Promise<WaitScreenResult> {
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

    const cachedBase = this.buffer.latest(options.display);
    const baseline =
      cachedBase !== undefined
        ? cachedBase
        : await this.captureGuarded(options.display);

    let latest = baseline;
    let prevDigest = baseline.lumaDigest;
    let changed = false;
    let lastDiffPct = 0;
    let stableSince = this.now();

    while (true) {
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        return {
          settled: false,
          changed,
          diffPct: lastDiffPct,
          elapsedMs: Math.max(0, this.now() - startMs),
          frame: latest,
        };
      }
      await this.sleep(Math.min(pollMs, remaining));
      const next = await this.captureGuarded(options.display);
      latest = next;

      const baseDiff = diffFrameLuma(baseline.lumaDigest, next.lumaDigest) ?? 0;
      const stepDiff = diffFrameLuma(prevDigest, next.lumaDigest) ?? 0;
      prevDigest = next.lumaDigest;

      if (baseDiff >= thresholdPct) {
        changed = true;
      }

      if (options.mode === "change") {
        lastDiffPct = baseDiff;
        if (changed) {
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
      frame = await this.captureGuarded(options.display);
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
        level: 3,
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

  private async assertSafeToCapture(): Promise<void> {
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
  }
}
