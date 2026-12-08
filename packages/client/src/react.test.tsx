import { afterEach, describe, expect, test } from "bun:test";
import type { ConversationId } from "@bokybot/protocol";
import {
  FakeHub,
  type FakeHubOptions,
  fixtures,
} from "@bokybot/protocol/testing";
import { StrictMode } from "react";
import { rtl, withDom } from "../testing/rtl.ts";
import { sleep, waitFor } from "../testing/wait.ts";
import { HubClient, type HubClientOptions } from "./client.ts";
import {
  HubProvider,
  useActiveRun,
  useChatApprovals,
  useChatBrowserHelps,
  useChatDesktopHelps,
  useChatQuarantines,
  useChatScreenSessions,
  useChatSecretRequests,
  useConnection,
  useConnectionState,
  useConversationApprovals,
  useConversations,
  useDevices,
  useHubClient,
  useMessages,
  usePendingApprovals,
  useRoutedTasks,
  useRun,
  useTask,
  useTaskByConversation,
  useTasks,
  useTrace,
  useWorkingTaskCount,
} from "./react.ts";

withDom();

const { ids } = fixtures;

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
} satisfies Partial<HubClientOptions>;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

async function startHub(options: FakeHubOptions = {}) {
  const hub = await FakeHub.start(options);
  hubs.push(hub);
  return hub;
}

function makeClient(hub: FakeHub, extra: Partial<HubClientOptions> = {}) {
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    ...FAST,
    ...extra,
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

const history = (): FakeHubOptions => ({
  initialEvents: fixtures.events.slice(0, 17) as never,
});

function Probe({
  conversationId,
  runId,
}: {
  conversationId?: ConversationId;
  runId?: string;
}) {
  const state = useConnectionState();
  const conversations = useConversations();
  const messages = useMessages(conversationId);
  const active = useActiveRun(conversationId);
  const run = useRun(runId);
  const trace = useTrace(runId);
  const devices = useDevices();
  const pending = usePendingApprovals();
  const convoApprovals = useConversationApprovals(conversationId);
  return (
    <div>
      <span data-testid="state">{state}</span>
      <span data-testid="conversations">
        {conversations.map((c) => c.title).join("|")}
      </span>
      <span data-testid="messages">
        {messages.map((m) => `${m.role}:${m.text}`).join("|")}
      </span>
      <span data-testid="active">{active ? active.status : "none"}</span>
      <span data-testid="run">{run ? run.status : "none"}</span>
      <span data-testid="trace">{trace.length}</span>
      <span data-testid="devices">
        {devices.map((d) => `${d.name}:${d.status}`).join("|")}
      </span>
      <span data-testid="pending">{pending.length}</span>
      <span data-testid="convo-approvals">
        {convoApprovals.map((a) => `${a.tool}:${a.status}`).join("|")}
      </span>
    </div>
  );
}

const text = (view: ReturnType<typeof rtl.render>, id: string) =>
  view.getByTestId(id).textContent;

describe("hooks", () => {
  test("connection state, conversations, messages, trace, run and devices", async () => {
    const hub = await startHub(history());
    const client = makeClient(hub);
    const view = rtl.render(
      <HubProvider client={client}>
        <Probe conversationId={ids.conversation} runId={ids.run} />
      </HubProvider>,
    );
    // Starts connecting by itself.
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));
    expect(text(view, "conversations")).toBe("Files on the VM");
    expect(text(view, "messages")).toBe(
      `user:${fixtures.userMessage.text}|assistant:${fixtures.answer.text}`,
    );
    expect(text(view, "active")).toBe("none");
    expect(text(view, "run")).toBe("succeeded");
    expect(text(view, "trace")).toBe(String(fixtures.traceSteps.length));
    expect(text(view, "devices")).toBe("Sarel's PC:online");
    expect(text(view, "pending")).toBe("0");
  });

  test("a pending approval reaches its conversation, and the answer resolves it (U-14)", async () => {
    // The stream up to (not including) the resolution: the ask is still waiting, which
    // is the state the chat card exists for.
    const hub = await startHub({
      initialEvents: fixtures.events.slice(0, 11) as never,
    });
    const client = makeClient(hub);
    const view = rtl.render(
      <HubProvider client={client}>
        <Probe conversationId={ids.conversation} runId={ids.run} />
      </HubProvider>,
    );
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));
    expect(text(view, "pending")).toBe("1");
    expect(text(view, "convo-approvals")).toBe("files_write:pending");

    // What the card sends: the decision with the approval's own argsHash (H-13).
    await rtl.act(async () => {
      await client.approvalRespond({
        approvalId: fixtures.approval.id,
        decision: "approve",
        argsHash: fixtures.approval.argsHash,
        scope: "once",
      });
    });
    await rtl.waitFor(() =>
      expect(text(view, "convo-approvals")).toBe("files_write:approved"),
    );
    expect(text(view, "pending")).toBe("0");
    // The decided card stays in the conversation's list, so the chat can show it.
    expect(text(view, "convo-approvals")).toBe("files_write:approved");
  });

  test("live updates re-render: a chat, its active run, its answer", async () => {
    const hub = await startHub({ stepDelayMs: 30 });
    const client = makeClient(hub);
    const view = rtl.render(
      <HubProvider client={client}>
        <ChatProbe />
      </HubProvider>,
    );
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));

    await rtl.act(async () => {
      await client.chatSend({ botId: ids.boss, text: "hello from the test" });
    });
    await rtl.waitFor(() => expect(text(view, "active")).not.toBe("none"));
    await rtl.waitFor(() => expect(text(view, "active")).toBe("none"), {
      timeout: 3000,
    });
    expect(text(view, "messages")).toBe(
      `user:hello from the test|assistant:${fixtures.answer.text}`,
    );
    expect(Number(text(view, "trace"))).toBe(7);
  });

  test("a component re-renders only when its own slice changed", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    let renders = 0;
    function Counting() {
      useConversations();
      renders++;
      return null;
    }
    rtl.render(
      <HubProvider client={client}>
        <Counting />
      </HubProvider>,
    );
    await waitFor(() => client.state === "live");
    await sleep(20);
    const settled = renders;

    // A device event doesn't touch the conversation list.
    await rtl.act(async () => {
      hub.emit({ type: "device.updated", data: { device: fixtures.pc } });
      await waitFor(() => client.store.getState().lastSeq === 1);
    });
    expect(renders).toBe(settled);

    // A conversation does.
    await rtl.act(async () => {
      hub.emit({
        type: "conversation.created",
        data: { conversation: fixtures.conversation },
      });
      await waitFor(() => client.store.getState().lastSeq === 2);
    });
    expect(renders).toBeGreaterThan(settled);
  });

  test("hooks return stable references and shared empty values for missing ids", () => {
    const client = new HubClient({
      url: "ws://localhost:1/ws/client",
      token: "t",
      cache: false,
    });
    const seen: unknown[][] = [];
    function Empty({ n }: { n: number }) {
      seen.push([
        n,
        useMessages(undefined),
        useMessages(ids.conversation),
        useTrace(null),
        useTrace("run_missing001"),
        useConversations(),
        useDevices(),
      ]);
      return null;
    }
    const view = rtl.render(
      <HubProvider client={client} autoConnect={false}>
        <Empty n={1} />
      </HubProvider>,
    );
    view.rerender(
      <HubProvider client={client} autoConnect={false}>
        <Empty n={2} />
      </HubProvider>,
    );
    const [a, b] = seen as [unknown[], unknown[]];
    for (let i = 1; i < a.length; i++) expect(b[i]).toBe(a[i]);
    expect(a[1]).toBe(a[2]); // both "no messages": the same frozen array
    expect(a[3]).toBe(a[4]);
    expect(a[1]).toEqual([]);
  });

  test("useHubClient outside a provider is a clear error", () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      expect(() => rtl.render(<Probe />)).toThrow("HubProvider");
    } finally {
      console.error = quiet;
    }
  });

  test("useHubClient gives the client, to send with", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    let got: HubClient | undefined;
    function Grab() {
      got = useHubClient();
      return null;
    }
    rtl.render(
      <HubProvider client={client}>
        <Grab />
      </HubProvider>,
    );
    expect(got).toBe(client);
  });

  test("unmounting the provider closes the client", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const view = rtl.render(
      <HubProvider client={client}>
        <Probe />
      </HubProvider>,
    );
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));
    view.unmount();
    await waitFor(() => client.state === "closed");
    await waitFor(() => hub.connectionCount("client") === 0);
  });

  test("autoConnect={false} leaves the lifecycle to the caller", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const view = rtl.render(
      <HubProvider client={client} autoConnect={false}>
        <Probe />
      </HubProvider>,
    );
    await sleep(50);
    expect(text(view, "state")).toBe("closed");
    expect(hub.connectionCount("client")).toBe(0);
    await rtl.act(async () => {
      await client.connect();
    });
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));
    view.unmount();
    expect(client.state).toBe("live"); // not ours to close
  });

  test("StrictMode's mount-unmount-mount ends with one live connection", async () => {
    const hub = await startHub(history());
    const client = makeClient(hub);
    const view = rtl.render(
      <StrictMode>
        <HubProvider client={client}>
          <Probe />
        </HubProvider>
      </StrictMode>,
    );
    await rtl.waitFor(() => expect(text(view, "state")).toBe("live"));
    await sleep(50);
    expect(hub.connectionCount("client")).toBe(1);
    expect(text(view, "conversations")).toBe("Files on the VM");
  });

  test("a refused token shows as auth_failed, with the error, and nothing is retried", async () => {
    const hub = await startHub();
    const client = makeClient(hub, { token: "wrong" });
    function Failure() {
      const c = useConnection();
      return (
        <span data-testid="failure">
          {c.state}:{String(c.error?.code)}
        </span>
      );
    }
    const view = rtl.render(
      <HubProvider client={client}>
        <Failure />
      </HubProvider>,
    );
    await rtl.waitFor(() =>
      expect(text(view, "failure")).toBe("auth_failed:-32000"),
    );
    await sleep(100);
    expect(
      hub.received.filter((c) => c.method === "client.hello"),
    ).toHaveLength(1);
  });

  test("message text is handed over as plain text, never interpreted", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const evil = `<img src=x onerror="window.__pwned = true">`;
    hub.emit({
      type: "conversation.created",
      data: { conversation: fixtures.conversation },
    });
    hub.emit({
      type: "message.created",
      data: { message: { ...fixtures.answer, text: evil } },
    });
    const view = rtl.render(
      <HubProvider client={client}>
        <Probe conversationId={ids.conversation} />
      </HubProvider>,
    );
    await rtl.waitFor(() =>
      expect(text(view, "messages")).toBe(`assistant:${evil}`),
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect((globalThis as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  test("task hooks track live task.updated and task.deleted events and return stable empties", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    function TaskProbe() {
      const tasks = useTasks();
      const task = useTask(fixtures.taskWorking.id);
      const byConv = useTaskByConversation(fixtures.taskWorking.conversationId);
      const workingCount = useWorkingTaskCount();
      return (
        <div>
          <span data-testid="t-titles">
            {tasks.map((t) => `${t.id}:${t.state}`).join("|")}
          </span>
          <span data-testid="t-state">{task?.state ?? "none"}</span>
          <span data-testid="t-byconv">{byConv?.id ?? "none"}</span>
          <span data-testid="t-working">{workingCount}</span>
        </div>
      );
    }
    const view = rtl.render(
      <HubProvider client={client}>
        <TaskProbe />
      </HubProvider>,
    );
    await waitFor(() => client.state === "live");
    expect(text(view, "t-titles")).toBe("");
    expect(text(view, "t-working")).toBe("0");

    hub.emit({
      type: "task.updated",
      data: { task: fixtures.task },
    });
    hub.emit({
      type: "task.updated",
      data: { task: fixtures.taskWorking },
    });

    await rtl.waitFor(() => {
      expect(text(view, "t-titles")).toBe(
        `${fixtures.taskWorking.id}:working|${fixtures.task.id}:settled`,
      );
      expect(text(view, "t-state")).toBe("working");
      expect(text(view, "t-byconv")).toBe(fixtures.taskWorking.id);
      expect(text(view, "t-working")).toBe("1");
    });

    hub.emit({
      type: "task.deleted",
      data: { taskId: fixtures.taskWorking.id, userId: ids.owner },
    });
    await rtl.waitFor(() => {
      expect(text(view, "t-titles")).toBe(`${fixtures.task.id}:settled`);
      expect(text(view, "t-state")).toBe("none");
      expect(text(view, "t-working")).toBe("0");
    });
  });

  test("useChat* hooks surface routed task interactive cards live and clear on resolution", async () => {
    const hub = await startHub();
    const client = makeClient(hub);
    const mainConv = {
      ...fixtures.conversation,
      kind: "main" as const,
      title: "Boss",
    };
    const taskConv = {
      ...fixtures.conversation,
      id: fixtures.taskWorking.conversationId,
      kind: "topic" as const,
      title: fixtures.taskWorking.title,
    };
    const routedTask = {
      ...fixtures.taskWorking,
      sourceConversationId: mainConv.id,
    };

    function ChatCardsProbe() {
      const routed = useRoutedTasks(mainConv.id);
      const approvals = useChatApprovals(mainConv.id);
      const secrets = useChatSecretRequests(mainConv.id);
      const browserHelps = useChatBrowserHelps(mainConv.id);
      const desktopHelps = useChatDesktopHelps(mainConv.id);
      const quarantines = useChatQuarantines(mainConv.id);
      const screenSessions = useChatScreenSessions(mainConv.id);
      return (
        <div>
          <span data-testid="c-routed">
            {routed.map((t) => t.id).join(",")}
          </span>
          <span data-testid="c-approvals">
            {approvals.map((a) => `${a.id}:${a.status}`).join(",")}
          </span>
          <span data-testid="c-secrets">
            {secrets.map((r) => r.id).join(",")}
          </span>
          <span data-testid="c-browser">
            {browserHelps.map((h) => h.id).join(",")}
          </span>
          <span data-testid="c-desktop">
            {desktopHelps.map((h) => h.id).join(",")}
          </span>
          <span data-testid="c-quarantines">
            {quarantines.map((q) => q.id).join(",")}
          </span>
          <span data-testid="c-screen">
            {screenSessions.map((g) => g.conversationId).join(",")}
          </span>
        </div>
      );
    }

    const view = rtl.render(
      <HubProvider client={client}>
        <ChatCardsProbe />
      </HubProvider>,
    );
    await waitFor(() => client.state === "live");

    const taskRun = {
      ...fixtures.run,
      id: "run_taskhk001" as typeof fixtures.run.id,
      conversationId: taskConv.id,
      trigger: "task" as const,
      status: "running" as const,
    };
    const taskApproval = {
      ...fixtures.approval,
      conversationId: taskConv.id,
      runId: taskRun.id,
      status: "pending" as const,
    };
    const taskSecret = {
      ...fixtures.secretRequest,
      conversationId: taskConv.id,
      runId: taskRun.id,
      status: "pending" as const,
    };
    const future = Date.now() + 600_000;
    const taskBrowser = {
      ...fixtures.browserHelp,
      conversationId: taskConv.id,
      runId: taskRun.id,
      status: "waiting" as const,
      expiresAt: future,
    };
    const taskDesktop = {
      ...fixtures.desktopHelp,
      conversationId: taskConv.id,
      runId: taskRun.id,
      status: "waiting" as const,
      expiresAt: future,
    };
    const taskQuarantine = {
      ...fixtures.quarantine,
      runId: taskRun.id,
      status: "pending" as const,
      expiresAt: future,
    };

    hub.emit({
      type: "conversation.created",
      data: { conversation: mainConv },
    });
    hub.emit({
      type: "conversation.created",
      data: { conversation: taskConv },
    });
    hub.emit({ type: "task.updated", data: { task: routedTask } });
    hub.emit({ type: "run.started", data: { run: taskRun } });
    hub.emit({
      type: "approval.requested",
      data: { approval: taskApproval },
    });
    hub.emit({ type: "secret.requested", data: { request: taskSecret } });
    hub.emit({ type: "browser.help", data: { help: taskBrowser } });
    hub.emit({ type: "desktop.help", data: { help: taskDesktop } });
    hub.emit({
      type: "secret.quarantined",
      data: { quarantine: taskQuarantine },
    });
    hub.emit({
      type: "screen_session.changed",
      data: {
        deviceId: ids.pc,
        botId: ids.boss,
        conversationId: taskConv.id,
        expiresAt: Date.now() + 60_000,
      },
    });

    await rtl.waitFor(() => {
      expect(text(view, "c-routed")).toBe(routedTask.id);
      expect(text(view, "c-approvals")).toBe(`${taskApproval.id}:pending`);
      expect(text(view, "c-secrets")).toBe(taskSecret.id);
      expect(text(view, "c-browser")).toBe(taskBrowser.id);
      expect(text(view, "c-desktop")).toBe(taskDesktop.id);
      expect(text(view, "c-quarantines")).toBe(taskQuarantine.id);
      expect(text(view, "c-screen")).toBe(taskConv.id);
    });

    hub.emit({
      type: "approval.resolved",
      data: {
        approval: {
          ...taskApproval,
          status: "approved",
          decidedAt: Date.now(),
        },
      },
    });
    await rtl.waitFor(() => {
      expect(text(view, "c-approvals")).toBe("");
    });
  });
});

/** Shows the first conversation, whichever it is. */
function ChatProbe() {
  const conversations = useConversations();
  const id = conversations[0]?.id;
  const messages = useMessages(id);
  const active = useActiveRun(id);
  const state = useConnectionState();
  const runId = messages.find((m) => m.runId)?.runId ?? active?.id;
  const trace = useTrace(runId);
  return (
    <div>
      <span data-testid="state">{state}</span>
      <span data-testid="messages">
        {messages.map((m) => `${m.role}:${m.text}`).join("|")}
      </span>
      <span data-testid="active">{active ? active.status : "none"}</span>
      <span data-testid="trace">{trace.length}</span>
    </div>
  );
}
