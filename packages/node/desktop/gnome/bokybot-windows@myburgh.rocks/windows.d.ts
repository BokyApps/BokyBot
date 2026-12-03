// SPDX-License-Identifier: AGPL-3.0-only
// BokyBot — Copyright (c) 2026 Sarel Myburgh
/**
 * The type side of `windows.js`, which GNOME Shell loads as plain ESM JavaScript. The
 * node's tests import the `.js` through this declaration, so a drift between the two
 * shows up as a type error rather than a silent `undefined`.
 */

export interface GnomeWindowInput {
  id?: unknown;
  appId?: unknown;
  wmClass?: unknown;
  title?: unknown;
  pid?: unknown;
  /** `normal`, `dialog`, `modal-dialog`, or anything else (which is left out). */
  type?: unknown;
  overrideRedirect?: unknown;
  focused?: unknown;
  minimized?: unknown;
  /** True when the window is showing on its workspace and that workspace is active. */
  showing?: unknown;
  monitor?: unknown;
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  /** 0 is the bottom of the stack. */
  stack?: unknown;
}

export interface GnomeMonitorInput {
  id?: unknown;
  name?: unknown;
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  primary?: unknown;
}

export interface GnomeWindow {
  id: string;
  app: string;
  title: string;
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  /** Not on screen right now: minimized, or not on the active workspace. */
  minimized: boolean;
  monitor: number;
  stack: number;
}

export interface GnomeDisplay {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

/**
 * A report is either the list, or a refusal the node must honour as a whole: the source
 * saw too many windows, or could not read a box.
 */
export type GnomeWindowReport =
  | { overflow: true; windows: []; displays: GnomeDisplay[] }
  | { invalid: true; windows: []; displays: GnomeDisplay[] }
  | { windows: GnomeWindow[]; displays: GnomeDisplay[] };

export function isListableWindow(window?: GnomeWindowInput): boolean;

export function shapeWindowList(
  windows?: readonly GnomeWindowInput[],
  monitors?: readonly GnomeMonitorInput[],
): GnomeWindowReport;
