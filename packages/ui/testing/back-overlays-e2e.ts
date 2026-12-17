/**
 * Mobile & desktop overlay back-stack browser check in real headless Chromium
 * using real `page.goBack()` (asynchronous `popstate`, matching Android `WebView.goBack()`)
 * against an isolated FakeHub.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:back   # CHROMIUM_PATH=… to pin a browser binary
 *
 * Verifies:
 * - Mobile viewports (360x800 and 390x844):
 *   1. Needs You drawer -> Back closes drawer cleanly
 *   2. Needs You -> Supervision -> Worktree Diff -> Needs You -> 1 Back closes drawer
 *   3. Needs You -> × close leaves no dead history entry
 *   4. Needs You -> Jump to thread closes drawer and lands on chat
 *   5. Command Palette -> Back closes palette and keeps chat
 *   6. Command Palette -> select Researcher -> Back returns to Boss chat (never reopens palette)
 *   7. TracePanel -> Back closes trace and keeps chat
 *   8. BrowserTakeover -> Back closes takeover and sends `takeover.leave`
 *   9. Settings -> Vault -> Emergency Purge dialog -> Back closes only dialog, next Backs walk out of Settings
 * - Desktop control viewport (1280x860):
 *   1. Split pane stays out of history and survives chat switches + Back
 *   2. Command Palette still closes via Back
 * Fails on any uncaught `pageerror` or `console.error`.
 */
import { join, normalize, sep } from "node:path";
import {
  type Bot,
  BotId,
  type Conversation,
  ConversationId,
} from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const DIST = join(import.meta.dir, "..", "dist");

// Local slice of playwright-core types so this script type-checks without installing it.
interface Locator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  first(): Locator;
  waitFor(options?: {
    state?: "attached" | "detached" | "visible" | "hidden";
    timeout?: number;
  }): Promise<void>;
  count(): Promise<number>;
}
interface ConsoleMessage {
  type(): string;
  text(): string;
}
interface Keyboard {
  press(key: string): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  keyboard: Keyboard;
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

const { primary: _primary, ...bossBase } = fixtures.boss;
const researcher: Bot = {
  ...bossBase,
  id: BotId.parse("bot_research1"),
  name: "Researcher",
  avatar: "preset:research",
};

const researchChat: Conversation = {
  ...fixtures.conversation,
  id: ConversationId.parse("cnv_research1"),
  botId: researcher.id,
  title: "Research notes",
};

const activeApproval = {
  ...fixtures.approval,
  expiresAt: Date.now() + 60 * 60_000,
};

const activeBrowserHelp = {
  ...fixtures.browserHelp,
  expiresAt: Date.now() + 60 * 60_000,
};

function buildInitialEvents(): NewEvent[] {
  return [
    {
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    },
    {
      type: "conversation.created",
      data: { conversation: researchChat },
    },
    {
      type: "message.created",
      data: { message: fixtures.userMessage },
    },
    {
      type: "message.created",
      data: { message: fixtures.answer },
    },
    {
      type: "run.finished",
      data: { run: fixtures.run },
    },
    {
      type: "approval.requested",
      data: { approval: activeApproval },
    },
    {
      type: "browser.help",
      data: { help: activeBrowserHelp },
    },
  ];
}

interface RelayLog {
  takeoverLeaves: string[];
}

/** Relays `/ws/client` to FakeHub and stubs read-only RPCs FakeHub doesn't serve. */
async function relayClientSocket(
  context: Context,
  hub: FakeHub,
  log: RelayLog,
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
        method?: string;
        params?: Record<string, unknown>;
      };
      const reply = (result: unknown) => {
        route.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
      };
      if (frame.method === "client.auth") {
        frame.params = { method: "session", token: hub.clientToken };
      }
      if (frame.method === "bot.list") {
        reply({
          bots: [fixtures.boss, researcher],
          primaryBotId: fixtures.boss.id,
        });
        return;
      }
      if (frame.method === "vault.list") {
        reply({ items: [] });
        return;
      }
      if (frame.method === "git.workspace.diff") {
        reply({ entries: [] });
        return;
      }
      if (frame.method === "usage.subscriptions") {
        reply({ subscriptions: [] });
        return;
      }
      if (frame.method === "run.traceSteps") {
        reply({ steps: fixtures.traceSteps });
        return;
      }
      if (frame.method === "takeover.start") {
        reply({ ok: true });
        return;
      }
      if (frame.method === "takeover.leave") {
        const helpId = String(frame.params?.helpId ?? "");
        log.takeoverLeaves.push(helpId);
        reply({ ok: true });
        return;
      }
      const encoded = JSON.stringify(frame);
      if (open) upstream.send(encoded);
      else pending.push(encoded);
    });
    route.onClose(() => upstream.close());
  });
}

async function readOpenChat(page: Page): Promise<string | null> {
  return page.evaluate<string | null>(
    `document.querySelector('[data-testid="chat-conversation"]')?.textContent ?? null`,
  );
}

async function readNavState(
  page: Page,
): Promise<{ hash: string; state: Record<string, unknown> | null }> {
  return page.evaluate(
    `({ hash: window.location.hash, state: window.history.state })`,
  );
}

async function exerciseMobileViewport(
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
  const log: RelayLog = { takeoverLeaves: [] };
  await relayClientSocket(context, hub, log);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  try {
    await page.goto(`${origin}/#chats`);
    // Wait for Needs You badge to appear in the mobile header
    const needsYouBtn = page.locator(
      'header button[aria-label^="Needs You ("]',
    );
    await needsYouBtn.waitFor({ state: "visible", timeout: 10_000 });

    // 1. Open Needs You -> Back closes drawer cleanly
    await needsYouBtn.click();
    const drawer = page.locator(
      '[data-testid="split-supervision-drawer"]:visible',
    );
    await drawer.waitFor({ state: "visible" });
    await page.goBack();
    await drawer.waitFor({ state: "hidden" });
    const afterNeedsBack = await readNavState(page);
    assert(
      afterNeedsBack.hash === "#chats" &&
        afterNeedsBack.state?.layers === undefined,
      `[${label}] Needs You Back left unexpected nav state: ${JSON.stringify(afterNeedsBack)}`,
    );
    steps.push(`${label}: Needs You drawer -> Back closes drawer`);

    // 2. Open Needs You -> switch tabs -> 1 Back closes drawer
    await needsYouBtn.click();
    await drawer.waitFor({ state: "visible" });
    await page
      .locator(
        '[data-testid="split-supervision-drawer"]:visible [role="tab"]:has-text("Supervision")',
      )
      .click();
    await page
      .locator(
        '[data-testid="split-supervision-drawer"]:visible [role="tab"]:has-text("Worktree Diff")',
      )
      .click();
    await page
      .locator(
        '[data-testid="split-supervision-drawer"]:visible [role="tab"]:has-text("Needs You")',
      )
      .click();
    await page.goBack();
    await drawer.waitFor({ state: "hidden" });
    steps.push(`${label}: Needs You tab switches -> 1 Back closes drawer`);

    // 3. Open Needs You -> × close leaves no dead entry
    await needsYouBtn.click();
    await drawer.waitFor({ state: "visible" });
    await page
      .locator(
        '[data-testid="split-supervision-drawer"]:visible button[aria-label="Close split pane"]',
      )
      .click();
    await drawer.waitFor({ state: "hidden" });
    const afterX = await readNavState(page);
    assert(
      afterX.state?.index === 0 && afterX.state?.layers === undefined,
      `[${label}] × close left dead entry: ${JSON.stringify(afterX)}`,
    );
    steps.push(`${label}: Needs You × close leaves no dead entry`);

    // 4. Open Needs You -> Jump to thread closes drawer and lands on Boss chat
    await needsYouBtn.click();
    await drawer.waitFor({ state: "visible" });
    await page
      .locator(
        '[data-testid="split-supervision-drawer"]:visible button:has-text("Jump to thread →")',
      )
      .first()
      .click();
    await drawer.waitFor({ state: "hidden" });
    await page
      .locator('button:has-text("Show trace")')
      .waitFor({ state: "visible" });
    assert(
      (await readOpenChat(page)) === fixtures.conversation.title,
      `[${label}] Jump to thread did not open Boss chat`,
    );
    steps.push(`${label}: Needs You Jump to thread closes drawer`);

    // 5. Command Palette -> Back closes palette and keeps Boss chat
    await page.keyboard.press("Control+k");
    const palette = page.locator('[data-testid="command-palette-overlay"]');
    await palette.waitFor({ state: "visible" });
    await page.goBack();
    await palette.waitFor({ state: "hidden" });
    assert(
      (await readOpenChat(page)) === fixtures.conversation.title,
      `[${label}] Palette Back lost Boss chat`,
    );
    steps.push(`${label}: Command Palette -> Back closes palette`);

    // 6. Command Palette -> select Researcher -> Back returns to Boss chat (never reopens palette)
    await page.keyboard.press("Control+k");
    await palette.waitFor({ state: "visible" });
    const combo = page.locator(
      '[data-testid="command-palette-overlay"] input[role="combobox"]',
    );
    await combo.fill("Researcher");
    await combo.press("Enter");
    await palette.waitFor({ state: "hidden" });
    await page.waitForTimeout(80);
    assert(
      (await readOpenChat(page)) === researchChat.title,
      `[${label}] Palette select did not switch to Researcher: ${await readOpenChat(page)}`,
    );
    await page.goBack();
    await page.waitForTimeout(80);
    assert(
      (await palette.count()) === 0,
      `[${label}] Back after palette command reopened palette`,
    );
    assert(
      (await readOpenChat(page)) === fixtures.conversation.title,
      `[${label}] Back after palette command did not return to Boss chat`,
    );
    steps.push(`${label}: Command Palette select -> Back skips palette`);

    // 7. TracePanel -> Back closes trace and keeps Boss chat
    await page.locator('button:has-text("Show trace")').click();
    const traceDialog = page.locator(
      '[role="dialog"]:has(h2:has-text("Trace"))',
    );
    await traceDialog.waitFor({ state: "visible" });
    await page.goBack();
    await traceDialog.waitFor({ state: "hidden" });
    assert(
      (await readOpenChat(page)) === fixtures.conversation.title,
      `[${label}] TracePanel Back lost Boss chat`,
    );
    steps.push(`${label}: TracePanel -> Back closes trace`);

    // 8. BrowserTakeover -> Back closes takeover and sends `takeover.leave`
    log.takeoverLeaves.length = 0;
    await page.locator('button:has-text("Take over")').click();
    const liveView = page.locator('section[aria-label="Live view"]');
    await liveView.waitFor({ state: "visible" });
    await page.goBack();
    await liveView.waitFor({ state: "hidden" });
    await page.waitForTimeout(80);
    assert(
      log.takeoverLeaves.includes(activeBrowserHelp.id),
      `[${label}] BrowserTakeover Back did not call takeover.leave: ${JSON.stringify(log.takeoverLeaves)}`,
    );
    steps.push(
      `${label}: BrowserTakeover -> Back closes and calls takeover.leave`,
    );

    // 9. Settings -> Vault -> Emergency Purge dialog -> Back closes only dialog, then walks out of Settings
    // 1st Back returns to the Needs You triage drawer we jumped from in step 4; 2nd Back closes it to the chat list.
    await page.goBack();
    await drawer.waitFor({ state: "visible" });
    await page.goBack();
    await drawer.waitFor({ state: "hidden" });
    const tabSettings = page.locator(
      'nav[aria-label="Primary"] button:has-text("Settings")',
    );
    await tabSettings.waitFor({ state: "visible" });
    await tabSettings.click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await settingsDialog.waitFor({ state: "visible" });
    await page
      .locator('nav[aria-label="Settings sections"] button:has-text("Vault")')
      .click();
    const purgeTrigger = page.locator('button:has-text("Emergency Purge…")');
    await purgeTrigger.waitFor({ state: "visible" });
    await purgeTrigger.click();
    const purgeDialog = page.getByRole("dialog", { name: "Emergency Purge" });
    await purgeDialog.waitFor({ state: "visible" });

    // 1st Back: closes only PurgeDialog, Settings + Vault remain open
    await page.goBack();
    await purgeDialog.waitFor({ state: "hidden" });
    assert(
      (await settingsDialog.count()) === 1 &&
        (await purgeTrigger.count()) === 1,
      `[${label}] Back from PurgeDialog unexpectedly closed Settings`,
    );
    // 2nd Back: Vault detail -> Settings index
    await page.goBack();
    await page
      .locator('nav[aria-label="Settings sections"]')
      .waitFor({ state: "visible" });
    // 3rd Back: closes Settings overlay
    await page.goBack();
    await settingsDialog.waitFor({ state: "hidden" });
    steps.push(
      `${label}: Settings + Vault PurgeDialog -> Back unwinds 1 layer at a time`,
    );

    assert(
      pageErrors.length === 0,
      `[${label}] uncaught pageerror(s): ${pageErrors.join(" | ")}`,
    );
    assert(
      consoleErrors.length === 0,
      `[${label}] console.error(s): ${consoleErrors.join(" | ")}`,
    );
  } catch (err) {
    const diag = await page
      .evaluate<string>(
        `JSON.stringify({
          href: location.href,
          text: document.body?.innerText?.slice(0, 300),
          buttons: [...document.querySelectorAll("button")].slice(0, 12).map(b => ({ label: b.getAttribute("aria-label"), text: b.textContent?.trim(), vis: b.offsetParent !== null })),
        })`,
      )
      .catch(() => "<eval failed>");
    console.error(
      `[${label}] diag=${diag} pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)}`,
    );
    throw err;
  } finally {
    await context.close();
  }
}

async function exerciseDesktopViewport(
  browser: Browser,
  origin: string,
  hub: FakeHub,
  steps: string[],
): Promise<void> {
  const label = "1280x860";
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    isMobile: false,
    hasTouch: false,
    colorScheme: "light",
  });
  const log: RelayLog = { takeoverLeaves: [] };
  await relayClientSocket(context, hub, log);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  try {
    await page.goto(
      `${origin}/#chats&conversation=${fixtures.conversation.id}`,
    );
    const toggleBtn = page.locator(
      'button[aria-label="Toggle split supervision pane"]',
    );
    await toggleBtn.waitFor({ state: "visible", timeout: 10_000 });
    const beforeToggle = await readNavState(page);

    // 1. Toggle docked split pane -> stays out of history
    await toggleBtn.click();
    const drawer = page.locator(
      '[data-testid="split-supervision-drawer"]:visible',
    );
    await drawer.waitFor({ state: "visible" });
    const afterToggle = await readNavState(page);
    assert(
      afterToggle.state?.index === beforeToggle.state?.index &&
        afterToggle.state?.layers === undefined,
      `[${label}] desktop docked split pane pushed history: ${JSON.stringify(afterToggle)}`,
    );

    // Switch to Researcher chat -> docked split pane survives
    await page
      .locator('aside [aria-label="Bots"] button:has-text("Researcher")')
      .click();
    await page.waitForTimeout(80);
    assert(
      (await readOpenChat(page)) === researchChat.title,
      `[${label}] failed to switch to Researcher`,
    );
    assert(
      (await drawer.count()) === 1,
      `[${label}] desktop docked split pane closed on chat switch`,
    );

    // Back returns to Boss chat while docked split pane stays open
    await page.goBack();
    await page.waitForTimeout(80);
    assert(
      (await readOpenChat(page)) === fixtures.conversation.title,
      `[${label}] desktop Back did not return to Boss chat`,
    );
    assert(
      (await drawer.count()) === 1,
      `[${label}] desktop docked split pane closed on chat Back`,
    );
    steps.push(
      `${label}: desktop docked split pane stays out of history & survives chat switches`,
    );

    // 2. Command Palette on desktop still closes via Back
    await page.keyboard.press("Control+k");
    const palette = page.locator('[data-testid="command-palette-overlay"]');
    await palette.waitFor({ state: "visible" });
    await page.goBack();
    await palette.waitFor({ state: "hidden" });
    assert(
      (await drawer.count()) === 1,
      `[${label}] desktop docked split pane closed on palette Back`,
    );
    steps.push(`${label}: desktop Command Palette -> Back closes palette`);

    assert(
      pageErrors.length === 0,
      `[${label}] uncaught pageerror(s): ${pageErrors.join(" | ")}`,
    );
    assert(
      consoleErrors.length === 0,
      `[${label}] console.error(s): ${consoleErrors.join(" | ")}`,
    );
  } catch (err) {
    const diag = await page
      .evaluate<string>(
        `JSON.stringify({
          href: location.href,
          text: document.body?.innerText?.slice(0, 300),
          buttons: [...document.querySelectorAll("button")].slice(0, 12).map(b => ({ label: b.getAttribute("aria-label"), text: b.textContent?.trim(), vis: b.offsetParent !== null })),
        })`,
      )
      .catch(() => "<eval failed>");
    console.error(
      `[${label}] diag=${diag} pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)}`,
    );
    throw err;
  } finally {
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
        return Response.json({
          claimed: true,
          signedIn: true,
          role: "owner",
          loginName: "sarel",
          totp: false,
        });
      }
      if (pathname === "/api/auth/passkey/setup") {
        return Response.json({ passkeys: 1, skipped: false });
      }
      if (pathname === "/api/auth/passkeys") {
        return Response.json({ passkeys: [] });
      }
      if (pathname === "/favicon.ico") {
        return new Response(null, { status: 204 });
      }
      if (pathname === "/api/push/vapid-public-key") {
        return Response.json({ publicKey: null });
      }
      if (pathname === "/api/client/bootstrap") {
        return Response.json({});
      }
      if (pathname.startsWith("/api/chat/voice/")) {
        return Response.json({ stt: false, tts: false });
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
    for (const viewport of [
      { width: 360, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await exerciseMobileViewport(browser, origin, hub, viewport, steps);
    }
    await exerciseDesktopViewport(browser, origin, hub, steps);
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
  for (const name of steps) console.log(`ok - ${name}`);
}

main().then(
  () => {
    console.log("back-overlays-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`back-overlays-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
