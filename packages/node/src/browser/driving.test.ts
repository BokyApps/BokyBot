/**
 * RD-01: while a person drives a profile's page, the bot's own browser calls on that same
 * profile are refused ("paused: the person is driving") instead of queueing behind the
 * handover. The rule is the node's own; a Hub cannot talk it away.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserHelpId,
  DeviceId,
  TakeoverViewport,
  ToolCallId,
  ToolDef,
} from "@bokybot/protocol";
import { createPersonSession, type PersonLink } from "../person.ts";
import {
  BROWSER_ACTIONS,
  type BrowserContext,
  type BrowserLauncher,
  type BrowserPage,
  browserTool,
  registerBrowserTool,
} from "./browser.ts";
import type { TakeoverDriver } from "./takeover.ts";

const CALL = "call_driving01" as ToolCallId;
const HELP = "bhp_driving01" as BrowserHelpId;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}

const page: BrowserPage = {
  goto: async () => {},
  click: async () => {},
  fill: async () => {},
  press: async () => {},
  innerText: async () => "page",
  title: async () => "Page",
  url: () => "https://example.test/",
  screenshot: async () => {},
  close: async () => {},
  takeover: async (): Promise<TakeoverDriver> => ({
    start: async (_v: TakeoverViewport) => {},
    stop: async () => {},
    dispatch: async () => {},
    close: async () => {},
  }),
};

const context: BrowserContext = {
  newPage: async () => page,
  close: async () => {},
};
const launch: BrowserLauncher = async () => context;

type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

function harness() {
  const root = mkdtempSync(join(tmpdir(), "boky-driving-"));
  roots.push(root);
  let tool: { def: ToolDef; handler: Handler } | undefined;
  registerBrowserTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Parameters<typeof registerBrowserTool>[0],
    { home: root, profilesDir: join(root, "profiles"), launch },
  );
  const run = (
    args: Record<string, unknown>,
    person: ReturnType<typeof createPersonSession>,
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: CALL,
      deviceId: "dev_driving01" as DeviceId,
      risk: "exec",
      bot: "bot_driving01",
      signal: new AbortController().signal,
      person,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    });
  };
  return { run };
}

function person() {
  const link: PersonLink = {
    open: async () => ({ helpId: HELP, expiresAt: Date.now() + 60_000 }),
    frame: () => true,
    closed: async () => {},
  };
  return createPersonSession({ callId: CALL, link: () => link });
}

describe("RD-01 a profile a person is driving", () => {
  test("the bot's own call on that profile is refused until the handover ends", async () => {
    const h = harness();
    const driver = person();
    const asking = h.run(
      {
        action: "ask_person",
        reason: "a CAPTCHA",
        url: "https://example.test/",
        profile: "default",
      },
      driver,
    );
    // Wait until the tool opened the help (it then holds the profile).
    const until = Date.now() + 2_000;
    while (driver.helpId === undefined && Date.now() < until) {
      await Bun.sleep(5);
    }
    expect(driver.helpId).toBe(HELP);

    const refused = await h.run(
      {
        action: "navigate",
        url: "https://example.test/other",
        profile: "default",
      },
      person(),
    );
    expect(refused.status).toBe("error");
    expect(refused.error?.code).toBe("person_driving");
    expect(refused.error?.message).toBe("paused: the person is driving");

    // Another profile is a different page, so it is not paused.
    const other = await h.run(
      {
        action: "navigate",
        url: "https://example.test/other",
        profile: "work",
      },
      person(),
    );
    expect(other.status).toBe("ok");

    driver.finish(HELP, "cancel");
    const cancelled = await asking;
    expect(cancelled.status).toBe("error");
    expect(cancelled.error?.code).toBe("person_couldnt_help");

    // The handover is over: the same profile runs the bot's call again.
    const again = await h.run(
      {
        action: "navigate",
        url: "https://example.test/other",
        profile: "default",
      },
      person(),
    );
    expect(again.status).toBe("ok");
  });

  test("ask_person without a reason is refused before the page opens", async () => {
    const h = harness();
    const driver = person();
    const out = await h.run(
      {
        action: "ask_person",
        url: "https://example.test/",
        profile: "default",
      },
      driver,
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("missing_reason");
    expect(driver.helpId).toBeUndefined();
  });
});

describe("RD-01 the browser tool's spec", () => {
  test("ask_person is an action with a one-line reason beside it", () => {
    expect(BROWSER_ACTIONS).toContain("ask_person");
    const spec = browserTool.params.shape.reason;
    expect(spec.safeParse("a CAPTCHA").success).toBe(true);
    expect(spec.safeParse("x".repeat(201)).success).toBe(false);
  });
});
