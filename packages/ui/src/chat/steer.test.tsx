/**
 * OB-63 (Sarel 2026-11-13): "Seems like I can only send one message at a time. I should be
 * able to send a message to steer by sending an additional message." The composer stays
 * usable while a run is going: Send becomes Steer, the placeholder says what it adds to,
 * and a sent message that waits for the bot says so until the run takes it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  type Message,
  MessageId,
  RpcError,
} from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { ChatView, type ChatViewProps } from "./index.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

function screen(over: Partial<ChatViewProps> = {}) {
  const sent: string[] = [];
  const view = rtl.render(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      bots={[f.boss]}
      activeBotId={f.boss.id}
      messages={[f.userMessage]}
      activeRun={{ ...f.run, status: "running" }}
      onSelect={() => {}}
      onSend={async (text) => {
        sent.push(text);
      }}
      {...over}
    />,
  );
  const q = rtl.within(view.container);
  const box = () => q.getByRole("textbox") as HTMLTextAreaElement;
  const type = async (text: string) => {
    await rtl.act(async () => {
      rtl.fireEvent.change(box(), { target: { value: text } });
    });
  };
  const submit = async () => {
    await rtl.act(async () => {
      rtl.fireEvent.submit(box().closest("form") as HTMLFormElement);
    });
  };
  return { view, q, sent, box, type, submit };
}

describe("OB-63 the composer sends immediately while the bot works", () => {
  test("it stays enabled, says Send now, and sends the message", async () => {
    const s = screen();
    expect(s.box().disabled).toBe(false);
    expect(
      s.q.getByRole("button", { name: "Send now" }).getAttribute("title"),
    ).toBe("Send now to Boss");
    expect(s.box().getAttribute("placeholder")).toBe(
      "Add to what Boss is doing…",
    );
    await s.type("also check the logs");
    await s.submit();
    expect(s.sent).toEqual(["also check the logs"]);
  });

  test("with no run going the button is Send again, and the placeholder is the usual one", () => {
    const s = screen({ activeRun: { ...f.run, status: "succeeded" } });
    expect(s.q.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(s.box().getAttribute("placeholder")).toBe(
      "Message (Enter sends, @device targets one)",
    );
  });

  test("a full waiting list has its own message, and it is not the Not sent error", async () => {
    const s = screen({
      onSend: async () => {
        throw new RpcError(
          ErrorCode.RateLimited,
          "at most 5 messages can wait for the bot",
          { reason: "waiting_cap" },
        );
      },
    });
    await s.type("one more");
    await s.submit();
    expect(
      s.q.getByText(/5 messages are already waiting for this bot/),
    ).toBeTruthy();
    expect(s.q.queryByText(/Not sent/)).toBeNull();
    // The draft is still in the box, as for any refused send.
    expect(s.box().value).toBe("one more");
  });
});

describe("OB-63 a waiting message says so", () => {
  const waiting: Message = {
    ...f.userMessage,
    id: MessageId.parse("msg_waiting0001"),
    text: "also check the logs",
    waiting: true,
  };

  test("the label names the bot and goes when the run takes the message", () => {
    const s = screen({ messages: [f.userMessage, waiting] });
    expect(s.q.getByText("Waiting for Boss")).toBeTruthy();
    s.view.rerender(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        messages={[f.userMessage, { ...waiting, waiting: undefined }]}
        activeRun={{ ...f.run, status: "succeeded" }}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );
    expect(s.q.queryByText("Waiting for Boss")).toBeNull();
  });

  test("the Hub's own message.updated clears the label in the app", async () => {
    const hub = await FakeHub.start({
      bots: [f.boss],
      devices: [f.pc],
      user: f.owner,
      initialEvents: f.events.slice(0, 4) as never,
    });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [f.boss] });
    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={f.conversation.id}
      />,
    );
    const until = async <T,>(check: () => T | undefined | null | false) => {
      const deadline = Date.now() + 2000;
      for (;;) {
        const value = check();
        if (value !== undefined && value !== null && value !== false)
          return value;
        if (Date.now() > deadline) throw new Error("timed out");
        await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
      }
    };
    await until(() => view.queryByRole("button", { name: "Send now" }));
    await rtl.act(async () => {
      hub.emit({ type: "message.created", data: { message: waiting } });
    });
    await until(() => view.queryByText("Waiting for Boss"));
    await rtl.act(async () => {
      hub.emit({
        type: "message.updated",
        data: { message: { ...waiting, waiting: undefined } },
      });
    });
    await until(() => view.queryByText("Waiting for Boss") === null);
  });
});
