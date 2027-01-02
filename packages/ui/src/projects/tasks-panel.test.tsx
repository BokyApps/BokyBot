import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Approval,
  type Bot,
  BotId,
  ConversationId,
  type HarnessView,
  ProviderId,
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
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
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
    expect(q.getAllByText(/Next check-in /).length).toBeGreaterThanOrEqual(1);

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

  test("renders compact Manage routines button in Routines header even with zero routines", () => {
    let opened = 0;
    const view = rtl.render(
      <TasksPanel
        tasks={[]}
        onSelectTask={() => {}}
        routines={[]}
        routinesOn
        bots={[fixtures.boss]}
        onOpenRoutines={() => {
          opened += 1;
        }}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.getByText("No routines yet.")).toBeTruthy();
    const manage = q.getByRole("button", { name: "Manage routines" });
    expect(manage.textContent).toBe("Manage");
    rtl.fireEvent.click(manage);
    expect(opened).toBe(1);
  });

  test("shows 180-day default retention helper note inside expanded Settled section", () => {
    const { working, settled } = makeTasks();
    const note =
      "Settled tasks are kept for 180 days by default unless reopened.";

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

  test("groups future scheduled tasks into Scheduled section directly above Routines, sorted soonest first, with inline cancel", async () => {
    const { working, settled } = makeTasks();
    const checkinTask: Task = {
      ...working,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq11"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq11"),
      title: "Active check-in task",
      lastRunStatus: "succeeded",
      checkinAt: NOW + 300_000,
    };
    const laterScheduled: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq12"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq12"),
      title: "2027 Alfred follow-up",
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
      scheduledAt: new Date(2027, 0, 20, 9, 0).getTime(),
    };
    const soonerScheduled: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq13"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq13"),
      title: "Tomorrow morning backup",
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
      scheduledAt: NOW + 3_600_000,
    };
    const updates: Array<Record<string, unknown>> = [];

    const view = rtl.render(
      <TasksPanel
        tasks={[settled, laterScheduled, working, checkinTask, soonerScheduled]}
        selectedTaskId={checkinTask.id}
        onSelectTask={() => {}}
        routines={[fixtures.routine]}
        routinesOn
        bots={[fixtures.boss]}
        clock={() => NOW}
        onUpdateTask={async (u) => {
          updates.push(u);
        }}
      />,
    );
    const q = rtl.within(view.container);

    // Working has running + check-in task (neither future scheduled task)
    const workingList = q.getByRole("list", { name: "Working tasks" });
    const workingItems = rtl.within(workingList).getAllByRole("listitem");
    expect(workingItems).toHaveLength(2);
    expect(workingList.textContent).toContain("Configure Caddy reverse proxy");
    expect(workingList.textContent).toContain("Active check-in task");
    expect(workingList.textContent).not.toContain("2027 Alfred follow-up");

    // Check-in task thread header pill remains "Working"
    const header = view.container.querySelector("header");
    expect(header?.textContent).toContain("Working");
    expect(header?.textContent).toContain("Next check-in ");

    // Scheduled starts open when non-empty and sorts soonest first with formatted date/time
    const scheduledToggle = q.getByRole("button", { name: /Scheduled \(2\)/ });
    expect(scheduledToggle.getAttribute("aria-expanded")).toBe("true");
    const scheduledList = q.getByRole("list", { name: "Scheduled tasks" });
    const scheduledItems = rtl.within(scheduledList).getAllByRole("listitem");
    expect(scheduledItems).toHaveLength(2);
    expect(scheduledItems[0]?.textContent).toContain("Tomorrow morning backup");
    expect(scheduledItems[1]?.textContent).toContain("2027 Alfred follow-up");
    const timeEl = scheduledItems[1]?.querySelector("time");
    expect(timeEl?.textContent).toBe(
      new Intl.DateTimeFormat("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(laterScheduled.scheduledAt as number)),
    );
    expect(
      scheduledItems[1]?.querySelector('[data-status="scheduled"]'),
    ).toBeTruthy();
    expect(timeEl?.getAttribute("datetime")).toBe(
      new Date(laterScheduled.scheduledAt as number).toISOString(),
    );

    // Exact DOM order: Working -> Settled -> Scheduled -> Routines
    const workingHeading = q.getByRole("heading", { name: /Working \(2\)/ });
    const settledToggle = q.getByRole("button", { name: /Settled \(1\)/ });
    const routinesToggle = q.getByRole("button", { name: /Routines \(1\)/ });
    const PRECEDING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(
      workingHeading.compareDocumentPosition(settledToggle) & PRECEDING,
    ).toBeTruthy();
    expect(
      settledToggle.compareDocumentPosition(scheduledToggle) & PRECEDING,
    ).toBeTruthy();
    expect(
      scheduledToggle.compareDocumentPosition(routinesToggle) & PRECEDING,
    ).toBeTruthy();

    // Collapsible toggle collapses and re-expands Scheduled
    rtl.fireEvent.click(scheduledToggle);
    expect(scheduledToggle.getAttribute("aria-expanded")).toBe("false");
    expect(q.queryByRole("list", { name: "Scheduled tasks" })).toBeNull();
    rtl.fireEvent.click(scheduledToggle);
    expect(scheduledToggle.getAttribute("aria-expanded")).toBe("true");

    // Clicking inline Cancel on a scheduled task requires 2-step confirmation before settling
    rtl.fireEvent.click(
      q.getByRole("button", {
        name: "Cancel scheduled task 2027 Alfred follow-up",
      }),
    );
    expect(updates).toHaveLength(0);
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Confirm cancel 2027 Alfred follow-up" }),
    );
    await rtl.waitFor(() => {
      expect(updates).toContainEqual({
        taskId: laterScheduled.id,
        state: "settled",
      });
    });
  });

  test("Scheduled renders even when routinesOn is false, starts collapsed when empty, and shows Starting soon for past-due pending tasks", () => {
    const { settled } = makeTasks();
    const emptyView = rtl.render(
      <TasksPanel
        tasks={[settled]}
        onSelectTask={() => {}}
        routinesOn={false}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    const eq = rtl.within(emptyView.container);
    const emptyToggle = eq.getByRole("button", { name: /Scheduled \(0\)/ });
    expect(emptyToggle.getAttribute("aria-expanded")).toBe("false");
    expect(eq.queryByRole("button", { name: /Routines/ })).toBeNull();
    rtl.fireEvent.click(emptyToggle);
    expect(emptyToggle.getAttribute("aria-expanded")).toBe("true");
    expect(emptyView.container.textContent).toContain("No scheduled tasks.");
    rtl.cleanup();

    const pastDueScheduled: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq14"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq14"),
      title: "Due scheduled task",
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
      scheduledAt: NOW - 5_000,
    };
    const dueView = rtl.render(
      <TasksPanel
        tasks={[pastDueScheduled]}
        onSelectTask={() => {}}
        routinesOn={false}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    const dq = rtl.within(dueView.container);
    const scheduledList = dq.getByRole("list", { name: "Scheduled tasks" });
    expect(scheduledList.textContent).toContain("Due scheduled task");
    expect(scheduledList.textContent).toContain("Starting soon");
    // Only-scheduled state: Working shows "No working tasks.", Settled collapsed, auto-selected
    expect(dueView.container.textContent).toContain("No working tasks.");
    expect(
      dq
        .getByRole("button", { name: /Settled \(0\)/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    const header = dueView.container.querySelector("header");
    expect(header?.textContent).toContain("Scheduled");
    expect(header?.textContent).toContain("Starting soon");
    expect(header?.textContent).not.toContain("Working");
    const overdueScheduled: Task = {
      ...pastDueScheduled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq19"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq19"),
      title: "Stuck overdue task",
      scheduledAt: NOW - 10 * 60_000,
    };
    dueView.rerender(
      <TasksPanel
        tasks={[overdueScheduled]}
        onSelectTask={() => {}}
        routinesOn={false}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    expect(
      dq.getByRole("list", { name: "Scheduled tasks" }).textContent,
    ).toContain("Overdue · ");
    expect(dueView.container.querySelector("header")?.textContent).toContain(
      "Overdue · ",
    );
  });

  test("only-scheduled state auto-selects scheduled task with Scheduled pill and 2-step Cancel scheduled task button; transitions to Working on run start or attention", async () => {
    const { settled } = makeTasks();
    const scheduledTask: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq15"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq15"),
      title: "Future migration prep",
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
      scheduledAt: NOW + 86_400_000,
    };
    const updates: Array<Record<string, unknown>> = [];

    const view = rtl.render(
      <TasksPanel
        tasks={[scheduledTask]}
        onSelectTask={() => {}}
        onRunTask={() => {}}
        onUpdateTask={async (u) => {
          updates.push(u);
        }}
        bots={[fixtures.boss]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    expect(
      q.getByRole("list", { name: "Scheduled tasks" }).textContent,
    ).toContain("Future migration prep");
    expect(view.container.textContent).toContain("No working tasks.");
    expect(q.getByRole("button", { name: "Run now" })).toBeTruthy();
    const cancelBtn = q.getByRole("button", { name: "Cancel scheduled task" });
    expect(cancelBtn).toBeTruthy();
    // 2-step confirm in thread pane: first click reveals Confirm cancel / Keep, Keep aborts
    rtl.fireEvent.click(cancelBtn);
    expect(updates).toHaveLength(0);
    rtl.fireEvent.click(q.getByRole("button", { name: "Keep" }));
    expect(updates).toHaveLength(0);
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Cancel scheduled task" }),
    );
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm cancel" }));
    await rtl.waitFor(() => {
      expect(updates).toContainEqual({
        taskId: scheduledTask.id,
        state: "settled",
      });
    });
    const header = view.container.querySelector("header");
    expect(header?.textContent).toContain("Scheduled");
    expect(header?.textContent).toContain("Starts ");

    // Transition to Working immediately when a run starts (even before task.updated clears scheduledAt)
    const startedRun = {
      ...fixtures.run,
      id: RunId.parse("run_0123456789abcdefghjkmnpq15"),
      conversationId: scheduledTask.conversationId,
      status: "running" as const,
      finishedAt: undefined,
    };
    view.rerender(
      <TasksPanel
        tasks={[scheduledTask]}
        onSelectTask={() => {}}
        onUpdateTask={() => {}}
        bots={[fixtures.boss]}
        runs={{ [startedRun.id]: startedRun }}
        runIdsByConv={{ [scheduledTask.conversationId]: [startedRun.id] }}
        clock={() => NOW}
      />,
    );
    expect(
      q.getByRole("list", { name: "Working tasks" }).textContent,
    ).toContain("Future migration prep");
    expect(q.queryByRole("list", { name: "Scheduled tasks" })).toBeNull();
    expect(view.container.querySelector("header")?.textContent).toContain(
      "Working",
    );

    // Transition to Working when needing approval/attention
    const pendingApproval: Approval = {
      ...fixtures.approval,
      conversationId: scheduledTask.conversationId,
      status: "pending",
    };
    view.rerender(
      <TasksPanel
        tasks={[scheduledTask]}
        onSelectTask={() => {}}
        onUpdateTask={() => {}}
        bots={[fixtures.boss]}
        allApprovals={[pendingApproval]}
        clock={() => NOW}
      />,
    );
    expect(
      q.getByRole("list", { name: "Working tasks" }).textContent,
    ).toContain("Future migration prep");
    expect(q.queryByRole("list", { name: "Scheduled tasks" })).toBeNull();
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

  test("pending scheduled tasks do not inflate ChatTab workingTaskCount badge and TasksTab prefers active working over scheduled", async () => {
    const { working, settled } = makeTasks();
    const pendingScheduled: Task = {
      ...settled,
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpq21"),
      conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpq21"),
      title: "Alfred 2027 task",
      state: "working",
      lastRunId: undefined,
      lastRunStatus: undefined,
      settledAt: undefined,
      scheduledAt: new Date(2027, 0, 20, 9, 0).getTime(),
    };

    const makeClient = (taskMap: Record<string, Task>) => {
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
        tasks: taskMap,
      });
      return {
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
        taskList: () => Promise.resolve({ tasks: Object.values(taskMap) }),
        request: (method: string) => {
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
          if (method === "provider.list")
            return Promise.resolve({ providers: [] });
          if (method === "runtime.scan")
            return Promise.resolve({ harnesses: [] });
          if (method === "modelPreset.list")
            return Promise.resolve({ modelPresets: [] });
          if (method === "usage.subscriptions")
            return Promise.resolve({ subscriptions: [] });
          return Promise.resolve({});
        },
      } as unknown as HubClient;
    };

    // 1) Working + pending scheduled -> badge shows "1", not "2"
    // Also place scheduled task first in map so TasksTab fallback selection is exercised
    const mixedClient = makeClient({
      [pendingScheduled.id]: pendingScheduled,
      [working.id]: working,
    });
    const mixedView = rtl.render(
      <App
        client={mixedClient}
        initialTab="chats"
        initialBots={[fixtures.boss]}
      />,
    );
    const mq = rtl.within(mixedView.container);
    await rtl.waitFor(() => {
      expect(mq.getByTestId("tasks-working-badge")).toBeTruthy();
    });
    expect(mq.getByTestId("tasks-working-badge").textContent).toBe("1");

    // Opening Tasks prefers the active working task even though scheduled came first in store
    rtl.fireEvent.click(mq.getByRole("button", { name: "Tasks" }));
    await rtl.waitFor(() => {
      expect(
        mq.getByRole("heading", { name: "Configure Caddy reverse proxy" }),
      ).toBeTruthy();
    });
    rtl.cleanup();

    // 2) Only a pending scheduled task -> tasks-working-badge is absent
    const scheduledOnlyClient = makeClient({
      [pendingScheduled.id]: pendingScheduled,
    });
    const onlyView = rtl.render(
      <App
        client={scheduledOnlyClient}
        initialTab="chats"
        initialBots={[fixtures.boss]}
      />,
    );
    const oq = rtl.within(onlyView.container);
    await rtl.waitFor(() => {
      expect(oq.getByRole("button", { name: "Tasks" })).toBeTruthy();
    });
    expect(oq.queryByTestId("tasks-working-badge")).toBeNull();
    expect(oq.queryByTestId("tasks-attention-dot")).toBeNull();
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
  const detail = q.getByTestId("task-detail");
  expect(back.closest("header")).toBeTruthy();
  expect(detail.contains(back)).toBe(true);
  expect(list.classList.contains("max-h-72")).toBe(false);
  expect(detail.classList.contains("hidden")).toBe(true);
  rtl.fireEvent.click(
    rtl.within(list).getByText("Configure Caddy reverse proxy"),
  );
  expect(list.classList.contains("hidden")).toBe(true);
  expect(detail.classList.contains("hidden")).toBe(false);
  rtl.fireEvent.click(back);
  expect(list.classList.contains("hidden")).toBe(false);
  expect(detail.classList.contains("hidden")).toBe(true);
});

test("TasksPanel and TaskThreadPane render queued status, queue position, lane badges, and queued banner", () => {
  const { working } = makeTasks();
  const queuedQuick: Task = {
    ...working,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqq1"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqq1"),
    title: "Quick DNS check",
    lane: "quick",
    queuedAt: NOW - 5_000,
    queuePosition: 1,
    lastRunId: undefined,
    lastRunStatus: "queued",
  };
  const queuedLong: Task = {
    ...working,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqq2"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqq2"),
    title: "Full Android release build",
    lane: "long",
    queuedAt: NOW - 10_000,
    queuePosition: 2,
    lastRunId: undefined,
    lastRunStatus: "queued",
  };

  expect(taskStatusKind(queuedQuick, { now: NOW })).toBe("queued");

  const view = rtl.render(
    <TasksPanel
      tasks={[queuedLong, queuedQuick]}
      selectedTaskId={queuedQuick.id}
      onSelectTask={() => {}}
      bots={[fixtures.boss]}
      clock={() => NOW}
    />,
  );
  const q = rtl.within(view.container);
  expect(q.getByTestId(`task-queued-badge-${queuedQuick.id}`).textContent).toBe(
    "Queued #1",
  );
  expect(q.getByTestId(`task-queued-badge-${queuedLong.id}`).textContent).toBe(
    "Queued #2",
  );
  expect(q.getByTestId("task-queued-banner").textContent).toContain(
    "Waiting in the Hub queue (#1 · Quick lane)",
  );
});

test("TasksPanel and TaskThreadPane show amber Not completed indicator and badge instead of green Completed for not_completed tasks", () => {
  const { settled } = makeTasks();
  const completedTask: Task = {
    ...settled,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqn1"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqn1"),
    title: "Verify backups",
    state: "settled",
    outcome: "completed",
    lastRunStatus: "succeeded",
  };
  const notCompletedTask: Task = {
    ...settled,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqn2"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqn2"),
    title: "Open Stremio on Asus",
    state: "settled",
    outcome: "not_completed",
    lastRunStatus: "succeeded",
  };

  expect(taskStatusKind(completedTask, { now: NOW })).toBe("succeeded");
  expect(taskStatusKind(notCompletedTask, { now: NOW })).toBe("not_completed");

  const view = rtl.render(
    <TasksPanel
      tasks={[notCompletedTask, completedTask]}
      selectedTaskId={notCompletedTask.id}
      onSelectTask={() => {}}
      bots={[fixtures.boss]}
      clock={() => NOW}
    />,
  );
  const q = rtl.within(view.container);

  // Settled section auto-expands when only settled tasks exist.
  const settledList = q.getByRole("list", { name: "Settled tasks" });
  const items = rtl.within(settledList).getAllByRole("listitem");
  expect(items).toHaveLength(2);

  const notCompletedRow = items.find((el) =>
    el.textContent?.includes("Open Stremio on Asus"),
  );
  const completedRow = items.find((el) =>
    el.textContent?.includes("Verify backups"),
  );
  expect(
    notCompletedRow?.querySelector('[data-status="not_completed"]'),
  ).toBeTruthy();
  expect(
    notCompletedRow?.querySelector('[data-status="succeeded"]'),
  ).toBeNull();
  expect(
    q.getByTestId(`task-not-completed-badge-${notCompletedTask.id}`)
      .textContent,
  ).toBe("Not completed");
  expect(completedRow?.querySelector('[data-status="succeeded"]')).toBeTruthy();
  expect(
    q.queryByTestId(`task-not-completed-badge-${completedTask.id}`),
  ).toBeNull();

  // Detail pane header shows amber "Not completed" pill instead of green "Settled".
  const detailsList = q.getByRole("list", { name: "Task details" });
  const statusPill = rtl.within(detailsList).getAllByRole("listitem")[0];
  expect(statusPill?.textContent).toBe("Not completed");
  expect(statusPill?.className).toContain("text-warning");
  expect(statusPill?.className).not.toContain("text-ok");
});

test("TasksPanel and TaskThreadPane display per-task brainOverride and activeBackupBrain badges", () => {
  const { working } = makeTasks();
  const provId = ProviderId.parse("prv_0123456789abcdefghjkmnpq01");
  const task: Task = {
    ...working,
    id: TaskId.parse("tsk_0123456789abcdefghjkmnpqb1"),
    conversationId: ConversationId.parse("cnv_0123456789abcdefghjkmnpqb1"),
    title: "Fast Aseprite sprite",
    brainOverride: {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    },
    activeBackupBrain: {
      kind: "api",
      providerId: provId,
      model: "deepseek/deepseek-r1",
    },
  };

  const view = rtl.render(
    <TasksPanel
      tasks={[task]}
      selectedTaskId={task.id}
      onSelectTask={() => {}}
      bots={[fixtures.boss]}
      providers={[{ id: provId, name: "OpenRouter" }]}
      messages={[]}
      clock={() => NOW}
    />,
  );
  const q = rtl.within(view.container);
  expect(
    q.getByTestId(`task-brain-override-badge-${task.id}`).textContent,
  ).toBe("gemini-4-helium:low · Antigravity");
  expect(
    q.getByTestId(`task-backup-brain-badge-${task.id}`).textContent,
  ).toContain("deepseek/deepseek-r1 · OpenRouter API");
  expect(q.getByTestId("task-thread-brain-override").textContent).toBe(
    "Brain: gemini-4-helium:low · Antigravity",
  );
  expect(q.getByTestId("task-thread-backup-brain").textContent).toBe(
    "Backup: deepseek/deepseek-r1 · OpenRouter API",
  );
});

test("paginates >200 settled tasks with full count, Show more, and auto-expands to selected older task", () => {
  const { working } = makeTasks();
  const settledTasks: Task[] = [];
  for (let i = 0; i < 210; i++) {
    const suffix = String(i).padStart(4, "0");
    settledTasks.push({
      id: TaskId.parse(`tsk_0123456789abcdefghj${suffix}`),
      userId: working.userId,
      botId: fixtures.boss.id,
      conversationId: ConversationId.parse(`cnv_0123456789abcdefghj${suffix}`),
      title: `Settled history item ${i}`,
      prompt: "done",
      state: "settled",
      lastRunStatus: "succeeded",
      createdBy: { kind: "user" },
      createdAt: NOW - (i + 1) * 60_000,
      updatedAt: NOW - (i + 1) * 60_000,
      settledAt: NOW - (i + 1) * 60_000,
    });
  }

  const view = rtl.render(
    <TasksPanel
      tasks={[working, ...settledTasks]}
      selectedTaskId={working.id}
      onSelectTask={() => {}}
      bots={[fixtures.boss]}
      clock={() => NOW}
    />,
  );
  const q = rtl.within(view.container);
  const toggle = q.getByRole("button", { name: /Settled \(210\)/ });
  rtl.fireEvent.click(toggle);

  const list = q.getByRole("list", { name: "Settled tasks" });
  expect(list.querySelectorAll("li")).toHaveLength(50);
  const showMore = q.getByRole("button", {
    name: "Show more (160 remaining)",
  });
  rtl.fireEvent.click(showMore);
  expect(list.querySelectorAll("li")).toHaveLength(100);
  expect(
    q.getByRole("button", { name: "Show more (110 remaining)" }),
  ).toBeTruthy();
  rtl.cleanup();

  // Selecting an older settled task beyond the first page keeps it rendered in the list.
  const olderTask = settledTasks[120];
  expect(olderTask).toBeDefined();
  const deepView = rtl.render(
    <TasksPanel
      tasks={settledTasks}
      selectedTaskId={olderTask?.id}
      onSelectTask={() => {}}
      bots={[fixtures.boss]}
      clock={() => NOW}
    />,
  );
  const dq = rtl.within(deepView.container);
  const deepList = dq.getByRole("list", { name: "Settled tasks" });
  expect(
    rtl.within(deepList).getByText("Settled history item 120"),
  ).toBeTruthy();
});
