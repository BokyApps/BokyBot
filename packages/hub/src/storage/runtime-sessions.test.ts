import { describe, expect, test } from "bun:test";
import { newId, type RuntimeId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { StorageError } from "./errors.ts";

describe("DF-32 bot brains", () => {
  test("an api brain mirrors the bot's model and effort, so the two can never disagree", () => {
    const s = memoryStorage();
    const { user, bot, provider } = seedTenant(s, "alice", "owner");
    const updated = s.bots.update(user.id, bot.id, {
      model: { providerId: provider.id, model: "m9" },
      reasoningEffort: "low",
      // A stale api brain is ignored: `model` and `reasoningEffort` are its values.
      brain: { kind: "api", model: "other" },
    });
    expect(updated?.brain).toEqual({
      kind: "api",
      providerId: provider.id,
      model: "m9",
      reasoning: "low",
    });
  });

  test("a runtime brain is kept as set through other edits, and switching back rebuilds the api brain", () => {
    const s = memoryStorage();
    const { user, bot } = seedTenant(s, "alice", "owner");
    const brain = {
      kind: "runtime" as const,
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    };
    // DF-57: a DF-32 `runtime` brain is stored as the `harness` brain it names.
    const harness = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      model: "opus",
      reasoning: "high",
      accountId: "default",
    };
    expect(s.bots.update(user.id, bot.id, { brain })?.brain).toEqual(harness);
    expect(
      s.bots.update(user.id, bot.id, { reasoningEffort: "low" })?.brain,
    ).toEqual(harness);
    const back = s.bots.update(user.id, bot.id, { brain: { kind: "api" } });
    expect(back?.brain).toEqual({
      kind: "api",
      ...(back?.model
        ? { providerId: back.model.providerId, model: back.model.model }
        : {}),
      reasoning: "low",
    });
  });

  test("a runtime id outside the schema is refused before it is stored", () => {
    const s = memoryStorage();
    const { user, bot } = seedTenant(s, "alice", "owner");
    expect(() =>
      s.bots.update(user.id, bot.id, {
        brain: {
          kind: "harness",
          runtimeId: "../../bin/sh",
          accountId: "default",
        },
      }),
    ).toThrow(StorageError);
    expect(s.bots.get(user.id, bot.id)?.brain?.kind).toBe("api");
  });
});

describe("DF-32 runtime sessions", () => {
  test("a conversation keeps one resume id per runtime, and a later put replaces it", () => {
    const s = memoryStorage();
    const { user, conversation } = seedTenant(s, "alice", "owner");
    expect(s.runtimeSessions.get(user.id, conversation.id, "fake")).toBeNull();
    s.runtimeSessions.put(user.id, conversation.id, "fake", "sess-1");
    s.runtimeSessions.put(user.id, conversation.id, "codex", "thread-1");
    s.runtimeSessions.put(user.id, conversation.id, "fake", "sess-2");
    expect(s.runtimeSessions.get(user.id, conversation.id, "fake")).toBe(
      "sess-2",
    );
    expect(s.runtimeSessions.get(user.id, conversation.id, "codex")).toBe(
      "thread-1",
    );
  });

  test("another user can neither read nor overwrite a conversation's session", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    const cnv = alice.conversation.id;
    s.runtimeSessions.put(alice.user.id, cnv, "fake", "alice-session");
    expect(s.runtimeSessions.get(bob.user.id, cnv, "fake")).toBeNull();
    // Bob's write fails the conversation's foreign key or changes nothing; never Alice's id.
    try {
      s.runtimeSessions.put(bob.user.id, cnv, "fake", "bob-session");
    } catch {}
    expect(s.runtimeSessions.get(alice.user.id, cnv, "fake")).toBe(
      "alice-session",
    );
  });

  test("an empty or oversized resume id is refused, and deleting the conversation drops its sessions", () => {
    const s = memoryStorage();
    const { user, conversation } = seedTenant(s, "alice", "owner");
    expect(() =>
      s.runtimeSessions.put(user.id, conversation.id, "fake", ""),
    ).toThrow(StorageError);
    expect(() =>
      s.runtimeSessions.put(user.id, conversation.id, "fake", "x".repeat(257)),
    ).toThrow(StorageError);
    s.runtimeSessions.put(user.id, conversation.id, "fake", "sess-1");
    s.db.exec("PRAGMA foreign_keys = ON");
    s.db.query("DELETE FROM conversations WHERE id = ?").run(conversation.id);
    expect(s.runtimeSessions.get(user.id, conversation.id, "fake")).toBeNull();
  });

  test("OB-50 dropping a bot's sessions leaves another bot's alone and starts a new brain generation", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const second = s.conversations.create(alice.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "alice's other chat",
      createdAt: T0 + 2,
      updatedAt: T0 + 2,
    });
    const sibling = s.bots.create(alice.user.id, {
      id: newId("bot"),
      name: "sibling",
      avatar: "preset:default",
      instructions: "",
      tools: [],
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const own = `fake:default:${alice.bot.id}` as RuntimeId;
    const legacy = `claude-code:${alice.bot.id}` as RuntimeId;
    const other = `fake:default:${sibling.id}` as RuntimeId;
    s.runtimeSessions.put(alice.user.id, alice.conversation.id, own, "one");
    s.runtimeSessions.put(alice.user.id, second.id, legacy, "two");
    s.runtimeSessions.put(alice.user.id, second.id, other, "three");
    const before = s.runtimeSessions.brainGeneration(alice.bot.id);

    expect(s.runtimeSessions.dropForBot(alice.bot.id)).toBe(2);
    expect(
      s.runtimeSessions.get(alice.user.id, alice.conversation.id, own),
    ).toBeNull();
    expect(s.runtimeSessions.get(alice.user.id, second.id, legacy)).toBeNull();
    // A different bot in the same chat is not this bot's session to drop.
    expect(s.runtimeSessions.get(alice.user.id, second.id, other)).toBe(
      "three",
    );
    expect(s.runtimeSessions.brainGeneration(alice.bot.id)).toBe(before + 1);
  });

  test("OB-50 dropping a shared bot's sessions reaches a member's own conversation", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    // The owner shares the bot; Bob chats with it in his own conversation.
    s.bots.update(alice.user.id, alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
    });
    const cnv = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "bob's chat",
      createdAt: T0 + 2,
      updatedAt: T0 + 2,
    });
    const key = `claude-code:default:${alice.bot.id}` as RuntimeId;
    s.runtimeSessions.put(bob.user.id, cnv.id, key, "bob-session");
    // bob's own bot in his own chat is a different bot: not this drop's to take.
    const bobsKey = `claude-code:default:${bob.bot.id}` as RuntimeId;
    s.runtimeSessions.put(bob.user.id, cnv.id, bobsKey, "other-session");

    expect(s.runtimeSessions.dropForBot(alice.bot.id)).toBe(1);
    expect(s.runtimeSessions.get(bob.user.id, cnv.id, key)).toBeNull();
    expect(s.runtimeSessions.get(bob.user.id, cnv.id, bobsKey)).toBe(
      "other-session",
    );
  });

  test("OB-50 a brain change also drops a bare pre-PR-355 session claimLegacy would take", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const other = seedTenant(s, "carol", "owner");
    // What a pre-PR-355 Hub left: the runtime id alone, no `:<botId>`.
    s.runtimeSessions.put(
      alice.user.id,
      alice.conversation.id,
      "claude-code" as RuntimeId,
      "legacy",
    );
    // Carol's chat with her own bot keeps her bare row: it is not Alice's to claim.
    s.runtimeSessions.put(
      other.user.id,
      other.conversation.id,
      "claude-code" as RuntimeId,
      "carol's",
    );
    expect(s.runtimeSessions.dropForBot(alice.bot.id)).toBe(1);
    expect(
      s.runtimeSessions.get(
        alice.user.id,
        alice.conversation.id,
        "claude-code" as RuntimeId,
      ),
    ).toBeNull();
    expect(
      s.runtimeSessions.get(
        other.user.id,
        other.conversation.id,
        "claude-code" as RuntimeId,
      ),
    ).toBe("carol's");
  });

  test("dropAll clears all sessions and increments brainGeneration for every bot", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const other = seedTenant(s, "carol", "owner");
    const genA = s.runtimeSessions.brainGeneration(alice.bot.id);
    const genB = s.runtimeSessions.brainGeneration(other.bot.id);
    s.runtimeSessions.put(
      alice.user.id,
      alice.conversation.id,
      `claude-code:default:${alice.bot.id}` as RuntimeId,
      "s1",
    );
    s.runtimeSessions.put(
      other.user.id,
      other.conversation.id,
      `codex:default:${other.bot.id}` as RuntimeId,
      "s2",
    );
    expect(s.runtimeSessions.dropAll()).toBe(2);
    expect(
      s.runtimeSessions.get(
        alice.user.id,
        alice.conversation.id,
        `claude-code:default:${alice.bot.id}` as RuntimeId,
      ),
    ).toBeNull();
    expect(
      s.runtimeSessions.get(
        other.user.id,
        other.conversation.id,
        `codex:default:${other.bot.id}` as RuntimeId,
      ),
    ).toBeNull();
    expect(s.runtimeSessions.brainGeneration(alice.bot.id)).toBe(genA + 1);
    expect(s.runtimeSessions.brainGeneration(other.bot.id)).toBe(genB + 1);
  });

  test("listResumeIds returns distinct stored resume ids for bare and scoped keys of that runtime only", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const second = s.conversations.create(alice.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "task thread",
      createdAt: T0 + 2,
      updatedAt: T0 + 2,
    });
    s.runtimeSessions.put(
      alice.user.id,
      alice.conversation.id,
      "antigravity" as RuntimeId,
      "agy-legacy-1",
    );
    s.runtimeSessions.put(
      alice.user.id,
      alice.conversation.id,
      `antigravity:default:${alice.bot.id}` as RuntimeId,
      "agy-main-1",
    );
    s.runtimeSessions.put(
      alice.user.id,
      second.id,
      `antigravity:default:${alice.bot.id}` as RuntimeId,
      "agy-task-1",
    );
    s.runtimeSessions.put(
      alice.user.id,
      second.id,
      `codex:default:${alice.bot.id}` as RuntimeId,
      "codex-other",
    );
    s.runtimeSessions.put(
      alice.user.id,
      second.id,
      `antigravity-extra:default:${alice.bot.id}` as RuntimeId,
      "prefix-collision",
    );

    expect(s.runtimeSessions.listResumeIds("antigravity").sort()).toEqual([
      "agy-legacy-1",
      "agy-main-1",
      "agy-task-1",
    ]);
  });
});
