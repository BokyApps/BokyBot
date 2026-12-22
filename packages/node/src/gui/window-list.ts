/**
 * The compositor's window list, parsed (RA-11b).
 *
 * On Wayland the node gets screenshots and input from the XDG portals and the window
 * list from the compositor: the GNOME Shell extension (`desktop/gnome/…/windows.js`) or
 * a KWin script (`desktop/kwin/bokybot-windows.js.tmpl`). Both send the same JSON,
 * `{ windows, displays }`, and this module turns it into the helper's own types
 * (`GuiWindow`, `GuiDisplay`) so `gui.ts` and the SEC-40 deny-list can read it.
 *
 * Fail closed, every way out: anything that doesn't validate — a field of the wrong type,
 * a list longer than the helper wire allows, a source that reports `overflow` or
 * `invalid`, an id the wire would reject, more than a megabyte of JSON — is `null`, and
 * the caller then refuses the GUI call with `no_window_list` instead of running blind.
 * Truncating a window list would be worse than refusing it: the window left out may be
 * the password manager, so a source with too many windows says so instead of cutting.
 *
 * Two field sets are the compositor's, not the node's: `pid`, `monitor` and `stack` are
 * validated and then dropped (the helper's `GuiWindow` has no place for them; `stack` is
 * consumed to order the list), and a display's `x`/`y` are dropped (`GuiDisplay` has no
 * position). Everything the guard reads — app, title, box, focus, minimized — survives.
 */

import { z } from "zod";
import { MAX_LISTED } from "./def.ts";
import type { GuiDisplay, GuiWindow } from "./helper.ts";

/** The most JSON this will look at: a window list, nowhere near a screenshot. */
export const MAX_WINDOW_LIST_BYTES = 1024 * 1024;

/** A desktop has one display per cable; more than this is not one desktop. */
export const MAX_DISPLAYS = 16;

/**
 * Windows accepted. The helper wire caps its reply at {@link MAX_LISTED} (200), which is
 * under the 256 this source allows: a list that would be refused on the way out is
 * refused here instead. A source with more windows must report `overflow`, never cut.
 */
export const MAX_WINDOWS = Math.min(MAX_LISTED, 256);

/** The helper wire's own caps (`helper.ts`), each under the source's 512/256. */
const MAX_TITLE = 400;
const MAX_APP = 200;
/** A display name in a `GuiDisplay` (200) and in the wire schema. */
const MAX_DISPLAY_NAME = 200;
const MAX_GEOMETRY = 100_000;
/** `pid_t` is a 32-bit signed value; a compositor reports it as a whole number. */
const MAX_PID = 2_147_483_647;

/** An id the helper wire accepts, on both a window and a display. */
const handle = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);

/** A coordinate or a size as the compositor reports it, before the wire's clamp. */
const geometry = z.number().int().min(-MAX_GEOMETRY).max(MAX_GEOMETRY);

const wireWindow = z.object({
  id: handle,
  /** The app's identifier or name. Empty is allowed and counts as protected. */
  app: z.string(),
  title: z.string(),
  pid: z.number().int().min(0).max(MAX_PID).optional(),
  x: geometry,
  y: geometry,
  width: geometry,
  height: geometry,
  focused: z.boolean().optional(),
  minimized: z.boolean().optional(),
  /** Compositor-reported state, passed through where the source knows it. */
  fullscreen: z.boolean().optional(),
  floating: z.boolean().optional(),
  monitor: z.number().int().min(0).max(1024).optional(),
  /** 0 is the bottom of the stack; a higher number is nearer the top. */
  stack: z.number().int().min(0).max(1_000_000).optional(),
});

const wireDisplay = z.object({
  id: handle,
  name: z.string().optional(),
  x: geometry.optional(),
  y: geometry.optional(),
  width: geometry,
  height: geometry,
  primary: z.boolean(),
});

const wireList = z.object({
  /**
   * The source saw more windows than it may send. It sends no windows at all, and the
   * list is refused here: a cut list could be missing the password manager.
   */
  overflow: z.boolean().optional(),
  /** The source could not read a window's box; nothing in the list can be trusted. */
  invalid: z.boolean().optional(),
  windows: z.array(wireWindow).max(MAX_WINDOWS),
  displays: z.array(wireDisplay).max(MAX_DISPLAYS),
});

type WireWindow = z.infer<typeof wireWindow>;
type WireDisplay = z.infer<typeof wireDisplay>;

/**
 * One compositor list as the helper's types, or `null` when anything is off. Never
 * throws: the helper's caller reports a refusal, not a crash.
 */
export function parseWindowList(
  json: string,
): { windows: GuiWindow[]; displays: GuiDisplay[] } | null {
  // A helper that answers with something other than one JSON string is refused before
  // the bytes are even looked at.
  if (typeof json !== "string") return null;
  if (Buffer.byteLength(json, "utf8") > MAX_WINDOW_LIST_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return null;
  }
  const parsed = wireList.safeParse(raw);
  if (!parsed.success) return null;
  // A source that cut its list, or could not describe a window's box, is refused as a
  // whole. Reading an overflow report as an empty desktop would switch the guard off.
  if (parsed.data.overflow === true || parsed.data.invalid === true)
    return null;
  const windows: GuiWindow[] = [];
  for (const window of topFirst(parsed.data.windows)) {
    const shaped = toWindow(window);
    if (shaped !== null) windows.push(shaped);
  }
  return {
    windows,
    displays: parsed.data.displays.map(toDisplay),
  };
}

/**
 * Topmost first, the order `gui.ts` reads (`windowAt` takes the first window under a
 * point, and the keyboard guard the first focused one). The compositors send
 * bottom-first; a source that sends no `stack` is taken to have ordered them already.
 */
function topFirst(windows: readonly WireWindow[]): WireWindow[] {
  const listed = [...windows];
  if (listed.every((window) => window.stack !== undefined)) {
    listed.sort((a, b) => (b.stack ?? 0) - (a.stack ?? 0));
  }
  return listed;
}

function toWindow(window: WireWindow): GuiWindow | null {
  const x = clip(window.x, window.width);
  const y = clip(window.y, window.height);
  // A box with no on-screen area cannot be hit or seen, so it has no place in the list.
  if (x.size <= 0 || y.size <= 0) return null;
  return {
    id: window.id,
    title: clean(window.title, MAX_TITLE),
    app: clean(window.app, MAX_APP),
    x: x.start,
    y: y.start,
    width: x.size,
    height: y.size,
    focused: window.focused === true,
    minimized: window.minimized === true,
    ...(window.fullscreen !== undefined
      ? { fullscreen: window.fullscreen }
      : {}),
    ...(window.floating !== undefined ? { floating: window.floating } : {}),
  };
}

function toDisplay(display: WireDisplay): GuiDisplay {
  const fallback = `Display ${display.id}`;
  return {
    id: display.id,
    name:
      display.name === undefined
        ? fallback
        : clean(display.name, MAX_DISPLAY_NAME) || fallback,
    width: clamp(display.width),
    height: clamp(display.height),
    primary: display.primary,
  };
}

/**
 * The on-screen part of one axis: the origin moves to 0, the far edge stays where it is.
 * Clamping the origin alone would move the box: an 800 px window at x = -400 really spans
 * [-400, 400), while reading it as [0, 800) puts it over a protected window at x = 600
 * and hands that click to a harmless app. `start` is the on-screen origin and `size` is
 * what is left of the box; `size <= 0` means it is entirely off-screen.
 */
function clip(origin: number, extent: number): { start: number; size: number } {
  const start = Math.max(0, origin);
  return { start, size: origin + extent - start };
}

/** The wire has no negative coordinates; a display's size is clamped to its range. */
function clamp(value: number): number {
  return Math.max(0, Math.min(MAX_GEOMETRY, value));
}

/**
 * Screen-derived text, the same rule as `gui.ts`'s: control characters, line and
 * paragraph separators and bidi overrides are stripped, so a title can't forge a fence or
 * render as something other than what it says, and the result is cut to `max`.
 */
function clean(value: string, max: number): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const control =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (control) continue;
    // Checked before the append, so a character outside the BMP can't make the result
    // one code unit longer than the wire's cap.
    if (out.length + char.length > max) break;
    out += char;
  }
  return out.trim();
}
