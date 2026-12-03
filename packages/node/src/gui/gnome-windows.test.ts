import { describe, expect, test } from "bun:test";
import {
  isListableWindow,
  shapeWindowList,
} from "../../desktop/gnome/bokybot-windows@myburgh.rocks/windows.js";
import { windowIsProtected } from "./guard.ts";
import { windowAt } from "./gui.ts";
import { parseWindowList } from "./window-list.ts";

/** A window as `extension.js` reads one off a `Meta.Window`. */
function window(overrides: Record<string, unknown> = {}) {
  return {
    id: 12,
    appId: "org.mozilla.firefox",
    wmClass: "firefox",
    title: "Mozilla Firefox",
    pid: 42,
    type: "normal",
    overrideRedirect: false,
    focused: false,
    minimized: false,
    showing: true,
    monitor: 0,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    stack: 0,
    ...overrides,
  };
}

function monitor(overrides: Record<string, unknown> = {}) {
  return {
    id: 0,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    primary: true,
    ...overrides,
  };
}

describe("shapeWindowList", () => {
  test("every window is listed but the desktop, docks, menus and popups, so the deny-list sees them", () => {
    expect(isListableWindow(window())).toBe(true);
    expect(isListableWindow(window({ type: "dialog" }))).toBe(true);
    expect(isListableWindow(window({ type: "modal-dialog" }))).toBe(true);
    expect(isListableWindow(window({ type: "dock" }))).toBe(false);
    expect(isListableWindow(window({ type: "desktop" }))).toBe(false);
    expect(isListableWindow(window({ overrideRedirect: true }))).toBe(false);
    expect(isListableWindow(window({ type: "menu" }))).toBe(false);
    // A type the Shell adds later is listed: hiding it would blind the deny-list.
    expect(isListableWindow(window({ type: "utility" }))).toBe(true);
  });

  test("windows come out bottom-first by stacking, renumbered from the bottom", () => {
    const { windows } = shapeWindowList([
      window({ id: 30, stack: 10 }),
      window({ id: 10, stack: 0 }),
      window({ id: 20, stack: 5 }),
    ]);
    expect(windows.map((w) => [w.id, w.stack])).toEqual([
      ["10", 0],
      ["20", 1],
      ["30", 2],
    ]);
  });

  test("the focused window is marked, and no other is", () => {
    const { windows } = shapeWindowList([
      window({ id: 1, stack: 1 }),
      window({ id: 2, stack: 0, focused: true }),
    ]);
    expect(windows.map((w) => [w.id, w.focused])).toEqual([
      ["2", true],
      ["1", false],
    ]);
  });

  test("the app falls back from the GTK app id to the WM class, and may be empty", () => {
    const { windows } = shapeWindowList([
      window({ id: 1, stack: 0, appId: "", wmClass: "Navigator" }),
      window({ id: 2, stack: 1, appId: "org.example", wmClass: "example" }),
      window({ id: 3, stack: 2, appId: "", wmClass: "" }),
    ]);
    expect(windows.map((w) => w.app)).toEqual(["Navigator", "org.example", ""]);
  });

  test("a window whose box could not be read refuses the whole report, not just itself", () => {
    // The dropped window could be the password manager, so the source says so and the
    // node refuses the GUI call rather than acting on a list it cannot trust.
    const report = shapeWindowList([
      window({ id: 1 }),
      { type: "normal", stack: 1 },
    ]);
    expect(report).toMatchObject({ invalid: true, windows: [] });
    expect(parseWindowList(JSON.stringify(report))).toBeNull();
  });

  test("the frame box and the monitor are carried through as whole numbers", () => {
    const { windows } = shapeWindowList([
      window({ x: 10, y: 20, width: 300, height: 200, monitor: 1 }),
    ]);
    expect(
      windows.map((w) => [w.x, w.y, w.width, w.height, w.monitor]),
    ).toEqual([[10, 20, 300, 200, 1]]);
  });

  test("a fractional box is moved outward, never rounded to nothing", () => {
    // Plasma 6 reports a QRectF; a width of 800.5 must not become 0, which would leave
    // the guard unable to hit the window.
    const { windows } = shapeWindowList([
      window({ x: 10.5, y: 20.25, width: 800.5, height: 100.5 }),
    ]);
    expect(windows.map((w) => [w.x, w.y, w.width, w.height])).toEqual([
      [10, 20, 801, 101],
    ]);
  });

  test("a non-finite box refuses the report instead of becoming zero-sized", () => {
    for (const broken of [
      { width: Number.NaN },
      { height: Number.POSITIVE_INFINITY },
      { x: Number.NaN },
    ]) {
      const report = shapeWindowList([window(broken)]);
      expect(report).toMatchObject({ invalid: true, windows: [] });
      expect(parseWindowList(JSON.stringify(report))).toBeNull();
    }
  });

  test("geometry is clamped to the range the parser accepts", () => {
    const { windows } = shapeWindowList([
      window({ x: -300_000, y: -300_000, width: 300_000, height: 300_000 }),
    ]);
    expect(windows.map((w) => [w.x, w.y, w.width, w.height])).toEqual([
      [-100_000, -100_000, 100_000, 100_000],
    ]);
  });

  test("a title and an app are cut to the source's caps", () => {
    const { windows } = shapeWindowList([
      window({ title: "t".repeat(600), appId: "a".repeat(400) }),
    ]);
    expect(windows.map((w) => [w.title.length, w.app.length])).toEqual([
      [400, 200],
    ]);
  });

  test("more windows than may be listed is an overflow report, never a cut list", () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      window({ id: i, stack: i }),
    );
    const report = shapeWindowList(many);
    expect(report).toMatchObject({ overflow: true, windows: [] });
    expect(report.displays).toEqual([]);
    expect(parseWindowList(JSON.stringify(report))).toBeNull();
  });

  test("a window on another workspace is marked not shown; unreadable visibility keeps it visible", () => {
    const { windows } = shapeWindowList([
      window({ id: 1, stack: 0, showing: true }),
      window({ id: 2, stack: 1, showing: false }),
      // No `showing` flag (an old Shell, or a window read failed): the guard still sees
      // it, so it can only make a call refuse, never let one through.
      window({ id: 3, stack: 2, showing: undefined }),
    ]);
    expect(windows.map((w) => [w.id, w.minimized])).toEqual([
      ["1", false],
      ["2", true],
      ["3", false],
    ]);
  });

  test("an always-on-top browser on another workspace does not take a click meant for the vault", () => {
    const report = shapeWindowList([
      // Bottom-first: the vault is on the current workspace, the browser above it is not.
      window({
        id: 1,
        stack: 0,
        appId: "org.keepassxc.KeePassXC",
        title: "vault",
        x: 0,
        y: 0,
        width: 1000,
        height: 1000,
        showing: true,
      }),
      window({
        id: 2,
        stack: 1,
        appId: "org.mozilla.firefox",
        title: "Mozilla Firefox",
        x: 0,
        y: 0,
        width: 1000,
        height: 1000,
        showing: false,
      }),
    ]);
    const list = parseWindowList(JSON.stringify(report));
    if (list === null) throw new Error("expected the window list to parse");
    expect(list.windows.map((w) => [w.id, w.minimized])).toEqual([
      ["2", true],
      ["1", false],
    ]);
    const visible = list.windows.filter((w) => !w.minimized);
    const target = windowAt(visible, 10, 10);
    expect(target?.id).toBe("1");
    expect(target !== undefined && windowIsProtected(target)).toBe(true);
  });

  test("monitors become displays, with the primary flag kept", () => {
    const { displays } = shapeWindowList(
      [],
      [monitor({ id: 0 }), monitor({ id: 1, x: 1920, primary: false })],
    );
    expect(displays).toEqual([
      {
        id: "0",
        name: "",
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        primary: true,
      },
      {
        id: "1",
        name: "",
        x: 1920,
        y: 0,
        width: 1920,
        height: 1080,
        primary: false,
      },
    ]);
  });

  test("at most the source's display cap is sent", () => {
    const many = Array.from({ length: 20 }, (_, i) => monitor({ id: i }));
    expect(shapeWindowList([], many).displays.length).toBe(16);
  });

  test("a missing window or monitor array is an empty list, not a crash", () => {
    expect(shapeWindowList()).toEqual({ windows: [], displays: [] });
  });
});
