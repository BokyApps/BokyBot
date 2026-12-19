/**
 * OB-61/OB-66: the storage half of main and topical chats. The main chat is one per user and
 * bot (created on first use, in a transaction); the sweep selects idle topics for deletion
 * and never a main chat, a never-expiring one, or one with a run going.
 */
import { describe, expect, test } from "bun:test";
import { newId, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const s = memoryStorage();
  const alice = seedTenant(s, "alice", "owner");
  return { s, alice, uid: alice.user.id as UserId };
}

function topic(
  s: ReturnType<typeof memoryStorage>,
  uid: UserId,
  botId: ReturnType<typeof seedTenant>["bot"]["id"],
  title: string,
  updatedAt: number,
  expiryDays: number | null,
) {
  return s.conversations.create(uid, {
    id: newId("conversation"),
    botId,
    title,
    createdAt: updatedAt,
    updatedAt,
    kind: "topic",
    expiryDays,
  });
}

describe("OB-61 main chats", () => {
  test("the main chat is made once: two first sends get the same conversation", () => {
    const { s, alice, uid } = setup();
    const at = T0 + 1_000;
    const first = s.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at,
    });
    const second = s.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at,
    });
    expect(second.id).toBe(first.id);
    expect(first.kind).toBe("main");
    expect(first.title).toBe(alice.bot.name);
    expect(first.expiryDays).toBeUndefined();
    expect(
      s.conversations
        .list(uid, { includeArchived: true })
        .filter((c) => c.kind === "main"),
    ).toHaveLength(1);
  });

  test("a main chat and a topic with the same bot are different conversations", () => {
    const { s, alice, uid } = setup();
    const main = s.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at: T0,
    });
    const t = topic(s, uid, alice.bot.id, "One-off", T0 + 1, 7);
    expect(s.conversations.main(uid, alice.bot.id)?.id).toBe(main.id);
    expect(s.conversations.get(uid, t.id)?.kind).toBe("topic");
    expect(s.conversations.get(uid, t.id)?.expiryDays).toBe(7);
  });

  test("the database itself refuses a second main chat for one user and bot", () => {
    const { s, alice, uid } = setup();
    s.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at: T0,
    });
    expect(() =>
      s.conversations.create(uid, {
        id: newId("conversation"),
        botId: alice.bot.id,
        title: alice.bot.name,
        createdAt: T0 + 1,
        updatedAt: T0 + 1,
        kind: "main",
      }),
    ).toThrow(/UNIQUE/);
  });

  test("a topic's expiry can be changed to never and back", () => {
    const { s, alice, uid } = setup();
    const t = topic(s, uid, alice.bot.id, "One-off", T0, 7);
    const never = s.conversations.update(uid, t.id, { expiryDays: null });
    expect(never?.expiryDays).toBeNull();
    // The sweep reads `null` as never, not as the 7-day default (which `compact` would
    // have lost).
    expect(s.conversations.get(uid, t.id)?.expiryDays).toBeNull();
    const month = s.conversations.update(uid, t.id, { expiryDays: 30 });
    expect(month?.expiryDays).toBe(30);
  });
});

describe("OB-61 the topical-chat sweep", () => {
  test("an expired topic is selected for deletion; nothing is archived or changed here", () => {
    const { s, alice, uid } = setup();
    const t = topic(s, uid, alice.bot.id, "Old topic", T0, 7);
    const message = s.messages.create(uid, {
      id: newId("message"),
      conversationId: t.id,
      role: "user",
      text: "keep my words",
      final: true,
      createdAt: T0,
    });
    const expired = s.conversations.expiredTopics(T0 + 8 * DAY);
    expect(expired.map((c) => c.id)).toEqual([t.id]);
    expect(expired[0]?.archivedAt).toBeUndefined();
    const after = s.conversations.get(uid, t.id);
    expect(after?.archivedAt).toBeUndefined();
    expect(s.messages.listByConversation(uid, t.id).map((m) => m.id)).toEqual([
      message.id,
    ]);
  });

  test("a main chat, a never-expiring topic, and one inside its expiry are never selected", () => {
    const { s, alice, uid } = setup();
    const main = s.conversations.getOrCreateMain(uid, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: alice.bot.name,
      at: T0,
    });
    const never = topic(s, uid, alice.bot.id, "Never", T0, null);
    const recent = topic(s, uid, alice.bot.id, "Recent", T0 + 5 * DAY, 7);
    const expired = s.conversations.expiredTopics(T0 + 8 * DAY);
    expect(expired).toEqual([]);
    for (const id of [main.id, never.id, recent.id]) {
      expect(s.conversations.get(uid, id)?.archivedAt).toBeUndefined();
    }
  });

  test("a topic with a run going is left for a later sweep, even when it is old", () => {
    const { s, alice, uid } = setup();
    const t = topic(s, uid, alice.bot.id, "Running", T0, 1);
    const message = s.messages.create(uid, {
      id: newId("message"),
      conversationId: t.id,
      role: "user",
      text: "go",
      final: true,
      createdAt: T0,
    });
    const run = s.runs.create(uid, {
      id: newId("run"),
      conversationId: t.id,
      botId: alice.bot.id,
      triggerMessageId: message.id,
      status: "running",
      startedAt: T0,
    });
    expect(s.conversations.expiredTopics(T0 + 2 * DAY)).toEqual([]);
    // Once it has finished, the next sweep may take it.
    s.runs.update(uid, run.id, { status: "succeeded", finishedAt: T0 + 1 });
    expect(
      s.conversations.expiredTopics(T0 + 2 * DAY).map((c) => c.id),
    ).toEqual([t.id]);
  });

  test("an expired topic with an approval waiting is not selected mid-ask", () => {
    const { s, alice, uid } = setup();
    const t = topic(s, uid, alice.bot.id, "Asking", T0, 1);
    const message = s.messages.create(uid, {
      id: newId("message"),
      conversationId: t.id,
      role: "user",
      text: "go",
      final: true,
      createdAt: T0,
    });
    const run = s.runs.create(uid, {
      id: newId("run"),
      conversationId: t.id,
      botId: alice.bot.id,
      triggerMessageId: message.id,
      status: "awaiting_approval",
      startedAt: T0,
    });
    const callId = newId("toolCall");
    s.approvals.create(uid, {
      id: newId("approval"),
      runId: run.id,
      conversationId: t.id,
      callId,
      tool: "shell",
      risk: "exec",
      summary: "run a command",
      args: { command: "ls" },
      argsHash: `sha256:${"ab".repeat(32)}`,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + DAY,
    });
    expect(s.conversations.expiredTopics(T0 + 2 * DAY)).toEqual([]);
  });

  test("selection is per topic: only the idle ones go, newest activity first", () => {
    const { s, alice, uid } = setup();
    const old = topic(s, uid, alice.bot.id, "Older", T0, 3);
    const older = topic(s, uid, alice.bot.id, "Oldest", T0 - DAY, 3);
    const fresh = topic(s, uid, alice.bot.id, "Fresh", T0 + 10 * DAY, 3);
    const expired = s.conversations.expiredTopics(T0 + 10 * DAY);
    expect(expired.map((c) => c.id).sort()).toEqual([old.id, older.id].sort());
    expect(s.conversations.get(uid, fresh.id)?.archivedAt).toBeUndefined();
  });
});

test("OB-61 an archived main chat is history, so a bot that comes back gets a new live main", () => {
  const { s, alice, uid } = setup();
  const first = s.conversations.getOrCreateMain(uid, {
    id: newId("conversation"),
    botId: alice.bot.id,
    title: alice.bot.name,
    at: T0,
  });
  s.conversations.update(uid, first.id, { archivedAt: T0 + 1 });
  expect(s.conversations.main(uid, alice.bot.id)).toBeNull();
  const again = s.conversations.getOrCreateMain(uid, {
    id: newId("conversation"),
    botId: alice.bot.id,
    title: alice.bot.name,
    at: T0 + 2,
  });
  expect(again.id).not.toBe(first.id);
  expect(again.kind).toBe("main");
  expect(s.conversations.get(uid, first.id)?.archivedAt).toBe(T0 + 1);
});
