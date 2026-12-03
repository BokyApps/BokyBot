/**
 * RD-04 abuse cases: the bot's browser inside the desktop box (`browser` `desktop: true`).
 * TASKS.md rule 6.
 *
 * The box is the device owner's: their window, their profile, their logins. What must hold:
 * - a run on behalf of anyone but the device's owner (a sharee using a shared device) is
 *   refused `desktop: true` by the Hub's router, from the run's authenticated user and the
 *   device row, before the node hears of it; the same user's plain `browser` call still
 *   works, and the owner's own box call goes through. The vault tools reach the node the
 *   same way, so a sharee's `vault_sign_in desktop: true` is refused too, and that refusal
 *   carries no credential;
 * - a vault fill inside the box runs the same live-origin checks as the node's own
 *   browser: a page off the login's sites (or the card's approved origin) gets nothing,
 *   and the error names the rule, never a value.
 *
 * The router half runs a real Hub and the P-05 fake node. The origin half drives the real
 * fill code on a real Chromium page through the same adapter the box connection uses
 * (`adaptBoxBrowser`), skipped when this machine can't launch Chromium; the gated live test
 * (`tests/e2e/browser-desktop-live.test.ts`) runs it against a real box.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeService,
  createVaultLogins,
  type NodeIdentity,
  type NodeService,
  ToolRouteError,
  VAULT_SIGN_IN_TOOL,
} from "@bokybot/hub";
import {
  captureLogs,
  memoryStorage,
  startTestHub,
  staticAuthenticator,
} from "@bokybot/hub/testing";
import {
  adaptBoxBrowser,
  browserTool,
  type DesktopBrowser,
  registerBrowserTool,
} from "@bokybot/node";
import {
  type BotId,
  DeviceId,
  type DeviceInfo,
  newId,
  type RunId,
  type ToolCallId,
  type ToolDef,
  UserId,
} from "@bokybot/protocol";
import { FakeNode } from "@bokybot/protocol/testing";

const ALICE = UserId.parse("usr_rd04alice000");
const BOB = UserId.parse("usr_rd04bob00000");
/** Alice's PC, shared with Bob: Bob may use its tools, but its desktop box is Alice's. */
const A_PC = DeviceId.parse("dev_rd04alicepc0");
const TOKEN = "rd04-alice-pc-token";
const USERNAME = "alice@example.test";
const PASSWORD = "correct horse battery staple";

const INFO: DeviceInfo = {
  os: "linux",
  osVersion: "Debian 13",
  arch: "x64",
  hostname: "alice-pc",
  username: "alice",
  homeDir: "/home/alice",
  shells: ["bash"],
  tools: [],
  nodeVersion: "0.0.0",
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

async function hub(): Promise<{ nodes: NodeService; node: FakeNode }> {
  const storage = memoryStorage(() => Date.now());
  const t0 = Date.now();
  for (const [id, name] of [
    [ALICE, "Alice"],
    [BOB, "Bob"],
  ] as const) {
    storage.users.create({
      id,
      displayName: name,
      role: "member",
      createdAt: t0,
    });
  }
  storage.devices.create(ALICE, {
    kind: "desktop",
    status: "offline",
    id: A_PC,
    name: "Alice PC",
    sharedWith: [BOB],
    createdAt: t0,
  });
  const { logger } = captureLogs();
  const nodes = createNodeService({
    devices: storage.devices,
    events: { publish: () => {} },
    logger,
  });
  const identity: NodeIdentity = {
    role: "node",
    userId: ALICE,
    deviceId: A_PC,
    deviceName: "alice-pc",
  };
  const server = await startTestHub(
    {},
    {
      authenticator: staticAuthenticator({ [TOKEN]: identity }),
      handler: nodes.handler,
      logger,
    },
  );
  // The node validates with the real `browser` spec, so `desktop` is a known argument.
  const node = await FakeNode.connect({
    url: `ws://127.0.0.1:${server.port}/ws/node`,
    token: TOKEN,
    device: INFO,
    tools: ["browser"],
    toolDefs: [browserTool],
    fixtures: {
      browser: () =>
        JSON.stringify({
          filled: ["username", "password"],
          origin: "https://bank.example",
        }),
    },
  });
  cleanups.push(async () => {
    nodes.close();
    await node.disconnect();
    await server.stop();
    storage.close();
  });
  return { nodes, node };
}

async function refusal(p: Promise<unknown>): Promise<ToolRouteError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolRouteError) return e;
    throw e;
  }
  throw new Error("the call was not refused");
}

const navigate = (desktop?: boolean) => ({
  tool: "browser",
  risk: "exec" as const,
  allowedDevices: "all" as const,
  deviceId: A_PC,
  botId: "bot_rd04bot00001" as BotId,
  args: {
    action: "navigate",
    url: "https://shop.example/",
    ...(desktop === undefined ? {} : { desktop }),
  },
});

describe("RD-04: only the device's owner drives its desktop box", () => {
  test("a sharee's desktop: true is refused by the Hub, and the node never hears of it", async () => {
    const { nodes, node } = await hub();
    const error = await refusal(
      nodes.router.call({ userId: BOB, ...navigate(true) }),
    );
    expect(error.code).toBe("desktop_owner_only");
    expect(error.message).toContain("owner");
    expect(node.calls).toHaveLength(0);
  });

  test("the same sharee's ordinary browser call still reaches the shared device", async () => {
    const { nodes, node } = await hub();
    const result = await nodes.router.call({ userId: BOB, ...navigate() });
    expect(result.status).toBe("ok");
    expect(node.calls).toHaveLength(1);
    // desktop: false is the node's own browser, which a sharee may use.
    await nodes.router.call({ userId: BOB, ...navigate(false) });
    expect(node.calls).toHaveLength(2);
  });

  test("the owner's own desktop: true call goes through", async () => {
    const { nodes, node } = await hub();
    const result = await nodes.router.call({
      userId: ALICE,
      ...navigate(true),
    });
    expect(result.status).toBe("ok");
    expect(node.calls).toHaveLength(1);
    expect(node.calls[0]?.params.args).toMatchObject({ desktop: true });
  });

  test("RD-06: a sharee's ask_person in the box is refused before the node, so no desktop card can open for them", async () => {
    const { nodes, node } = await hub();
    const error = await refusal(
      nodes.router.call({
        userId: BOB,
        ...navigate(true),
        args: {
          ...navigate(true).args,
          action: "ask_person",
          reason: "card details",
        },
      }),
    );
    // The owner-only rule covers the hand-off itself: the box a sharee may not drive is
    // the box they may not be handed (RD-04's rule, unchanged by RD-06).
    expect(error.code).toBe("desktop_owner_only");
    expect(node.calls).toHaveLength(0);
  });

  test("a sharee's vault_sign_in in the box is refused before the node, and the refusal carries no credential", async () => {
    const { nodes, node } = await hub();
    const handle = `vlt_${"a".repeat(26)}`;
    const logins = createVaultLogins({
      // Bob's own login: the vault allows it; only the box is not his.
      items: {
        resolveForBot: () =>
          ({
            item: {
              id: handle,
              name: "Bank",
              sites: [{ host: "bank.example", match: "domain" }],
            },
            values: { type: "login", username: USERNAME, password: PASSWORD },
          }) as never,
      },
      devices: () => ({ resolve: () => A_PC }),
      alwaysAsk: async () => ({ decision: "allow" }),
      router: nodes.router,
      audit: { open: () => 1, close: () => true },
      logger: captureLogs().logger,
    });
    const signIn = logins.tools.find(
      (tool) => tool.def.spec.name === VAULT_SIGN_IN_TOOL,
    );
    if (!signIn) throw new Error("no vault_sign_in");
    const out = await signIn.run(
      {
        item: handle,
        deviceName: "alice-pc",
        url: "https://bank.example/login",
        desktop: true,
      },
      {
        userId: BOB,
        bot: {
          id: "bot_rd04bot00001",
          userId: BOB,
          allowedDevices: "all",
          sandbox: { mode: "host" },
        } as never,
        runId: newId("run") as RunId,
        callId: newId("toolCall") as ToolCallId,
        conversationId: newId("conversation") as never,
        tainted: false,
        signal: new AbortController().signal,
        allowedDevices: "all",
      },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("desktop_owner_only");
    const text = JSON.stringify(out);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(USERNAME);
    expect(node.calls).toHaveLength(0);
  });
});

// ── The live-origin checks, inside a box-connected page ─────────────────────────

/**
 * Playwright is a dependency of `packages/node`, not of `tests/`, so it is loaded through
 * the node package's own copy (as `tests/e2e/desktop-live.test.ts` does).
 */
interface PlaywrightPage {
  url(): string;
  $$eval<T>(selector: string, fn: (elements: unknown[]) => T): Promise<T>;
}
interface PlaywrightContext {
  pages(): PlaywrightPage[];
  close(): Promise<void>;
}
interface Playwright {
  chromium: {
    launch(options: { headless: boolean }): Promise<{ close(): Promise<void> }>;
    launchPersistentContext(
      dir: string,
      options: { headless: boolean; args: string[] },
    ): Promise<PlaywrightContext>;
    connectOverCDP(endpoint: string): Promise<unknown>;
  };
}
const PLAYWRIGHT = "../../packages/node/node_modules/playwright";
const playwright = (await import(PLAYWRIGHT).catch(
  () => null,
)) as Playwright | null;
const chromiumWorks = await (async () => {
  if (playwright === null) return false;
  try {
    const browser = await playwright.chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
})();

const LOGIN_PAGE = `<!doctype html><title>Sign in</title>
<form><input name="username" autocomplete="username" aria-label="Email">
<input name="password" type="password" aria-label="Password">
<input name="cardnumber" autocomplete="cc-number" aria-label="Card number">
<input name="exp" autocomplete="cc-exp" aria-label="Expiry"></form>`;

/** A checkout whose Pay button only appears after `PAY_DELAY_MS`, and reports a press. */
const PAY_DELAY_MS = 1_500;
const PAY_PAGE = `<!doctype html><title>Checkout</title><body><script>
setTimeout(() => {
  const pay = document.createElement("button");
  pay.id = "pay";
  pay.textContent = "Pay";
  pay.onclick = () => fetch("/clicked", { method: "POST" });
  document.body.append(pay);
}, ${PAY_DELAY_MS});
</script></body>`;

describe.skipIf(!chromiumWorks)(
  "RD-04: the box's browser, over CDP, like the real box",
  () => {
    /**
     * A Chromium that outlives each call, as the box's does, reached over CDP per call
     * through the same adapter the box connection uses (`adaptBoxBrowser`). The test holds
     * its own view of the browser (`holder`) to see which tabs are left after a call.
     */
    async function boxTool() {
      if (playwright === null) throw new Error("no playwright");
      const clicks: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
          const path = new URL(request.url).pathname;
          if (path === "/clicked") {
            clicks.push(path);
            return new Response("ok");
          }
          return new Response(path === "/pay" ? PAY_PAGE : LOGIN_PAGE, {
            headers: { "content-type": "text/html" },
          });
        },
      });
      const home = mkdtempSync(join(tmpdir(), "boky-scratch-rd04-sec-"));
      const holder = await playwright.chromium.launchPersistentContext(
        join(home, "box-profile"),
        { headless: true, args: ["--remote-debugging-port=0"] },
      );
      cleanups.push(async () => {
        await holder.close().catch(() => {});
        server.stop(true);
        rmSync(home, { recursive: true, force: true });
      });
      const portFile = join(home, "box-profile", "DevToolsActivePort");
      const cdpPort = await (async () => {
        for (let i = 0; i < 100; i++) {
          const text = await Bun.file(portFile)
            .text()
            .catch(() => "");
          const port = text.split("\n")[0]?.trim();
          if (port) return port;
          await Bun.sleep(50);
        }
        throw new Error("the test browser wrote no DevTools port");
      })();
      const released: number[] = [];
      let tabId: string | undefined;
      const desktop: DesktopBrowser = {
        open: async () => {
          if (playwright === null) throw new Error("no playwright");
          const browser = await playwright.chromium.connectOverCDP(
            `http://127.0.0.1:${cdpPort}`,
          );
          // The real adapter over a real CDP connection: the types live in packages/node.
          return adaptBoxBrowser(browser as never, {
            tabId,
            onTab: (id) => {
              tabId = id;
            },
            release: async () => {
              released.push(Date.now());
            },
          });
        },
        // RD-06: this live test never hands off, so its hold surface is inert.
        handoff: {
          boxId: () => undefined,
          hold: () => {},
        },
      };
      let tool:
        | {
            def: ToolDef;
            handler: (
              args: unknown,
              ctx: unknown,
            ) => Promise<{
              status: string;
              output: string;
              error?: { code: string; message: string };
            }>;
          }
        | undefined;
      registerBrowserTool(
        {
          registerTool(def: ToolDef, handler: never) {
            tool = { def, handler };
          },
        } as unknown as Parameters<typeof registerBrowserTool>[0],
        {
          home,
          profilesDir: join(home, "profiles"),
          desktop,
          launch: async () => {
            throw new Error("the node's own browser must not start");
          },
          actionTimeoutMs: 5_000,
        },
      );
      const run = (
        args: Record<string, unknown>,
        signal = new AbortController().signal,
      ) => {
        if (!tool) throw new Error("not registered");
        return tool.handler(tool.def.params.parse(args), {
          callId: "call_rd04sec0001" as ToolCallId,
          deviceId: A_PC,
          risk: "exec",
          bot: "bot_rd04bot00001" as BotId,
          signal,
          progress: () => {},
          registerSecret: () => {},
          registerDigits: () => {},
        });
      };
      const tabs = () => holder.pages().map((page) => page.url());
      const fields = async () => {
        const page = holder.pages()[0];
        if (!page) return [];
        return page.$$eval("input", (inputs) =>
          inputs.map((input) => (input as { value: string }).value),
        );
      };
      const origin = `http://127.0.0.1:${server.port}`;
      return {
        run,
        url: `${origin}/login`,
        payUrl: `${origin}/pay`,
        fields,
        tabs,
        clicks,
        released,
      };
    }

    test("a login for another site is not filled into the box's page, and the error names no value", async () => {
      const box = await boxTool();
      const out = await box.run({
        action: "fill_login",
        desktop: true,
        url: box.url,
        sites: [{ host: "bank.example", match: "domain" }],
        username: USERNAME,
        password: PASSWORD,
      });
      expect(out.status).toBe("error");
      expect(["site_mismatch", "insecure"]).toContain(out.error?.code ?? "");
      const text = JSON.stringify(out);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(USERNAME);
      expect((await box.fields()).join("")).toBe("");
    }, 30_000);

    test("a card for another merchant's origin is not filled into the box's page", async () => {
      const box = await boxTool();
      const out = await box.run({
        action: "fill_card",
        desktop: true,
        url: box.url,
        origin: "https://shop.example",
        number: "4242424242424242",
        expMonth: "12",
        expYear: "2031",
        securityCode: "739",
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("origin_mismatch");
      const text = JSON.stringify(out);
      expect(text).not.toContain("4242424242424242");
      expect(text).not.toContain("739");
      expect((await box.fields()).join("")).toBe("");
    }, 30_000);

    test("an ordinary call leaves the bot's tab open in the box and releases the connection", async () => {
      const box = await boxTool();
      const out = await box.run({
        action: "navigate",
        desktop: true,
        url: box.url,
      });
      expect(out.status).toBe("ok");
      expect(box.tabs()).toContain(box.url);
      expect(box.released).toHaveLength(1);
    }, 30_000);

    test("a cancelled click never presses a Pay button that appears afterwards (Sol, #525)", async () => {
      const box = await boxTool();
      const stop = new AbortController();
      const call = box.run(
        { action: "click", desktop: true, url: box.payUrl, selector: "#pay" },
        stop.signal,
      );
      // The click is waiting in the loaded checkout for a button that isn't there yet.
      const until = Date.now() + 5_000;
      while (!box.tabs().includes(box.payUrl)) {
        if (Date.now() > until) throw new Error("the checkout never opened");
        await Bun.sleep(20);
      }
      const cancelledAt = Date.now();
      stop.abort();
      const out = await call;
      const returnedAfter = Date.now() - cancelledAt;
      expect(out.status).toBe("cancelled");
      // Prompt: well before the button would have appeared, and the connection is gone.
      expect(returnedAfter).toBeLessThan(PAY_DELAY_MS);
      expect(box.released).toHaveLength(1);
      expect((box.released[0] ?? Infinity) - cancelledAt).toBeLessThan(
        PAY_DELAY_MS,
      );
      // The tab the click was waiting in is closed, so nothing in it can run on.
      expect(box.tabs()).not.toContain(box.payUrl);
      // Past the moment the button would exist (and be clickable): nobody pressed it.
      await Bun.sleep(PAY_DELAY_MS + 1_000);
      expect(box.clicks).toEqual([]);
    }, 30_000);
  },
);
