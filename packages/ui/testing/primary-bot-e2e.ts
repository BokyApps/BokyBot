/**
 * Real headless Chromium desktop (1280x800) & mobile (390x844) E2E verification
 * for Per-User Transferable Primary (Boss) Bot on a live Hub serving the built UI:
 * - Owner sees Primary badge on Boss and "Set as primary bot" only on owned private bots (not shared bots)
 * - Owner swaps primary bot Boss -> Chuck via confirmation panel over real WS RPC; badges & buttons flip
 * - Member created via /api/auth/members automatically receives a starter Boss primary bot
 * - Member sees Primary badge on starter Boss, sees both "Set as primary bot" and "Share" on own private bot,
 *   and can transfer primary to their own private bot over real WS RPC
 * - Zero horizontal overflow on both desktop and mobile viewports
 *
 * Run after `bun run --filter @bokybot/ui build`:
 *   bun run packages/ui/testing/primary-bot-e2e.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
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
import { newId, type UserId } from "@bokybot/protocol";

const DIST = join(import.meta.dir, "..", "dist");
const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`,
  `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter((p): p is string => Boolean(p));

interface Locator {
  click(): Promise<void>;
  textContent(): Promise<string | null>;
  isVisible(): Promise<boolean>;
  count(): Promise<number>;
  waitFor(options?: {
    state?: "visible" | "hidden" | "attached" | "detached";
    timeout?: number;
  }): Promise<void>;
  first(): Locator;
  locator(selector: string): Locator;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByText(text: string | RegExp): Locator;
}
interface Page {
  setDefaultTimeout(ms: number): void;
  on?(event: string, listener: (arg: unknown) => void): void;
  goto(url: string): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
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
      // try next
    }
  }
  throw new Error("playwright-core could not be loaded");
}

function extractSessionCookie(res: Response): string {
  for (const header of res.headers.getSetCookie()) {
    const match = /^boky_session=([^;]+)/.exec(header);
    if (match?.[1]) return match[1];
  }
  throw new Error("No boky_session cookie returned");
}

async function checkNoOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

async function openBotsPage(
  browser: Browser,
  baseUrl: string,
  sessionCookie: string,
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
      value: sessionCookie,
      url: baseUrl,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  page.on?.("console", (msg) => {
    const m = msg as { type?: () => string; text?: () => string };
    if (m.type?.() === "error") console.error("[browser console]", m.text?.());
  });
  page.on?.("pageerror", (err) => console.error("[pageerror]", String(err)));
  await page.goto(`${baseUrl}/#settings/bots`);
  await page.getByRole("heading", { name: "Bots" }).waitFor({
    state: "visible",
  });
  return { ctx, page };
}

async function runOwnerChecks(
  browser: Browser,
  baseUrl: string,
  sessionCookie: string,
  chuckId: string,
  bossId: string,
  sharedBotId: string,
): Promise<void> {
  // Desktop: verify initial badges/buttons and swap Boss -> Chuck.
  {
    const { ctx, page } = await openBotsPage(
      browser,
      baseUrl,
      sessionCookie,
      { width: 1280, height: 800 },
      false,
    );
    try {
      await page.locator(`#bot-set-primary-${chuckId}`).waitFor({
        state: "visible",
      });
      assert(
        (await page.locator(`#bot-set-primary-${sharedBotId}`).count()) === 0,
        "[owner desktop] Shared bot must not show Set as primary bot",
      );
      assert(
        (await page.locator(`#bot-set-primary-${bossId}`).count()) === 0,
        "[owner desktop] Active primary bot must not show Set as primary bot",
      );
      assert(
        (await page
          .locator(`#bot-edit-${bossId}`)
          .getByText(/Primary/)
          .count()) === 1,
        "[owner desktop] Expected Primary badge on Boss card",
      );
      assert(
        (await page
          .locator(`#bot-edit-${chuckId}`)
          .getByText(/Primary/)
          .count()) === 0,
        "[owner desktop] Chuck must not show Primary badge before swap",
      );
      await checkNoOverflow(page, "owner desktop before swap");

      await page.locator(`#bot-set-primary-${chuckId}`).click();
      await page
        .getByText('Make "Chuck" your primary bot?')
        .waitFor({ state: "visible" });
      await checkNoOverflow(page, "owner desktop confirm");

      await page.getByRole("button", { name: "Make primary" }).click();
      await page
        .getByText('"Chuck" is now your primary bot.')
        .waitFor({ state: "visible" });
      await page.locator(`#bot-set-primary-${bossId}`).waitFor({
        state: "visible",
      });
      assert(
        (await page.locator(`#bot-set-primary-${chuckId}`).count()) === 0,
        "[owner desktop] Chuck should no longer show Set as primary bot after promotion",
      );
      await checkNoOverflow(page, "owner desktop after swap");

      // Open Chuck's config and verify delete guard text.
      await page.locator(`#bot-edit-${chuckId}`).click();
      await page
        .getByText(
          "Your primary bot can't be deleted. Set another bot as primary first.",
        )
        .waitFor({ state: "visible" });
      await checkNoOverflow(page, "owner desktop edit primary");
    } finally {
      await ctx.close();
    }
  }

  // Mobile: verify layout and swap Chuck -> Boss cleanly.
  {
    const { ctx, page } = await openBotsPage(
      browser,
      baseUrl,
      sessionCookie,
      { width: 390, height: 844 },
      true,
    );
    try {
      await page.locator(`#bot-set-primary-${bossId}`).waitFor({
        state: "visible",
      });
      await checkNoOverflow(page, "owner mobile before swap");

      await page.locator(`#bot-set-primary-${bossId}`).click();
      await page
        .getByText('Make "Boss" your primary bot?')
        .waitFor({ state: "visible" });
      await checkNoOverflow(page, "owner mobile confirm");

      await page.getByRole("button", { name: "Make primary" }).click();
      await page
        .getByText('"Boss" is now your primary bot.')
        .waitFor({ state: "visible" });
      await page.locator(`#bot-set-primary-${chuckId}`).waitFor({
        state: "visible",
      });
      await checkNoOverflow(page, "owner mobile after swap");
    } finally {
      await ctx.close();
    }
  }
}

async function runMemberChecks(
  browser: Browser,
  baseUrl: string,
  sessionCookie: string,
  memberBossId: string,
  memberHelperId: string,
): Promise<void> {
  for (const [label, viewport, isMobile] of [
    ["member desktop", { width: 1280, height: 800 }, false],
    ["member mobile", { width: 390, height: 844 }, true],
  ] as const) {
    const { ctx, page } = await openBotsPage(
      browser,
      baseUrl,
      sessionCookie,
      viewport,
      isMobile,
    );
    try {
      const expectedPrimaryId =
        label === "member desktop" ? memberBossId : memberHelperId;
      try {
        await page
          .locator(`#bot-edit-${expectedPrimaryId}`)
          .getByText(/Primary/)
          .waitFor({
            state: "visible",
          });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          hash: window.location.hash,
          ids: [...document.querySelectorAll('[id^="bot-"]')].map((e) => e.id),
          text: document.body.innerText.slice(0, 800),
        }));
        console.error(`[${label}] diag:`, JSON.stringify(diag));
        throw err;
      }
      if (label === "member desktop") {
        await page.locator(`#bot-set-primary-${memberHelperId}`).waitFor({
          state: "visible",
        });
        await page.locator(`#bot-share-${memberHelperId}`).waitFor({
          state: "visible",
        });
        await checkNoOverflow(page, `${label} initial`);
        await page.locator(`#bot-set-primary-${memberHelperId}`).click();
        await page
          .getByText('Make "MayaHelper" your primary bot?')
          .waitFor({ state: "visible" });
        await page.getByRole("button", { name: "Make primary" }).click();
        await page
          .getByText('"MayaHelper" is now your primary bot.')
          .waitFor({ state: "visible" });
        await page.locator(`#bot-set-primary-${memberBossId}`).waitFor({
          state: "visible",
        });
        await checkNoOverflow(page, `${label} after swap`);
      } else {
        await page.locator(`#bot-set-primary-${memberBossId}`).waitFor({
          state: "visible",
        });
        await page.locator(`#bot-share-${memberBossId}`).waitFor({
          state: "visible",
        });
        await checkNoOverflow(page, `${label} after swap`);
      }
    } finally {
      await ctx.close();
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), "boky-primary-e2e-"));
const logger = createLogger({ level: "error", sink: () => {} });
const config = testConfig({ dataDir: dir, port: 0, uiDir: DIST });
const assembled = await assembleHub(config, { logger });
const hub = await startHub(assembled.config, {
  logger,
  handler: assembled.handler,
  authenticator: assembled.authenticator,
  routes: assembled.routes,
  pairing: assembled.pairing,
  onListening: assembled.setBoundPort,
});
let browser: Browser | undefined;

try {
  const baseUrl = `http://127.0.0.1:${hub.port}`;

  // 1. Claim Hub as owner.
  const ownerPassword = ["alpha", "bravo", "charlie", "2027"].join("-");
  const claimRes = await fetch(`${baseUrl}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ username: "owner", password: ownerPassword }),
  });
  assert(
    claimRes.ok,
    `Claim failed (${claimRes.status}): ${await claimRes.text()}`,
  );
  const ownerCookie = extractSessionCookie(claimRes);
  await fetch(`${baseUrl}/api/auth/passkey/skip`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${ownerCookie}`,
      origin: baseUrl,
    },
    body: "{}",
  });

  // 2. Create a member via admin Users API -> must auto-seed starter Boss primary bot.
  const createMemberRes = await fetch(`${baseUrl}/api/auth/members`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${ownerCookie}`,
      origin: baseUrl,
    },
    body: JSON.stringify({ loginName: "maya", displayName: "Maya" }),
  });
  const createMemberBody = await createMemberRes.text();
  assert(
    createMemberRes.ok,
    `Create member failed (${createMemberRes.status}): ${createMemberBody}`,
  );
  const createdMember = JSON.parse(createMemberBody) as {
    member: { userId: UserId };
    temporaryPassphrase: string;
  };
  const memberUserId = createdMember.member.userId;
  const memberBoss = assembled.storage.bots.getPrimary(memberUserId);
  assert(
    memberBoss,
    "New member must automatically receive a primary Boss bot",
  );
  assert(memberBoss.name === "Boss", `Expected Boss, got ${memberBoss.name}`);

  // 3. Sign in as Maya, complete forced first-login password change, and add a second private bot.
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      loginName: "maya",
      password: createdMember.temporaryPassphrase,
    }),
  });
  const loginBody = await loginRes.text();
  assert(loginRes.ok, `Member login failed (${loginRes.status}): ${loginBody}`);
  let memberCookie = extractSessionCookie(loginRes);
  const newMemberPassword = ["delta", "echo", "foxtrot", "2027"].join("-");
  const changePwRes = await fetch(`${baseUrl}/api/auth/password`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${memberCookie}`,
      origin: baseUrl,
    },
    body: JSON.stringify({
      current: createdMember.temporaryPassphrase,
      next: newMemberPassword,
    }),
  });
  const changePwBody = await changePwRes.text();
  assert(
    changePwRes.ok,
    `Member password change failed (${changePwRes.status}): ${changePwBody}`,
  );
  if (
    changePwRes.headers
      .getSetCookie()
      .some((h) => h.startsWith("boky_session="))
  ) {
    memberCookie = extractSessionCookie(changePwRes);
  }
  await fetch(`${baseUrl}/api/auth/passkey/skip`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${memberCookie}`,
      origin: baseUrl,
    },
    body: "{}",
  });

  // 4. Seed provider + owner bots (Boss, Chuck, FamilyHelper shared with Maya) + Maya's second bot.
  const provider = assembled.storage.providers.create(BOOTSTRAP_USER_ID, {
    id: newId("provider"),
    scope: "hub",
    kind: "openai-compatible",
    name: "Test Provider",
    baseUrl: "https://api.example.com/v1",
    auth: "api_key",
    secretRef: "vlt_e2eprimary01",
    models: ["test-model-1"],
    enabled: true,
    createdAt: Date.now(),
  });
  const boss = ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  assert(boss, "Expected owner Boss bot");
  assembled.storage.bots.update(BOOTSTRAP_USER_ID, boss.id, {
    model: { providerId: provider.id, model: "test-model-1" },
  });
  const now = Date.now();
  const chuck = assembled.storage.bots.create(BOOTSTRAP_USER_ID, {
    id: newId("bot"),
    name: "Chuck",
    avatar: "preset:default",
    instructions: "Help with ops.",
    model: { providerId: provider.id, model: "test-model-1" },
    tools: ["think"],
    skills: [],
    allowedDevices: [],
    visibility: "personal",
    sharedWith: [],
    createdAt: now + 1,
    updatedAt: now + 1,
  });
  const sharedBot = assembled.storage.bots.create(BOOTSTRAP_USER_ID, {
    id: newId("bot"),
    name: "FamilyHelper",
    avatar: "preset:default",
    instructions: "Shared helper.",
    model: { providerId: provider.id, model: "test-model-1" },
    tools: ["think"],
    skills: [],
    allowedDevices: [],
    visibility: "shared",
    sharedWith: [memberUserId],
    createdAt: now + 2,
    updatedAt: now + 2,
  });
  const memberHelper = assembled.storage.bots.create(memberUserId, {
    id: newId("bot"),
    name: "MayaHelper",
    avatar: "preset:default",
    instructions: "Personal helper for Maya.",
    model: { providerId: provider.id, model: "test-model-1" },
    tools: ["think"],
    skills: [],
    allowedDevices: [],
    visibility: "personal",
    sharedWith: [],
    createdAt: now + 3,
    updatedAt: now + 3,
  });

  const pw = await loadPlaywright();
  const executablePath = await resolveExecutable();
  browser = await pw.chromium.launch({ executablePath, headless: true });

  await runOwnerChecks(
    browser,
    baseUrl,
    ownerCookie,
    chuck.id,
    boss.id,
    sharedBot.id,
  );
  await runMemberChecks(
    browser,
    baseUrl,
    memberCookie,
    memberBoss.id,
    memberHelper.id,
  );

  console.log("ALL PRIMARY BOT HEADLESS CHROMIUM CHECKS PASSED");
} finally {
  await browser?.close();
  await hub.stop();
  await assembled.close();
  rmSync(dir, { recursive: true, force: true });
}
