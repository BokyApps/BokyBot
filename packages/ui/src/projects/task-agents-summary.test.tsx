import { afterEach, describe, expect, mock, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  ConversationId,
  RunId,
  type Task,
  type TaskAgentSummary,
  TaskId,
  UserId,
} from "@bokybot/protocol";
import {
  type ActiveBotTaskItem,
  ActiveTasksPopoverPanel,
} from "../chat/ActiveTasksPill.tsx";
import {
  formatTaskAgentsCount,
  formatTaskModelsCompact,
  TaskAgentsBadge,
  TaskAgentsPanel,
} from "./TaskAgentsSummary.tsx";
import { deriveDisplayTaskProgress } from "./TaskProgressBar.tsx";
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
    id: TaskId.parse("tsk_agnt0001"),
    userId: OWNER,
    botId: BOT_ID,
    conversationId: ConversationId.parse("cnv_agnt0001"),
    title: "Parallel architecture review",
    prompt: "Audit backend and UI in parallel",
    state: "working",
    lastRunId: RunId.parse("run_agnt0001"),
    lastRunStatus: "running",
    createdBy: { kind: "user" },
    createdAt: NOW - 60_000,
    updatedAt: NOW - 2_000,
    ...overrides,
  };
}

const RUNNING_SWARM: TaskAgentSummary = {
  totalCount: 4,
  activeCount: 2,
  isSwarm: true,
  models: [
    {
      model: "Claude Sonnet 4.6",
      modelId: "claude-sonnet-4-6",
      totalCount: 2,
      activeCount: 1,
    },
    {
      model: "Gemini 2.5 Flash",
      modelId: "gemini-2.5-flash",
      totalCount: 2,
      activeCount: 1,
    },
  ],
  agents: [
    {
      id: "ag_1",
      name: "Backend Auditor",
      role: "research",
      kind: "swarm",
      status: "running",
      model: "Claude Sonnet 4.6",
      modelId: "claude-sonnet-4-6",
      startedAt: NOW - 40_000,
    },
    {
      id: "ag_2",
      name: "UI Reviewer",
      role: "Coder",
      kind: "child_task",
      status: "running",
      model: "Gemini 2.5 Flash",
      modelId: "gemini-2.5-flash",
      taskId: TaskId.parse("tsk_child002"),
      startedAt: NOW - 35_000,
    },
    {
      id: "ag_3",
      name: "Schema Check",
      kind: "subagent",
      status: "completed",
      model: "Claude Sonnet 4.6",
      inheritedModel: true,
      startedAt: NOW - 50_000,
      endedAt: NOW - 15_000,
    },
    {
      id: "ag_4",
      name: "Lint Pass",
      kind: "subagent",
      status: "completed",
      model: "Gemini 2.5 Flash",
      startedAt: NOW - 55_000,
      endedAt: NOW - 20_000,
    },
  ],
  updatedAt: NOW - 1_000,
};

describe("TaskAgentsSummary UI", () => {
  test("hides all swarm/subagent chrome on ordinary single-agent tasks", () => {
    const plainTask = makeTask();
    const view = rtl.render(
      <TasksPanel
        tasks={[plainTask]}
        selectedTaskId={plainTask.id}
        onSelectTask={() => {}}
        bots={[BOT]}
        clock={() => NOW}
      />,
    );
    expect(view.queryByTestId("task-agents-panel")).toBeNull();
    expect(view.queryByTestId(`task-agents-badge-${plainTask.id}`)).toBeNull();
    expect(view.container.textContent).not.toContain("Show agents");

    const badgeView = rtl.render(
      <TaskAgentsBadge agents={undefined} taskId={plainTask.id} showModels />,
    );
    expect(badgeView.container.innerHTML).toBe("");
  });

  test("renders live active/total counts, grouped models, expandable per-agent list, and child task jump", () => {
    const onSelectTask = mock(() => {});
    const task = makeTask({ agents: RUNNING_SWARM });

    const view = rtl.render(
      <TasksPanel
        tasks={[task]}
        selectedTaskId={task.id}
        onSelectTask={onSelectTask}
        bots={[BOT]}
        clock={() => NOW}
      />,
    );

    // Compact badge on task list card has zero <svg> tags and shows active/total + primary model +1.
    const cardBadge = view.getByTestId(`task-agents-badge-${task.id}`);
    expect(cardBadge.textContent).toContain("2/4 agents");
    expect(cardBadge.textContent).toContain("Claude Sonnet 4.6 +1");
    expect(cardBadge.querySelector("svg")).toBeNull();

    // Detailed panel inside task view shows count + grouped models right away.
    const panel = view.getByTestId("task-agents-panel");
    expect(rtl.within(panel).getByTestId("task-agents-count").textContent).toBe(
      "2/4 active",
    );
    const modelsList = rtl.within(panel).getByTestId("task-agents-models");
    expect(modelsList.textContent).toContain("2×");
    expect(modelsList.textContent).toContain("Claude Sonnet 4.6");
    expect(modelsList.textContent).toContain("Gemini 2.5 Flash");

    // Expand per-agent breakdown and click child task button.
    const toggle = rtl.within(panel).getByRole("button", {
      name: /Show agents \(4\)/i,
    });
    rtl.fireEvent.click(toggle);
    expect(
      rtl.within(panel).getByTestId("task-agent-row-ag_1").textContent,
    ).toContain("Backend Auditor");
    expect(
      rtl.within(panel).getByTestId("task-agent-row-ag_1").textContent,
    ).toContain("Running");
    const childBtn = rtl.within(panel).getByRole("button", {
      name: "UI Reviewer",
    });
    rtl.fireEvent.click(childBtn);
    expect(onSelectTask).toHaveBeenCalledWith(TaskId.parse("tsk_child002"));
  });

  test("updates live without reload as agents switch models and complete, and preserves summary after settlement", () => {
    const initialTask = makeTask({ agents: RUNNING_SWARM });
    const view = rtl.render(
      <TaskAgentsPanel agents={initialTask.agents} defaultExpanded />,
    );
    expect(view.getByTestId("task-agents-count").textContent).toBe(
      "2/4 active",
    );

    // Live model switch + all agents finish.
    const finishedAgents: TaskAgentSummary = {
      ...RUNNING_SWARM,
      activeCount: 0,
      models: [
        {
          model: "Claude Opus 4.6",
          modelId: "claude-opus-4-6",
          totalCount: 2,
          activeCount: 0,
        },
        {
          model: "Gemini 2.5 Flash",
          modelId: "gemini-2.5-flash",
          totalCount: 2,
          activeCount: 0,
        },
      ],
      agents: RUNNING_SWARM.agents.map((a) => ({
        ...a,
        status: "completed" as const,
        model: a.model === "Claude Sonnet 4.6" ? "Claude Opus 4.6" : a.model,
      })),
      updatedAt: NOW,
    };

    view.rerender(<TaskAgentsPanel agents={finishedAgents} defaultExpanded />);
    expect(view.getByTestId("task-agents-count").textContent).toBe("4 agents");
    expect(view.getByTestId("task-agents-models").textContent).toContain(
      "Claude Opus 4.6",
    );
    expect(view.getByTestId("task-agent-row-ag_1").textContent).toContain(
      "Done",
    );
  });

  test("shows compact agent count and model in ActiveTasksPopoverPanel and omits on ordinary tasks", () => {
    const swarmTask = makeTask({
      id: TaskId.parse("tsk_pop00001"),
      agents: RUNNING_SWARM,
    });
    const plainTask = makeTask({
      id: TaskId.parse("tsk_pop00002"),
      title: "Quick lookup",
    });
    const items: ActiveBotTaskItem[] = [swarmTask, plainTask].map((task) => ({
      task,
      latestRun: undefined,
      needsApproval: false,
      needsPerson: false,
      display: deriveDisplayTaskProgress({
        task,
        now: NOW,
        needsApproval: false,
        needsPerson: false,
      }),
    }));

    const view = rtl.render(
      <ActiveTasksPopoverPanel
        items={items}
        botName="Coder"
        onSelectTask={() => {}}
        clock={() => NOW}
      />,
    );

    expect(
      view.getByTestId(`task-agents-badge-${swarmTask.id}`).textContent,
    ).toContain("2/4 agents");
    expect(view.queryByTestId(`task-agents-badge-${plainTask.id}`)).toBeNull();
    // Preserve chat popover invariant: zero <svg> tags.
    expect(view.container.querySelector("svg")).toBeNull();
  });

  test("escapes hostile agent names/models safely and keeps mobile overflow guards", () => {
    const hostile: TaskAgentSummary = {
      totalCount: 1,
      activeCount: 1,
      isSwarm: false,
      models: [
        {
          model: "<script>alert(1)</script> SuperLongModelNameWithoutBreaks",
          totalCount: 1,
          activeCount: 1,
        },
      ],
      agents: [
        {
          id: "ag_xss",
          name: "<img src=x onerror=alert(1)>",
          role: "<b>bad</b>",
          kind: "subagent",
          status: "running",
          model: "<script>alert(1)</script> SuperLongModelNameWithoutBreaks",
        },
      ],
      updatedAt: NOW,
    };

    const view = rtl.render(
      <TaskAgentsPanel agents={hostile} defaultExpanded />,
    );
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain(
      "<img src=x onerror=alert(1)>",
    );

    const panel = view.getByTestId("task-agents-panel");
    expect(panel.className).toContain("min-w-0");
    const modelChip = rtl
      .within(panel)
      .getByTestId("task-agents-models")
      .querySelector("li");
    expect(modelChip?.className).toContain("max-w-full");
    expect(modelChip?.className).toContain("min-w-0");

    expect(formatTaskAgentsCount(hostile)).toBe("1 subagent");
    expect(formatTaskModelsCompact(hostile.models)).toContain(
      "SuperLongModelNameWithoutBreaks",
    );
  });
});
