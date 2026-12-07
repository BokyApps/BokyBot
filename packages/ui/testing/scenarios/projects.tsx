import { createStore, type HubClient, initialState } from "@bokybot/client";
import type { Conversation, Message, Run } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { TasksPanel } from "../../src/projects/TasksPanel.tsx";
import type { Screen } from "./harness.tsx";

const noop = () => {};

const taskConv: Conversation = {
  ...fixtures.conversation,
  id: fixtures.taskWorking.conversationId,
  title: fixtures.taskWorking.title,
  createdAt: fixtures.taskWorking.createdAt,
  updatedAt: fixtures.taskWorking.updatedAt,
};

const settledTaskConv: Conversation = {
  ...fixtures.conversation,
  id: fixtures.task.conversationId,
  title: fixtures.task.title,
  createdAt: fixtures.task.createdAt,
  updatedAt: fixtures.task.updatedAt,
};

const taskPromptMsg: Message = {
  ...fixtures.userMessage,
  conversationId: fixtures.taskWorking.conversationId,
  text: fixtures.taskWorking.prompt,
  createdAt: fixtures.taskWorking.createdAt,
};

const taskReplyMsg: Message = {
  ...fixtures.answer,
  conversationId: fixtures.taskWorking.conversationId,
  text: "Checked Caddyfile and prepared TLS security headers.",
  createdAt: fixtures.taskWorking.updatedAt,
};

const taskActiveRun: Run = {
  ...fixtures.run,
  conversationId: fixtures.taskWorking.conversationId,
  status: "running",
  finishedAt: undefined,
};

const taskSteps = fixtures.traceSteps.map((step) => ({
  ...step,
  conversationId: fixtures.taskWorking.conversationId,
}));

function tasksClient(): HubClient {
  const store = createStore({
    ...initialState,
    lastSeq: 42,
    hubSettings: {
      features: {
        sharing: false,
        routines: true,
        projects: true,
        devices: false,
      },
      runtimeSandbox: true,
    },
    devices: { [fixtures.vm.id]: fixtures.vm },
    conversations: {
      [fixtures.conversation.id]: fixtures.conversation,
      [taskConv.id]: taskConv,
      [settledTaskConv.id]: settledTaskConv,
    },
    messages: {
      [taskConv.id]: {
        all: [taskPromptMsg, taskReplyMsg],
        final: [taskPromptMsg, taskReplyMsg],
      },
    },
    runs: { [taskActiveRun.id]: taskActiveRun },
    runIds: { [taskConv.id]: [taskActiveRun.id] },
    steps: { [taskActiveRun.id]: taskSteps },
    tasks: {
      [fixtures.taskWorking.id]: fixtures.taskWorking,
      [fixtures.task.id]: fixtures.task,
    },
  });
  return {
    store,
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: fixtures.owner,
      headSeq: 42,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    url: "wss://hub.example.com/ws/client",
    taskList: () =>
      Promise.resolve({ tasks: [fixtures.taskWorking, fixtures.task] }),
    taskGet: () => Promise.resolve({ task: fixtures.taskWorking }),
    botList: () => Promise.resolve({ bots: [fixtures.boss] }),
    routineList: () => Promise.resolve({ routines: [fixtures.routine] }),
    request: () => Promise.resolve({ providers: [], presets: [], hosts: [] }),
  } as unknown as HubClient;
}

export const projectScreens: readonly Screen[] = [
  {
    name: "tasks",
    tab: "tasks",
    render: () =>
      renderToStaticMarkup(
        <div className="min-h-dvh bg-bg text-fg">
          <TasksPanel
            tasks={[fixtures.taskWorking, fixtures.task]}
            selectedTaskId={fixtures.taskWorking.id}
            onSelectTask={noop}
            routines={[fixtures.routine]}
            routinesOn
            bots={[fixtures.boss]}
            swarmByBot={{ [fixtures.boss.id]: true }}
            messages={[taskPromptMsg, taskReplyMsg]}
            activeRun={taskActiveRun}
            runs={{ [taskActiveRun.id]: taskActiveRun }}
            runIdsByConv={{ [taskConv.id]: [taskActiveRun.id] }}
            stepsByRun={{ [taskActiveRun.id]: taskSteps }}
            defaultActivityOpen
            clock={() => fixtures.taskWorking.updatedAt + 120_000}
          />
        </div>,
      ),
  },
  {
    name: "tasks-empty",
    tab: "tasks",
    render: () =>
      renderToStaticMarkup(
        <div className="min-h-dvh bg-bg text-fg">
          <TasksPanel tasks={[]} onSelectTask={noop} bots={[fixtures.boss]} />
        </div>,
      ),
  },
  {
    name: "tasks-tab",
    tab: "tasks",
    render: () =>
      renderToStaticMarkup(<App client={tasksClient()} initialTab="tasks" />),
  },
];
