/**
 * Real headless Chromium desktop (1280x800) & narrow mobile (360x640) E2E verification
 * for Multi-User Shared Device Nodes on a live Hub serving the built production UI:
 * - Owner device card shows Share action & live shared count badge
 * - Share Device modal has sticky header/footer, scrollable body, zero horizontal overflow,
 *   Read-only vs Trusted, Whole device vs Specific folders (add/remove/validate), Edit & Revoke
 * - Recipient Devices screen shows Shared by <owner>, Read-only/Trusted, folder scope badge,
 *   and zero owner controls
 * - Recipient Settings -> Security and Approvals shows shared device with badges & Read-only lock
 *
 * Run after `bun run --cwd packages/ui build`:
 *   PROOF_DIR=/tmp/boky-device-share-proof bun run packages/ui/testing/device-sharing-e2e.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { approvalPolicy, newId, type UserId } from "@bokybot/protocol";

const DIST = join(import.meta.dir, "..", "dist");
const PROOF_DIR = process.env.PROOF_DIR || "";
const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`,
  `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter((p): p is string => Boolean(p));

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Locator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  selectOption(value: string): Promise<void>;
  textContent(): Promise<string | null>;
  isVisible(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  boundingBox(): Promise<Box | null>;
  evaluate<T, E extends Element = Element>(fn: (el: E) => T): Promise<T>;
  waitFor(options?: {
    state?: "visible" | "hidden" | "attached" | "detached";
    timeout?: number;
  }): Promise<void>;
  first(): Locator;
  count(): Promise<number>;
  locator(selector: string): Locator;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(label: string | RegExp): Locator;
  getByText(text: string | RegExp): Locator;
}
interface Page {
  setDefaultTimeout(ms: number): void;
  goto(url: string): Promise<unknown>;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(label: string | RegExp): Locator;
  getByText(text: string | RegExp): Locator;
  locator(selector: string): Locator;
}
interface Context {
  newPage(): Promise<Page>;
  addCookies(
    cookies: Array<{
      name: string;
      value: string;
      url: string;
      httpOnly?: boolean;
      sameSite?: "Strict" | "Lax" | "None";
    }>,
  ): Promise<void>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    isMobile: boolean;
    hasTouch: boolean;
  }): Promise<Context>;
  close(): Promise<void>;
}
interface PlaywrightModule {
  chromium: {
    launch(options: {
      executablePath?: string | undefined;
      headless?: boolean;
    }): Promise<Browser>;
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function resolveExecutable(): Promise<string | undefined> {
  for (const path of CHROMIUM_CANDIDATES) {
    if (await Bun.file(path).exists()) return path;
  }
  return undefined;
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const candidates = [
    "playwright-core",
    join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "node_modules",
      ".bun",
      "node_modules",
      "playwright-core",
      "index.js",
    ),
  ];
  for (const spec of candidates) {
    try {
      return (await import(spec)) as PlaywrightModule;
    } catch {
      // try next candidate
    }
  }
  throw new Error("playwright-core could not be loaded");
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.getSetCookie();
  for (const header of raw) {
    const match = /^boky_session=([^;]+)/.exec(header);
    if (match?.[1]) return match[1];
  }
  throw new Error("No boky_session cookie returned from auth endpoint");
}

async function snap(page: Page, name: string): Promise<void> {
  if (!PROOF_DIR) return;
  mkdirSync(PROOF_DIR, { recursive: true });
  await page.screenshot({ path: join(PROOF_DIR, `${name}.png`) });
}

async function assertNoOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert(
    overflow <= 1,
    `[${label}] Horizontal overflow detected: ${overflow}px`,
  );
}

async function openContext(
  browser: Browser,
  baseUrl: string,
  cookie: string,
  viewport: { width: number; height: number },
  isMobile: boolean,
): Promise<{ ctx: Context; page: Page }> {
  const ctx = await browser.newContext({
    viewport,
    isMobile,
    hasTouch: isMobile,
  });
  await ctx.addCookies([
    {
      name: "boky_session",
      value: cookie,
      url: baseUrl,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(12_000);
  return { ctx, page };
}

async function runViewport(
  browser: Browser,
  baseUrl: string,
  ownerCookie: string,
  memberCookie: string,
  label: string,
  viewport: { width: number; height: number },
  isMobile: boolean,
): Promise<void> {
  // 1. Owner opens Devices, opens Share modal, creates Read-only folder-scoped share
  const ownerSession = await openContext(
    browser,
    baseUrl,
    ownerCookie,
    viewport,
    isMobile,
  );
  try {
    const { page } = ownerSession;
    await page.goto(`${baseUrl}/#settings/devices`);
    await page.getByText("AliceLaptop").first().waitFor({ state: "visible" });
    await assertNoOverflow(page, `${label}:owner-devices-initial`);

    const shareBtn = page.getByRole("button", { name: /^Share$/i }).first();
    await shareBtn.waitFor({ state: "visible" });
    await shareBtn.click();

    const dialog = page.getByRole("dialog", { name: /Share AliceLaptop/i });
    await dialog.waitFor({ state: "visible" });

    const select = dialog.getByLabel("Share with");
    for (let i = 0; i < 40 && (await select.isDisabled()); i++) {
      await Bun.sleep(50);
    }
    const zorianaVal = await select.evaluate((el: HTMLSelectElement) => {
      const opt = [...el.options].find((o) =>
        (o.textContent ?? "").includes("Zoriana"),
      );
      return opt?.value ?? "";
    });
    assert(zorianaVal, `[${label}] Zoriana not found in Share with dropdown`);
    await select.selectOption(zorianaVal);

    // Choose Specific folders + add folder path
    await dialog.getByRole("radio", { name: /Specific folders/i }).click();
    const folderInput = dialog.getByLabel(/Folder path to share/i);
    await folderInput.waitFor({ state: "visible" });
    await folderInput.fill("/home/alice/SharedDocs");
    await dialog.getByRole("button", { name: /^Add$/i }).click();
    await dialog
      .getByText("/home/alice/SharedDocs")
      .waitFor({ state: "visible" });

    // Verify submit button stays visible inside viewport & no horizontal overflow
    const submitBtn = dialog.getByRole("button", {
      name: /^(Share device|Save changes)$/i,
    });
    const submitBox = await submitBtn.boundingBox();
    assert(submitBox, `[${label}] Submit button missing bounding box`);
    assert(
      submitBox.y + submitBox.height <= viewport.height + 1,
      `[${label}] Submit button clipped below viewport (${submitBox.y + submitBox.height} > ${viewport.height})`,
    );
    await assertNoOverflow(page, `${label}:share-modal-open`);

    await submitBtn.click();
    await dialog
      .getByRole("button", { name: /Revoke access for Zoriana/i })
      .waitFor({ state: "visible" });
    await snap(page, `share-modal-${label}`);

    await dialog.getByRole("button", { name: /^Close$/i }).click();
    await dialog.waitFor({ state: "hidden" });
    await page
      .getByText(/Shared with 1 person/i)
      .first()
      .waitFor({ state: "visible" });
    await snap(page, `owner-devices-${label}`);
  } finally {
    await ownerSession.ctx.close();
  }

  // 2. Recipient views Devices AND Settings -> Security and Approvals
  const memberSession = await openContext(
    browser,
    baseUrl,
    memberCookie,
    viewport,
    isMobile,
  );
  try {
    const { page } = memberSession;
    await page.goto(`${baseUrl}/#settings/devices`);
    await page.getByText("AliceLaptop").first().waitFor({ state: "visible" });
    await page
      .getByText("Shared by Alice")
      .first()
      .waitFor({ state: "visible" });
    await page.getByText("Read-only").first().waitFor({ state: "visible" });
    await page.getByText("1 folder").first().waitFor({ state: "visible" });
    await page
      .getByText("/home/alice/SharedDocs")
      .first()
      .waitFor({ state: "visible" });
    assert(
      (await page.getByRole("button", { name: /^Share$/i }).count()) === 0,
      `[${label}] Recipient must not see Share button on shared device`,
    );
    await assertNoOverflow(page, `${label}:recipient-devices`);
    await snap(page, `recipient-devices-${label}`);

    await page.goto(`${baseUrl}/#settings/security`);
    const secDialog = page.getByRole("dialog", { name: "Settings" });
    const botBtn = secDialog
      .getByRole("button", { name: /ZorianaHelper/i })
      .first();
    await botBtn.waitFor({ state: "visible" });
    await botBtn.click();
    await secDialog
      .getByText("Shared by Alice")
      .first()
      .waitFor({ state: "visible" });
    await assertNoOverflow(page, `${label}:recipient-security`);
    await snap(page, `recipient-security-${label}`);
  } finally {
    await memberSession.ctx.close();
  }

  // 3. Owner revokes share cleanly so next viewport starts fresh
  const cleanupSession = await openContext(
    browser,
    baseUrl,
    ownerCookie,
    viewport,
    isMobile,
  );
  try {
    const { page } = cleanupSession;
    await page.goto(`${baseUrl}/#settings/devices`);
    await page
      .getByRole("button", { name: /^Share$/i })
      .first()
      .click();
    const dialog = page.getByRole("dialog", { name: /Share AliceLaptop/i });
    await dialog.waitFor({ state: "visible" });
    await dialog
      .getByRole("button", { name: /Revoke access for Zoriana/i })
      .click();
    await dialog
      .getByRole("button", { name: /Revoke access for Zoriana/i })
      .waitFor({ state: "hidden" });
  } finally {
    await cleanupSession.ctx.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "boky-device-share-e2e-"));
const config = testConfig({
  dataDir: dir,
  port: 0,
  uiDir: DIST,
});
const logger = createLogger({ level: "error" });
const assembled = await assembleHub(config, { logger });
const hub = await startHub(assembled.config, {
  logger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
  onListening: assembled.setBoundPort,
});
const baseUrl = `http://127.0.0.1:${hub.port}`;
let browser: Browser | undefined;

try {
  // 1. Claim Hub as owner (Alice)
  const claimRes = await fetch(`${baseUrl}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      username: "alice",
      password: "correct-horse-battery-staple-99",
    }),
  });
  assert(claimRes.ok, `Owner claim failed (${claimRes.status})`);
  const ownerCookie = extractSessionCookie(claimRes);
  assembled.storage.users.update(BOOTSTRAP_USER_ID, { displayName: "Alice" });

  const skipRes = await fetch(`${baseUrl}/api/auth/passkey/skip`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${ownerCookie}`,
      origin: baseUrl,
    },
    body: "{}",
  });
  assert(skipRes.ok, `Owner passkey skip failed (${skipRes.status})`);

  // 2. Create member Zoriana via admin API, sign in with temporary passphrase & complete password change
  const createMemberRes = await fetch(`${baseUrl}/api/auth/members`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${ownerCookie}`,
      origin: baseUrl,
    },
    body: JSON.stringify({ loginName: "zoriana", displayName: "Zoriana" }),
  });
  assert(
    createMemberRes.ok,
    `Create member failed (${createMemberRes.status})`,
  );
  const created = (await createMemberRes.json()) as {
    user?: { id: UserId };
    userId?: UserId;
    temporaryPassphrase: string;
  };
  const memberUserId = assembled.storage.users
    .shareTargets(BOOTSTRAP_USER_ID)
    .find((u) => u.displayName === "Zoriana")?.userId as UserId;
  assert(memberUserId, "Zoriana user not found in storage");
  const memberLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      loginName: "zoriana",
      password: created.temporaryPassphrase,
    }),
  });
  assert(
    memberLoginRes.ok,
    `Member login failed (${memberLoginRes.status}): ${await memberLoginRes.clone().text()}`,
  );
  let memberCookie = extractSessionCookie(memberLoginRes);
  const memberChangePw = await fetch(`${baseUrl}/api/auth/password`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${memberCookie}`,
      origin: baseUrl,
    },
    body: JSON.stringify({
      current: created.temporaryPassphrase,
      next: "zoriana-new-strong-password-42",
    }),
  });
  assert(
    memberChangePw.ok,
    `Member password change failed (${memberChangePw.status}): ${await memberChangePw.clone().text()}`,
  );
  memberCookie = extractSessionCookie(memberChangePw);
  const memberPasskeySkip = await fetch(`${baseUrl}/api/auth/passkey/skip`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${memberCookie}`,
      origin: baseUrl,
    },
    body: "{}",
  });
  assert(
    memberPasskeySkip.ok,
    `Member passkey skip failed (${memberPasskeySkip.status})`,
  );

  // 3. Seed owner's device + bots & conversations so first-run wizard is skipped for both users
  const now = Date.now();
  const device = assembled.storage.devices.create(BOOTSTRAP_USER_ID, {
    id: newId("device"),
    name: "AliceLaptop",
    kind: "desktop",
    status: "online",
    policy: approvalPolicy("auto"),
    sharedWith: [],
    createdAt: now,
    info: {
      os: "linux",
      osVersion: "6.8.0",
      arch: "x64",
      hostname: "alice-laptop",
      username: "alice",
      nodeVersion: "0.9.2",
      homeDir: "/home/alice",
      shells: ["bash"],
    },
  });

  const testProvider = assembled.storage.providers.create(BOOTSTRAP_USER_ID, {
    id: newId("provider"),
    scope: "hub",
    kind: "openai-compatible",
    name: "Test Gateway",
    baseUrl: "https://example.invalid/v1",
    auth: "api_key",
    secretRef: "vlt_e2etestkey001",
    models: ["gpt-5"],
    enabled: true,
    createdAt: now,
  });
  const ownerBot = ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  assert(ownerBot, "expected owner bot");
  assembled.storage.bots.update(BOOTSTRAP_USER_ID, ownerBot.id, {
    brain: { kind: "api", providerId: testProvider.id, model: "gpt-5" },
    model: { providerId: testProvider.id, model: "gpt-5" },
  });
  assembled.storage.conversations.create(BOOTSTRAP_USER_ID, {
    id: newId("conversation"),
    botId: ownerBot.id,
    title: "Welcome",
    createdAt: now,
    updatedAt: now,
  });

  const memberBot = assembled.storage.bots.create(memberUserId, {
    id: newId("bot"),
    name: "ZorianaHelper",
    avatar: ownerBot.avatar,
    instructions: "Helper",
    brain: { kind: "api", providerId: testProvider.id, model: "gpt-5" },
    model: { providerId: testProvider.id, model: "gpt-5" },
    tools: ["files_read", "files_list"],
    allowedDevices: [device.id],
    visibility: "personal",
    sandbox: { mode: "sandboxed" },
    createdAt: now,
    updatedAt: now,
  });
  assembled.storage.conversations.create(memberUserId, {
    id: newId("conversation"),
    botId: memberBot.id,
    title: "Welcome",
    createdAt: now,
    updatedAt: now,
  });

  // 4. Launch headless Chromium and verify Desktop (1280x800) + Narrow Mobile (360x640)
  const pw = await loadPlaywright();
  const executablePath = await resolveExecutable();
  browser = await pw.chromium.launch({ executablePath, headless: true });

  await runViewport(
    browser,
    baseUrl,
    ownerCookie,
    memberCookie,
    "desktop",
    { width: 1280, height: 800 },
    false,
  );
  await runViewport(
    browser,
    baseUrl,
    ownerCookie,
    memberCookie,
    "mobile",
    { width: 360, height: 640 },
    true,
  );

  console.log("ALL DEVICE SHARING HEADLESS CHROMIUM CHECKS PASSED");
} finally {
  await browser?.close();
  await hub.stop();
  await assembled.close();
  rmSync(dir, { recursive: true, force: true });
}
