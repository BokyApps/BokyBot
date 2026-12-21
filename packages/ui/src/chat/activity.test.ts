import { describe, expect, test } from "bun:test";
import { BotId, type Conversation, ConversationId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  avatarState,
  botLiveConversations,
  dominantState,
  latestBotConversation,
  runErrorHint,
} from "./activity.ts";

/**
 * RF-16: the activity edges `chat-view.test.tsx` leaves unpinned — an ask that outranks
 * a run still going, and the provider error code that names the same fix as an HTTP 401.
 */
describe("what a conversation is doing (U-12, F1)", () => {
  test("a card waiting on the user outranks a run that is still going", () => {
    const asking = avatarState({
      run: { ...f.run, status: "running" },
      steps: [],
      streaming: true,
      asking: true,
      seen: false,
    });
    expect(asking).toBe("review");
  });

  test("dominantState ranks active asks and work above errors, done, and idle", () => {
    expect(dominantState([])).toBe("idle");
    expect(dominantState(["idle", "done"])).toBe("done");
    expect(dominantState(["done", "error"])).toBe("error");
    expect(dominantState(["error", "listening"])).toBe("listening");
    expect(dominantState(["listening", "thinking"])).toBe("thinking");
    expect(dominantState(["thinking", "talking"])).toBe("talking");
    expect(dominantState(["talking", "working"])).toBe("working");
    expect(dominantState(["working", "review"])).toBe("review");
  });

  test("a provider that reports a bad key by code gets the same fix as an HTTP 401", () => {
    expect(
      runErrorHint({ code: "bad_key", message: "the key was rejected" }),
    ).toBe("Check the provider key in Settings > Brains.");
    // The word "key" alone in a message is not that code (INV-21: the text is untrusted).
    expect(
      runErrorHint({ code: "provider_error", message: "the key was rejected" }),
    ).toBeUndefined();
    expect(
      runErrorHint({ code: "runtime_unavailable", message: "no folder" }),
    ).toContain("Settings → Brains");
    expect(
      runErrorHint({ code: "device_offline", message: "offline" }),
    ).toContain("Settings → Devices");
    expect(runErrorHint({ code: "empty_answer", message: "blank" })).toContain(
      "Retry",
    );
    expect(runErrorHint({ code: "timeout", message: "timed out" })).toContain(
      "Retry",
    );
  });

  test("latestBotConversation picks the newest live chat (topical or main) and ignores archived chats", () => {
    const otherBotId = BotId.parse("bot_other00001");
    const mainOld: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_main0001"),
      kind: "main",
      updatedAt: 1000,
      createdAt: 1000,
    };
    const topicNewer: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_topic0001"),
      title: "Comparison",
      kind: "topic",
      updatedAt: 2000,
      createdAt: 1500,
    };
    const topicArchivedNewest: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_topic0002"),
      title: "Archived",
      kind: "topic",
      updatedAt: 5000,
      createdAt: 4000,
      archivedAt: 5000,
    };
    const otherBotChat: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_other0001"),
      botId: otherBotId,
      kind: "topic",
      updatedAt: 9000,
      createdAt: 9000,
    };

    // Unsorted input: newest live topical chat wins over older main and newer archived chats.
    const mixed = [mainOld, topicArchivedNewest, topicNewer, otherBotChat];
    expect(botLiveConversations(mixed, f.boss.id).map((c) => c.id)).toEqual([
      topicNewer.id,
      mainOld.id,
    ]);
    expect(latestBotConversation(mixed, f.boss.id)?.id).toBe(topicNewer.id);

    // When main chat has the newest activity, main chat wins over older topical chats.
    const mainNewest: Conversation = { ...mainOld, updatedAt: 3000 };
    expect(
      latestBotConversation([topicNewer, mainNewest, otherBotChat], f.boss.id)
        ?.id,
    ).toBe(mainNewest.id);

    // A bot with no live chats returns undefined.
    expect(
      latestBotConversation([topicArchivedNewest], f.boss.id),
    ).toBeUndefined();
  });
});
