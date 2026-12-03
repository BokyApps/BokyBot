import { describe, expect, test } from "bun:test";
import { windowIsProtected } from "./guard.ts";
import { MAX_DISPLAYS, MAX_WINDOWS, parseWindowList } from "./window-list.ts";

/** A window as the compositor sources send it, with only what a test cares about changed. */
function window(overrides: Record<string, unknown> = {}) {
  return {
    id: "1",
    app: "firefox",
    title: "Mozilla Firefox",
    pid: 42,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    focused: false,
    minimized: false,
    monitor: 0,
    stack: 0,
    ...overrides,
  };
}

function display(overrides: Record<string, unknown> = {}) {
  return {
    id: "0",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    primary: true,
    ...overrides,
  };
}

function json(
  windows: Record<string, unknown>[],
  displays: Record<string, unknown>[] = [display()],
): string {
  return JSON.stringify({ windows, displays });
}

/** The parsed list, failing the test rather than the assertion when it is refused. */
function parsed(source: string) {
  const list = parseWindowList(source);
  if (list === null) throw new Error("expected the window list to parse");
  return list;
}

describe("parseWindowList", () => {
  test("a well-formed list becomes the helper's own window and display types", () => {
    const list = parsed(json([window()]));
    expect(list.windows).toEqual([
      {
        id: "1",
        app: "firefox",
        title: "Mozilla Firefox",
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: false,
        minimized: false,
      },
    ]);
    // `x`/`y` on a display have no home in `GuiDisplay`, and `pid`/`monitor`/`stack`
    // have none in `GuiWindow`: they are validated and dropped, not passed through.
    expect(list.displays).toEqual([
      {
        id: "0",
        name: "Display 0",
        width: 1920,
        height: 1080,
        primary: true,
      },
    ]);
  });

  test("the list comes out topmost first, whatever order the source used", () => {
    const list = parsed(
      json([
        window({ id: "bottom", stack: 0 }),
        window({ id: "top", stack: 2 }),
        window({ id: "middle", stack: 1 }),
      ]),
    );
    expect(list.windows.map((w) => w.id)).toEqual(["top", "middle", "bottom"]);
  });

  test("a source with no stacking numbers keeps the order it sent", () => {
    /** A window as a source that reports no stacking order would send it. */
    const bare = (id: string) => ({
      id,
      app: "firefox",
      title: "",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    const list = parsed(json([bare("first"), bare("second"), bare("third")]));
    expect(list.windows.map((w) => w.id)).toEqual(["first", "second", "third"]);
  });

  test("focus and minimized reach the guard, so keystrokes know their target", () => {
    const list = parsed(
      json([
        window({ id: "1", stack: 1, focused: true }),
        window({ id: "2", stack: 0, minimized: true }),
      ]),
    );
    expect(list.windows.map((w) => [w.id, w.focused, w.minimized])).toEqual([
      ["1", true, false],
      ["2", false, true],
    ]);
  });

  test(`a list of ${MAX_WINDOWS} windows is the most the helper wire takes`, () => {
    const full = Array.from({ length: MAX_WINDOWS }, (_, i) =>
      window({ id: String(i), stack: i }),
    );
    expect(parsed(json(full)).windows.length).toBe(MAX_WINDOWS);
  });

  test("one window over the cap refuses the list instead of cutting a window out", () => {
    const tooMany = Array.from({ length: MAX_WINDOWS + 1 }, (_, i) =>
      window({ id: String(i), stack: i }),
    );
    expect(parseWindowList(json(tooMany))).toBeNull();
  });

  test("more displays than a desktop can have refuses the list", () => {
    const many = Array.from({ length: MAX_DISPLAYS + 1 }, (_, i) =>
      display({ id: String(i), primary: i === 0 }),
    );
    expect(parseWindowList(json([window()], many))).toBeNull();
  });

  test("a title or an app over the wire's cap is cut, not refused", () => {
    const list = parsed(
      json([window({ title: "t".repeat(600), app: "a".repeat(300) })]),
    );
    expect(list.windows.map((w) => [w.title.length, w.app.length])).toEqual([
      [400, 200],
    ]);
  });

  test("control characters and bidi overrides never reach the model", () => {
    const list = parsed(
      json([
        window({
          title: "line\r\nbreak\u0007 \u202eevil\u2066",
          app: "1\u202ePassword",
        }),
      ]),
    );
    expect(list.windows.map((w) => [w.title, w.app])).toEqual([
      ["linebreak evil", "1Password"],
    ]);
  });

  test("a window partly left of the origin is cut, keeping its real right edge", () => {
    const list = parsed(json([window({ x: -400, width: 800 })]));
    // The box really spans [-400, 400); moving it to [0, 800) would put it over a
    // protected window at x = 600.
    expect(list.windows.map((w) => [w.x, w.width])).toEqual([[0, 400]]);
    expect(
      parsed(json([window({ y: -50, height: 600 })])).windows.map((w) => [
        w.y,
        w.height,
      ]),
    ).toEqual([[0, 550]]);
  });

  test("a window with no on-screen area is dropped: it can be neither hit nor seen", () => {
    expect(parsed(json([window({ x: -400, width: 400 })])).windows).toEqual([]);
    expect(parsed(json([window({ y: -10, height: 10 })])).windows).toEqual([]);
    expect(parsed(json([window({ width: 0 })])).windows).toEqual([]);
    expect(parsed(json([window({ height: -5 })])).windows).toEqual([]);
  });

  test("a source that reports overflow is refused, never read as an empty desktop", () => {
    expect(
      parseWindowList(
        JSON.stringify({
          overflow: true,
          windows: [],
          displays: [display()],
        }),
      ),
    ).toBeNull();
    // The flag alone is enough: an empty list with it is still a refusal, because a
    // real empty desktop cannot be told from a cut one.
    expect(
      parseWindowList(
        JSON.stringify({
          overflow: true,
          windows: [window()],
          displays: [display()],
        }),
      ),
    ).toBeNull();
    expect(
      parseWindowList(
        JSON.stringify({
          overflow: false,
          windows: [window()],
          displays: [display()],
        }),
      ),
    ).not.toBeNull();
  });

  test("a source that reports invalid geometry is refused", () => {
    expect(
      parseWindowList(
        JSON.stringify({
          invalid: true,
          windows: [],
          displays: [display()],
        }),
      ),
    ).toBeNull();
  });

  test("a fractional coordinate is refused, not rounded", () => {
    expect(parseWindowList(json([window({ x: 1.5 })]))).toBeNull();
  });

  test("geometry outside the source's range is refused", () => {
    expect(parseWindowList(json([window({ width: 100_001 })]))).toBeNull();
    expect(parseWindowList(json([window({ x: -100_001 })]))).toBeNull();
  });

  test("an id the wire would reject refuses the list, rather than hiding a window", () => {
    expect(parseWindowList(json([window({ id: "1 2" })]))).toBeNull();
    expect(parseWindowList(json([window({ id: "" })]))).toBeNull();
    expect(parseWindowList(json([window({ id: "x".repeat(65) })]))).toBeNull();
  });

  test("a window with no app is kept and reads as protected", () => {
    const list = parsed(json([window({ app: "" })]));
    expect(list.windows.map((w) => w.app)).toEqual([""]);
    // The deny-list fails closed on an unnamed app (`guard.ts`), so the window is not
    // dropped: a dropped window is one a click could land in unseen.
    expect(list.windows.every((w) => windowIsProtected(w))).toBe(true);
  });

  test("a display without a usable name still gets one the wire accepts", () => {
    const list = parsed(
      json(
        [window()],
        [
          display({ id: "3", name: undefined }),
          display({ id: "4", name: "   " }),
          display({ id: "5", name: "n".repeat(300) }),
        ],
      ),
    );
    expect(list.displays.map((d) => d.name)).toEqual([
      "Display 3",
      "Display 4",
      "n".repeat(200),
    ]);
  });

  test("malformed JSON is refused", () => {
    expect(parseWindowList("{not json")).toBeNull();
    expect(parseWindowList("null")).toBeNull();
    expect(parseWindowList("[]")).toBeNull();
    expect(parseWindowList("{}")).toBeNull();
  });

  test("a reply over a megabyte is refused before it is parsed", () => {
    const huge = json([window({ title: "t".repeat(1024 * 1024) })]);
    expect(parseWindowList(huge)).toBeNull();
  });
});
