/**
 * U-11's switcher, clicked through in a DOM against the fake Hub (P-04), not rendered as
 * static markup: what broke before (a bot with no conversation could not be chatted with)
 * only shows once something is clicked and sent. The real `HubClient` talks to the fake
 * Hub; only `botList`, which the fake Hub doesn't serve, is answered here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChatSendInput, HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Bot, BotId } from "@bokybot/protocol";
import {
  FakeHub,
  fixtures as f,
  type NewEvent,
} from "@bokybot/protocol/testing";
import { BOTS, CONVERSATIONS, GONE_BOT_ID } from "../../testing/chat-list.ts";
import { App } from "../App.tsx";

withDom();

const coder: Bot = {
  ...f.boss,
  id: BotId.parse("bot_coder00001"),
  name: "Coder",
  avatar: "preset:coder",
};

const researcher: Bot = {
  ...f.boss,
  id: BotId.parse("bot_research0001"),
  name: "Researcher",
  avatar: "preset:researcher",
};

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  window.localStorage.clear();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

/** Polls until `check` holds; bounded tightly so a broken flow fails fast. */
async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

/**
 * The chat screen on a live client: Boss has the one conversation (the fixtures' history),
 * Coder has none. Every `chatSend` input is recorded before it goes to the Hub.
 */
async function chatScreen(
  initial: readonly Bot[] = [f.boss, coder],
  initialBotId?: Bot["id"],
  initialEvents: NewEvent[] = f.events.slice(0, 17),
) {
  const hub = await FakeHub.start({
    bots: [f.boss, coder],
    initialEvents,
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  // What `bot.list` answers now; a test changes it as a create in Settings would.
  const hubBots = { now: initial };
  let listed = 0;
  client.botList = async () => {
    listed++;
    return { bots: [...hubBots.now] };
  };
  const sent: ChatSendInput[] = [];
  const send = client.chatSend.bind(client);
  client.chatSend = (input) => {
    sent.push(input);
    return send(input);
  };
  const view = rtl.render(
    <App
      client={client}
      initialTab="chats"
      {...(initialBotId ? { initialBotId } : {})}
    />,
  );
  const q = rtl.within(view.container);
  await until(
    () => client.store.getState().conversations[f.conversation.id],
    "the Boss conversation",
  );
  await until(
    () => q.queryByRole("list", { name: "Bots" }),
    "the bot switcher",
  );
  return { view, q, sent, hub, hubBots, listedCount: () => listed };
}

/** A bot's row in the side column: its accessible name starts with the bot's name. */
const chip = (q: ReturnType<typeof rtl.within>, name: string) =>
  rtl.within(q.getByRole("list", { name: "Bots" })).getByRole("button", {
    name: new RegExp(`^${name},`),
  });

const composer = (q: ReturnType<typeof rtl.within>) =>
  q.getByRole("textbox") as HTMLTextAreaElement;

/** OB-57: the header's visible line is the bot; the open chat is said for screen readers. */
const heading = (q: ReturnType<typeof rtl.within>) =>
  q.queryByRole("heading", { level: 1 })?.textContent ?? undefined;
const openChat = (q: ReturnType<typeof rtl.within>) =>
  q.queryByTestId("chat-conversation")?.textContent ?? undefined;

async function send(q: ReturnType<typeof rtl.within>, text: string) {
  const box = composer(q);
  await rtl.act(async () => {
    rtl.fireEvent.change(box, { target: { value: text } });
  });
  const form = box.closest("form");
  if (!form) throw new Error("the composer has no form");
  await rtl.act(async () => {
    rtl.fireEvent.submit(form);
  });
}

describe("U-11 switching to a bot in chat", () => {
  test("DF-20/OB-66 a deleted bot's archived conversation is not listed anywhere", async () => {
    const { q, sent } = await chatScreen(BOTS, undefined, [
      ...f.events.slice(0, 17),
      ...CONVERSATIONS.filter((c) => c.botId === GONE_BOT_ID).map(
        (conversation): NewEvent => ({
          type: "conversation.created",
          data: { conversation },
        }),
      ),
    ]);
    await until(
      () => q.queryByRole("button", { name: /^Boss,/ }),
      "the bot column",
    );
    // OB-66: no "Archived bots" group and no archived chat row, so a deleted bot's history
    // can't be opened.
    expect(q.queryByRole("list", { name: "Archived bots" })).toBeNull();
    expect(q.queryByRole("button", { name: /^Archived bots:/ })).toBeNull();
    expect(sent).toEqual([]);
  });

  test("landing on a bot opens its newest conversation", async () => {
    const { q, sent } = await chatScreen([f.boss, coder], f.boss.id);
    await until(
      () => openChat(q) === f.conversation.title,
      "Boss's selected conversation",
    );
    await send(q, "from setup");
    expect(sent.at(-1)?.conversationId).toBe(f.conversation.id);
  });

  test("a bot with no conversation opens ready to chat, the first message starts one with it, and that conversation opens so the next goes there too", async () => {
    const { q, sent } = await chatScreen();
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");

    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Coder"));
    });

    // Not a dead end: the pane is open (on a phone too) and the composer takes text.
    expect(composer(q).disabled).toBe(false);
    expect(heading(q)).toBe("Coder");
    expect(openChat(q)).toBe("New chat");
    expect(chip(q, "Coder").getAttribute("aria-current")).toBe("true");
    const pane = composer(q).closest("section");
    expect(pane?.className.split(" ")).toContain("flex");
    expect(pane?.className.split(" ")).not.toContain("hidden");

    await send(q, "hello coder");
    // The Hub is asked to start a conversation with Coder, not to post into Boss's.
    await until(() => sent.length === 1, "the first send");
    expect(sent[0]).toMatchObject({
      botId: coder.id,
      text: "hello coder",
    });
    // Sol, #461: the send carries a client message id for an idempotent retry.
    expect(sent[0]?.clientMessageId).toBeString();

    // OB-61: the conversation it started is Coder's main chat, named after the bot, and it
    // is what is open now.
    await until(() => openChat(q) === "Coder", "the main chat to open");
    expect(heading(q)).toBe("Coder");
    expect(chip(q, "Coder").getAttribute("aria-current")).toBe("true");

    // So the second message goes to that conversation, instead of starting another.
    await send(q, "and again");
    await until(() => sent.length === 2, "the second send");
    const second = sent[1];
    expect(second?.botId).toBeUndefined();
    expect(second?.conversationId).toBeDefined();
    expect(second?.conversationId).not.toBe(f.conversation.id);
    expect(second?.text).toBe("and again");
  });

  test("opening a conversation from the list after switching to a bot sends there, never to the bot picked before", async () => {
    const { q, sent } = await chatScreen();
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");
    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Coder"));
    });
    expect(heading(q)).toBe("Coder");
    expect(openChat(q)).toBe("New chat");

    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Boss"));
    });
    expect(heading(q)).toBe("Boss");
    expect(openChat(q)).toBe(f.conversation.title);
    expect(chip(q, "Boss").getAttribute("aria-current")).toBe("true");

    await send(q, "to boss");
    await until(() => sent.length === 1, "the send");
    expect(sent[0]).toMatchObject({
      conversationId: f.conversation.id,
      text: "to boss",
    });
  });

  test("going back from a new chat with a bot ends it: Back lands on the chat before, not a lingering draft", async () => {
    const { q } = await chatScreen();
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");
    await until(() => openChat(q) === f.conversation.title, "Boss's chat");
    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Coder"));
    });
    expect(openChat(q)).toBe("New chat");
    // OB-81/OB-86: Back (the phone's gesture) is the way out; the Chats screen's old "All
    // bots" button went with the chats drawer.
    await rtl.act(async () => {
      window.history.back();
    });
    await until(() => openChat(q) === f.conversation.title, "Boss's chat back");
    expect(heading(q)).toBe("Boss");
  });

  test("typing a new chat with one bot does not make every history-less bot listen", async () => {
    // Two bots with no conversation: the one being typed at listens, the other must not.
    const { q } = await chatScreen([f.boss, coder, researcher]);
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");
    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Coder"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(composer(q), { target: { value: "h" } });
    });
    expect(chip(q, "Coder").getAttribute("aria-label")).toContain("Listening");
    expect(chip(q, "Researcher").getAttribute("aria-label")).toContain("Idle");
  });

  test("switching to a bot that has a conversation opens its newest one rather than starting another", async () => {
    const { q, sent } = await chatScreen();
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");
    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Boss"));
    });
    expect(heading(q)).toBe("Boss");
    expect(openChat(q)).toBe(f.conversation.title);
    await send(q, "still boss");
    await until(() => sent.length === 1, "the send");
    expect(sent[0]).toMatchObject({
      conversationId: f.conversation.id,
      text: "still boss",
    });
  });

  test("the switcher asks for the bots again when the page is back in view, so a bot made in Settings or elsewhere is not missing", async () => {
    // First only Boss, then Boss and Coder, as after a create.
    const { q, hubBots, listedCount } = await chatScreen([f.boss]);
    await until(() => q.queryByRole("list", { name: "Bots" }), "the list");
    await rtl.act(() => new Promise((r) => setTimeout(r, 20)));
    expect(() => chip(q, "Coder")).toThrow();
    expect(listedCount()).toBeGreaterThanOrEqual(1);
    hubBots.now = [f.boss, coder];

    await rtl.act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    await until(() => {
      try {
        return chip(q, "Coder");
      } catch {
        return undefined;
      }
    }, "Coder after the list changed");
  });

  test("a bot Boss makes appears in the switcher at once, without a reload or refocus (OB-03)", async () => {
    const { q, hub, hubBots } = await chatScreen([f.boss]);
    await rtl.act(() => new Promise((r) => setTimeout(r, 20)));
    expect(() => chip(q, "Coder")).toThrow();
    hubBots.now = [f.boss, coder];
    await rtl.act(async () => {
      hub.emit({ type: "bot.changed", data: { bot: coder } });
    });
    await until(() => {
      try {
        return chip(q, "Coder");
      } catch {
        return undefined;
      }
    }, "Coder after bot.changed");
  });

  test("a new conversation with another bot asks for the bots again, so a deleted or newly shared bot is not left stale", async () => {
    const { q, listedCount } = await chatScreen();
    await until(() => q.queryByRole("list", { name: "Bots" }), "switcher");
    const before = listedCount();
    await rtl.act(async () => {
      rtl.fireEvent.click(chip(q, "Coder"));
    });
    await send(q, "hi");
    await until(() => listedCount() > before, "the list asked again");
  });
});
