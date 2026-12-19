/**
 * Rock-solid transcript auto-scroll hook for chat conversations and background tasks.
 *
 * Guarantees:
 * - Opening or switching into a thread lands at the latest message before paint and stays
 *   pinned across IndexedDB cache hydration, WebSocket sync/bootstrap, streaming deltas,
 *   dynamic height changes (lazy images, X post cards, markdown, fonts, flow cards), mobile
 *   soft keyboard / composer resizes, mobile drawer show/hide (`display: none` -> `flex`),
 *   and app resume (`visibilitychange` / `pageshow`).
 * - Never falsely unpins from layout growth, viewport shrink, or programmatic scrolls.
 * - Unpins immediately on genuine user upward scroll (touch drag/fling, wheel up, scrollbar
 *   pointer drag, keyboard PageUp/Home/ArrowUp/Shift+Space, or explicit jump to quote) and
 *   never fights the user while reading older history or prepending older pages.
 */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  BOTTOM_REPIN_THRESHOLD_PX,
  BOTTOM_UNPIN_THRESHOLD_PX,
  distanceFromBottom,
  evaluateScrollUpdate,
  isUpwardScrollKey,
  JUMP_BUTTON_THRESHOLD_PX,
  MOMENTUM_EXTEND_MS,
  shouldShowJumpToLatest,
  UPWARD_INTENT_SUPPRESS_PIN_MS,
  USER_INTENT_WINDOW_MS,
} from "./scroll-pin.ts";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface UseChatScrollOptions {
  /** Identity of the active chat/task; changing it resets pin state and jumps to bottom. */
  resetKey: string | undefined;
  /** Whether the transcript pane is currently visible (handles mobile `display: none -> flex`). */
  visible?: boolean | undefined;
  /** Number of rendered message items. */
  itemCount: number;
  /** Identity of the first rendered message (used to ignore older-page prepends). */
  firstItemKey?: string | undefined;
  /** Identity + tail fingerprint of the latest rendered message. */
  lastItemKey?: string | undefined;
  /** Extra non-message tail activity (streaming text length, thought bubble, flow cards, steps). */
  contentSignal?: string | number | undefined;
}

export interface ChatScrollHandle {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  pinned: boolean;
  showJumpToLatest: boolean;
  unseenCount: number;
  /** Pin and jump straight to the latest message (used by the jump button). */
  jumpToLatest: () => void;
  /** Pin and jump to latest (used when the user sends a new message). */
  pinToLatest: () => void;
  /** Explicitly unpin (used when jumping up to a quoted message). */
  unpin: () => void;
}

function normalizedScrollTop(el: HTMLElement): number {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  return Math.min(el.scrollTop, max);
}

export function useChatScroll({
  resetKey,
  visible = true,
  itemCount,
  firstItemKey,
  lastItemKey,
  contentSignal,
}: UseChatScrollOptions): ChatScrollHandle {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const [pinned, setPinnedState] = useState(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  const pinnedRef = useRef(true);
  const unseenCountRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const savedScrollTopRef = useRef<number | null>(null);
  const wasHiddenRef = useRef(!visible);
  const prevVisibleRef = useRef(visible);

  // User scroll-intent tracking (touch, wheel, scrollbar pointer drag, keyboard).
  const touchActiveRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const lastTouchYRef = useRef<number | null>(null);
  const touchDraggingUpRef = useRef(false);
  const scrollbarDragRef = useRef(false);
  const userIntentUntilRef = useRef(0);
  const suppressPinUntilRef = useRef(0);
  const programmaticRef = useRef(false);

  const rafIdRef = useRef<number | null>(null);

  const prevResetKeyRef = useRef(resetKey);
  const prevItemCountRef = useRef(itemCount);
  const prevFirstItemKeyRef = useRef(firstItemKey);
  const prevLastItemKeyRef = useRef(lastItemKey);

  const setPinned = useCallback((next: boolean) => {
    pinnedRef.current = next;
    setPinnedState((cur) => (cur === next ? cur : next));
    if (next) {
      unseenCountRef.current = 0;
      setUnseenCount((cur) => (cur === 0 ? cur : 0));
      setShowJumpToLatest((cur) => (cur ? false : cur));
    }
  }, []);

  const syncJumpButton = useCallback((el: HTMLElement) => {
    if (el.clientHeight <= 0 || el.scrollHeight <= 0) return;
    const dist = distanceFromBottom({
      scrollHeight: el.scrollHeight,
      scrollTop: normalizedScrollTop(el),
      clientHeight: el.clientHeight,
    });
    const nextShow = shouldShowJumpToLatest({
      pinned: pinnedRef.current,
      distance: dist,
      unseenCount: unseenCountRef.current,
      jumpThresholdPx: JUMP_BUTTON_THRESHOLD_PX,
      unpinThresholdPx: BOTTOM_UNPIN_THRESHOLD_PX,
    });
    setShowJumpToLatest((cur) => (cur === nextShow ? cur : nextShow));
  }, []);

  const isUserInteracting = useCallback((): boolean => {
    if (
      touchActiveRef.current ||
      touchDraggingUpRef.current ||
      scrollbarDragRef.current
    ) {
      return true;
    }
    return Date.now() < suppressPinUntilRef.current;
  }, []);

  const pinToBottomNow = useCallback(
    (force = false) => {
      const el = scrollerRef.current;
      if (!el || el.clientHeight <= 0) return;
      if (!force && (!pinnedRef.current || isUserInteracting())) return;
      programmaticRef.current = true;
      el.scrollTop = el.scrollHeight;
      const clamped = normalizedScrollTop(el);
      lastScrollTopRef.current = clamped;
      savedScrollTopRef.current = clamped;
    },
    [isUserInteracting],
  );

  const schedulePinToBottom = useCallback(
    (force = false) => {
      pinToBottomNow(force);
      if (typeof requestAnimationFrame !== "function") return;
      if (
        rafIdRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        pinToBottomNow(force);
      });
    },
    [pinToBottomNow],
  );

  const jumpToLatest = useCallback(() => {
    touchActiveRef.current = false;
    touchDraggingUpRef.current = false;
    scrollbarDragRef.current = false;
    userIntentUntilRef.current = 0;
    suppressPinUntilRef.current = 0;
    setPinned(true);
    schedulePinToBottom(true);
  }, [schedulePinToBottom, setPinned]);

  const unpin = useCallback(() => {
    programmaticRef.current = false;
    setPinned(false);
    const el = scrollerRef.current;
    if (el && el.clientHeight > 0) {
      lastScrollTopRef.current = normalizedScrollTop(el);
      savedScrollTopRef.current = lastScrollTopRef.current;
      syncJumpButton(el);
    }
  }, [setPinned, syncJumpButton]);

  // Cancel any pending rAF on unmount.
  useEffect(
    () => () => {
      if (
        rafIdRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    },
    [],
  );

  // Reset pinning on conversation/task switch and pin synchronously before paint on content
  // updates (cache hydration, WebSocket sync, streaming deltas, flow cards, visibility return).
  useIsomorphicLayoutEffect(() => {
    const resetChanged = prevResetKeyRef.current !== resetKey;
    const becameVisible = !prevVisibleRef.current && visible;
    const prevCount = prevItemCountRef.current;
    const prevFirst = prevFirstItemKeyRef.current;
    const prevLast = prevLastItemKeyRef.current;

    prevResetKeyRef.current = resetKey;
    prevVisibleRef.current = visible;
    prevItemCountRef.current = itemCount;
    prevFirstItemKeyRef.current = firstItemKey;
    prevLastItemKeyRef.current = lastItemKey;

    if (!visible) {
      wasHiddenRef.current = true;
      return;
    }

    if (resetChanged) {
      touchActiveRef.current = false;
      touchDraggingUpRef.current = false;
      scrollbarDragRef.current = false;
      userIntentUntilRef.current = 0;
      suppressPinUntilRef.current = 0;
      savedScrollTopRef.current = null;
      lastScrollTopRef.current = 0;
      wasHiddenRef.current = false;
      setPinned(true);
      schedulePinToBottom(true);
      return;
    }

    const el = scrollerRef.current;

    if (becameVisible) {
      wasHiddenRef.current = false;
      if (pinnedRef.current) {
        schedulePinToBottom(true);
      } else if (
        el &&
        el.clientHeight > 0 &&
        savedScrollTopRef.current !== null
      ) {
        programmaticRef.current = true;
        el.scrollTop = savedScrollTopRef.current;
        lastScrollTopRef.current = normalizedScrollTop(el);
        syncJumpButton(el);
      }
      return;
    }

    if (pinnedRef.current) {
      schedulePinToBottom(false);
      return;
    }

    // User is intentionally scrolled up: never yank them down. Track truly new tail messages
    // (not older-page prepends) so the jump button can surface unread arrivals.
    const prependedOlderOnly =
      firstItemKey !== prevFirst && lastItemKey === prevLast;
    if (
      !prependedOlderOnly &&
      lastItemKey !== undefined &&
      lastItemKey !== prevLast &&
      itemCount >= prevCount
    ) {
      const added = Math.max(1, itemCount - prevCount);
      unseenCountRef.current += added;
      setUnseenCount(unseenCountRef.current);
    }
    if (el) syncJumpButton(el);
  }, [
    resetKey,
    visible,
    itemCount,
    firstItemKey,
    lastItemKey,
    contentSignal,
    schedulePinToBottom,
    setPinned,
    syncJumpButton,
  ]);

  // Attach scroll, user-intent, ResizeObserver (scroller + content), media load, font ready,
  // visualViewport, and visibility/pageshow listeners. Re-runs when `resetKey` changes so a
  // pane that conditionally mounts its scroller (such as TaskThreadPane leaving its empty
  // state) attaches immediately once the scroller exists.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey intentionally re-binds when scroller mounts
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    const armUserUpwardIntent = (suppressPin: boolean) => {
      const now = Date.now();
      programmaticRef.current = false;
      userIntentUntilRef.current = Math.max(
        userIntentUntilRef.current,
        now + USER_INTENT_WINDOW_MS,
      );
      if (suppressPin) {
        suppressPinUntilRef.current = Math.max(
          suppressPinUntilRef.current,
          now + UPWARD_INTENT_SUPPRESS_PIN_MS,
        );
      }
    };

    const onScroll = () => {
      if (el.clientHeight <= 0 || el.scrollHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }

      const currentTop = normalizedScrollTop(el);
      const now = Date.now();
      const hasUserIntent =
        touchDraggingUpRef.current ||
        scrollbarDragRef.current ||
        now <= userIntentUntilRef.current;

      const result = evaluateScrollUpdate({
        pinned: pinnedRef.current,
        scrollHeight: el.scrollHeight,
        scrollTop: currentTop,
        clientHeight: el.clientHeight,
        prevScrollTop: lastScrollTopRef.current,
        hasUserIntent,
        isProgrammatic: programmaticRef.current,
        unpinThresholdPx: BOTTOM_UNPIN_THRESHOLD_PX,
        repinThresholdPx: BOTTOM_REPIN_THRESHOLD_PX,
      });

      programmaticRef.current = false;
      if (result.ignored) return;

      lastScrollTopRef.current = currentTop;
      savedScrollTopRef.current = currentTop;

      if (result.movedUp && hasUserIntent) {
        userIntentUntilRef.current = Math.max(
          userIntentUntilRef.current,
          now + MOMENTUM_EXTEND_MS,
        );
      }

      if (result.pinned !== pinnedRef.current) {
        setPinned(result.pinned);
      }
      syncJumpButton(el);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        armUserUpwardIntent(true);
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches?.[0];
      touchActiveRef.current = true;
      touchDraggingUpRef.current = false;
      if (touch) {
        touchStartYRef.current = touch.clientY;
        lastTouchYRef.current = touch.clientY;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = e.touches?.[0];
      if (!touch) return;
      const prevY = lastTouchYRef.current;
      const startY = touchStartYRef.current;
      lastTouchYRef.current = touch.clientY;
      // Dragging finger downward scrolls the viewport upward toward older history.
      if (
        (prevY !== null && touch.clientY > prevY + 1) ||
        (startY !== null && touch.clientY > startY + 4)
      ) {
        touchDraggingUpRef.current = true;
        armUserUpwardIntent(true);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      const startY = touchStartYRef.current;
      const changed = e.changedTouches?.[0];
      const flickedUp =
        touchDraggingUpRef.current ||
        (startY !== null &&
          changed !== undefined &&
          changed.clientY > startY + 4);
      touchActiveRef.current = false;
      touchStartYRef.current = null;
      lastTouchYRef.current = null;
      touchDraggingUpRef.current = false;
      if (flickedUp) {
        armUserUpwardIntent(false);
      } else if (pinnedRef.current) {
        schedulePinToBottom(false);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      // Clicking or dragging the scroller's own scrollbar gutter/thumb targets `el` directly,
      // and middle-click activates browser autoscroll.
      if (e.target === el || e.button === 1) {
        scrollbarDragRef.current = e.target === el;
        armUserUpwardIntent(true);
      }
    };

    const onPointerUp = () => {
      if (!scrollbarDragRef.current) return;
      scrollbarDragRef.current = false;
      if (pinnedRef.current) {
        schedulePinToBottom(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isUpwardScrollKey(e)) {
        armUserUpwardIntent(true);
      }
    };

    // Media (`img` / `video`) `load` events do not bubble, so listen in the capture phase.
    const onMediaLoad = () => {
      if (pinnedRef.current) {
        schedulePinToBottom(false);
      } else {
        syncJumpButton(el);
      }
    };

    const onResume = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (pinnedRef.current) {
        schedulePinToBottom(false);
      }
    };

    const onVisualViewportResize = () => {
      if (pinnedRef.current) {
        schedulePinToBottom(false);
      } else {
        syncJumpButton(el);
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("load", onMediaLoad, true);
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerUp, { passive: true });
    window.addEventListener("keydown", onKeyDown, { passive: true });
    window.addEventListener("pageshow", onResume, { passive: true });
    document.addEventListener("visibilitychange", onResume);
    window.visualViewport?.addEventListener?.("resize", onVisualViewportResize);

    // Observe both viewport resizes (keyboard, composer, drawer hidden -> flex) AND inner
    // content height growth (images, X post cards, markdown, fonts, flow cards).
    let prevClientHeight = el.clientHeight;
    if (prevClientHeight <= 0) {
      wasHiddenRef.current = true;
    }

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        let viewportChanged = false;
        let contentChanged = false;
        for (const entry of entries) {
          if (entry.target === el) viewportChanged = true;
          else contentChanged = true;
        }

        if (viewportChanged) {
          const nextClientHeight = el.clientHeight;
          if (nextClientHeight <= 0) {
            wasHiddenRef.current = true;
            prevClientHeight = 0;
            return;
          }
          const recoveredFromHidden =
            wasHiddenRef.current || prevClientHeight <= 0;
          wasHiddenRef.current = false;
          prevClientHeight = nextClientHeight;

          if (recoveredFromHidden) {
            if (pinnedRef.current) {
              schedulePinToBottom(true);
            } else if (savedScrollTopRef.current !== null) {
              programmaticRef.current = true;
              el.scrollTop = savedScrollTopRef.current;
              lastScrollTopRef.current = normalizedScrollTop(el);
              syncJumpButton(el);
            }
            return;
          }

          if (pinnedRef.current) {
            schedulePinToBottom(false);
          } else {
            syncJumpButton(el);
          }
          return;
        }

        if (contentChanged) {
          if (el.clientHeight <= 0) return;
          if (pinnedRef.current) {
            schedulePinToBottom(false);
          } else {
            syncJumpButton(el);
          }
        }
      });

      observer.observe(el);
      if (contentRef.current) {
        observer.observe(contentRef.current);
      }
    }

    // Re-pin once web fonts finish loading if they reflow message line-wrapping.
    let alive = true;
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    const onFontsDone = () => {
      if (!alive) return;
      if (pinnedRef.current) schedulePinToBottom(false);
    };
    if (fonts) {
      void fonts.ready?.then(onFontsDone).catch(() => {});
      fonts.addEventListener?.("loadingdone", onFontsDone);
    }

    return () => {
      alive = false;
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("load", onMediaLoad, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pageshow", onResume);
      document.removeEventListener("visibilitychange", onResume);
      window.visualViewport?.removeEventListener?.(
        "resize",
        onVisualViewportResize,
      );
      fonts?.removeEventListener?.("loadingdone", onFontsDone);
      observer?.disconnect();
    };
  }, [resetKey, schedulePinToBottom, setPinned, syncJumpButton]);

  return {
    scrollerRef,
    contentRef,
    pinned,
    showJumpToLatest,
    unseenCount,
    jumpToLatest,
    pinToLatest: jumpToLatest,
    unpin,
  };
}
