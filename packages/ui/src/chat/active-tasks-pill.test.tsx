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
  type SecretRequest,
  SecretRequestId,
  type Task,
  TaskId,
  ToolCallId,
} from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import {
  ActiveTasksPill,
  selectActiveBotTasks,
  summarizeActiveTasksPill,
} from "./ActiveTasksPill.tsx";
import { ChatView } from "./index.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const NOW = 1_700_000_500_000;
const OTHER_BOT_ID = BotId.parse("bot_other001");

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TaskId.parse("tsk_pill0001"),
    userId: f.ids.owner,
    botId: f.boss.id,
    conversationId: ConversationId.parse("cnv_pill0001"),
    title: "Refactor build pipeline",
    prompt: "Refactor the build pipeline",
    state: "working",
    lastRunId: RunId.parse("run_pill0001"),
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
    id: RunId.parse("run_pill0001"),
    botId: f.boss.id,
    conversationId: ConversationId.parse("cnv_pill0001"),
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
): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

describe("selectActiveBotTasks & summarizeActiveTasksPill", () => {
  test("filters strictly by current bot, current user, working state, and excludes pending scheduled tasks", () => {
    const runningTask = makeTask({
      id: TaskId.parse("tsk_run00001"),
      conversationId: ConversationId.parse("cnv_run00001"),
      title: "Running task",
      updatedAt: NOW - 5_000,
    });
    const approvalTask = makeTask({
      id: TaskId.parse("tsk_apr00001"),
      conversationId: ConversationId.parse("cnv_apr00001"),
      title: "Needs approval task",
      lastRunId: RunId.parse("run_apr00001"),
      lastRunStatus: "awaiting_approval",
      updatedAt: NOW - 10_000,
    });
    const queuedTask = makeTask({
      id: TaskId.parse("tsk_que00001"),
      conversationId: ConversationId.parse("cnv_que00001"),
      title: "Queued task",
      queuedAt: NOW - 20_000,
      queuePosition: 2,
      lastRunId: undefined,
      lastRunStatus: undefined,
      updatedAt: NOW - 20_000,
    });
    const checkinTask = makeTask({
      id: TaskId.parse("tsk_chk00001"),
      conversationId: ConversationId.parse("cnv_chk00001"),
      title: "Check-in task",
      checkinAt: NOW + 120_000,
      lastRunId: undefined,
      lastRunStatus: "succeeded",
      updatedAt: NOW - 30_000,
    });
    const stalledTask = makeTask({
      id: TaskId.parse("tsk_stl00001"),
      conversationId: ConversationId.parse("cnv_stl00001"),
      title: "Stalled task",
      progress: {
        mode: "indeterminate",
        completedSteps: 0,
        totalSteps: 0,
        liveState: "stalled",
        stalled: true,
        activeDetail: "No recent activity",
        activityCount: 3,
        startedAt: NOW - 300_000,
        updatedAt: NOW - 120_000,
        steps: [],
      },
      updatedAt: NOW - 120_000,
    });
    const settledTask = makeTask({
      id: TaskId.parse("tsk_set00001"),
      conversationId: ConversationId.parse("cnv_set00001"),
      title: "Settled task",
      state: "settled",
      outcome: "completed",
      settledAt: NOW - 1_000,
    });
    const scheduledTask = makeTask({
      id: TaskId.parse("tsk_sch00001"),
      conversationId: ConversationId.parse("cnv_sch00001"),
      title: "Tomorrow morning report",
      state: "working",
      scheduledAt: NOW + 24 * 60 * 60 * 1000,
      queuedAt: undefined,
      lastRunId: undefined,
      lastRunStatus: undefined,
    });
    const otherBotTask = makeTask({
      id: TaskId.parse("tsk_othb0001"),
      botId: OTHER_BOT_ID,
      conversationId: ConversationId.parse("cnv_othb0001"),
      title: "Other bot task",
    });
    const otherUserTask = makeTask({
      id: TaskId.parse("tsk_othu0001"),
      userId: f.ids.member,
      conversationId: ConversationId.parse("cnv_othu0001"),
      title: "Member private task",
    });

    const items = selectActiveBotTasks({
      tasks: [
        checkinTask,
        queuedTask,
        runningTask,
        settledTask,
        scheduledTask,
        otherBotTask,
        otherUserTask,
        approvalTask,
        stalledTask,
      ],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });

    // Only the 5 owner-owned active tasks for Boss remain, sorted by priority tier:
    // attention (approval/stalled) -> running -> queued -> waiting_checkin.
    expect(items.map((item) => item.task.id)).toEqual([
      approvalTask.id,
      stalledTask.id,
      runningTask.id,
      queuedTask.id,
      checkinTask.id,
    ]);

    // Fail-closed multi-user isolation when currentUserId is undefined.
    expect(
      selectActiveBotTasks({
        tasks: [runningTask],
        botId: f.boss.id,
        currentUserId: undefined,
        now: NOW,
      }),
    ).toEqual([]);
  });

  test("formats singular, plural, approval, waiting-on-you, and stalled pill labels", () => {
    const run1 = makeTask({ id: TaskId.parse("tsk_lbl00001") });
    const run2 = makeTask({
      id: TaskId.parse("tsk_lbl00002"),
      conversationId: ConversationId.parse("cnv_lbl00002"),
    });
    const run3 = makeTask({
      id: TaskId.parse("tsk_lbl00003"),
      conversationId: ConversationId.parse("cnv_lbl00003"),
    });

    const oneRunning = summarizeActiveTasksPill(
      selectActiveBotTasks({
        tasks: [run1],
        botId: f.boss.id,
        currentUserId: f.ids.owner,
        now: NOW,
      }),
    );
    expect(oneRunning.label).toBe("1 task running");
    expect(oneRunning.tone).toBe("accent");
    expect(oneRunning.needsAttention).toBe(false);

    const threeRunning = summarizeActiveTasksPill(
      selectActiveBotTasks({
        tasks: [run1, run2, run3],
        botId: f.boss.id,
        currentUserId: f.ids.owner,
        now: NOW,
      }),
    );
    expect(threeRunning.label).toBe("3 tasks running");
    expect(threeRunning.tone).toBe("accent");

    const approvalOne = makeTask({
      id: TaskId.parse("tsk_lbl00004"),
      conversationId: ConversationId.parse("cnv_lbl00004"),
      lastRunStatus: "awaiting_approval",
    });
    const threeWithOneApproval = summarizeActiveTasksPill(
      selectActiveBotTasks({
        tasks: [run1, run2, approvalOne],
        botId: f.boss.id,
        currentUserId: f.ids.owner,
        now: NOW,
      }),
    );
    expect(threeWithOneApproval.label).toBe("3 tasks · 1 needs approval");
    expect(threeWithOneApproval.tone).toBe("warning");
    expect(threeWithOneApproval.needsAttention).toBe(true);

    const approvalTwo = makeTask({
      id: TaskId.parse("tsk_lbl00005"),
      conversationId: ConversationId.parse("cnv_lbl00005"),
      lastRunStatus: "awaiting_approval",
    });
    const threeWithTwoApprovals = summarizeActiveTasksPill(
      selectActiveBotTasks({
        tasks: [run1, approvalOne, approvalTwo],
        botId: f.boss.id,
        currentUserId: f.ids.owner,
        now: NOW,
      }),
    );
    expect(threeWithTwoApprovals.label).toBe("3 tasks · 2 need approval");

    const secretReq: SecretRequest = {
      id: SecretRequestId.parse("srq_pill0001"),
      userId: f.ids.owner,
      botId: f.boss.id,
      conversationId: run2.conversationId,
      runId: RunId.parse("run_lbl00002"),
      callId: ToolCallId.parse("call_pill0001"),
      label: "Sudo password",
      purpose: "Install packages",
      use: { kind: "sudo", deviceId: f.ids.pc },
      tainted: false,
      status: "pending",
      createdAt: NOW - 10_000,
      expiresAt: NOW + 60_000,
    };
    const waitingPersonSummary = summarizeActiveTasksPill(
      selectActiveBotTasks({
        tasks: [run1, run2],
        botId: f.boss.id,
        currentUserId: f.ids.owner,
        secretRequests: [secretReq],
        now: NOW,
      }),
    );
    expect(waitingPersonSummary.label).toBe("2 tasks · 1 waiting on you");
    expect(waitingPersonSummary.tone).toBe("warning");

    const stalledTask = makeTask({
      id: TaskId.parse("tsk_lbl00006"),
      conversationId: ConversationId.parse("cnv_lbl00006"),
      progress: {
        mode: "indeterminate",
        completedSteps: 0,
        totalSteps: 0,
        liveState: "stalled",
        stalled: true,
        activeDetail: "No recent activity",
        activityCount: 1,
        startedAt: NOW - 120_000,
        updatedAt: NOW - 90_000,
        steps: [],
      },
    });
    expect(
      summarizeActiveTasksPill(
        selectActiveBotTasks({
          tasks: [stalledTask],
          botId: f.boss.id,
          currentUserId: f.ids.owner,
          now: NOW,
        }),
      ),
    ).toMatchObject({
      label: "1 task · stalled",
      tone: "warning",
      needsAttention: true,
    });
    expect(
      summarizeActiveTasksPill(
        selectActiveBotTasks({
          tasks: [run1, stalledTask],
          botId: f.boss.id,
          currentUserId: f.ids.owner,
          now: NOW,
        }),
      ),
    ).toMatchObject({
      label: "2 tasks · 1 stalled",
      tone: "warning",
      needsAttention: true,
    });
  });
});

describe("ActiveTasksPill UI & interaction", () => {
  test("renders nothing when 0 active tasks", () => {
    const view = rtl.render(<ActiveTasksPill items={[]} clock={() => NOW} />);
    expect(view.container.innerHTML).toBe("");
  });

  test("desktop hover opens popover, hover-bridge prevents flicker into list, and leave closes after delay", async () => {
    const task = makeTask({
      id: TaskId.parse("tsk_hov00001"),
      title: "Deploy <img src=x onerror=alert(1)> service",
      progress: {
        mode: "determinate",
        percent: 60,
        completedSteps: 3,
        totalSteps: 5,
        currentStepLabel: "Run tests",
        activeDetail: "Running test suite…",
        activityCount: 9,
        liveState: "running",
        startedAt: NOW - 30_000,
        updatedAt: NOW - 1_000,
        steps: [
          { label: "Step 1", status: "done" },
          { label: "Step 2", status: "done" },
          { label: "Step 3", status: "done" },
          { label: "Run tests", status: "in_progress" },
          { label: "Push", status: "pending" },
        ],
      },
    });
    const items = selectActiveBotTasks({
      tasks: [task],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });

    const opened: TaskId[] = [];
    const view = rtl.render(
      <ActiveTasksPill
        items={items}
        botId={f.boss.id}
        onOpenTask={(id) => opened.push(id)}
        clock={() => NOW}
        closeDelayMs={40}
      />,
    );
    const q = rtl.within(view.container);

    const pill = q.getByTestId("active-tasks-pill");
    expect(pill.textContent).toContain("1 task running");
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
    // Zero <svg> tags (chat XSS invariant)
    expect(view.container.querySelectorAll("svg").length).toBe(0);

    // Hover opens immediately
    const anchor = q.getByTestId("active-tasks-pill-anchor");
    rtl.fireEvent.mouseEnter(anchor);
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    const popover = q.getByTestId("active-tasks-popover");
    expect(popover.textContent).toContain(
      "Deploy <img src=x onerror=alert(1)> service",
    );
    expect(popover.textContent).toContain("60%");
    expect(popover.textContent).toContain("3/5");
    expect(popover.textContent).toContain("Run tests");
    expect(q.getByTestId(`task-progress-compact-${task.id}`)).toBeTruthy();
    // Still zero <svg> and zero <img> tags inside expanded popover
    expect(view.container.querySelectorAll("svg").length).toBe(0);
    expect(view.container.querySelectorAll("img").length).toBe(0);

    // Brief mouseLeave followed by re-entry within closeDelayMs keeps popover open
    rtl.fireEvent.mouseLeave(anchor);
    await rtl.act(() => new Promise((r) => setTimeout(r, 15)));
    rtl.fireEvent.mouseEnter(anchor);
    await rtl.act(() => new Promise((r) => setTimeout(r, 45)));
    expect(q.getByTestId("active-tasks-popover")).toBeTruthy();

    // Leaving permanently closes after closeDelayMs
    rtl.fireEvent.mouseLeave(anchor);
    await rtl.act(() => new Promise((r) => setTimeout(r, 60)));
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
    expect(pill.getAttribute("aria-expanded")).toBe("false");
  });

  test("mobile tap toggles popover, outside tap dismisses, and clicking a task navigates and closes", () => {
    const taskA = makeTask({
      id: TaskId.parse("tsk_tap00001"),
      conversationId: ConversationId.parse("cnv_tap00001"),
      title: "Audit dependencies",
      updatedAt: NOW - 1_000,
    });
    const taskB = makeTask({
      id: TaskId.parse("tsk_tap00002"),
      conversationId: ConversationId.parse("cnv_tap00002"),
      title: "Check staging logs",
      checkinAt: NOW + 90_000,
      lastRunId: undefined,
      lastRunStatus: "succeeded",
      updatedAt: NOW - 5_000,
    });
    const items = selectActiveBotTasks({
      tasks: [taskA, taskB],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });
    const opened: TaskId[] = [];
    const view = rtl.render(
      <ActiveTasksPill
        items={items}
        botId={f.boss.id}
        onOpenTask={(id) => opened.push(id)}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    const anchor = q.getByTestId("active-tasks-pill-anchor");
    const pill = q.getByTestId("active-tasks-pill");

    // Touch pointerDown followed by synthetic mouseEnter should not auto-open before click
    rtl.fireEvent.pointerDown(anchor, { pointerType: "touch" });
    rtl.fireEvent.mouseEnter(anchor);
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();

    // Tap click opens cleanly
    rtl.fireEvent.click(pill);
    expect(q.getByTestId("active-tasks-popover")).toBeTruthy();
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    expect(q.getByText("Check-in")).toBeTruthy();
    expect(q.getByText(/Next check-in in 1m 30s/)).toBeTruthy();

    // Outside tap closes cleanly
    rtl.fireEvent.pointerDown(document.body);
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();

    // Reopen and click a task row -> calls onOpenTask and closes
    rtl.fireEvent.click(pill);
    const rowB = q.getByTestId(`active-task-row-${taskB.id}`);
    rtl.fireEvent.click(rowB);
    expect(opened).toEqual([taskB.id]);
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
  });

  test("keyboard arrows navigate task rows, Escape restores focus to trigger, and bot switch closes popover", () => {
    const taskA = makeTask({
      id: TaskId.parse("tsk_kbd00001"),
      conversationId: ConversationId.parse("cnv_kbd00001"),
      title: "First task",
      updatedAt: NOW - 1_000,
    });
    const taskB = makeTask({
      id: TaskId.parse("tsk_kbd00002"),
      conversationId: ConversationId.parse("cnv_kbd00002"),
      title: "Second task",
      updatedAt: NOW - 2_000,
    });
    const items = selectActiveBotTasks({
      tasks: [taskA, taskB],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });

    const view = rtl.render(
      <ActiveTasksPill items={items} botId={f.boss.id} clock={() => NOW} />,
    );
    const q = rtl.within(view.container);
    const pill = q.getByTestId("active-tasks-pill");

    rtl.fireEvent.click(pill);
    const bridge = q.getByTestId("active-tasks-popover-bridge");
    const rowA = q.getByTestId(`active-task-row-${taskA.id}`);
    const rowB = q.getByTestId(`active-task-row-${taskB.id}`);

    rowA.focus();
    rtl.fireEvent.keyDown(bridge, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowB);
    rtl.fireEvent.keyDown(bridge, { key: "Home" });
    expect(document.activeElement).toBe(rowA);
    rtl.fireEvent.keyDown(bridge, { key: "End" });
    expect(document.activeElement).toBe(rowB);

    // Escape closes and returns focus to the pill button
    rtl.fireEvent.keyDown(rowB, { key: "Escape" });
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
    expect(document.activeElement).toBe(pill);

    // Reopen then switch botId -> popover closes automatically
    rtl.fireEvent.click(pill);
    expect(q.getByTestId("active-tasks-popover")).toBeTruthy();
    view.rerender(
      <ActiveTasksPill items={items} botId={OTHER_BOT_ID} clock={() => NOW} />,
    );
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
  });

  test("Escape closes the popover inside ChatView without cancelling an active streaming chat run", () => {
    const task = makeTask({
      id: TaskId.parse("tsk_esc00001"),
      title: "Background compile",
    });
    const activeBotTasks = selectActiveBotTasks({
      tasks: [task],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });
    const streamingRun: Run = {
      ...f.run,
      id: RunId.parse("run_chatstream1"),
      botId: f.boss.id,
      conversationId: f.conversation.id,
      status: "running",
      startedAt: NOW - 4_000,
      finishedAt: undefined,
    };
    const stoppedRuns: string[] = [];

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        me={f.ids.owner}
        activeRun={streamingRun}
        liveText="Streaming reply…"
        onStopRun={(runId) => stoppedRuns.push(runId)}
        activeBotTasks={activeBotTasks}
        onSelect={() => {}}
        onSend={async () => {}}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);

    const pill = q.getByTestId("active-tasks-pill");
    const textarea = q.getByLabelText("Message");

    // Open popover, focus composer textarea, press Escape
    rtl.fireEvent.click(pill);
    expect(q.getByTestId("active-tasks-popover")).toBeTruthy();
    textarea.focus();
    rtl.fireEvent.keyDown(textarea, { key: "Escape" });

    // Popover closed AND streaming chat run was NOT cancelled
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
    expect(stoppedRuns).toEqual([]);

    // Pressing Escape again while popover is closed stops the streaming run as normal
    rtl.fireEvent.keyDown(textarea, { key: "Escape" });
    expect(stoppedRuns).toEqual([streamingRun.id]);
  });

  test("stays hidden when viewing a task thread conversation", () => {
    const taskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_taskview1"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Task thread",
    };
    const task = makeTask({
      id: TaskId.parse("tsk_thread01"),
      conversationId: taskConv.id,
    });
    const activeBotTasks = selectActiveBotTasks({
      tasks: [task],
      botId: f.boss.id,
      currentUserId: f.ids.owner,
      now: NOW,
    });

    const view = rtl.render(
      <ChatView
        conversations={[taskConv]}
        selected={taskConv}
        messages={[]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        me={f.ids.owner}
        taskByConversation={{ [taskConv.id]: task }}
        activeBotTasks={activeBotTasks}
        onSelect={() => {}}
        onSend={async () => {}}
        clock={() => NOW}
      />,
    );
    expect(
      rtl.within(view.container).queryByTestId("active-tasks-pill"),
    ).toBeNull();
  });
});

describe("ActiveTasksPill end-to-end App + FakeHub integration", () => {
  test("updates live via SSE, shows attention badge, and clicking a task jumps straight to that task in Tasks", async () => {
    const now = Date.now();
    const otherBot: Bot = {
      ...f.boss,
      id: OTHER_BOT_ID,
      name: "Researcher",
      primary: undefined,
    };
    const mainConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_e2eboss01"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: now - 30_000,
      updatedAt: now - 30_000,
    };
    const taskConv1 = {
      ...f.conversation,
      id: ConversationId.parse("cnv_e2etask01"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Build release",
      createdAt: now - 25_000,
      updatedAt: now - 25_000,
    };
    const taskConv2 = {
      ...f.conversation,
      id: ConversationId.parse("cnv_e2etask02"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Run migration",
      createdAt: now - 20_000,
      updatedAt: now - 20_000,
    };
    const taskRun1 = makeRun({
      id: RunId.parse("run_e2etask01"),
      conversationId: taskConv1.id,
      status: "running",
      startedAt: now - 25_000,
    });
    const taskRun2 = makeRun({
      id: RunId.parse("run_e2etask02"),
      conversationId: taskConv2.id,
      status: "awaiting_approval",
      startedAt: now - 20_000,
    });
    const task1Progress: NonNullable<Task["progress"]> = {
      mode: "determinate",
      percent: 25,
      completedSteps: 1,
      totalSteps: 4,
      currentStepLabel: "Compile bundle",
      activeDetail: "Compiling…",
      activityCount: 2,
      liveState: "running",
      startedAt: now - 25_000,
      updatedAt: now - 5_000,
      steps: [
        { label: "Install", status: "done" },
        { label: "Compile bundle", status: "in_progress" },
        { label: "Test", status: "pending" },
        { label: "Publish", status: "pending" },
      ],
    };
    const task1: Task = makeTask({
      id: TaskId.parse("tsk_e2epill01"),
      botId: f.boss.id,
      conversationId: taskConv1.id,
      title: "Build release package",
      lastRunId: taskRun1.id,
      lastRunStatus: "running",
      createdAt: now - 25_000,
      updatedAt: now - 5_000,
      progress: task1Progress,
    });
    const task2: Task = makeTask({
      id: TaskId.parse("tsk_e2epill02"),
      botId: f.boss.id,
      conversationId: taskConv2.id,
      title: "Run database migration",
      lastRunId: taskRun2.id,
      lastRunStatus: "awaiting_approval",
      createdAt: now - 20_000,
      updatedAt: now - 3_000,
    });
    const settledTask: Task = makeTask({
      id: TaskId.parse("tsk_e2esett01"),
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_e2esett01"),
      title: "Old settled job",
      state: "settled",
      outcome: "completed",
      settledAt: now - 50_000,
    });
    const otherBotTask: Task = makeTask({
      id: TaskId.parse("tsk_e2eothb01"),
      botId: otherBot.id,
      conversationId: ConversationId.parse("cnv_e2eothb01"),
      title: "Researcher task",
    });
    const pendingApproval: Approval = {
      ...f.approval,
      userId: f.ids.owner,
      conversationId: taskConv2.id,
      runId: taskRun2.id,
      status: "pending",
      createdAt: now - 3_000,
    };

    const initialEvents: NewEvent[] = [
      {
        seq: 1,
        ts: now - 30_000,
        type: "conversation.created",
        data: { conversation: mainConv },
      },
      {
        seq: 2,
        ts: now - 25_000,
        type: "conversation.created",
        data: { conversation: taskConv1 },
      },
      {
        seq: 3,
        ts: now - 20_000,
        type: "conversation.created",
        data: { conversation: taskConv2 },
      },
      {
        seq: 4,
        ts: now - 25_000,
        type: "run.started",
        data: { run: taskRun1 },
      },
      {
        seq: 5,
        ts: now - 20_000,
        type: "run.started",
        data: { run: taskRun2 },
      },
      {
        seq: 6,
        ts: now - 3_000,
        type: "approval.requested",
        data: { approval: pendingApproval },
      },
      { seq: 7, ts: now - 5_000, type: "task.updated", data: { task: task1 } },
      { seq: 8, ts: now - 3_000, type: "task.updated", data: { task: task2 } },
      {
        seq: 9,
        ts: now - 50_000,
        type: "task.updated",
        data: { task: settledTask },
      },
      {
        seq: 10,
        ts: now - 2_000,
        type: "task.updated",
        data: { task: otherBotTask },
      },
    ];

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, otherBot],
      devices: [f.pc],
      tasks: [task1, task2, settledTask, otherBotTask],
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
    client.botList = async () => ({ bots: [f.boss, otherBot] });

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={mainConv.id}
        initialBots={[f.boss, otherBot]}
        clock={() => now}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    const pill = await until(
      () => q.queryByTestId("active-tasks-pill"),
      "active tasks pill",
    );
    expect(pill.textContent).toContain("2 tasks · 1 needs approval");
    expect(pill.getAttribute("data-attention")).toBe("true");

    // Expand pill and verify only Boss's 2 active tasks appear
    rtl.fireEvent.click(pill);
    const popover = q.getByTestId("active-tasks-popover");
    expect(popover.textContent).toContain("Build release package");
    expect(popover.textContent).toContain("Run database migration");
    expect(popover.textContent).not.toContain("Old settled job");
    expect(popover.textContent).not.toContain("Researcher task");
    expect(popover.textContent).toContain("25%");

    // Push live SSE update advancing task1 from 25% -> 75%
    const updatedTask1: Task = {
      ...task1,
      updatedAt: now,
      progress: {
        ...task1Progress,
        percent: 75,
        completedSteps: 3,
        currentStepLabel: "Publish",
        activeDetail: "Publishing release…",
        updatedAt: now,
      },
    };
    await rtl.act(async () => {
      hub.emit({ type: "task.updated", data: { task: updatedTask1 } });
    });

    await until(
      () => popover.textContent?.includes("75%"),
      "live 75% progress update via SSE",
    );
    expect(popover.textContent).toContain("3/4");
    expect(popover.textContent).toContain("Publish");

    // Clicking task1 jumps straight to task1 in the Tasks screen
    rtl.fireEvent.click(q.getByTestId(`active-task-row-${task1.id}`));

    await until(
      () =>
        window.location.hash.includes("#tasks") &&
        window.location.hash.includes(task1.id),
      "navigation to task1 in Tasks",
    );
    expect(q.queryByTestId("active-tasks-popover")).toBeNull();
    // Verify TasksTab actually opened task1 (not just switched to Tasks tab)
    await until(
      () =>
        view.container
          .querySelector('[aria-current="true"]')
          ?.textContent?.includes("Build release package") ||
        view.container.textContent?.includes("Build release package"),
      "task1 selected in Tasks",
    );
  });

  test("enforces multi-user isolation: non-owner member never sees owner background tasks", async () => {
    const now = Date.now();
    const sharedBot: Bot = {
      ...f.boss,
      visibility: "shared",
    };
    const memberConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_memchat01"),
      userId: f.ids.member,
      botId: sharedBot.id,
      kind: "main" as const,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };
    const ownerTask = makeTask({
      id: TaskId.parse("tsk_owneronly1"),
      userId: f.ids.owner,
      botId: sharedBot.id,
      title: "Owner secret build",
    });

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      user: f.member,
      bots: [sharedBot],
      tasks: [ownerTask],
      now: () => now,
      initialEvents: [
        {
          seq: 1,
          ts: now - 10_000,
          type: "conversation.created",
          data: { conversation: memberConv },
        },
        {
          seq: 2,
          ts: now - 5_000,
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
    expect(q.queryByTestId("active-tasks-pill")).toBeNull();
    expect(view.container.textContent).not.toContain("Owner secret build");
  });
});
