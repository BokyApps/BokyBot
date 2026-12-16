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
