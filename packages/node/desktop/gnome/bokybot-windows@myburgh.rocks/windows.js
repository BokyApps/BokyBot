// SPDX-License-Identifier: AGPL-3.0-only
// BokyBot — Copyright (c) 2026 Sarel Myburgh
/**
 * The pure half of the BokyBot GNOME Shell extension (RA-11b): shape what the Shell's
 * window objects say into the JSON the node's `parseWindowList` reads.
 *
 * Wayland gives no window list to a sandboxed app, and the node needs one before every
 * screenshot or keystroke to refuse password managers and banking apps (SEC-40). GNOME
 * only offers one from inside the Shell, so this extension is that source. The shaping is
 * here, apart from `extension.js`, because GNOME Shell can only be exercised on a real
 * session: this file takes plain objects, so `bun test` can drive it.
 *
 * Plain ESM in `.js`, because GNOME Shell 45+ loads extensions as ES modules and cannot
 * load TypeScript; `windows.d.ts` gives the node's tests the same shape.
 */

/** One window, as `extension.js` reads it off a `Meta.Window`. Everything is optional:
 *  the extension passes through whatever it managed to read. A missing field must never
 *  make the window disappear (a window the list can't see is one the deny-list can't
 *  protect); a missing box refuses the whole report instead. */
/**
 * @typedef {object} RawWindow
 * @property {unknown} [id]            Meta.Window.get_id()
 * @property {unknown} [appId]         Meta.Window.get_gtk_application_id()
 * @property {unknown} [wmClass]       Meta.Window.get_wm_class()
 * @property {unknown} [title]         Meta.Window.get_title()
 * @property {unknown} [pid]           Meta.Window.get_pid()
 * @property {unknown} [type]          "normal" | "dialog" | "modal-dialog" | anything else
 * @property {unknown} [overrideRedirect] Meta.Window.is_override_redirect()
 * @property {unknown} [focused]       Meta.Window.has_focus()
 * @property {unknown} [minimized]     Meta.Window.minimized
 * @property {unknown} [showing]       extension.js: on its workspace and on the active one
 * @property {unknown} [monitor]       Meta.Window.get_monitor()
 * @property {unknown} [x]
 * @property {unknown} [y]
 * @property {unknown} [width]
 * @property {unknown} [height]
 * @property {unknown} [stack]         0 is the bottom of the stack
 */

/** One monitor, as `extension.js` reads it off `Meta.Display`. */
/**
 * @typedef {object} RawMonitor
 * @property {unknown} [id]
 * @property {unknown} [name]
 * @property {unknown} [x]
 * @property {unknown} [y]
 * @property {unknown} [width]
 * @property {unknown} [height]
 * @property {unknown} [primary]
 */

/** The window types that are not windows a click lands in. Every other type is listed,
 *  including one the Shell adds later: a window the list can't see is one the deny-list
 *  can't protect (fail closed). */
const SKIPPED_TYPES = new Set([
  "desktop",
  "dock",
  "menu",
  "tooltip",
  "notification",
  "dnd",
]);

/** The parser's own caps, repeated here so the script never sends what it would refuse
 *  (`window-list.ts` is the authority; these are the source-side bounds). */
const MAX_TITLE = 400;
const MAX_APP = 200;
const MAX_ID = 64;
/** The most windows one report may carry. More is an overflow report, never a cut list:
 *  the window left out may be the password manager the deny-list has to see. */
const MAX_WINDOWS = 200;
const MAX_DISPLAYS = 16;
const MAX_GEOMETRY = 100000;

/**
 * Whether a window belongs in the list. Override-redirect windows (tooltips, menus,
 * drag icons) are drawn outside the window manager's stacking, so they have no place in
 * a list whose order says which window a point lands on.
 */
export function isListableWindow(window) {
  const raw = window || {};
  return !SKIPPED_TYPES.has(String(raw.type)) && raw.overrideRedirect !== true;
}

/** The value as a finite number, or null when it is missing or not one. */
function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** A coordinate inside the range the parser accepts. */
function clamp(number) {
  return Math.max(-MAX_GEOMETRY, Math.min(MAX_GEOMETRY, number));
}

/** A whole number in the range the wire accepts; anything else is the fallback. */
function integer(value, fallback = 0) {
  const number = finite(value);
  if (number === null || !Number.isInteger(number)) return fallback;
  return clamp(number);
}

/**
 * One box as whole pixels, its edges moved outward: left = floor(x), right =
 * ceil(x + width). A fractional size must never round to zero — a zero-sized window is
 * one the guard can't hit, so a protected app would slip through. A missing or
 * non-finite value is null, and the whole report is refused rather than guessed at.
 *
 * @returns {{x: number, y: number, width: number, height: number} | null}
 */
function rectangle(raw) {
  const x = finite(raw.x);
  const y = finite(raw.y);
  const width = finite(raw.width);
  const height = finite(raw.height);
  if (x === null || y === null || width === null || height === null) {
    return null;
  }
  const right = finite(x + width);
  const bottom = finite(y + height);
  if (right === null || bottom === null) return null;
  const left = clamp(Math.floor(x));
  const top = clamp(Math.floor(y));
  return {
    x: left,
    y: top,
    width: clamp(Math.ceil(right)) - left,
    height: clamp(Math.ceil(bottom)) - top,
  };
}

/** A string, cut to `max` so one window's title can't dominate the message. */
function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** The first string that has something in it, so a window with no GTK app id still
 *  names its WM class. */
function firstText(values, max) {
  for (const value of values) {
    const cleaned = text(value, max);
    if (cleaned !== "") return cleaned;
  }
  return "";
}

/**
 * A window id the wire accepts (`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/`). The Shell's id
 * is usually a number, so the common path is `String(n)`; an id it can't use becomes a
 * stable placeholder rather than a reason to hide the window.
 */
function handle(value, fallback) {
  const cleaned = String(value === undefined || value === null ? "" : value)
    .replace(/[^A-Za-z0-9._:-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, MAX_ID);
  return cleaned === "" ? fallback : cleaned;
}

/** The stacking order a window was given, or its place in the array when it has none. */
function order(window, index) {
  const stack = window.stack;
  return Number.isInteger(stack) ? stack : index;
}

function describeWindow(window, index, stack) {
  const raw = window || {};
  const box = rectangle(raw);
  // The caller refuses the whole report: a window the source could not place is not
  // dropped, because the one it drops may be the one the guard must protect.
  if (box === null) return null;
  return {
    id: handle(raw.id, `window-${index}`),
    app: firstText([raw.appId, raw.wmClass], MAX_APP),
    title: text(raw.title, MAX_TITLE),
    pid: integer(raw.pid, 0),
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    focused: raw.focused === true,
    // "Not on screen right now": minimized, or not on the active workspace (`showing`
    // is extension.js's answer). A missing flag keeps the window visible to the guard,
    // the safe side: an unreadable window stays refused rather than skipped.
    minimized: raw.minimized === true || raw.showing === false,
    monitor: integer(raw.monitor, 0),
    stack,
  };
}

/** The monitors as displays, at most {@link MAX_DISPLAYS}. */
function shapeDisplays(monitors) {
  const displaySources = Array.isArray(monitors) ? monitors : [];
  const displays = [];
  for (let index = 0; index < displaySources.length; index++) {
    if (displays.length >= MAX_DISPLAYS) break;
    const monitor = displaySources[index] || {};
    const box = rectangle(monitor) || { x: 0, y: 0, width: 0, height: 0 };
    displays.push({
      id: handle(monitor.id, String(index)),
      name: text(monitor.name, 200),
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      primary: monitor.primary === true,
    });
  }
  return displays;
}

/**
 * Windows bottom-first by stacking order, with `stack` renumbered 0..n-1, and the
 * monitors as displays. Bottom-first is the compositor's own convention; the node's
 * parser reverses it into the topmost-first list the guard reads.
 *
 * The list is all or nothing. More than {@link MAX_WINDOWS} listable windows is an
 * overflow report with no windows, and a window whose box can't be read makes the whole
 * report invalid; the node refuses either one. Cutting the list would hide a window from
 * the deny-list, which is exactly the window it exists for.
 *
 * @param {readonly RawWindow[]} [windows]
 * @param {readonly RawMonitor[]} [monitors]
 */
export function shapeWindowList(windows, monitors) {
  const displays = shapeDisplays(monitors);
  const listable = [];
  const raw = Array.isArray(windows) ? windows : [];
  for (let index = 0; index < raw.length; index++) {
    const window = raw[index];
    if (!isListableWindow(window)) continue;
    listable.push({ window: window || {}, index });
  }
  if (listable.length > MAX_WINDOWS) {
    return { overflow: true, windows: [], displays };
  }
  listable.sort((a, b) => order(a.window, a.index) - order(b.window, b.index));
  const shaped = [];
  for (let stack = 0; stack < listable.length; stack++) {
    const entry = listable[stack];
    const described = describeWindow(entry.window, stack, stack);
    if (described === null) return { invalid: true, windows: [], displays };
    shaped.push(described);
  }
  return { windows: shaped, displays };
}
