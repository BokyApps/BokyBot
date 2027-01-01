import { describe, expect, test } from "bun:test";
import { applyEvents, initialState, selectMessages } from "@bokybot/client";
import { type Event, type Message, MessageId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskThreadPane } from "../projects/TaskThreadPane.tsx";
import { ChatView } from "./ChatView.tsx";
import { ContextDivider } from "./ContextDivider.tsx";
import { isVisibleMessage } from "./messages.ts";

const failoverNotice: Message = {
  id: MessageId.parse("msg_quota00001"),
  userId: f.answer.userId,
  conversationId: f.answer.conversationId,
  role: "system",
  text: "",
  final: true,
  boundary: {
    kind: "brain",
    tone: "warn",
    label:
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
  },
  createdAt: f.answer.createdAt + 1_000,
};

const noBackupNotice: Message = {
  id: MessageId.parse("msg_quota00002"),
  userId: f.answer.userId,
  conversationId: f.answer.conversationId,
  role: "system",
  text: "",
  final: true,
  boundary: {
    kind: "brain",
    tone: "warn",
    label:
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). No backup brain is available — queued to retry at reset.",
  },
  createdAt: f.answer.createdAt + 2_000,
};

describe("quota and failover chat notices in UI", () => {
  test("boundary notices with tone render as accessible, mobile-safe status callouts", () => {
    expect(isVisibleMessage(failoverNotice)).toBe(true);
    const boundary = failoverNotice.boundary;
    expect(boundary).toBeDefined();
    if (!boundary) return;
    const html = renderToStaticMarkup(
      <ul>
        <ContextDivider boundary={boundary} at={failoverNotice.createdAt} />
      </ul>,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('data-notice-tone="warn"');
    expect(html).toContain("Claude Code – Personal hit its usage limit");
    expect(html).toContain(
      "Switched to backup brain: Claude Code – Claude Work.",
    );
    expect(html).toContain("wrap-anywhere");
    expect(html).toContain("max-w-[94%]");
  });

  test("renders persisted quota failover and no-backup notices in ChatView and TaskThreadPane", () => {
    const chatHtml = renderToStaticMarkup(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.userMessage, failoverNotice, f.answer, noBackupNotice]}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );
    expect(chatHtml).toContain('data-notice-tone="warn"');
    expect(chatHtml).toContain(
      "Switched to backup brain: Claude Code – Claude Work.",
    );
    expect(chatHtml).toContain(
      "No backup brain is available — queued to retry at reset.",
    );

    const taskHtml = renderToStaticMarkup(
      <TaskThreadPane
        task={{
          id: "tsk_quota00001" as never,
          userId: f.answer.userId,
          botId: f.boss.id,
          conversationId: f.conversation.id,
          title: "Scorsese render job",
          prompt: "Render the video",
          state: "working",
          createdBy: { kind: "user" },
          createdAt: f.userMessage.createdAt,
          updatedAt: f.answer.createdAt,
        }}
        bots={[f.boss]}
        messages={[f.userMessage, failoverNotice, f.answer]}
        runs={{}}
        stepsByRun={{}}
        approvals={[]}
        devices={[]}
      />,
    );
    expect(taskHtml).toContain('data-notice-tone="warn"');
    expect(taskHtml).toContain(
      "Switched to backup brain: Claude Code – Claude Work.",
    );
  });

  test("updates live without refresh when HubStore receives message.created", () => {
    const events: Event[] = [
      {
        seq: 1,
        ts: f.userMessage.createdAt,
        type: "conversation.created",
        data: { conversation: f.conversation },
      },
      {
        seq: 2,
        ts: f.userMessage.createdAt,
        type: "message.created",
        data: { message: f.userMessage },
      },
      {
        seq: 3,
        ts: failoverNotice.createdAt,
        type: "message.created",
        data: { message: failoverNotice },
      },
    ];
    const nextState = applyEvents(initialState, events);

    const liveMessages = selectMessages(nextState, f.conversation.id);
    expect(liveMessages.some((m) => m.id === failoverNotice.id)).toBe(true);
    const liveHtml = renderToStaticMarkup(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={liveMessages}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );
    expect(liveHtml).toContain(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    );
  });
});
