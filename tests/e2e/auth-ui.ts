/**
 * H-10 through the browser: the built UI served by an assembled Hub, Chromium with a virtual
 * WebAuthn authenticator (CDP), and a person who claims the Hub, adds a passkey, signs out,
 * and signs back in with only the passkey. Proves the screens, the browser's WebAuthn JSON
 * API and the Hub's verification agree.
 *
 *   bun run --filter @bokybot/ui build
 *   NODE_PATH=<dir with playwright-core> CHROMIUM_PATH=<chrome> bun run tests/e2e/auth-ui.ts
 *
 * Not part of `bun test` (it needs a browser); tests/security covers the Hub on every run.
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
  waitFor(options?: { timeout?: number }): Promise<void>;
}
interface CdpSession {
  send(method: string, params?: unknown): Promise<unknown>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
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

const specifier = "playwright-core";
const pw = (await import(specifier).catch(() => {
  console.error(
    "playwright-core isn't resolvable: set NODE_PATH to a directory that has it",
  );
  process.exit(2);
})) as Playwright;

const dir = mkdtempSync(join(tmpdir(), "h10-ui-"));
const config = testConfig({ dataDir: dir, uiDir: UI_DIST });
const assembled = await assembleHub(config, { logger: silentLogger });
const hub = await startHub(config, {
  logger: silentLogger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
});
// localhost, not 127.0.0.1: WebAuthn refuses IP-address origins.
const page0 = `http://localhost:${new URL(hub.url).port}`;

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
  await page.getByRole("button", { name: /Chat with Boss/ }).waitFor({
    timeout: 10_000,
  });
  console.log("ok - created the admin and landed in the app");

  await page.getByRole("button", { name: /Settings/ }).click();
  await page.getByLabel("Passkey name").fill("Test key");
  await page.getByRole("button", { name: "Add" }).click();
  await page.getByText("Passkey added.").waitFor({ timeout: 10_000 });
  console.log("ok - added a passkey from Settings");

  await page
    .getByRole("button", { name: "Sign out", exact: true } as {
      name: string;
    })
    .click();
  await page.getByRole("heading", { name: "Sign in to BokyBot" }).waitFor({
    timeout: 10_000,
  });
  console.log("ok - signing out returns to the sign-in screen");

  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.getByRole("button", { name: /Chat with Boss/ }).waitFor({
    timeout: 10_000,
  });
  console.log("ok - signed back in with only the passkey");

  // H-12: a real node asks to join; the user approves it on the page its link opens.
  let printed = "";
  const joining = joinHub({
    hub: page0,
    name: "Test laptop",
    deviceInfo: () => fixtures.pcInfo,
    out: (t) => {
      printed += t;
    },
    sleep: () => new Promise((r) => setTimeout(r, 200)),
  });
  for (let i = 0; i < 100 && !printed.includes("Waiting"); i++) {
    await new Promise((r) => setTimeout(r, 50));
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
  if (joined.certificate.publicKey !== joined.publicKey) {
    throw new Error("the certificate is for another key");
  }
  console.log("ok - a node joined after approval on the /device page");

  // H-11: the owner invites someone; they join from another browser with the link.
  await page.goto(`${page0}/#settings`);
  await page.getByRole("button", { name: "Invite someone" }).click();
  await page.getByText(/invite#token=/).waitFor({ timeout: 10_000 });
  const inviteLink = (
    await (
      page as unknown as {
        locator(s: string): { first(): { innerText(): Promise<string> } };
      }
    )
      .locator("code")
      .first()
      .innerText()
  ).trim();
  const guest = await browser.newPage();
  await guest.goto(inviteLink);
  await guest.getByRole("heading", { name: "Join this Hub" }).waitFor({
    timeout: 10_000,
  });
  await guest.getByLabel("Login name").fill("anna");
  await guest.getByLabel("Password").fill("another long passphrase");
  await guest.getByRole("button", { name: "Join" }).click();
  await guest.getByRole("button", { name: /Chat with Boss/ }).waitFor({
    timeout: 10_000,
  });
  console.log(
    "ok - an invited member joined from the link and has their own chat",
  );
} catch (e) {
  failed = e instanceof Error ? e.message : String(e);
  if (process.env.AUTH_UI_DEBUG) {
    const pages = (
      browser as unknown as {
        contexts(): {
          pages(): { url(): string; innerText(s: string): Promise<string> }[];
        }[];
      }
    ).contexts();
    for (const c of pages)
      for (const p of c.pages())
        console.error(p.url(), await p.innerText("body").catch(() => "?"));
  }
} finally {
  await browser.close();
  await hub.stop();
  await assembled.close();
  rmSync(dir, { recursive: true, force: true });
}
if (failed) {
  console.error(`auth-ui failed: ${failed}`);
  process.exit(1);
}
console.log("auth-ui passed");
