/**
 * D-08 browser check: the page itself never scrolls. The app shell is exactly the viewport; the
 * sidebar and the panes scroll inside it.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:layout          # CHROMIUM_PATH=… to pin a browser binary
 *
 * Not part of `bun test` (a browser is too slow for the default suite) and, like `chat-e2e.ts`,
 * it needs `playwright-core` resolvable from packages/ui without it being a dependency.
 *
 * For every tab, at desktop and mobile sizes and at a window shorter than the sidebar (the case
 * that broke: the sidebar stretched the document, and a wheel over it scrolled the page into
 * empty space), the document's scrollHeight must equal the viewport and a wheel over the
 * sidebar or the conversation list must leave the page at scrollY 0.
 *
 * DF-14: on a 412x915 phone, scrolling every tab to its end leaves the bottom tab bar pinned to
 * the bottom with no blank area under it, and `document.scrollingElement.scrollTop` stays 0. A
 * second case models the address bar collapsing: Chrome on Android keeps the initial containing
 * block (what `html { height: 100% }` resolves against) at the small viewport while the window
 * and `dvh` grow, so the test pins `html` to the small height and then grows the viewport. Set
 * `PROOF_DIR=<dir>` to save a screenshot of each tab there.
 */
import { join, normalize, sep } from "node:path";
import { ConversationId } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const DIST = join(import.meta.dir, "..", "dist");

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Page {
  goto(url: string): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp },
  ): { waitFor(options?: { timeout?: number }): Promise<void> };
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
  upstreamUrl: string,
): Promise<void> {
  await context.routeWebSocket(/\/ws\/client$/, (route) => {
    const upstream = new WebSocket(upstreamUrl);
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
      if (open) upstream.send(text);
      else pending.push(text);
    });
    route.onClose(() => upstream.close());
  });
}

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800, desktop: true },
  { name: "short desktop", width: 1280, height: 300, desktop: true },
  { name: "mobile", width: 390, height: 844, desktop: false },
  { name: "short mobile", width: 390, height: 360, desktop: false },
] as const;

const TABS = [
  "chats",
  "routines",
  "projects",
  "devices",
  "registry",
  "settings",
] as const;

interface Metrics {
  scrollHeight: number;
  innerHeight: number;
  scrollY: number;
}
// A hash-only `goto` is a same-document navigation the app does not follow, so a tab is opened
// the way a person does, from the Primary navigation, and checked to be the current one.
async function openTab(page: Page, tab: string): Promise<void> {
  const opened = await page.evaluate<boolean>(`(() => {
    const button = [...document.querySelectorAll('nav[aria-label="Primary"] button')]
      .find((b) => b.textContent.trim().toLowerCase().endsWith(${JSON.stringify(tab)}));
    button?.click();
    return button !== undefined;
  })()`);
  assert(opened, `no ${tab} tab in the Primary navigation`);
  await page.waitForTimeout(300);
  const current = await page.evaluate<string>(
    `document.querySelector('nav[aria-label="Primary"] [aria-current="page"]')?.textContent ?? ""`,
  );
  assert(
    current.trim().toLowerCase().endsWith(tab),
    `the ${tab} tab did not open (the current tab is "${current}")`,
  );
}

interface MobileMetrics {
  scrollTop: number;
  innerHeight: number;
  navTop: number;
  navBottom: number;
  mainBottom: number;
}
const MOBILE_METRICS = `(() => {
  const nav = document.querySelector('nav[aria-label="Primary"]').getBoundingClientRect();
  return { scrollTop: document.scrollingElement.scrollTop, innerHeight: window.innerHeight,
    navTop: nav.top, navBottom: nav.bottom,
    mainBottom: document.querySelector("main").getBoundingClientRect().bottom };
})()`;
// Everything that can scroll goes to its end, the way a thumb would, and the pane's last element
// is scrolled into view: `scrollIntoView` also scrolls every scrollable ancestor, the page too.
// Against the fake Hub some tabs are a short placeholder, so a scrolling pane that doesn't
// overflow gets a filler first, as tall as the real Settings page that broke.
const SCROLL_TO_END = `(() => {
  const pane = document.querySelector("main section");
  if (getComputedStyle(pane).overflowY === "auto" && pane.scrollHeight <= pane.clientHeight) {
    const filler = document.createElement("div");
    filler.style.height = "3000px";
    pane.append(filler);
  }
  for (const el of document.querySelectorAll("*"))
    if (el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  let last = pane;
  while (last.lastElementChild) last = last.lastElementChild;
  last.scrollIntoView({ block: "end" });
  window.scrollTo(0, document.documentElement.scrollHeight);
})()`;

const METRICS = `({ scrollHeight: document.documentElement.scrollHeight,
  innerHeight: window.innerHeight, scrollY: window.scrollY })`;

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const pw = await loadPlaywright();

  // Enough conversations that the list is taller than any viewport here, so its own scrolling
  // is exercised too.
  const initialEvents: NewEvent[] = Array.from({ length: 40 }, (_, i) => ({
    type: "conversation.created",
    data: {
      conversation: {
        ...fixtures.conversation,
        id: ConversationId.parse(`cnv_layout${String(i).padStart(4, "0")}`),
        title: `Conversation ${i + 1}`,
        updatedAt: fixtures.conversation.updatedAt + i,
      },
    },
  }));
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
  const steps: string[] = [];

  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
      });
      await relayClientSocket(context, hub.clientUrl);
      const page = await context.newPage();
      await page.goto(`${origin}/#chats&token=${hub.clientToken}`);
      await page
        .getByRole("navigation", { name: "Primary" })
        .waitFor({ timeout: 10_000 });
      for (const tab of TABS) {
        await openTab(page, tab);
        if (tab === "chats")
          await page
            .getByRole("list", { name: "Archived bots" })
            .waitFor({ timeout: 10_000 });
        await page.waitForTimeout(300);
        const at = `${vp.name} ${vp.width}x${vp.height}, ${tab}`;

        const before = await page.evaluate<Metrics>(METRICS);
        assert(
          before.scrollHeight === before.innerHeight,
          `${at}: the document is ${before.scrollHeight}px tall in a ${before.innerHeight}px viewport`,
        );

        // The sidebar on desktop, the bottom tab bar on mobile.
        await page.mouse.move(
          vp.desktop ? 100 : vp.width / 2,
          vp.desktop ? vp.height - 20 : vp.height - 10,
        );
        await page.mouse.wheel(0, 3000);
        await page.waitForTimeout(200);
        const afterNav = await page.evaluate<Metrics>(METRICS);
        assert(
          afterNav.scrollY === 0,
          `${at}: a wheel over the sidebar scrolled the page to ${afterNav.scrollY}px`,
        );

        if (tab === "chats") {
          const list = await page.evaluate<{ x: number; y: number }>(
            `(() => { const r = document.querySelector('[aria-label="Archived bots"]')
              .getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 20 }; })()`,
          );
          await page.mouse.move(list.x, list.y);
          await page.mouse.wheel(0, 3000);
          await page.waitForTimeout(200);
          const afterList = await page.evaluate<Metrics & { list: number }>(
            `({ ...${METRICS}, list: document.querySelector("main aside").scrollTop })`,
          );
          assert(
            afterList.scrollY === 0,
            `${at}: a wheel over the conversation list scrolled the page to ${afterList.scrollY}px`,
          );
          assert(
            afterList.list > 0,
            `${at}: the conversation list did not scroll itself`,
          );
        }
        steps.push(`${at}: the page is the viewport and stays put`);
      }

      if (vp.name === "short desktop") {
        // The sidebar is taller than this window, so it must scroll itself instead.
        const nav = await page.evaluate<number>(
          `document.querySelector('nav[aria-label="Primary"]').scrollTop`,
        );
        assert(nav > 0, `${vp.name}: the sidebar did not scroll itself`);
        steps.push(`${vp.name}: the sidebar scrolls itself`);
      }
      await context.close();
    }

    // DF-14: a phone at 412x915, and the same phone as its address bar collapses (859 → 915).
    for (const phone of [
      { name: "phone 412x915", start: 915, icb: undefined },
      { name: "phone, address bar collapsing", start: 859, icb: 859 },
    ]) {
      const context = await browser.newContext({
        viewport: { width: 412, height: phone.start },
      });
      await relayClientSocket(context, hub.clientUrl);
      const page = await context.newPage();
      await page.goto(`${origin}/#chats&token=${hub.clientToken}`);
      await page
        .getByRole("navigation", { name: "Primary" })
        .waitFor({ timeout: 10_000 });
      for (const tab of TABS) {
        await page.setViewportSize({ width: 412, height: phone.start });
        await openTab(page, tab);
        if (phone.icb !== undefined) {
          await page.evaluate(
            `document.documentElement.style.height = "${phone.icb}px"`,
          );
          await page.setViewportSize({ width: 412, height: 915 });
          await page.waitForTimeout(200);
        }
        const at = `${phone.name}, ${tab}`;
        await page.evaluate(SCROLL_TO_END);
        await page.mouse.move(206, 400);
        await page.mouse.wheel(0, 5000);
        await page.waitForTimeout(300);
        const m = await page.evaluate<MobileMetrics>(MOBILE_METRICS);
        if (process.env.PROOF_DIR)
          await page.screenshot({
            path: join(process.env.PROOF_DIR, `${phone.start}-${tab}.png`),
          });
        assert(
          m.scrollTop === 0,
          `${at}: document.scrollingElement.scrollTop is ${m.scrollTop}`,
        );
        assert(
          Math.abs(m.navBottom - m.innerHeight) < 1,
          `${at}: the tab bar ends at ${m.navBottom}px, ${m.innerHeight - m.navBottom}px above the bottom of a ${m.innerHeight}px viewport`,
        );
        assert(
          Math.abs(m.mainBottom - m.navTop) < 1,
          `${at}: a ${m.navTop - m.mainBottom}px gap above the tab bar`,
        );
        steps.push(`${at}: the tab bar stays pinned to the bottom`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
  for (const name of steps) console.log(`ok - ${name}`);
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
