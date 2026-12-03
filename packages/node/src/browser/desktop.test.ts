/**
 * RD-04: the `browser` tool with `desktop: true` — the same actions, in the desktop box's
 * browser instead of a node-side one. The box side (which box, the CDP bridge) is
 * `desktop-box/browser.test.ts`; this file pins what the tool does with it.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BotId,
  DesktopBoxId,
  DesktopHelpId,
  DeviceId,
  ToolCallId,
  ToolDef,
} from "@bokybot/protocol";
import { DESKTOP_HELP_DONE, DESKTOP_HELP_TIMEOUT } from "@bokybot/protocol";
import {
  createDesktopHandoff,
  type DesktopHandoff,
} from "../desktop-box/handoff.ts";
import {
  type BrowserContext,
  type BrowserLauncher,
  type BrowserPage,
  type DesktopBrowser,
  DesktopBrowserError,
  registerBrowserTool,
} from "./browser.ts";
import type { FillLoginOptions } from "./login.ts";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

/** RD-06: the one box the fake hand-off surface names. */
const BOX = "dsb_rd06box00001" as DesktopBoxId;

function fakePage(log: string[]): BrowserPage {
  return {
    goto: async (url) => {
      log.push(`goto ${url}`);
    },
    click: async (selector) => {
      log.push(`click ${selector}`);
    },
    fill: async () => {},
    press: async () => {},
    innerText: async () => "Box page text.",
    title: async () => "Box Page",
    url: () => "https://shop.example/",
    screenshot: async () => {},
    close: async () => {
      log.push("close page");
    },
    fillLogin: async (options: FillLoginOptions) => {
      log.push(`fillLogin ${options.sites.map((s) => s.host).join(",")}`);
      return {
        ok: true,
        result: {
          filled: ["username", "password"],
          origin: "https://shop.example",
        },
      };
    },
  };
}

/** `"none"`: a node without the desktop extension; `"throws"`: one with no box. */
function harness(
  desktop: "fake" | "throws" | "none" | DesktopBrowser = "fake",
  hooks: { onTabFront?: () => void } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "boky-scratch-rd04-"));
  const log: string[] = [];
  const launches: string[] = [];
  const opened: Array<{ timeoutMs: number }> = [];
  const secrets: string[] = [];
  /** RD-06: what the tool touched, in order, so a hand-off test can read its own flow. */
  const seen: string[] = [];
  let closed = 0;
  const launch: BrowserLauncher = async (options) => {
    launches.push(options.profileDir);
    return { newPage: async () => fakePage(log), close: async () => {} };
  };
  const box: DesktopBrowser =
    typeof desktop === "object"
      ? desktop
      : desktop === "throws"
        ? {
            open: async () => {
              throw new DesktopBrowserError({
                code: "no_desktop",
                message: "There is no desktop box on this device yet.",
              });
            },
            handoff: {
              boxId: () => undefined,
              hold: () => {},
            },
          }
        : {
            open: async (options) => {
              opened.push({ timeoutMs: options.timeoutMs });
              seen.push("browser-open");
              const context: BrowserContext = {
                newPage: async () => {
                  // RD-06: the tool brings its tab to the front before handing over.
                  seen.push("tab-front");
                  hooks.onTabFront?.();
                  return fakePage(log);
                },
                close: async () => {
                  closed += 1;
                },
              };
              return context;
            },
            handoff: {
              boxId: () => BOX,
              // The box id is already in the log line's context; the hold only records
              // when it went on and off.
              hold: (_boxId, active) => {
                seen.push(`hold:${active}`);
              },
            },
          };
  let tool: { def: ToolDef; handler: Handler } | undefined;
  registerBrowserTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Parameters<typeof registerBrowserTool>[0],
    {
      home,
      profilesDir: join(home, "profiles"),
      launch,
      ...(desktop === "none" ? {} : { desktop: box }),
    },
  );
  const run = (
    args: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
    /** RD-06: the call's desktop hand-off slot, as the call manager would provide one. */
    desktop?: DesktopHandoff,
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_rd04000001" as ToolCallId,
      deviceId: "dev_rd04000001" as DeviceId,
      risk: "exec",
      bot: "bot_rd04000001" as BotId,
      signal,
      progress: () => {},
      registerSecret: (value: string) => secrets.push(value),
      registerDigits: (value: string) => secrets.push(value),
      ...(desktop ? { desktop } : {}),
    });
  };
  return {
    run,
    log,
    launches,
    opened,
    secrets,
    seen,
    closed: () => closed,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

describe("RD-04: browser desktop: true", () => {
  test("navigate runs in the box's browser and never launches the node's own", async () => {
    const h = harness();
    try {
      const out = await h.run({
        action: "navigate",
        url: "https://shop.example/",
        desktop: true,
      });
      expect(out.status).toBe("ok");
      expect(out.output).toBe("opened https://shop.example/ — Box Page");
      expect(h.opened).toHaveLength(1);
      expect(h.launches).toHaveLength(0);
      // The call disconnects (the context's close) but never closes the bot's tab: the
      // person sees it when they open the desktop.
      expect(h.closed()).toBe(1);
      expect(h.log).toContain("goto https://shop.example/");
    } finally {
      h.cleanup();
    }
  });

  test("without desktop the node's own browser is used, as before", async () => {
    const h = harness();
    try {
      await h.run({ action: "navigate", url: "https://shop.example/" });
      expect(h.launches).toHaveLength(1);
      expect(h.opened).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a vault fill in the box registers its values as secrets first and reports only fields and origin", async () => {
    const h = harness();
    try {
      const out = await h.run({
        action: "fill_login",
        desktop: true,
        sites: [{ host: "shop.example", match: "domain" }],
        username: "alice@example.test",
        password: "correct horse battery staple",
      });
      expect(out.status).toBe("ok");
      expect(JSON.parse(out.output)).toEqual({
        filled: ["username", "password"],
        origin: "https://shop.example",
      });
      expect(out.output).not.toContain("correct horse");
      expect(h.secrets).toContain("correct horse battery staple");
      expect(h.log).toContain("fillLogin shop.example");
    } finally {
      h.cleanup();
    }
  });

  test("ask_person in the box runs the desktop hand-off and returns the fixed sentence", async () => {
    const h = harness();
    const helpId = "dhf_rd06done001" as DesktopHelpId;
    const closed: string[] = [];
    try {
      const handoff = createDesktopHandoff({
        callId: "call_rd04000001" as ToolCallId,
        link: () => ({
          open: async () => ({
            helpId,
            expiresAt: Date.now() + 10 * 60_000,
          }),
          closed: async (params: {
            callId: ToolCallId;
            helpId: DesktopHelpId;
            outcome: string;
          }) => {
            closed.push(params.outcome);
          },
        }),
      });
      const call = h.run(
        { action: "ask_person", reason: "card details", desktop: true },
        undefined,
        handoff,
      );
      // The person presses Done on the card: a finish that lands before the ask's answer
      // arrives is held and delivered once the help id is known (RD-05's rule).
      handoff.finish(helpId, "done");
      const out = await call;
      expect(out.status).toBe("ok");
      expect(out.output).toBe(DESKTOP_HELP_DONE);
      // The browser was opened and the bot's tab brought to the front *before* the ask,
      // so the person lands on the page the bot is on; the idle hold brackets the wait.
      expect(h.seen.slice(0, 4)).toEqual([
        "browser-open",
        "tab-front",
        "hold:true",
        "hold:false",
      ]);
      expect(h.closed()).toBe(1);
      expect(closed).toEqual(["done"]);
      expect(h.launches).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a person who could not finish, a refused ask and an expired window answer their fixed sentences", async () => {
    const cases: {
      name: string;
      open: () => Promise<{ helpId: DesktopHelpId; expiresAt: number }>;
      finish?: "cancel";
      want: { code: string; message: string };
    }[] = [
      {
        name: "cancel",
        open: async () => ({
          helpId: "dhf_rd06canc001" as DesktopHelpId,
          expiresAt: Date.now() + 10 * 60_000,
        }),
        finish: "cancel",
        want: {
          code: "person_couldnt_help",
          message: "The person could not finish on the desktop.",
        },
      },
      {
        name: "refused",
        open: () => Promise.reject(new Error("refused")),
        want: {
          code: "help_unavailable",
          message: "nobody could be asked to take the desktop over.",
        },
      },
      {
        name: "expired",
        // A window that is already over: the node's own timer ends the wait at once.
        open: async () => ({
          helpId: "dhf_rd06expi001" as DesktopHelpId,
          expiresAt: Date.now() - 1,
        }),
        want: { code: "help_expired", message: DESKTOP_HELP_TIMEOUT },
      },
    ];
    for (const c of cases) {
      const h = harness();
      try {
        const handoff = createDesktopHandoff({
          callId: "call_rd04000001" as ToolCallId,
          link: () => ({
            open: c.open,
            closed: async () => {},
          }),
        });
        const call = h.run(
          { action: "ask_person", reason: "a 2FA code", desktop: true },
          undefined,
          handoff,
        );
        if (c.finish !== undefined) {
          await Bun.sleep(20);
          handoff.finish("dhf_rd06canc001" as DesktopHelpId, c.finish);
        }
        const out = await Promise.race([
          call,
          Bun.sleep(3_000).then(() => undefined),
        ]);
        expect(out, c.name).toBeDefined();
        expect(out?.status, c.name).toBe("error");
        expect(out?.error, c.name).toEqual(c.want);
        // However it ended, the idle hold came off again.
        expect(h.seen.at(-1), c.name).toBe("hold:false");
      } finally {
        h.cleanup();
      }
    }
  });

  test("a run cancelled mid-ask answers that it stopped before the person was asked", async () => {
    const h = harness();
    try {
      const stop = new AbortController();
      const handoff = createDesktopHandoff({
        callId: "call_rd04000001" as ToolCallId,
        link: () => ({
          // An ask that hangs, as an offline Hub would leave it.
          open: () => new Promise(() => {}),
          closed: async () => {},
        }),
      });
      const call = h.run(
        { action: "ask_person", reason: "a CAPTCHA", desktop: true },
        stop.signal,
        handoff,
      );
      await Bun.sleep(20);
      stop.abort();
      const out = await Promise.race([
        call,
        Bun.sleep(2_000).then(() => undefined),
      ]);
      expect(out).toBeDefined();
      expect(out?.error?.code).toBe("cancelled");
      expect(out?.error?.message).toBe(
        "The run stopped before the person was asked.",
      );
      expect(h.seen.at(-1)).toBe("hold:false");
    } finally {
      h.cleanup();
    }
  });

  test("a run cancelled while the bot's tab comes to the front never asks the Hub and lets go at once (Sol, #545)", async () => {
    const stop = new AbortController();
    // The cancel lands during the tab's activation, before the hand-off's own listener is
    // on: an already-aborted signal must still end the call without a Hub reply.
    const h = harness("fake", { onTabFront: () => stop.abort() });
    try {
      let asked = 0;
      const handoff = createDesktopHandoff({
        callId: "call_rd04000001" as ToolCallId,
        link: () => ({
          // An ask that never answers, as a slow or offline Hub would leave it.
          open: () => {
            asked += 1;
            return new Promise(() => {});
          },
          closed: async () => {},
        }),
      });
      const out = await Promise.race([
        h.run(
          { action: "ask_person", reason: "a CAPTCHA", desktop: true },
          stop.signal,
          handoff,
        ),
        Bun.sleep(2_000).then(() => undefined),
      ]);
      expect(out).toBeDefined();
      expect(out?.error?.code).toBe("cancelled");
      expect(asked).toBe(0);
      expect(h.seen.at(-1)).toBe("hold:false");
    } finally {
      h.cleanup();
    }
  });

  test("a call with no desktop hand-off slot says it cannot ask, and touches no browser", async () => {
    const h = harness();
    try {
      const out = await h.run({
        action: "ask_person",
        reason: "a CAPTCHA",
        desktop: true,
      });
      expect(out.status).toBe("error");
      expect(out.error).toEqual({
        code: "unsupported",
        message: "browser: this node cannot ask a person",
      });
      expect(h.opened).toHaveLength(0);
      expect(h.launches).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("the box's own fixed sentence reaches the bot when there is no box", async () => {
    const h = harness("throws");
    try {
      const out = await h.run({
        action: "navigate",
        url: "https://shop.example/",
        desktop: true,
      });
      expect(out.error).toEqual({
        code: "no_desktop",
        message: "There is no desktop box on this device yet.",
      });
      expect(h.launches).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a node without the desktop extension says so instead of falling back to its own browser", async () => {
    const h = harness("none");
    try {
      const out = await h.run({
        action: "navigate",
        url: "https://shop.example/",
        desktop: true,
      });
      expect(out.error?.code).toBe("no_desktop");
      expect(h.launches).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("argument checks run before the box is touched", async () => {
    const h = harness();
    try {
      const out = await h.run({
        action: "navigate",
        url: "javascript:alert(1)",
        desktop: true,
      });
      expect(out.error?.code).toBe("bad_url");
      const missing = await h.run({ action: "fill_login", desktop: true });
      expect(missing.error?.code).toBe("missing_sites");
      expect(h.opened).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("RD-04: a cancel in the box stops the action (Sol, #525)", () => {
  test("a cancel during an action tears the box context down through cancel, not the normal close", async () => {
    const calls: string[] = [];
    let releaseClick: () => void = () => {};
    const box: DesktopBrowser = {
      open: async () => ({
        newPage: async () => ({
          ...fakePage([]),
          // A click that waits for the page, like one on a button that isn't there yet.
          click: () =>
            new Promise<void>((_resolve, reject) => {
              releaseClick = () => reject(new Error("Target page closed"));
            }),
        }),
        close: async () => {
          calls.push("close");
        },
        cancel: async () => {
          calls.push("cancel");
          releaseClick();
        },
      }),
      handoff: {
        boxId: () => BOX,
        hold: () => {},
      },
    };
    const h = harness(box);
    try {
      const stop = new AbortController();
      const call = h.run(
        { action: "click", selector: "#pay", desktop: true },
        stop.signal,
      );
      await Bun.sleep(20);
      stop.abort();
      const out = await call;
      expect(out.status).toBe("cancelled");
      // The cancel came first and is what ended the click; the normal close follows.
      expect(calls[0]).toBe("cancel");
    } finally {
      h.cleanup();
    }
  });

  test("a cancel while the box is still opening returns cancelled and drives nothing", async () => {
    const box: DesktopBrowser = {
      open: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(
              new DesktopBrowserError({
                code: "cancelled",
                message: "browser: cancelled",
              }),
            ),
          );
        }),
      handoff: {
        boxId: () => undefined,
        hold: () => {},
      },
    };
    const h = harness(box);
    try {
      const stop = new AbortController();
      const call = h.run(
        { action: "click", selector: "#pay", desktop: true },
        stop.signal,
      );
      await Bun.sleep(20);
      stop.abort();
      expect((await call).status).toBe("cancelled");
      expect(h.log).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});
