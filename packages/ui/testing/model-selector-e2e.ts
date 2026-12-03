/**
 * DF-29/DF-40: run after the UI build; PLAYWRIGHT_MODULE and CHROMIUM_PATH can pin local
 * tooling. Covers the Settings selector and the wizard's brain step with a large catalog.
 */
import { mkdir } from "node:fs/promises";
import { join, normalize, sep } from "node:path";

interface Locator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  isChecked(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  selectOption(value: string): Promise<unknown>;
  count(): Promise<number>;
  waitFor(): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByLabel(label: string, options?: { exact: boolean }): Locator;
  getByRole(
    role: string,
    options: { name: string | RegExp; exact?: boolean },
  ): Locator;
  evaluate<T>(expression: string): Promise<T>;
  waitForFunction(expression: string): Promise<unknown>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  on(event: "pageerror", callback: (error: Error) => void): void;
}
interface Playwright {
  chromium: {
    launch(options: { executablePath?: string | undefined }): Promise<{
      newContext(options: {
        viewport: { width: number; height: number };
        colorScheme: "light" | "dark";
      }): Promise<{ newPage(): Promise<Page>; close(): Promise<void> }>;
      close(): Promise<void>;
    }>;
  };
}
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const dist = join(import.meta.dir, "..", "dist");
const css = (
  await Array.fromAsync(new Bun.Glob("assets/*.css").scan({ cwd: dist }))
)[0];
assert(css, "Build the UI first");
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "model-selector-page.tsx")],
  target: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
assert(
  built.success && built.outputs[0],
  `Could not bundle fixture: ${built.logs.join("\n")}`,
);
const script = await built.outputs[0].text();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const pathname = new URL(req.url).pathname;
    if (pathname === "/")
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/${css}"><body><div id="root"></div><script type="module" src="/page.js"></script>`,
        { headers: { "content-type": "text/html" } },
      );
    if (pathname === "/page.js")
      return new Response(script, {
        headers: { "content-type": "text/javascript" },
      });
    const file = normalize(join(dist, pathname.slice(1)));
    if (!file.startsWith(dist + sep) || !(await Bun.file(file).exists()))
      return new Response("Not found", { status: 404 });
    return new Response(Bun.file(file));
  },
});
const modulePath = process.env.PLAYWRIGHT_MODULE || "playwright-core";
const pw = (await import(modulePath)) as Playwright;
const browser = await pw.chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const shots = join(import.meta.dir, "..", ".proof", "df-29");
await mkdir(shots, { recursive: true });
const errors: string[] = [];
try {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 412, height: 915 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport, colorScheme });
      const page = await context.newPage();
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.evaluate(
        `document.documentElement.classList.toggle('dark', ${colorScheme === "dark"})`,
      );
      await page
        .getByRole("button", { name: "Remove trust for legacy-model" })
        .waitFor();
      await page.screenshot({
        path: join(shots, `${viewport.width}-${colorScheme}-closed.png`),
        fullPage: true,
      });
      await page.evaluate("document.querySelector('details').open = true");
      assert(
        await page.getByLabel("Trust model-001", { exact: true }).isChecked(),
        "existing trusted id lost",
      );
      assert(
        (await page.getByRole("checkbox", { name: /^Enable / }).count()) === 30,
        "selector did not page its rows",
      );
      await page.getByLabel("Search models").fill("model-00");
      await page.getByRole("button", { name: "All", exact: true }).click();
      await page.getByRole("button", { name: "None", exact: true }).click();
      assert(
        !(await page
          .getByLabel("Enable model-001", { exact: true })
          .isChecked()),
        "None did not disable matching models",
      );
      await page.getByLabel("Enable model-002", { exact: true }).click();
      await page.getByLabel("Trust model-002", { exact: true }).click();
      assert(
        await page.getByLabel("Trust model-002", { exact: true }).isChecked(),
        "trust toggle was not saved",
      );
      await page.getByLabel("Search models").fill("model-31");
      await page.getByRole("button", { name: "All", exact: true }).click();
      await page.getByLabel("Search models").fill("model-002");
      assert(
        await page.getByLabel("Enable model-002", { exact: true }).isChecked(),
        "bulk action changed models outside the view",
      );
      await page.getByLabel("Search models").fill("");
      assert(
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= innerWidth",
        ),
        "horizontal overflow",
      );
      await page.screenshot({
        path: join(shots, `${viewport.width}-${colorScheme}-selector.png`),
        fullPage: true,
      });
      await context.close();
      console.log(
        `ok - ${viewport.width} ${colorScheme}: paging, search, toggles, filtered All/None, trust and overflow`,
      );
      const wizard = await browser.newContext({ viewport, colorScheme });
      const step = await wizard.newPage();
      step.on("pageerror", (e) => errors.push(e.message));
      await step.goto(`http://127.0.0.1:${server.port}/?wizard`);
      await step.evaluate(
        `document.documentElement.classList.toggle('dark', ${colorScheme === "dark"})`,
      );
      await step.getByRole("button", { name: "Test it" }).click();
      await step.getByLabel("Search models").waitFor();
      const next = step.getByRole("button", { name: "Continue" });
      assert(await next.isDisabled(), "Continue open with no model enabled");
      await step.getByLabel("Search models").fill("model-042");
      await step.getByLabel("Enable model-042", { exact: true }).click();
      assert(
        await step.getByLabel("Enable model-042", { exact: true }).isChecked(),
        "enabling a model folded the selector or lost the tick",
      );
      await step.getByLabel("Model", { exact: true }).selectOption("model-042");
      assert(!(await next.isDisabled()), "Continue stayed disabled");
      assert(
        await step.evaluate<boolean>(
          "document.documentElement.scrollWidth <= innerWidth",
        ),
        "wizard horizontal overflow",
      );
      await step.screenshot({
        path: join(shots, `${viewport.width}-${colorScheme}-wizard.png`),
        fullPage: true,
      });
      await next.click();
      await step.waitForFunction(
        "document.title === 'finished' || !!document.body.textContent?.includes('Pick your starter bots')",
      );
      await wizard.close();
      console.log(
        `ok - ${viewport.width} ${colorScheme}: wizard large catalog enable, pick, Continue`,
      );
    }
  }
  assert(errors.length === 0, errors.join("\n"));
} finally {
  await browser.close();
  server.stop(true);
}
