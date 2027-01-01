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
  type BotActiveTaskBadge,
  botTaskBadgeLabel,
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
    ).toBe("1 running task for Coder — open task list");
    expect(
      botTaskBadgeLabel("Coder", { count: 3, needsAttention: false }),
    ).toBe("3 running tasks for Coder — open task list");
    expect(botTaskBadgeLabel("Coder", { count: 2, needsAttention: true })).toBe(
      "2 running tasks for Coder (needs attention) — open task list",
    );
  });
});

describe("Sidebar bot avatar task badge UI & accessibility", () => {
  test("shows badges only for bots with >= 1 active task, avoids nested buttons, stops propagation, and supports double-digit/capped counts", () => {
    const selectedBots: string[] = [];
    const openedTasks: Array<{
      botId: string;
      topTaskId?: string | undefined;
    }> = [];
    const badges: Record<string, BotActiveTaskBadge> = {
      [f.boss.id]: {
        count: 2,
        needsAttention: false,
        topTaskId: TaskId.parse("tsk_bosstop1"),
      },
      [CODER_BOT_ID]: {
        count: 120,
        needsAttention: true,
        topTaskId: TaskId.parse("tsk_codrtop1"),
      },
    };

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[]}
        bots={[f.boss, CODER_BOT, RESEARCH_BOT]}
        activeBotId={f.boss.id}
        me={f.ids.owner}
        botTaskBadges={badges}
        onSelectBot={(id) => selectedBots.push(id)}
        onOpenBotTasks={(botId, topTaskId) =>
          openedTasks.push({ botId, topTaskId })
        }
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
    expect(bossBadge.getAttribute("data-attention")).toBeNull();
    expect(bossBadge.getAttribute("aria-label")).toBe(
      "2 running tasks for Boss — open task list",
    );

    expect(coderBadge.textContent).toBe("99+");
    expect(coderBadge.className).toContain("bg-warning");
    expect(coderBadge.getAttribute("data-attention")).toBe("true");
    expect(coderBadge.getAttribute("aria-label")).toBe(
      "120 running tasks for Coder (needs attention) — open task list",
    );

    // Never nested button-inside-button
    const bossRow = view.container.querySelector(
      `[data-bot-row="${f.boss.id}"]`,
    ) as HTMLElement;
    const bossRowBtn = bossRow.querySelector("button") as HTMLButtonElement;
    expect(bossRowBtn).not.toBe(bossBadge);
    expect(bossRowBtn.contains(bossBadge)).toBe(false);
    expect(bossBadge.parentElement?.closest("button")).toBeNull();

    // Clicking the badge opens task list and does NOT select the bot's chat
    rtl.fireEvent.click(coderBadge);
    expect(openedTasks).toEqual([
      { botId: CODER_BOT_ID, topTaskId: TaskId.parse("tsk_codrtop1") },
    ]);
    expect(selectedBots).toEqual([]);

    // Clicking the bot row itself still selects the bot normally
    rtl.fireEvent.click(bossRowBtn);
    expect(selectedBots).toEqual([f.boss.id]);
  });

  test("renders top-left badge in collapsed desktop icon rail mode without triggering bot selection", () => {
    setDesktopViewport(true);
    const selectedBots: string[] = [];
    const openedTasks: Array<{
      botId: string;
      topTaskId?: string | undefined;
    }> = [];

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[]}
        bots={[f.boss, CODER_BOT]}
        activeBotId={f.boss.id}
        initialBotsWidth={BOTS_COLUMN.rail}
        botTaskBadges={{
          [CODER_BOT_ID]: {
            count: 4,
            needsAttention: false,
            topTaskId: TaskId.parse("tsk_rail0001"),
          },
        }}
        onSelectBot={(id) => selectedBots.push(id)}
        onOpenBotTasks={(botId, topTaskId) =>
          openedTasks.push({ botId, topTaskId })
        }
        onSelect={() => {}}
        onSend={async () => {}}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);

    // Rail expand button confirms we are in collapsed rail mode
    expect(q.getByRole("button", { name: "Show bot names" })).toBeTruthy();

    const coderBadge = q.getByTestId(`bot-task-badge-${CODER_BOT_ID}`);
    expect(coderBadge.textContent).toBe("4");
    expect(coderBadge.className).toContain("sidebar-bot-task-badge-rail");
    expect(coderBadge.parentElement?.closest("button")).toBeNull();
    expect(q.queryByTestId(`bot-task-badge-${f.boss.id}`)).toBeNull();

    rtl.fireEvent.click(coderBadge);
    expect(openedTasks).toEqual([
      { botId: CODER_BOT_ID, topTaskId: TaskId.parse("tsk_rail0001") },
    ]);
    expect(selectedBots).toEqual([]);
  });
});

describe("Sidebar bot avatar task badge end-to-end App + FakeHub integration", () => {
  test("stays in live SSE lockstep with chatbox pill, switches attention color, opens task list on click (desktop), and hides at 0", async () => {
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

    // Click Coder's badge -> opens Tasks list with Coder's top task ready
    rtl.fireEvent.click(q.getByTestId(`bot-task-badge-${CODER_BOT.id}`));
    const tasksList = await until(
      () => q.queryByLabelText("Tasks list"),
      "Tasks list opened",
    );
    expect(tasksList.textContent).toContain("Working (3)");
    expect(tasksList.textContent).toContain("Deploy tests");

    // Live SSE settles both Coder tasks -> count drops 2 -> 1 -> hidden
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

  test("mobile tap on avatar badge opens the Tasks list directly (not single-task detail)", async () => {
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
    const tasksList = await until(
      () => q.queryByLabelText("Tasks list"),
      "Mobile Tasks list",
    );
    // On mobile, Tasks list must be visible (not hidden by detailOpen)
    expect(tasksList.className).not.toContain("hidden");
    expect(tasksList.textContent).toContain("Mobile background job");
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
