/**
 * Abuse cases for N-10, the node's `browser` tool. TASKS.md rule 6.
 *
 * `browser` is exec-risk inside the user's own browser profiles, so these
 * tests are about the boundaries policy can't see once a call is approved:
 *
 * - only http(s) ever opens: `file:`, `javascript:`, `data:` and friends are
 *   refused before anything launches, and the browser choice is an enum, never
 *   a flag smuggled through another parameter;
 * - profiles stay in their directory: traversal names are refused, and the
 *   tool takes no output path, so a call cannot aim screenshots anywhere;
 * - error text never echoes the selector, URL or page content it refers to;
 * - calls on one profile serialize, so a second call cannot race the first
 *   inside one Chromium profile lock.
 *
 * Playwright itself is faked: CI has neither a browser nor desktop libraries,
 * and the boundary under test is what the node asks for, not what Chromium does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  type BrowserContext,
  type BrowserLauncher,
  type BrowserPage,
  browserTool,
  type LaunchOptions,
  registerBrowserTool,
} from "@bokybot/node";
import type { BotId, DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

class FakePage implements BrowserPage {
  async goto(): Promise<void> {}
  async click(): Promise<void> {}
  async fill(): Promise<void> {}
  async press(): Promise<void> {}
  async innerText(): Promise<string> {
    return "text";
  }
  async title(): Promise<string> {
    return "t";
  }
  url(): string {
    return "https://example.com/";
  }
  async screenshot(): Promise<void> {}
  async close(): Promise<void> {}
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

function sandbox(launch?: BrowserLauncher) {
  const home = mkdtempSync(join(tmpdir(), "n10-sec-home-"));
  homes.push(home);
  const launched: string[][] = [];
  let tool: { def: ToolDef; handler: Handler } | undefined;
  const defaultLaunch: BrowserLauncher = async (options) => {
    launched.push([options.profileDir, String(options.headless)]);
    const page = new FakePage();
    return {
      newPage: async () => page,
      close: async () => {},
    } satisfies BrowserContext;
  };
  registerBrowserTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Parameters<typeof registerBrowserTool>[0],
    { home, launch: launch ?? defaultLaunch },
  );
  const run = (
    args: Record<string, unknown>,
    signal = new AbortController().signal,
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_browserab1" as ToolCallId,
      deviceId: "dev_browserab1" as DeviceId,
      risk: "exec",
      // N-10: the Hub's bot; the tool opens a profile inside that bot's own directory.
      bot: "bot_browserab1" as BotId,
      signal,
      progress: () => {},
    });
  };
  return { home, launched, run };
}

describe("SEC N-10: only http(s) ever opens", () => {
  test("dangerous schemes are refused before anything launches", async () => {
    const s = sandbox();
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(document.cookie)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "about:config",
      "chrome://settings",
      "view-source:https://example.com",
    ]) {
      expect(await s.run({ action: "navigate", url })).toMatchObject({
        status: "error",
        error: { code: "bad_url" },
      });
    }
    expect(s.launched).toHaveLength(0);
  });

  test("the browser choice is an enum; flags cannot ride along", () => {
    expect(() =>
      sandbox().run({ action: "navigate", browser: "--no-sandbox" }),
    ).toThrow();
    expect(() =>
      sandbox().run({
        action: "navigate",
        url: "https://example.com/x",
        browser: "chrome; rm -rf /",
      }),
    ).toThrow();
  });
});

describe("SEC N-10: profiles and screenshots stay put", () => {
  test("traversal profile names are refused", async () => {
    const s = sandbox();
    for (const profile of [
      "..",
      "../evil",
      "a/../../b",
      "/tmp/evil",
      ".",
      "x/./y",
    ]) {
      expect(
        await s.run({
          action: "navigate",
          url: "https://example.com",
          profile,
        }),
      ).toMatchObject({ status: "error", error: { code: "bad_profile" } });
    }
    expect(s.launched).toHaveLength(0);
  });

  test("the tool takes no output path: screenshots go where the node puts them", () => {
    const params = (
      browserTool.spec.params as { properties: Record<string, unknown> }
    ).properties;
    expect(Object.keys(params).sort()).toEqual(
      [
        "action",
        "browser",
        // SV-06: a login's values and sites, sent only by the Hub's sign-in tools. They are
        // still no output path; a model that passes its own gets no vault value.
        "code",
        // SV-08: the rpId and the one stored credential, sent only by the Hub's passkey
        // tools. Neither is an output path.
        "credential",
        // SV-08: the button that starts a passkey prompt, inside the same call.
        "click",
        // SV-07: a card's values and its approved merchant origin, sent only by the Hub's
        // `vault_fill_card`. Same rule: no output path, and no value a model has.
        "cardholderName",
        "expMonth",
        "expYear",
        "number",
        "origin",
        "securityCode",
        // RD-04: which browser (the desktop box's own) — a boolean, never a path.
        "desktop",
        "headless",
        "password",
        "profile",
        // RD-01: the one line on the "needs your help" card. Shown as text, never a path.
        "reason",
        "rpId",
        "selector",
        "sites",
        "submit",
        "text",
        "timeoutMs",
        "url",
        "username",
      ].sort(),
    );
  });
});

describe("SEC N-10: errors name the rule, never the content", () => {
  test("a failing action does not echo the selector or page", async () => {
    const s = sandbox(async () => {
      throw new Error("waiting for selector `#secret-token` failed");
    });
    const out = await s.run({ action: "click", selector: "#secret-token" });
    expect(out.status).toBe("error");
    expect(JSON.stringify(out)).not.toContain("#secret-token");
  });
});

describe("SEC-32: a page's downloads are quarantined", () => {
  test("downloads land in a node-owned dir, never the profile or the user's Downloads", async () => {
    // T8.07: a page must not be able to write into the profile it was fetched
    // from (next to its cookies) or the user's real Downloads directory.
    const seen: LaunchOptions[] = [];
    let modeAtLaunch = 0;
    const s = sandbox(async (options) => {
      seen.push(options);
      modeAtLaunch = statSync(options.downloadsDir).mode & 0o777;
      const page = new FakePage();
      return {
        newPage: async () => page,
        close: async () => {},
      } satisfies BrowserContext;
    });
    const out = await s.run({
      action: "navigate",
      url: "https://example.com",
      profile: "bot-a",
    });
    expect(out.status).toBe("ok");
    const opts = seen[0];
    if (!opts) throw new Error("not launched");
    expect(opts.downloadsDir).not.toBe(opts.profileDir);
    expect(opts.downloadsDir.startsWith(opts.profileDir + sep)).toBe(false);
    expect(opts.downloadsDir).not.toContain(`${sep}Downloads`);
    // A private directory made for this call (not a guessable shared /tmp name
    // another local user could pre-create), and reclaimed after it: a long-lived
    // node does not accumulate page-written, attacker-influenced bytes.
    if (process.platform !== "win32") expect(modeAtLaunch).toBe(0o700);
    expect(existsSync(opts.downloadsDir)).toBe(false);
  });

  test("two calls on one profile never share a quarantine", async () => {
    const dirs: string[] = [];
    const s = sandbox(async (options) => {
      dirs.push(options.downloadsDir);
      const page = new FakePage();
      return {
        newPage: async () => page,
        close: async () => {},
      } satisfies BrowserContext;
    });
    await s.run({ action: "navigate", url: "https://example.com" });
    await s.run({ action: "navigate", url: "https://example.com" });
    expect(dirs).toHaveLength(2);
    expect(dirs[0]).not.toBe(dirs[1]);
  });
});

describe("SEC-32: each profile name is its own directory", () => {
  test("two profile names never share a directory", async () => {
    // Isolation between bots rests on each name mapping to its own directory
    // under the node's profiles dir (N-10). A name cannot reach a sibling's.
    const seen: string[] = [];
    const s = sandbox(async (options) => {
      seen.push(options.profileDir);
      const page = new FakePage();
      return {
        newPage: async () => page,
        close: async () => {},
      } satisfies BrowserContext;
    });
    await s.run({ action: "navigate", url: "https://example.com" });
    await s.run({
      action: "navigate",
      url: "https://example.com",
      profile: "bot-b",
    });
    expect(seen).toHaveLength(2);
    const [first, second] = seen;
    if (first === undefined || second === undefined)
      throw new Error("not launched");
    expect(first).not.toBe(second);
    expect(join(first, "..")).toBe(join(second, ".."));
  });
});

describe("SEC N-10: one profile, one writer", () => {
  test("a second call on the same profile waits for the first context to close", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    let launches = 0;
    const s = sandbox(async (options) => {
      launches++;
      if (launches === 1) await firstGate;
      order.push(`launch ${options.profileDir}`);
      const page = new FakePage();
      return {
        newPage: async () => page,
        close: async () => {
          order.push(`close ${options.profileDir}`);
        },
      } satisfies BrowserContext;
    });
    const args = {
      action: "navigate",
      url: "https://example.com",
      profile: "p",
    };
    const first = s.run(args);
    // Wait for the first call to hold the profile lock (deadline, not sleep:
    // slow runners need longer than a fixed delay).
    const start = Date.now();
    while (launches === 0 && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(launches).toBe(1);
    const second = s.run(args);
    await new Promise((r) => setTimeout(r, 50));
    // Still one launch: the second call queues behind the lock.
    expect(launches).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(launches).toBe(2);
    expect(order[0]).toMatch(/^launch /);
    expect(order[1]).toMatch(/^close /);
    expect(order[2]).toMatch(/^launch /);
  });
});
