/**
 * Mobile swipe-to-reply browser check in real headless Chromium using CDP
 * `Input.dispatchTouchEvent` against an isolated FakeHub.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:swipe   # CHROMIUM_PATH=… to pin a browser binary
 *
 * Verifies consecutive swipes at mobile viewports (360x800 and 390x844):
 * 1. Bot message swipe
 * 2. User own right-aligned message swipe starting ~30px from the right edge
 * 3. Vertical scroll fling followed ~30ms later by a horizontal swipe
 * 4. Slow-start swipe (~320ms hold before dragging)
 * 5. Repeat swipe on the same message during snap-back
 * Fails if any `"Ignored attempt to cancel a touchmove"` console warning fires.
 */
import { join, normalize, sep } from "node:path";
import { type Message, MessageId } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const DIST = join(import.meta.dir, "..", "dist");

// Local slice of playwright-core types so this script type-checks without installing it.
interface Locator {
  click(): Promise<void>;
  first(): Locator;
  waitFor(options?: { timeout?: number }): Promise<void>;
}
interface ConsoleMessage {
  type(): string;
  text(): string;
}
interface CdpTouchPoint {
  x: number;
  y: number;
  id?: number;
  radiusX?: number;
  radiusY?: number;
  force?: number;
}
interface CdpSession {
  send(
    method: "Input.dispatchTouchEvent",
    params: {
      type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel";
      touchPoints: CdpTouchPoint[];
    },
  ): Promise<unknown>;
  detach(): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  setDefaultTimeout(ms: number): void;
  evaluate<T>(expression: string): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  on(event: "console", listener: (msg: ConsoleMessage) => void): void;
  on(event: "pageerror", listener: (err: Error) => void): void;
}
interface WsRoute {
  send(message: string): void;
  close(): void;
  onMessage(handler: (message: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  newCDPSession(page: Page): Promise<CdpSession>;
  routeWebSocket(url: RegExp, handler: (route: WsRoute) => void): Promise<void>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    isMobile: boolean;
    hasTouch: boolean;
    colorScheme?: "light" | "dark";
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

/** Relays `/ws/client` to FakeHub and answers `bot.list` (which FakeHub doesn't serve). */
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
      const frame = JSON.parse(text) as {
        id?: unknown;
        method?: unknown;
        params?: unknown;
      };
      if (frame.method === "client.auth") {
        frame.params = { method: "session", token: hub.clientToken };
      }
      if (frame.method === "bot.list") {
        route.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { bots: [fixtures.boss], primaryBotId: fixtures.boss.id },
          }),
        );
        return;
      }
      const encoded = JSON.stringify(frame);
      if (open) upstream.send(encoded);
      else pending.push(encoded);
    });
    route.onClose(() => upstream.close());
  });
}

interface BubbleRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

async function getBubbleRect(
  page: Page,
  messageId: string,
  bubbleSelector = ".pixel-bubble",
): Promise<BubbleRect> {
  const rect = await page.evaluate<BubbleRect | null>(
    `(() => {
      const el = document.querySelector('li[data-message-id=${JSON.stringify(messageId)}] ' + ${JSON.stringify(bubbleSelector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    })()`,
  );
  assert(
    rect !== null,
    `bubble (${bubbleSelector}) not found for message ${messageId}`,
  );
  return rect;
}

async function scrollMessageIntoView(
  page: Page,
  messageId: string,
): Promise<void> {
  await page.evaluate(
    `document.querySelector('li[data-message-id=${JSON.stringify(messageId)}]')?.scrollIntoView({ block: 'center', behavior: 'instant' })`,
  );
  await page.waitForTimeout(40);
}

async function dispatchTouchSwipe(
  cdp: CdpSession,
  page: Page,
  opts: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    steps?: number;
    stepDelayMs?: number;
    holdBeforeMoveMs?: number;
    touchId?: number;
  },
): Promise<void> {
  const steps = opts.steps ?? 6;
  const stepDelayMs = opts.stepDelayMs ?? 12;
  const id = opts.touchId ?? 1;
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { x: Math.round(opts.startX), y: Math.round(opts.startY), id },
    ],
  });
  if (opts.holdBeforeMoveMs && opts.holdBeforeMoveMs > 0) {
    await page.waitForTimeout(opts.holdBeforeMoveMs);
  }
  for (let i = 1; i <= steps; i += 1) {
    const ratio = i / steps;
    const x = Math.round(opts.startX + (opts.endX - opts.startX) * ratio);
    const y = Math.round(opts.startY + (opts.endY - opts.startY) * ratio);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, id }],
    });
    if (stepDelayMs > 0) await page.waitForTimeout(stepDelayMs);
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function readSwipeState(page: Page): Promise<{
  replyBarText: string | null;
  textareaFocused: boolean;
  lingeringDragging: number;
  lingeringSnap: number;
}> {
  return page.evaluate(
    `(() => {
      const bar = document.querySelector('[data-testid="composer-reply-bar"]');
      const box = document.querySelector('textarea[aria-label="Message"]');
      return {
        replyBarText: bar ? bar.textContent : null,
        textareaFocused: Boolean(box && document.activeElement === box),
        lingeringDragging: document.querySelectorAll('.message-swipe-dragging').length,
        lingeringSnap: document.querySelectorAll('.message-swipe-snap').length,
      };
    })()`,
  );
}

const VIEWPORTS = [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
] as const;

const MSG_BOT_1: Message = {
  ...fixtures.answer,
  id: MessageId.parse("msg_swipebot001"),
  text: "First bot reply ready for swipe one",
  createdAt: fixtures.answer.createdAt + 20_000,
};
const MSG_USER_OWN: Message = {
  ...fixtures.userMessage,
  id: MessageId.parse("msg_swipeusr002"),
  text: "My own right-aligned user bubble message near the viewport edge",
  createdAt: fixtures.answer.createdAt + 21_000,
};
const MSG_AFTER_FLING: Message = {
  ...fixtures.answer,
  id: MessageId.parse("msg_swipebot003"),
  text: "Swipe me immediately after a vertical scroll fling",
  createdAt: fixtures.answer.createdAt + 22_000,
};
const MSG_SLOW_START: Message = {
  ...fixtures.answer,
  id: MessageId.parse("msg_swipebot004"),
  text: "Slow-start swipe after a brief deliberate hold",
  createdAt: fixtures.answer.createdAt + 23_000,
};

function buildInitialEvents(): NewEvent[] {
  const events: NewEvent[] = [
    {
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    },
  ];
  // Seed enough history so the message list scrolls vertically on mobile viewports.
  for (let i = 0; i < 12; i += 1) {
    const isUser = i % 2 === 0;
    const base = isUser ? fixtures.userMessage : fixtures.answer;
    const num = String(i + 1).padStart(2, "0");
    events.push({
      type: "message.created",
      data: {
        message: {
          ...base,
          id: MessageId.parse(`msg_history00${num}`),
          text: isUser
            ? `History user message #${i + 1} to make the mobile transcript scrollable.`
            : `History bot response #${i + 1} with enough content to fill the scroll container.`,
          createdAt: fixtures.userMessage.createdAt + i * 1_000,
        },
      },
    });
  }
  for (const message of [
    MSG_BOT_1,
    MSG_USER_OWN,
    MSG_AFTER_FLING,
    MSG_SLOW_START,
  ]) {
    events.push({ type: "message.created", data: { message } });
  }
  events.push({ type: "run.finished", data: { run: fixtures.run } });
  return events;
}

async function exerciseViewport(
  browser: Browser,
  origin: string,
  hub: FakeHub,
  viewport: { width: number; height: number },
  steps: string[],
): Promise<void> {
  const label = `${viewport.width}x${viewport.height}`;
  const context = await browser.newContext({
    viewport,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  await relayClientSocket(context, hub);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const cdp = await context.newCDPSession(page);

  const touchWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (text.includes("Ignored attempt to cancel a touchmove")) {
      touchWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  try {
    await page.goto(`${origin}/#chats`);
    await page
      .locator('main aside [aria-label="Bots"] button:visible')
      .first()
      .click();
    await page
      .locator(`li[data-message-id="${MSG_SLOW_START.id}"] .pixel-bubble`)
      .waitFor({ timeout: 10_000 });
    await page.waitForTimeout(120);

    // 1. Swipe bot message #1
    await scrollMessageIntoView(page, MSG_BOT_1.id);
    const bot1Rect = await getBubbleRect(page, MSG_BOT_1.id);
    const bot1StartX = Math.min(viewport.width - 36, bot1Rect.right - 16);
    await dispatchTouchSwipe(cdp, page, {
      startX: bot1StartX,
      startY: bot1Rect.top + bot1Rect.height / 2,
      endX: bot1StartX - 96,
      endY: bot1Rect.top + bot1Rect.height / 2 + 2,
    });
    await page.waitForTimeout(80);
    const s1 = await readSwipeState(page);
    assert(
      s1.replyBarText?.includes(MSG_BOT_1.text),
      `[${label}] swipe 1 (bot) did not select reply bar: ${JSON.stringify(s1)}`,
    );
    assert(
      s1.textareaFocused,
      `[${label}] swipe 1 (bot) did not focus composer textarea`,
    );
    await page.waitForTimeout(260);
    const s1Settled = await readSwipeState(page);
    assert(
      s1Settled.lingeringDragging === 0 && s1Settled.lingeringSnap === 0,
      `[${label}] swipe 1 left stale swipe classes: ${JSON.stringify(s1Settled)}`,
    );
    steps.push(`${label}: swipe 1 (bot message)`);

    // 2. Swipe user's own right-aligned message starting ~30px from the right edge.
    // Track blur/focus events while textarea is already activeElement to verify Android keyboard reopen path.
    await page.evaluate(
      `(() => {
        const box = document.querySelector('textarea[aria-label="Message"]');
        window.__swipeFocusEvents = [];
        box?.addEventListener('blur', () => window.__swipeFocusEvents.push('blur'));
        box?.addEventListener('focus', () => window.__swipeFocusEvents.push('focus'));
      })()`,
    );
    await scrollMessageIntoView(page, MSG_USER_OWN.id);
    const userRect = await getBubbleRect(
      page,
      MSG_USER_OWN.id,
      ".pixel-bubble-mine",
    );
    // Start inside the user's own right-aligned bubble near its right edge while staying
    // clear of the 16px viewport edge guard (userAvatar sits to the right of the bubble).
    const nearRightEdgeX = Math.min(viewport.width - 20, userRect.right - 8);
    assert(
      nearRightEdgeX > 16 &&
        nearRightEdgeX < viewport.width - 16 &&
        nearRightEdgeX >= userRect.left &&
        nearRightEdgeX <= userRect.right &&
        userRect.right - nearRightEdgeX <= 24,
      `[${label}] user bubble rect unexpected for near-edge start: width=${viewport.width} startX=${nearRightEdgeX} rect=${JSON.stringify(userRect)}`,
    );
    await dispatchTouchSwipe(cdp, page, {
      startX: nearRightEdgeX,
      startY: userRect.top + userRect.height / 2,
      endX: nearRightEdgeX - 96,
      endY: userRect.top + userRect.height / 2,
    });
    await page.waitForTimeout(80);
    const s2 = await readSwipeState(page);
    const focusEvents = await page.evaluate<string[]>(
      "window.__swipeFocusEvents ?? []",
    );
    assert(
      s2.replyBarText?.includes("Replying to You") &&
        s2.replyBarText?.includes(MSG_USER_OWN.text),
      `[${label}] swipe 2 (user right-edge) did not update reply bar: ${JSON.stringify(s2)}`,
    );
    assert(
      s2.textareaFocused,
      `[${label}] swipe 2 (user right-edge) did not keep/re-focus composer textarea`,
    );
    assert(
      focusEvents.includes("blur") && focusEvents.includes("focus"),
      `[${label}] swipe 2 did not blur-then-focus already-focused textarea: ${JSON.stringify(focusEvents)}`,
    );
    steps.push(`${label}: swipe 2 (user own message ~30px from right edge)`);

    // 3. Vertical scroll fling toward bottom, then ~30ms later swipe MSG_AFTER_FLING.
    // Scroll up ~160px first so the fling has real vertical travel while clamping near the bottom.
    await page.evaluate(
      `(() => {
        const list = document.querySelector('li[data-message-id=${JSON.stringify(MSG_AFTER_FLING.id)}]')?.parentElement;
        let scroller = list;
        while (scroller && getComputedStyle(scroller).overflowY !== 'auto' && getComputedStyle(scroller).overflowY !== 'scroll') {
          scroller = scroller.parentElement;
        }
        if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 160);
      })()`,
    );
    await page.waitForTimeout(40);
    const flingX = Math.round(viewport.width * 0.5);
    await dispatchTouchSwipe(cdp, page, {
      startX: flingX,
      startY: Math.round(viewport.height * 0.58),
      endX: flingX,
      endY: Math.round(viewport.height * 0.4),
      steps: 3,
      stepDelayMs: 8,
      touchId: 2,
    });
    await page.waitForTimeout(30);
    const flingRect = await getBubbleRect(page, MSG_AFTER_FLING.id);
    assert(
      flingRect.top >= 48 && flingRect.bottom <= viewport.height - 80,
      `[${label}] MSG_AFTER_FLING not in viewport after fling: ${JSON.stringify(flingRect)}`,
    );
    const flingSwipeStartX = Math.min(
      viewport.width - 36,
      flingRect.right - 16,
    );
    await dispatchTouchSwipe(cdp, page, {
      startX: flingSwipeStartX,
      startY: flingRect.top + flingRect.height / 2,
      endX: flingSwipeStartX - 96,
      endY: flingRect.top + flingRect.height / 2,
      touchId: 3,
    });
    await page.waitForTimeout(80);
    const s3 = await readSwipeState(page);
    assert(
      s3.replyBarText?.includes(MSG_AFTER_FLING.text),
      `[${label}] swipe 3 (30ms after vertical fling) did not update reply bar: ${JSON.stringify(s3)}`,
    );
    assert(
      s3.textareaFocused,
      `[${label}] swipe 3 (30ms after vertical fling) did not focus composer textarea`,
    );
    steps.push(`${label}: swipe 3 (~30ms after vertical scroll fling)`);

    // 4. Slow-start swipe (~320ms deliberate hold before dragging)
    await scrollMessageIntoView(page, MSG_SLOW_START.id);
    const slowRect = await getBubbleRect(page, MSG_SLOW_START.id);
    const slowStartX = Math.min(viewport.width - 36, slowRect.right - 16);
    await dispatchTouchSwipe(cdp, page, {
      startX: slowStartX,
      startY: slowRect.top + slowRect.height / 2,
      endX: slowStartX - 96,
      endY: slowRect.top + slowRect.height / 2,
      holdBeforeMoveMs: 320,
      touchId: 4,
    });
    await page.waitForTimeout(60);
    const s4 = await readSwipeState(page);
    assert(
      s4.replyBarText?.includes(MSG_SLOW_START.text),
      `[${label}] swipe 4 (slow-start 320ms hold) did not update reply bar: ${JSON.stringify(s4)}`,
    );
    assert(
      s4.textareaFocused,
      `[${label}] swipe 4 (slow-start 320ms hold) did not focus composer textarea`,
    );
    steps.push(`${label}: swipe 4 (slow-start 320ms hold)`);

    // 5. Repeat swipe on the same message while snap-back is still in flight
    await page.evaluate("window.__swipeFocusEvents = [];");
    await dispatchTouchSwipe(cdp, page, {
      startX: slowStartX,
      startY: slowRect.top + slowRect.height / 2,
      endX: slowStartX - 96,
      endY: slowRect.top + slowRect.height / 2,
      touchId: 5,
    });
    await page.waitForTimeout(280);
    const s5 = await readSwipeState(page);
    const s5FocusEvents = await page.evaluate<string[]>(
      "window.__swipeFocusEvents ?? []",
    );
    assert(
      s5.replyBarText?.includes(MSG_SLOW_START.text),
      `[${label}] swipe 5 (repeat during snap-back) lost reply bar: ${JSON.stringify(s5)}`,
    );
    assert(
      s5.textareaFocused,
      `[${label}] swipe 5 (repeat during snap-back) lost textarea focus`,
    );
    assert(
      s5FocusEvents.includes("blur") && s5FocusEvents.includes("focus"),
      `[${label}] swipe 5 (repeat during snap-back) did not run a fresh blur/focus cycle: ${JSON.stringify(s5FocusEvents)}`,
    );
    assert(
      s5.lingeringDragging === 0 && s5.lingeringSnap === 0,
      `[${label}] swipe 5 left stale swipe classes: ${JSON.stringify(s5)}`,
    );
    steps.push(`${label}: swipe 5 (repeat during snap-back)`);

    assert(
      touchWarnings.length === 0,
      `[${label}] non-cancelable touchmove console warning(s): ${touchWarnings.join(" | ")}`,
    );
    assert(
      pageErrors.length === 0,
      `[${label}] uncaught page error(s): ${pageErrors.join(" | ")}`,
    );
  } finally {
    await cdp.detach().catch(() => {});
    await context.close();
  }
}

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const pw = await loadPlaywright();

  const hub = await FakeHub.start({
    initialEvents: buildInitialEvents(),
    scripts: { default: [] },
  });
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
      if (pathname === "/api/auth/state") {
        return Response.json({ claimed: true, signedIn: true, role: "owner" });
      }
      if (pathname === "/api/auth/passkey/setup") {
        return Response.json({ passkeys: 1, skipped: false });
      }
      const file = normalize(
        join(DIST, pathname === "/" ? "index.html" : pathname.slice(1)),
      );
      if (!file.startsWith(DIST + sep)) {
        return new Response("not found", { status: 404 });
      }
      const body = Bun.file(file);
      if (!(await body.exists())) {
        return new Response("not found", { status: 404 });
      }
      return new Response(body);
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const browser = await pw.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const steps: string[] = [];

  try {
    for (const viewport of VIEWPORTS) {
      await exerciseViewport(browser, origin, hub, viewport, steps);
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
    console.log("swipe-reply-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`swipe-reply-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
