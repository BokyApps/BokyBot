/**
 * OB-62 abuse cases: a restart or brain-change divider is written only into the caller's own
 * conversations. A member must never be able to make the Hub write into another user's chat,
 * and a shared bot's owner changing its brain must leave every member's transcript untouched
 * (INV-03, INV-04). A divider is Hub text and never model input, so it also can't smuggle a
 * value into a later prompt.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  botManager,
  type ClientConnection,
  createEventStream,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { ClientToHub, ErrorCode, newId, type UserId } from "@bokybot/protocol";

const stores: ReturnType<typeof memoryStorage>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});

function household() {
  const storage = memoryStorage();
  stores.push(storage);
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const stream = createEventStream({ storage, logger: silentLogger });
  const manager = botManager({
    storage,
    stream,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    isOwner: (id) => id === alice.user.id,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const call = async (
    userId: UserId,
    method: "bot.update",
    params: unknown,
  ) => {
    const fn = manager.client?.methods?.[method] as (
      conn: ClientConnection,
      params: unknown,
    ) => unknown;
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    );
  };
  return { storage, alice, bob, call };
}

describe("OB-62 context dividers: abuse cases", () => {
  test("a member cannot write a divider into another user's chat, and a shared bot's brain change leaves the member's transcript alone", async () => {
    const h = household();
    // Alice shares her bot, which gives Bob his own conversation with it.
    await h.call(h.alice.user.id, "bot.update", {
      botId: h.alice.bot.id,
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const bobsChat = h.storage.conversations
      .list(h.bob.user.id)
      .find((c) => c.botId === h.alice.bot.id);
    expect(bobsChat).toBeDefined();
    if (!bobsChat) return;
    h.storage.messages.create(h.bob.user.id, {
      id: newId("message"),
      conversationId: bobsChat.id,
      role: "user",
      text: "bob's own words",
      final: true,
      createdAt: h.alice.conversation.createdAt + 10,
    });
    const before = h.storage.messages.listByConversation(
      h.bob.user.id,
      bobsChat.id,
    );
    const bobHead = h.storage.events.headSeq(h.bob.user.id);

    // Bob is not the bot's owner: the call is refused before it changes anything (alike for
    // an unknown bot, so it can't even probe for one).
    const refused = await h
      .call(h.bob.user.id, "bot.update", {
        botId: h.alice.bot.id,
        brain: {
          kind: "api",
          providerId: h.alice.provider.id,
          model: "m1",
        },
      })
      .catch((e) => e as { code?: string });
    expect(refused).toMatchObject({ code: ErrorCode.Forbidden });

    // The owner's own change marks only their chats with the bot.
    await h.call(h.alice.user.id, "bot.update", {
      botId: h.alice.bot.id,
      brain: {
        kind: "api",
        providerId: h.alice.provider.id,
        model: "m1",
        reasoning: "high",
      },
    });
    const alicesOwn = h.storage.messages
      .listByConversation(h.alice.user.id, h.alice.conversation.id)
      .filter((m) => m.boundary !== undefined);
    expect(alicesOwn).toHaveLength(1);
    // Bob's conversation is byte-for-byte as it was, and no event for it was written to him.
    expect(
      h.storage.messages.listByConversation(h.bob.user.id, bobsChat.id),
    ).toEqual(before);
    const bobEvents = h.storage.events.list(h.bob.user.id, {
      after: bobHead,
    });
    expect(
      bobEvents.flatMap((e) =>
        e.type === "message.created" ? [e.data.message] : [],
      ),
    ).toEqual([]);
  });
});
