/**
 * OB-32 (Sarel 2026-11-08): "A new tool, plugin or skill is created, but they are not exposed
 * 'in this run'. Need a way to manually refresh a bot ... The bots don't have slash commands
 * like /new ... a 'Reboot Bot' button might be useful at least." The chat header gets New
 * topical chat (OB-61) and Restart; `/new` and `/restart` in the box do the same and are
 * never sent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { ChatView } from "./index.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + window.location.search,
  );
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

async function openChat() {
  const hub = await FakeHub.start({
    bots: [f.boss],
    devices: [f.pc],
    user: f.owner,
    initialEvents: f.events.slice(0, 17) as never,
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
  await until(() => client.connection.state === "live", "a live connection");
  await until(
    () => view.queryByRole("button", { name: "Restart" }),
    "the Restart button",
  );
  return { hub, view };
}

async function type(view: ReturnType<typeof rtl.render>, text: string) {
  const box = view.getByRole("textbox") as HTMLTextAreaElement;
  await rtl.act(async () => {
    rtl.fireEvent.change(box, { target: { value: text } });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(box.closest("form") as HTMLFormElement);
  });
}

describe("OB-32 restarting a bot from the chat", () => {
  test("Restart asks the Hub to restart this conversation and says what happens next", async () => {
    const { hub, view } = await openChat();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Restart" }));
    });
    const call = await until(
      () => hub.received.find((c) => c.method === "conversation.restart"),
      "the restart call",
    );
    expect(call.params).toEqual({ conversationId: f.conversation.id });
    await until(
      () =>
        view.queryByText(
          /Boss restarted: your next message starts a fresh session/,
        ),
      "the restarted note",
    );
    // OB-62: the note says what the line in the transcript means.
    await until(
      () =>
        view.queryByText(
          /Earlier messages stay visible, but Boss starts fresh from the line\./,
        ),
      "the fresh-context sentence",
    );
  });

  test("/restart in the box restarts, and is never sent to the bot", async () => {
    const { hub, view } = await openChat();
    await type(view, " /Restart ");
    await until(
      () => hub.received.find((c) => c.method === "conversation.restart"),
      "the restart call",
    );
    expect(hub.received.some((c) => c.method === "chat.send")).toBe(false);
  });

  test("/new creates a new chat directly, and nothing is sent as a message", async () => {
    const { hub, view } = await openChat();
    await type(view, "/new");
    await until(
      () => hub.received.find((c) => c.method === "conversation.createTopic"),
      "the createTopic call",
    );
    expect(hub.received.some((c) => c.method === "chat.send")).toBe(false);
  });

  test("the header's New chat button creates a new chat directly", async () => {
    const { hub, view } = await openChat();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "New chat" }));
    });
    await until(
      () => hub.received.find((c) => c.method === "conversation.createTopic"),
      "the createTopic call",
    );
  });
});

describe("OB-32 the slash commands are commands, never messages", () => {
  test("/restart restarts the open chat and /new creates a new chat: neither is sent (Sol, #426)", async () => {
    const { hub, view } = await openChat();
    await type(view, "/restart");
    await until(
      () => hub.received.find((c) => c.method === "conversation.restart"),
      "the restart call",
    );
    await type(view, "/new");
    await until(
      () => hub.received.find((c) => c.method === "conversation.createTopic"),
      "the createTopic call",
    );
    expect(hub.received.some((c) => c.method === "chat.send")).toBe(false);
  });
});

describe("OB-32 a restart while the bot is working", () => {
  test("asks first, and only Stop and restart restarts", async () => {
    const restarts: string[] = [];
    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        messages={[f.userMessage]}
        activeRun={{ ...f.run, status: "running" }}
        onSelect={() => {}}
        onSend={async () => {}}
        onRestart={async (id) => {
          restarts.push(id);
          return { stopped: 1, cleared: 1 };
        }}
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Restart" }));
    });
    expect(view.getByText(/Boss is still working/)).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Keep working" }));
    });
    expect(restarts).toEqual([]);
    expect(view.queryByText(/Boss is still working/)).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Restart" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Stop and restart" }),
      );
    });
    expect(restarts).toEqual([f.conversation.id]);
    expect(
      view.getByText(/Stopped the running turn\. Boss restarted/),
    ).toBeTruthy();
  });

  test("Restart hides inline on narrow headers and is reachable from the More overflow menu", async () => {
    const restarts: string[] = [];
    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        messages={[f.userMessage]}
        onSelect={() => {}}
        onSend={async () => {}}
        onRestart={async (id) => {
          restarts.push(id);
          return { stopped: 0, cleared: 1 };
        }}
      />,
    );
    const inlineRestart = view.getByRole("button", { name: "Restart" });
    expect(inlineRestart.className).toContain("hidden");
    expect(inlineRestart.className).toContain("@md/chathead:flex");

    const more = view.getByRole("button", { name: "More" });
    expect(more.parentElement?.className).toContain("@md/chathead:hidden");
    await rtl.act(async () => {
      rtl.fireEvent.click(more);
    });
    const menuRestart = view.getByRole("menuitem", { name: "Restart" });
    expect(menuRestart.className).toContain("@md/chathead:hidden");
    await rtl.act(async () => {
      rtl.fireEvent.click(menuRestart);
    });
    expect(restarts).toEqual([f.conversation.id]);
  });
});
