/**
 * Exercise the production shell against an isolated FakeHub. Run after build with
 * e2e:layout or e2e:mobile. Set PROOF_DIR for screenshots and CHROMIUM_PATH to
 * use a local browser. As in chat-e2e, playwright-core is an optional local tool.
 */
import { join, normalize, sep } from "node:path";

import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const DIST = join(import.meta.dir, "..", "dist");

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Locator {
  click(): Promise<void>;
  first(): Locator;
  focus(): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
}
interface Page {
  locator(selector: string): Locator;
  goBack(): Promise<unknown>;
  keyboard: { press(key: string): Promise<void> };
  setDefaultTimeout(ms: number): void;
  goto(url: string): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  mouse: {
    move(x: number, y: number): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  waitForTimeout(ms: number): Promise<void>;
}
interface WsRoute {
  send(message: string): void;
  close(): void;
  onMessage(handler: (message: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  routeWebSocket(url: RegExp, handler: (route: WsRoute) => void): Promise<void>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    isMobile: boolean;
    hasTouch: boolean;
  }): Promise<Context>;
  close(): Promise<void>;
}
interface PlaywrightModule {
  chromium: {
    launch(options: { executablePath?: string | undefined }): Promise<Browser>;
  };
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const specifier = "playwright-core";
  try {
    return (await import(specifier)) as PlaywrightModule;
  } catch {
    throw new Error(
      "playwright-core is not resolvable from packages/ui. It is not a dependency of this " +
        "workspace; make it resolvable (for example a node_modules link) and re-run.",
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Relays the app's `/ws/client` socket to the FakeHub, as in `chat-e2e.ts`. */
async function relayClientSocket(
  context: Context,
  hub: FakeHub,
): Promise<void> {
  await context.routeWebSocket(/\/ws\/client$/, (route) => {
    const upstream = new WebSocket(hub.clientUrl);
    const pending: string[] = [];
    let open = false;
    upstream.onopen = () => {
      open = true;
      for (const message of pending.splice(0)) upstream.send(message);
    };
    upstream.onmessage = (event) => route.send(String(event.data));
    upstream.onerror = () => route.close();
    upstream.onclose = () => route.close();
    route.onMessage((message) => {
      const text =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message);
      const frame = JSON.parse(text);
      // The loopback server provides a signed-in Settings session. Only the
      // in-memory FakeHub needs its matching test credential on the wire.
      if (frame.method === "client.auth")
        frame.params = { method: "session", token: hub.clientToken };
      const result = replies[frame.method];
      if (result) {
        route.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
        return;
      }
      const encoded = JSON.stringify(frame);
      if (open) upstream.send(encoded);
      else pending.push(encoded);
    });
    route.onClose(() => upstream.close());
  });
}

const wiki = {
  slug: "layout",
  title: "Layout example",
  summary: "Wide content",
  updated: "2026-11-10",
};
const replies: Record<string, unknown> = {
  "bot.list": { bots: [fixtures.boss], primaryBotId: fixtures.boss.id },
  "wiki.list": { pages: [wiki] },
  "wiki.pending": { writes: [] },
  "wiki.read": {
    page: {
      ...wiki,
      sources: [],
      body: [
        "| First | Second | Third | Fourth | Fifth | Sixth |",
        "| --- | --- | --- | --- | --- | --- |",
        "| Monday | Tuesday | Wednesday | Thursday | Friday | Saturday |",
        "",
        "```",
        "long-example-line".repeat(20),
        "```",
      ].join("\n"),
    },
    revision: "sha256:" + "a".repeat(64),
  },
  "approval.settings.get": {
    defaultMode: "paranoid",
    overrides: [],
    bots: [
      {
        id: fixtures.boss.id,
        name: "Mobile assistant",
        avatar: "preset:boss",
        sandboxMode: "host",
        allowedDevices: "all",
      },
    ],
    devices: [
      {
        id: fixtures.pc.id,
        name: "Long device name for a small screen",
        status: "online",
      },
    ],
  },
  "usage.subscriptions": {
    subscriptions: [
      {
        id: "commandcode",
        checkedAt: 1,
        accounts: [
          { label: "Example", windows: [{ name: "Weekly", usedPercent: 40 }] },
        ],
      },
    ],
  },
};
const viewports = [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 412, height: 915 },
  { width: 390, height: 360 },
  { width: 1280, height: 800 },
  { width: 1280, height: 300 },
];
const primary = 'nav[aria-label="Primary"]';
const indexRows = 'nav[aria-label="Settings sections"] button';
const composer = 'form:has(textarea[aria-label="Message"])';

// Measure descendants too. A clipped body alone can mask a wide card.
// Exclude intentional scroll areas such as Markdown tables and code blocks.
const metrics = `(() => {
  const root = document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]') ?? document.querySelector('main');
  const bad = new Set();
  for (const el of root.querySelectorAll('*')) {
    if (el.closest('.sr-only, [inert]')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const path = el.parentElement.tagName+' > '+el.tagName+'.'+[...el.classList].slice(0,3).join('.');
    if (r.right > innerWidth + 0.5 || r.left < -0.5) {
      let parent = el.parentElement;
      while (parent && !['auto','scroll'].includes(getComputedStyle(parent).overflowX)) parent = parent.parentElement;
      if (!parent) bad.add('overflow '+path);
    }
    if (innerWidth < 768 && el.matches('button, [role=button], [role=switch], [role=radio], a[href]') &&
        !el.closest('p a, .wiki-prose a, .chat-markdown a, .touch-target-compact') && (r.height < 43.99 || r.width < 43.99))
      bad.add('small '+path+' '+Math.round(r.width)+'x'+Math.round(r.height));
  }
  const nav = document.querySelector('nav[aria-label=Primary]');
  const rect = nav?.getBoundingClientRect();
  const content = nav && [...nav.parentElement.children].find(e => e !== nav && e.getBoundingClientRect().height && getComputedStyle(e).flexGrow === '1');
  return {width:innerWidth, height:innerHeight, scrollWidth:document.documentElement.scrollWidth,
    scrollTop:document.scrollingElement.scrollTop, scrollHeight:document.documentElement.scrollHeight,
    navBottom:rect?.bottom, gap:rect && content ? rect.top-content.getBoundingClientRect().bottom : undefined,
    active:nav?.querySelector('[aria-current="page"]')?.textContent, bad:[...bad]};
})()`;

async function exercise(page: Page, width: number, height: number) {
  const phone = width < 768;
  const click = async (name: string, container = "") => {
    await page
      .locator(`${container} button:has-text("${name}") >> visible=true`.trim())
      .first()
      .click();
  };
  const check = async (screen: string, active?: string) => {
    await page.waitForTimeout(100);
    const m = await page.evaluate<{
      width: number;
      height: number;
      scrollWidth: number;
      scrollHeight: number;
      scrollTop: number;
      navBottom?: number;
      gap?: number;
      active?: string;
      bad: string[];
    }>(metrics);
    const at = width + "x" + height + " " + screen;
    if (process.env.PROOF_DIR)
      await page.screenshot({ path: join(process.env.PROOF_DIR, at + ".png") });
    assert(
      m.width === width &&
        m.scrollWidth <= width &&
        m.scrollTop === 0 &&
        m.scrollHeight <= m.height,
      at + " document " + JSON.stringify(m),
    );
    assert(!m.bad.length, at + " " + m.bad.join(", "));
    if (phone && active) {
      assert(
        m.active?.endsWith(active) &&
          m.navBottom === m.height &&
          Math.abs(m.gap ?? Infinity) < 1,
        at + " navigation " + JSON.stringify(m),
      );
    } else
      assert(m.navBottom === undefined, at + " unexpected mobile navigation");
    console.log("ok - " + at);
  };
  const keyboard = async (field: string, action: string, flush = false) => {
    await page.locator(field).focus();
    await page.setViewportSize({ width, height: height - 300 });
    await page.waitForTimeout(120);
    const r = await page.evaluate<{ top: number; bottom: number }>(
      `document.querySelector(${JSON.stringify(action)}).getBoundingClientRect().toJSON()`,
    );
    assert(
      r.top >= 0 &&
        r.bottom <= height - 300 + 1 &&
        (!flush || Math.abs(r.bottom - height + 300) < 1),
      action + " unreachable at " + width + "px " + JSON.stringify(r),
    );
    await page.setViewportSize({ width, height });
  };
  await page
    .locator('main aside [aria-label="Bots"] button.sidebar-bot-row:visible')
    .waitFor();
  await check("list", "Chats");
  await page.mouse.move(100, Math.min(180, height - 60));
  await page.mouse.wheel(0, 3000);
  await check("scrolled list", "Chats");
  if (!phone) {
    for (const target of ["Wiki", "Tasks", "Settings"]) {
      await click(target, "main aside");
      await check(target);
    }
    return;
  }
  if (width === 412) {
    await page.evaluate('document.documentElement.style.height="859px"');
    await page.setViewportSize({ width, height: 859 });
    await page.setViewportSize({ width, height });
    await check("address bar collapsed", "Chats");
  }
  if (height < 500 || width === 412) return;
  await page
    .locator('main aside [aria-label="Bots"] button.sidebar-bot-row:visible')
    .click();
  await page.locator(composer).waitFor();
  await check("conversation");
  await keyboard('textarea[aria-label="Message"]', composer, true);
  await page.locator('header button[aria-label="Chats"]:visible').click();
  await check("drawer", "Chats");
  await click("Wiki", primary);
  await check("wiki tree", "Wiki");
  await click("Layout example", '[aria-label="Wiki folders"]');
  await page.locator('[aria-label="Wiki page"] pre').waitFor();
  await check("wiki page", "Wiki");
  await click("Edit", '[aria-label="Wiki page"]');
  await click("Markdown");
  await check("wiki editor", "Wiki");
  await keyboard(
    'textarea[aria-label="Page"]',
    'form[aria-label="Edit page"] button[type=submit]',
  );
  await click("Cancel", 'form[aria-label="Edit page"]');
  await click("Tasks", primary);
  await page.locator('[aria-label="Working tasks"]').waitFor();
  await check("task list", "Tasks");
  await click("+ New task");
  await check("new task", "Tasks");
  await keyboard("dialog[open] textarea", "dialog[open] button[type=submit]");
  await page.keyboard.press("Escape");
  await page
    .locator('[aria-label="Working tasks"] li:first-child button:first-child')
    .click();
  await page.locator('[aria-label="Back to tasks"]').waitFor();
  await check("task thread");
  await page.goBack();
  await page.locator('[aria-label="Tasks list"]:visible').waitFor();
  await click("Settings", primary);
  for (const mode of ["Basic", "Advanced"]) {
    await click(mode, '[aria-label="Settings mode"]');
    await check(mode + " index", "Settings");
    const rows = await page.evaluate<string[]>(
      `Array.from(document.querySelectorAll('${indexRows}'),el=>el.getAttribute('aria-label'))`,
    );
    assert(
      rows.length === (mode === "Basic" ? 8 : 10),
      "missing Settings sections " + rows.length,
    );
    for (const name of rows) {
      await page.locator(indexRows + '[aria-label="' + name + '"]').click();
      await page.locator('[aria-label="Back to Settings"]').waitFor();
      if (name === "Security and Approvals")
        await page.locator('[aria-label^="Approval mode on"]').waitFor();
      await check(mode + " " + name);
      await page.evaluate(
        `for(const el of document.querySelectorAll('[role="dialog"] *')) if(getComputedStyle(el).overflowY==="auto") el.scrollTop=el.scrollHeight`,
      );
      await page.goBack();
      await page.locator(primary).waitFor();
    }
  }
  await page.goBack();
  await check("returned to tasks", "Tasks");
}

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const pw = await loadPlaywright();

  const initialEvents: NewEvent[] = [
    {
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    },
    { type: "task.updated", data: { task: fixtures.taskWorking } },
  ];
  const hub = await FakeHub.start({ initialEvents, scripts: { default: [] } });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url).pathname);
      } catch {
        return new Response("bad request", { status: 400 });
      }
      if (pathname === "/api/auth/state")
        return Response.json({ claimed: true, signedIn: true, role: "owner" });
      if (pathname === "/api/auth/passkey/setup")
        return Response.json({ passkeys: 1, skipped: false });
      const file = normalize(
        join(DIST, pathname === "/" ? "index.html" : pathname.slice(1)),
      );
      if (!file.startsWith(DIST + sep))
        return new Response("not found", { status: 404 });
      const body = Bun.file(file);
      if (!(await body.exists()))
        return new Response("not found", { status: 404 });
      return new Response(body);
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const browser = await pw.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  try {
    for (const { width, height } of viewports) {
      if (width >= 768 && process.argv.includes("--mobile-only")) continue;
      const context = await browser.newContext({
        viewport: { width, height },
        isMobile: width < 768,
        hasTouch: width < 768,
      });
      await relayClientSocket(context, hub);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`${origin}/#chats`);
      await exercise(page, width, height);
      await context.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
}

main().then(
  () => {
    console.log("layout-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`layout-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
