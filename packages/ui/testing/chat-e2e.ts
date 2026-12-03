/**
 * U-03 browser check: the chat view's interactive parts in a real Chromium, against the FakeHub.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:chat            # CHROMIUM_PATH=… to pin a browser binary
 *
 * Not part of `bun test`: a browser is too slow and flaky for the default suite. It needs
 * `playwright-core` resolvable from packages/ui. That package is deliberately NOT a dependency of
 * this workspace (no lockfile change here), so the import is by a variable specifier and fails at
 * run time with a message saying what to install.
 *
 * The page is served from packages/ui/dist as static files only. The app's Hub URL is the page's
 * own origin (`hub-config.ts`), so the browser's `/ws/client` socket is intercepted with
 * Playwright's `routeWebSocket` and relayed to the FakeHub's real client endpoint. The token
 * travels in the URL fragment, as the app expects (INV-18 / hub-config.ts).
 */
import { mkdir } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const UI_ROOT = join(import.meta.dir, "..");
const DIST = join(UI_ROOT, "dist");
const SHOTS = join(UI_ROOT, ".proof", "shots");

const CODE = "echo hello-from-boky";
const ANSWER = `Here is the command:\n\n\`\`\`sh\n${CODE}\n\`\`\`\n`;
const TYPED = "hello from the e2e";

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Locator {
  click(): Promise<void>;
  fill(text: string): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
  inputValue(): Promise<string>;
  first(): Locator;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByLabel(text: string): Locator;
  getByText(text: string): Locator;
  evaluate<T>(expression: string): Promise<T>;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  screenshot(options: { path: string }): Promise<unknown>;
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
  grantPermissions(
    permissions: string[],
    options: { origin: string },
  ): Promise<void>;
  routeWebSocket(url: RegExp, handler: (route: WsRoute) => void): Promise<void>;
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

/**
 * Relays the app's `/ws/client` socket to the FakeHub. Frames are JSON text, so string relay
 * is enough. Messages the page sends before the upstream opens are queued, not dropped.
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

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const pw = await loadPlaywright();

  // The scripted conversation: one user message and one final answer with a fenced code block.
  // The run is finished, so the composer's next send is the only run-producing event.
  const initialEvents: NewEvent[] = [
    {
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    },
    { type: "message.created", data: { message: fixtures.userMessage } },
    {
      type: "message.created",
      data: { message: { ...fixtures.answer, text: ANSWER } },
    },
    { type: "run.finished", data: { run: fixtures.run } },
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
  const step = (name: string) => steps.push(name);

  try {
    const desktop = { width: 1280, height: 800 };
    const context = await browser.newContext({
      viewport: desktop,
      colorScheme: "light",
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin,
    });
    await relayClientSocket(context, hub.clientUrl);
    const page = await context.newPage();
    await page.goto(`${origin}/#token=${hub.clientToken}`);

    await page.getByRole("button", { name: /Files on the VM/ }).click();
    await page.getByText(CODE).first().waitFor({ timeout: 10_000 });
    await page
      .getByText("Here is the command")
      .first()
      .waitFor({ timeout: 10_000 });
    step("final answer renders with its code block");

    await page.getByRole("button", { name: "Copy" }).first().click();
    await page
      .getByRole("button", { name: "Copied" })
      .first()
      .waitFor({ timeout: 5_000 });
    const clipboard = await page.evaluate<string>(
      "navigator.clipboard.readText()",
    );
    assert(
      clipboard.trim() === CODE,
      `Copy put the wrong text on the clipboard (expected ${JSON.stringify(CODE)})`,
    );
    step("Copy puts the code block's text on the clipboard");

    // By role and exact name: "Message" as a label also matches the "Messages" list.
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill(TYPED);
    await page.keyboard.press("Enter");
    await hub.waitForCall("chat.send", {
      role: "client",
      where: (call) =>
        (call.params as { text?: unknown } | null)?.text === TYPED,
      timeoutMs: 10_000,
    });
    assert(
      (await composer.inputValue()) === "",
      "the composer was not cleared after Enter sent the message",
    );
    step("Enter sends the typed text as chat.send");

    await composer.fill("line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("line two");
    await page.waitForTimeout(300);
    assert(
      (await composer.inputValue()) === "line one\nline two",
      "Shift+Enter did not insert a newline into the composer",
    );
    const sentPartial = hub.received.some(
      (call) =>
        call.method === "chat.send" &&
        typeof (call.params as { text?: unknown } | null)?.text === "string" &&
        (call.params as { text: string }).text.includes("line one"),
    );
    assert(
      !sentPartial,
      "Shift+Enter sent the message instead of inserting a newline",
    );
    await composer.fill("");
    step("Shift+Enter inserts a newline and does not send");

    await mkdir(SHOTS, { recursive: true });
    for (const width of [390, 1280]) {
      const shotContext = await browser.newContext({
        viewport: { width, height: 800 },
        colorScheme: "light",
      });
      await relayClientSocket(shotContext, hub.clientUrl);
      const shot = await shotContext.newPage();
      await shot.goto(`${origin}/#token=${hub.clientToken}`);
      await shot
        .getByRole("list", { name: "Archived bots" })
        .waitFor({ timeout: 10_000 });
      await shot.screenshot({ path: join(SHOTS, `empty-${width}.png`) });
      await shotContext.close();
      step(`empty state screenshot at ${width}px saved`);
    }
    await context.close();
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
  for (const name of steps) console.log(`ok - ${name}`);
}

main().then(
  () => {
    console.log("chat-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`chat-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
