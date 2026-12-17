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
import { selectNeedsYouItems } from "./needs-you.ts";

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

  test("<NeedsYouInbox /> renders streamlined Held Secret cards, single top-level Secret Vault →, Save/Dismiss/Dismiss all, and S/D/Enter shortcuts", () => {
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
      label: "token",
      kind: "token" as const,
      source: { kind: "tool" as const, tool: "shell", deviceId: f.pc.id },
      placeholder: "[secret held: token, q_heldtwo002]",
    };
    const items = selectNeedsYouItems({
      quarantines: [q1, q2],
      bots: [f.boss],
      devices: [f.pc],
      now: q1.createdAt + 1_000,
    });

    expect(items).toHaveLength(2);
    expect(items[0]?.deviceName).toBe(f.pc.name);
    // Compact titles and compact summaries without redundant device name repetition.
    expect(items.map((i) => i.title)).toEqual([
      "GitHub token (ghp_••••)",
      "Held token",
    ]);
    expect(items.map((i) => i.summary)).toEqual([
      `.aws/credentials · ${f.boss.name}`,
      `shell · ${f.boss.name}`,
    ]);
    expect(items[0]?.summary).not.toContain(f.pc.name);

    const saved: string[] = [];
    const dismissed: string[] = [];
    let dismissedAll = 0;
    let openedVault = 0;

    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        now={q1.createdAt + 1_000}
        onSaveQuarantineToVault={(q) => {
          saved.push(q.id);
        }}
        onDiscardQuarantine={(q) => {
          dismissed.push(q.id);
        }}
        onDiscardAllQuarantines={() => {
          dismissedAll++;
        }}
        onOpenVault={() => {
          openedVault++;
        }}
      />,
    );

    const q = rtl.within(view.container);
    expect(view.container.textContent).toContain("2 held secrets waiting");
    expect(view.container.textContent).toContain("Held Secret");
    expect(view.container.textContent).not.toContain("Vault Hold");

    // Exactly ONE top-level Secret Vault → button, and 0 per-card Secret Vault → buttons.
    const vaultButtons = q.getAllByRole("button", { name: "Secret Vault →" });
    expect(vaultButtons).toHaveLength(1);
    const cards = q.getAllByTestId("needs-you-item-quarantine");
    for (const card of cards) {
      expect(
        rtl.within(card).queryByRole("button", { name: "Secret Vault →" }),
      ).toBeNull();
    }
    rtl.fireEvent.click(vaultButtons[0] as HTMLElement);
    expect(openedVault).toBe(1);

    // One-tap Save & Dismiss buttons work directly on cards
    const saveButtons = q.getAllByRole("button", { name: "Save" });
    const dismissButtons = q.getAllByRole("button", { name: "Dismiss" });
    expect(saveButtons).toHaveLength(2);
    expect(dismissButtons).toHaveLength(2);

    rtl.fireEvent.click(saveButtons[0] as HTMLElement);
    rtl.fireEvent.click(dismissButtons[1] as HTMLElement);
    rtl.fireEvent.click(q.getByRole("button", { name: "Dismiss all" }));

    // Keyboard shortcuts S (save), D (dismiss), and Enter (open Secret Vault) work on focused quarantine cards
    rtl.fireEvent.focus(cards[0] as HTMLElement);
    rtl.fireEvent.keyDown(cards[0] as HTMLElement, { key: "s" });
    rtl.fireEvent.keyDown(cards[0] as HTMLElement, { key: "d" });
    rtl.fireEvent.keyDown(cards[0] as HTMLElement, { key: "Enter" });

    const q0Id = items[0]?.quarantine?.id ?? "";
    const q1Id = items[1]?.quarantine?.id ?? "";
    expect(q0Id).not.toBe("");
    expect(q1Id).not.toBe("");
    expect(saved).toEqual([q0Id, q0Id]);
    expect(dismissed).toEqual([q1Id, q0Id]);
    expect(dismissedAll).toBe(1);
    expect(openedVault).toBe(2);
  });

  test("<NeedsYouInbox /> shows single-item Held Secrets header with Secret Vault → and no Dismiss all", () => {
    const items = selectNeedsYouItems({
      quarantines: [f.quarantine],
      bots: [f.boss],
      devices: [f.pc],
      now: f.quarantine.createdAt + 1_000,
    });
    const view = rtl.render(
      <NeedsYouInbox
        items={items}
        now={f.quarantine.createdAt + 1_000}
        onOpenVault={() => {}}
        onDiscardAllQuarantines={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    expect(view.container.textContent).toContain("1 held secret waiting");
    expect(q.getAllByRole("button", { name: "Secret Vault →" })).toHaveLength(
      1,
    );
    expect(q.queryByRole("button", { name: "Dismiss all" })).toBeNull();
  });

  test("<SplitSupervisionDrawer /> mounts split-supervision-drawer and needs-you-inbox exactly once", () => {
    const items = selectNeedsYouItems({
      quarantines: [f.quarantine],
      bots: [f.boss],
      devices: [f.pc],
      now: f.quarantine.createdAt + 1_000,
    });
    const view = rtl.render(
      <SplitSupervisionDrawer
        client={{} as HubClient}
        tab="needs_you"
        onTabChange={() => {}}
        onClose={() => {}}
        stepsByRun={{}}
        devices={[f.pc]}
        needsYouItems={items}
        now={f.quarantine.createdAt + 1_000}
      />,
    );
    expect(view.getAllByTestId("split-supervision-drawer")).toHaveLength(1);
    expect(view.getAllByTestId("needs-you-inbox")).toHaveLength(1);
  });
});
