/**
 * RD-01 against a real headless Chromium: a person takes over a page, their click and typed
 * text reach it, screencast frames arrive, and Done returns the page as an ordinary read.
 *
 * A browser is not on every machine (CI has none), so this skips cleanly when Chromium
 * cannot launch, as `login.test.ts` and `card.test.ts` do.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserHelpId, ToolCallId } from "@bokybot/protocol";
import { createPersonSession, type PersonLink } from "../person.ts";
import { askPerson } from "./ask-person.ts";
import { adaptPage, type BrowserPage } from "./browser.ts";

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

const ROOT = mkdtempSync(join(tmpdir(), "boky-rd01-browser-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const SECRET = "hunter2-SECRET@example.test";
const PAGE = `<!doctype html><html><head><title>Fixture</title></head><body>
  <output id="out">nothing yet</output>
  <input id="name" aria-label="Name">
  <button id="go" type="button"
    onclick="document.getElementById('out').textContent = 'the button was pressed'">Go</button>
</body></html>`;

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      return new Response(url.pathname === "/" ? PAGE : "not found", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
});

afterAll(() => {
  server?.stop(true);
});

const HELP = "bhp_realbrowser1" as BrowserHelpId;
const CALL = "call_realbrowser1" as ToolCallId;

interface Frame {
  data: string;
  width: number;
  height: number;
}

describe.skipIf(!browserAvailable)("RD-01 a real headless browser", () => {
  test("a click and typed text round-trip, frames arrive, and Done returns the page", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const raw = await context.newPage();
      await raw.goto(`http://127.0.0.1:${server.port}/`);
      const page: BrowserPage = adaptPage(raw);

      const frames: Frame[] = [];
      const link: PersonLink = {
        open: async () => ({ helpId: HELP, expiresAt: Date.now() + 60_000 }),
        frame: (params) => {
          frames.push({
            data: params.data,
            width: params.width,
            height: params.height,
          });
          return true;
        },
        closed: async () => {},
      };
      const person = createPersonSession({ callId: CALL, link: () => link });
      await person.open("a CAPTCHA", `127.0.0.1:${server.port}`);

      const result = askPerson({
        page,
        person,
        signal: new AbortController().signal,
        screenshotPath: join(ROOT, "page.png"),
        expiresAt: Date.now() + 60_000,
        timeoutMs: 5_000,
      });

      person.watch(HELP, { width: 800, height: 600 });
      // Chrome sends a frame when the page visibly changes, so make one.
      await raw.evaluate(() => {
        document.body.style.background = "#eeeeee";
      });
      const until = Date.now() + 8_000;
      while (frames.length === 0 && Date.now() < until) await Bun.sleep(20);
      expect(frames.length).toBeGreaterThan(0);

      const viewport = await raw.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      const point = async (
        selector: string,
      ): Promise<{ x: number; y: number }> => {
        const box = await raw.locator(selector).boundingBox();
        if (!box) throw new Error(`no box for ${selector}`);
        return {
          x: Math.round(((box.x + box.width / 2) / viewport.width) * 10_000),
          y: Math.round(((box.y + box.height / 2) / viewport.height) * 10_000),
        };
      };

      // Click the input, type a value, then click the button like a person would.
      const inputPoint = await point("#name");
      person.input(HELP, {
        kind: "pointer",
        action: "click",
        ...inputPoint,
        button: "left",
      });
      person.input(HELP, { kind: "text", text: SECRET });
      const buttonPoint = await point("#go");
      person.input(HELP, {
        kind: "pointer",
        action: "click",
        ...buttonPoint,
        button: "left",
      });

      const deadline = Date.now() + 5_000;
      while (
        (await raw.inputValue("#name")) !== SECRET &&
        Date.now() < deadline
      ) {
        await Bun.sleep(20);
      }
      expect(await raw.inputValue("#name")).toBe(SECRET);
      while (
        (await raw.locator("#out").innerText()) !== "the button was pressed" &&
        Date.now() < deadline
      ) {
        await Bun.sleep(20);
      }
      expect(await raw.locator("#out").innerText()).toBe(
        "the button was pressed",
      );

      person.finish(HELP, "done");
      const done = await result;
      expect(done.ok).toBe(true);
      if (!done.ok) throw new Error("expected the page");
      expect(done.page.title).toBe("Fixture");
      expect(done.page.url).toContain("127.0.0.1");
      expect(done.page.text).toContain("the button was pressed");
      // The typed value is not in the rendered text a `browser` result reads, and never in
      // the result at all: only the page's own text comes back.
      expect(done.page.text).not.toContain(SECRET);
      expect(JSON.stringify(done)).not.toContain(SECRET);
      expect(frames.every((f) => f.data.length > 0)).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
