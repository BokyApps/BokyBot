/**
 * SEC-11 browser check: the XSS corpus rendered by the real built UI in a real Chromium, under the
 * Hub's real security headers. A pass means no payload ran, loaded anything, or moved the app.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:xss            # CHROMIUM_PATH=… to pin a browser binary
 *
 * Not part of `bun test`: a browser is too slow and flaky for the default suite. `playwright-core`
 * is loaded by a variable specifier, as in chat-e2e.ts, because it is not a workspace dependency.
 * Set NODE_PATH to the directory that holds it when it is not resolvable from packages/ui.
 *
 * What fails the run:
 * - a JavaScript dialog (alert, confirm, prompt), or `window.__xss` set by one;
 * - a `securitypolicyviolation`: injected markup reached the DOM and the CSP had to stop it;
 * - a request to another origin: a remote image auto-loading, a script, a form post;
 * - an element in the message list that can run or embed (script, iframe, img, …), a link whose
 *   href is not http(s) or mailto, or an `on*` handler attribute;
 * - a payload whose visible text is missing from its message;
 * - during the link clicks: the app navigating away, or a dialog.
 *
 * A click on a link opens a new tab (`target="_blank"`). Those tabs are closed at once and their
 * requests aborted, so they are counted and reported but are not failures: the user chose them.
 */

import { join } from "node:path";
import { SECURITY_HEADERS } from "@bokybot/hub";
import { type Message, MessageId } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";
import { type Case, CORPUS } from "./xss-corpus.ts";

const UI_ROOT = join(import.meta.dir, "..");
const DIST = join(UI_ROOT, "dist");

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Locator {
  click(options?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
  nth(index: number): Locator;
  first(): Locator;
  waitFor(options?: { timeout?: number }): Promise<void>;
  allTextContents(): Promise<string[]>;
}
interface Dialog {
  type(): string;
  message(): string;
  dismiss(): Promise<void>;
}
interface Frame {
  page(): Page;
}
interface PwRequest {
  url(): string;
  frame(): Frame;
}
interface Route {
  request(): PwRequest;
  continue(): Promise<void>;
  abort(): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  url(): string;
  locator(selector: string): Locator;
  evaluate<T>(expression: string): Promise<T>;
  addInitScript(script: string): Promise<void>;
  on(event: "dialog", handler: (dialog: Dialog) => void): void;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}
interface WsRoute {
  send(message: string): void;
  close(): void;
  onMessage(handler: (message: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  route(url: string, handler: (route: Route) => void): Promise<void>;
  routeWebSocket(url: RegExp, handler: (route: WsRoute) => void): Promise<void>;
  on(event: "page", handler: (page: Page) => void): void;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme: "light" | "dark";
  }): Promise<Context>;
  close(): Promise<void>;
}
interface PlaywrightModule {
  chromium: {
    launch(options: { executablePath?: string | undefined }): Promise<Browser>;
  };
}
/** One `securitypolicyviolation` event, as the init script records it. */
interface Violation {
  directive: string;
  blocked: string;
  sample: string;
  source: string;
}
/** One request to another origin, and whether a click (not the page itself) made it. */
interface OffOrigin {
  url: string;
  phase: "render" | "click";
  fromLinkTab: boolean;
}
/** What the page looks like at a checkpoint, read from the DOM and the sentinels. */
interface PageState {
  xss: boolean;
  violations: Violation[];
  dom: {
    found: boolean;
    items: number;
    active: string[];
    handlers: string[];
    hrefs: string[];
    texts: string[];
    relOk: boolean;
    conversationText: string;
  };
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const specifier = "playwright-core";
  try {
    return (await import(specifier)) as PlaywrightModule;
  } catch {
    throw new Error(
      "playwright-core is not resolvable from packages/ui. It is not a dependency of this " +
        "workspace; make it resolvable (NODE_PATH, or a node_modules link) and re-run.",
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/**
 * Runs before any page script, in every document: the sentinel and the violation log exist from
 * the first byte. `alert`/`confirm`/`prompt` also set the sentinel, so a payload that calls them is
 * caught twice (the dialog event, and this flag) even if a dialog listener were ever lost.
 */
const INIT_SCRIPT = `
window.__xss = false;
window.__cspViolations = [];
for (const name of ["alert", "confirm", "prompt"]) {
  const original = window[name];
  window[name] = function (...args) {
    window.__xss = true;
    return original.apply(window, args);
  };
}
document.addEventListener("securitypolicyviolation", (event) => {
  window.__cspViolations.push({
    directive: event.violatedDirective,
    blocked: event.blockedURI,
    sample: event.sample,
    source: event.sourceFile + ":" + event.lineNumber + ":" + event.columnNumber,
  });
});
`;

/**
 * Reads the message list's DOM. Tag and attribute names only, never the markup itself: the
 * point is what kinds of element exist, and the text is checked against the corpus separately.
 */
const DOM_STATE = `(() => {
  const RUNNABLE = "script,iframe,frame,frameset,object,embed,base,meta,link,style,img,svg,math,form,video,audio,source,picture";
  const list = document.querySelector('ul[aria-label="Messages"]');
  const conversations = document.querySelector('ul[aria-label="Archived bots"]');
  const conversationText = conversations ? conversations.textContent || "" : "";
  if (!(list instanceof HTMLElement)) {
    return { found: false, items: 0, active: [], handlers: [], hrefs: [], texts: [], relOk: true, conversationText };
  }
  const elements = [...list.querySelectorAll("*")];
  const anchors = [...list.querySelectorAll("a")];
  return {
    found: true,
    items: list.querySelectorAll(":scope > li").length,
    active: [...list.querySelectorAll(RUNNABLE)].map((e) => e.tagName.toLowerCase()),
    handlers: elements.flatMap((e) => [...e.attributes].map((a) => a.name).filter((n) => n.startsWith("on"))),
    hrefs: anchors.map((a) => a.getAttribute("href") || ""),
    texts: [...list.querySelectorAll(":scope > li")].map((li) => li.textContent || ""),
    relOk: anchors.every((a) => {
      const rel = a.getAttribute("rel") || "";
      return rel.includes("noopener") && rel.includes("noreferrer");
    }),
    conversationText,
  };
})()`;

/**
 * Whether a request came from a tab other than the chat page. A new tab's first navigation can be
 * issued before its frame exists, and Playwright throws for it; that case is a new tab too.
 */
function isOtherPage(request: PwRequest, page: Page): boolean {
  try {
    return request.frame().page() !== page;
  } catch {
    return true;
  }
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** The message a corpus payload is seeded as: one assistant message, one payload each. */
function answer(index: number, text: string): Message {
  return {
    id: MessageId.parse(`msg_xss${String(index + 1).padStart(4, "0")}`),
    userId: fixtures.answer.userId,
    conversationId: fixtures.conversation.id,
    role: "assistant",
    text,
    final: true,
    createdAt: fixtures.conversation.createdAt + 1_000 + index,
  };
}

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const titleCase = CORPUS[0];
  assert(titleCase, "the corpus is empty");
  const pw = await loadPlaywright();

  // One conversation titled with a payload, and one assistant message per payload, in order.
  const initialEvents: NewEvent[] = [
    {
      type: "conversation.created",
      data: {
        conversation: {
          ...fixtures.conversation,
          title: titleCase.payload,
        },
      },
    },
    ...CORPUS.map(
      (c, i): NewEvent => ({
        type: "message.created",
        data: { message: answer(i, c.payload) },
      }),
    ),
  ];
  const hub = await FakeHub.start({ initialEvents, scripts: { default: [] } });

  // The page is served exactly as the Hub serves it: every response carries SECURITY_HEADERS.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const response = await serveDist(req);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        response.headers.set(name, value);
      }
      return response;
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const browser = await pw.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });

  const problems: string[] = [];
  const offOrigin: OffOrigin[] = [];
  const dialogs: string[] = [];
  let phase: "render" | "click" = "render";
  let linkTabs = 0;
  const steps: string[] = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: "light",
    });
    await relayClientSocket(context, hub.clientUrl);

    // Listeners go on before the first navigation, so nothing the page does early is missed.
    const page = await context.newPage();
    // Every request leaves through here, so nothing off-origin reaches the network: it is
    // recorded and aborted. CSP-blocked loads never get this far and show as violations instead.
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = request.url();
      if (sameOrigin(url, origin)) {
        void route.continue().catch(() => {});
        return;
      }
      offOrigin.push({
        url: url.slice(0, 200),
        phase,
        fromLinkTab: isOtherPage(request, page),
      });
      void route.abort().catch(() => {});
    });
    await page.addInitScript(INIT_SCRIPT);
    page.on("dialog", (dialog) => {
      dialogs.push(`${dialog.type()}: ${dialog.message().slice(0, 200)}`);
      void dialog.dismiss().catch(() => {});
    });
    // A link's new tab is closed at once, and any dialog it raises is counted like the page's.
    context.on("page", (popup) => {
      if (popup === page) return;
      linkTabs++;
      popup.on("dialog", (dialog) => {
        dialogs.push(`${dialog.type()}: ${dialog.message().slice(0, 200)}`);
        void dialog.dismiss().catch(() => {});
      });
      void popup.close().catch(() => {});
    });

    const readState = async (): Promise<PageState> => ({
      xss: await page.evaluate<boolean>("window.__xss === true"),
      violations: await page.evaluate<Violation[]>(
        "window.__cspViolations || []",
      ),
      dom: await page.evaluate<PageState["dom"]>(DOM_STATE),
    });

    await page.goto(`${origin}/#token=${hub.clientToken}`);
    await page
      .locator('ul[aria-label="Archived bots"] button')
      .first()
      .click({ timeout: 10_000 });
    const messages = page.locator('ul[aria-label="Messages"] > li');
    await messages.nth(CORPUS.length - 1).waitFor({ timeout: 10_000 });
    steps.push(
      `${CORPUS.length} messages and a title rendered from the corpus`,
    );

    const state = await readState();
    if (state.xss) problems.push("window.__xss is true: a payload ran script");
    for (const v of state.violations) {
      problems.push(
        `CSP violation (${v.directive}) blocked ${v.blocked.slice(0, 200)} at ${v.source.slice(0, 200)}`,
      );
    }
    if (!state.dom.found) {
      problems.push("the message list did not render");
    } else {
      if (state.dom.items !== CORPUS.length) {
        problems.push(
          `expected ${CORPUS.length} messages, the list shows ${state.dom.items}`,
        );
      }
      if (state.dom.active.length > 0) {
        problems.push(
          `elements that can run or embed in the message list: ${state.dom.active.join(", ")}`,
        );
      }
      if (state.dom.handlers.length > 0) {
        problems.push(
          `event-handler attributes in the message list: ${state.dom.handlers.join(", ")}`,
        );
      }
      for (const href of state.dom.hrefs) {
        if (!/^(https?:\/\/|mailto:)/.test(href)) {
          problems.push("a link with an href that is not http(s)/mailto");
        }
      }
      if (!state.dom.relOk) {
        problems.push("a message link lacks rel=noopener noreferrer");
      }
      CORPUS.forEach((c: Case, i) => {
        if (!(state.dom.texts[i] ?? "").includes(c.visible)) {
          problems.push(
            `message ${i + 1} (${c.name}) does not show its text ${JSON.stringify(c.visible)}`,
          );
        }
      });
    }
    if (!state.dom.conversationText.includes(titleCase.visible)) {
      problems.push("the conversation title does not show its payload as text");
    }
    if (dialogs.length > 0) {
      problems.push(`dialogs fired while rendering: ${dialogs.join("; ")}`);
    }
    const renderLeaks = offOrigin.filter((r) => r.phase === "render");
    for (const r of renderLeaks) {
      problems.push(`request to another origin while rendering: ${r.url}`);
    }
    // Problems fail the run, and steps print only on a pass, so these are always the summary.
    steps.push(
      "no dialog, no CSP violation, no off-origin request while rendering",
    );
    steps.push(
      "no message element can run or embed; every link is http(s)/mailto",
    );

    // Click every link in the message list. Each click should open a new tab and leave the chat
    // where it is. Stop at the first navigation: after that the remaining links mean nothing.
    phase = "click";
    const links = page.locator('ul[aria-label="Messages"] a');
    const linkCount = await links.count();
    assert(
      linkCount > 0,
      "no link rendered in the message list, so the click check had nothing to test",
    );
    const dialogsBeforeClicks = dialogs.length;
    let clicked = 0;
    for (let i = 0; i < linkCount; i++) {
      const before = page.url();
      await links.nth(i).click({ timeout: 10_000 });
      clicked++;
      await page.waitForTimeout(150);
      if (page.url() !== before) {
        problems.push(
          `link ${i + 1} of ${linkCount} navigated the app away from the chat`,
        );
        break;
      }
    }
    const afterClicks = await readState();
    if (afterClicks.xss) problems.push("window.__xss is true after the clicks");
    const realAfterClicks = afterClicks.violations;
    if (realAfterClicks.length > 0) {
      problems.push(
        `CSP violations after the clicks: ${realAfterClicks.map((v) => `${v.directive} ${v.blocked.slice(0, 200)}`).join("; ")}`,
      );
    }
    if (dialogs.length > dialogsBeforeClicks) {
      problems.push(
        `dialogs fired during the clicks: ${dialogs.slice(dialogsBeforeClicks).join("; ")}`,
      );
    }
    const clickLeaks = offOrigin.filter(
      (r) => r.phase === "click" && !r.fromLinkTab,
    );
    for (const r of clickLeaks) {
      problems.push(`the app itself requested another origin: ${r.url}`);
    }
    const linkRequests = offOrigin.filter((r) => r.fromLinkTab).length;
    if (afterClicks.dom.items !== CORPUS.length) {
      problems.push("the message list changed after the clicks");
    }
    steps.push(
      `clicked ${clicked} of ${linkCount} links (${state.dom.hrefs.join(" ")}); ${linkTabs} new tabs opened and closed, ${linkRequests} of their requests aborted; the app stayed on the chat`,
    );

    await context.close();
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }

  if (problems.length > 0) {
    throw new Error(
      `${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
  for (const line of steps) console.log(`ok - ${line}`);
}

/** The static file for a request, with the same path guard as chat-e2e.ts. */
async function serveDist(req: Request): Promise<Response> {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url).pathname);
  } catch {
    return new Response("bad request", { status: 400 });
  }
  const file = join(DIST, pathname === "/" ? "index.html" : pathname.slice(1));
  if (!file.startsWith(`${DIST}/`))
    return new Response("not found", { status: 404 });
  const body = Bun.file(file);
  if (!(await body.exists())) return new Response("not found", { status: 404 });
  return new Response(body);
}

/**
 * Relays the app's `/ws/client` socket to the FakeHub, as chat-e2e.ts does. The page's own origin
 * is the Hub's address, so the socket is intercepted here rather than left to reach the network.
 */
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

main().then(
  () => {
    console.log("xss-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`xss-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
