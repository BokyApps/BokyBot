import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Approval,
  type Bot,
  BotId,
  ConversationId,
  type Run,
  RunId,
  type Task,
  TaskId,
  UserId,
} from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import {
  type ActiveBotTaskItem,
  botTaskBadgeLabel,
  computeSidebarTasksPopoverPosition,
  formatBotTaskBadgeCount,
  selectActiveBotTasks,
  selectActiveTasksByBot,
  summarizeBotTaskBadges,
} from "./ActiveTasksPill.tsx";
import { BOTS_COLUMN, ChatView } from "./index.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];
let savedMatchMedia: typeof window.matchMedia | undefined;

function setDesktopViewport(desktop: boolean) {
  if (savedMatchMedia === undefined) {
    savedMatchMedia = window.matchMedia;
  }
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("min-width: 768px") ? desktop : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

afterEach(async () => {
  rtl.cleanup();
  if (savedMatchMedia !== undefined) {
    window.matchMedia = savedMatchMedia;
    savedMatchMedia = undefined;
  }
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const NOW = 1_700_000_500_000;
const CODER_BOT_ID = BotId.parse("bot_coder001");
const RESEARCH_BOT_ID = BotId.parse("bot_resrc001");

const CODER_BOT: Bot = {
  ...f.boss,
  id: CODER_BOT_ID,
  name: "Coder",
  primary: undefined,
};

const RESEARCH_BOT: Bot = {
  ...f.boss,
  id: RESEARCH_BOT_ID,
  name: "Researcher",
  primary: undefined,
};

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TaskId.parse("tsk_sb000001"),
    userId: f.ids.owner,
    botId: f.boss.id,
    conversationId: ConversationId.parse("cnv_sb000001"),
    title: "Build release",
    prompt: "Build release",
    state: "working",
    lastRunId: RunId.parse("run_sb000001"),
    lastRunStatus: "running",
    createdBy: { kind: "user" },
    createdAt: NOW - 60_000,
    updatedAt: NOW - 2_000,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    ...f.run,
    id: RunId.parse("run_sb000001"),
    botId: f.boss.id,
    conversationId: ConversationId.parse("cnv_sb000001"),
    trigger: "task",
    status: "running",
    startedAt: NOW - 60_000,
    finishedAt: undefined,
    ...overrides,
  };
}

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("selectActiveTasksByBot & summarizeBotTaskBadges", () => {
  test("matches selectActiveBotTasks per bot, excludes settled/scheduled/other-user tasks, and flags attention", () => {
    const bossRunning = makeTask({
      id: TaskId.parse("tsk_sbboss01"),
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_sbboss01"),
      lastRunId: RunId.parse("run_sbboss01"),
    });
    const bossSettled = makeTask({
      id: TaskId.parse("tsk_sbboss02"),
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_sbboss02"),
      state: "settled",
      lastRunStatus: "succeeded",
    });
    const bossScheduled = makeTask({
      id: TaskId.parse("tsk_sbboss03"),
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_sbboss03"),
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      scheduledAt: NOW + 3_600_000,
    });
    const coderRunning = makeTask({
      id: TaskId.parse("tsk_sbcodr01"),
      botId: CODER_BOT_ID,
      conversationId: ConversationId.parse("cnv_sbcodr01"),
      lastRunId: RunId.parse("run_sbcodr01"),
      updatedAt: NOW - 1_000,
    });
    const coderApproval = makeTask({
      id: TaskId.parse("tsk_sbcodr02"),
      botId: CODER_BOT_ID,
      conversationId: ConversationId.parse("cnv_sbcodr02"),
      lastRunId: RunId.parse("run_sbcodr02"),
      lastRunStatus: "awaiting_approval",
      updatedAt: NOW - 5_000,
    });
    const otherUserTask = makeTask({
      id: TaskId.parse("tsk_sbothr01"),
      userId: UserId.parse("usr_other001"),
      botId: RESEARCH_BOT_ID,
      conversationId: ConversationId.parse("cnv_sbothr01"),
    });

    const runs: Record<string, Run> = {
      [RunId.parse("run_sbboss01")]: makeRun({
        id: RunId.parse("run_sbboss01"),
        botId: f.boss.id,
        conversationId: bossRunning.conversationId,
      }),
      [RunId.parse("run_sbcodr01")]: makeRun({
        id: RunId.parse("run_sbcodr01"),
        botId: CODER_BOT_ID,
        conversationId: coderRunning.conversationId,
      }),
      [RunId.parse("run_sbcodr02")]: makeRun({
        id: RunId.parse("run_sbcodr02"),
        botId: CODER_BOT_ID,
        conversationId: coderApproval.conversationId,
        status: "awaiting_approval",
      }),
    };

    const params = {
      tasks: [
        bossRunning,
        bossSettled,
        bossScheduled,
        coderRunning,
        coderApproval,
        otherUserTask,
      ],
      currentUserId: f.ids.owner,
      runs,
      now: NOW,
    };

    const byBot = selectActiveTasksByBot(params);
    expect(byBot[f.boss.id]).toEqual(
      selectActiveBotTasks({ ...params, botId: f.boss.id }),
    );
    expect(byBot[CODER_BOT_ID]).toEqual(
      selectActiveBotTasks({ ...params, botId: CODER_BOT_ID }),
    );
    expect(byBot[RESEARCH_BOT_ID]).toBeUndefined();

    const badges = summarizeBotTaskBadges(byBot);
    expect(badges[f.boss.id]).toEqual({
      count: 1,
      needsAttention: false,
      topTaskId: bossRunning.id,
    });
    expect(badges[CODER_BOT_ID]).toEqual({
      count: 2,
      needsAttention: true,
      topTaskId: coderApproval.id,
    });
    expect(badges[RESEARCH_BOT_ID]).toBeUndefined();

    // Fails closed when currentUserId is absent
    expect(
      selectActiveTasksByBot({ ...params, currentUserId: undefined }),
    ).toEqual({});
  });

  test("formats counts and accessible labels cleanly including double-digit and capped counts", () => {
    expect(formatBotTaskBadgeCount(1)).toBe("1");
    expect(formatBotTaskBadgeCount(12)).toBe("12");
    expect(formatBotTaskBadgeCount(99)).toBe("99");
    expect(formatBotTaskBadgeCount(100)).toBe("99+");

    expect(
      botTaskBadgeLabel("Coder", { count: 1, needsAttention: false }),
    ).toBe("1 running task for Coder — view active tasks");
    expect(
      botTaskBadgeLabel("Coder", { count: 3, needsAttention: false }),
    ).toBe("3 running tasks for Coder — view active tasks");
    expect(botTaskBadgeLabel("Coder", { count: 2, needsAttention: true })).toBe(
      "2 running tasks for Coder (needs attention) — view active tasks",
    );
  });
});

describe("computeSidebarTasksPopoverPosition", () => {
  test("places popover to the right on expanded desktop sidebar and clamps near bottom in compact height", () => {
    const expanded = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 96,
        left: 12,
        right: 32,
        bottom: 116,
        width: 20,
        height: 20,
      },
      rowRect: {
        top: 0,
        left: 0,
        right: 260,
        bottom: 900,
        width: 260,
        height: 900,
      },
      popoverWidth: 352,
      popoverHeight: 220,
      viewportWidth: 1440,
      viewportHeight: 900,
    });
    expect(expanded).toEqual({
      placement: "right",
      left: 268,
      top: 96,
    });

    // Compact-height desktop viewport near the bottom edge clamps upward with zero bottom clipping
    const compactBottom = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 580,
        left: 12,
        right: 32,
        bottom: 600,
        width: 20,
        height: 20,
      },
      rowRect: {
        top: 0,
        left: 0,
        right: 260,
        bottom: 680,
        width: 260,
        height: 680,
      },
      popoverWidth: 352,
      popoverHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 680,
    });
    expect(compactBottom.placement).toBe("right");
    expect(compactBottom.left).toBe(268);
    expect(compactBottom.top).toBe(450);
    expect(compactBottom.top + 220).toBeLessThanOrEqual(670);
  });

  test("places popover beside collapsed desktop icon rail and mirrors left in RTL desktop", () => {
    const rail = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 82,
        left: 4,
        right: 22,
        bottom: 100,
        width: 18,
        height: 18,
      },
      rowRect: {
        top: 0,
        left: 0,
        right: 64,
        bottom: 800,
        width: 64,
        height: 800,
      },
      popoverWidth: 352,
      popoverHeight: 200,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(rail).toEqual({
      placement: "right",
      left: 72,
      top: 82,
    });

    const rtlDesktop = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 100,
        left: 1190,
        right: 1210,
        bottom: 120,
        width: 20,
        height: 20,
      },
      rowRect: {
        top: 0,
        left: 1180,
        right: 1440,
        bottom: 900,
        width: 260,
        height: 900,
      },
      popoverWidth: 352,
      popoverHeight: 200,
      viewportWidth: 1440,
      viewportHeight: 900,
    });
    expect(rtlDesktop).toEqual({
      placement: "left",
      left: 820,
      top: 100,
    });
  });

  test("places popover below badge on mobile and flips above when near the bottom edge", () => {
    const mobileTop = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 64,
        left: 12,
        right: 34,
        bottom: 86,
        width: 22,
        height: 22,
      },
      rowRect: {
        top: 0,
        left: 0,
        right: 390,
        bottom: 844,
        width: 390,
        height: 844,
      },
      popoverWidth: 352,
      popoverHeight: 210,
      viewportWidth: 390,
      viewportHeight: 844,
    });
    expect(mobileTop.placement).toBe("bottom");
    expect(mobileTop.top).toBe(94);
    expect(mobileTop.left).toBe(12);
    expect(mobileTop.left + 352).toBeLessThanOrEqual(380);

    const mobileBottom = computeSidebarTasksPopoverPosition({
      badgeRect: {
        top: 700,
        left: 12,
        right: 34,
        bottom: 722,
        width: 22,
        height: 22,
      },
      rowRect: {
        top: 0,
        left: 0,
        right: 390,
        bottom: 844,
        width: 390,
        height: 844,
      },
      popoverWidth: 352,
      popoverHeight: 210,
      viewportWidth: 390,
      viewportHeight: 844,
    });
    expect(mobileBottom.placement).toBe("top");
    expect(mobileBottom.top).toBe(482);
    expect(mobileBottom.top).toBeGreaterThanOrEqual(10);
    expect(mobileBottom.top + 210).toBeLessThan(700);
  });
});

function makeActiveItems(
  botId: Bot["id"],
  specs: ReadonlyArray<{
    id: string;
    title: string;
    needsApproval?: boolean;
    updatedAtOffset?: number;
  }>,
): ActiveBotTaskItem[] {
  const tasks: Task[] = [];
  const runs: Record<string, Run> = {};
  const approvals: Approval[] = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec) continue;
    const taskId = TaskId.parse(spec.id);
    const convId = ConversationId.parse(`cnv_${spec.id.slice(4)}`);
    const runId = RunId.parse(`run_${spec.id.slice(4)}`);
    tasks.push(
      makeTask({
        id: taskId,
        botId,
        conversationId: convId,
        title: spec.title,
        lastRunId: runId,
        updatedAt: NOW - (spec.updatedAtOffset ?? (i + 1) * 1_000),
      }),
    );
    runs[runId] = makeRun({
      id: runId,
      botId,
      conversationId: convId,
      status: "running",
    });
    if (spec.needsApproval) {
      approvals.push({
        ...f.approval,
        userId: f.ids.owner,
        conversationId: convId,
        runId,
        status: "pending",
        createdAt: NOW - 1_000,
      });
    }
  }
  return selectActiveBotTasks({
    tasks,
    botId,
    currentUserId: f.ids.owner,
    runs,
    approvals,
    now: NOW,
  });
}

describe("Sidebar bot avatar task badge popover UI & accessibility", () => {
  test("toggles portaled bot-scoped popover, switches between bots, dismisses on outside click or Escape, supports keyboard navigation, and does not switch chats or trigger drag", () => {
    setDesktopViewport(true);
    const selectedBots: string[] = [];
    const openedTaskIds: string[] = [];
    const stoppedRuns: string[] = [];
    const reordered: string[][] = [];
    const bossItems = makeActiveItems(f.boss.id, [
      { id: "tsk_bosstop1", title: "Audit nightly logs" },
      { id: "tsk_bosstop2", title: "Summarize metrics" },
    ]);
    const coderItems = makeActiveItems(
      CODER_BOT_ID,
      Array.from({ length: 100 }, (_, i) => ({
        id: `tsk_codr${String(i + 1).padStart(4, "0")}`,
        title: i === 0 ? "Fix popover portal" : `Coder job ${i + 1}`,
        needsApproval: i === 0,
        updatedAtOffset: (i + 1) * 1_000,
      })),
    );
    const activeRun = makeRun({
      id: RunId.parse("run_chatstrm1"),
      botId: f.boss.id,
      conversationId: f.conversation.id,
      status: "running",
    });

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[]}
        bots={[f.boss, CODER_BOT, RESEARCH_BOT]}
        activeBotId={f.boss.id}
        me={f.ids.owner}
        activeRun={activeRun}
        onStopRun={(runId) => stoppedRuns.push(runId)}
        onReorderBots={(ids) => reordered.push([...ids])}
        reorderHoldMs={10}
        activeTasksByBot={{
          [f.boss.id]: bossItems,
          [CODER_BOT_ID]: coderItems,
        }}
        onSelectBot={(id) => selectedBots.push(id)}
        onOpenTask={(taskId) => openedTaskIds.push(taskId)}
        onSelect={() => {}}
        onSend={async () => {}}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);

    // Boss shows 2 (accent), Coder shows 99+ (warning/attention), Researcher hidden (0)
    const bossBadge = q.getByTestId(`bot-task-badge-${f.boss.id}`);
    const coderBadge = q.getByTestId(`bot-task-badge-${CODER_BOT_ID}`);
    expect(q.queryByTestId(`bot-task-badge-${RESEARCH_BOT_ID}`)).toBeNull();

    expect(bossBadge.tagName).toBe("BUTTON");
    expect(bossBadge.getAttribute("type")).toBe("button");
    expect(bossBadge.textContent).toBe("2");
    expect(bossBadge.className).toContain("tabular-nums");
    expect(bossBadge.className).toContain("border-surface");
    expect(bossBadge.className).toContain("bg-accent");
    // Opts out of the mobile 44px touch-target floor: the visible chip stays 18px on phones
    // and the invisible ::after ring supplies the larger tap area.
    expect(bossBadge.className).toContain("touch-target-compact");
    expect(bossBadge.className).toContain("h-[18px] min-w-[18px]");
    expect(bossBadge.className).toContain("after:-inset-2");
    expect(bossBadge.className).not.toMatch(/\b(min-)?[hw]-(11|\[44px\])\b/);
    expect(bossBadge.getAttribute("data-attention")).toBeNull();
    expect(bossBadge.getAttribute("aria-expanded")).toBe("false");
    expect(bossBadge.getAttribute("aria-label")).toBe(
      "2 running tasks for Boss — view active tasks",
    );

    expect(coderBadge.textContent).toBe("99+");
    expect(coderBadge.className).toContain("bg-warning");
    expect(coderBadge.getAttribute("data-attention")).toBe("true");
    expect(coderBadge.getAttribute("aria-label")).toBe(
      "100 running tasks for Coder (needs attention) — view active tasks",
    );

    // Never nested button-inside-button
    const bossRow = view.container.querySelector(
      `[data-bot-row="${f.boss.id}"]`,
    ) as HTMLElement;
    const bossRowBtn = bossRow.querySelector("button") as HTMLButtonElement;
    expect(bossRowBtn).not.toBe(bossBadge);
    expect(bossRowBtn.contains(bossBadge)).toBe(false);
    expect(bossBadge.parentElement?.closest("button")).toBeNull();

    // Clicking Coder's badge opens the portaled popover in document.body (outside sidebar scroll container)
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();
    rtl.fireEvent.pointerDown(coderBadge);
    rtl.fireEvent.click(coderBadge);

    const popover = document.body.querySelector(
      '[data-testid="sidebar-active-tasks-popover"]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(view.container.contains(popover)).toBe(false);
    expect(popover.parentElement).toBe(document.body);
    expect(popover.getAttribute("data-bot-id")).toBe(CODER_BOT_ID);
    expect(coderBadge.getAttribute("aria-expanded")).toBe("true");
    expect(coderBadge.getAttribute("aria-controls")).toBe(popover.id);
    expect(popover.textContent).toContain("Coder");
    expect(popover.textContent).toContain("100 active");
    expect(popover.textContent).toContain("Fix popover portal");
    expect(popover.textContent).toContain("Needs approval");
    expect(popover.textContent).not.toContain("Audit nightly logs");
    expect(selectedBots).toEqual([]);
    expect(openedTaskIds).toEqual([]);
    expect(reordered).toEqual([]);

    // Clicking Boss's badge switches the popover straight to Boss's tasks without selecting Boss
    rtl.fireEvent.pointerDown(bossBadge);
    rtl.fireEvent.click(bossBadge);
    const bossPopover = document.body.querySelector(
      '[data-testid="sidebar-active-tasks-popover"]',
    ) as HTMLElement;
    expect(bossPopover.getAttribute("data-bot-id")).toBe(f.boss.id);
    expect(bossBadge.getAttribute("aria-expanded")).toBe("true");
    expect(coderBadge.getAttribute("aria-expanded")).toBe("false");
    expect(bossPopover.textContent).toContain("Audit nightly logs");
    expect(bossPopover.textContent).toContain("Summarize metrics");
    expect(bossPopover.textContent).not.toContain("Fix popover portal");
    expect(selectedBots).toEqual([]);

    // Keyboard navigation from open badge trigger into rows, ArrowDown/End/Home, and Escape restoring focus
    bossBadge.focus();
    rtl.fireEvent.keyDown(bossBadge, { key: "ArrowDown" });
    const row1 = bossPopover.querySelector(
      '[data-testid="active-task-row-tsk_bosstop1"]',
    ) as HTMLButtonElement;
    const row2 = bossPopover.querySelector(
      '[data-testid="active-task-row-tsk_bosstop2"]',
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(row1);
    rtl.fireEvent.keyDown(bossPopover, { key: "ArrowDown" });
    expect(document.activeElement).toBe(row2);
    rtl.fireEvent.keyDown(bossPopover, { key: "Home" });
    expect(document.activeElement).toBe(row1);
    rtl.fireEvent.keyDown(bossPopover, { key: "End" });
    expect(document.activeElement).toBe(row2);

    // Escape closes popover, restores focus to badge, and does NOT cancel active chat stream
    rtl.fireEvent.keyDown(document, { key: "Escape" });
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();
    expect(bossBadge.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(bossBadge);
    expect(stoppedRuns).toEqual([]);

    // Re-open Boss popover and toggle closed by clicking Boss badge again
    rtl.fireEvent.pointerDown(bossBadge);
    rtl.fireEvent.click(bossBadge);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).not.toBeNull();
    rtl.fireEvent.pointerDown(bossBadge);
    rtl.fireEvent.click(bossBadge);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();

    // Re-open Boss popover and dismiss by clicking outside
    rtl.fireEvent.click(bossBadge);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).not.toBeNull();
    rtl.fireEvent.pointerDown(document.body);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();

    // Re-open Boss popover and click a task row -> calls onOpenTask(taskId) and closes popover
    rtl.fireEvent.click(bossBadge);
    const openRow = document.body.querySelector(
      '[data-testid="active-task-row-tsk_bosstop2"]',
    ) as HTMLButtonElement;
    rtl.fireEvent.click(openRow);
    expect(openedTaskIds).toEqual([TaskId.parse("tsk_bosstop2")]);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();
    expect(selectedBots).toEqual([]);

    // Clicking the bot row itself still selects the bot normally
    rtl.fireEvent.click(bossRowBtn);
    expect(selectedBots).toEqual([f.boss.id]);
  });

  test("opens portaled popover from collapsed desktop icon rail without selecting the bot", () => {
    setDesktopViewport(true);
    const selectedBots: string[] = [];
    const openedTaskIds: string[] = [];
    const railItems = makeActiveItems(CODER_BOT_ID, [
      { id: "tsk_rail0001", title: "Compile rail bundle" },
      { id: "tsk_rail0002", title: "Verify rail layout" },
    ]);

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[]}
        bots={[f.boss, CODER_BOT]}
        activeBotId={f.boss.id}
        initialBotsWidth={BOTS_COLUMN.rail}
        activeTasksByBot={{
          [CODER_BOT_ID]: railItems,
        }}
        onSelectBot={(id) => selectedBots.push(id)}
        onOpenTask={(taskId) => openedTaskIds.push(taskId)}
        onSelect={() => {}}
        onSend={async () => {}}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);

    // Rail expand button confirms we are in collapsed rail mode
    expect(q.getByRole("button", { name: "Show bot names" })).toBeTruthy();

    const coderBadge = q.getByTestId(`bot-task-badge-${CODER_BOT_ID}`);
    expect(coderBadge.textContent).toBe("2");
    expect(coderBadge.className).toContain("sidebar-bot-task-badge-rail");
    expect(coderBadge.parentElement?.closest("button")).toBeNull();
    expect(q.queryByTestId(`bot-task-badge-${f.boss.id}`)).toBeNull();

    rtl.fireEvent.click(coderBadge);
    const popover = document.body.querySelector(
      '[data-testid="sidebar-active-tasks-popover"]',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(view.container.contains(popover)).toBe(false);
    expect(popover.textContent).toContain("Compile rail bundle");
    expect(popover.textContent).toContain("Verify rail layout");
    expect(selectedBots).toEqual([]);

    const taskBtn = popover.querySelector(
      '[data-testid="active-task-row-tsk_rail0001"]',
    ) as HTMLButtonElement;
    rtl.fireEvent.click(taskBtn);
    expect(openedTaskIds).toEqual([TaskId.parse("tsk_rail0001")]);
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();
    expect(selectedBots).toEqual([]);
  });
});

describe("Sidebar bot avatar task badge end-to-end App + FakeHub integration", () => {
  test("stays in live SSE lockstep with chatbox pill, switches attention color, opens compact popover on click (desktop), and hides at 0", async () => {
    setDesktopViewport(true);
    const now = Date.now();
    const mainConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbe2e001"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: now - 30_000,
      updatedAt: now - 30_000,
    };
    const bossTaskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbe2et01"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Boss audit",
      createdAt: now - 20_000,
      updatedAt: now - 20_000,
    };
    const coderTaskConv1 = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbe2et02"),
      botId: CODER_BOT.id,
      kind: "topic" as const,
      title: "Fix sidebar badge",
      createdAt: now - 15_000,
      updatedAt: now - 15_000,
    };
    const coderTaskConv2 = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbe2et03"),
      botId: CODER_BOT.id,
      kind: "topic" as const,
      title: "Deploy tests",
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };

    const bossTask = makeTask({
      id: TaskId.parse("tsk_sbe2e001"),
      botId: f.boss.id,
      conversationId: bossTaskConv.id,
      title: "Boss audit",
      lastRunId: RunId.parse("run_sbe2e001"),
      updatedAt: now - 5_000,
    });
    const coderTask1 = makeTask({
      id: TaskId.parse("tsk_sbe2e002"),
      botId: CODER_BOT.id,
      conversationId: coderTaskConv1.id,
      title: "Fix sidebar badge",
      lastRunId: RunId.parse("run_sbe2e002"),
      updatedAt: now - 4_000,
    });
    const coderTask2 = makeTask({
      id: TaskId.parse("tsk_sbe2e003"),
      botId: CODER_BOT.id,
      conversationId: coderTaskConv2.id,
      title: "Deploy tests",
      lastRunId: RunId.parse("run_sbe2e003"),
      updatedAt: now - 3_000,
    });

    const initialEvents: NewEvent[] = [
      {
        seq: 1,
        ts: now - 30_000,
        type: "conversation.created",
        data: { conversation: mainConv },
      },
      {
        seq: 2,
        ts: now - 20_000,
        type: "conversation.created",
        data: { conversation: bossTaskConv },
      },
      {
        seq: 3,
        ts: now - 15_000,
        type: "conversation.created",
        data: { conversation: coderTaskConv1 },
      },
      {
        seq: 4,
        ts: now - 10_000,
        type: "conversation.created",
        data: { conversation: coderTaskConv2 },
      },
    ];

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, CODER_BOT, RESEARCH_BOT],
      devices: [f.pc],
      tasks: [],
      now: () => now,
      initialEvents: initialEvents as never,
    });
    hubs.push(hub);

    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [f.boss, CODER_BOT, RESEARCH_BOT] });

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={mainConv.id}
        initialBots={[f.boss, CODER_BOT, RESEARCH_BOT]}
        clock={() => now}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    // 0 running tasks -> no badges on any bot
    expect(q.queryByTestId(`bot-task-badge-${f.boss.id}`)).toBeNull();
    expect(q.queryByTestId(`bot-task-badge-${CODER_BOT.id}`)).toBeNull();
    expect(q.queryByTestId(`bot-task-badge-${RESEARCH_BOT.id}`)).toBeNull();

    // Live SSE emits 1 Boss task and 2 Coder tasks
    hub.emit({ type: "task.updated", data: { task: bossTask } });
    hub.emit({ type: "task.updated", data: { task: coderTask1 } });
    hub.emit({ type: "task.updated", data: { task: coderTask2 } });

    const bossBadge = await until(
      () => q.queryByTestId(`bot-task-badge-${f.boss.id}`),
      "Boss sidebar badge",
    );
    const coderBadge = await until(
      () => q.queryByTestId(`bot-task-badge-${CODER_BOT.id}`),
      "Coder sidebar badge",
    );
    expect(bossBadge.textContent).toBe("1");
    expect(coderBadge.textContent).toBe("2");
    expect(q.queryByTestId(`bot-task-badge-${RESEARCH_BOT.id}`)).toBeNull();

    // Matches chatbox ActiveTasksPill count for Boss
    const pill = await until(
      () => q.queryByTestId("active-tasks-pill"),
      "Boss chatbox pill",
    );
    expect(pill.textContent).toContain("1 task running");

    // Live SSE approval on Coder's second task flips Coder's badge to attention
    const approval: Approval = {
      ...f.approval,
      userId: f.ids.owner,
      conversationId: coderTaskConv2.id,
      runId: RunId.parse("run_sbe2e003"),
      status: "pending",
      createdAt: now - 1_000,
    };
    hub.emit({ type: "approval.requested", data: { approval } });
    await until(
      () =>
        q
          .queryByTestId(`bot-task-badge-${CODER_BOT.id}`)
          ?.getAttribute("data-attention") === "true",
      "Coder badge attention state",
    );
    expect(bossBadge.getAttribute("data-attention")).toBeNull();

    // Clicking Coder's badge closes an already-pinned chatbox pill popover and opens Coder's popover without leaving Boss's chat
    const chatboxPill = q.getByTestId("active-tasks-pill");
    rtl.fireEvent.click(chatboxPill);
    expect(q.queryByTestId("active-tasks-popover-bridge")).not.toBeNull();

    const coderBadgeBtn = q.getByTestId(`bot-task-badge-${CODER_BOT.id}`);
    rtl.fireEvent.pointerDown(coderBadgeBtn);
    rtl.fireEvent.click(coderBadgeBtn);
    const coderPopover = await until(
      () =>
        document.body.querySelector(
          '[data-testid="sidebar-active-tasks-popover"]',
        ) as HTMLElement | null,
      "Coder sidebar tasks popover opened",
    );
    expect(q.queryByTestId("active-tasks-popover-bridge")).toBeNull();
    expect(coderPopover.getAttribute("data-bot-id")).toBe(CODER_BOT.id);
    expect(coderPopover.textContent).toContain("Fix sidebar badge");
    expect(coderPopover.textContent).toContain("Deploy tests");
    expect(coderPopover.textContent).toContain("Needs approval");
    expect(coderPopover.textContent).not.toContain("Boss audit");
    // Still viewing Boss's chat (did NOT jump to the full Tasks bar)
    expect(q.queryByLabelText("Tasks list")).toBeNull();
    expect(q.queryByTestId("active-tasks-pill")).not.toBeNull();

    // Live SSE settles Coder's first task while popover is open -> popover updates live 2 -> 1
    hub.emit({
      type: "task.updated",
      data: {
        task: {
          ...coderTask1,
          state: "settled",
          lastRunStatus: "succeeded",
          updatedAt: now,
        },
      },
    });
    await until(
      () =>
        q.queryByTestId(`bot-task-badge-${CODER_BOT.id}`)?.textContent === "1",
      "Coder badge decremented to 1",
    );
    expect(coderPopover.textContent).toContain("1 active");
    expect(coderPopover.textContent).toContain("Deploy tests");
    expect(coderPopover.textContent).not.toContain("Fix sidebar badge");

    // Clicking the remaining task row inside the popover opens that task in Tasks and closes the popover
    const deployRow = coderPopover.querySelector(
      `[data-testid="active-task-row-${coderTask2.id}"]`,
    ) as HTMLButtonElement;
    rtl.fireEvent.click(deployRow);
    const tasksList = await until(
      () => q.queryByLabelText("Tasks list"),
      "Tasks screen opened from popover task row",
    );
    expect(
      document.body.querySelector(
        '[data-testid="sidebar-active-tasks-popover"]',
      ),
    ).toBeNull();
    expect(tasksList.textContent).toContain("Deploy tests");

    // Live SSE settles Coder's second task -> badge hides at 0 while Boss still shows 1
    hub.emit({
      type: "task.updated",
      data: {
        task: {
          ...coderTask2,
          state: "settled",
          lastRunStatus: "succeeded",
          updatedAt: now + 1,
        },
      },
    });
    await until(
      () => q.queryByTestId(`bot-task-badge-${CODER_BOT.id}`) === null,
      "Coder badge hidden at 0",
    );

    // Boss still shows 1
    expect(q.getByTestId(`bot-task-badge-${f.boss.id}`).textContent).toBe("1");
  });

  test("mobile tap on avatar badge opens compact tasks popover and tapping a row opens that task", async () => {
    setDesktopViewport(false);
    const now = Date.now();
    const coderTaskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbmob001"),
      botId: CODER_BOT.id,
      kind: "topic" as const,
      title: "Mobile background job",
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };
    const coderTask = makeTask({
      id: TaskId.parse("tsk_sbmob001"),
      botId: CODER_BOT.id,
      conversationId: coderTaskConv.id,
      title: "Mobile background job",
      lastRunId: RunId.parse("run_sbmob001"),
      updatedAt: now - 2_000,
    });

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, CODER_BOT],
      devices: [f.pc],
      tasks: [coderTask],
      now: () => now,
      initialEvents: [
        {
          seq: 1,
          ts: now - 10_000,
          type: "conversation.created",
          data: { conversation: coderTaskConv },
        },
        {
          seq: 2,
          ts: now - 2_000,
          type: "task.updated",
          data: { task: coderTask },
        },
      ] as never,
    });
    hubs.push(hub);

    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [f.boss, CODER_BOT] });

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialBots={[f.boss, CODER_BOT]}
        clock={() => now}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    const coderBadge = await until(
      () => q.queryByTestId(`bot-task-badge-${CODER_BOT.id}`),
      "Mobile Coder badge",
    );
    expect(coderBadge.textContent).toBe("1");

    rtl.fireEvent.click(coderBadge);
    const mobilePopover = await until(
      () =>
        document.body.querySelector(
          '[data-testid="sidebar-active-tasks-popover"]',
        ) as HTMLElement | null,
      "Mobile sidebar tasks popover",
    );
    // Stays on Chats list (does NOT immediately jump to the full Tasks tab)
    expect(q.queryByLabelText("Tasks list")).toBeNull();
    expect(mobilePopover.textContent).toContain("Mobile background job");

    const rowBtn = mobilePopover.querySelector(
      `[data-testid="active-task-row-${coderTask.id}"]`,
    ) as HTMLButtonElement;
    rtl.fireEvent.click(rowBtn);
    await until(
      () =>
        q.queryByRole("heading", { name: "Mobile background job" }) !== null &&
        document.body.querySelector(
          '[data-testid="sidebar-active-tasks-popover"]',
        ) === null,
      "Mobile task opened and popover dismissed",
    );
  });

  test("enforces multi-user isolation: non-owner member never sees owner sidebar task badges", async () => {
    setDesktopViewport(true);
    const now = Date.now();
    const sharedBot: Bot = {
      ...f.boss,
      visibility: "shared",
    };
    const ownerTask = makeTask({
      id: TaskId.parse("tsk_sbiso001"),
      userId: f.ids.owner,
      botId: sharedBot.id,
      conversationId: ConversationId.parse("cnv_sbiso001"),
    });
    const memberConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_sbisom01"),
      botId: sharedBot.id,
      userId: f.ids.member,
      kind: "main" as const,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      user: f.member,
      bots: [sharedBot],
      tasks: [ownerTask],
      now: () => now,
      initialEvents: [
        {
          seq: 1,
          ts: now - 5_000,
          type: "conversation.created",
          data: { conversation: memberConv },
        },
        {
          seq: 2,
          ts: now - 2_000,
          type: "task.updated",
          data: { task: ownerTask },
        },
      ] as never,
    });
    hubs.push(hub);

    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [sharedBot] });

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={memberConv.id}
        initialBots={[sharedBot]}
        clock={() => now}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");
    await until(() => q.queryByLabelText("Message"), "member chat composer");

    expect(q.queryByTestId(`bot-task-badge-${sharedBot.id}`)).toBeNull();
  });
});
