/**
 * Integration tests for surfacing background task interactive cards into the owning bot's
 * main/source chat (`FlowCards`, `ConversationPane`, `ChatTab`, `BotList`, `BarFooter`,
 * `TakeoverOverlay`, and `useDesktopHandoffs`) over `App` + `HubClient` + `FakeHub`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Approval,
  type Bot,
  BotId,
  type BrowserHelp,
  ConversationId,
  type DesktopHelp,
  type Message,
  QuarantineId,
  quarantinePlaceholder,
  RunId,
  type SecretQuarantine,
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

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];
let savedWindowOpen: typeof window.open | undefined;
let savedFetch: typeof globalThis.fetch | undefined;

afterEach(async () => {
  if (savedWindowOpen !== undefined) {
    window.open = savedWindowOpen;
    savedWindowOpen = undefined;
  }
  if (savedFetch !== undefined) {
    globalThis.fetch = savedFetch;
    savedFetch = undefined;
  }
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  window.localStorage.clear();
  window.sessionStorage.clear();
});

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

describe("background task interactive cards in bot chat (UI integration)", () => {
  test("surfaces all 6 card types in 0-message chat, persists sudo past newer chat messages, prevents XSS, shows handoff bot, and dispatches exact RPCs", async () => {
    const NOW = Date.now();
    const helperBot: Bot = {
      ...f.boss,
      id: BotId.parse("bot_helper01"),
      name: "Helper<script>alert(1)</script>",
      primary: undefined,
    };
    const mainConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mainboss1"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: NOW - 30_000,
      updatedAt: NOW - 30_000,
    };
    const taskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_taskrun01"),
      botId: helperBot.id,
      kind: "topic" as const,
      title: "Task topic",
      createdAt: NOW - 20_000,
      updatedAt: NOW - 20_000,
    };
    const taskRun = {
      ...f.run,
      id: RunId.parse("run_taskflow01"),
      botId: helperBot.id,
      conversationId: taskConv.id,
      trigger: "task" as const,
      status: "running" as const,
      startedAt: NOW - 20_000,
      finishedAt: undefined,
    };
    const handedOffTask: Task = {
      id: TaskId.parse("tsk_flow0001"),
      userId: f.ids.owner,
      // Assigned to helperBot (different from Boss, whose main chat owns sourceConversationId).
      botId: helperBot.id,
      conversationId: taskConv.id,
      sourceConversationId: mainConv.id,
      title: "Deploy <img src=x onerror=alert(1)> app",
      prompt: "Deploy the app and wait for checks",
      state: "working",
      lastRunId: taskRun.id,
      lastRunStatus: "running",
      createdBy: { kind: "bot", botId: f.boss.id },
      createdAt: NOW - 20_000,
      updatedAt: NOW - 15_000,
    };

    const initialEvents: NewEvent[] = [
      {
        seq: 1,
        ts: NOW - 30_000,
        type: "conversation.created",
        data: { conversation: mainConv },
      },
      {
        seq: 2,
        ts: NOW - 20_000,
        type: "conversation.created",
        data: { conversation: taskConv },
      },
      { seq: 3, ts: NOW - 20_000, type: "run.started", data: { run: taskRun } },
      {
        seq: 4,
        ts: NOW - 15_000,
        type: "task.updated",
        data: { task: handedOffTask },
      },
    ];

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, helperBot],
      devices: [f.pc],
      tasks: [handedOffTask],
      now: () => NOW,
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
    client.botList = async () => ({ bots: [f.boss, helperBot] });

    const calls = {
      approvalRespond: [] as unknown[],
      takeoverStart: [] as unknown[],
      desktopHelpFinish: [] as unknown[],
      quarantineDiscard: [] as string[],
      screenSessionEnd: [] as unknown[],
    };
    const origApprovalRespond = client.approvalRespond.bind(client);
    client.approvalRespond = async (input) => {
      calls.approvalRespond.push(input);
      return origApprovalRespond(input);
    };
    const origScreenSessionEnd = client.screenSessionEnd.bind(client);
    client.screenSessionEnd = async (input) => {
      calls.screenSessionEnd.push(input);
      return origScreenSessionEnd(input);
    };
    client.takeoverStart = async (input) => {
      calls.takeoverStart.push(input);
      return {
        viewport: input.viewport,
        frame: undefined,
      } as never;
    };
    client.takeoverLeave = async () => ({ ok: true }) as never;
    client.desktopHelpFinish = async (helpId, outcome) => {
      calls.desktopHelpFinish.push({ helpId, outcome });
      hub.emit({
        type: "desktop.help",
        data: {
          help: {
            ...desktopHelp,
            status: outcome === "done" ? "done" : "cancelled",
          },
        },
      });
      return { ok: true } as never;
    };
    client.secretDiscard = async (id) => {
      calls.quarantineDiscard.push(id);
      hub.emit({
        type: "secret.quarantineResolved",
        data: {
          quarantine: {
            ...quarantine,
            status: "discarded",
            resolvedAt: NOW,
          },
        },
      });
      return { status: "discarded" };
    };

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={mainConv.id}
        initialBots={[f.boss, helperBot]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    const taskApproval: Approval = {
      ...f.approval,
      id: "apr_taskflow01" as Approval["id"],
      runId: taskRun.id,
      conversationId: taskConv.id,
      createdAt: NOW - 10_000,
      expiresAt: NOW + 15 * 60_000,
    };
    const taskSudoSecret: SecretRequest = {
      id: SecretRequestId.parse("srq_tasksudo01"),
      userId: f.ids.owner,
      botId: helperBot.id,
      runId: taskRun.id,
      conversationId: taskConv.id,
      callId: ToolCallId.parse("call_tasksudo01"),
      label: "Sudo password",
      purpose: "Install packages",
      use: { kind: "sudo", deviceId: f.ids.pc },
      tainted: false,
      status: "pending",
      createdAt: NOW - 9_000,
      expiresAt: NOW + 15 * 60_000,
    };
    const browserHelp: BrowserHelp = {
      ...f.browserHelp,
      id: "bhp_taskflow01" as BrowserHelp["id"],
      runId: taskRun.id,
      conversationId: taskConv.id,
      botId: helperBot.id,
      createdAt: NOW - 8_000,
      expiresAt: NOW + 10 * 60_000,
    };
    const desktopHelp: DesktopHelp = {
      ...f.desktopHelp,
      id: "dhf_taskflow01" as DesktopHelp["id"],
      runId: taskRun.id,
      conversationId: taskConv.id,
      botId: helperBot.id,
      createdAt: NOW - 7_000,
      expiresAt: NOW + 10 * 60_000,
    };
    const quarantineId = QuarantineId.parse("q_taskflow01");
    const quarantine: SecretQuarantine = {
      ...f.quarantine,
      id: quarantineId,
      runId: taskRun.id,
      botId: helperBot.id,
      placeholder: quarantinePlaceholder("OpenAI-style key", quarantineId),
      createdAt: NOW - 6_000,
      expiresAt: NOW + 24 * 60 * 60_000,
    };

    hub.emit({ type: "approval.requested", data: { approval: taskApproval } });
    hub.emit({ type: "secret.requested", data: { request: taskSudoSecret } });
    hub.emit({ type: "browser.help", data: { help: browserHelp } });
    hub.emit({ type: "desktop.help", data: { help: desktopHelp } });
    hub.emit({ type: "secret.quarantined", data: { quarantine } });
    hub.emit({
      type: "screen_session.changed",
      data: {
        deviceId: f.ids.pc,
        botId: helperBot.id,
        conversationId: taskConv.id,
        expiresAt: NOW + 10 * 60_000,
      },
    });

    // All 6 cards appear directly inside the 0-message target chat!
    const frames = await until(() => {
      const list = q.queryAllByTestId(`task-card-${handedOffTask.id}`);
      return list.length === 6 ? list : undefined;
    }, "6 task-card wrappers in 0-message chat");

    expect(q.queryByText("No messages yet.")).toBeNull();
    expect(q.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(q.getByRole("region", { name: "Secret requested" })).toBeTruthy();
    expect(q.getByRole("button", { name: "Take over" })).toBeTruthy();
    expect(q.getByRole("button", { name: "Open desktop" })).toBeTruthy();
    expect(q.getByRole("region", { name: "Held secret" })).toBeTruthy();
    expect(q.getByRole("region", { name: "Screen control" })).toBeTruthy();

    // Task header shows sanitized title, "Background task", assigned bot pill, and zero <svg>/<img>.
    for (const frame of frames) {
      expect(frame.textContent).toContain("Background task");
      expect(frame.textContent).toContain(
        "Deploy <img src=x onerror=alert(1)> app",
      );
      expect(frame.textContent).toContain("Helper<script>alert(1)</script>");
      expect(frame.querySelector("svg, img, script")).toBeNull();
    }

    // Newer unrelated user message in main chat must NOT hide the pending mirrored task sudo card!
    const newerUserMsg: Message = {
      ...f.userMessage,
      id: "msg_newer001" as Message["id"],
      conversationId: mainConv.id,
      text: "Hey Boss, how's it going?",
      createdAt: NOW - 1_000,
    };
    hub.emit({ type: "message.created", data: { message: newerUserMsg } });
    await until(
      () => q.queryAllByText("Hey Boss, how's it going?").length >= 2,
      "newer user message",
    );
    expect(q.getByRole("region", { name: "Secret requested" })).toBeTruthy();

    // 1. Desktop handoff via Open desktop -> Done -> desktopHelpFinish(id, "done")
    savedWindowOpen = window.open;
    savedFetch = globalThis.fetch;
    window.open = (() => ({ closed: false })) as unknown as typeof window.open;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => ({ path: `/desktop/${desktopHelp.boxId}/` }),
      }) as unknown as Response) as unknown as typeof fetch;
    rtl.fireEvent.click(q.getByRole("button", { name: "Open desktop" }));
    const doneBtn = await until(
      () => q.queryByRole("button", { name: "Done" }),
      "Done button after Open desktop",
    );
    rtl.fireEvent.click(doneBtn);
    await until(
      () => calls.desktopHelpFinish.length === 1,
      "desktopHelpFinish RPC",
    );
    expect(calls.desktopHelpFinish[0]).toEqual({
      helpId: desktopHelp.id,
      outcome: "done",
    });

    // 2. Browser takeover -> mounts Live view overlay and calls takeoverStart with help.id
    rtl.fireEvent.click(q.getByRole("button", { name: "Take over" }));
    await until(
      () => q.queryByLabelText("Live view"),
      "TakeoverOverlay Live view",
    );
    expect(calls.takeoverStart).toHaveLength(1);
    expect(calls.takeoverStart[0]).toMatchObject({ helpId: browserHelp.id });
    rtl.fireEvent.click(q.getByRole("button", { name: "Stop watching" }));

    // 3. ScreenSessionNotice -> Stop passes the task's conversationId (not mainConv.id)
    rtl.fireEvent.click(q.getByRole("button", { name: "Stop" }));
    await until(
      () => calls.screenSessionEnd.length === 1,
      "screenSessionEnd RPC",
    );
    expect(calls.screenSessionEnd[0]).toEqual({
      deviceId: f.ids.pc,
      conversationId: taskConv.id,
    });

    // 4. Held secret quarantine -> Discard resolves via quarantineDiscard(id)
    rtl.fireEvent.click(q.getByRole("button", { name: "Discard" }));
    await until(
      () => calls.quarantineDiscard.length === 1,
      "quarantineDiscard RPC",
    );
    expect(calls.quarantineDiscard[0]).toBe(quarantine.id);

    // 5. Approval -> Approve calls approvalRespond with exact approvalId & argsHash
    rtl.fireEvent.click(q.getByRole("button", { name: "Approve" }));
    await until(
      () => calls.approvalRespond.length === 1,
      "approvalRespond RPC",
    );
    expect(calls.approvalRespond[0]).toEqual({
      approvalId: taskApproval.id,
      decision: "approve",
      argsHash: taskApproval.argsHash,
      scope: "once",
    });
    await until(
      () => q.queryByRole("button", { name: "Approve" }) === null,
      "approval resolved",
    );

    // 6. Secret request -> Cancel sends secret.cancel with requestId and clears pending sudo card
    rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    await until(
      () => q.queryByRole("button", { name: "Cancel" }) === null,
      "secret request cancelled",
    );
  });

  test("starting draft state surfaces unattached task cards and updates unread / review / attention dots", async () => {
    const NOW = Date.now();
    const workerBot: Bot = {
      ...f.boss,
      id: BotId.parse("bot_worker01"),
      name: "WorkerBot",
      primary: undefined,
    };
    const mainConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_bossmain1"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: NOW - 30_000,
      updatedAt: NOW - 30_000,
    };
    const unattachedTaskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_unatt01"),
      botId: workerBot.id,
      kind: "topic" as const,
      title: "Unattached worker task",
      createdAt: NOW - 15_000,
      updatedAt: NOW - 15_000,
    };
    const unattachedTask: Task = {
      id: TaskId.parse("tsk_unatt01"),
      userId: f.ids.owner,
      botId: workerBot.id,
      conversationId: unattachedTaskConv.id,
      sourceConversationId: undefined,
      title: "Build release",
      prompt: "Build artifacts",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: NOW - 15_000,
      updatedAt: NOW - 10_000,
    };

    // Note: workerBot has ZERO non-task conversations at startup!
    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, workerBot],
      devices: [f.pc],
      tasks: [unattachedTask],
      now: () => NOW,
      initialEvents: [
        {
          seq: 1,
          ts: NOW - 30_000,
          type: "conversation.created",
          data: { conversation: mainConv },
        },
        {
          seq: 2,
          ts: NOW - 15_000,
          type: "conversation.created",
          data: { conversation: unattachedTaskConv },
        },
        {
          seq: 3,
          ts: NOW - 10_000,
          type: "task.updated",
          data: { task: unattachedTask },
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
    client.botList = async () => ({ bots: [f.boss, workerBot] });

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={mainConv.id}
        initialBots={[f.boss, workerBot]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    const workerApproval: Approval = {
      ...f.approval,
      id: "apr_unatt001" as Approval["id"],
      conversationId: unattachedTaskConv.id,
      createdAt: NOW - 5_000,
      expiresAt: NOW + 15 * 60_000,
    };
    hub.emit({
      type: "approval.requested",
      data: { approval: workerApproval },
    });

    const workerRow = await until(
      () => view.container.querySelector(`[data-bot-row="${workerBot.id}"]`),
      "workerBot row",
    );
    await until(
      () =>
        workerRow.querySelector(".bg-amber-500") !== null &&
        workerRow.querySelector(".bg-accent") !== null &&
        q.queryByTestId("tasks-attention-dot") !== null,
      "review dot, unread dot, and BarFooter tasks-attention-dot",
    );
    const rowButton = workerRow.querySelector("button");
    if (!rowButton) throw new Error("Missing workerBot button");
    expect(rowButton.getAttribute("aria-label")).toContain("1 unread");

    // Click WorkerBot -> enters `starting` draft state (no main conversation yet), still renders card!
    rtl.fireEvent.click(rowButton);
    await until(
      () => q.queryByTestId(`task-card-${unattachedTask.id}`),
      "task card in starting draft state",
    );
    expect(q.getByRole("button", { name: "Approve" })).toBeTruthy();

    // Unread cleared when opened, while review & attention dots remain until resolved.
    await until(
      () => workerRow.querySelector(".bg-accent") === null,
      "unread cleared",
    );
    expect(workerRow.querySelector(".bg-amber-500")).not.toBeNull();
    expect(q.queryByTestId("tasks-attention-dot")).not.toBeNull();

    // Resolving clears both review dot and BarFooter attention dot.
    rtl.fireEvent.click(q.getByRole("button", { name: "Approve" }));
    await until(
      () =>
        q.queryByTestId("tasks-attention-dot") === null &&
        workerRow.querySelector(".bg-amber-500") === null,
      "review and attention dots cleared",
    );
  });

  test("Open task navigates to Tasks tab cleanly, dual-view sync works both ways, concurrent tasks stay distinct, and all 5 card types light BarFooter attention dot", async () => {
    const NOW = Date.now();
    const otherBot: Bot = {
      ...f.boss,
      id: BotId.parse("bot_other001"),
      name: "OtherBot",
      primary: undefined,
    };
    const mainConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_bossmain2"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: NOW - 40_000,
      updatedAt: NOW - 40_000,
    };
    const otherConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_othermain2"),
      botId: otherBot.id,
      kind: "main" as const,
      createdAt: NOW - 35_000,
      updatedAt: NOW - 35_000,
    };
    const taskConvA = {
      ...f.conversation,
      id: ConversationId.parse("cnv_conca001"),
      botId: f.boss.id,
      kind: "topic" as const,
      createdAt: NOW - 25_000,
      updatedAt: NOW - 25_000,
    };
    const taskConvB = {
      ...f.conversation,
      id: ConversationId.parse("cnv_concb001"),
      botId: f.boss.id,
      kind: "topic" as const,
      createdAt: NOW - 20_000,
      updatedAt: NOW - 20_000,
    };
    const runA = {
      ...f.run,
      id: RunId.parse("run_conca001"),
      botId: f.boss.id,
      conversationId: taskConvA.id,
      trigger: "task" as const,
      status: "running" as const,
      startedAt: NOW - 25_000,
      finishedAt: undefined,
    };
    const taskA: Task = {
      id: TaskId.parse("tsk_conca001"),
      userId: f.ids.owner,
      botId: f.boss.id,
      conversationId: taskConvA.id,
      sourceConversationId: mainConv.id,
      title: "Task Alpha",
      prompt: "First concurrent task",
      state: "working",
      lastRunId: runA.id,
      lastRunStatus: "running",
      createdBy: { kind: "user" },
      createdAt: NOW - 25_000,
      updatedAt: NOW - 25_000,
    };
    const taskB: Task = {
      id: TaskId.parse("tsk_concb001"),
      userId: f.ids.owner,
      botId: f.boss.id,
      conversationId: taskConvB.id,
      sourceConversationId: mainConv.id,
      title: "Task Beta",
      prompt: "Second concurrent task",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: NOW - 20_000,
      updatedAt: NOW - 20_000,
    };

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, otherBot],
      devices: [f.pc],
      tasks: [taskA, taskB],
      now: () => NOW,
      initialEvents: [
        {
          seq: 1,
          ts: NOW - 40_000,
          type: "conversation.created",
          data: { conversation: mainConv },
        },
        {
          seq: 2,
          ts: NOW - 35_000,
          type: "conversation.created",
          data: { conversation: otherConv },
        },
        {
          seq: 3,
          ts: NOW - 25_000,
          type: "conversation.created",
          data: { conversation: taskConvA },
        },
        {
          seq: 4,
          ts: NOW - 20_000,
          type: "conversation.created",
          data: { conversation: taskConvB },
        },
        { seq: 5, ts: NOW - 25_000, type: "run.started", data: { run: runA } },
        {
          seq: 6,
          ts: NOW - 25_000,
          type: "task.updated",
          data: { task: taskA },
        },
        {
          seq: 7,
          ts: NOW - 20_000,
          type: "task.updated",
          data: { task: taskB },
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
    client.botList = async () => ({ bots: [f.boss, otherBot] });

    // Start on Wiki tab (not Boss's chat) so cross-tab attention + unread/review cues can be verified.
    const view = rtl.render(
      <App
        client={client}
        initialTab="wiki"
        initialConversationId={otherConv.id}
        initialBots={[f.boss, otherBot]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    // Emit each of the 5 pending card types one by one while on Wiki tab and confirm tasks-attention-dot.
    const apprA: Approval = {
      ...f.approval,
      id: "apr_conca001" as Approval["id"],
      runId: runA.id,
      conversationId: taskConvA.id,
      createdAt: NOW - 10_000,
      expiresAt: NOW + 15 * 60_000,
    };
    hub.emit({ type: "approval.requested", data: { approval: apprA } });
    await until(
      () => q.queryByTestId("tasks-attention-dot") !== null,
      "attention dot for approval",
    );

    // Even while Wiki tab is open (then switching to OtherBot's chat), Boss shows unread & review dot.
    const bossRow = await until(
      () => view.container.querySelector(`[data-bot-row="${f.boss.id}"]`),
      "Boss bot row",
    );
    await until(
      () =>
        bossRow.querySelector(".bg-amber-500") !== null &&
        bossRow.querySelector(".bg-accent") !== null,
      "Boss review + unread dots while Wiki tab open",
    );
    const otherButton = view.container.querySelector(
      `[data-bot-row="${otherBot.id}"] button`,
    );
    if (!otherButton) throw new Error("Missing OtherBot row button");
    rtl.fireEvent.click(otherButton);
    expect(bossRow.querySelector(".bg-amber-500")).not.toBeNull();
    expect(bossRow.querySelector(".bg-accent")).not.toBeNull();

    // Open Boss's chat and emit second concurrent task's approval.
    const bossButton = bossRow.querySelector("button");
    if (!bossButton) throw new Error("Missing Boss row button");
    rtl.fireEvent.click(bossButton);

    const apprB: Approval = {
      ...f.approval,
      id: "apr_concb001" as Approval["id"],
      conversationId: taskConvB.id,
      createdAt: NOW - 8_000,
      expiresAt: NOW + 15 * 60_000,
    };
    hub.emit({ type: "approval.requested", data: { approval: apprB } });

    await until(
      () =>
        q.queryByTestId(`task-card-${taskA.id}`) !== null &&
        q.queryByTestId(`task-card-${taskB.id}`) !== null,
      "both concurrent task cards rendered together",
    );
    expect(q.getByTestId(`task-card-${taskA.id}`).textContent).toContain(
      "Task Alpha",
    );
    expect(q.getByTestId(`task-card-${taskB.id}`).textContent).toContain(
      "Task Beta",
    );

    // Click Open task → on Task Alpha -> switches to Tasks tab focused on Task Alpha, with NO "Background task" banner!
    const alphaCard = q.getByTestId(`task-card-${taskA.id}`);
    rtl.fireEvent.click(
      rtl.within(alphaCard).getByRole("button", { name: "Open task →" }),
    );
    await until(
      () => q.queryByRole("heading", { name: "Task Alpha" }),
      "Tasks tab focused on Task Alpha",
    );
    expect(view.container.textContent).not.toContain("Background task");

    // Resolve Task Alpha from Tasks tab -> clears in both Tasks tab and bot chat!
    rtl.fireEvent.click(q.getByRole("button", { name: "Approve" }));
    await until(
      () => q.queryByRole("button", { name: "Approve" }) === null,
      "Task Alpha approval cleared in Tasks tab",
    );

    const bossButtonAgain = view.container.querySelector(
      `[data-bot-row="${f.boss.id}"] button`,
    );
    if (!bossButtonAgain) throw new Error("Missing Boss row button");
    rtl.fireEvent.click(bossButtonAgain);
    await until(
      () => q.queryByTestId(`task-card-${taskA.id}`) === null,
      "Task Alpha cleared in bot chat after resolving in Tasks tab",
    );
    expect(q.queryByTestId(`task-card-${taskB.id}`)).not.toBeNull();

    // Clear apprB, then verify BarFooter tasks-attention-dot for secretRequest, browserHelp, desktopHelp, and quarantine!
    rtl.fireEvent.click(q.getByRole("button", { name: "Approve" }));
    await until(
      () => q.queryByTestId("tasks-attention-dot") === null,
      "attention dot cleared after all approvals resolved",
    );

    const sec: SecretRequest = {
      ...f.secretRequest,
      id: SecretRequestId.parse("srq_att0001"),
      conversationId: taskConvA.id,
      expiresAt: NOW + 15 * 60_000,
    };
    hub.emit({ type: "secret.requested", data: { request: sec } });
    await until(
      () => q.queryByTestId("tasks-attention-dot") !== null,
      "attention dot for secret",
    );
    hub.emit({
      type: "secret.resolved",
      data: { request: { ...sec, status: "cancelled", resolvedAt: NOW } },
    });
    await until(
      () => q.queryByTestId("tasks-attention-dot") === null,
      "attention dot cleared after secret",
    );

    const bhp: BrowserHelp = {
      ...f.browserHelp,
      id: "bhp_att0001" as BrowserHelp["id"],
      conversationId: taskConvA.id,
      expiresAt: NOW + 10 * 60_000,
    };
    hub.emit({ type: "browser.help", data: { help: bhp } });
    await until(
      () => q.queryByTestId("tasks-attention-dot") !== null,
      "attention dot for browserHelp",
    );
    hub.emit({
      type: "browser.help",
      data: { help: { ...bhp, status: "done" } },
    });
    await until(
      () => q.queryByTestId("tasks-attention-dot") === null,
      "attention dot cleared after browserHelp",
    );

    const dhf: DesktopHelp = {
      ...f.desktopHelp,
      id: "dhf_att0001" as DesktopHelp["id"],
      conversationId: taskConvA.id,
      expiresAt: NOW + 10 * 60_000,
    };
    hub.emit({ type: "desktop.help", data: { help: dhf } });
    await until(
      () => q.queryByTestId("tasks-attention-dot") !== null,
      "attention dot for desktopHelp",
    );
    hub.emit({
      type: "desktop.help",
      data: { help: { ...dhf, status: "done" } },
    });
    await until(
      () => q.queryByTestId("tasks-attention-dot") === null,
      "attention dot cleared after desktopHelp",
    );

    const qId = QuarantineId.parse("q_att0001");
    const qHold: SecretQuarantine = {
      ...f.quarantine,
      id: qId,
      runId: runA.id,
      placeholder: quarantinePlaceholder("OpenAI-style key", qId),
      expiresAt: NOW + 24 * 60 * 60_000,
    };
    hub.emit({ type: "secret.quarantined", data: { quarantine: qHold } });
    await until(
      () => q.queryByTestId("tasks-attention-dot") !== null,
      "attention dot for quarantine",
    );
    hub.emit({
      type: "secret.quarantineResolved",
      data: { quarantine: { ...qHold, status: "kept", resolvedAt: NOW } },
    });
    await until(
      () => q.queryByTestId("tasks-attention-dot") === null,
      "attention dot cleared after quarantine",
    );
  });

  test("mirrors a topic-spawned task's and a topic's approvals into the assigned bot's main chat with source labels, resolves the same approvalId, and lights the bot row", async () => {
    const NOW = Date.now();
    const helperBot: Bot = {
      ...f.boss,
      id: BotId.parse("bot_mirror001"),
      name: "MirrorHelper",
      primary: undefined,
    };
    const bossMain = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mirbossm1"),
      botId: f.boss.id,
      kind: "main" as const,
      createdAt: NOW - 50_000,
      updatedAt: NOW - 50_000,
    };
    const bossTopic = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mirbosst1"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Planning",
      createdAt: NOW - 45_000,
      updatedAt: NOW - 45_000,
    };
    const helperMain = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mirhelpm1"),
      botId: helperBot.id,
      kind: "main" as const,
      title: "MirrorHelper",
      createdAt: NOW - 40_000,
      updatedAt: NOW - 40_000,
    };
    const helperTopic = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mirhelpt1"),
      botId: helperBot.id,
      kind: "topic" as const,
      title: "Research",
      createdAt: NOW - 35_000,
      updatedAt: NOW - 35_000,
    };
    // The task thread still carries Boss's botId, but the task was handed off to the helper.
    const taskConv = {
      ...f.conversation,
      id: ConversationId.parse("cnv_mirtask01"),
      botId: f.boss.id,
      kind: "topic" as const,
      title: "Release notes task",
      createdAt: NOW - 30_000,
      updatedAt: NOW - 30_000,
    };
    const task: Task = {
      id: TaskId.parse("tsk_mirror001"),
      userId: f.ids.owner,
      botId: helperBot.id,
      handedOffFromBotId: f.boss.id,
      conversationId: taskConv.id,
      sourceConversationId: bossTopic.id,
      title: "Collect release notes",
      prompt: "Collect the release notes",
      state: "working",
      createdBy: { kind: "bot", botId: f.boss.id },
      createdAt: NOW - 30_000,
      updatedAt: NOW - 25_000,
    };

    const hub = await FakeHub.start({
      hubSettings: f.enabledHubSettings,
      bots: [f.boss, helperBot],
      devices: [f.pc],
      tasks: [task],
      now: () => NOW,
      initialEvents: [bossMain, bossTopic, helperMain, helperTopic, taskConv]
        .map((conversation, i) => ({
          seq: i + 1,
          ts: conversation.createdAt,
          type: "conversation.created",
          data: { conversation },
        }))
        .concat([
          {
            seq: 6,
            ts: NOW - 25_000,
            type: "task.updated",
            data: { task },
          } as never,
        ]) as never,
    });
    hubs.push(hub);

    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [f.boss, helperBot] });
    const responded: unknown[] = [];
    const origApprovalRespond = client.approvalRespond.bind(client);
    client.approvalRespond = async (input) => {
      responded.push(input);
      return origApprovalRespond(input);
    };

    // An earlier test's navigation leaves its route in the URL; start from a clean one.
    window.history.replaceState(null, "", "/");
    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={helperMain.id}
        initialBots={[f.boss, helperBot]}
        clock={() => NOW}
      />,
    );
    const q = rtl.within(view.container);
    await until(() => client.connection.state === "live", "live connection");

    const taskApproval: Approval = {
      ...f.approval,
      id: "apr_mirtask01" as Approval["id"],
      conversationId: taskConv.id,
      createdAt: NOW - 10_000,
      expiresAt: NOW + 15 * 60_000,
    };
    const topicApproval: Approval = {
      ...f.approval,
      id: "apr_mirtopic1" as Approval["id"],
      conversationId: helperTopic.id,
      createdAt: NOW - 9_000,
      expiresAt: NOW + 15 * 60_000,
    };
    hub.emit({ type: "approval.requested", data: { approval: taskApproval } });
    hub.emit({
      type: "approval.requested",
      data: { approval: topicApproval },
    });

    // Both cards mirror into the helper's main chat, each with its source.
    const taskFrame = await until(
      () => q.queryByTestId(`task-card-${task.id}`),
      "mirrored task card in assigned bot's main chat",
    );
    expect(taskFrame.textContent).toContain("Background task");
    expect(taskFrame.textContent).toContain("Collect release notes");
    expect(
      rtl.within(taskFrame).getByRole("button", { name: "Open task →" }),
    ).toBeTruthy();
    const topicFrame = await until(
      () => q.queryByTestId(`source-card-${helperTopic.id}`),
      "mirrored topic card with source label",
    );
    expect(topicFrame.textContent).toContain("From thread: Research");

    // The helper's row asks for attention although the task's primary target is Boss's topic.
    const helperRow = await until(
      () => view.container.querySelector(`[data-bot-row="${helperBot.id}"]`),
      "helper bot row",
    );
    await until(
      () => helperRow.querySelector(".bg-amber-500") !== null,
      "helper row attention",
    );

    // Approving from the main chat resolves the same approvalId and clears it everywhere.
    rtl.fireEvent.click(
      rtl.within(taskFrame).getByRole("button", { name: "Approve" }),
    );
    await until(() => responded.length === 1, "approvalRespond RPC");
    expect(responded[0]).toMatchObject({ approvalId: taskApproval.id });
    await until(
      () => q.queryByTestId(`task-card-${task.id}`) === null,
      "mirrored task card cleared",
    );
    const state = client.store.getState();
    expect(state.approvals[taskApproval.id]?.status).not.toBe("pending");

    // Open thread jumps to the topic, where its card is direct (no source frame).
    rtl.fireEvent.click(
      rtl.within(topicFrame).getByRole("button", { name: "Open thread →" }),
    );
    await until(
      () =>
        q.queryByTestId(`source-card-${helperTopic.id}`) === null &&
        q.queryByRole("button", { name: "Approve" }) !== null,
      "topic opened with its direct approval",
    );
  });
});
