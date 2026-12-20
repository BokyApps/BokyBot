/**
 * Pure scroll-pinning helpers for chat and task transcripts.
 *
 * The transcript starts pinned to the latest message and stays pinned through cache
 * hydration, server sync, dynamic content growth (images, X post cards, markdown, fonts),
 * and viewport changes (mobile keyboard, composer growth, mobile drawer show/hide) until
 * the user genuinely scrolls up via touch, wheel, scrollbar pointer drag, or keyboard.
 */

/** Distance from the bottom within which manual scrolling down re-pins automatically. */
export const BOTTOM_REPIN_THRESHOLD_PX = 32;

/** Minimum distance from the bottom required before genuine user upward scroll unpins. */
export const BOTTOM_UNPIN_THRESHOLD_PX = 48;

/** Distance from the bottom at which the "Scroll to latest" jump button appears. */
export const JUMP_BUTTON_THRESHOLD_PX = 120;

/** How long a user upward scroll gesture stays armed for incoming scroll events. */
export const USER_INTENT_WINDOW_MS = 700;

/** Extra window granted while momentum scroll events keep moving upward. */
export const MOMENTUM_EXTEND_MS = 250;

/** Brief pause on programmatic pinning right after an upward wheel/key tick. */
export const UPWARD_INTENT_SUPPRESS_PIN_MS = 180;

export interface ScrollMetrics {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly clientHeight: number;
}

/** Distance in pixels between the current viewport bottom and the transcript bottom. */
export function distanceFromBottom({
  scrollHeight,
  scrollTop,
  clientHeight,
}: ScrollMetrics): number {
  return Math.max(0, scrollHeight - scrollTop - clientHeight);
}

/**
 * Whether shrinking the chat message scroller (for example when the mobile soft keyboard opens
 * or the composer grows vertically) should keep the viewport pinned to the latest message.
 *
 * Returns `true` only when the scroller height strictly decreased and the user was already
 * within `thresholdPx` of the bottom before the shrink, so readers who scrolled up into older
 * messages are never yanked away.
 */
export function shouldKeepScrollPinnedOnShrink({
  scrollHeight,
  scrollTop,
  prevClientHeight,
  nextClientHeight,
  thresholdPx = 160,
}: {
  scrollHeight: number;
  scrollTop: number;
  prevClientHeight: number;
  nextClientHeight: number;
  thresholdPx?: number;
}): boolean {
  if (prevClientHeight <= 0 || nextClientHeight >= prevClientHeight) {
    return false;
  }
  return scrollHeight - scrollTop - prevClientHeight < thresholdPx;
}

export interface ScrollUpdateInput extends ScrollMetrics {
  readonly pinned: boolean;
  readonly prevScrollTop: number;
  readonly hasUserIntent: boolean;
  readonly isProgrammatic: boolean;
  readonly unpinThresholdPx?: number | undefined;
  readonly repinThresholdPx?: number | undefined;
}

export interface ScrollUpdateResult {
  readonly pinned: boolean;
  readonly distance: number;
  /** True when the scroll offset moved upward relative to `prevScrollTop`. */
  readonly movedUp: boolean;
  /** True when the container had zero height/content (e.g. `display: none`) and was ignored. */
  readonly ignored: boolean;
}

/**
 * Pure state transition for a transcript `scroll` event.
 *
 * Layout growth (images/cards/fonts), viewport shrinks (keyboard/composer), `display: none`
 * resets, and programmatic `scrollTop = scrollHeight` writes never falsely unpin the view:
 * unpinning requires BOTH active user scroll intent AND an actual upward `scrollTop` move
 * past `unpinThresholdPx`.
 */
export function evaluateScrollUpdate({
  pinned,
  scrollHeight,
  scrollTop,
  clientHeight,
  prevScrollTop,
  hasUserIntent,
  isProgrammatic,
  unpinThresholdPx = BOTTOM_UNPIN_THRESHOLD_PX,
  repinThresholdPx = BOTTOM_REPIN_THRESHOLD_PX,
}: ScrollUpdateInput): ScrollUpdateResult {
  if (clientHeight <= 0 || scrollHeight <= 0) {
    return { pinned, distance: 0, movedUp: false, ignored: true };
  }

  const distance = distanceFromBottom({
    scrollHeight,
    scrollTop,
    clientHeight,
  });
  const movedUp = scrollTop < prevScrollTop - 2;

  if (pinned) {
    if (
      !isProgrammatic &&
      hasUserIntent &&
      movedUp &&
      distance > unpinThresholdPx
    ) {
      return { pinned: false, distance, movedUp, ignored: false };
    }
    return { pinned: true, distance, movedUp, ignored: false };
  }

  if (distance <= repinThresholdPx) {
    return { pinned: true, distance, movedUp, ignored: false };
  }

  return { pinned: false, distance, movedUp, ignored: false };
}

/**
 * Whether to display the floating "Scroll to latest" jump button.
 */
export function shouldShowJumpToLatest({
  pinned,
  distance,
  unseenCount,
  jumpThresholdPx = JUMP_BUTTON_THRESHOLD_PX,
  unpinThresholdPx = BOTTOM_UNPIN_THRESHOLD_PX,
}: {
  pinned: boolean;
  distance: number;
  unseenCount: number;
  jumpThresholdPx?: number | undefined;
  unpinThresholdPx?: number | undefined;
}): boolean {
  if (pinned) return false;
  if (unseenCount > 0) return distance > unpinThresholdPx;
  return distance > jumpThresholdPx;
}

/**
 * Whether a keyboard event represents an intentional upward scroll command outside an
 * editable input/textarea.
 */
export function isUpwardScrollKey(event: {
  key: string;
  shiftKey?: boolean | undefined;
  target?: EventTarget | null | undefined;
}): boolean {
  const target = event.target as
    | { tagName?: string; isContentEditable?: boolean }
    | null
    | undefined;
  if (target) {
    const tag = target.tagName?.toUpperCase();
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target.isContentEditable === true
    ) {
      return false;
    }
  }
  return (
    event.key === "PageUp" ||
    event.key === "Home" ||
    event.key === "ArrowUp" ||
    ((event.key === " " || event.key === "Spacebar") && event.shiftKey === true)
  );
}
