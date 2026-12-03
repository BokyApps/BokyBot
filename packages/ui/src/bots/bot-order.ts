/**
 * OB-86: rearranging the bot list. Sarel 2026-11-17: "Allow to rearrange bots. Click and
 * hold, it pops up like a card and I can drag it around and drop it somewhere else to
 * rearrange." Boss stays first ("always keep it at the top"), so it is never in `ids`.
 *
 * A hold (mouse or finger) of `holdMs` without moving lifts the row; moving first is a
 * scroll or a click, as before. While a row is lifted the list's touchmove is cancelled, so
 * the page doesn't scroll under the finger, and the click that ends the drag is swallowed.
 * Alt+↑/↓ on a focused row moves it one place, for a keyboard.
 */
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/** How long a press must stay put before the row lifts. */
export const HOLD_MS = 400;
/** A press that moves further than this before the hold is a scroll, not a drag. */
const SLOP_PX = 8;

/** `ids` with `id` moved to `to` (its index once moved), clamped to the list. */
export function moveId<T>(ids: readonly T[], id: T, to: number): T[] {
  const rest = ids.filter((x) => x !== id);
  if (rest.length === ids.length) return [...ids];
  const at = Math.max(0, Math.min(rest.length, to));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** One row's place when the drag started, from `getBoundingClientRect`. */
export interface RowBox {
  top: number;
  height: number;
}

/**
 * Where a row dragged `dy` pixels from its start would land. It passes a row once its
 * leading edge crosses that row's middle (its bottom edge going down, its top going up), so
 * a short drag is enough to swap with a neighbour.
 */
export function dropIndex(
  boxes: readonly RowBox[],
  from: number,
  dy: number,
): number {
  const box = boxes[from];
  if (!box) return from;
  const top = box.top + dy;
  const bottom = top + box.height;
  let to = from;
  boxes.forEach((other, i) => {
    const middle = other.top + other.height / 2;
    if (i > from && bottom > middle) to += 1;
    if (i < from && top < middle) to -= 1;
  });
  return to;
}

/**
 * How far row `i` moves aside while row `from` is held over `to`: by the held row's height
 * plus the gap, so the space it will drop into opens up.
 */
export function shiftFor(
  boxes: readonly RowBox[],
  from: number,
  to: number,
  i: number,
): number {
  const box = boxes[from];
  if (!box || i === from) return 0;
  const next = boxes[from + 1];
  const prev = boxes[from - 1];
  const gap = next
    ? next.top - (box.top + box.height)
    : prev
      ? box.top - (prev.top + prev.height)
      : 0;
  const space = box.height + Math.max(0, gap);
  if (from < to && i > from && i <= to) return -space;
  if (to < from && i >= to && i < from) return space;
  return 0;
}

interface Lifted {
  id: string;
  pointerId: number;
  from: number;
  to: number;
  startY: number;
  dy: number;
  boxes: RowBox[];
}

interface Pending {
  id: string;
  pointerId: number;
  x: number;
  y: number;
  target: Element;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * How long after a drop its click is swallowed. A touch drag whose touchmove was cancelled
 * gets no click at all, so the guard expires rather than eating the next real one (Sol,
 * #511).
 */
const SWALLOW_MS = 500;

export interface RowDrag {
  /** On the row's button. The rest of the gesture is followed on the window. */
  handlers: {
    onPointerDown: (e: PointerEvent<HTMLElement>) => void;
    onClickCapture: (e: MouseEvent<HTMLElement>) => void;
    onContextMenu: (e: MouseEvent<HTMLElement>) => void;
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  };
  /** The `<li>`'s ref (its box is measured when a drag starts) and its style. */
  ref: (el: HTMLElement | null) => void;
  lifted: boolean;
  style: { transform?: string; transition?: string; zIndex?: number };
}

export function useHoldToReorder({
  ids,
  onMove,
  enabled,
  holdMs = HOLD_MS,
}: {
  /** The movable rows, top first. */
  ids: readonly string[];
  onMove: (ids: string[]) => void;
  enabled: boolean;
  holdMs?: number | undefined;
}) {
  const rows = useRef(new Map<string, HTMLElement>());
  const [lifted, setLiftedState] = useState<Lifted>();
  // The handlers read the latest drag without waiting for a render.
  const liftedRef = useRef<Lifted | undefined>(undefined);
  const setLifted = useCallback((next: Lifted | undefined) => {
    liftedRef.current = next;
    setLiftedState(next);
  }, []);
  const pending = useRef<Pending | undefined>(undefined);
  // When the drop's own click stops being swallowed (0: nothing to swallow).
  const swallowUntil = useRef(0);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  // Removes the window listeners following the gesture in progress.
  const gesture = useRef<(() => void) | undefined>(undefined);

  const cancelPending = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = undefined;
  }, []);
  const stopGesture = useCallback(() => {
    gesture.current?.();
    gesture.current = undefined;
  }, []);
  useEffect(
    () => () => {
      cancelPending();
      stopGesture();
    },
    [cancelPending, stopGesture],
  );

  // The list's touchmove, cancelled while a row is lifted: React's touch handlers are
  // passive, and a passive listener can't stop the page scrolling under the finger.
  const listCleanup = useRef<(() => void) | undefined>(undefined);
  const listRef = useCallback((el: HTMLElement | null) => {
    listCleanup.current?.();
    listCleanup.current = undefined;
    if (!el) return;
    const stop = (e: TouchEvent) => {
      if (liftedRef.current) e.preventDefault();
    };
    el.addEventListener("touchmove", stop, { passive: false });
    listCleanup.current = () => el.removeEventListener("touchmove", stop);
  }, []);

  const lift = useCallback(() => {
    const p = pending.current;
    pending.current = undefined;
    if (!p) return;
    const order = idsRef.current;
    const from = order.indexOf(p.id);
    if (from < 0) return;
    const boxes = order.map((id) => {
      const r = rows.current.get(id)?.getBoundingClientRect();
      return { top: r?.top ?? 0, height: r?.height ?? 0 };
    });
    try {
      p.target.setPointerCapture?.(p.pointerId);
    } catch {
      // A pointer that can't be captured is still followed on the window.
    }
    try {
      // "It pops up": a short buzz on a phone that has one.
      navigator.vibrate?.(12);
    } catch {}
    setLifted({
      id: p.id,
      pointerId: p.pointerId,
      from,
      to: from,
      startY: p.y,
      dy: 0,
      boxes,
    });
  }, [setLifted]);

  /** The gesture is over: released (`commit`) or cancelled by the browser. */
  const end = useCallback(
    (commit: boolean) => {
      const l = liftedRef.current;
      cancelPending();
      stopGesture();
      if (!l) return;
      setLifted(undefined);
      if (!commit) return;
      // A hold is not a click, whether it moved or not: its own click, if one comes, is
      // swallowed. A cancelled drag gets no click, so it arms nothing.
      swallowUntil.current = Date.now() + SWALLOW_MS;
      if (l.to !== l.from)
        onMoveRef.current(moveId(idsRef.current, l.id, l.to));
    },
    [cancelPending, setLifted, stopGesture],
  );

  /**
   * Sol, #511: the whole gesture is followed on the window from the press, so a pointer that
   * leaves the row and is released before the hold still cancels it, and a lifted row
   * whose pointer wasn't captured still drops.
   */
  const follow = useCallback(
    (pointerId: number) => {
      stopGesture();
      const move = (e: globalThis.PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        const held = liftedRef.current;
        if (held) {
          const dy = e.clientY - held.startY;
          setLifted({ ...held, dy, to: dropIndex(held.boxes, held.from, dy) });
          return;
        }
        const p = pending.current;
        if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP_PX) {
          cancelPending();
          stopGesture();
        }
      };
      const up = (e: globalThis.PointerEvent) => {
        if (e.pointerId === pointerId) end(true);
      };
      const cancel = (e: globalThis.PointerEvent) => {
        if (e.pointerId === pointerId) end(false);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      gesture.current = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
      };
    },
    [cancelPending, end, setLifted, stopGesture],
  );

  const rowDrag = (id: string): RowDrag => {
    const movable = enabled && ids.includes(id);
    const l = lifted;
    const index = ids.indexOf(id);
    const style: RowDrag["style"] =
      l === undefined
        ? {}
        : l.id === id
          ? {
              transform: `translateY(${l.dy}px) scale(1.03)`,
              transition: "none",
              zIndex: 10,
            }
          : {
              transform: `translateY(${shiftFor(l.boxes, l.from, l.to, index)}px)`,
              transition: "transform 150ms ease",
            };
    return {
      ref: (el) => {
        if (el) rows.current.set(id, el);
        else rows.current.delete(id);
      },
      lifted: l?.id === id,
      style,
      handlers: {
        onPointerDown: (e) => {
          swallowUntil.current = 0;
          if (!movable || e.button !== 0 || !e.isPrimary) return;
          cancelPending();
          pending.current = {
            id,
            pointerId: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            target: e.currentTarget,
            timer: setTimeout(lift, holdMs),
          };
          follow(e.pointerId);
        },
        onClickCapture: (e) => {
          // Only the drop's own pointer click, and only just after it: a keyboard's
          // Enter or Space (detail 0) always activates the row (Sol, #511).
          if (e.detail === 0 || Date.now() > swallowUntil.current) return;
          swallowUntil.current = 0;
          e.preventDefault();
          e.stopPropagation();
        },
        onContextMenu: (e) => {
          // A phone's long press opens a menu or selects text; here it is the drag.
          if (movable) e.preventDefault();
        },
        onKeyDown: (e) => {
          if (!movable || !e.altKey) return;
          const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
          if (step === 0) return;
          e.preventDefault();
          const to = index + step;
          if (to < 0 || to >= ids.length) return;
          onMove(moveId(ids, id, to));
        },
      },
    };
  };

  return { listRef, rowDrag, dragging: lifted !== undefined };
}
