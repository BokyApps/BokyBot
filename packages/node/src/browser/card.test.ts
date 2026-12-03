/**
 * SV-07's browser action against real fixture pages: a one-page checkout, separate month and
 * year selects, name/id only fields, a page on another origin, a page that navigates away
 * mid-fill, a card form inside a same-origin frame, a card form only inside a cross-origin
 * payment frame, and `extract` never carrying a typed card value.
 *
 * A browser is not on every machine (CI has none), so every Playwright test skips cleanly
 * when Chromium cannot launch, the way `login.test.ts` does.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import { createRedactor } from "../redact.ts";
import type { BrowserLauncher, BrowserPage } from "./browser.ts";
import { adaptContext, registerBrowserTool } from "./browser.ts";
import { fillCard } from "./card.ts";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

const HOLDER = "Alice Example";
const NUMBER = "4242424242424242";
const EXP_MONTH = "12";
const EXP_YEAR = "2029";
const CODE = "9876";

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
  /** Bodies of the POSTs a fixture checkout received, newest last. */
  posts: string[];
  close(): void;
}

function html(body: string): Response {
  return new Response(
    `<!doctype html><html><head><title>fixture</title></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function escapeAttribute(value: string): string {
  return value.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** How long B holds the page a mid-fill navigation goes to. */
const MARKED_DELAY_MS = 500;

const MONTH_OPTIONS = Array.from(
  { length: 12 },
  (_, i) => `<option value="${i + 1}">${i + 1}</option>`,
).join("");

const YEAR_OPTIONS = ["2028", "2029", "2030"]
  .map((year) => `<option value="${year}">${year}</option>`)
  .join("");

const CARD_FORM = `<form>
  <input name="name" autocomplete="cc-name" aria-label="Name on card">
  <input name="number" autocomplete="cc-number" aria-label="Card number">
  <input name="exp" autocomplete="cc-exp" aria-label="Expiry date">
  <input name="cvc" autocomplete="cc-csc" aria-label="Security code">
  <button type="submit">Pay</button>
</form>`;

const SPLIT_FORM = `<form>
  <input name="name" autocomplete="cc-name" aria-label="Name on card">
  <input name="number" autocomplete="cc-number" aria-label="Card number">
  <select name="exp-month" autocomplete="cc-exp-month" aria-label="Expiry month">
    <option value="">Month</option>${MONTH_OPTIONS}
  </select>
  <select name="exp-year" autocomplete="cc-exp-year" aria-label="Expiry year">
    <option value="">Year</option>${YEAR_OPTIONS}
  </select>
  <input name="cvc" autocomplete="cc-csc" aria-label="Security code">
</form>`;

const PLAIN_FORM = `<form>
  <input name="cardholder-name" aria-label="Name on the card">
  <input name="CardNumber" aria-label="Number">
  <select name="exp_month" aria-label="Month">
    <option value="">Month</option>${MONTH_OPTIONS}
  </select>
  <select name="exp_year" aria-label="Year">
    <option value="">Year</option>${YEAR_OPTIONS}
  </select>
  <input name="cvv" aria-label="CVV">
</form>`;

/** A real checkout: pressing Enter posts what was typed to the server (SV-07's F3). */
const PAY_FORM = `<form method="post" action="/paid">
  <input name="name" autocomplete="cc-name" aria-label="Name on card">
  <input name="number" autocomplete="cc-number" aria-label="Card number">
  <input name="exp" autocomplete="cc-exp" aria-label="Expiry date">
  <input name="cvc" autocomplete="cc-csc" aria-label="Security code">
  <button type="submit">Pay</button>
</form>`;

/**
 * A checkout with no security-code field whose last field is the expiry-year select:
 * Enter in a select submits nothing, so the fill must submit the form itself (review 2).
 */
const PAY_SELECT_FORM = `<form method="post" action="/paid">
  <input name="number" autocomplete="cc-number" aria-label="Card number">
  <select name="exp-month" autocomplete="cc-exp-month" aria-label="Expiry month">
    <option value="">Month</option>${MONTH_OPTIONS}
  </select>
  <select name="exp-year" autocomplete="cc-exp-year" aria-label="Expiry year">
    <option value="">Year</option>${YEAR_OPTIONS}
  </select>
  <button type="submit">Pay</button>
</form>`;

/** The same checkout with no button at all: `requestSubmit()` still posts it. */
const PAY_NO_BUTTON_FORM = PAY_SELECT_FORM.replace(
  '<button type="submit">Pay</button>',
  "",
);

/** A checkout whose pay button is disabled: nothing may be submitted around it. */
const PAY_DISABLED_FORM = PAY_FORM.replace(
  '<button type="submit">Pay</button>',
  '<button type="submit" disabled>Pay</button>',
);

function startServer(
  routes: Record<string, string>,
  posts: string[] = [],
): {
  server: ReturnType<typeof Bun.serve>;
} {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/paid") {
        posts.push(await request.text());
        return html("<p>Paid</p>");
      }
      if (url.pathname === "/marked") {
        // The page a fill-time navigation lands on: an input carrying the scan's marker, so
        // a fill that follows the marker (not the scanned document) would find it. The
        // delay keeps the old document alive while the fill runs, as on a slow network.
        await Bun.sleep(MARKED_DELAY_MS);
        const mark = escapeAttribute(url.searchParams.get("m") ?? "");
        return html(
          `<form><input name="number" aria-label="Card number" data-boky-card-fill="${mark}"></form>`,
        );
      }
      const body = routes[url.pathname];
      return body === undefined
        ? new Response("not found", { status: 404 })
        : html(body);
    },
  });
  return { server };
}

function startServers(): Servers {
  const root = mkdtempSync(join(tmpdir(), "sv07-fixtures-"));
  // B is another origin: the payment provider's frame, and the page a swap navigates to.
  const b = startServer({
    "/frame-fields": CARD_FORM,
    "/payment-only": `<p>pay here</p>`,
  });
  const posts: string[] = [];
  const a = startServer(
    {
      "/one-page": CARD_FORM,
      "/split": SPLIT_FORM,
      "/plain": PLAIN_FORM,
      "/pay": PAY_FORM,
      "/pay-select": PAY_SELECT_FORM,
      "/pay-no-button": PAY_NO_BUTTON_FORM,
      "/pay-disabled": PAY_DISABLED_FORM,
      // A top page that drops the number field and navigates to B once the name is typed.
      "/top-swap": `<form>
      <input name="name" autocomplete="cc-name" aria-label="Name on card">
      <input name="number" autocomplete="cc-number" aria-label="Card number">
      <input name="cvc" autocomplete="cc-csc" aria-label="Security code">
    </form>
    <script>
      const name = document.querySelector('input[name="name"]');
      const number = document.querySelector('input[name="number"]');
      name.addEventListener("input", () => {
        const mark = number.getAttribute("data-boky-card-fill") ?? "";
        number.remove();
        location.href = "http://127.0.0.1:${b.server.port}/marked?m=" + encodeURIComponent(mark);
      }, { once: true });
    </script>`,
      // Only the name is on this origin; the card fields are inside a frame from B.
      "/payment-frame": `<p>Checkout</p>
      <iframe title="payment" src="http://127.0.0.1:${b.server.port}/frame-fields"></iframe>`,
      // A same-origin frame holding the whole card form.
      "/same-frame":
        '<p>Checkout</p><iframe title="form" src="/same-frame/inner"></iframe>',
      "/same-frame/inner": CARD_FORM,
      // A filled card form, whose values `extract` must not return.
      "/prefilled":
        '<p>page text</p><input name="card" value="PREFILL-CANARY-9876">',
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

async function openPage(): Promise<{
  page: import("playwright").Page;
  close(): Promise<void>;
}> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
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

const options = (origin: string) => ({
  origin,
  number: NUMBER,
  expMonth: EXP_MONTH,
  expYear: EXP_YEAR,
  cardholderName: HOLDER,
  securityCode: CODE,
  submit: false,
  timeoutMs: 5_000,
});

const ORIGIN_CHANGED = {
  ok: false as const,
  error: {
    code: "origin_changed" as const,
    message:
      "the page changed to another origin while filling the card, so nothing more was filled",
  },
};

/** Waits for the fixture checkout's first POST and returns its body. */
async function firstPost(posts: string[]): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const first = posts[0];
    if (first !== undefined) return first;
    await Bun.sleep(10);
  }
  throw new Error("the checkout posted nothing");
}

describe.skipIf(!browserAvailable)("SV-07 filling a card", () => {
  let servers: Servers;
  let originA: string;
  let originB: string;

  beforeAll(() => {
    servers = startServers();
    originA = `http://127.0.0.1:${servers.a.port}`;
    originB = `http://127.0.0.1:${servers.b.port}`;
  });
  afterAll(() => {
    servers?.close();
  });

  test("a one-page checkout fills the holder, number, expiry and code, and the page text has none", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/one-page`);
      const out = await fillCard(page, options(originA));
      expect(out).toEqual({
        ok: true,
        result: {
          filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
          origin: originA,
        },
      });
      expect(await page.inputValue('input[name="name"]')).toBe(HOLDER);
      expect(await page.inputValue('input[name="number"]')).toBe(NUMBER);
      expect(await page.inputValue('input[name="exp"]')).toBe(
        `${EXP_MONTH}/29`,
      );
      expect(await page.inputValue('input[name="cvc"]')).toBe(CODE);
      // `extract` reads `innerText`, which never carries an input's value.
      const text = await page.innerText("body");
      expect(text).not.toContain(NUMBER);
      expect(text).not.toContain(CODE);
      expect(text).not.toContain(HOLDER);
    } finally {
      await close();
    }
  });

  test("separate month and year selects take the card's expiry", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/split`);
      const out = await fillCard(page, options(originA));
      expect(out).toEqual({
        ok: true,
        result: {
          filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
          origin: originA,
        },
      });
      expect(await page.inputValue('select[name="exp-month"]')).toBe("12");
      expect(await page.inputValue('select[name="exp-year"]')).toBe("2029");
      expect(await page.inputValue('input[name="number"]')).toBe(NUMBER);
    } finally {
      await close();
    }
  });

  test("fields with only a name or id are found by the heuristics", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/plain`);
      const out = await fillCard(page, options(originA));
      expect(out.ok).toBe(true);
      expect(await page.inputValue('input[name="cardholder-name"]')).toBe(
        HOLDER,
      );
      expect(await page.inputValue('input[name="CardNumber"]')).toBe(NUMBER);
      expect(await page.inputValue('select[name="exp_month"]')).toBe("12");
      expect(await page.inputValue('select[name="exp_year"]')).toBe("2029");
      expect(await page.inputValue('input[name="cvv"]')).toBe(CODE);
    } finally {
      await close();
    }
  });

  test("a page on another origin is refused and never filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originB}/frame-fields`);
      const out = await fillCard(page, options(originA));
      expect(out).toEqual({
        ok: false,
        error: {
          code: "origin_mismatch",
          message: "the page is not the approved merchant origin",
        },
      });
      expect(await page.inputValue('input[name="number"]')).toBe("");
      expect(await page.inputValue('input[name="cvc"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a page that navigates away mid-fill gets no more values", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/top-swap`);
      const out = await fillCard(page, options(originA));
      expect(out).toEqual({
        ...ORIGIN_CHANGED,
        result: { filled: ["cardholderName"], origin: originA },
      });
      // The page landed on B with an input carrying the scan's own marker, and it is empty.
      await page.waitForURL((url) => url.pathname === "/marked");
      expect(page.url()).toStartWith(`${originB}/`);
      expect(await page.inputValue('input[name="number"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("a same-origin frame's card fields are filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/same-frame`);
      const out = await fillCard(page, options(originA));
      expect(out.ok).toBe(true);
      const frame = await frameAt(page, "/same-frame/inner");
      expect(await frame.inputValue('input[name="number"]')).toBe(NUMBER);
      expect(await frame.inputValue('input[name="cvc"]')).toBe(CODE);
    } finally {
      await close();
    }
  });

  test("card fields only inside a cross-origin payment frame are reported, and nothing is filled", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/payment-frame`);
      const out = await fillCard(page, options(originA));
      expect(out).toEqual({
        ok: false,
        error: {
          code: "fields_in_payment_frame",
          message:
            "the card fields are in another site's payment frame, which this bot cannot fill; ask the person to type them",
        },
      });
      const frame = await frameAt(page, "/frame-fields");
      expect(await frame.inputValue('input[name="number"]')).toBe("");
      expect(await frame.inputValue('input[name="cvc"]')).toBe("");
    } finally {
      await close();
    }
  });

  test("submitting the card pays: the checkout's form posts the number, expiry and code", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/pay`);
      const out = await fillCard(page, { ...options(originA), submit: true });
      expect(out).toEqual({
        ok: true,
        result: {
          filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
          origin: originA,
        },
      });
      // The order went through: the merchant received what the person approved (F3).
      const posted = new URLSearchParams(await firstPost(servers.posts));
      expect(posted.get("name")).toBe(HOLDER);
      expect(posted.get("number")).toBe(NUMBER);
      expect(posted.get("exp")).toBe(`${EXP_MONTH}/29`);
      expect(posted.get("cvc")).toBe(CODE);
    } finally {
      await close();
    }
  });

  for (const path of ["/pay-select", "/pay-no-button"]) {
    test(`a checkout whose last field is a select still pays (${path})`, async () => {
      const { page, close } = await openPage();
      const before = servers.posts.length;
      try {
        await page.goto(`${originA}${path}`);
        const { securityCode: _none, ...noCode } = options(originA);
        const out = await fillCard(page, { ...noCode, submit: true });
        expect(out).toEqual({
          ok: true,
          result: {
            filled: ["number", "expMonth", "expYear"],
            origin: originA,
          },
        });
        // Enter in the year select would have reported success and posted nothing.
        const deadline = Date.now() + 5_000;
        while (servers.posts.length === before && Date.now() < deadline) {
          await Bun.sleep(10);
        }
        const posted = new URLSearchParams(servers.posts[before] ?? "");
        expect(posted.get("number")).toBe(NUMBER);
        expect(posted.get("exp-year")).toBe(EXP_YEAR);
      } finally {
        await close();
      }
    });
  }

  test("a disabled pay button is reported as not paid, and nothing is posted", async () => {
    const { page, close } = await openPage();
    const before = servers.posts.length;
    try {
      await page.goto(`${originA}/pay-disabled`);
      const out = await fillCard(page, { ...options(originA), submit: true });
      expect(out).toEqual({
        ok: false,
        error: {
          code: "not_submitted",
          message:
            "the card is filled but the checkout's pay button is disabled, so nothing was paid; ask the person to finish the checkout",
        },
        result: {
          filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
          origin: originA,
        },
      });
      await Bun.sleep(200);
      expect(servers.posts).toHaveLength(before);
    } finally {
      await close();
    }
  });

  test("a page that leaves the approved origin before the press pays nothing", async () => {
    const { page, close } = await openPage();
    const before = servers.posts.length;
    try {
      await page.goto(`${originA}/top-swap`);
      const out = await fillCard(page, { ...options(originA), submit: true });
      expect(out).toEqual({
        ...ORIGIN_CHANGED,
        result: { filled: ["cardholderName"], origin: originA },
      });
      await page.waitForURL((url) => url.pathname === "/marked");
      // The fill stopped at the origin change, so no form was submitted anywhere.
      expect(servers.posts).toHaveLength(before);
    } finally {
      await close();
    }
  });

  test("a filled card's values are never in the extracted text", async () => {
    const { page, close } = await openPage();
    try {
      await page.goto(`${originA}/prefilled`);
      expect(await page.innerText("body")).not.toContain("PREFILL-CANARY-9876");
    } finally {
      await close();
    }
  });
});

describe.skipIf(!browserAvailable)(
  "SV-07 the browser tool's fill_card action",
  () => {
    let servers: Servers;
    let originA: string;
    let originB: string;
    let home: string;

    beforeAll(() => {
      servers = startServers();
      originA = `http://127.0.0.1:${servers.a.port}`;
      originB = `http://127.0.0.1:${servers.b.port}`;
      home = mkdtempSync(join(tmpdir(), "sv07-tool-"));
    });
    afterAll(() => {
      servers?.close();
      rmSync(home, { recursive: true, force: true });
    });

    function harness() {
      let tool: { def: ToolDef; handler: Handler } | undefined;
      const registered: string[] = [];
      const digits: string[] = [];
      const profilesDir = join(home, "profiles");
      const launch: BrowserLauncher = async (spec) => {
        const { chromium } = await import("playwright");
        return adaptContext(
          await chromium.launchPersistentContext(spec.profileDir, {
            headless: true,
            acceptDownloads: true,
            downloadsPath: spec.downloadsDir,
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
          callId: "call_sv07tool01" as ToolCallId,
          deviceId: "dev_sv07tool01" as DeviceId,
          risk: "exec",
          bot: "bot_sv07tool0001",
          signal: new AbortController().signal,
          progress: () => {},
          registerSecret: (value: string) => registered.push(value),
          registerDigits: (value: string) => digits.push(value),
        };
        return tool.handler(tool.def.params.parse(args), ctx);
      };
      return { run, registered, digits };
    }

    test("fill_card returns filled and the approved origin, never a value, and registers every value", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_card",
        url: `${originA}/one-page`,
        origin: originA,
        number: NUMBER,
        expMonth: EXP_MONTH,
        expYear: EXP_YEAR,
        cardholderName: HOLDER,
        securityCode: CODE,
      });
      expect(out.status).toBe("ok");
      expect(JSON.parse(out.output)).toEqual({
        filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
        origin: originA,
      });
      expect(out.output).not.toContain(NUMBER);
      expect(out.output).not.toContain(CODE);
      expect(out.output).not.toContain(HOLDER);
      // The long values literally, and the number's usual groupings too (F2).
      expect(h.registered).toEqual([
        HOLDER,
        NUMBER,
        "4242 4242 4242 4242",
        "4242-4242-4242-4242",
        CODE,
      ]);
      // A 4-digit code keeps its encoded forms: a page echoing it as base64 is redacted
      // too, which `registerDigits` alone missed (review 2).
      const redactor = createRedactor([]);
      redactor.register(h.registered);
      redactor.registerDigits(h.digits);
      const echoed = redactor.redact(`token ${btoa(CODE)} end`);
      expect(echoed).not.toContain(btoa(CODE));
      expect(echoed).not.toContain(btoa(CODE).replace(/=+$/, ""));
      // The short values on digit boundaries: the code, every expiry spelling, the year (F1).
      expect(h.digits).toEqual([
        CODE,
        "12/29",
        "12/2029",
        "12-29",
        "1229",
        "12 / 29",
        "2029",
      ]);
    });

    test("fill_card pays even when the call says submit: false; approving the card is approving the payment", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_card",
        url: `${originA}/pay`,
        origin: originA,
        number: NUMBER,
        expMonth: EXP_MONTH,
        expYear: EXP_YEAR,
        cardholderName: HOLDER,
        securityCode: CODE,
        submit: false,
      });
      expect(out.status).toBe("ok");
      const posted = new URLSearchParams(await firstPost(servers.posts));
      expect(posted.get("number")).toBe(NUMBER);
      expect(posted.get("exp")).toBe(`${EXP_MONTH}/29`);
      expect(posted.get("cvc")).toBe(CODE);
    });

    test("fill_card on a page outside the approved origin is refused on the node", async () => {
      const h = harness();
      const out = await h.run({
        action: "fill_card",
        url: `${originB}/frame-fields`,
        origin: originA,
        number: NUMBER,
        expMonth: EXP_MONTH,
        expYear: EXP_YEAR,
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("origin_mismatch");
      expect(out.output).toBe("");
      // The values were registered with the node's redactor before the refusal.
      expect(h.registered).toEqual([
        NUMBER,
        "4242 4242 4242 4242",
        "4242-4242-4242-4242",
      ]);
      expect(h.digits).toEqual([
        "12/29",
        "12/2029",
        "12-29",
        "1229",
        "12 / 29",
        "2029",
      ]);
      expect(out.output).not.toContain(NUMBER);
    });

    test("a fake page without the action says unsupported instead of throwing", async () => {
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
      const fakeHome = mkdtempSync(join(tmpdir(), "sv07-fake-"));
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
          action: "fill_card",
          origin: "https://example.com",
          number: NUMBER,
          expMonth: EXP_MONTH,
          expYear: EXP_YEAR,
        }),
        {
          callId: "call_sv07fake01",
          deviceId: "dev_sv07fake01",
          risk: "exec",
          bot: "bot_sv07tool0001",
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
