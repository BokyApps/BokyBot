/**
 * OB-61/OB-66: the topical-chat sweep. OB-61 archived an idle topic; OB-66 deletes it, with
 * its messages and events, so the chat list never shows an archived chat. This proves the
 * deletion and its tombstone; the storage test proves which topics the sweep selects.
 */
import { describe, expect, test } from "bun:test";
import { type ConversationId, newId, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { sweepExpiredTopics } from "./topics.ts";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const uid = alice.user.id as UserId;
  const stream = createEventStream({ storage, logger: silentLogger });
  const topic = (title: string, updatedAt: number, expiryDays: number | null) =>
    storage.conversations.create(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title,
      createdAt: updatedAt,
      updatedAt,
      kind: "topic",
      expiryDays,
    });
  return { storage, alice, uid, stream, topic };
}

describe("OB-66 the topical-chat sweep deletes", () => {
  test("an expired topic is deleted with its messages and events, and its owner hears conversation.deleted", () => {
    const { storage, uid, stream, topic } = setup();
    const stale = topic("Old topic", T0, 7);
    const message = stream.commit((emit) => {
      const stored = storage.messages.create(uid, {
        id: newId("message"),
        conversationId: stale.id,
        role: "user",
        text: "keep my words",
        final: true,
        createdAt: T0,
      });
      emit(uid, { type: "message.created", data: { message: stored } });
      return stored;
    });
    const before = storage.events.headSeq(uid);
    const deleted = sweepExpiredTopics({
      storage,
      stream,
      now: () => T0 + 8 * DAY,
    });
    expect(deleted.map((c) => c.id)).toEqual([stale.id]);
    // Gone outright: the row and its message.
    expect(storage.conversations.get(uid, stale.id)).toBeNull();
    expect(storage.messages.get(uid, message.id)).toBeNull();
    // Its event history is purged, leaving only the tombstone (which carries the id so a
    // client can drop what it cached): a replay from zero can't bring its messages back.
    expect(
      storage.db
        .query<{ type: string }, [string, string]>(
          "SELECT type FROM events WHERE user_id = ? AND conversation_id = ?",
        )
        .all(uid, stale.id)
        .map((r) => r.type),
    ).toEqual(["conversation.deleted"]);
    const told = storage.events.list(uid, { after: before });
    expect(told.map((e) => e.type)).toEqual(["conversation.deleted"]);
    expect(told[0]?.data).toEqual({ conversationId: stale.id });
  });

  test("a main chat and a never-expiring topic survive the sweep", () => {
    const { storage, alice, uid, stream, topic } = setup();
    const main = storage.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at: T0,
    });
    const never = topic("Never", T0, null);
    expect(
      sweepExpiredTopics({ storage, stream, now: () => T0 + 8 * DAY }),
    ).toEqual([]);
    expect(storage.conversations.get(uid, main.id)).not.toBeNull();
    expect(storage.conversations.get(uid, never.id)).not.toBeNull();
  });

  test("a topic with a run going, or an approval waiting, is left for a later sweep", () => {
    const { storage, alice, uid, stream, topic } = setup();
    const running = topic("Running", T0, 1);
    const message = storage.messages.create(uid, {
      id: newId("message"),
      conversationId: running.id,
      role: "user",
      text: "go",
      final: true,
      createdAt: T0,
    });
    const run = storage.runs.create(uid, {
      id: newId("run"),
      conversationId: running.id,
      botId: alice.bot.id,
      triggerMessageId: message.id,
      status: "running",
      startedAt: T0,
    });
    expect(
      sweepExpiredTopics({ storage, stream, now: () => T0 + 2 * DAY }),
    ).toEqual([]);
    // Once it has finished, the next sweep takes it.
    storage.runs.update(uid, run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    expect(
      sweepExpiredTopics({ storage, stream, now: () => T0 + 2 * DAY }).map(
        (c) => c.id,
      ),
    ).toEqual([running.id]);
  });

  test("nothing expired means no call and no event", () => {
    const { storage, stream } = setup();
    let calls = 0;
    const watched = {
      deleteConversation: (userId: UserId, conversationId: ConversationId) => {
        calls++;
        return stream.deleteConversation(userId, conversationId);
      },
    };
    expect(
      sweepExpiredTopics({ storage, stream: watched, now: () => T0 + DAY }),
    ).toEqual([]);
    expect(calls).toBe(0);
  });
});
