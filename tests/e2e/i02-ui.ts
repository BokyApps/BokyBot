/**
 * I-02 through the browser: the built UI served by an assembled Hub, Chromium with a virtual
 * WebAuthn authenticator (CDP), and part of the M2 journey — claim with a password, add a
 * passkey, pair one real node from its link, and chat with Boss on it — timed for reference.
 * Not covered here: the provider sign-in (the model is `mockLlm`), a second device, and a
 * passkey sign-in; `i02.test.ts` covers those over the API, and the 👁 screenshots are the
 * manual run's.
 *
 *   bun run --filter @bokybot/ui build
 *   NODE_PATH=<dir with playwright-core> CHROMIUM_PATH=<chrome> bun run tests/e2e/i02-ui.ts
 *
 * Not part of `bun test` (a browser is slow and needs a binary); `i02.test.ts` covers the
 * claim/pair/chat flow over the real API on every run, and the fresh-VM install is the
 * `fresh-vm/run.sh` script. Exits non-zero with the reason on any failure.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, silentLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  joinHub,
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
interface CdpSession {
  send(method: string, params?: unknown): Promise<unknown>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByText(text: string | RegExp): Locator;
  keyboard: { press(key: string): Promise<void> };
  context(): { newCDPSession(page: Page): Promise<CdpSession> };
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
const PASSWORD = "correct horse battery staple";
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const dirs: string[] = [];
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

const specifier = "playwright-core";
// Throw rather than `process.exit` on a missing browser: the module stays importable and a
// standalone script still fails loudly, with the reason on the stack.
async function loadPlaywright(): Promise<Playwright> {
  try {
    return (await import(specifier)) as Playwright;
  } catch {
    throw new Error(
      "playwright-core isn't resolvable: set NODE_PATH to a directory that has it",
    );
  }
}
const pw = await loadPlaywright();

const llm = new mockLlm.MockLlm([
  mockLlm.reply({
    toolCalls: [
      {
        name: "files_write",
        args: { path: "~/hello.txt", content: "hello\n", device: "pc" },
      },
    ],
  }),
  mockLlm.reply({ text: "Created hello.txt on your PC." }),
]);
const hubDir = temp("i02-ui-data-");
const config = testConfig({ dataDir: hubDir, uiDir: UI_DIST });
const assembled = await assembleHub(config, {
  logger: silentLogger,
  model: { llm, model: "scripted" },
});
const hub = await startHub(config, {
  logger: silentLogger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
});
const port = new URL(hub.url).port;
// localhost, not 127.0.0.1: WebAuthn refuses IP-address origins.
const page0 = `http://localhost:${port}`;
const nodes: Node[] = [];

const browser = await pw.chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
let failed: string | undefined;
try {
  const started = performance.now();
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  // W-01: the first visitor to an unclaimed Hub creates its admin; no claim code.
  await page.goto(`${page0}/`);
  await page
    .getByRole("heading", { name: "Create your admin account" })
    .waitFor();
  await page.getByLabel("Username").fill("sarel");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create admin account" }).click();
  await page.getByRole("button", { name: /Chat with Boss/ }).waitFor({
    timeout: 10_000,
  });
  console.log("ok - created the admin and landed in the app");

  await page.getByRole("button", { name: /Settings/ }).click();
  await page.getByLabel("Passkey name").fill("Test key");
  await page.getByRole("button", { name: "Add" }).click();
  await page.getByText("Passkey added.").waitFor({ timeout: 10_000 });
  console.log("ok - added a passkey");

  // Pair a real node from the device link it prints, the "scan a QR" step. `joinHub` calls
  // `out` once with the whole block (link, check code, "Waiting for approval..."), so a single
  // deferred resolves as soon as the link exists — no polling loop that can flake under load.
  let printed = "";
  let onLink: (() => void) | undefined;
  const linkPrinted = new Promise<void>((resolve) => {
    onLink = resolve;
  });
  const joining = joinHub({
    hub: page0,
    name: "pc",
    deviceInfo: () => fixtures.pcInfo,
    out: (t) => {
      printed += t;
      if (printed.includes("/device#code=")) onLink?.();
    },
    sleep: () => new Promise((r) => setTimeout(r, 200)),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("the node didn't print a link in time")),
      10_000,
    );
  });
  try {
    await Promise.race([linkPrinted, tooSlow]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const link = /(http:\/\/\S+\/device#code=\S+)/.exec(printed)?.[1];
  if (!link) throw new Error("the node didn't print a link");
  await page.goto(link);
  await page.getByText(/Only add it if you just ran the installer/).waitFor({
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Add this device" }).click();
  await page.getByRole("heading", { name: "Device added" }).waitFor({
    timeout: 10_000,
  });
  const joined = await joining;
  const device: DeviceIdentity = {
    ...joined,
    deviceId: joined.certificate.deviceId,
    userId: joined.certificate.userId,
  };
  const home = temp("i02-ui-pc-");
  const node = new Node({
    hubUrl: `${page0.replace(/^http/, "ws")}/ws/node`,
    device,
    logger: nodeSilent,
    deviceInfo: () => fixtures.pcInfo,
  });
  registerFilesTools(node, { home });
  node.start();
  nodes.push(node);
  await node.whenReady(5000);
  console.log("ok - a node paired after approval on the /device page");

  // Chat with Boss; the scripted write runs on the paired device.
  await page.goto(`${page0}/#chats`);
  await page.getByRole("button", { name: /Chat with Boss/ }).click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("create hello.txt on my PC");
  await page.keyboard.press("Enter");
  await page.getByText("Created hello.txt on your PC.").waitFor({
    timeout: 10_000,
  });
  if (readFileSync(join(home, "hello.txt"), "utf8") !== "hello\n") {
    throw new Error("hello.txt on the paired device has the wrong content");
  }
  console.log("ok - the answer is in the chat and the write is on the device");

  const elapsed = performance.now() - started;
  console.log(
    `BokyBot stopwatch: ${(elapsed / 1000).toFixed(1)}s (budget ${
      FIVE_MINUTES_MS / 1000
    }s)`,
  );
  if (elapsed >= FIVE_MINUTES_MS) {
    throw new Error(`the run took ${elapsed.toFixed(0)}ms, over the budget`);
  }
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
  console.error(`i02-ui failed: ${failed}`);
  process.exit(1);
}
console.log("i02-ui passed");
