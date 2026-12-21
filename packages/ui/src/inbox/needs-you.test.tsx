import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Approval,
  Conversation,
  ExternalAppId,
  Message,
  Routine,
  Run,
  Task,
} from "@bokybot/protocol";
import {
  ApprovalId,
  ConversationId,
  MessageId,
  RoutineId,
  RunId,
  TaskId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { approvalShortcutAction } from "../chat/ApprovalCard.tsx";
import { SplitSupervisionDrawer } from "../shell/SplitSupervisionDrawer.tsx";
import { NeedsYouInbox } from "./NeedsYouInbox.tsx";
import { selectNeedsYouItems, selectPendingQuarantines } from "./needs-you.ts";

withDom();

afterEach(() => rtl.cleanup());

const NOW = 1_791_000_050_000;

describe("selectNeedsYouItems pure selector", () => {
  test("aggregates pending approvals, blocked tasks, external app requests, and failed routines while excluding normal status echoes", () => {
    const pendingApproval: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_pending0001"),
      status: "pending",
      createdAt: NOW - 10_000,
      expiresAt: NOW + 60_000,
    };
    const decidedApproval: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_decided0001"),
      status: "approved",
      createdAt: NOW - 20_000,
      expiresAt: NOW + 60_000,
    };

    const taskConvId = ConversationId.parse("cnv_task00000000000000000001");
    const blockedTask: Task = {
      id: TaskId.parse("tsk_blocked00000000000000001"),
      userId: f.owner.id,
      botId: f.boss.id,
      conversationId: taskConvId,
      title: "Deploy staging preview",
      prompt: "Deploy staging",
      state: "working",
      lastRunStatus: "failed",
      createdBy: { kind: "user" },
      createdAt: NOW - 50_000,
      updatedAt: NOW - 5_000,
    };
    const healthyWorkingTask: Task = {
      ...blockedTask,
      id: TaskId.parse("tsk_healthy00000000000000001"),
      conversationId: ConversationId.parse("cnv_task00000000000000000002"),
      title: "Normal background indexing",
      lastRunStatus: "running",
    };

    const bridgeConvId = ConversationId.parse("cnv_bridge000000000000000001");
    const bridgeConv: Conversation = {
      ...f.conversation,
      id: bridgeConvId,
      title: "Hermes Bridge",
      externalApp: {
        id: "ext_0123456789abcdefghjkmnpqrs" as ExternalAppId,
        name: "Hermes Agent",
        slug: "hermes-agent",
      },
      updatedAt: NOW - 3_000,
    };
    const bridgeUserMsg: Message = {
      ...f.answer,
      id: MessageId.parse("msg_bridgeuser01"),
      conversationId: bridgeConvId,
      role: "user",
      text: "Can you approve deploying tag v2.4?",
      createdAt: NOW - 2_000,
    };

    const failedRoutine: Routine = {
      ...f.routine,
      id: RoutineId.parse("rtn_failed000000000000000001"),
      title: "Nightly backup check",
      lastStatus: "failed",
      lastRunAt: NOW - 1_000,
    };
    const succeededRoutineEcho: Routine = {
      ...f.routine,
      id: RoutineId.parse("rtn_ok0000000000000000000001"),
      title: "Hourly heartbeat",
      lastStatus: "succeeded",
      lastRunAt: NOW - 500,
    };

    const failedBridgeRun: Run = {
      ...f.run,
      id: RunId.parse("run_bridgefail01"),
      conversationId: bridgeConvId,
      status: "failed",
      error: { code: "tool_failed", message: "Webhook timed out" },
    };

    const items = selectNeedsYouItems({
      approvals: [pendingApproval, decidedApproval],
      tasks: [blockedTask, healthyWorkingTask],
      conversations: [f.conversation, bridgeConv],
      messages: { [bridgeConvId]: [bridgeUserMsg] },
      runs: { [failedBridgeRun.id]: failedBridgeRun },
      runIds: { [bridgeConvId]: [failedBridgeRun.id] },
      routines: [failedRoutine, succeededRoutineEcho],
      bots: [f.boss],
      devices: [f.pc],
      currentUserId: f.owner.id,
      now: NOW,
    });

    // Strictly 4 high-signal items; zero status-echo spam from healthy tasks or succeeded routines!
    expect(items.map((i) => i.kind)).toEqual([
      "approval",
      "external_app",
      "task",
      "routine",
    ]);
    expect(items.some((i) => i.title.includes("Hourly heartbeat"))).toBe(false);
    expect(
      items.some((i) => i.title.includes("Normal background indexing")),
    ).toBe(false);
  });

  test("pending scheduled tasks produce zero Needs You items", () => {
    const futureScheduled: Task = {
      id: TaskId.parse("tsk_sched0000000000000000001"),
      userId: f.owner.id,
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_sched0000000000000000001"),
      title: "Alfred 2027 check-in",
      prompt: "Follow up in 2027",
      state: "working",
      scheduledAt: Date.UTC(2027, 0, 20, 9, 0),
      createdBy: { kind: "user" },
      createdAt: NOW - 10_000,
      updatedAt: NOW - 10_000,
    };
    const pastDueScheduled: Task = {
      ...futureScheduled,
      id: TaskId.parse("tsk_sched0000000000000000002"),
      conversationId: ConversationId.parse("cnv_sched0000000000000000002"),
      title: "Due scheduled task awaiting tick",
      scheduledAt: NOW - 5_000,
    };

    const items = selectNeedsYouItems({
      tasks: [futureScheduled, pastDueScheduled],
      bots: [f.boss],
      devices: [f.pc],
      currentUserId: f.owner.id,
      now: NOW,
    });

    expect(items).toEqual([]);
  });
});

describe("ApprovalCard & NeedsYouInbox keyboard shortcuts", () => {
  const policyApproval: Approval = {
    ...f.approval,
    reason: "policy",
    risk: "write",
    status: "pending",
  };

  test("approvalShortcutAction maps y -> approve/once, a -> approve/always_device, d/n -> deny/once, and ignores modifier chords", () => {
    expect(approvalShortcutAction(policyApproval, { key: "y" })).toEqual({
      decision: "approve",
      scope: "once",
    });
    expect(approvalShortcutAction(policyApproval, { key: "a" })).toEqual({
      decision: "approve",
      scope: "always_device",
    });
    expect(approvalShortcutAction(policyApproval, { key: "d" })).toEqual({
      decision: "deny",
      scope: "once",
    });
    expect(
      approvalShortcutAction(
        { ...policyApproval, risk: "destructive" },
        { key: "a" },
      ),
    ).toBeUndefined();
    expect(
      approvalShortcutAction(policyApproval, { key: "y", metaKey: true }),
    ).toBeUndefined();

    // Screen-control cards default both `y` and `a` to the 10-minute screen_session grant.
    const guiApproval: Approval = {
      ...policyApproval,
      tool: "gui_windows",
      risk: "exec",
    };
    expect(approvalShortcutAction(guiApproval, { key: "y" })).toEqual({
      decision: "approve",
      scope: "screen_session",
    });
    expect(approvalShortcutAction(guiApproval, { key: "a" })).toEqual({
      decision: "approve",
      scope: "screen_session",
    });
    expect(approvalShortcutAction(guiApproval, { key: "d" })).toEqual({
      decision: "deny",
      scope: "once",
    });
  });

  test("<NeedsYouInbox /> handles Y/A/D keyboard triage, marks keyboard hints with .kbd-hint, and renders zero <svg>/<img>", () => {
    const decisions: [string, string, string][] = [];
    const items = selectNeedsYouItems({
      approvals: [policyApproval],
      bots: [f.boss],
      devices: [f.pc],
      now: policyApproval.createdAt,
    });

    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        now={policyApproval.createdAt}
        onRespondApproval={(a, decision, scope) => {
          decisions.push([a.id, decision, scope]);
        }}
      />,
    );

    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();

    // Desktop shortcut legend and approval keycap suffixes carry .kbd-hint so touch/mobile hides them cleanly.
    const hints = view.container.querySelectorAll(".kbd-hint");
    expect(hints.length).toBeGreaterThanOrEqual(4);
    expect(hints[0]?.textContent).toContain("Shortcuts:");
    const buttonHints = [
      ...view.container.querySelectorAll("button .kbd-hint"),
    ];
    expect(buttonHints.map((el) => el.textContent?.trim())).toEqual([
      "(Y)",
      "(A)",
      "(D)",
    ]);

    const card = view.getByTestId("needs-you-item-approval");
    rtl.fireEvent.keyDown(card, { key: "y" });
    rtl.fireEvent.keyDown(card, { key: "a" });
    rtl.fireEvent.keyDown(card, { key: "d" });

    expect(decisions).toEqual([
      [policyApproval.id, "approve", "once"],
      [policyApproval.id, "approve", "always_device"],
      [policyApproval.id, "deny", "once"],
    ]);
  });

  test("held secrets are excluded from urgent Needs You items and rendered only as a single compact Secret Vault notice", () => {
    const q1 = {
      ...f.quarantine,
      id: "q_heldone001" as typeof f.quarantine.id,
      label: "GitHub token (ghp_••••)",
      kind: "token" as const,
      source: {
        kind: "file" as const,
        deviceId: f.pc.id,
        path: "~/.aws/credentials",
      },
      placeholder: "[secret held: GitHub token (ghp_••••), q_heldone001]",
    };
    const q2 = {
      ...f.quarantine,
      id: "q_heldtwo002" as typeof f.quarantine.id,
      label: "secret",
      kind: "token" as const,
      createdAt: q1.createdAt - 1_000,
      source: {
        kind: "tool" as const,
        tool: "runtime_other",
        deviceId: f.pc.id,
      },
      placeholder: "[secret held: secret, q_heldtwo002]",
    };
    const expired = {
      ...f.quarantine,
      id: "q_expired003" as typeof f.quarantine.id,
      expiresAt: q1.createdAt,
      placeholder: "[secret held: OpenAI-style key, q_expired003]",
    };

    const items = selectNeedsYouItems({
      quarantines: [q1, q2, expired],
      bots: [f.boss],
      devices: [f.pc],
      now: q1.createdAt + 1_000,
    });
    // Held secrets must NOT flood urgent Needs You items or inflate the urgent badge count.
    expect(items).toHaveLength(0);

    const pending = selectPendingQuarantines(
      [q1, q2, expired],
      q1.createdAt + 1_000,
    );
    expect(pending.map((q) => q.id)).toEqual([q1.id, q2.id]);

    let dismissedAll = 0;
    let openedVault = 0;

    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        pendingQuarantinesCount={pending.length}
        now={q1.createdAt + 1_000}
        onDiscardAllQuarantines={() => {
          dismissedAll++;
        }}
        onOpenVault={() => {
          openedVault++;
        }}
      />,
    );

    const q = rtl.within(view.container);
    // Urgent state is All clear, with ONE compact non-urgent Vault notice and zero spam cards.
    expect(view.container.textContent).toContain("All clear");
    expect(view.container.textContent).toContain(
      "2 detected credentials waiting in Secret Vault",
    );
    expect(view.container.textContent).not.toContain("runtime_other");
    expect(view.container.textContent).not.toContain("Held Secret");
    expect(q.queryAllByTestId("needs-you-item-quarantine")).toHaveLength(0);
    expect(q.getAllByTestId("needs-you-vault-notice")).toHaveLength(1);

    const vaultBtn = q.getByRole("button", { name: "Secret Vault →" });
    rtl.fireEvent.click(vaultBtn);
    expect(openedVault).toBe(1);

    rtl.fireEvent.click(q.getByRole("button", { name: "Dismiss all" }));
    expect(dismissedAll).toBe(1);
  });

  test("<NeedsYouInbox /> shows rich What/Where/Why context for approvals (Boss flag, sudo, task) and secret/sudo prompts", () => {
    const taskConvId = ConversationId.parse("cnv_ctxtask00000000000000001");
    const task: Task = {
      id: TaskId.parse("tsk_ctx0000000000000000000001"),
      userId: f.owner.id,
      botId: f.boss.id,
      conversationId: taskConvId,
      title: "Deploy production update",
      prompt: "Deploy prod",
      state: "working",
      lastRunStatus: "awaiting_approval",
      createdBy: { kind: "user" },
      createdAt: NOW - 50_000,
      updatedAt: NOW - 5_000,
    };
    const flaggedApproval: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_bossflag001"),
      conversationId: taskConvId,
      tool: "shell",
      summary: "Run `rm -rf /tmp/old-build` on Sarel's PC",
      bossReason: "Command deletes files outside the project build folder.",
      createdAt: NOW - 2_000,
      expiresAt: NOW + 60_000,
    };
    const sudoRequest = {
      ...f.secretRequest,
      conversationId: f.conversation.id,
      label: "Sudo password",
      purpose: "Install system updates via apt",
      use: { kind: "sudo" as const, deviceId: f.pc.id },
      tainted: true,
      createdAt: NOW - 1_000,
      expiresAt: NOW + 90_000,
    };

    const items = selectNeedsYouItems({
      approvals: [flaggedApproval],
      secretRequests: [sudoRequest],
      tasks: [task],
      conversations: [f.conversation],
      bots: [f.boss],
      devices: [f.pc],
      now: NOW,
    });
    expect(items).toHaveLength(2);
    expect(items[0]?.title).toBe("Run a command?");
    expect(items[0]?.contextLabel).toBe("Task: Deploy production update");
    expect(items[0]?.warning).toContain(
      "Boss flagged: Command deletes files outside the project build folder.",
    );
    expect(items[1]?.title).toBe(`Sudo password for ${f.pc.name}`);
    expect(items[1]?.summary).toBe("Install system updates via apt");
    expect(items[1]?.why).toContain("forgets it when the run ends");
    expect(items[1]?.warning).toContain("read external content");

    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        pendingQuarantinesCount={1}
        now={NOW}
        onOpenVault={() => {}}
        onDiscardAllQuarantines={() => {}}
        onJumpToTask={() => {}}
        onJumpToConversation={() => {}}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Run a command?");
    expect(text).toContain("Task: Deploy production update");
    expect(text).toContain(
      "Boss flagged: Command deletes files outside the project build folder.",
    );
    expect(text).toContain(`Sudo password for ${f.pc.name}`);
    expect(text).toContain("Install system updates via apt");
    expect(text).toContain("1 detected credential waiting in Secret Vault");
    expect(
      rtl.within(view.container).getByRole("button", { name: "Dismiss" }),
    ).toBeTruthy();
  });

  test("<SplitSupervisionDrawer /> mounts split-supervision-drawer and needs-you-inbox exactly once", () => {
    const view = rtl.render(
      <SplitSupervisionDrawer
        client={{} as HubClient}
        tab="needs_you"
        onTabChange={() => {}}
        onClose={() => {}}
        stepsByRun={{}}
        devices={[f.pc]}
        needsYouItems={[]}
        pendingQuarantinesCount={1}
        now={f.quarantine.createdAt + 1_000}
      />,
    );
    expect(view.getAllByTestId("split-supervision-drawer")).toHaveLength(1);
    expect(view.getAllByTestId("needs-you-inbox")).toHaveLength(1);
  });

  test("<NeedsYouInbox /> shows consistent Admin command / Needs your review / Permanent action wording for approvals", () => {
    const adminSsh: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_sshadmin0001"),
      tool: "vault_ssh",
      deviceId: undefined,
      risk: "destructive",
      privileged: true,
      status: "pending",
      summary:
        "This command asks for root over SSH on Devbox (root@166.0.104.211): uptime; su - sarel -c 'systemctl --user status bokybot-node.service' 2>&1 || true",
      args: {
        item: "vlt_devbox01",
        host: "166.0.104.211",
        command:
          "uptime; su - sarel -c 'systemctl --user status bokybot-node.service' 2>&1 || true",
      },
      createdAt: NOW - 3_000,
      expiresAt: NOW + 60_000,
    };
    const opaqueCmd: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_opaque000001"),
      tool: "shell",
      risk: "destructive",
      status: "pending",
      summary: 'shell (destructive) on Devbox: eval "$CMD"',
      args: { command: 'eval "$CMD"' },
      createdAt: NOW - 2_000,
      expiresAt: NOW + 60_000,
    };
    const destructiveCmd: Approval = {
      ...f.approval,
      id: ApprovalId.parse("apr_destroy00001"),
      tool: "shell",
      risk: "destructive",
      status: "pending",
      summary: "shell (destructive) on Devbox: rm -rf /tmp/old",
      args: { command: "rm -rf /tmp/old" },
      createdAt: NOW - 1_000,
      expiresAt: NOW + 60_000,
    };

    const items = selectNeedsYouItems({
      approvals: [adminSsh, opaqueCmd, destructiveCmd],
      bots: [f.boss],
      devices: [f.pc],
      now: NOW,
    });

    const view = rtl.render(<NeedsYouInbox items={items} now={NOW} />);
    const cards = view.getAllByTestId("needs-you-item-approval");
    expect(cards).toHaveLength(3);

    const adminCard = cards.find((c) =>
      c.textContent?.includes("Devbox (root@166.0.104.211)"),
    );
    expect(adminCard?.textContent).toContain("Allow admin command?");
    expect(adminCard?.textContent).toContain("Admin command");
    expect(adminCard?.textContent).not.toContain("Permanent action");

    const opaqueCard = cards.find((c) =>
      c.textContent?.includes('eval "$CMD"'),
    );
    expect(opaqueCard?.textContent).toContain("Review this command?");
    expect(opaqueCard?.textContent).toContain("Needs your review");
    expect(opaqueCard?.textContent).not.toContain("Permanent action");

    const destroyCard = cards.find((c) =>
      c.textContent?.includes("rm -rf /tmp/old"),
    );
    expect(destroyCard?.textContent).toContain("Run a permanent command?");
    expect(destroyCard?.textContent).toContain("Permanent action");
  });

  test("NeedsYouInbox renders shell command preview inline and auto-focuses first card for immediate D shortcut", async () => {
    const approval: Approval = {
      ...f.approval,
      id: "apr_rm_inline" as Approval["id"],
      runId: f.run.id,
      conversationId: f.conversation.id,
      deviceId: f.pc.id,
      tool: "shell",
      risk: "exec",
      summary: "Run a shell command",
      args: { command: "rm -f /tmp/alex/other-project/.env" },
      status: "pending",
      createdAt: NOW - 1000,
      expiresAt: NOW + 60_000,
    };
    const items = selectNeedsYouItems({
      approvals: [approval],
      bots: [f.boss],
      conversations: [f.conversation],
      devices: [f.pc],
      now: NOW,
    });
    const responses: Array<[string, string]> = [];
    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        now={NOW}
        onRespondApproval={async (a, decision) => {
          responses.push([a.id, decision]);
        }}
      />,
    );
    expect(view.container.textContent).toContain(
      "rm -f /tmp/alex/other-project/.env",
    );
    const firstCard = view.getByTestId("needs-you-item-approval");
    expect(document.activeElement).toBe(firstCard);
    rtl.fireEvent.keyDown(firstCard, { key: "d" });
    await rtl.waitFor(() => {
      expect(responses).toEqual([["apr_rm_inline", "deny"]]);
    });
  });

  test("NeedsYouInbox renders Permission badge, taint warning, Permanent / This Task / Deny buttons, and T/P/D shortcuts", async () => {
    const { deviceId: _omit, ...base } = f.approval;
    const permApproval: Approval = {
      ...base,
      id: ApprovalId.parse("apr_perm000001"),
      runId: f.run.id,
      conversationId: f.conversation.id,
      tool: "request_permission",
      risk: "write",
      reason: "tainted",
      taintSources: ["web"],
      summary: "Allow Boss to use Prod VM",
      args: { kind: "device", deviceId: f.vm.id },
      permissionGrant: {
        kind: "device",
        botId: f.boss.id,
        botName: f.boss.name,
        taskId: TaskId.parse("tsk_perm00000000000000000001"),
        deviceId: f.vm.id,
        deviceName: f.vm.name,
        justification: "Need to check container logs.",
      },
      status: "pending",
      createdAt: NOW - 1000,
      expiresAt: NOW + 60_000,
    };

    const items = selectNeedsYouItems({
      approvals: [permApproval],
      bots: [f.boss],
      conversations: [f.conversation],
      devices: [f.vm],
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe(`Allow ${f.boss.name} to use ${f.vm.name}?`);
    expect(items[0]?.warning).toContain("a web page");

    const responses: Array<[string, string, string]> = [];
    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        now={NOW}
        onRespondApproval={async (a, decision, scope) => {
          responses.push([a.id, decision, scope]);
        }}
      />,
    );
    expect(view.container.textContent).toContain("Permission");
    expect(view.container.textContent).toContain("Permanent");
    expect(view.container.textContent).toContain("This Task");
    expect(view.container.textContent).toContain("Deny");
    expect(view.container.textContent).toContain(
      "Need to check container logs.",
    );

    const card = view.getByTestId("needs-you-item-approval");
    rtl.fireEvent.keyDown(card, { key: "t" });
    rtl.fireEvent.keyDown(card, { key: "p" });
    rtl.fireEvent.keyDown(card, { key: "d" });
    await rtl.waitFor(() => {
      expect(responses).toEqual([
        ["apr_perm000001", "approve", "task"],
        ["apr_perm000001", "approve", "permanent"],
        ["apr_perm000001", "deny", "once"],
      ]);
    });
  });
});
