/**
 * Physical override & emergency kill-switch monitor for host GUI control (S-05 §6.7).
 *
 * Closes three physical-safety gaps when a model drives the user's own session:
 *
 * 1. **Pointer drift yield (`user_intervened`):** after the helper moves the pointer on
 *    X11, if the physical cursor moves more than 24 px within 30 s, the user took the
 *    mouse back and automation yields immediately. (Wayland portals expose no physical
 *    cursor query API, so Wayland relies on `Session.Closed` and `--panic` below.)
 * 2. **X11 double-Escape kill switch (`kill_switch`):** two Escape key events within
 *    <= 700 ms latch the kill switch for 60 s.
 * 3. **Wayland portal `Session.Closed` latch (`kill_switch`):** when the user clicks
 *    GNOME/KDE's native top-bar remote-control pill to stop sharing, the monitor latches
 *    `kill_switch` for 60 s rather than silently re-opening a new portal session.
 *
 * The monitor also exposes explicit `panic()` / `resume()` hooks wired to the helper's
 * local socket ops and `bokybot-gui-helper --panic` / `--resume`.
 */

export const DEFAULT_DRIFT_THRESHOLD_PX = 24;
export const DEFAULT_BOT_WINDOW_MS = 30_000;
export const DEFAULT_DOUBLE_ESC_WINDOW_MS = 700;
export const DEFAULT_KILL_SWITCH_LATCH_MS = 60_000;

export type OverrideReason = "user_intervened" | "kill_switch";

export interface OverrideState {
  readonly blocked: boolean;
  readonly reason?: OverrideReason;
  readonly trippedAt?: number;
  readonly latchUntil?: number;
}

export type OverrideCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: OverrideReason };

export type PointerDriftResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "user_intervened";
      readonly driftPx: number;
    };

export interface OverrideMonitorOptions {
  /** Injectable clock for deterministic tests. Default: `Date.now`. */
  readonly now?: () => number;
  /** Physical cursor displacement (px) that trips `user_intervened`. Default: 24. */
  readonly driftThresholdPx?: number;
  /** Window (ms) after the last bot pointer action to watch for drift. Default: 30_000. */
  readonly botWindowMs?: number;
  /** Maximum interval (ms) between two Escape presses to trip `kill_switch`. Default: 700. */
  readonly doubleEscWindowMs?: number;
  /** Default latch duration (ms) for Esc+Esc, portal close, and pointer drift. Default: 60_000. */
  readonly killSwitchLatchMs?: number;
  /** Optional callback notified whenever a trip occurs. */
  readonly onTrip?: (reason: OverrideReason) => void;
}

interface BotPointer {
  readonly x: number;
  readonly y: number;
  readonly at: number;
}

function isEscapeKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return normalized === "escape" || normalized === "esc";
}

/**
 * Stateful physical-override and kill-switch monitor shared by the helper server
 * and its active desktop backend (X11 or Wayland).
 */
export class OverrideMonitor {
  private readonly now: () => number;
  private readonly driftThresholdPx: number;
  private readonly botWindowMs: number;
  private readonly doubleEscWindowMs: number;
  private readonly killSwitchLatchMs: number;
  private readonly onTrip: ((reason: OverrideReason) => void) | undefined;
  private readonly tripListeners = new Set<(reason: OverrideReason) => void>();

  private lastBotPointer: BotPointer | undefined;
  private lastEscAt: number | undefined;
  private reason: OverrideReason | undefined;
  private trippedAt: number | undefined;
  private latchUntil: number | undefined;

  constructor(options: OverrideMonitorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.driftThresholdPx = Math.max(
      1,
      options.driftThresholdPx ?? DEFAULT_DRIFT_THRESHOLD_PX,
    );
    this.botWindowMs = Math.max(
      1,
      options.botWindowMs ?? DEFAULT_BOT_WINDOW_MS,
    );
    this.doubleEscWindowMs = Math.max(
      1,
      options.doubleEscWindowMs ?? DEFAULT_DOUBLE_ESC_WINDOW_MS,
    );
    this.killSwitchLatchMs = Math.max(
      1,
      options.killSwitchLatchMs ?? DEFAULT_KILL_SWITCH_LATCH_MS,
    );
    this.onTrip = options.onTrip;
  }

  /** Subscribes a listener invoked whenever an override or kill-switch trip occurs. */
  addTripListener(listener: (reason: OverrideReason) => void): () => void {
    this.tripListeners.add(listener);
    return () => {
      this.tripListeners.delete(listener);
    };
  }

  /** Records where the helper last placed the pointer. */
  recordBotPointer(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this.lastBotPointer = { x, y, at: this.now() };
  }

  /**
   * Compares the live cursor position against the last bot-injected position.
   * Displacement > `driftThresholdPx` within `botWindowMs` trips `user_intervened`.
   */
  checkPointerDrift(currentX: number, currentY: number): PointerDriftResult {
    if (!Number.isFinite(currentX) || !Number.isFinite(currentY)) {
      return { ok: true };
    }
    const last = this.lastBotPointer;
    if (last === undefined) return { ok: true };
    const now = this.now();
    if (now - last.at > this.botWindowMs) {
      this.lastBotPointer = undefined;
      return { ok: true };
    }
    const drift = Math.hypot(currentX - last.x, currentY - last.y);
    if (drift > this.driftThresholdPx) {
      this.trip("user_intervened", this.killSwitchLatchMs, now);
      return {
        ok: false,
        code: "user_intervened",
        driftPx: Math.round(drift),
      };
    }
    return { ok: true };
  }

  /**
   * X11 double-Escape detector. Two Escape presses within `<= doubleEscWindowMs`
   * trip `kill_switch` for `killSwitchLatchMs` and return `true`.
   */
  recordKeyEvent(key: string): boolean {
    const now = this.now();
    if (!isEscapeKey(key)) {
      this.lastEscAt = undefined;
      return false;
    }
    if (
      this.lastEscAt !== undefined &&
      now - this.lastEscAt <= this.doubleEscWindowMs
    ) {
      this.lastEscAt = undefined;
      this.trip("kill_switch", this.killSwitchLatchMs, now);
      return true;
    }
    this.lastEscAt = now;
    return false;
  }

  /**
   * Wayland portal `Session.Closed` hook: latches `kill_switch` for `killSwitchLatchMs`
   * so closing the desktop's remote-control indicator pill halts automation instead of
   * silently re-opening a new portal session.
   */
  onPortalSessionClosed(): void {
    this.trip("kill_switch", this.killSwitchLatchMs, this.now());
  }

  /**
   * Latches `kill_switch` immediately. Without `durationMs`, stays latched until an
   * explicit `resume()` call.
   */
  panic(durationMs?: number): void {
    const duration =
      durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0
        ? durationMs
        : undefined;
    this.trip("kill_switch", duration, this.now());
  }

  /** Clears any active override or kill-switch latch and resets pointer tracking. */
  resume(): void {
    this.reason = undefined;
    this.trippedAt = undefined;
    this.latchUntil = undefined;
    this.lastBotPointer = undefined;
    this.lastEscAt = undefined;
  }

  /** Returns whether automation may proceed right now. */
  check(): OverrideCheckResult {
    this.expireIfElapsed();
    if (this.reason !== undefined) {
      return { ok: false, code: this.reason };
    }
    return { ok: true };
  }

  /** Snapshot of the current latch state for diagnostics and tests. */
  state(): OverrideState {
    this.expireIfElapsed();
    if (this.reason === undefined) {
      return { blocked: false };
    }
    return {
      blocked: true,
      reason: this.reason,
      ...(this.trippedAt !== undefined ? { trippedAt: this.trippedAt } : {}),
      ...(this.latchUntil !== undefined ? { latchUntil: this.latchUntil } : {}),
    };
  }

  private expireIfElapsed(now = this.now()): void {
    if (this.reason === undefined) return;
    if (this.latchUntil !== undefined && now >= this.latchUntil) {
      this.reason = undefined;
      this.trippedAt = undefined;
      this.latchUntil = undefined;
    }
  }

  private trip(
    reason: OverrideReason,
    durationMs: number | undefined,
    now: number,
  ): void {
    this.expireIfElapsed(now);
    const wasActive = this.reason !== undefined;
    const nextUntil = durationMs !== undefined ? now + durationMs : undefined;
    if (wasActive && this.latchUntil === undefined) {
      // Preserve an open-ended latch (e.g. --panic); never shorten it to a finite timer.
      if (this.reason !== "kill_switch") this.reason = reason;
      this.trippedAt = now;
    } else if (
      wasActive &&
      nextUntil !== undefined &&
      this.latchUntil !== undefined
    ) {
      this.reason = this.reason === "kill_switch" ? "kill_switch" : reason;
      this.trippedAt = now;
      this.latchUntil = Math.max(this.latchUntil, nextUntil);
    } else {
      this.reason = reason;
      this.trippedAt = now;
      this.latchUntil = nextUntil;
    }
    this.onTrip?.(this.reason);
    for (const listener of [...this.tripListeners]) {
      try {
        listener(this.reason);
      } catch {
        // Listener errors must never disrupt trip handling.
      }
    }
  }
}
