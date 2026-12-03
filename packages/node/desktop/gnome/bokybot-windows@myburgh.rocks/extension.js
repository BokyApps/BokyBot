// SPDX-License-Identifier: AGPL-3.0-only
// BokyBot — Copyright (c) 2026 Sarel Myburgh
/**
 * The GNOME Shell half of the Wayland window list (RA-11b).
 *
 * GNOME gives a sandboxed app screenshots and input through the XDG portals, but no
 * window list, and the node refuses every GUI action until it has one (SEC-40: a
 * password manager or banking app on screen must never be clicked or captured). A Shell
 * extension is the only place the list exists on GNOME, so it goes out over D-Bus:
 *
 *   bus:      the session bus, on the Shell's own connection
 *   path:     /rocks/myburgh/BokyBot/Windows
 *   interface rocks.myburgh.BokyBot.Windows
 *   method:   List() -> (s json)
 *
 * The reply is `{ "windows": [...], "displays": [...] }`, with windows bottom-first by
 * stacking order and `stack` numbered 0..n-1 (the node reverses it). Shaping lives in
 * `windows.js`, which is plain objects in and JSON-ready objects out, so it has a test;
 * this file only reads `Meta.Window` and answers D-Bus.
 *
 * Nothing here decides what is safe: the deny-list is the node's (`gui/guard.ts`), and a
 * window this list can't describe still goes out with an empty app, which the deny-list
 * treats as protected.
 */

import Gio from "gi://Gio";
import Meta from "gi://Meta";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import { shapeWindowList } from "./windows.js";

const OBJECT_PATH = "/rocks/myburgh/BokyBot/Windows";

const INTERFACE_XML = `
<node>
  <interface name="rocks.myburgh.BokyBot.Windows">
    <method name="List">
      <arg type="s" direction="out" name="json"/>
    </method>
  </interface>
</node>`;

/**
 * The `Meta.WindowType` values that are not windows a click lands in, in the node's words.
 * Everything else (normal, dialogs, utility windows, and any type a later Shell adds) is
 * listed: a window the list can't see is one the deny-list can't protect.
 */
const SKIPPED_TYPES = new Map([
  [Meta.WindowType.DESKTOP, "desktop"],
  [Meta.WindowType.DOCK, "dock"],
  [Meta.WindowType.DROPDOWN_MENU, "menu"],
  [Meta.WindowType.POPUP_MENU, "menu"],
  [Meta.WindowType.MENU, "menu"],
  [Meta.WindowType.TOOLTIP, "tooltip"],
  [Meta.WindowType.NOTIFICATION, "notification"],
  [Meta.WindowType.COMBO, "menu"],
  [Meta.WindowType.DND, "dnd"],
]);

/** The Shell's window type as a word; `windows.js` lists all but the skipped ones. */
function typeName(window) {
  return SKIPPED_TYPES.get(window.get_window_type()) ?? "normal";
}

/**
 * Whether a point on this screen could land in the window: it must be showing on its own
 * workspace, and that workspace must be the active one. A window on another workspace is
 * not on screen, and an always-on-top one from there would otherwise sit "above" a vault
 * at the same coordinates and take a click meant for it.
 */
function showing(window) {
  const workspace = global.workspace_manager.get_active_workspace();
  return (
    window.showing_on_its_workspace() &&
    (window.is_on_all_workspaces() || window.located_on_workspace(workspace))
  );
}

/** One window as plain data. Throws only if the running Shell lacks a method. */
function readWindow(window, stack) {
  const frame = window.get_frame_rect();
  return {
    id: window.get_id(),
    appId: window.get_gtk_application_id(),
    wmClass: window.get_wm_class(),
    title: window.get_title(),
    pid: window.get_pid(),
    type: typeName(window),
    overrideRedirect: window.is_override_redirect(),
    focused: window.has_focus(),
    minimized: window.minimized,
    showing: showing(window),
    monitor: window.get_monitor(),
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    stack,
  };
}

/**
 * Every window the Shell knows, bottom-first by stacking. A window that throws while
 * being read is kept as an empty one instead of dropped: an empty app counts as
 * protected, so the failure is a refusal (the safe side), not a blind action.
 */
function readWindows() {
  const display = global.display;
  const ordered = display.sort_windows_by_stacking(display.list_all_windows());
  const windows = [];
  for (let stack = 0; stack < ordered.length; stack++) {
    const window = ordered[stack];
    try {
      windows.push(readWindow(window, stack));
    } catch {
      windows.push({ id: `window-${stack}`, type: "normal", stack });
    }
  }
  return windows;
}

/** The monitors as displays. GNOME has no name for a monitor here, only its box. */
function readMonitors() {
  const display = global.display;
  const primary = display.get_primary_monitor();
  const monitors = [];
  for (let index = 0; index < display.get_n_monitors(); index++) {
    const geometry = display.get_monitor_geometry(index);
    monitors.push({
      id: String(index),
      x: geometry.x,
      y: geometry.y,
      width: geometry.width,
      height: geometry.height,
      primary: index === primary,
    });
  }
  return monitors;
}

export default class BokyBotWindowsExtension extends Extension {
  enable() {
    this._exported = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, {
      // One out argument, so the wrapper hands the single string back as it is.
      List: () =>
        JSON.stringify(shapeWindowList(readWindows(), readMonitors())),
    });
    this._exported.export(Gio.DBus.session, OBJECT_PATH);
  }

  disable() {
    if (this._exported) {
      this._exported.unexport();
      this._exported = null;
    }
  }
}
