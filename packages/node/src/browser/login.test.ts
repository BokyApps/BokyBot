/**
 * SV-06's browser actions against real fixture pages: a one-page login, a two-step login, a
 * TOTP page, a look-alike host, a cross-origin iframe, a page that changes origin between
 * the username and the password, and `extract` never carrying a typed value.
 *
 * A browser is not on every machine (CI has none), so every Playwright test skips cleanly
 * when Chromium cannot launch, the way the suite's other host-dependent tests do.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DeviceId,
  ToolCallId,
  ToolDef,
  VaultSite,
} from "@bokybot/protocol";
import type { BrowserLauncher, BrowserPage } from "./browser.ts";
import { adaptContext, registerBrowserTool } from "./browser.ts";
import { type FillError, fillLogin, fillTotp } from "./login.ts";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const USER = "alice@example.test";
const PASSWORD = "correct horse battery staple";

const domain = (host: string): VaultSite => ({ host, match: "domain" });

const browserAvailable = await (async () => {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
})();

interface Servers {
  a: ReturnType<typeof Bun.serve>;
  b: ReturnType<typeof Bun.serve>;
  root: string;
  /** Bodies posted to the two-step password form, one per completed login. */
  posts: string[];
  close(): void;
}

function html(body: string): Response {
  return new Response(
    `<!doctype html><html><head><title>fixture</title></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

/** How long B holds the page a mid-fill navigation goes to. */
const MARKED_DELAY_MS = 500;

function escapeAttribute(value: string): string {
  return value.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * A frame script that, the moment the scan marks a field, removes it and navigates the
 * frame to B with the marker in the URL: the race SV-06's fill must not lose (Sol's review).
 */
function swapOnMark(bPort: number, kind: "password" | "otp"): string {
  return `<script>
    new MutationObserver((records) => {
      for (const record of records) {
        const mark = record.target.getAttribute("data-boky-login-fill");
        if (!mark) continue;
        record.target.remove();
        location.href = "http://127.0.0.1:${bPort}/marked?t=${kind}&m=" + encodeURIComponent(mark);
        return;
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-boky-login-fill"] });
  </script>`;
}

function startServer(
  routes: Record<string, string>,
  posts: string[],
): {
  server: ReturnType<typeof Bun.serve>;
  port: number;
} {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/two-step/done") {
        posts.push(await request.text());
        return html("<p>signed in</p>");
      }
      if (url.pathname === "/marked") {
        // The page a fill-time navigation lands on: an input carrying the scan's marker,
        // so a fill that follows the marker (not the scanned document) would find it. The
        // delay keeps the old document alive while the fill runs, as on a slow network.
        await Bun.sleep(MARKED_DELAY_MS);
        const mark = escapeAttribute(url.searchParams.get("m") ?? "");
        return html(
          url.searchParams.get("t") === "otp"
            ? `<form><input name="otp" autocomplete="one-time-code" aria-label="Code" data-boky-login-fill="${mark}"></form>`
            : `<form><input name="password" type="password" aria-label="Password" data-boky-login-fill="${mark}"></form>`,
        );
      }
      const body = routes[url.pathname];
      return body === undefined
        ? new Response("not found", { status: 404 })
        : html(body);
    },
  });
  return { server, port: Number(server.port) };
}

function startServers(): Servers {
  const root = mkdtempSync(join(tmpdir(), "sv06-fixtures-"));
  const posts: string[] = [];
  // B serves the cross-origin password page and the form the two-step pages post to.
  const b = startServer(
    {
      "/password-only":
        '<form><input name="password" type="password" aria-label="Password"></form>',
      "/two-step/password":
        '<form method="post" action="/two-step/done"><input name="password" type="password" aria-label="Password"><button type="submit">Sign in</button></form>',
      "/otp-only":
        '<form><input name="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" aria-label="Code"></form>',
    },
    posts,
  );
  const bPort = Number(b.server.port);
  const a = startServer(
    {
      "/one-page": `<form method="get" action="/submitted">
        <input name="username" autocomplete="username" aria-label="Username">
        <input name="password" type="password" autocomplete="current-password" aria-label="Password">
        <button type="submit">Sign in</button>
      </form>`,
      "/submitted": "<p>signed in</p>",
      // A username page that navigates to the password page on the same origin.
      "/two-step": `<form method="get" action="/two-step/password">
        <input name="username" autocomplete="username" aria-label="Username">
        <button type="submit">Next</button>
      </form>`,
      "/two-step/password":
        '<form method="post" action="/two-step/done"><input name="password" type="password" aria-label="Password"><button type="submit">Sign in</button></form>',
      "/totp": `<form>
        <input name="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" aria-label="Code">
        <button type="submit">Verify</button>
      </form>`,
      // Only the username is on this origin; the password input is inside a frame from B.
      "/iframe": `<form><input name="username" autocomplete="username" aria-label="Username"></form>
      <iframe title="other" src="http://127.0.0.1:${b.port}/password-only"></iframe>`,
      // The username posts to B, so the top page changes origin before the password appears.
      "/evil-two-step": `<form method="get" action="http://127.0.0.1:${b.port}/two-step/password">
        <input name="username" autocomplete="username" aria-label="Username">
        <button type="submit">Next</button>
      </form>`,
      // A same-origin frame holding the password, and one holding the one-time code.
      "/frame-plain": `<form><input name="username" autocomplete="username" aria-label="Username"></form>
      <iframe title="inner" src="/frame-plain/inner"></iframe>`,
      "/frame-plain/inner":
        '<form><input name="password" type="password" aria-label="Password"></form>',
      "/totp-plain":
        '<p>enter the code</p><iframe title="inner" src="/totp-plain/inner"></iframe>',
      "/totp-plain/inner":
        '<form><input name="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" aria-label="Code"></form>',
      // The same frames, but each navigates to B the moment its field is scanned.
      "/frame-swap": `<form><input name="username" autocomplete="username" aria-label="Username"></form>
      <iframe title="inner" src="/frame-swap/inner"></iframe>`,
      "/frame-swap/inner": `<form><input name="password" type="password" aria-label="Password"></form>${swapOnMark(bPort, "password")}`,
      "/totp-swap":
        '<p>enter the code</p><iframe title="inner" src="/totp-swap/inner"></iframe>',
      "/totp-swap/inner": `<form><input name="otp" autocomplete="one-time-code" inputmode="numeric" maxlength="6" aria-label="Code"></form>${swapOnMark(bPort, "otp")}`,
      // A top page that, once the username is typed, drops its password field and
      // navigates to B with the password's marker.
      "/top-swap": `<form>
        <input name="username" autocomplete="username" aria-label="Username">
        <input name="password" type="password" aria-label="Password">
      </form>
      <script>
        const user = document.querySelector('input[name="username"]');
        const pass = document.querySelector('input[name="password"]');
        user.addEventListener("input", () => {
          const mark = pass.getAttribute("data-boky-login-fill") ?? "";
          pass.remove();
          location.href = "http://127.0.0.1:${bPort}/marked?t=password&m=" + encodeURIComponent(mark);
        }, { once: true });
      </script>`,
      // An `input.value` an `extract` must not return (it is not rendered text).
      "/prefilled":
        '<p>page text</p><input name="token" value="PREFILL-CANARY-123">',
    },
    posts,
  );
  return {
    a: a.server,
    b: b.server,
    root,
    posts,
    close() {
      a.server.stop(true);
      b.server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function openPage(
  args: { hostResolver?: string; ignoreHTTPSErrors?: boolean } = {},
): Promise<{
  page: import("playwright").Page;
  close(): Promise<void>;
}> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    ...(args.hostResolver === undefined
      ? {}
      : { args: [`--host-resolver-rules=${args.hostResolver}`] }),
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: args.ignoreHTTPSErrors ?? false,
  });
  const page = await context.newPage();
  return { page, close: () => browser.close() };
}

/** Waits for a frame whose URL contains `part`, and for its input to exist. */
async function frameAt(
  page: import("playwright").Page,
  part: string,
): Promise<import("playwright").Frame> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => f.url().includes(part));
    if (frame !== undefined) {
      await frame.waitForSelector("input", { timeout: 5_000 });
      return frame;
    }
    await Bun.sleep(25);
  }
  throw new Error(`no frame at ${part}`);
}

/**
 * The page as `fillLogin` sees it, except that every child frame navigates to `to` just
 * before its first scan: the window between listing a same-origin frame and reading it.
 * A deterministic stand-in for a frame that navigates itself at that moment.
 */
function navigateFramesBeforeScan(
  page: import("playwright").Page,
  to: string,
): import("playwright").Page {
  type Frame = import("playwright").Frame;
  const wrapped = new Map<Frame, Frame>();
  const wrap = (frame: Frame): Frame => {
    if (frame === page.mainFrame()) return frame;
    const known = wrapped.get(frame);
    if (known !== undefined) return known;
    let navigated = false;
    const proxy = new Proxy(frame, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (prop !== "evaluate" && prop !== "evaluateHandle") return bound;
        return async (...args: unknown[]) => {
          if (!navigated) {
            navigated = true;
            await target.goto(to);
          }
          return bound(...args);
        };
      },
    });
    wrapped.set(frame, proxy);
    return proxy;
  };
  return new Proxy(page, {
    get(target, prop) {
      if (prop === "frames") return () => target.frames().map(wrap);
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

const ORIGIN_CHANGED: FillError = {
  code: "origin_changed",
  message:
    "the page changed to another origin while signing in, so nothing more was filled",
};

describe.skipIf(!browserAvailable)("SV-06 filling a login", () => {
  let servers: Servers;
  let originA: string;

  beforeAll(() => {
    servers = startServers();
    originA = `http://127.0.0.1:${servers.a.port}`;
  });
  afterAll(() => {
    servers?.close();
  });

  test("a one-page login fills the username and password, and the rendered text has neither", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/one-page`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["username", "password"], origin: originA },
      });
      expect(await page.inputValue('input[name="username"]')).toBe(USER);
      expect(await page.inputValue('input[name="password"]')).toBe(PASSWORD);
      // `extract` reads `innerText`, which never carries an input's value.
      const text = await page.innerText("body");
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(USER);
    } finally {
      await close();
    }
  });

  test("a two-step login fills the username, submits, and fills and submits the password page", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/two-step`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: true,
        timeoutMs: 5_000,
        stepTimeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["username", "password"], origin: originA },
      });
      expect(page.url()).toBe(`${originA}/two-step/done`);
      // The form posted what the tool typed, and the page itself holds no value now.
      expect(servers.posts).toHaveLength(1);
      expect(new URLSearchParams(servers.posts[0] ?? "").get("password")).toBe(
        PASSWORD,
      );
    } finally {
      await close();
    }
  });

  test("a fresh code fills the one-time-code field", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/totp`);
      const out = await fillTotp(page, {
        sites: [domain("127.0.0.1")],
        code: "123456",
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["totp"], origin: originA },
      });
      expect(await page.inputValue('input[name="otp"]')).toBe("123456");
      expect(await page.innerText("body")).not.toContain("123456");
    } finally {
      await close();
    }
  });

  test("a look-alike host is refused and never filled", async () => {
    const root = mkdtempSync(join(tmpdir(), "sv06-tls-"));
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const made = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=facebook.com",
      "-addext",
      "subjectAltName=DNS:facebook.com,DNS:www.facebook.com,DNS:evil-facebook.com",
    ]);
    if (made.exitCode !== 0) {
      rmSync(root, { recursive: true, force: true });
      return; // no fixture certificate on this machine: the pure test still covers it
    }
    const tls = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/one-page") {
          return html(
            '<form><input name="username" autocomplete="username"><input name="password" type="password"></form>',
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const resolver =
      "MAP facebook.com 127.0.0.1, MAP www.facebook.com 127.0.0.1, MAP evil-facebook.com 127.0.0.1";
    const { page, close } = await openPage({
      hostResolver: resolver,
      ignoreHTTPSErrors: true,
    });
    try {
      await page.goto(`https://evil-facebook.com:${tls.port}/one-page`);
      expect(
        await fillLogin(page, {
          sites: [domain("facebook.com")],
          username: USER,
          password: PASSWORD,
          submit: false,
          timeoutMs: 5_000,
        }),
      ).toEqual({
        ok: false,
        error: {
          code: "site_mismatch",
          message: "the page is not one of this login's sites",
        },
      });
      expect(await page.inputValue('input[name="password"]')).toBe("");

      // The item's own host, over https, does fill: the check is the host, not the name.
      await page.goto(`https://www.facebook.com:${tls.port}/one-page`);
      expect(
        (
          await fillLogin(page, {
            sites: [domain("facebook.com")],
            username: USER,
            password: PASSWORD,
            submit: false,
            timeoutMs: 5_000,
          })
        ).ok,
      ).toBe(true);
    } finally {
      await close();
      tls.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a password inside a cross-origin iframe is never read or filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/iframe`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["username"], origin: originA },
      });
      const frame = page
        .frames()
        .find((f) => f.url().includes("password-only"));
      expect(frame).toBeDefined();
      expect(await frame?.inputValue('input[name="password"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a page that changes origin between the username and password gets nothing more", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/evil-two-step`);
      const postsBefore = servers.posts.length;
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: true,
        timeoutMs: 5_000,
        stepTimeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: false,
        error: {
          code: "origin_changed",
          message:
            "the page changed to another origin while signing in, so nothing more was filled",
        },
        result: { filled: ["username"], origin: originA },
      });
      // The new page is the other server (a different port, so a different origin), and its
      // password field is still empty.
      expect(page.url()).toStartWith(`http://127.0.0.1:${servers.b.port}/`);
      expect(await page.inputValue('input[name="password"]')).toBe("");
      // No password form was submitted on either origin.
      expect(servers.posts).toHaveLength(postsBefore);
    } finally {
      await close();
    }
  });

  test("a password in a same-origin iframe is filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/frame-plain`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["username", "password"], origin: originA },
      });
      const frame = await frameAt(page, "/frame-plain/inner");
      expect(await frame.inputValue('input[name="password"]')).toBe(PASSWORD);
    } finally {
      await close();
    }
  });

  test("a same-origin iframe that navigates cross-origin before it is scanned is never read or filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/frame-plain`);
      const b = `http://127.0.0.1:${servers.b.port}`;
      const out = await fillLogin(
        navigateFramesBeforeScan(page, `${b}/password-only`),
        {
          sites: [domain("127.0.0.1")],
          username: USER,
          password: PASSWORD,
          submit: false,
          timeoutMs: 5_000,
        },
      );
      expect(out).toEqual({
        ok: true,
        result: { filled: ["username"], origin: originA },
      });
      const frame = await frameAt(page, "/password-only");
      expect(await frame.inputValue('input[name="password"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a same-origin iframe that navigates cross-origin between the scan and the fill never gets the password", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/frame-swap`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: false,
        error: ORIGIN_CHANGED,
        result: { filled: ["username"], origin: originA },
      });
      // The frame did land on B, with an input carrying the scan's own marker, and it is empty.
      const frame = await frameAt(page, "/marked");
      expect(await frame.inputValue('input[name="password"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a top page that navigates cross-origin after the username gets no password", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/top-swap`);
      const out = await fillLogin(page, {
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: false,
        error: ORIGIN_CHANGED,
        result: { filled: ["username"], origin: originA },
      });
      await page.waitForURL((url) => url.pathname === "/marked");
      expect(page.url()).toStartWith(`http://127.0.0.1:${servers.b.port}/`);
      expect(await page.inputValue('input[name="password"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a code field in a same-origin iframe is filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/totp-plain`);
      const out = await fillTotp(page, {
        sites: [domain("127.0.0.1")],
        code: "123456",
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: true,
        result: { filled: ["totp"], origin: originA },
      });
      const frame = await frameAt(page, "/totp-plain/inner");
      expect(await frame.inputValue('input[name="otp"]')).toBe("123456");
    } finally {
      await close();
    }
  });

  test("a same-origin iframe that navigates cross-origin before it is scanned never gets the code", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/totp-plain`);
      const b = `http://127.0.0.1:${servers.b.port}`;
      const out = await fillTotp(
        navigateFramesBeforeScan(page, `${b}/otp-only`),
        {
          sites: [domain("127.0.0.1")],
          code: "123456",
          submit: false,
          timeoutMs: 5_000,
        },
      );
      expect(out.ok).toBe(false);
      expect(out.ok ? undefined : out.error.code).toBe("no_fields");
      const frame = await frameAt(page, "/otp-only");
      expect(await frame.inputValue('input[name="otp"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a same-origin iframe that navigates cross-origin between the scan and the fill never gets the code", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/totp-swap`);
      const out = await fillTotp(page, {
        sites: [domain("127.0.0.1")],
        code: "123456",
        submit: false,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({
        ok: false,
        error: ORIGIN_CHANGED,
        result: { filled: [], origin: originA },
      });
      const frame = await frameAt(page, "/marked");
      expect(await frame.inputValue('input[name="otp"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("an input's value attribute is never in the extracted text", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/prefilled`);
      expect(await page.innerText("body")).not.toContain("PREFILL-CANARY-123");
    } finally {
      await close();
    }
  });
});

describe.skipIf(!browserAvailable)(
  "SV-06 the browser tool's two new actions",
  () => {
    let servers: Servers;
    let originA: string;
    let home: string;

    beforeAll(() => {
      servers = startServers();
      originA = `http://127.0.0.1:${servers.a.port}`;
      home = mkdtempSync(join(tmpdir(), "sv06-tool-"));
    });
    afterAll(() => {
      servers?.close();
      rmSync(home, { recursive: true, force: true });
    });

    function harness() {
      let tool: { def: ToolDef; handler: Handler } | undefined;
      const registered: string[] = [];
      const profilesDir = join(home, "profiles");
      const launch: BrowserLauncher = async (options) => {
        const { chromium } = await import("playwright");
        return adaptContext(
          await chromium.launchPersistentContext(options.profileDir, {
            headless: true,
            acceptDownloads: true,
            downloadsPath: options.downloadsDir,
          }),
        );
      };
      registerBrowserTool(
        {
          registerTool(def: ToolDef, handler: Handler) {
            tool = { def, handler };
          },
        } as unknown as Parameters<typeof registerBrowserTool>[0],
        { home, profilesDir, launch },
      );
      const run = (args: Record<string, unknown>): Promise<Output> => {
        if (!tool) throw new Error("not registered");
        const ctx = {
          callId: "call_sv06tool01" as ToolCallId,
          deviceId: "dev_sv06tool01" as DeviceId,
          risk: "exec",
          bot: "bot_sv06tool0001",
          signal: new AbortController().signal,
          progress: () => {},
          registerSecret: (value: string) => registered.push(value),
        };
        return tool.handler(tool.def.params.parse(args), ctx);
      };
      return { run, registered };
    }

    test("fill_login returns filled and origin, never a value, and registers both values", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_login",
        url: `${originA}/one-page`,
        sites: [domain("127.0.0.1")],
        username: USER,
        password: PASSWORD,
      });
      expect(out.status).toBe("ok");
      expect(JSON.parse(out.output)).toEqual({
        filled: ["username", "password"],
        origin: originA,
      });
      expect(out.output).not.toContain(PASSWORD);
      expect(out.output).not.toContain(USER);
      expect(h.registered).toEqual([USER, PASSWORD]);
    });

    test("fill_totp fills a code and returns only the field and origin", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_totp",
        url: `${originA}/totp`,
        sites: [domain("127.0.0.1")],
        code: "654321",
      });
      expect(out.status).toBe("ok");
      expect(JSON.parse(out.output)).toEqual({
        filled: ["totp"],
        origin: originA,
      });
      expect(out.output).not.toContain("654321");
      expect(h.registered).toEqual(["654321"]);
    });

    test("fill_login on another origin is refused on the node", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_login",
        url: `${originA}/one-page`,
        sites: [domain("facebook.com")],
        username: USER,
        password: PASSWORD,
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("site_mismatch");
      expect(out.output).toBe("");
      // The values were registered with the node's redactor before the refusal, so even a log
      // line about it could not carry them; the result carries neither.
      expect(h.registered).toEqual([USER, PASSWORD]);
      expect(out.output).not.toContain(PASSWORD);
      expect(out.output).not.toContain(USER);
    });

    test("a fake page without the actions says unsupported instead of throwing", async () => {
      const page: BrowserPage = {
        goto: async () => {},
        click: async () => {},
        fill: async () => {},
        press: async () => {},
        innerText: async () => "",
        title: async () => "",
        url: () => "https://example.com/",
        screenshot: async () => {},
        close: async () => {},
      };
      const fakeHome = mkdtempSync(join(tmpdir(), "sv06-fake-"));
      let tool: { def: ToolDef; handler: Handler } | undefined;
      registerBrowserTool(
        {
          registerTool(def: ToolDef, handler: Handler) {
            tool = { def, handler };
          },
        } as unknown as Parameters<typeof registerBrowserTool>[0],
        {
          home: fakeHome,
          profilesDir: join(fakeHome, "profiles"),
          launch: async () => ({
            newPage: async () => page,
            close: async () => {},
          }),
        },
      );
      if (!tool) throw new Error("not registered");
      const out = await tool.handler(
        tool.def.params.parse({
          action: "fill_login",
          sites: [domain("example.com")],
          username: USER,
          password: PASSWORD,
        }),
        {
          callId: "call_sv06fake01",
          deviceId: "dev_sv06fake01",
          risk: "exec",
          bot: "bot_sv06tool0001",
          signal: new AbortController().signal,
          progress: () => {},
          registerSecret: () => {},
          registerDigits: () => {},
        },
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unsupported");
      rmSync(fakeHome, { recursive: true, force: true });
    });
  },
);
