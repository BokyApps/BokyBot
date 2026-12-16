import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Approval,
  type Bot,
  BotId,
  ConversationId,
  type HarnessView,
  type ProviderView,
  RunId,
  type Task,
  TaskId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../App.tsx";
import { swarmEnabledForBot } from "../shell/TasksTab.tsx";
import { TasksPanel, taskStatusKind } from "./TasksPanel.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
});

const evil = `<img src=x onerror="window.__xss = true">`;
const NOW = fixtures.taskWorking.updatedAt + 120_000;

const secondBot: Bot = {
  ...fixtures.boss,
  id: BotId.parse("bot_0123456789abcdefghjkmnpqrs"),
  name: "Researcher",
  primary: undefined,
  brain: { kind: "api", providerId: fixtures.provider.id, model: "gpt-4o" },
};

function makeTasks(): { working: Task; settled: Task; attention: Task } {
  const working: Task = fixtures.taskWorking;
  const settled: Task = fixtures.task;
  const attention: Task = {
    ...fixtures.taskWorking,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqr9"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqr9"),
    title: "Deploy staging cert",
    lastRunStatus: "awaiting_approval",
    handedOffFromBotId: secondBot.id,
    updatedAt: fixtures.taskWorking.updatedAt - 10_000,
  };
  return { working, settled, attention };
}

describe("TasksPanel", () => {
  test("renders empty state safely when there are no tasks", () => {
    const html = renderToStaticMarkup(
      <TasksPanel tasks={[]} onSelectTask={() => {}} bots={[fixtures.boss]} />,
    );
    expect(html).toContain("Working (0)");
    expect(html).toContain("No tasks yet.");
    expect(html).toContain("No task selected");
  });

  test("groups working/settled, sorts attention/running first, shows Swarm/Single & escapes HTML", () => {
    const { working, settled, attention } = makeTasks();
    const evilTask: Task = {
      ...working,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqr8"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqr8"),
      title: `Investigate ${evil}`,
      prompt: `Prompt ${evil}`,
      lastRunStatus: "succeeded",
      updatedAt: working.updatedAt + 5_000,
    };
    const pendingApproval: Approval = {
      ...fixtures.approval,
      conversationId: attention.conversationId,
      status: "pending",
    };

    const view = rtl.render(
      <TasksPanel
        tasks={[settled, working, evilTask, attention]}
        selectedTaskId={working.id}
        onSelectTask={() => {}}
        bots={[fixtures.boss, secondBot]}
        swarmByBot={{ [fixtures.boss.id]: true, [secondBot.id]: false }}
        allApprovals={[pendingApproval]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);

    expect(
      (globalThis as unknown as { __xss?: boolean }).__xss,
    ).toBeUndefined();

    const workingList = q.getByRole("list", { name: "Working tasks" });
    const items = rtl.within(workingList).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    // Attention task ranks first despite older updatedAt; running second; succeeded third.
    expect(items[0]?.textContent).toContain("Deploy staging cert");
    expect(items[0]?.querySelector('[data-status="attention"]')).toBeTruthy();
    expect(items[1]?.textContent).toContain("Configure Caddy reverse proxy");
    expect(items[1]?.querySelector('[data-status="running"]')).toBeTruthy();
    expect(items[2]?.textContent).toContain(`Investigate ${evil}`);
    expect(items[2]?.querySelector('[data-status="succeeded"]')).toBeTruthy();
    expect(items[1]?.textContent).toContain("Swarm");

    // Settled section starts collapsed when working tasks exist; expand to verify.
    const settledToggle = q.getByRole("button", {
      name: /Settled \(1\)/,
    });
    expect(settledToggle.getAttribute("aria-expanded")).toBe("false");
    rtl.fireEvent.click(settledToggle);
    expect(settledToggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      q.getByRole("list", { name: "Settled tasks" }).textContent,
    ).toContain("Audit nightly backups");
  });

  test("TaskCreateDialog validates prompt/schedule and submits new task", async () => {
    const created: Array<{
      title?: string;
      prompt: string;
      botId: string;
      scheduledAt?: number;
    }> = [];

    const view = rtl.render(
      <TasksPanel
        tasks={[]}
        onSelectTask={() => {}}
        bots={[fixtures.boss, secondBot]}
        swarmByBot={{ [fixtures.boss.id]: true, [secondBot.id]: false }}
        clock={() => NOW}
        onCreateTask={async (input) => {
          created.push(input);
        }}
      />,
    );
    const q = rtl.within(view.container);

    rtl.fireEvent.click(
      q.getAllByRole("button", { name: "+ New task" })[0] as HTMLElement,
    );
    const dialog = view.container.querySelector("dialog");
    expect(dialog).toBeTruthy();
    if (!dialog) throw new Error("expected dialog element");
    const dq = rtl.within(dialog);
    expect(dialog.textContent).toContain("New task");
    expect(dialog.textContent).toContain("Swarm enabled");

    // Pick second bot -> hint flips to Single agent
    const botSelect = dq.getByLabelText("Bot");
    rtl.fireEvent.change(botSelect, { target: { value: secondBot.id } });
    expect(dialog.textContent).toContain("Single agent");

    // Submit with future scheduled timestamp
    rtl.fireEvent.change(dq.getByLabelText("Title (optional)"), {
      target: { value: "Nightly audit" },
    });
    rtl.fireEvent.change(dq.getByLabelText("Prompt"), {
      target: { value: "Check disk usage and report warnings." },
    });
    rtl.fireEvent.click(dq.getByLabelText("Schedule for"));
    const dtInput = dq.getByLabelText(/Scheduled date/) as HTMLInputElement;
    const futureDate = new Date(NOW + 3 * 3_600_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const futureValue = `${futureDate.getFullYear()}-${pad(futureDate.getMonth() + 1)}-${pad(futureDate.getDate())}T${pad(futureDate.getHours())}:${pad(futureDate.getMinutes())}`;
    rtl.fireEvent.change(dtInput, { target: { value: futureValue } });

    rtl.fireEvent.click(dq.getByRole("button", { name: "Schedule task" }));
    await rtl.waitFor(() => {
      expect(created).toHaveLength(1);
    });
    expect(created[0]?.title).toBe("Nightly audit");
    expect(created[0]?.prompt).toBe("Check disk usage and report warnings.");
    expect(created[0]?.botId).toBe(secondBot.id);
    expect(created[0]?.scheduledAt).toBe(new Date(futureValue).getTime());
  });

  test("TaskThreadPane supports rename, handoff, run/stop, settle, 2-step delete, trace, and steering", async () => {
    const { working, settled } = makeTasks();
    const updates: Array<Record<string, unknown>> = [];
    const handoffs: Array<Record<string, unknown>> = [];
    const runsTriggered: string[] = [];
    const runsStopped: string[] = [];
    const deleted: string[] = [];
    const sent: string[] = [];
    const openedSources: string[] = [];
    const openedTraces: Array<string | undefined> = [];

    const runningRun = {
      ...fixtures.run,
      id: RunId.parse("run_0123456789abcdefghjkmnpqrx"),
      conversationId: working.conversationId,
      status: "running" as const,
      finishedAt: undefined,
    };
    const steps = fixtures.traceSteps.map((s) => ({
      ...s,
      runId: runningRun.id,
      conversationId: working.conversationId,
    }));
    const scheduledTask: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqr7"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqr7"),
      title: "Scheduled Caddy check",
      state: "working",
      lastRunStatus: undefined,
      scheduledAt: NOW + 3_600_000,
    };
    const checkinTask: Task = {
      ...working,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqr6"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqr6"),
      title: "Waiting for flatpak",
      lastRunStatus: "succeeded",
      checkinAt: NOW + 300_000,
    };
    expect(taskStatusKind(checkinTask, { now: NOW })).toBe("scheduled");

    function Harness() {
      const [selected, setSelected] = useState<TaskId | undefined>(working.id);
      return (
        <TasksPanel
          tasks={[working, checkinTask, scheduledTask, settled]}
          selectedTaskId={selected}
          onSelectTask={setSelected}
          bots={[fixtures.boss, secondBot]}
          swarmByBot={{ [fixtures.boss.id]: true }}
          activeRun={selected === working.id ? runningRun : undefined}
          runs={{ [runningRun.id]: runningRun }}
          runIdsByConv={{ [working.conversationId]: [runningRun.id] }}
          stepsByRun={{ [runningRun.id]: steps }}
          messages={[
            {
              ...fixtures.userMessage,
              conversationId: working.conversationId,
              text: "Start checking Caddy",
            },
          ]}
          clock={() => NOW}
          onUpdateTask={async (u) => {
            updates.push(u);
          }}
          onHandoffTask={async (h) => {
            handoffs.push(h);
          }}
          onRunTask={async (id) => {
            runsTriggered.push(id);
          }}
          onStopRun={(id) => {
            runsStopped.push(id);
          }}
          onDeleteTask={async (id) => {
            deleted.push(id);
          }}
          onOpenSourceChat={(id) => {
            openedSources.push(id);
          }}
          onOpenTrace={(runId) => {
            openedTraces.push(runId);
          }}
          onSend={async (text) => {
            sent.push(text);
          }}
        />
      );
    }

    const view = rtl.render(<Harness />);
    const q = rtl.within(view.container);

    // Live activity TraceStepList renders inline while running + Full trace button works
    const activity = q.getByRole("region", { name: "Live activity" });
    expect(activity.textContent).toContain("Live activity");
    rtl.fireEvent.click(
      rtl.within(activity).getByRole("button", { name: "Full trace" }),
    );
    expect(openedTraces).toEqual([runningRun.id]);

    // Source chat button
    rtl.fireEvent.click(q.getByRole("button", { name: "← Source chat" }));
    expect(openedSources).toEqual([fixtures.conversation.id]);

    // Inline title rename
    rtl.fireEvent.click(q.getByRole("button", { name: "Rename task" }));
    const titleInput = q.getByLabelText("Task title");
    rtl.fireEvent.change(titleInput, { target: { value: "Caddy TLS audit" } });
    rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    await rtl.waitFor(() => {
      expect(updates).toContainEqual({
        taskId: working.id,
        title: "Caddy TLS audit",
      });
    });

    // Inline Hand off form
    rtl.fireEvent.click(q.getByRole("button", { name: "Hand off" }));
    const handoffForm = q.getByRole("form", { name: "Hand off task" });
    rtl.fireEvent.change(
      rtl.within(handoffForm).getByLabelText("Hand off to bot"),
      { target: { value: secondBot.id } },
    );
    rtl.fireEvent.change(
      rtl.within(handoffForm).getByLabelText("Handoff note"),
      { target: { value: "Verify cipher suites." } },
    );
    rtl.fireEvent.click(
      rtl.within(handoffForm).getByRole("button", { name: "Send handoff" }),
    );
    await rtl.waitFor(() => {
      expect(handoffs).toContainEqual({
        taskId: working.id,
        botId: secondBot.id,
        note: "Verify cipher suites.",
      });
    });

    // Stop active run
    rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    expect(runsStopped).toEqual([runningRun.id]);

    // Steering composer while running ("Send now" / steering placeholder)
    const composerBox = q.getByRole("textbox");
    expect(composerBox.getAttribute("placeholder")).toContain(
      `Add to what ${fixtures.boss.name} is doing`,
    );
    rtl.fireEvent.change(composerBox, {
      target: { value: "Also check HSTS header" },
    });
    rtl.fireEvent.click(q.getByRole("button", { name: "Send now" }));
    await rtl.waitFor(() => {
      expect(sent).toEqual(["Also check HSTS header"]);
    });

    // Quick inline Settle button in sidebar
    rtl.fireEvent.click(
      q.getByRole("button", {
        name: `Settle ${working.title}`,
      }),
    );
    await rtl.waitFor(() => {
      expect(updates).toContainEqual({
        taskId: working.id,
        state: "settled",
      });
    });

    rtl.fireEvent.click(q.getByText(checkinTask.title));
    expect(q.getByText(/Next check-in /)).toBeTruthy();

    // Select scheduled task -> Run now & 2-step Delete
    rtl.fireEvent.click(q.getByText(scheduledTask.title));
    rtl.fireEvent.click(q.getByRole("button", { name: "Run now" }));
    await rtl.waitFor(() => {
      expect(runsTriggered).toEqual([scheduledTask.id]);
    });

    rtl.fireEvent.click(q.getByRole("button", { name: "Delete" }));
    expect(deleted).toHaveLength(0);
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm delete" }));
    await rtl.waitFor(() => {
      expect(deleted).toEqual([scheduledTask.id]);
    });
  });

  test("renders collapsible Routines section and toggles routine pause/resume & Open Routines", async () => {
    const toggled: string[] = [];
    let openedRoutines = false;
    const evilRoutine = {
      ...fixtures.routine,
      title: `Morning check ${evil}`,
    };

    function Harness() {
      const [selectedTaskId, setSelectedTaskId] = useState<TaskId | undefined>(
        fixtures.taskWorking.id,
      );
      const [selectedRoutineId, setSelectedRoutineId] = useState<
        typeof fixtures.routine.id | undefined
      >();
      return (
        <TasksPanel
          tasks={[fixtures.taskWorking]}
          selectedTaskId={selectedTaskId}
          onSelectTask={setSelectedTaskId}
          routines={[evilRoutine]}
          routinesOn
          selectedRoutineId={selectedRoutineId}
          onSelectRoutine={setSelectedRoutineId}
          bots={[fixtures.boss]}
          clock={() => NOW}
          onToggleRoutine={async (r) => {
            toggled.push(r.id);
          }}
          onOpenRoutines={() => {
            openedRoutines = true;
          }}
        />
      );
    }

    const view = rtl.render(<Harness />);
    const q = rtl.within(view.container);
    const toggle = q.getByRole("button", { name: /Routines \(1\)/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    rtl.fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    rtl.fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const list = q.getByRole("list", { name: "Routines" });
    rtl.fireEvent.click(
      rtl.within(list).getByRole("button", {
        name: /Morning check/,
      }),
    );
    expect(q.getByText("Routine · Active")).toBeTruthy();

    rtl.fireEvent.click(q.getByRole("button", { name: "Pause" }));
    await rtl.waitFor(() => {
      expect(toggled).toEqual([evilRoutine.id]);
    });

    rtl.fireEvent.click(q.getByRole("button", { name: "Open Routines" }));
    expect(openedRoutines).toBe(true);
  });

  test("shows 7-day auto-removal helper note inside expanded Settled section", () => {
    const { working, settled } = makeTasks();
    const note = "Settled tasks are removed after 7 days unless reopened.";

    // Collapsed initially when working tasks exist -> note hidden until expanded.
    const withWorking = rtl.render(
      <TasksPanel
        tasks={[working, settled]}
        selectedTaskId={working.id}
        onSelectTask={() => {}}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    const wq = rtl.within(withWorking.container);
    expect(withWorking.container.textContent).not.toContain(note);
    rtl.fireEvent.click(wq.getByRole("button", { name: /Settled \(1\)/ }));
    expect(withWorking.container.textContent).toContain(note);
    rtl.cleanup();

    // Auto-expanded when only settled tasks exist -> note visible right away.
    const onlySettled = rtl.render(
      <TasksPanel
        tasks={[settled]}
        onSelectTask={() => {}}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    expect(onlySettled.container.textContent).toContain(note);
    rtl.cleanup();

    // Expanded with 0 settled tasks -> shows both the note and empty copy.
    const emptySettled = rtl.render(
      <TasksPanel
        tasks={[]}
        onSelectTask={() => {}}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    const eq = rtl.within(emptySettled.container);
    expect(emptySettled.container.textContent).not.toContain(note);
    rtl.fireEvent.click(eq.getByRole("button", { name: /Settled \(0\)/ }));
    expect(emptySettled.container.textContent).toContain(note);
    expect(emptySettled.container.textContent).toContain("No settled tasks.");
  });
});

describe("TasksTab & ChatTab task integration", () => {
  test("swarmEnabledForBot resolves API provider, modelPreset, and harness account allowSwarm", () => {
    const apiProvider: ProviderView = {
      id: "prv_api1" as ProviderView["id"],
      kind: "openai-compatible",
      scope: "user",
      name: "OpenAI",
      auth: "api_key",
      models: ["gpt-4o"],
      enabled: true,
      mine: true,
      hasKey: true,
      allowSwarm: true,
      createdAt: 1,
    };
    const offProvider: ProviderView = {
      ...apiProvider,
      id: "prv_api2" as ProviderView["id"],
      allowSwarm: false,
    };
    const harnesses: HarnessView[] = [
      {
        id: "claude-code",
        found: "system",
        tooOld: false,
        signIn: "signed-in",
        adapter: "ready",
        accounts: [
          {
            id: "work",
            label: "work",
            email: null,
            createdAt: 1,
            signIn: "signed-in",
            refused: false,
            ready: true,
            allowSwarm: true,
          },
          {
            id: "home",
            label: "home",
            email: null,
            createdAt: 1,
            signIn: "signed-in",
            refused: false,
            ready: true,
            allowSwarm: false,
          },
        ],
      },
    ];
    const presetMap = { pre_1: apiProvider.id };

    expect(
      swarmEnabledForBot(
        {
          ...fixtures.boss,
          brain: { kind: "api", providerId: apiProvider.id, model: "gpt-4o" },
          model: { providerId: apiProvider.id, model: "gpt-4o" },
        },
        [apiProvider, offProvider],
        harnesses,
        presetMap,
      ),
    ).toBe(true);

    expect(
      swarmEnabledForBot(
        {
          ...fixtures.boss,
          brain: undefined,
          model: undefined,
          modelPresetId: "pre_1" as Bot["modelPresetId"],
        },
        [apiProvider, offProvider],
        harnesses,
        presetMap,
      ),
    ).toBe(true);

    expect(
      swarmEnabledForBot(
        {
          ...fixtures.boss,
          brain: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "work",
          },
          model: undefined,
        },
        [apiProvider],
        harnesses,
      ),
    ).toBe(true);

    expect(
      swarmEnabledForBot(
        {
          ...fixtures.boss,
          brain: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "home",
          },
          model: undefined,
        },
        [apiProvider],
        harnesses,
      ),
    ).toBe(false);
  });

  test("TasksTab reads provider.list & runtime.scan without calling brain.list, and ChatTab hides task threads & shows badge/attention dot", async () => {
    const rpcCalls: string[] = [];
    const { working, attention } = makeTasks();
    const regularConv = {
      ...fixtures.conversation,
      id: ConversationId.parse("cnv_0123456789abcdefghjkmnpqrs"),
      kind: "topic" as const,
      title: "Regular topic chat",
    };
    const taskConv = {
      ...fixtures.conversation,
      id: working.conversationId,
      kind: "topic" as const,
      title: working.title,
    };
    const pendingApproval: Approval = {
      ...fixtures.approval,
      conversationId: attention.conversationId,
      status: "pending",
    };

    const store = createStore({
      ...initialState,
      lastSeq: 10,
      hubSettings: {
        features: {
          sharing: false,
          routines: false,
          projects: true,
          devices: false,
        },
        runtimeSandbox: true,
      },
      conversations: {
        [regularConv.id]: regularConv,
        [taskConv.id]: taskConv,
      },
      tasks: {
        [working.id]: working,
        [attention.id]: attention,
      },
      approvals: { [pendingApproval.id]: pendingApproval },
    });

    const client = {
      store,
      connection: {
        state: "live",
        attempt: 0,
        retryAt: undefined,
        error: undefined,
        user: fixtures.owner,
        headSeq: 10,
      },
      subscribeConnection: () => () => {},
      connect: () => Promise.resolve(),
      close: () => Promise.resolve(),
      url: "wss://hub.example.com/ws/client",
      botList: () => Promise.resolve({ bots: [fixtures.boss] }),
      taskList: () => Promise.resolve({ tasks: [working, attention] }),
      request: (method: string) => {
        rpcCalls.push(method);
        if (method === "hub.settings.get") {
          return Promise.resolve({
            features: {
              sharing: false,
              routines: false,
              projects: true,
              devices: false,
            },
            runtimeSandbox: true,
          });
        }
        if (method === "provider.list") {
          return Promise.resolve({
            providers: [{ ...fixtures.provider, allowSwarm: true }],
          });
        }
        if (method === "runtime.scan") {
          return Promise.resolve({ harnesses: [] });
        }
        if (method === "modelPreset.list") {
          return Promise.resolve({ modelPresets: [] });
        }
        if (method === "usage.subscriptions") {
          return Promise.resolve({ subscriptions: [] });
        }
        return Promise.resolve({});
      },
    } as unknown as HubClient;

    // 1) ChatTab hides taskConv from Chats sidebar and renders Tasks working badge (2) + amber attention dot
    const chatView = rtl.render(
      <App client={client} initialTab="chats" initialBots={[fixtures.boss]} />,
    );
    const cq = rtl.within(chatView.container);
    await rtl.waitFor(() => {
      expect(cq.getByTestId("tasks-working-badge")).toBeTruthy();
    });
    expect(cq.getByTestId("tasks-working-badge").textContent).toBe("2");
    expect(cq.getByTestId("tasks-attention-dot")).toBeTruthy();
    // Open Boss's chats panel so topic threads are listed
    rtl.fireEvent.click(cq.getByText("Boss"));
    await rtl.waitFor(() => {
      expect(chatView.container.textContent).toContain("Regular topic chat");
    });
    expect(chatView.container.textContent).not.toContain(
      "Configure Caddy reverse proxy",
    );

    // 2) Clicking the Tasks button in BarFooter opens TasksTab and fetches lightweight swarm flags without calling brain.list
    rtl.fireEvent.click(cq.getByRole("button", { name: "Tasks" }));
    await rtl.waitFor(() => {
      expect(rpcCalls).toContain("provider.list");
      expect(rpcCalls).toContain("runtime.scan");
      expect(
        cq.getByRole("heading", { name: "Configure Caddy reverse proxy" }),
      ).toBeTruthy();
    });
    expect(rpcCalls).not.toContain("brain.list");
    expect(chatView.container.textContent).toContain("Swarm");
  });
});

test("mobile task selection gives the thread its own screen and a way back", () => {
  const { working } = makeTasks();
  function Phone() {
    const [detail, setDetail] = useState(false);
    return (
      <TasksPanel
        tasks={[working]}
        selectedTaskId={working.id}
        bots={[fixtures.boss]}
        detailOpen={detail}
        onSelectTask={() => setDetail(true)}
        onBack={() => setDetail(false)}
      />
    );
  }
  const q = rtl.render(<Phone />);
  const list = q.getByLabelText("Tasks list");
  const back = q.getByRole("button", { name: "Back to tasks" });
  const detail = back.parentElement?.parentElement;
  expect(list.classList.contains("max-h-72")).toBe(false);
  expect(detail?.classList.contains("hidden")).toBe(true);
  rtl.fireEvent.click(
    rtl.within(list).getByText("Configure Caddy reverse proxy"),
  );
  expect(list.classList.contains("hidden")).toBe(true);
  expect(detail?.classList.contains("hidden")).toBe(false);
  rtl.fireEvent.click(back);
  expect(list.classList.contains("hidden")).toBe(false);
  expect(detail?.classList.contains("hidden")).toBe(true);
});
