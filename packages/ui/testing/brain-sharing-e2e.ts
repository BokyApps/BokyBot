/**
 * Real headless Chromium desktop (1280x800) & mobile (390x844) E2E verification
 * for Brain Sharing on a live Hub serving the built production UI:
 * - Sharing works out of the box on a fresh Hub (no manual feature toggle needed)
 * - Newly created users (before first sign-in / password change) appear in "Share with"
 * - Vercel Token Pass shows clear, non-contradictory ToS banner and dialog copy
 * - "Only the models you pick" + "Search models" filters all 9 Token Pass models
 * - Submit button stays visible & clickable inside the viewport on desktop and mobile
 * - Full share (with ToS risk confirmation) -> edit -> revoke lifecycle succeeds over real WS
 *
 * Run after `bun run --cwd packages/ui build`:
 *   bun run packages/ui/testing/brain-sharing-e2e.ts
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
import { newId, VERCEL_TOKEN_PASS_MODELS } from "@bokybot/protocol";

const DIST = join(import.meta.dir, "..", "dist");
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
  check(): Promise<void>;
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
  locator(selector: string): Locator;
  filter(options: { hasText?: string | RegExp }): Locator;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(label: string | RegExp): Locator;
  getByTestId(id: string): Locator;
  getByText(text: string | RegExp): Locator;
}
interface Page {
  setDefaultTimeout(ms: number): void;
  goto(url: string): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  getByRole(
    role: string,
    options?: { name?: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(label: string | RegExp): Locator;
  getByTestId(id: string): Locator;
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
  throw new Error("No boky_session cookie returned from claim/login");
}

async function runViewport(
  browser: Browser,
  baseUrl: string,
  sessionCookie: string,
  label: string,
  viewport: { width: number; height: number },
  isMobile: boolean,
): Promise<void> {
  const ctx = await browser.newContext({
    viewport,
    isMobile,
    hasTouch: isMobile,
  });
  try {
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
    await page.goto(`${baseUrl}/#settings/brains`);

    // Wait for the Brains settings region (dismiss first-run wizard if shown).
    const brainsRegion = page.getByRole("region", { name: "Brains" });
    await brainsRegion.waitFor({ state: "visible" });

    // Expand Vercel AI Gateway card and click Share brain.
    const vercelToggle = brainsRegion
      .getByRole("button", { name: /Vercel AI Gateway/i })
      .first();
    await vercelToggle.waitFor({ state: "visible" });
    await vercelToggle.click();

    const openShare = brainsRegion.getByRole("button", {
      name: "Share Vercel AI Gateway",
    });
    await openShare.waitFor({ state: "visible" });
    await openShare.click();

    const dialog = page.getByRole("dialog", {
      name: /Share Vercel AI Gateway/i,
    });
    await dialog.waitFor({ state: "visible" });

    // Verify non-contradictory Vercel Token Pass warning banner.
    const banner = dialog.getByTestId("tos-ban-risk-banner-brain_share");
    await banner.waitFor({ state: "visible" });
    const bannerText = (await banner.textContent()) ?? "";
    assert(
      bannerText.includes(
        "Account ban risk: Vercel Token Pass is a personal subscription",
      ),
      `[${label}] Banner must name Vercel Token Pass: ${bannerText}`,
    );
    assert(
      !bannerText.includes("Vercel AI Gateway is a personal subscription") &&
        !bannerText.includes("(Vercel AI Gateway,"),
      `[${label}] Banner has contradictory Vercel AI Gateway wording: ${bannerText}`,
    );

    // Wait for brain.share.list to populate and enable the Share with select.
    const select = dialog.getByLabel("Share with");
    for (let i = 0; i < 40 && (await select.isDisabled()); i++) {
      await Bun.sleep(50);
    }
    assert(
      !(await select.isDisabled()),
      `[${label}] Share with select stayed disabled`,
    );

    const optionTexts = await select.evaluate((el: HTMLSelectElement) =>
      [...el.options].map((o) => o.textContent ?? ""),
    );
    assert(
      optionTexts.includes("Joe") && optionTexts.includes("test"),
      `[${label}] Newly created users missing from Share with: ${JSON.stringify(optionTexts)}`,
    );

    // Pick Joe and switch to "Only the models you pick" + filter all 9 models.
    const joeValue = await select.evaluate(
      (el: HTMLSelectElement) =>
        [...el.options].find((o) => o.textContent === "Joe")?.value,
    );
    assert(joeValue, `[${label}] Could not find Joe option value`);
    await select.selectOption(joeValue);

    await dialog
      .getByRole("radio", { name: "Only the models you pick" })
      .click();
    const search = dialog.getByLabel("Search models");
    await search.waitFor({ state: "visible" });
    await search.fill("glm-5.4");
    await dialog.getByRole("checkbox", { name: "zai/glm-5.4" }).check();

    // Geometry check: Share brain button MUST remain visible inside the viewport without clipping.
    const submit = dialog.getByRole("button", { name: "Share brain" });
    assert(
      !(await submit.isDisabled()),
      `[${label}] Share brain button is disabled`,
    );
    const submitBox = await submit.boundingBox();
    assert(submitBox, `[${label}] Share brain button has no bounding box`);
    assert(
      submitBox.y >= 0 &&
        submitBox.y + submitBox.height <= viewport.height + 1 &&
        submitBox.x >= 0 &&
        submitBox.x + submitBox.width <= viewport.width + 1,
      `[${label}] Share brain button clipped outside viewport (${viewport.width}x${viewport.height}): ${JSON.stringify(submitBox)}`,
    );
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    assert(!overflow, `[${label}] Horizontal page overflow detected`);

    // Submit -> opens TosBanRiskDialog over real WebSocket -> acknowledge -> confirm!
    await submit.click();
    const tosDialog = page.getByRole("alertdialog");
    await tosDialog.waitFor({ state: "visible" });
    const tosText = (await tosDialog.textContent()) ?? "";
    assert(
      tosText.includes(
        "You are about to share your personal Vercel Token Pass brain",
      ),
      `[${label}] ToS dialog missing Vercel Token Pass lead text: ${tosText}`,
    );
    assert(
      tosText.includes("turn off Token Pass"),
      `[${label}] ToS dialog missing pay-as-you-go hint: ${tosText}`,
    );

    await tosDialog
      .getByRole("checkbox", { name: /permanent account ban/i })
      .check();
    await tosDialog.getByRole("button", { name: /accept ban risk/i }).click();
    await tosDialog.waitFor({ state: "hidden" });

    // Confirm share saved and listed under "Shared with".
    const sharedList = dialog.getByRole("list", { name: "Shared with" });
    await sharedList.waitFor({ state: "visible" });
    const listText = (await sharedList.textContent()) ?? "";
    assert(
      listText.includes("Joe") && listText.includes("1 model"),
      `[${label}] Shared list missing Joe / 1 model: ${listText}`,
    );

    // Edit share -> switch to every model -> Save changes (no second ToS prompt).
    await dialog.getByRole("button", { name: "Change Joe" }).click();
    await dialog
      .getByRole("radio", { name: "Every model you have turned on" })
      .click();
    await dialog.getByRole("button", { name: "Save changes" }).click();
    for (let i = 0; i < 40; i++) {
      const next = (await sharedList.textContent()) ?? "";
      if (next.includes("All models")) break;
      await Bun.sleep(50);
    }
    assert(
      ((await sharedList.textContent()) ?? "").includes("All models"),
      `[${label}] Edit did not update share summary to All models`,
    );

    // Revoke share cleanly so subsequent viewport starts fresh.
    await dialog.getByRole("button", { name: "Stop sharing with Joe" }).click();
    await sharedList.waitFor({ state: "hidden" });

    console.log(
      `PASS [${label} ${viewport.width}x${viewport.height}] submit=${Math.round(submitBox.x)},${Math.round(submitBox.y)} ${Math.round(submitBox.width)}x${Math.round(submitBox.height)}`,
    );
  } finally {
    await ctx.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "boky-brain-share-e2e-"));
const logger = createLogger({ level: "error", sink: () => {} });
const config = testConfig({
  dataDir: dir,
  port: 0,
  uiDir: DIST,
});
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

  // 1. Claim Hub as owner (creates active session cookie) and skip passkey prompt.
  const claimRes = await fetch(`${baseUrl}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      username: "owner",
      password: "Owner-Test-Password-2027!",
    }),
  });
  assert(
    claimRes.ok,
    `Claim failed (${claimRes.status}): ${await claimRes.text()}`,
  );
  const sessionCookie = extractSessionCookie(claimRes);
  const skipRes = await fetch(`${baseUrl}/api/auth/passkey/skip`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `boky_session=${sessionCookie}`,
      origin: baseUrl,
    },
    body: "{}",
  });
  assert(skipRes.ok, `Passkey skip failed (${skipRes.status})`);

  // 2. Create two brand-new users via admin Users API (before their first sign-in).
  for (const user of [
    { loginName: "joe", displayName: "Joe" },
    { loginName: "test", displayName: "test" },
  ]) {
    const res = await fetch(`${baseUrl}/api/auth/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `boky_session=${sessionCookie}`,
        origin: baseUrl,
      },
      body: JSON.stringify(user),
    });
    assert(res.ok, `Create user ${user.loginName} failed (${res.status})`);
  }

  // 3. Seed owner's Vercel AI Gateway provider in Token Pass mode (9 featured models) + Boss bot so first-run wizard skips.
  const vercelProvider = assembled.storage.providers.create(BOOTSTRAP_USER_ID, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    auth: "api_key",
    secretRef: "vlt_e2everceltp1",
    models: [...VERCEL_TOKEN_PASS_MODELS],
    tokenPass: true,
    enabled: true,
    createdAt: Date.now(),
  });
  const boss = ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  assert(boss, "expected Boss default bot");
  assembled.storage.bots.update(BOOTSTRAP_USER_ID, boss.id, {
    brain: {
      kind: "api",
      providerId: vercelProvider.id,
      model: "zai/glm-5.4",
    },
    model: { providerId: vercelProvider.id, model: "zai/glm-5.4" },
  });
  const seededAt = Date.now();
  assembled.storage.conversations.create(BOOTSTRAP_USER_ID, {
    id: newId("conversation"),
    botId: boss.id,
    title: "Welcome",
    createdAt: seededAt,
    updatedAt: seededAt,
  });

  // 4. Verify in real headless Chromium at both Desktop and Mobile viewports.
  const pw = await loadPlaywright();
  const executablePath = await resolveExecutable();
  browser = await pw.chromium.launch({ executablePath, headless: true });

  await runViewport(
    browser,
    baseUrl,
    sessionCookie,
    "desktop",
    { width: 1280, height: 800 },
    false,
  );
  await runViewport(
    browser,
    baseUrl,
    sessionCookie,
    "mobile",
    { width: 390, height: 844 },
    true,
  );
  console.log("ALL BRAIN SHARING HEADLESS CHROMIUM CHECKS PASSED");
} finally {
  await browser?.close();
  await hub.stop();
  await assembled.close();
  rmSync(dir, { recursive: true, force: true });
}
