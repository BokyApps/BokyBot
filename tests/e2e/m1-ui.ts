/**
 * I-01 through the browser: the built UI served by the assembled Hub, two real nodes, and
 * Chromium typing the M1 request. The model is scripted (P-06); everything else is real.
 *
 *   bun run --filter @bokybot/ui build
 *   NODE_PATH=<dir with playwright-core> CHROMIUM_PATH=<chrome> bun run tests/e2e/m1-ui.ts
 *
 * Not part of `bun test` (a browser is slow and needs a binary); `m1.test.ts` covers the same
 * flow over the client library on every run. Exits non-zero with the reason on any failure.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, silentLogger, startHub } from "@bokybot/hub";
import { TEST_TOKEN, testConfig } from "@bokybot/hub/testing";
import {
  Node,
  silentLogger as nodeSilent,
  registerFilesTools,
} from "@bokybot/node";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

interface Locator {
  click(): Promise<void>;
  fill(text: string): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
  first(): Locator;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByText(text: string | RegExp): Locator;
  keyboard: { press(key: string): Promise<void> };
}
interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: {
    launch(options: { executablePath?: string | undefined }): Promise<Browser>;
  };
}

const UI_DIST = join(import.meta.dir, "..", "..", "packages", "ui", "dist");
const ANSWER = "Created hello.txt on your PC.";
const dirs: string[] = [];
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

const specifier = "playwright-core";
const pw = (await import(specifier).catch(() => {
  console.error(
    "playwright-core isn't resolvable: set NODE_PATH to a directory that has it",
  );
  process.exit(2);
})) as Playwright;

const llm = new mockLlm.MockLlm([
  mockLlm.reply({
    toolCalls: [
      {
        name: "files_write",
        args: { path: "~/hello.txt", content: "hello\n", device: "pc" },
      },
    ],
  }),
  mockLlm.reply({ text: ANSWER }),
]);
const config = testConfig({ dataDir: temp("i01-ui-data-"), uiDir: UI_DIST });
const assembled = await assembleHub(config, {
  logger: silentLogger,
  model: { llm, model: "scripted" },
});
const hub = await startHub(config, {
  logger: silentLogger,
  handler: assembled.handler,
});
const nodes: Node[] = [];
const homes: Record<string, string> = {};
for (const [name, info] of [
  ["vm", fixtures.vmInfo],
  ["pc", fixtures.pcInfo],
] as const) {
  const home = temp(`i01-ui-${name}-`);
  homes[name] = home;
  const node = new Node({
    hubUrl: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    logger: nodeSilent,
    deviceInfo: () => ({ ...info, hostname: name, homeDir: home }),
  });
  registerFilesTools(node, { home });
  node.start();
  nodes.push(node);
}

const browser = await pw.chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
let failed: string | undefined;
try {
  const page = await browser.newPage();
  await page.goto(`${hub.url}/#token=${TEST_TOKEN}`);
  await page.getByRole("button", { name: /Chat with Boss/ }).click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("create hello.txt on my PC");
  await page.keyboard.press("Enter");
  await page.getByText(ANSWER).waitFor({ timeout: 10_000 });
  console.log("ok - the answer is in the chat");
  if (readFileSync(join(homes.pc ?? "", "hello.txt"), "utf8") !== "hello\n") {
    throw new Error("hello.txt on the PC has the wrong content");
  }
  try {
    readFileSync(join(homes.vm ?? "", "hello.txt"));
    throw new Error("hello.txt was written on the VM too");
  } catch (e) {
    if (e instanceof Error && e.message.includes("VM too")) throw e;
  }
  console.log("ok - hello.txt is on the PC node only");
  await page
    .getByRole("button", { name: /Show trace/ })
    .first()
    .click();
  await page.getByText("files_write").first().waitFor({ timeout: 5_000 });
  await page.getByText(/^pc$/).first().waitFor({ timeout: 5_000 });
  console.log("ok - the trace shows files_write on the pc device");
} catch (e) {
  failed = e instanceof Error ? e.message : String(e);
} finally {
  await browser.close();
  for (const n of nodes) await n.stop();
  await hub.stop();
  await assembled.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
if (failed) {
  console.error(`m1-ui failed: ${failed}`);
  process.exit(1);
}
console.log("m1-ui passed");
