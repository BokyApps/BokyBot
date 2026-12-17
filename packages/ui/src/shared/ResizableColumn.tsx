/**
 * OB-71 (Sarel 2026-11-13: "Make the two sidebars (one listing the bots and one listing the
 * chats) resizable. It can narrow down until it only shows avatars/icons without
 * names/titles."). One small piece shared by both desktop columns: the width rules, the
 * remembered width, and the drag handle.
 *
 * The rules are pure functions so a test pins clamping, snapping and keyboard steps without
 * a DOM. Narrowing past `min` is not a squeeze: the column becomes its icon rail, and
 * widening out of the rail starts at `min` (starting at the rail itself would snap straight
 * back). Widths are per browser, like the theme, and a bad or absent value is the default.
 */
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/** The breakpoint the columns resize at: Tailwind's `md`, where the phone drawer ends. */
export const DESKTOP_QUERY = "(min-width: 768px)";

/** The breakpoint where the right-hand supervision / Needs You split column docks (`lg`). */
export const DOCKED_SPLIT_QUERY = "(min-width: 1024px)";

/**
 * Tracks a CSS media query reactively. With no `matchMedia` (static proof render) it returns
 * `true`, matching the desktop layout the static proofs render.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : true,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener?.("change", update);
    return () => mql.removeEventListener?.("change", update);
  }, [query]);
  return matches;
}

/**
 * Whether the window is at desktop width. A saved rail width is a desktop choice: on a phone
 * the bot list and its foot keep their names, search and usage (Sol's review of #484). With
 * no `matchMedia` (static proof render) it says desktop, which is what the proof shows.
 */
export function useIsDesktop(): boolean {
  return useMediaQuery(DESKTOP_QUERY);
}

/**
 * Where the bot column remembers its width (per browser, like the theme). OB-86 folded the
 * chats column into the bot list, so a stored chats width is simply never read again.
 */
export const BOTS_WIDTH_KEY = "boky.sidebar.bots.width";

/** The width rules one column follows. */
export interface ColumnSize {
  /** The width it starts at, and what a double-click goes back to. */
  default: number;
  /** The narrowest expanded width; anything narrower is the rail. */
  min: number;
  /** The widest it can be dragged, so the chat keeps room. */
  max: number;
  /** The icon rail's width: the collapsed column. */
  rail: number;
  /** How far the arrow keys move it. */
  step: number;
}

/** The browser storage the hook reads; injectable so a test owns it. */
export interface WidthStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A column's remembered width, resolved to an allowed one. */
export function resolveWidth(width: number, size: ColumnSize): number {
  if (!Number.isFinite(width) || width <= 0) return size.default;
  if (width < size.min) return size.rail;
  return Math.min(size.max, Math.max(size.min, Math.round(width)));
}

/** One keyboard step: left past the narrowest expanded width snaps to the rail. */
export function stepWidth(
  width: number,
  direction: -1 | 1,
  size: ColumnSize,
): number {
  // From the rail only a rightward step has anywhere to go.
  if (width <= size.rail) return direction === 1 ? size.min : size.rail;
  return resolveWidth(width + direction * size.step, size);
}

function browserStorage(): WidthStore | undefined {
  try {
    // A static render (the visual proof) has no window; the proof passes `initialWidth`.
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    // Private mode can refuse the property itself, not just its calls.
    return undefined;
  }
}

export interface ColumnWidth {
  /** The width to draw: the rail's while collapsed. */
  width: number;
  /** True while the column is its icon rail. */
  rail: boolean;
  /** Set a width; narrower than `min` snaps to the rail, wider than `max` clamps. */
  setWidth: (next: number) => void;
  /** Back to the default width, expanded. */
  reset: () => void;
  /** Rail to the last expanded width (or the default), and back. */
  toggle: () => void;
}

/**
 * OB-71: one column's width, remembered in `key`. The last expanded width is kept in a ref so
 * collapsing and expanding again does not lose the width the user chose.
 */
export function useColumnWidth(
  key: string,
  size: ColumnSize,
  options: {
    /** Injectable storage; `null` means none (a test of the fallback). */
    storage?: WidthStore | null | undefined;
    /** The first paint's width, over the stored one. Used by the visual proof. */
    initialWidth?: number | undefined;
  } = {},
): ColumnWidth {
  const storage =
    options.storage === undefined
      ? browserStorage()
      : (options.storage ?? undefined);
  const [width, setWidthState] = useState<number>(() => {
    if (options.initialWidth !== undefined)
      return resolveWidth(options.initialWidth, size);
    let stored: string | null = null;
    try {
      stored = storage?.getItem(key) ?? null;
    } catch {
      // A storage that refuses reads is the same as no storage.
    }
    // A number the column can take, or the default: hand-edited junk is never a width.
    const parsed = stored === null ? Number.NaN : Number(stored);
    return Number.isFinite(parsed) && parsed > 0
      ? resolveWidth(parsed, size)
      : size.default;
  });
  const expanded = useRef(width > size.rail ? width : size.default);

  const apply = useCallback(
    (next: number) => {
      const resolved = resolveWidth(next, size);
      if (resolved > size.rail) expanded.current = resolved;
      setWidthState(resolved);
      try {
        storage?.setItem(key, String(resolved));
      } catch {
        // Private-mode storage: the column still resizes for this render.
      }
    },
    [key, size, storage],
  );

  return {
    width,
    rail: width <= size.rail,
    setWidth: apply,
    reset: () => apply(size.default),
    toggle: () => apply(width <= size.rail ? expanded.current : size.rail),
  };
}

/**
 * OB-71: the handle on a column's right edge. `role="separator"` with a value, as the
 * ARIA practice says: Arrow keys step it, Home is the rail, End the widest, and a pointer
 * drag holds the pointer so a fast drag does not fall off the 8px handle.
 */
export function ColumnResizeHandle({
  label,
  size,
  width,
  controls,
  onResize,
  onReset,
}: {
  /** What the handle resizes, e.g. "Resize the bot list". */
  label: string;
  size: ColumnSize;
  width: number;
  /** The id of the column this handle resizes. */
  controls: string;
  onResize: (next: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<
    { pointerId: number; startX: number; startWidth: number } | undefined
  >(undefined);
  const collapsed = width <= size.rail;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // happy-dom and older browsers may not implement capture; the move handlers still work.
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // No capture: a pointer that leaves the handle ends the drag instead.
    }
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      // From the rail the first rightward pixel is already an expanded column.
      startWidth: collapsed ? size.min : width,
    };
    event.currentTarget.focus();
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    onResize(active.startWidth + (event.clientX - active.startX));
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // It was never captured (see above).
    }
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      onResize(stepWidth(width, event.key === "ArrowLeft" ? -1 : 1, size));
    } else if (event.key === "Home") {
      event.preventDefault();
      onResize(size.rail);
    } else if (event.key === "End") {
      event.preventDefault();
      onResize(size.max);
    }
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: an adjustable separator is a splitter widget, not a thematic break; `<hr>` carries no children or values.
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuenow={width}
      aria-valuemin={size.rail}
      aria-valuemax={size.max}
      aria-valuetext={collapsed ? "Icon rail" : `${width} pixels`}
      tabIndex={0}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className="group absolute inset-y-0 -right-1 z-10 hidden w-2 cursor-col-resize touch-none hover:bg-accent/30 focus-visible:bg-accent/30 md:block"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border"
      />
    </div>
  );
}

/** The width a column is drawn at, as the class and inline variable its element needs. */
export function columnStyle(width: number): CSSProperties {
  return { "--col-w": `${width}px` } as CSSProperties;
}
