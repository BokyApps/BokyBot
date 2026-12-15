import { afterEach, describe, expect, test } from "bun:test";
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

  test("<NeedsYouInbox /> handles Y/A/D keyboard triage and renders zero <svg>/<img>", () => {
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
});
