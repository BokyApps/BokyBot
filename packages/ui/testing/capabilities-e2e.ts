/** DF-25: run build + proof first, then this optional Chromium layout check. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

interface Page {
  goto(url: string): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<unknown>;
  close(): Promise<void>;
}
interface Browser {
  newPage(options: {
    viewport: { width: number; height: number };
    colorScheme: "light" | "dark";
  }): Promise<Page>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: {
    launch(options: {
      args: string[];
      executablePath?: string;
    }): Promise<Browser>;
  };
}
const modulePath = process.env.PLAYWRIGHT_MODULE ?? "playwright-core";
const { chromium } = (await import(modulePath)) as Playwright;
const browser = await chromium.launch({
  args: ["--no-sandbox"],
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
const proof = join(import.meta.dir, "..", ".proof");
const out = join(proof, "df-25");
await mkdir(out, { recursive: true });
const results: unknown[] = [];
try {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 412, height: 915 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({ viewport, colorScheme });
      for (const state of ["empty", "configured"]) {
        await page.goto(
          `file://${join(proof, `settings-capabilities-${state}-${colorScheme}.html`)}`,
        );
        const geometry = await page.evaluate<{
          rows: number;
          sources: number;
          models: number;
          overflow: boolean;
        }>(`(() => {
          const panel = document.querySelector('section[aria-label="Capabilities"]');
          const rows = [...panel.querySelectorAll('fieldset')];
          return {
            rows: rows.length,
            sources: panel.querySelectorAll('select[aria-label$="source"]').length,
            models: panel.querySelectorAll('select[aria-label$="model"]').length,
            overflow: document.documentElement.scrollWidth > innerWidth || [...panel.querySelectorAll('select')].some(e => e.getBoundingClientRect().right > innerWidth || e.getBoundingClientRect().height < 24),
          };
        })()`);
        await page.screenshot({
          path: join(out, `${state}-${colorScheme}-${viewport.width}.png`),
          fullPage: true,
        });
        await page.evaluate(`(() => {
          let el = document.querySelector('section[aria-label="Capabilities"]').parentElement;
          while (el && el.scrollHeight <= el.clientHeight) el = el.parentElement;
          if (el) el.scrollTop = el.scrollHeight;
        })()`);
        await page.screenshot({
          path: join(
            out,
            `${state}-${colorScheme}-${viewport.width}-bottom.png`,
          ),
          fullPage: true,
        });
        results.push({ state, colorScheme, viewport, ...geometry });
        if (
          geometry.rows !== 6 ||
          geometry.sources !== 6 ||
          (state === "configured" && geometry.models === 0) ||
          geometry.overflow
        )
          throw new Error(
            `capabilities layout failed at ${viewport.width}: ${JSON.stringify(geometry)}`,
          );
      }
      // The unchanged providers screen is the Settings baseline before the new section.
      await page.goto(
        `file://${join(proof, `settings-providers-${colorScheme}.html`)}`,
      );
      await page.screenshot({
        path: join(out, `before-${colorScheme}-${viewport.width}.png`),
        fullPage: true,
      });
      await page.close();
    }
  }
} finally {
  await browser.close();
}
await writeFile(join(out, "geometry.json"), JSON.stringify(results, null, 2));
console.log(
  `DF-25: ${results.length} mobile/desktop capability layouts passed; screenshots in ${out}`,
);
