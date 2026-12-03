/**
 * DF-20 browser check: the Chats column has no row without its bot or group, in a real Chromium
 * at 1280x800 and 412x915, light and dark, against the FakeHub and `chat-list.ts`'s fixture.
 *
 *   bun run --filter @bokybot/ui build
 *   bun run --cwd packages/ui e2e:chat-list       # CHROMIUM_PATH=… to pin a browser binary
 *
 * Not part of `bun test`, and like `chat-e2e.ts` it needs `playwright-core` resolvable from
 * packages/ui without it being a dependency. The FakeHub doesn't serve `bot.list`, so the relay
 * answers it with the fixture's bots. Two screenshots (top, and scrolled to the end) go to
 * `.proof/df-20/` or `PROOF_DIR`. They are taken before asserting, so a run on the parent
 * commit gives the "before" shots. OB-66: the column is one row per live bot, with no
 * "Archived bots" group; picking one opens its main chat.
 */
import { mkdir } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { MessageId } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";
import { BOTS, CONVERSATIONS, ORDER_TITLE } from "./chat-list.ts";

const UI_ROOT = join(import.meta.dir, "..");
const DIST = join(UI_ROOT, "dist");
const SHOTS = process.env.PROOF_DIR || join(UI_ROOT, ".proof", "df-20");

// The slice of playwright-core this script uses, typed locally so the file type-checks without it.
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): {
    waitFor(options?: { timeout?: number }): Promise<void>;
    press(key: string): Promise<void>;
  };
  getByText(text: string): {
    waitFor(options?: { timeout?: number }): Promise<void>;
  };
  evaluate<T>(expression: string): Promise<T>;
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
 * Relays the app's `/ws/client` socket to the FakeHub, as in `chat-e2e.ts`, except that
 * `bot.list` (which the FakeHub doesn't serve) is answered here with the fixture's bots.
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
      const frame = JSON.parse(text) as { id?: unknown; method?: unknown };
      if (frame.method === "bot.list") {
        route.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { bots: BOTS },
          }),
        );
        return;
      }
      if (open) upstream.send(text);
      else pending.push(text);
    });
    route.onClose(() => upstream.close());
  });
}

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 412, height: 915 },
] as const;

// Every row of the side column: its first control's accessible name (aria-label, else text).
const ROWS = `[...document.querySelectorAll("main aside li")].map((li) => {
  const b = li.querySelector("button");
  return {
    name: (b && (b.getAttribute("aria-label") || b.textContent || "").trim()) || "",
    avatar: !!b?.querySelector("[data-avatar]")
  };
})`;

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun run --filter @bokybot/ui build` first",
  );
  const pw = await loadPlaywright();

  // Oldest first, so the store ends up newest first as the fixture lists them. The order chat
  // carries Boss's request on its answer (DF-15).
  const initialEvents: NewEvent[] = [
    ...[...CONVERSATIONS].reverse().map(
      (conversation): NewEvent => ({
        type: "conversation.created",
        data: { conversation },
      }),
    ),
    {
      type: "message.created",
      data: {
        message: {
          ...fixtures.answer,
          id: MessageId.parse("msg_order00001"),
          conversationId:
            CONVERSATIONS.find((c) => c.title === ORDER_TITLE)?.id ??
            fixtures.conversation.id,
          requestedBy: { botId: fixtures.boss.id, name: "Boss" },
        },
      },
    },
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
  const failures: string[] = [];
  await mkdir(SHOTS, { recursive: true });

  try {
    for (const vp of VIEWPORTS) {
      for (const colorScheme of ["light", "dark"] as const) {
        const at = `${vp.name} ${vp.width}x${vp.height} ${colorScheme}`;
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          colorScheme,
        });
        await relayClientSocket(context, hub.clientUrl);
        const page = await context.newPage();
        await page.goto(`${origin}/#chats&token=${hub.clientToken}`);
        await page
          .getByRole("list", { name: /^Bots$/ })
          .waitFor({ timeout: 10_000 });
        // Every bot is in before anything is counted.
        for (let i = 0; i < 50; i++) {
          const shown = await page.evaluate<number>(
            `document.querySelectorAll('main aside [aria-label="Bots"] li').length`,
          );
          if (shown === BOTS.length) break;
          await page.waitForTimeout(100);
        }
        await page.waitForTimeout(200);
        await page.screenshot({
          path: join(SHOTS, `chats-${vp.width}-${colorScheme}.png`),
        });
        await page.evaluate(
          `document.querySelector("main aside").scrollTop = 1e6`,
        );
        await page.waitForTimeout(100);
        await page.screenshot({
          path: join(SHOTS, `chats-${vp.width}-${colorScheme}-end.png`),
        });

        const rows =
          await page.evaluate<{ name: string; avatar: boolean }[]>(ROWS);
        // OB-66: one row per live bot; chats live in the chats column beside it.
        const expected = BOTS.length;
        const check = (condition: boolean, message: string) => {
          if (!condition) failures.push(`${at}: ${message}`);
        };
        check(
          rows.length === expected,
          `${rows.length} rows in the chats column, expected ${expected}`,
        );
        for (const row of rows) {
          check(
            BOTS.some((b) => row.name.startsWith(b.name)),
            `a row names no bot: "${row.name}"`,
          );
          check(row.avatar, `a bot row has no avatar: "${row.name}"`);
        }
        const flat = await page.evaluate<number>(
          `document.querySelectorAll('[aria-label="Conversations"]').length`,
        );
        check(flat === 0, "the old flat conversation list is back");
        if (rows.length === expected && flat === 0) {
          // Picking a bot opens its main chat, not a topical one (OB-61).
          await page.getByRole("button", { name: /^Coder,/ }).press("Enter");
          await page.getByRole("heading", { name: "Coder" }).waitFor();
          const sideVisible = await page.evaluate<boolean>(
            `document.querySelector("main aside").getBoundingClientRect().width > 0`,
          );
          check(
            sideVisible === (vp.name === "desktop"),
            "the open chat lost the desktop side column or the mobile pane",
          );
          if (vp.name === "mobile") {
            // OB-70: the header's one Chats button, then its plain "All bots".
            await page.getByRole("button", { name: "Chats" }).press("Enter");
            await page.getByRole("button", { name: "All bots" }).press("Enter");
          }
        }
        steps.push(
          `${at}: ${rows.length} bot rows, each names its bot, no flat list`,
        );
        await context.close();
      }
    }
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
  assert(failures.length === 0, failures.join("\n"));
  for (const name of steps) console.log(`ok - ${name}`);
}

main().then(
  () => {
    console.log("chat-list-e2e passed");
    process.exit(0);
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
