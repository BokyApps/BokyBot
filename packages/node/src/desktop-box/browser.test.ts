import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { DesktopBoxId, DesktopBoxView } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  type BrowserContext,
  DesktopBrowserError,
} from "../browser/browser.ts";
import { boxName } from "./argv.ts";
import { createBoxBrowser, NO_DESKTOP_BOX } from "./browser.ts";
import { DesktopError, type DesktopManager } from "./manager.ts";

const A = "dsb_aaaaaaaaaaaaaaaaaaaaaaaaaa" as DesktopBoxId;
const B = "dsb_bbbbbbbbbbbbbbbbbbbbbbbbbb" as DesktopBoxId;
const WS_PATH = "/devtools/browser/0b7c7a43-9a31-4d8e-8f1b-3f1c0b2a9d11";

const view = (
  id: DesktopBoxId,
  state: DesktopBoxView["state"],
): DesktopBoxView => ({
  id,
  deviceId: fixtures.ids.pc,
  name: "Desktop",
  state,
  createdAt: 1,
});

interface FakeOptions {
  runtime?: "podman" | null;
  boxes?: DesktopBoxView[];
  /** What `cat DevToolsActivePort` answers, call by call (last one repeats). */
  portFile?: Array<string | null>;
  start?: (id: DesktopBoxId) => Promise<void>;
  launchCode?: number;
}

function fake(options: FakeOptions = {}) {
  let boxes = options.boxes ?? [view(A, "running")];
  const execs: string[][] = [];
  const started: DesktopBoxId[] = [];
  const touched: DesktopBoxId[] = [];
  const portFile = [...(options.portFile ?? [`43345\n${WS_PATH}`])];
  const manager = {
    runtime: async () =>
      options.runtime === undefined ? "podman" : options.runtime,
    reconcile: async () => {},
    views: () => boxes,
    start: async (id: DesktopBoxId) => {
      started.push(id);
      await options.start?.(id);
      boxes = boxes.map((b) => (b.id === id ? { ...b, state: "running" } : b));
      return boxes.find((b) => b.id === id);
    },
    touch: (id: DesktopBoxId) => touched.push(id),
    exec: async (_id: DesktopBoxId, argv: readonly string[]) => {
      execs.push([...argv]);
      if (argv.includes("cat")) {
        const answer =
          portFile.length > 1 ? portFile.shift() : (portFile[0] ?? null);
        return answer === null || answer === undefined
          ? { code: 1, stdout: new Uint8Array(0), stderr: "no such file" }
          : {
              code: 0,
              stdout: new TextEncoder().encode(answer),
              stderr: "",
            };
      }
      if (argv.includes("-d")) {
        return {
          code: options.launchCode ?? 0,
          stdout: new Uint8Array(0),
          stderr: "",
        };
      }
      return { code: 0, stdout: new Uint8Array(0), stderr: "" };
    },
    stream: async () => {
      throw new Error("not in these tests");
    },
  } as unknown as DesktopManager;
  return { manager, execs, started, touched };
}

/**
 * Every bridge a test's connection made: the fake adapter keeps its `release`, and each
 * test ends by calling them, so no listener or socket directory outlives it.
 */
const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) await release();
});
const keep = (_browser: unknown, tab: { release(): Promise<void> }) => {
  releases.push(() => tab.release());
  return CONTEXT;
};

const CONTEXT: BrowserContext = {
  newPage: async () => {
    throw new Error("not in these tests");
  },
  close: async () => {},
};

/** A box browser whose connection answers `answers` in turn (true = connected). */
function boxBrowser(f: ReturnType<typeof fake>, answers: boolean[] = [true]) {
  const endpoints: string[] = [];
  const browser = createBoxBrowser({
    manager: f.manager,
    connect: async (endpoint) => {
      endpoints.push(endpoint);
      const ok = answers.length > 1 ? answers.shift() : answers[0];
      if (!ok) throw new Error("ECONNREFUSED");
      return {} as never;
    },
    adapt: keep,
    sleep: async () => {},
    launchTimeoutMs: 1_000,
  });
  return { browser, endpoints };
}

const open = (browser: ReturnType<typeof boxBrowser>["browser"]) =>
  browser.open({ timeoutMs: 5_000, signal: new AbortController().signal });

async function refusal(p: Promise<unknown>): Promise<DesktopBrowserError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DesktopBrowserError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

const launched = (execs: string[][]) =>
  execs.filter((argv) => argv.includes("-d") && argv.includes("exec"));

describe("RD-04: which box, and its browser", () => {
  test("the running box's browser that already answers is used as is: nothing is started or killed", async () => {
    const f = fake();
    const { browser, endpoints } = boxBrowser(f);
    expect(await open(browser)).toBe(CONTEXT);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]).toMatch(/^ws\+unix:\/\/.+:\/[0-9a-f]{64}$/);
    expect(launched(f.execs)).toHaveLength(0);
    expect(f.execs.some((argv) => argv.includes("pkill"))).toBe(false);
    expect(f.touched).toContain(A);
  });

  test("no box at all is the fixed sentence naming the desktop tool's start action, and nothing runs", async () => {
    const f = fake({ boxes: [] });
    const { browser } = boxBrowser(f);
    const error = await refusal(open(browser));
    expect(error.info).toEqual({ code: "no_desktop", message: NO_DESKTOP_BOX });
    expect(NO_DESKTOP_BOX).toContain("desktop tool's start action");
    expect(f.execs).toHaveLength(0);
  });

  test("no container runtime is said plainly", async () => {
    const f = fake({ runtime: null });
    const { browser } = boxBrowser(f);
    expect((await refusal(open(browser))).info.code).toBe("no_runtime");
  });

  test("a stopped box is started and awaited before its browser is touched", async () => {
    const order: string[] = [];
    const f = fake({
      boxes: [view(A, "stopped")],
      start: async () => {
        order.push("start");
      },
    });
    const { browser } = boxBrowser(f);
    await open(browser);
    expect(f.started).toEqual([A]);
    expect(order).toEqual(["start"]);
    // The first exec (the port file) comes after the start resolved.
    expect(f.execs[0]).toContain(boxName(A));
  });

  test("a box that can't start is its own fixed sentence, never the runtime's text", async () => {
    const f = fake({
      boxes: [view(A, "stopped")],
      start: async () => {
        throw new DesktopError("timeout");
      },
    });
    const { browser } = boxBrowser(f);
    const error = await refusal(open(browser));
    expect(error.info.code).toBe("desktop_timeout");
    expect(error.info.message).toBe(new DesktopError("timeout").message);
  });

  test("two running boxes are refused rather than guessed between", async () => {
    const f = fake({ boxes: [view(A, "running"), view(B, "running")] });
    const { browser } = boxBrowser(f);
    expect((await refusal(open(browser))).info.code).toBe("ambiguous_desktop");
    expect(f.execs).toHaveLength(0);
  });

  test("with one running and one stopped box, the running one is used and the other stays stopped", async () => {
    const f = fake({ boxes: [view(B, "stopped"), view(A, "running")] });
    const { browser } = boxBrowser(f);
    await open(browser);
    expect(f.started).toEqual([]);
    expect(f.touched).toContain(A);
    expect(f.touched).not.toContain(B);
  });

  test("a browser that doesn't answer is reset and started fresh on the desktop, then connected", async () => {
    // A stale port file, then none while the fresh one starts, then its new port.
    const f = fake({
      portFile: [`43345\n${WS_PATH}`, null, null, `43999\n${WS_PATH}`],
    });
    const { browser, endpoints } = boxBrowser(f, [false, true]);
    await open(browser);
    expect(endpoints).toHaveLength(2);
    const kill = f.execs.findIndex((argv) => argv.includes("pkill"));
    const start = f.execs.findIndex(
      (argv) =>
        argv.includes("-d") && argv.includes("--remote-debugging-port=0"),
    );
    expect(kill).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(kill);
  });

  test("a fresh browser that never writes its port is a fixed sentence", async () => {
    let clock = 0;
    const f = fake({ portFile: [null] });
    const browser = createBoxBrowser({
      manager: f.manager,
      connect: async () => ({}) as never,
      adapt: keep,
      sleep: async () => {
        clock += 500;
      },
      now: () => clock,
      launchTimeoutMs: 2_000,
    });
    const error = await refusal(open(browser));
    expect(error.info.code).toBe("browser_start_failed");
    expect(error.info.message).not.toContain("no such file");
  });

  test("a launch the runtime refuses is a fixed sentence", async () => {
    const f = fake({ portFile: [null], launchCode: 125 });
    const { browser } = boxBrowser(f);
    const error = await refusal(open(browser));
    expect(error.info.code).toBe("browser_start_failed");
  });
});

describe("RD-04: a cancel while the box's browser is being reached (Sol, #525)", () => {
  test("a cancel during the connect fails it at once, throws cancelled and leaves no bridge", async () => {
    const f = fake();
    const stop = new AbortController();
    let adapted = 0;
    const browser = createBoxBrowser({
      manager: f.manager,
      // A connect that only ends when its transport does, like Playwright's.
      connect: (endpoint) =>
        new Promise((_resolve, reject) => {
          const path = /^ws\+unix:\/\/(.+):\//.exec(endpoint)?.[1] ?? "";
          const poll = setInterval(() => {
            if (!existsSync(path)) {
              clearInterval(poll);
              reject(new Error("socket hang up"));
            }
          }, 5);
          setTimeout(() => stop.abort(), 20);
        }),
      adapt: (...args) => {
        adapted += 1;
        return keep(...args);
      },
      sleep: async () => {},
    });
    const error = await refusal(
      browser.open({ timeoutMs: 5_000, signal: stop.signal }),
    );
    expect(error.info.code).toBe("cancelled");
    expect(adapted).toBe(0);
    // No fresh browser is started for a cancelled call.
    expect(launched(f.execs)).toHaveLength(0);
  });

  test("a cancel that lands as the connect succeeds disconnects again and adapts nothing", async () => {
    const f = fake();
    const stop = new AbortController();
    let disconnected = 0;
    const browser = createBoxBrowser({
      manager: f.manager,
      connect: async () => {
        stop.abort();
        return {
          close: async () => {
            disconnected += 1;
          },
        } as never;
      },
      adapt: keep,
      sleep: async () => {},
    });
    const error = await refusal(
      browser.open({ timeoutMs: 5_000, signal: stop.signal }),
    );
    expect(error.info.code).toBe("cancelled");
    expect(disconnected).toBe(1);
    expect(releases).toHaveLength(0);
  });

  test("an already-cancelled call touches no box at all", async () => {
    const f = fake({ boxes: [view(A, "stopped")] });
    const stop = new AbortController();
    stop.abort();
    const { browser } = boxBrowser(f);
    const error = await refusal(
      browser.open({ timeoutMs: 5_000, signal: stop.signal }),
    );
    expect(error.info.code).toBe("cancelled");
    expect(f.started).toEqual([]);
    expect(f.execs).toEqual([]);
  });
});

describe("RD-06: the hand-off surface a browser ask_person in the box uses", () => {
  test("boxId names the box open picked, and the hold touches the box and tells the idle sweep", async () => {
    const f = fake();
    const active: [DesktopBoxId, boolean][] = [];
    const browser = createBoxBrowser({
      manager: f.manager,
      connect: async () => ({}) as never,
      adapt: keep,
      sleep: async () => {},
      launchTimeoutMs: 1_000,
      onHandoffActive: (boxId, on) => {
        active.push([boxId, on]);
      },
    });
    expect(browser.handoff.boxId()).toBeUndefined();
    await browser.open({
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(browser.handoff.boxId()).toBe(A);
    // The hold counts as use (RD-05's rule), so the box is not stopped while the
    // person has it, and the sweep hears the same bracket the desktop tool makes.
    const touchedBefore = f.touched.length;
    browser.handoff.hold(A, true);
    expect(active).toEqual([[A, true]]);
    expect(f.touched).toHaveLength(touchedBefore + 1);
    browser.handoff.hold(A, false);
    expect(active).toEqual([
      [A, true],
      [A, false],
    ]);
    expect(f.touched).toHaveLength(touchedBefore + 2);
  });
});
