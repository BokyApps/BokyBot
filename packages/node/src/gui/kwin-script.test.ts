import { describe, expect, test } from "bun:test";
import { windowIsProtected } from "./guard.ts";
import { windowAt } from "./gui.ts";
import { kwinScriptTemplate, renderKwinScript } from "./kwin-script.ts";
import { parseWindowList } from "./window-list.ts";

const SERVICE = "rocks.myburgh.BokyBot";
const TOKEN = "abcdefghijklmnop0123456789-_";

describe("renderKwinScript", () => {
  test("the service and the token arrive as JSON string literals", () => {
    const script = renderKwinScript(SERVICE, TOKEN);
    expect(script).toContain(`var SERVICE = ${JSON.stringify(SERVICE)};`);
    expect(script).toContain(`var TOKEN = ${JSON.stringify(TOKEN)};`);
  });

  test("the rendered script has no placeholder left anywhere", () => {
    const script = renderKwinScript(SERVICE, TOKEN);
    expect(script).not.toContain("__BOKY_SERVICE__");
    expect(script).not.toContain("__BOKY_TOKEN__");
    expect(kwinScriptTemplate()).toContain("__BOKY_SERVICE__");
  });

  test("a service that carries code is refused, and the value is not repeated", () => {
    const hostile = 'rocks.myburgh.BokyBot"; callDBus("evil"); var x = "';
    expect(() => renderKwinScript(hostile, TOKEN)).toThrow("not a D-Bus name");
    try {
      renderKwinScript(hostile, TOKEN);
    } catch (error) {
      expect(error instanceof Error ? error.message : "").not.toContain("evil");
    }
  });

  test("a service that is not a D-Bus name is refused", () => {
    for (const service of [
      "",
      "org",
      "1org.example",
      "org..example",
      "org.example!",
      "o".repeat(256),
      "org.bad name",
    ]) {
      expect(() => renderKwinScript(service, TOKEN)).toThrow(
        "not a D-Bus name",
      );
    }
  });

  test("a unique bus name is accepted too, as the report may come from one", () => {
    expect(renderKwinScript(":1.42", TOKEN)).toContain(
      'var SERVICE = ":1.42";',
    );
  });

  test("a token outside the pattern is refused and never echoed", () => {
    expect(() => renderKwinScript(SERVICE, "")).toThrow("16 to 128 characters");
    for (const token of [
      "short",
      "a".repeat(129),
      'abcdefghijklmnop"; evil(); var x = "',
      "abcdefghijklmnop abcdef",
    ]) {
      expect(() => renderKwinScript(SERVICE, token)).toThrow(
        "16 to 128 characters",
      );
      try {
        renderKwinScript(SERVICE, token);
      } catch (error) {
        expect(error instanceof Error ? error.message : "").not.toContain(
          token,
        );
      }
    }
  });

  test("the rendered script is valid JavaScript that reports to the sink", () => {
    const script = renderKwinScript(SERVICE, TOKEN);
    // Parses as a script: this is what KWin's engine has to be able to load. The script
    // text is our own render, not model or node output, so INV-21's "text is data" does not
    // apply here (RF-07: the gate's semgrep run flagged this; suppressed with a why-comment).
    expect(() => new Function(script)).not.toThrow(); // nosem: bokybot-no-eval
    expect(script).toContain('"/rocks/myburgh/BokyBot/WindowSink"');
    expect(script).toContain('"rocks.myburgh.BokyBot.WindowSink"');
    expect(script).toContain('"Report"');
    expect(script).toContain("workspace.windowList()");
  });
});

const SCREEN = {
  name: "DP-1",
  geometry: { x: 0, y: 0, width: 1920, height: 1080 },
};

/** A window as the fake compositor's `workspace.windowList()` reports one. */
function kwinWindow(overrides: Record<string, unknown> = {}) {
  return {
    internalId: "{aaaa}",
    desktopFileName: "org.mozilla.firefox",
    resourceClass: "firefox",
    caption: "Mozilla Firefox",
    pid: 42,
    frameGeometry: { x: 0, y: 0, width: 800, height: 600 },
    active: true,
    minimized: false,
    hidden: false,
    onAllDesktops: false,
    desktops: [] as unknown[],
    activities: [] as string[],
    normalWindow: true,
    dialog: false,
    stackingOrder: 0,
    output: SCREEN,
    ...overrides,
  };
}

/**
 * Run the rendered script against a fake compositor and return the one report it sent.
 * The workspace globals the script reads (`currentDesktop`, `currentActivity`) are
 * options so a test can put a window on another one.
 */
function runKwin(
  windows: Record<string, unknown>[],
  options: { currentDesktop?: unknown; currentActivity?: string } = {},
): { token: string; json: string } {
  const script = renderKwinScript(SERVICE, TOKEN);
  const workspace = {
    screens: [SCREEN],
    currentDesktop: options.currentDesktop,
    currentActivity: options.currentActivity,
    windowList: () => windows,
  };
  const reports: { token: string; json: string }[] = [];
  const callDBus = (
    _service: string,
    _path: string,
    _iface: string,
    method: string,
    token: string,
    json: string,
  ) => {
    expect(method).toBe("Report");
    reports.push({ token, json });
  };
  // RF-07: running our own rendered script against the fake compositor needs a real
  // evaluator; the text is renderKwinScript's output, never socket/model/node input, so
  // INV-21 does not apply. Suppressed with a why-comment, not by weakening the rule.
  const run = new Function("workspace", "callDBus", "console", script); // nosem: bokybot-no-eval
  run(workspace, callDBus, { error() {} });
  expect(reports).toHaveLength(1);
  return reports[0] ?? { token: "", json: "" };
}

describe("the KWin report against a fake compositor", () => {
  test("it reports a list the parser accepts", () => {
    const report = runKwin([
      kwinWindow({ output: SCREEN }),
      kwinWindow({
        internalId: "{bbbb}",
        desktopFileName: "",
        resourceClass: "plasmashell",
        caption: "panel",
        pid: 1,
        frameGeometry: { x: 0, y: 1080, width: 1920, height: 32 },
        active: false,
        normalWindow: false,
        dock: true,
        stackingOrder: 1,
      }),
    ]);
    expect(report.token).toBe(TOKEN);
    const list = parseWindowList(report.json);
    expect(list?.windows.map((w) => [w.app, w.title, w.focused])).toEqual([
      ["org.mozilla.firefox", "Mozilla Firefox", true],
    ]);
    expect(list?.displays.map((d) => [d.name, d.width, d.primary])).toEqual([
      ["DP-1", 1920, true],
    ]);
  });

  test("a fractional frame is moved outward, never rounded to nothing", () => {
    const list = parseWindowList(
      runKwin([
        kwinWindow({
          frameGeometry: { x: 10.5, y: 20.25, width: 800.5, height: 100.5 },
        }),
      ]).json,
    );
    expect(list?.windows.map((w) => [w.x, w.y, w.width, w.height])).toEqual([
      [10, 20, 801, 101],
    ]);
  });

  test("non-finite geometry refuses the list instead of making a zero-sized window", () => {
    for (const broken of [
      { frameGeometry: { x: 0, y: 0, width: Number.NaN, height: 600 } },
      { frameGeometry: { x: 0, y: 0, width: 800, height: Infinity } },
      { frameGeometry: { x: undefined, y: 0, width: 800, height: 600 } },
    ]) {
      const report = runKwin([kwinWindow(broken)]);
      expect(JSON.parse(report.json)).toMatchObject({
        invalid: true,
        windows: [],
      });
      expect(parseWindowList(report.json)).toBeNull();
    }
  });

  test("more than the window cap is an overflow report, and the list is refused", () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      kwinWindow({ internalId: `{${i}}`, stackingOrder: i }),
    );
    const report = runKwin(many);
    expect(JSON.parse(report.json)).toMatchObject({
      overflow: true,
      windows: [],
    });
    expect(parseWindowList(report.json)).toBeNull();
  });

  test("a topmost browser on another desktop does not take a click from the vault", () => {
    const currentDesktop = { id: 1, name: "Desktop 1" };
    const otherDesktop = { id: 2, name: "Desktop 2" };
    const report = runKwin(
      [
        kwinWindow({
          internalId: "vault",
          desktopFileName: "org.keepassxc.KeePassXC",
          caption: "vault",
          frameGeometry: { x: 0, y: 0, width: 1000, height: 1000 },
          desktops: [currentDesktop],
          stackingOrder: 0,
        }),
        kwinWindow({
          internalId: "browser",
          frameGeometry: { x: 0, y: 0, width: 1000, height: 1000 },
          desktops: [otherDesktop],
          stackingOrder: 1,
        }),
      ],
      { currentDesktop, currentActivity: "activity-1" },
    );
    const list = parseWindowList(report.json);
    if (list === null) throw new Error("expected the window list to parse");
    expect(list.windows.map((w) => [w.id, w.minimized])).toEqual([
      ["browser", true],
      ["vault", false],
    ]);
    const visible = list.windows.filter((w) => !w.minimized);
    const target = windowAt(visible, 10, 10);
    expect(target?.id).toBe("vault");
    expect(target !== undefined && windowIsProtected(target)).toBe(true);
  });
});
