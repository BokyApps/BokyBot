/**
 * U-10 through the browser: the built UI served by an assembled Hub, Chromium with a virtual
 * WebAuthn authenticator (CDP), and the whole first-run wizard — claim, passkey, add a brain,
 * pair the first device, and land in a chat with Boss.
 *
 * Real: the assembled Hub (`assembleHub`, what `main.ts` runs), its accounts routes, its
 * provider handling, the pairing flow, a real node and the real client. The model is a local
 * OpenAI-compatible server the Hub really calls, so the provider is really added, tested and
 * listed. Stood in: the browser (there is no other way to run the UI) and the passkey
 * authenticator (a virtual one).
 *
 *   bun run --filter @bokybot/ui build
 *   NODE_PATH=<dir with playwright-core> CHROMIUM_PATH=<chrome> bun run tests/e2e/u10-ui.ts
 *
 * Not part of `bun test` (it needs a browser and a binary). `tests/security` covers the Hub on
 * every run, and the wizard's own screens are covered by `onboarding-wizard.test.tsx` and
 * `ModelPicker.test.tsx`. Exits non-zero with the reason on any failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, silentLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { joinHub } from "@bokybot/node";
import { fixtures } from "@bokybot/protocol/testing";

interface Locator {
  click(): Promise<void>;
  fill(text: string): Promise<void>;
  selectOption(value: string, options?: { timeout?: number }): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
  first(): Locator;
}
interface CdpSession {
  send(method: string, params?: unknown): Promise<unknown>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByText(text: string | RegExp): Locator;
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
const dirs: string[] = [];
const temp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

// Throw rather than `process.exit` on a missing browser: the module stays importable and a
// standalone script still fails loudly, with the reason on the stack.
const specifier = "playwright-core";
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

/**
 * The model server the Hub really calls: it lists one model and answers a chat with it. The
 * Hub reaches it over http on the loopback, which the owner's "on my own network" tick allows
 * (the address rule, decisions.md 2026-10-08).
 */
const mock = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [{ id: "mock-model", object: "model" }],
      });
    }
    if (url.pathname === "/v1/chat/completions") {
      await req.text();
      const frame = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      return new Response(
        frame({ content: "Hello from the mock provider." }, null) +
          frame({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response("not found", { status: 404 });
  },
});
const mockBase = `http://localhost:${mock.port}/v1`;

const hubDir = temp("u10-ui-data-");
const config = testConfig({ dataDir: hubDir, uiDir: UI_DIST });
const assembled = await assembleHub(config, { logger: silentLogger });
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

const browser = await pw.chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
let failed: string | undefined;
try {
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
  await page
    .getByRole("heading", { name: "Set up BokyBot" })
    .waitFor({ timeout: 15_000 });
  console.log("ok - created the admin, and the first-run wizard opened");

  // Passkey step: the virtual authenticator answers the Hub's challenge.
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.getByRole("heading", { name: "Add a brain" }).waitFor({
    timeout: 15_000,
  });
  console.log("ok - the passkey step went on to the brain step");

  // Brain step: the local provider, with the owner's own-network tick.
  await page.getByLabel("Provider").first().selectOption("ollama-local");
  await page.getByRole("textbox", { name: "Address" }).fill(mockBase);
  await page.getByRole("checkbox", { name: /on my own network/ }).click();
  await page.getByRole("button", { name: "Add provider" }).click();
  await page.getByText(/^Added: /).waitFor({ timeout: 15_000 });
  console.log("ok - the provider was added");

  await page.getByRole("button", { name: "Test it" }).click();
  await page.getByText(/It works:/).waitFor({ timeout: 20_000 });
  console.log("ok - the provider tested");

  // The model picker must fill: the Hub runs one provider test per user at a time, so a
  // picker that asked twice was refused and left the select empty (U-10).
  await page
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("mock-model", { timeout: 20_000 });
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Pair your first device" }).waitFor({
    timeout: 15_000,
  });
  console.log("ok - the model was saved and the device step opened");

  // Device step: a real node, approved through the wizard's own form.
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
  await Promise.race([
    linkPrinted,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("the node didn't print a link in time")),
        10_000,
      ),
    ),
  ]);
  const link = /(http:\/\/\S+\/device#code=\S+)/.exec(printed)?.[1];
  const checkCode = /check code[^\n]*\n\n {2}(\S+)/.exec(printed)?.[1];
  const userCode = /#code=([^&\s]+)/.exec(link ?? "")?.[1];
  if (!link || !checkCode || !userCode)
    throw new Error("the node didn't print a link");
  await page.getByLabel("Device code").fill(userCode);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Check code shown on the device").fill(checkCode);
  await page.getByRole("button", { name: "Add device" }).click();
  await page.getByText("Connected: pc.").waitFor({ timeout: 15_000 });
  console.log("ok - the device was paired through the wizard");
  await page.getByRole("button", { name: "Continue" }).click();

  // The last step: a first message to Boss, and the chat it lands in.
  await page.getByRole("heading", { name: "Say hello to Boss" }).waitFor({
    timeout: 15_000,
  });
  await page.getByLabel("Message to Boss").fill("hello");
  await page.getByRole("button", { name: "Send to Boss" }).click();
  await page.getByText("Hello from the mock provider.").waitFor({
    timeout: 20_000,
  });
  console.log("ok - the answer is in the chat");
  await joining;
} catch (e) {
  failed = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
} finally {
  await browser.close();
  await hub.stop();
  await assembled.close();
  mock.stop(true);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
if (failed) {
  console.error(`u10-ui failed: ${failed}`);
  process.exit(1);
}
console.log("u10-ui passed");
