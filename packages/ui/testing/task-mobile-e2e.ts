/**
 * Visual & geometry E2E proof for mobile Task detail, Tasks list (Working /
 * Scheduled / Settled / Routines), and RoutinesPanel across 360x800, 390x844,
 * and narrow desktop 768x800.
 *
 * Run after `bun --cwd packages/ui run build`:
 *   bun --cwd packages/ui run testing/task-mobile-e2e.ts
 */
import { mkdirSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import type {
  Bot,
  BotId,
  Conversation,
  ConversationId,
  Message,
  MessageId,
  Routine,
  RoutineId,
  Run,
  RunId,
  Task,
  TaskId,
} from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const DIST = join(import.meta.dir, "..", "dist");
const PROOF_DIR = process.env.PROOF_DIR || "/tmp/task-mobile-proof";

interface Locator {
  click(): Promise<void>;
  first(): Locator;
  waitFor(options?: { timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
}
interface Page {
  locator(selector: string): Locator;
  setDefaultTimeout(ms: number): void;
  goto(url: string): Promise<unknown>;
  screenshot(options: { path: string }): Promise<unknown>;
  evaluate<T>(expression: string): Promise<T>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  waitForTimeout(ms: number): Promise<void>;
}
interface WsRoute {
  send(message: string): void;
  close(): void;
  onMessage(handler: (message: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  routeWebSocket(url: RegExp, handler: (route: WsRoute) => void): Promise<void>;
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
    launch(options: { executablePath?: string | undefined }): Promise<Browser>;
  };
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const specifier = "playwright-core";
  try {
    return (await import(specifier)) as PlaywrightModule;
  } catch {
    throw new Error(
      "playwright-core is not resolvable from packages/ui. Make it resolvable and re-run.",
    );
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const NOW = Date.now();

const terry: Bot = {
  ...fixtures.boss,
  id: "bot_terry001" as BotId,
  name: "Terry",
  primary: true,
};

const { primary: _primary, ...bossBase } = fixtures.boss;
const bossBot: Bot = {
  ...bossBase,
};

const workingConvId = "cnv_taskwork01" as ConversationId;
const scheduledConvId = "cnv_tasksched1" as ConversationId;
const settledConvId = "cnv_tasksettl1" as ConversationId;
const routineConvId = "cnv_routin0001" as ConversationId;
const workingRunId = "run_taskwork01" as RunId;

const workingConv: Conversation = {
  id: workingConvId,
  userId: fixtures.owner.id,
  botId: terry.id,
  title: "Fix mobile task detail header & layout",
  createdAt: NOW - 300_000,
  updatedAt: NOW - 10_000,
};

const workingTask: Task = {
  id: "tsk_work0001" as TaskId,
  userId: fixtures.owner.id,
  botId: terry.id,
  conversationId: workingConvId,
  sourceConversationId: fixtures.conversation.id,
  title: "Fix mobile task detail header & badge wrapping",
  prompt:
    "Audit the mobile task header and ensure pills never wrap per letter.",
  state: "working",
  lastRunId: workingRunId,
  lastRunStatus: "running",
  createdBy: { kind: "bot", botId: terry.id },
  createdAt: NOW - 300_000,
  updatedAt: NOW - 10_000,
};

const scheduledTask: Task = {
  id: "tsk_sched001" as TaskId,
  userId: fixtures.owner.id,
  botId: bossBot.id,
  conversationId: scheduledConvId,
  sourceConversationId: fixtures.conversation.id,
  title: "Nightly database snapshot verification",
  prompt: "Verify backup integrity and report anomalies.",
  state: "working",
  scheduledAt: NOW + 3_600_000 * 4,
  createdBy: { kind: "user" },
  createdAt: NOW - 120_000,
  updatedAt: NOW - 120_000,
};

const settledTask: Task = {
  id: "tsk_settl001" as TaskId,
  userId: fixtures.owner.id,
  botId: terry.id,
  conversationId: settledConvId,
  title: "Upgrade Caddy TLS configuration",
  prompt: "Confirm HTTP/3 and TLS 1.3 headers on production reverse proxy.",
  state: "settled",
  lastRunStatus: "succeeded",
  createdBy: { kind: "user" },
  createdAt: NOW - 86_400_000,
  updatedAt: NOW - 3_600_000,
};

const activeRun: Run = {
  id: workingRunId,
  userId: fixtures.owner.id,
  conversationId: workingConvId,
  botId: terry.id,
  triggerMessageId: "msg_tmsg0001" as MessageId,
  status: "running",
  trigger: "task",
  model: { providerId: fixtures.provider.id, model: "deepseek-chat" },
  tainted: false,
  taintSources: [],
  startedAt: NOW - 60_000,
};

const taskMessages: Message[] = [
  {
    id: "msg_tmsg0001" as MessageId,
    userId: fixtures.owner.id,
    conversationId: workingConvId,
    role: "user",
    text: "Audit the mobile task detail header at 360x800 and 390x844.",
    final: true,
    createdAt: NOW - 290_000,
  },
  {
    id: "msg_tmsg0002" as MessageId,
    userId: fixtures.owner.id,
    conversationId: workingConvId,
    role: "assistant",
    text: "Inspecting TaskThreadPane and TasksPanel layout containers now.",
    final: true,
    runId: workingRunId,
    createdAt: NOW - 250_000,
  },
  {
    id: "msg_tmsg0003" as MessageId,
    userId: fixtures.owner.id,
    conversationId: workingConvId,
    role: "user",
    text: "Make sure badges stay single-line and transcript gets maximum vertical space.",
    final: true,
    createdAt: NOW - 200_000,
  },
  {
    id: "msg_tmsg0004" as MessageId,
    userId: fixtures.owner.id,
    conversationId: workingConvId,
    role: "assistant",
    text: "Moved secondary actions into the overflow menu on narrow headers and unified full-bleed mobile chrome.",
    final: true,
    runId: workingRunId,
    createdAt: NOW - 120_000,
  },
  {
    id: "msg_tmsg0005" as MessageId,
    userId: fixtures.owner.id,
    conversationId: workingConvId,
    role: "assistant",
    text: "Running Chromium verification across 360x800, 390x844, and 768x800 viewports.",
    final: true,
    runId: workingRunId,
    createdAt: NOW - 20_000,
  },
];

const activeRoutine: Routine = {
  ...fixtures.routine,
  id: "rtn_active01" as RoutineId,
  botId: terry.id,
  conversationId: routineConvId,
  title: "Morning VM check",
  cron: "0 7 * * MON-FRI",
  timezone: "Africa/Johannesburg",
  enabled: true,
  nextRunAt: NOW + 7_200_000,
};

const pausedRoutine: Routine = {
  ...fixtures.routine,
  id: "rtn_paused01" as RoutineId,
  botId: bossBot.id,
  conversationId: fixtures.conversation.id,
  title: "Weekly digest summary",
  cron: "0 9 * * MON",
  timezone: "UTC",
  enabled: false,
  nextRunAt: undefined,
};

const {
  secretRef: _secretRef,
  userId: _providerUserId,
  ...providerBase
} = fixtures.provider;

const rpcOverrides: Record<string, unknown> = {
  "bot.list": { bots: [terry, bossBot], primaryBotId: terry.id },
  "provider.list": {
    providers: [
      {
        ...providerBase,
        mine: true,
        hasKey: true,
        allowSwarm: true,
      },
    ],
  },
  "runtime.scan": { harnesses: [] },
  "modelPreset.list": { modelPresets: [] },
  "usage.subscriptions": { subscriptions: [] },
};

async function relayClientSocket(
  context: Context,
  hub: FakeHub,
): Promise<void> {
  await context.routeWebSocket(/\/ws\/client$/, (route) => {
    const upstream = new WebSocket(hub.clientUrl);
    const pending: string[] = [];
    let open = false;
    upstream.onopen = () => {
      open = true;
      for (const message of pending.splice(0)) upstream.send(message);
    };
    upstream.onmessage = (event) => route.send(String(event.data));
    upstream.onerror = () => route.close();
    upstream.onclose = () => route.close();
    route.onMessage((message) => {
      const text =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message);
      const frame = JSON.parse(text);
      if (frame.method === "client.auth") {
        frame.params = { method: "session", token: hub.clientToken };
      }
      const override = rpcOverrides[frame.method];
      if (override !== undefined) {
        route.send(
          JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: override }),
        );
        return;
      }
      const encoded = JSON.stringify(frame);
      if (open) upstream.send(encoded);
      else pending.push(encoded);
    });
    route.onClose(() => upstream.close());
  });
}

interface HeaderAudit {
  width: number;
  height: number;
  scrollWidth: number;
  brandHeaderHidden: boolean;
  mobileNavPresent: boolean;
  backToChatsPresent: boolean;
  headerHeight: number;
  scrollerHeight: number;
  composerBottom: number;
  pills: { text: string; height: number; lineRects: number }[];
  overlaps: string[];
  overflows: string[];
}

const AUDIT_TASK_DETAIL = `(() => {
  const detail = document.querySelector('[data-testid="task-detail"]') ?? document.querySelector('section[aria-label="Tasks"]');
  const header = detail?.querySelector('header');
  if (!header) return { error: 'missing header' };
  const hRect = header.getBoundingClientRect();
  const scroller = header.nextElementSibling;
  const sRect = scroller?.getBoundingClientRect();
  const composer = detail.querySelector('form:has(textarea[aria-label="Message"])');
  const cRect = composer?.getBoundingClientRect();
  const brandHeader = document.querySelector('main > header');
  const brandRect = brandHeader?.getBoundingClientRect();
  const brandStyle = brandHeader ? getComputedStyle(brandHeader) : null;
  const brandHeaderHidden = !brandHeader || brandStyle.display === 'none' || (brandRect?.height ?? 0) === 0;
  const mobileNavPresent = Boolean(document.querySelector('nav[aria-label="Primary"]'));
  const backToChatsPresent = Boolean(document.querySelector('button[aria-label="Back to chats"]'));

  const pills = [];
  for (const li of header.querySelectorAll('ul[aria-label="Task details"] > li')) {
    const r = li.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    let maxRects = 0;
    const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.textContent || !node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      maxRects = Math.max(maxRects, range.getClientRects().length);
    }
    pills.push({ text: li.textContent?.trim() ?? '', height: Math.round(r.height * 10) / 10, lineRects: maxRects });
  }

  // Pairwise bounding-box overlap check inside header among visible non-ancestor interactive controls, title, and pills
  const items = [];
  for (const el of header.querySelectorAll('button, h2, ul[aria-label="Task details"] > li, input, select')) {
    if (el.closest('[role="menu"]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    items.push({ el, r, label: (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 32) });
  }
  const overlaps = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ox > 0.5 && oy > 0.5) {
        overlaps.push(a.label + ' <-> ' + b.label + ' (' + Math.round(ox) + 'x' + Math.round(oy) + ')');
      }
    }
  }

  const overflows = [];
  for (const el of header.querySelectorAll('*')) {
    if (el.closest('.sr-only')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.right > innerWidth + 0.5 || r.left < -0.5) {
      overflows.push(el.tagName + ':' + (el.textContent || '').trim().slice(0, 24));
    }
  }

  return {
    width: innerWidth,
    height: innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    brandHeaderHidden,
    mobileNavPresent,
    backToChatsPresent,
    headerHeight: Math.round(hRect.height * 10) / 10,
    scrollerHeight: Math.round((sRect?.height ?? 0) * 10) / 10,
    composerBottom: Math.round((cRect?.bottom ?? 0) * 10) / 10,
    pills,
    overlaps,
    overflows,
  };
})()`;

const AUDIT_LIST_AND_PILLS = `(() => {
  const pills = [];
  const overlaps = [];
  const listRoot = document.querySelector('[aria-label="Tasks list"]');
  if (listRoot) {
    for (const li of listRoot.querySelectorAll('li')) {
      // Check pill-like badges (rounded-full with text)
      for (const span of li.querySelectorAll('span.rounded-full')) {
        const text = span.textContent?.trim();
        if (!text) continue;
        const r = span.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const range = document.createRange();
        range.selectNodeContents(span);
        pills.push({ text, height: Math.round(r.height * 10) / 10, lineRects: range.getClientRects().length });
      }
      // Check pairwise overlap of direct visible interactive buttons inside row
      const btns = [...li.querySelectorAll('button')].filter(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (let i = 0; i < btns.length; i++) {
        for (let j = i + 1; j < btns.length; j++) {
          if (btns[i].contains(btns[j]) || btns[j].contains(btns[i])) continue;
          const a = btns[i].getBoundingClientRect();
          const b = btns[j].getBoundingClientRect();
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 0.5 && oy > 0.5) {
            overlaps.push((btns[i].textContent || '').trim().slice(0, 20) + ' <-> ' + (btns[j].getAttribute('aria-label') || btns[j].textContent || '').trim().slice(0, 20));
          }
        }
      }
    }
  }
  return {
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    pills,
    overlaps,
  };
})()`;

const AUDIT_MORE_MENU = `(() => {
  const menu = document.querySelector('[role="menu"][aria-label="More task actions"]');
  if (!menu) return { error: 'missing menu' };
  const mRect = menu.getBoundingClientRect();
  const items = [...menu.querySelectorAll('[role="menuitem"]')].map((el) => {
    const r = el.getBoundingClientRect();
    return {
      text: el.textContent?.trim() ?? '',
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
      inViewport: r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= -0.5 && r.bottom <= innerHeight + 0.5,
    };
  });
  return {
    inViewport: mRect.left >= -0.5 && mRect.right <= innerWidth + 0.5 && mRect.top >= -0.5 && mRect.bottom <= innerHeight + 0.5,
    items,
  };
})()`;

const AUDIT_ROUTINES_PANEL = `(() => {
  const heading = [...document.querySelectorAll('h1')].find((el) => el.textContent?.trim() === 'Routines');
  const section = heading?.closest('section');
  if (!section) return { error: 'missing Routines section' };
  const pills = [];
  for (const el of section.querySelectorAll('span')) {
    const text = el.textContent?.trim();
    if (text !== 'Paused') continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    pills.push({ text, height: Math.round(r.height * 10) / 10, lineRects: range.getClientRects().length });
  }
  return {
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    pills,
  };
})()`;

function assertPillsSingleLine(
  where: string,
  pills: { text: string; height: number; lineRects: number }[],
) {
  for (const p of pills) {
    assert(
      p.height <= 26 && p.lineRects === 1,
      `${where}: pill "${p.text}" wrapped! height=${p.height}, lineRects=${p.lineRects}`,
    );
  }
}

async function testPhoneViewport(
  browser: Browser,
  hub: FakeHub,
  origin: string,
  width: number,
  height: number,
  captureShots: boolean,
) {
  const label = `${width}x${height}`;
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: true,
    hasTouch: true,
  });
  await relayClientSocket(context, hub);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);

  try {
    await page.goto(`${origin}/#tasks`);
    await page.locator('[aria-label="Working tasks"]').waitFor();
    await page.waitForTimeout(200);

    // Expand Settled section so Working, Scheduled, Settled, and Routines are all visible in the list
    const settledToggle = page.locator(
      '[aria-label="Tasks list"] button:has-text("Settled")',
    );
    if (await settledToggle.isVisible()) {
      await settledToggle.click();
      await page.waitForTimeout(100);
    }

    const listAudit = await page.evaluate<{
      width: number;
      scrollWidth: number;
      pills: { text: string; height: number; lineRects: number }[];
      overlaps: string[];
    }>(AUDIT_LIST_AND_PILLS);
    assert(
      listAudit.scrollWidth <= width,
      `${label} tasks list horizontal overflow: ${listAudit.scrollWidth} > ${width}`,
    );
    assert(
      listAudit.pills.length >= 3,
      `${label} expected >=3 list pills, got ${listAudit.pills.length}`,
    );
    assertPillsSingleLine(`${label} tasks list`, listAudit.pills);
    assert(
      listAudit.overlaps.length === 0,
      `${label} tasks list overlaps: ${listAudit.overlaps.join(", ")}`,
    );

    if (captureShots) {
      await page.screenshot({
        path: join(PROOF_DIR, `${label}-tasks-list.png`),
      });
    }

    // Open Working task detail (all 4 pills + all actions)
    await page
      .locator('[aria-label="Working tasks"] li:first-child button:first-child')
      .click();
    await page.locator('[aria-label="Back to tasks"]').waitFor();
    await page.waitForTimeout(200);

    const detailAudit = await page.evaluate<HeaderAudit & { error?: string }>(
      AUDIT_TASK_DETAIL,
    );
    assert(!detailAudit.error, `${label} task detail: ${detailAudit.error}`);
    assert(
      detailAudit.scrollWidth <= width,
      `${label} task detail overflow: ${detailAudit.scrollWidth} > ${width}`,
    );
    assert(
      detailAudit.overflows.length === 0,
      `${label} task detail element overflows: ${detailAudit.overflows.join(", ")}`,
    );
    assert(
      detailAudit.brandHeaderHidden,
      `${label} brand header must be hidden in task detail`,
    );
    assert(
      !detailAudit.mobileNavPresent,
      `${label} MobileTabBar must be absent in task detail`,
    );
    assert(
      !detailAudit.backToChatsPresent,
      `${label} fallback Back to chats bar must be absent in task detail`,
    );
    assert(
      Math.abs(detailAudit.composerBottom - height) <= 1.5,
      `${label} composer must be flush at bottom: bottom=${detailAudit.composerBottom} vs height=${height}`,
    );
    assert(
      detailAudit.headerHeight <= 135,
      `${label} header too tall: ${detailAudit.headerHeight}px > 135px`,
    );
    assert(
      detailAudit.scrollerHeight >= 0.6 * height,
      `${label} transcript scroller too short: ${detailAudit.scrollerHeight}px < ${0.6 * height}px`,
    );

    const pillTexts = detailAudit.pills.map((p) => p.text);
    for (const expected of ["Working", "Terry", "Swarm", "from Terry"]) {
      assert(
        pillTexts.includes(expected),
        `${label} missing expected pill "${expected}"; got [${pillTexts.join(", ")}]`,
      );
    }
    assertPillsSingleLine(`${label} task detail`, detailAudit.pills);
    assert(
      detailAudit.overlaps.length === 0,
      `${label} task detail header overlaps: ${detailAudit.overlaps.join(", ")}`,
    );

    await page.screenshot({
      path: join(PROOF_DIR, `${label}-task-detail.png`),
    });

    console.log(
      `PASS ${label} task-detail: header=${detailAudit.headerHeight}px, transcript=${detailAudit.scrollerHeight}px (${Math.round((detailAudit.scrollerHeight / height) * 100)}%), pills=[${detailAudit.pills.map((p) => `${p.text}:${p.height}px`).join(", ")}]`,
    );

    // Test overflow ••• menu
    await page.getByRole("button", { name: "More task actions" }).click();
    await page.waitForTimeout(100);
    const menuAudit = await page.evaluate<{
      error?: string;
      inViewport: boolean;
      items: {
        text: string;
        width: number;
        height: number;
        inViewport: boolean;
      }[];
    }>(AUDIT_MORE_MENU);
    assert(!menuAudit.error, `${label} menu: ${menuAudit.error}`);
    assert(
      menuAudit.inViewport,
      `${label} overflow menu clipped outside viewport`,
    );
    assert(
      menuAudit.items.map((i) => i.text).join(",") ===
        "Rename task,Hand off,Delete",
      `${label} unexpected menu items: ${menuAudit.items.map((i) => i.text).join(",")}`,
    );
    for (const item of menuAudit.items) {
      assert(
        item.inViewport && item.height >= 43.9,
        `${label} menuitem "${item.text}" failed check: ${JSON.stringify(item)}`,
      );
    }
    if (captureShots) {
      await page.screenshot({
        path: join(PROOF_DIR, `${label}-task-more-menu.png`),
      });
    }

    // Click Delete -> verify Row 4 confirmation without overlap -> Cancel
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.waitForTimeout(100);
    const confirmVisible = await page
      .getByRole("button", { name: "Confirm delete" })
      .isVisible();
    assert(confirmVisible, `${label} Confirm delete button not visible`);
    const deleteAudit = await page.evaluate<HeaderAudit>(AUDIT_TASK_DETAIL);
    assert(
      deleteAudit.overlaps.length === 0,
      `${label} confirm-delete overlaps: ${deleteAudit.overlaps.join(", ")}`,
    );
    assert(
      deleteAudit.scrollWidth <= width,
      `${label} confirm-delete overflow: ${deleteAudit.scrollWidth} > ${width}`,
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.waitForTimeout(100);

    // Open ••• -> Hand off -> verify form fits with Composer & transcript still usable
    await page.getByRole("button", { name: "More task actions" }).click();
    await page.waitForTimeout(80);
    await page.getByRole("menuitem", { name: "Hand off" }).click();
    await page.waitForTimeout(100);
    const handoffAudit = await page.evaluate<HeaderAudit>(AUDIT_TASK_DETAIL);
    assert(
      handoffAudit.scrollWidth <= width,
      `${label} handoff form overflow: ${handoffAudit.scrollWidth} > ${width}`,
    );
    assert(
      handoffAudit.scrollerHeight >= 120,
      `${label} transcript crushed under handoff form: ${handoffAudit.scrollerHeight}px`,
    );
    assert(
      Math.abs(handoffAudit.composerBottom - height) <= 1.5,
      `${label} composer unreachable with handoff form open: bottom=${handoffAudit.composerBottom}`,
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.waitForTimeout(80);

    // Go back to list and check Scheduled task, Settled task, and Routine detail + RoutinesPanel
    await page.getByRole("button", { name: "Back to tasks" }).click();
    await page.locator('[aria-label="Tasks list"]').waitFor();
    await page.waitForTimeout(100);

    // Check Scheduled task
    await page
      .locator(
        '[aria-label="Scheduled tasks"] li:first-child button:first-child',
      )
      .click();
    await page.locator('[aria-label="Back to tasks"]').waitFor();
    await page.waitForTimeout(100);
    const schedAudit = await page.evaluate<HeaderAudit>(AUDIT_TASK_DETAIL);
    assert(
      schedAudit.scrollWidth <= width,
      `${label} scheduled detail overflow`,
    );
    assertPillsSingleLine(`${label} scheduled detail`, schedAudit.pills);
    assert(
      schedAudit.overlaps.length === 0,
      `${label} scheduled detail overlaps: ${schedAudit.overlaps.join(", ")}`,
    );
    await page.getByRole("button", { name: "Back to tasks" }).click();
    await page.locator('[aria-label="Tasks list"]').waitFor();

    // Check Routine detail -> Open Routines -> RoutinesPanel
    await page
      .locator('[aria-label="Routines"] li:first-child button:first-child')
      .click();
    await page.locator('[aria-label="Back to tasks"]').waitFor();
    await page.waitForTimeout(100);
    const rtnAudit = await page.evaluate<HeaderAudit>(AUDIT_TASK_DETAIL);
    assert(rtnAudit.scrollWidth <= width, `${label} routine detail overflow`);
    assertPillsSingleLine(`${label} routine detail`, rtnAudit.pills);
    assert(
      rtnAudit.overlaps.length === 0,
      `${label} routine detail overlaps: ${rtnAudit.overlaps.join(", ")}`,
    );
    await page.getByRole("button", { name: "Open Routines" }).click();
    await page.getByRole("heading", { name: "Routines" }).waitFor();
    await page.waitForTimeout(150);
    const routinesPanelAudit = await page.evaluate<{
      error?: string;
      width: number;
      scrollWidth: number;
      pills: { text: string; height: number; lineRects: number }[];
    }>(AUDIT_ROUTINES_PANEL);
    assert(
      !routinesPanelAudit.error,
      `${label} RoutinesPanel: ${routinesPanelAudit.error}`,
    );
    assert(
      routinesPanelAudit.scrollWidth <= width,
      `${label} RoutinesPanel overflow: ${routinesPanelAudit.scrollWidth} > ${width}`,
    );
    assert(
      routinesPanelAudit.pills.length >= 1,
      `${label} RoutinesPanel missing Paused pill`,
    );
    assertPillsSingleLine(`${label} RoutinesPanel`, routinesPanelAudit.pills);
  } finally {
    await context.close();
  }
}

async function testNarrowDesktopViewport(
  browser: Browser,
  hub: FakeHub,
  origin: string,
) {
  const width = 768;
  const height = 800;
  const label = `${width}x${height}`;
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: false,
    hasTouch: false,
  });
  await relayClientSocket(context, hub);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);

  try {
    await page.goto(`${origin}/#tasks`);
    await page.locator('[aria-label="Working tasks"]').waitFor();
    await page
      .locator('[aria-label="Working tasks"] li:first-child button:first-child')
      .click();
    await page.waitForTimeout(200);

    const audit = await page.evaluate<HeaderAudit & { error?: string }>(
      AUDIT_TASK_DETAIL,
    );
    assert(!audit.error, `${label}: ${audit.error}`);
    assert(
      audit.scrollWidth <= width,
      `${label} overflow: ${audit.scrollWidth} > ${width}`,
    );
    assertPillsSingleLine(`${label} narrow desktop`, audit.pills);
    assert(
      audit.overlaps.length === 0,
      `${label} narrow desktop overlaps: ${audit.overlaps.join(", ")}`,
    );

    await page.screenshot({
      path: join(PROOF_DIR, `${label}-task-detail.png`),
    });
    console.log(
      `PASS ${label} narrow-desktop: header=${audit.headerHeight}px, transcript=${audit.scrollerHeight}px, pills=[${audit.pills.map((p) => `${p.text}:${p.height}px`).join(", ")}]`,
    );
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  assert(
    await Bun.file(join(DIST, "index.html")).exists(),
    "packages/ui/dist/index.html is missing: run `bun --cwd packages/ui run build` first",
  );
  mkdirSync(PROOF_DIR, { recursive: true });
  const pw = await loadPlaywright();

  const initialEvents: NewEvent[] = [
    {
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    },
    {
      type: "conversation.created",
      data: { conversation: workingConv },
    },
    { type: "task.updated", data: { task: workingTask } },
    { type: "task.updated", data: { task: scheduledTask } },
    { type: "task.updated", data: { task: settledTask } },
    { type: "run.started", data: { run: activeRun } },
    ...taskMessages.map(
      (message): NewEvent => ({
        type: "message.created",
        data: { message },
      }),
    ),
  ];

  const hub = await FakeHub.start({
    hubSettings: fixtures.enabledHubSettings,
    bots: [terry, bossBot],
    tasks: [workingTask, scheduledTask, settledTask],
    routines: [activeRoutine, pausedRoutine],
    initialEvents,
    scripts: { default: [] },
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url).pathname);
      } catch {
        return new Response("bad request", { status: 400 });
      }
      if (pathname === "/api/auth/state") {
        return Response.json({ claimed: true, signedIn: true, role: "owner" });
      }
      if (pathname === "/api/auth/passkey/setup") {
        return Response.json({ passkeys: 1, skipped: false });
      }
      const file = normalize(
        join(DIST, pathname === "/" ? "index.html" : pathname.slice(1)),
      );
      if (!file.startsWith(DIST + sep)) {
        return new Response("not found", { status: 404 });
      }
      const body = Bun.file(file);
      if (!(await body.exists())) {
        return new Response("not found", { status: 404 });
      }
      return new Response(body);
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  const browser = await pw.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });

  try {
    await testPhoneViewport(browser, hub, origin, 360, 800, true);
    await testPhoneViewport(browser, hub, origin, 390, 844, false);
    await testNarrowDesktopViewport(browser, hub, origin);
  } finally {
    await browser.close();
    server.stop(true);
    await hub.stop();
  }
}

main().then(
  () => {
    console.log(`task-mobile-e2e passed (screenshots in ${PROOF_DIR})`);
    process.exit(0);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`task-mobile-e2e FAILED: ${message}`);
    process.exit(1);
  },
);
