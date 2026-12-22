/**
 * Pure, dependency-free `gui_batch` rules shared by the node (`gui.ts`) and the helper
 * (`helper-batch.ts`): both sides check the same caps and resolve coordinates the same way,
 * because the helper is a separate program that must not trust the node's validation.
 *
 * Nothing here touches the screen, a socket, or Bun: the Hub may load it through `def.ts`.
 */
import {
  BATCH_ESCAPE_GAP_MS,
  type GuiBatchStep,
  type GuiBatchTransform,
  MAX_BATCH_SLEEP_MS,
  MAX_BATCH_STROKE_POINTS,
  MAX_BATCH_TYPE_CHARS,
  MAX_COORD,
} from "./def.ts";

export interface BatchProblem {
  readonly code: string;
  readonly message: string;
}

/** Steps that change what the user's session does, as opposed to a move, sleep or wait. */
export const COMMITTING_STEPS: ReadonlySet<GuiBatchStep["do"]> = new Set([
  "click",
  "stroke",
  "key",
  "hotkey",
  "type",
  "focus",
  "arrange",
]);

export const KEYBOARD_STEPS: ReadonlySet<GuiBatchStep["do"]> = new Set([
  "key",
  "hotkey",
  "type",
]);

/** Steps after which the keyboard focus may legitimately be somewhere new. */
const FOCUS_CHANGING_STEPS: ReadonlySet<GuiBatchStep["do"]> = new Set([
  "click",
  "stroke",
  "focus",
  "arrange",
]);

function isEscape(key: string): boolean {
  return key === "escape" || key === "esc";
}

/** How many Escape presses one step sends (a typed ESC control character counts). */
function escapePresses(step: GuiBatchStep): number {
  switch (step.do) {
    case "key":
      return isEscape(step.key) ? (step.repeat ?? 1) : 0;
    case "hotkey":
      return step.keys.some(isEscape) ? 1 : 0;
    case "type":
      return step.text.split("\u001b").length - 1;
    default:
      return 0;
  }
}

type PointTarget = {
  x?: number | undefined;
  y?: number | undefined;
  window?: string | undefined;
  dx?: number | undefined;
  dy?: number | undefined;
  rx?: number | undefined;
  ry?: number | undefined;
};

/** A pointer step's target, as written: absolute, window-relative, or absent. */
export type TargetSpec =
  | { kind: "none" }
  | { kind: "absolute"; x: number; y: number }
  | { kind: "window"; window: string; dx: number; dy: number }
  | { kind: "window_fraction"; window: string; rx: number; ry: number };

/** Reads a target, or names what is wrong with it. `required` is false only for scroll. */
export function targetOf(
  t: PointTarget,
  required: boolean,
): TargetSpec | BatchProblem {
  const hasXY = t.x !== undefined || t.y !== undefined;
  const hasD = t.dx !== undefined || t.dy !== undefined;
  const hasR = t.rx !== undefined || t.ry !== undefined;
  if (t.window === undefined) {
    if (hasD || hasR) {
      return {
        code: "missing_window",
        message: "dx/dy and rx/ry are window-relative: they need window",
      };
    }
    if (!hasXY) {
      return required
        ? {
            code: "missing_coordinates",
            message: "x/y (or window): this step needs a position",
          }
        : { kind: "none" };
    }
    if (t.x === undefined || t.y === undefined) {
      return {
        code: "missing_coordinates",
        message: "x/y: give both or neither",
      };
    }
    return { kind: "absolute", x: t.x, y: t.y };
  }
  if (hasXY) {
    return {
      code: "conflicting_target",
      message: "x/y are absolute: use dx/dy or rx/ry with window",
    };
  }
  if (hasD && hasR) {
    return {
      code: "conflicting_target",
      message: "use either dx/dy or rx/ry with window, not both",
    };
  }
  if (hasD) {
    return {
      kind: "window",
      window: t.window,
      dx: t.dx ?? 0,
      dy: t.dy ?? 0,
    };
  }
  return {
    kind: "window_fraction",
    window: t.window,
    rx: t.rx ?? 0.5,
    ry: t.ry ?? 0.5,
  };
}

export function isProblem(v: unknown): v is BatchProblem {
  return (
    typeof v === "object" &&
    v !== null &&
    "code" in v &&
    "message" in v &&
    !("kind" in v)
  );
}

/**
 * The batch's cross-field rules and whole-batch caps (SEC-40): rule-only messages, never
 * any of the batch's own text.
 */
export function checkGuiBatch(
  steps: readonly GuiBatchStep[],
): BatchProblem | null {
  let strokePoints = 0;
  let typedChars = 0;
  let sleepMs = 0;
  /** Sleep time since the last Escape press; undefined before the first one. */
  let sinceEscapeMs: number | undefined;
  for (const [index, step] of steps.entries()) {
    const at = `step ${index + 1}`;
    switch (step.do) {
      case "move":
      case "click":
      case "scroll": {
        const target = targetOf(step, step.do !== "scroll");
        if (isProblem(target)) {
          return { code: target.code, message: `${at}: ${target.message}` };
        }
        if (
          step.do === "scroll" &&
          (step.scrollX ?? 0) === 0 &&
          (step.scrollY ?? 0) === 0
        ) {
          return {
            code: "missing_delta",
            message: `${at}: scroll needs scrollX or scrollY`,
          };
        }
        break;
      }
      case "stroke": {
        if ((step.units ?? "px") === "fraction") {
          if (step.window === undefined) {
            return {
              code: "missing_window",
              message: `${at}: units=fraction needs window`,
            };
          }
          if (
            step.points.some(
              ([x = 0, y = 0]) => x < 0 || x > 1 || y < 0 || y > 1,
            )
          ) {
            return {
              code: "out_of_bounds",
              message: `${at}: fraction points must be within 0..1`,
            };
          }
        }
        strokePoints += step.points.length;
        break;
      }
      case "type":
        typedChars += step.text.length;
        break;
      case "sleep":
        sleepMs += step.ms;
        if (sinceEscapeMs !== undefined) sinceEscapeMs += step.ms;
        break;
      default:
        break;
    }
    const escapes = escapePresses(step);
    if (escapes > 1) {
      return {
        code: "escape_burst",
        message: `${at}: repeated Escape presses would mimic the user's kill switch`,
      };
    }
    if (escapes === 1) {
      if (sinceEscapeMs !== undefined && sinceEscapeMs < BATCH_ESCAPE_GAP_MS) {
        return {
          code: "escape_burst",
          message: `${at}: two Escape presses within ${BATCH_ESCAPE_GAP_MS}ms would mimic the user's kill switch`,
        };
      }
      sinceEscapeMs = 0;
    }
  }
  if (strokePoints > MAX_BATCH_STROKE_POINTS) {
    return {
      code: "batch_too_large",
      message: `strokes: at most ${MAX_BATCH_STROKE_POINTS} points per batch`,
    };
  }
  if (typedChars > MAX_BATCH_TYPE_CHARS) {
    return {
      code: "batch_too_large",
      message: `type: at most ${MAX_BATCH_TYPE_CHARS} characters per batch`,
    };
  }
  if (sleepMs > MAX_BATCH_SLEEP_MS) {
    return {
      code: "batch_too_large",
      message: `sleep: at most ${MAX_BATCH_SLEEP_MS}ms per batch`,
    };
  }
  return null;
}

/** Normalized transform: every field filled. */
export interface ResolvedTransform {
  readonly originX: number;
  readonly originY: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export function resolveTransform(
  t: GuiBatchTransform | undefined,
): ResolvedTransform {
  const scaleX = t?.scaleX ?? 1;
  return {
    originX: t?.originX ?? 0,
    originY: t?.originY ?? 0,
    scaleX,
    scaleY: t?.scaleY ?? scaleX,
  };
}

/** An absolute (maybe grid) point on screen, rounded; `null` when off the wire's range. */
export function resolveAbsolute(
  x: number,
  y: number,
  t: ResolvedTransform,
): { x: number; y: number } | null {
  const sx = Math.round(t.originX + x * t.scaleX);
  const sy = Math.round(t.originY + y * t.scaleY);
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  if (sx < 0 || sy < 0 || sx > MAX_COORD || sy > MAX_COORD) return null;
  return { x: sx, y: sy };
}

export interface WindowBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A window-relative point against the window's raw (unclipped) box. */
export function resolveWindowPoint(
  box: WindowBox,
  offset:
    | { kind: "px"; dx: number; dy: number }
    | { kind: "fraction"; rx: number; ry: number },
): { x: number; y: number } {
  if (offset.kind === "px") {
    return {
      x: Math.round(box.x + offset.dx),
      y: Math.round(box.y + offset.dy),
    };
  }
  const w = Math.max(1, box.width);
  const h = Math.max(1, box.height);
  return {
    x: Math.round(box.x + Math.min(w - 1, offset.rx * w)),
    y: Math.round(box.y + Math.min(h - 1, offset.ry * h)),
  };
}

/**
 * Whether keyboard steps may run before anything in the batch could move the focus: those
 * are checked against the pre-batch focus (SEC-40's keyboard guard), the rest at step time.
 */
export function keyboardBeforeFocusChange(
  steps: readonly GuiBatchStep[],
): boolean {
  for (const step of steps) {
    if (KEYBOARD_STEPS.has(step.do)) return true;
    if (FOCUS_CHANGING_STEPS.has(step.do)) return false;
  }
  return false;
}

/** Windows a batch names (window-relative targets, focus, arrange). */
export function windowsNamed(steps: readonly GuiBatchStep[]): Set<string> {
  const out = new Set<string>();
  for (const step of steps) {
    if ("window" in step && typeof step.window === "string") {
      out.add(step.window);
    }
  }
  return out;
}

/** Splits text into chunks of at most `size` code points, never inside a surrogate pair. */
export function chunkText(text: string, size: number): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) {
    out.push(chars.slice(i, i + size).join(""));
  }
  return out;
}
