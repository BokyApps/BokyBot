import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Approval,
  type Bot,
  BotId,
  ConversationId,
  RunId,
  type Task,
  TaskId,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import { FlowCards } from "../chat/FlowCards.tsx";
import {
  deriveDisplayTaskProgress,
  TaskProgressBar,
} from "./TaskProgressBar.tsx";
import { TasksPanel } from "./TasksPanel.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
});

const OWNER = UserId.parse("usr_owner001");
const BOT_ID = BotId.parse("bot_coder001");
const NOW = 1_700_000_120_000;

const BOT: Bot = {
  id: BOT_ID,
  userId: OWNER,
  name: "Coder",
  avatar: "pixel:coder",
  instructions: "Write code",
  tools: ["todo", "shell"],
  skills: [],
  allowedDevices: [],
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: NOW - 1_000_000,
  updatedAt: NOW - 1_000_000,
};

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TaskId.parse("tsk_prog0001"),
    userId: OWNER,
    botId: BOT_ID,
    conversationId: ConversationId.parse("cnv_taskprog01"),
    title: "Build task progress bars",
    prompt: "Implement granular progress bars",
    state: "working",
    lastRunId: RunId.parse("run_prog0001"),
    lastRunStatus: "running",
    createdBy: { kind: "user" },
    createdAt: NOW - 65_000,
    updatedAt: NOW - 3_000,
    ...overrides,
  };
}

describe("TaskProgressBar UI & states", () => {
  test("renders determinate running state with GPU clip-path fill, notches, percent, step count, and collapsible steps", () => {
    const task = makeTask({
      progress: {
        mode: "determinate",
        percent: 42,
        completedSteps: 2,
        totalSteps: 5,
        currentStepLabel: "Build UI components",
        activeDetail: "Editing files…",
        activityCount: 7,
        liveState: "running",
        startedAt: NOW - 45_000,
        updatedAt: NOW - 1_000,
        steps: [
          { label: "Inspect codebase", status: "done" },
          { label: "Build backend engine", status: "done" },
          { label: "Build UI components", status: "in_progress" },
          { label: "Write tests", status: "pending" },
          { label: "Merge to main", status: "pending" },
        ],
      },
    });

    const view = rtl.render(
      <TaskProgressBar task={task} variant="detailed" clock={() => NOW} />,
    );
    const q = rtl.within(view.container);

    const bar = q.getByRole("progressbar", {
      name: "Progress for Build task progress bars",
    });
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(bar.getAttribute("aria-valuetext")).toContain("42%");
    expect(bar.getAttribute("aria-valuetext")).toContain("2 of 5 steps");

    expect(q.getByText("42%")).toBeTruthy();
    expect(q.getByText("2/5")).toBeTruthy();
    expect(q.getByText("Build UI components")).toBeTruthy();
    expect(q.getByText("Editing files…")).toBeTruthy();
    expect(q.getByText("0:45")).toBeTruthy();

    const fill = q.getByTestId("task-progress-detail-fill");
    expect(fill.style.clipPath).toContain("inset(0 58% 0 0");
    expect(
      view.container.querySelector(".update-progress-sheen-active"),
    ).toBeTruthy();

    // 5 steps -> 4 internal segment notches
    const notches = bar.querySelectorAll('span[aria-hidden="true"]');
    expect(notches.length).toBe(4);

    // Collapsible steps preview toggles cleanly with aria-expanded & aria-current
    const toggle = q.getByRole("button", { name: /Show steps \(2\/5\)/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    rtl.fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = q.getByRole("list", { name: "Task steps" });
    expect(list.textContent).toContain("Inspect codebase");
    expect(list.textContent).toContain("Merge to main");
    const activeItem = list.querySelector('[aria-current="step"]');
    expect(activeItem?.textContent).toContain("Build UI components");
  });

  test("renders indeterminate mode with no fake percentage and smoothly transitions to determinate when steps arrive", () => {
    const earlyTask = makeTask({
      progress: {
        mode: "indeterminate",
        completedSteps: 0,
        totalSteps: 0,
        activeDetail: "Running command…",
        activityCount: 4,
        liveState: "running",
        startedAt: NOW - 15_000,
        updatedAt: NOW - 1_000,
      },
    });

    const view = rtl.render(
      <TaskProgressBar task={earlyTask} variant="detailed" clock={() => NOW} />,
    );
    const q = rtl.within(view.container);

    const bar = q.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-valuetext")).toContain("Running command…");
    expect(q.getByText("4 actions")).toBeTruthy();
    expect(q.getByText("Running command…")).toBeTruthy();
    expect(
      view.container.querySelector(".progress-indeterminate-bar-active"),
    ).toBeTruthy();

    // Steps arrive -> smoothly switches to determinate mode
    const plannedTask = makeTask({
      progress: {
        mode: "determinate",
        percent: 33,
        completedSteps: 1,
        totalSteps: 3,
        currentStepLabel: "Verify output",
        activeDetail: "Running tests…",
        activityCount: 6,
        liveState: "running",
        startedAt: NOW - 15_000,
        updatedAt: NOW,
        steps: [
          { label: "Setup", status: "done" },
          { label: "Verify output", status: "in_progress" },
          { label: "Clean up", status: "pending" },
        ],
      },
    });
    view.rerender(
      <TaskProgressBar
        task={plannedTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    expect(bar.getAttribute("aria-valuenow")).toBe("33");
    expect(q.getByText("33%")).toBeTruthy();
    expect(q.getByText("1/3")).toBeTruthy();
  });

  test("renders clear non-frozen state visuals for waiting_approval, waiting_checkin, queued, stalled, completed, and failed", () => {
    // 1. waiting_approval -> warm amber, sheen paused
    const approvalTask = makeTask({
      progress: {
        mode: "determinate",
        percent: 50,
        completedSteps: 2,
        totalSteps: 4,
        activeDetail: "1 approval: shell on Devbox",
        liveState: "waiting_approval",
        startedAt: NOW - 30_000,
        updatedAt: NOW - 5_000,
      },
    });
    const v1 = rtl.render(
      <TaskProgressBar
        task={approvalTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    expect(v1.container.textContent).toContain("Needs your approval");
    expect(v1.container.textContent).toContain("1 approval: shell on Devbox");
    expect(
      v1.container.querySelector(".update-progress-sheen-active"),
    ).toBeNull();
    rtl.cleanup();

    // 2. waiting_checkin -> live countdown outside aria-live region (no 1s SR spam)
    const checkinTask = makeTask({
      checkinAt: NOW + 84_000,
      progress: {
        mode: "determinate",
        percent: 60,
        completedSteps: 3,
        totalSteps: 5,
        liveState: "waiting_checkin",
        startedAt: NOW - 90_000,
        updatedAt: NOW - 5_000,
        nextCheckinAt: NOW + 84_000,
      },
    });
    const v2 = rtl.render(
      <TaskProgressBar
        task={checkinTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    expect(v2.container.textContent).toContain("Waiting for check-in");
    const countdownEl = rtl
      .within(v2.container)
      .getByText("Next check-in in 1m 24s");
    expect(countdownEl.getAttribute("role")).toBeNull();
    expect(countdownEl.getAttribute("aria-live")).toBeNull();
    expect(rtl.within(v2.container).getByRole("status").textContent).toBe(
      "Waiting for scheduled check-in",
    );
    rtl.cleanup();

    // 3. queued
    const queuedTask = makeTask({
      queuedAt: NOW - 10_000,
      queuePosition: 2,
      progress: {
        mode: "indeterminate",
        completedSteps: 0,
        totalSteps: 0,
        activeDetail: "Queued (#2)…",
        liveState: "queued",
        startedAt: NOW - 10_000,
        updatedAt: NOW - 10_000,
      },
    });
    const v3 = rtl.render(
      <TaskProgressBar
        task={queuedTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    expect(v3.container.textContent).toContain("Queued #2");
    rtl.cleanup();

    // 4. stalled -> static role="alert" warning + duration
    const stalledTask = makeTask({
      progress: {
        mode: "determinate",
        percent: 40,
        completedSteps: 2,
        totalSteps: 5,
        activeDetail: "Stalled: no active tool call",
        liveState: "stalled",
        stalled: true,
        startedAt: NOW - 400_000,
        updatedAt: NOW - 310_000,
      },
    });
    const v4 = rtl.render(
      <TaskProgressBar
        task={stalledTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    const alert = rtl.within(v4.container).getByRole("alert");
    expect(alert.textContent).toContain("Task looks stalled");
    expect(v4.container.textContent).toContain("No activity for 5:10");
    rtl.cleanup();

    // 5. completed -> crisp 100% green complete
    const completedTask = makeTask({
      state: "settled",
      lastRunStatus: "succeeded",
      settledAt: NOW - 2_000,
      progress: {
        mode: "determinate",
        percent: 100,
        completedSteps: 4,
        totalSteps: 4,
        activeDetail: "Completed",
        liveState: "completed",
        startedAt: NOW - 120_000,
        updatedAt: NOW - 2_000,
      },
    });
    const v5 = rtl.render(
      <TaskProgressBar
        task={completedTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    const completedBar = rtl.within(v5.container).getByRole("progressbar");
    expect(completedBar.getAttribute("aria-valuenow")).toBe("100");
    expect(completedBar.getAttribute("aria-valuetext")).not.toContain(
      "Completed: Completed",
    );
    expect(v5.container.textContent).toContain("100%");
    expect(v5.container.textContent).toContain("Completed");
    // Stale server.stalled never leaks stalled alert into waiting_approval or completed states
    const staleStalledApproval = deriveDisplayTaskProgress({
      task: makeTask({
        progress: {
          mode: "determinate",
          percent: 40,
          completedSteps: 2,
          totalSteps: 5,
          liveState: "stalled",
          stalled: true,
          startedAt: NOW - 60_000,
          updatedAt: NOW - 30_000,
        },
      }),
      needsApproval: true,
      now: NOW,
    });
    expect(staleStalledApproval.liveState).toBe("waiting_approval");
    expect(staleStalledApproval.stalled).toBe(false);
    rtl.cleanup();

    // 6. failed -> stopped truthfully at 50%, never 100%
    const failedTask = makeTask({
      state: "settled",
      lastRunStatus: "failed",
      progress: {
        mode: "determinate",
        percent: 50,
        completedSteps: 2,
        totalSteps: 4,
        activeDetail: "Failed",
        liveState: "failed",
        startedAt: NOW - 60_000,
        updatedAt: NOW - 5_000,
      },
    });
    const v6 = rtl.render(
      <TaskProgressBar
        task={failedTask}
        variant="detailed"
        clock={() => NOW}
      />,
    );
    expect(
      rtl
        .within(v6.container)
        .getByRole("progressbar")
        .getAttribute("aria-valuenow"),
    ).toBe("50");
    expect(v6.container.textContent).toContain("Failed");
  });

  test("degrades gracefully when older Hub omits task.progress and renders safely against XSS", () => {
    const legacyRunning = makeTask({
      title: "Fix <script>alert(1)</script> bug",
      progress: undefined,
    });
    const derived = deriveDisplayTaskProgress({
      task: legacyRunning,
      now: NOW,
    });
    expect(derived.mode).toBe("indeterminate");
    expect(derived.percent).toBeNull();
    expect(derived.liveState).toBe("running");

    const view = rtl.render(
      <TaskProgressBar
        task={legacyRunning}
        variant="compact"
        clock={() => NOW}
      />,
    );
    expect(view.container.querySelector("script")).toBeNull();
  });

  test("renders compact progress bars in TasksPanel list, detailed bar in TaskThreadPane header, and compact bar in FlowCards chat cards", () => {
    const activeTask = makeTask({
      progress: {
        mode: "determinate",
        percent: 64,
        completedSteps: 3,
        totalSteps: 5,
        currentStepLabel: "Verify UI rendering",
        activeDetail: "Running tests…",
        liveState: "running",
        startedAt: NOW - 30_000,
        updatedAt: NOW - 1_000,
        steps: [
          { label: "Plan", status: "done" },
          { label: "Backend", status: "done" },
          { label: "UI", status: "done" },
          { label: "Verify UI rendering", status: "in_progress" },
          { label: "Merge", status: "pending" },
        ],
      },
    });

    const panel = rtl.render(
      <TasksPanel
        tasks={[activeTask]}
        bots={[BOT]}
        selectedTaskId={activeTask.id}
        onSelectTask={() => {}}
        messages={[]}
        runs={{}}
        runIdsByConv={{}}
        allApprovals={[]}
        allBrowserHelps={[]}
        allDesktopHelps={[]}
        allSecretRequests={[]}
        clock={() => NOW}
      />,
    );
    const pq = rtl.within(panel.container);
    // Compact bar in tasks list card is decorative (no role="progressbar" nested inside <button>);
    // detailed bar in task detail header exposes the accessible progressbar role.
    const compactRow = pq.getByTestId(`task-progress-compact-${activeTask.id}`);
    expect(compactRow).toBeTruthy();
    expect(compactRow.querySelector('[role="progressbar"]')).toBeNull();
    expect(pq.getByTestId("task-progress-detailed")).toBeTruthy();
    expect(pq.getAllByRole("progressbar").length).toBe(1);
    expect(pq.getAllByText("64%").length).toBe(2);
    rtl.cleanup();

    // Inline FlowCards background task card in main chat shows compact progress bar in approval state
    const approval: Approval = {
      id: "apr_prog0001" as Approval["id"],
      userId: OWNER,
      conversationId: activeTask.conversationId,
      runId: activeTask.lastRunId as RunId,
      callId: ToolCallId.parse("call_prog0001"),
      tool: "shell",
      args: { command: "git merge" },
      argsHash: `sha256:${"ab".repeat(32)}`,
      risk: "exec",
      summary: "Run git merge",
      reason: "policy",
      status: "pending",
      createdAt: NOW - 5_000,
      expiresAt: NOW + 300_000,
    };
    const flow = rtl.render(
      <ul>
        <FlowCards
          approvals={[approval]}
          onApproval={async () => {}}
          busyApprovalId={undefined}
          approvalError={undefined}
          devices={[]}
          browserHelps={[]}
          onTakeOver={undefined}
          busyBrowserHelpId={undefined}
          browserHelpError={undefined}
          desktopHelps={[]}
          onDesktopOpen={undefined}
          onDesktopDone={undefined}
          openedDesktopHelpId={undefined}
          busyDesktopHelpId={undefined}
          desktopHelpError={undefined}
          bots={[BOT]}
          now={NOW}
          screenSessions={[]}
          onEndScreenSession={undefined}
          busyScreenSessionKey={undefined}
          screenSessionError={undefined}
          secretRequests={[]}
          onSecretSubmit={async () => {}}
          onSecretCancel={async () => {}}
          busySecretId={undefined}
          secretError={undefined}
          quarantines={[]}
          onQuarantineKeep={async () => {}}
          onQuarantineDiscard={async () => {}}
          busyQuarantineId={undefined}
          quarantineError={undefined}
          selectedConversationId={ConversationId.parse("cnv_mainchat01")}
          currentBotId={BOT_ID}
          taskByConversation={{ [activeTask.conversationId]: activeTask }}
          onOpenTask={() => {}}
        />
      </ul>,
    );
    const fq = rtl.within(flow.container);
    const card = fq.getByTestId(`task-card-${activeTask.id}`);
    expect(
      rtl.within(card).getByTestId(`task-progress-compact-${activeTask.id}`),
    ).toBeTruthy();
    expect(card.textContent).toContain("64%");
    expect(card.textContent).toContain("Waiting for your approval");
  });
});
