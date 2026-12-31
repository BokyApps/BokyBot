/**
 * U-12: a bot's pixel avatar, one frame at a time from one ticker every avatar shares.
 * The art is a CSS background, never an `<svg>`/`<img>`: the chat's XSS corpus refuses
 * elements that can execute or embed (INV-21). Decorative — the row names the speaker.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  animeFrameBackground,
  avatarParts,
  badgeFrameUrl,
  encode,
  FPS,
  frameUrl,
  isAnimeParts,
  type Parts,
  STATES,
  type State,
} from "./pixel-avatar.ts";

/** The status dot's colour per state: busy is green, waiting on you amber, blocked red. */
export const STATE_DOT: Record<State, string> = {
  idle: "bg-muted",
  listening: "bg-ok",
  thinking: "bg-ok",
  talking: "bg-ok",
  working: "bg-ok",
  done: "bg-accent",
  review: "bg-warning",
  error: "bg-danger",
};

/** Human-readable name for a bot/chat state (e.g. "Thinking", "Task done", "Blocked"). */
export const stateLabel = (state: State): string =>
  STATES.find((s) => s.k === state)?.n ?? "";

/**
 * The shared frame counter: one timer while any avatar is mounted, none otherwise. Under reduced
 * motion it never starts, and `frame` is -1 so every avatar shows its state's key frame.
 */
export function createTicker(
  every: (tick: () => void, ms: number) => unknown = setInterval,
  stop: (timer: unknown) => void = (t) =>
    clearInterval(t as ReturnType<typeof setInterval>),
  reduced: () => boolean = () =>
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches,
) {
  const subs = new Set<() => void>();
  let f = 0;
  let timer: unknown;
  return {
    subscribe(cb: () => void) {
      subs.add(cb);
      // Reduced motion holds the key frame, so no frame is ever needed: don't start the timer.
      if (!reduced())
        timer ??= every(() => {
          f++;
          for (const s of subs) s();
        }, 1000 / FPS);
      return () => {
        subs.delete(cb);
        if (subs.size === 0 && timer !== undefined) {
          stop(timer);
          timer = undefined;
        }
      };
    },
    frame: () => (reduced() ? -1 : f),
  };
}
const ticker = createTicker();
const still = () => -1;

/**
 * OB-U3: a done pose is one 24-frame cycle for the open run. The shared frame counter
 * keeps the sprite and its completion boundary on the same clock, including when avatars
 * mount at different times. Reduced motion keeps the existing still key frame.
 */
function useDoneOnce(
  state: State,
  runId: string | undefined,
  frame: number,
  onDone?: (runId: string) => void,
): { state: State; frame: number | undefined } {
  const animation = useRef({
    runId,
    start: frame,
    complete: false,
    notified: false,
  });
  if (animation.current.runId !== runId) {
    animation.current = {
      runId,
      start: frame,
      complete: false,
      notified: false,
    };
  } else if (runId && animation.current.start < 0 && frame >= 0) {
    animation.current.start = frame;
  }
  // Reduced motion (`frame` stays -1): nothing to play, so the run is seen at once (Sol).
  const complete =
    state === "done" &&
    runId !== undefined &&
    (frame < 0 ||
      animation.current.complete ||
      frame - animation.current.start >= 24);
  if (complete) animation.current.complete = true;
  useEffect(() => {
    if (!complete || !runId || animation.current.notified) return;
    animation.current.notified = true;
    onDone?.(runId);
  }, [complete, onDone, runId]);
  return {
    state: complete ? "idle" : state,
    frame:
      state === "done" && runId && frame >= 0
        ? Math.max(0, frame - animation.current.start)
        : undefined,
  };
}

/** A set of parts in one state. `className` sizes it: a multiple of 32px stays crisp. */
export function PixelSprite({
  parts,
  state = "idle",
  frame,
  doneRunId,
  onDone,
  className,
}: {
  parts: Parts;
  state?: State;
  /** State-local frame for animations that begin at a specific event. */
  frame?: number | undefined;
  /** Run whose done state should play once, when this sprite is in the open chat. */
  doneRunId?: string | undefined;
  onDone?: ((runId: string) => void) | undefined;
  className: string;
}) {
  const f = useSyncExternalStore(ticker.subscribe, ticker.frame, still);
  const displayed = useDoneOnce(state, doneRunId, f, onDone);
  const anime = isAnimeParts(parts);
  const activeFrame = frame ?? displayed.frame ?? Math.max(f, 0);
  const reduced = f < 0;
  return (
    <span
      aria-hidden="true"
      data-avatar={encode(parts)}
      data-state={displayed.state}
      className={`${anime ? "anime-sprite" : "pixel-sprite"} block shrink-0 ${className}`}
      style={{
        backgroundImage: anime
          ? animeFrameBackground(parts, displayed.state, activeFrame, reduced)
          : frameUrl(parts, displayed.state, activeFrame, reduced),
      }}
    />
  );
}

/**
 * Standalone pixel-art progress badge for a non-idle state, sharing the same frame ticker
 * as `BotAvatar` so topical chat rows animate in lockstep with avatars.
 */
export function StateBadge({
  state,
  doneRunId,
  onDone,
  className = "size-4",
}: {
  state: State;
  /** Run whose done state should play once, when this badge is in the open chat. */
  doneRunId?: string | undefined;
  onDone?: ((runId: string) => void) | undefined;
  className?: string;
}) {
  const f = useSyncExternalStore(ticker.subscribe, ticker.frame, still);
  const displayed = useDoneOnce(state, doneRunId, f, onDone);
  const bg = badgeFrameUrl(
    displayed.state,
    displayed.frame ?? Math.max(f, 0),
    f < 0,
  );
  if (bg === undefined) return null;
  return (
    <span
      aria-hidden="true"
      data-state-badge={displayed.state}
      className={`pixel-sprite block shrink-0 ${className}`}
      style={{ backgroundImage: bg }}
    />
  );
}

export function BotAvatar({
  avatar,
  state = "idle",
  doneRunId,
  onDone,
  className = "size-12",
}: {
  /** The bot's avatar key, whatever the Hub stored in it. */
  avatar: string | undefined;
  state?: State;
  /** Run whose done state should play once, when this avatar is in the open chat. */
  doneRunId?: string | undefined;
  /** Called after the run's complete done cycle, once per avatar instance. */
  onDone?: ((runId: string) => void) | undefined;
  /** The size, and anything else the place it sits in needs. */
  className?: string;
}) {
  return (
    <PixelSprite
      parts={avatarParts(avatar)}
      state={state}
      doneRunId={doneRunId}
      onDone={onDone}
      className={`rounded-md bg-surface-2 ${className}`}
    />
  );
}
