import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type BotId,
  type ConversationId,
  type MessageId,
  newId,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { restartBoundary } from "../agent/boundary.ts";
import { createLogger } from "../log.ts";
import { buildFtsQuery, messagesRepo } from "../storage/messages.ts";
import { migrate } from "../storage/migrate.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import type { HubToolContext } from "../tools/types.ts";
import { chatHistoryTools, runtimeHistoryTools } from "./history.ts";

function getHistoryTools(
  storage: Parameters<typeof runtimeHistoryTools>[0],
  opts?: Parameters<typeof runtimeHistoryTools>[1],
) {
  const [search, read, list] = runtimeHistoryTools(storage, opts);
  if (!search || !read || !list) throw new Error("missing history tools");
  return { search, read, list };
}

describe("buildFtsQuery", () => {
  test("quotes normalized tokens (prefix wildcard only for len >= 3, drops 1-char words, max 8 terms) and neutralizes FTS5 operators/punctuation", () => {
    expect(buildFtsQuery("deploy script")).toBe('"deploy"* "script"*');
    expect(buildFtsQuery("deploy script", "or")).toBe('"deploy"* OR "script"*');
    expect(buildFtsQuery('OR AND NOT NEAR "unclosed (foo:bar) * ^ - +')).toBe(
      '"OR" "AND"* "NOT"* "NEAR"* "unclosed"* "foo"* "bar"*',
    );
    expect(buildFtsQuery("foo_bar baz-qux v1.2.3 a b c")).toBe(
      '"foo"* "bar"* "baz"* "qux"* "v1"',
    );
    // NFD decomposed accents normalize to NFC instead of splitting around diacritics.
    expect(buildFtsQuery("cafe\u0301")).toBe('"café"*');
    // Capped at 8 distinct terms.
    expect(
      buildFtsQuery("one two three four five six seven eight nine ten"),
    ).toBe('"one"* "two"* "three"* "four"* "five"* "six"* "seven"* "eight"*');
    expect(buildFtsQuery("a b c")).toBeNull();
    expect(buildFtsQuery("??? --- *** ::: ()")).toBeNull();
    expect(buildFtsQuery("   ")).toBeNull();
  });
});

describe("cross-chat history_search, history_read, history_list", () => {
  test("exports chatHistoryTools alias with source=memory and risk=read", () => {
    const storage = memoryStorage();
    try {
      const tools = chatHistoryTools(storage);
      expect(tools.map((t) => t.def.spec.name)).toEqual([
        "history_search",
        "history_read",
        "history_list",
      ]);
      for (const tool of tools) {
        expect(tool.source).toBe("memory");
        expect(tool.def.spec.risk).toBe("read");
        expect(tool.def.spec.targetable).toBe(false);
      }
    } finally {
      storage.close();
    }
  });

  test("searches across all of the owner's conversations, ranks by BM25 with recency tie-break, and never returns another tenant's data", async () => {
    const storage = memoryStorage(() => T0 + 10 * 86_400_000);
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const bob = seedTenant(storage, "bob");
      const coder = storage.bots.create(alice.user.id, {
        id: newId("bot"),
        name: "Coder",
        avatar: "preset:coder",
        instructions: "Write code.",
        allowedDevices: "all",
        createdAt: T0,
        updatedAt: T0,
      });
      const conv2 = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: coder.id,
        title: "Database Migration Plan",
        createdAt: T0 + 100,
        updatedAt: T0 + 200,
      });

      const weakHit = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: "We briefly mentioned postgres once in passing.",
        final: true,
        createdAt: T0 + 50,
      });
      const strongHit = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: conv2.id,
        role: "assistant",
        text: "Postgres vacuum tuning for postgres replicas and postgres WAL archiving.",
        final: true,
        createdAt: T0 + 150,
      });
      // Non-final draft must be excluded from search.
      storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: conv2.id,
        role: "assistant",
        text: "Draft postgres streaming chunk",
        final: false,
        createdAt: T0 + 160,
      });
      // Bob's message with the same keyword must never appear.
      const bobMsg = storage.messages.create(bob.user.id, {
        id: newId("message"),
        conversationId: bob.conversation.id,
        role: "user",
        text: "Bob secret postgres password note",
        final: true,
        createdAt: T0 + 170,
      });

      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { search, read } = getHistoryTools(storage, {
        now: () => T0 + 10 * 86_400_000,
      });

      // Cross-chat search finds both of Alice's hits, ranked by BM25, never Bob's.
      const res = await search.run({ query: "postgres" }, ctx);
      expect(res.status).toBe("ok");
      const hits = JSON.parse(res.output) as Array<{
        id: string;
        conversationId: string;
        conversationTitle: string;
        botName: string;
        role: string;
        snippet: string;
      }>;
      expect(hits.map((h) => h.id)).toEqual([strongHit.id, weakHit.id]);
      expect(hits[0]).toMatchObject({
        conversationId: conv2.id,
        conversationTitle: "Database Migration Plan",
        botName: "Coder",
        role: "assistant",
      });
      expect(hits[0]?.snippet).toContain("Postgres");
      expect(hits[0]?.snippet).not.toContain("[Postgres]");
      expect(res.output).not.toContain(bobMsg.id);

      // Backwards-compatible history_read({ id }) works across conversations for owner's bots.
      const readStrong = await read.run({ id: strongHit.id }, ctx);
      expect(readStrong.status).toBe("ok");
      const win = JSON.parse(readStrong.output) as {
        conversationId: string;
        targetMessageId: string;
        messages: Array<{ id: string; text: string; target?: boolean }>;
      };
      expect(win.conversationId).toBe(conv2.id);
      expect(win.targetMessageId).toBe(strongHit.id);
      expect(win.messages.find((m) => m.target)?.text).toBe(strongHit.text);

      // Reading Bob's message fails closed.
      expect((await read.run({ id: bobMsg.id }, ctx)).error?.code).toBe(
        "not_found",
      );
      expect(
        (await read.run({ conversationId: bob.conversation.id }, ctx)).error
          ?.code,
      ).toBe("not_found");
    } finally {
      storage.close();
    }
  });

  test("filters search by bot (name & id), days, since, role, conversationId, currentOnly, and handles tricky FTS5 syntax safely", async () => {
    const DAY = 86_400_000;
    const nowMs = Date.parse("2026-10-15T12:00:00.000Z");
    const storage = memoryStorage(() => nowMs);
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const ops = storage.bots.create(alice.user.id, {
        id: newId("bot"),
        name: "Ops Bot",
        avatar: "preset:worker",
        instructions: "Ops.",
        allowedDevices: "all",
        createdAt: nowMs - 30 * DAY,
        updatedAt: nowMs - 30 * DAY,
      });
      const opsConv = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: ops.id,
        title: "Deploy Runbook",
        createdAt: nowMs - 20 * DAY,
        updatedAt: nowMs - 1 * DAY,
      });

      const oldUser = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: "deploying staging with OR NOT NEAR (v1.2-alpha)",
        final: true,
        createdAt: nowMs - 14 * DAY,
      });
      const recentAssistant = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: opsConv.id,
        role: "assistant",
        text: "Completed staging deployment on eu-west cluster.",
        final: true,
        createdAt: nowMs - 2 * DAY,
      });

      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { search } = getHistoryTools(storage, { now: () => nowMs });

      // Bot filter by case-insensitive name & by id.
      const byName = JSON.parse(
        (await search.run({ query: "staging", bot: "ops bot" }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(byName.map((h) => h.id)).toEqual([recentAssistant.id]);

      const byId = JSON.parse(
        (await search.run({ query: "staging", bot: ops.id }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(byId.map((h) => h.id)).toEqual([recentAssistant.id]);

      // Unknown bot returns empty list.
      expect(
        (await search.run({ query: "staging", bot: "NoSuchBot" }, ctx)).output,
      ).toBe("[]");

      // Role filter.
      const userOnly = JSON.parse(
        (await search.run({ query: "staging", role: "user" }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(userOnly.map((h) => h.id)).toEqual([oldUser.id]);

      // currentOnly restricts to ctx.conversationId.
      const current = JSON.parse(
        (await search.run({ query: "staging", currentOnly: true }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(current.map((h) => h.id)).toEqual([oldUser.id]);

      // Explicit conversationId filter.
      const explicitConv = JSON.parse(
        (
          await search.run(
            { query: "staging", conversationId: opsConv.id },
            ctx,
          )
        ).output,
      ) as Array<{ id: string }>;
      expect(explicitConv.map((h) => h.id)).toEqual([recentAssistant.id]);

      // Recency filters: days and since.
      const last5Days = JSON.parse(
        (await search.run({ query: "staging", days: 5 }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(last5Days.map((h) => h.id)).toEqual([recentAssistant.id]);

      const sinceOct10 = JSON.parse(
        (await search.run({ query: "staging", since: "2026-10-10" }, ctx))
          .output,
      ) as Array<{ id: string }>;
      expect(sinceOct10.map((h) => h.id)).toEqual([recentAssistant.id]);

      // Invalid calendar date in `since` or `before` returns invalid_args.
      expect(
        (await search.run({ query: "staging", since: "2026-02-30" }, ctx)).error
          ?.code,
      ).toBe("invalid_args");
      expect(
        (await search.run({ query: "staging", before: "2026-02-30" }, ctx))
          .error?.code,
      ).toBe("invalid_args");

      // `before` filter bounds upper date inclusively.
      const beforeOct05 = JSON.parse(
        (await search.run({ query: "staging", before: "2026-10-05" }, ctx))
          .output,
      ) as Array<{ id: string }>;
      expect(beforeOct05.map((h) => h.id)).toEqual([oldUser.id]);

      // Tricky FTS5 operator/punctuation queries never throw.
      const opQuery = JSON.parse(
        (await search.run({ query: 'OR NOT NEAR "v1.2-alpha) (*^:' }, ctx))
          .output,
      ) as Array<{ id: string }>;
      expect(opQuery.map((h) => h.id)).toEqual([oldUser.id]);

      expect(
        (await search.run({ query: '??? *** "---" ()' }, ctx)).output,
      ).toBe("[]");
    } finally {
      storage.close();
    }
  });

  test("history_read returns chronological before/after windows and reads latest messages by conversationId", async () => {
    const storage = memoryStorage();
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const conv = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: alice.bot.id,
        title: "Window Test",
        createdAt: T0 + 10,
        updatedAt: T0 + 60,
      });
      const msgs: MessageId[] = [];
      for (let i = 1; i <= 6; i++) {
        const m = storage.messages.create(alice.user.id, {
          id: newId("message"),
          conversationId: conv.id,
          role: i % 2 === 1 ? "user" : "assistant",
          text: `turn ${i}`,
          final: true,
          createdAt: T0 + 10 + i,
        });
        msgs.push(m.id);
      }

      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { read } = getHistoryTools(storage);

      // Default window (before=2, after=2) around message #4 -> turns 2..6.
      const target4 = msgs[3];
      if (!target4) throw new Error("missing target message");
      const res = await read.run({ id: target4 }, ctx);
      expect(res.status).toBe("ok");
      const win = JSON.parse(res.output) as {
        targetMessageId: string;
        messages: Array<{ id: string; text: string; target?: boolean }>;
      };
      expect(win.targetMessageId).toBe(target4);
      expect(win.messages.map((m) => m.text)).toEqual([
        "turn 2",
        "turn 3",
        "turn 4",
        "turn 5",
        "turn 6",
      ]);
      expect(win.messages[2]?.target).toBe(true);

      // Narrow window (before=1, after=0) around message #3 -> turns 2..3.
      const narrow = JSON.parse(
        (await read.run({ id: msgs[2], before: 1, after: 0 }, ctx)).output,
      ) as { messages: Array<{ text: string }> };
      expect(narrow.messages.map((m) => m.text)).toEqual(["turn 2", "turn 3"]);

      // Reading latest messages by conversationId without id.
      const tail = JSON.parse(
        (await read.run({ conversationId: conv.id, limit: 3 }, ctx)).output,
      ) as { messages: Array<{ text: string }> };
      expect(tail.messages.map((m) => m.text)).toEqual([
        "turn 4",
        "turn 5",
        "turn 6",
      ]);

      // Neither id nor conversationId -> invalid_args.
      expect((await read.run({}, ctx)).error?.code).toBe("invalid_args");
    } finally {
      storage.close();
    }
  });

  test("history_list lists newest conversations first with filters and accurate message counts", async () => {
    const DAY = 86_400_000;
    const nowMs = T0 + 10 * DAY;
    const storage = memoryStorage(() => nowMs);
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const writer = storage.bots.create(alice.user.id, {
        id: newId("bot"),
        name: "Writer",
        avatar: "preset:writer",
        instructions: "Write.",
        allowedDevices: "all",
        createdAt: T0,
        updatedAt: T0,
      });
      const convRecent = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: writer.id,
        title: "Blog Post Draft",
        createdAt: nowMs - 2 * DAY,
        updatedAt: nowMs - DAY,
      });
      storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: convRecent.id,
        role: "user",
        text: "Draft intro",
        final: true,
        createdAt: nowMs - DAY,
      });
      storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: convRecent.id,
        role: "assistant",
        text: "Here is the intro",
        final: true,
        createdAt: nowMs - DAY + 1,
      });
      // Non-final draft should not inflate messageCount.
      storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: convRecent.id,
        role: "assistant",
        text: "Streaming...",
        final: false,
        createdAt: nowMs - DAY + 2,
      });

      const convArchived = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: writer.id,
        title: "Old Archived Blog",
        createdAt: nowMs - 20 * DAY,
        updatedAt: nowMs - 15 * DAY,
        archivedAt: nowMs - 14 * DAY,
      });

      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { list } = getHistoryTools(storage, { now: () => nowMs });

      const allActive = JSON.parse((await list.run({}, ctx)).output) as Array<{
        id: string;
        title: string;
        botName: string;
        messageCount: number;
      }>;
      expect(allActive.map((c) => c.id)).toEqual([
        convRecent.id,
        alice.conversation.id,
      ]);
      expect(allActive[0]).toMatchObject({
        title: "Blog Post Draft",
        botName: "Writer",
        messageCount: 2,
      });

      // Title substring filter + includeArchived.
      const withArchived = JSON.parse(
        (await list.run({ query: "blog", includeArchived: true }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(withArchived.map((c) => c.id)).toEqual([
        convRecent.id,
        convArchived.id,
      ]);

      // Bot & days filter.
      const recentWriter = JSON.parse(
        (await list.run({ bot: "writer", days: 3 }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(recentWriter.map((c) => c.id)).toEqual([convRecent.id]);

      // `since` and `before` date filters on history_list.
      const recentDay = new Date(nowMs - DAY).toISOString().slice(0, 10);
      const olderDay = new Date(nowMs - 5 * DAY).toISOString().slice(0, 10);
      const sinceRecent = JSON.parse(
        (await list.run({ since: recentDay }, ctx)).output,
      ) as Array<{ id: string }>;
      expect(sinceRecent.map((c) => c.id)).toEqual([convRecent.id]);
      const beforeOlder = JSON.parse(
        (await list.run({ before: olderDay, includeArchived: true }, ctx))
          .output,
      ) as Array<{ id: string }>;
      expect(beforeOlder.map((c) => c.id)).not.toContain(convRecent.id);
      expect(beforeOlder.map((c) => c.id)).toContain(convArchived.id);
      expect((await list.run({ before: "2026-02-30" }, ctx)).error?.code).toBe(
        "invalid_args",
      );
    } finally {
      storage.close();
    }
  });

  test("searchHistory ranks strict AND hits first and fills remaining limit with OR fallback", async () => {
    const storage = memoryStorage();
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const both = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: "Configuring wireguard tunnel on mikrotik router",
        final: true,
        createdAt: T0 + 10,
      });
      const onlyOne = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: "Updated mikrotik firmware yesterday",
        final: true,
        createdAt: T0 + 20,
      });
      const hits = storage.messages.searchHistory(
        alice.user.id,
        "wireguard mikrotik",
        { limit: 5 },
      );
      expect(hits.map((h) => h.messageId)).toEqual([both.id, onlyOne.id]);
    } finally {
      storage.close();
    }
  });

  test("history_read budgets long messages before serialization, always returns valid JSON under 16k chars, and never drops targetMessageId", async () => {
    const storage = memoryStorage();
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const conv = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: alice.bot.id,
        title: "Long Window",
        createdAt: T0 + 10,
        updatedAt: T0 + 60,
      });
      const ids: MessageId[] = [];
      for (let i = 0; i < 15; i++) {
        const m = storage.messages.create(alice.user.id, {
          id: newId("message"),
          conversationId: conv.id,
          role: i % 2 === 0 ? "user" : "assistant",
          text:
            i === 7
              ? `TARGET_MARKER ${"T".repeat(9_000)}`
              : `NEIGHBOR_${i} ${"N".repeat(4_000)}`,
          final: true,
          createdAt: T0 + 10 + i,
        });
        ids.push(m.id);
      }

      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { read } = getHistoryTools(storage);
      const targetId = ids[7];
      if (!targetId) throw new Error("missing target");

      const res = await read.run({ id: targetId, before: 7, after: 7 }, ctx);
      expect(res.status).toBe("ok");
      expect(res.truncated).toBe(true);
      expect(res.output.length).toBeLessThanOrEqual(16_000);

      // Must parse as valid JSON and preserve targetMessageId capped at 6,000 chars.
      const parsed = JSON.parse(res.output) as {
        targetMessageId: string;
        messages: Array<{
          id: string;
          text: string;
          target?: boolean;
          truncated?: boolean;
        }>;
      };
      expect(parsed.targetMessageId).toBe(targetId);
      const targetMsg = parsed.messages.find((m) => m.id === targetId);
      expect(targetMsg).toBeDefined();
      expect(targetMsg?.target).toBe(true);
      expect(targetMsg?.truncated).toBe(true);
      expect(targetMsg?.text.length).toBeLessThanOrEqual(6_000);
      for (const m of parsed.messages) {
        if (m.id !== targetId) {
          expect(m.text.length).toBeLessThanOrEqual(1_500);
          expect(m.truncated).toBe(true);
        }
      }

      // Recent conversation mode also returns valid JSON under 16k chars.
      const recent = await read.run(
        { conversationId: conv.id, limit: 15 },
        ctx,
      );
      expect(recent.status).toBe("ok");
      expect(recent.truncated).toBe(true);
      expect(recent.output.length).toBeLessThanOrEqual(16_000);
      const parsedRecent = JSON.parse(recent.output) as {
        messages: Array<{ text: string; truncated?: boolean }>;
      };
      expect(parsedRecent.messages.length).toBeGreaterThan(0);
      for (const m of parsedRecent.messages) {
        expect(m.text.length).toBeLessThanOrEqual(1_500);
        expect(m.truncated).toBe(true);
      }
    } finally {
      storage.close();
    }
  });

  test("OB-62: shared/restricted history tools stop at the newest restart line while owner's own bots can recall pre-restart history", async () => {
    const storage = memoryStorage();
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const before = storage.messages.listByConversation(
        alice.user.id,
        alice.conversation.id,
      )[0];
      if (!before) throw new Error("missing message");
      // The restart line comes after the first message; one message follows it.
      const divider = storage.messages.create(
        alice.user.id,
        restartBoundary(alice.conversation.id, alice.bot.name, T0 + 10),
      );
      const after = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: "after the fresh line",
        final: true,
        createdAt: T0 + 11,
      });

      // Restricted / external / shared runs respect the restart boundary strictly.
      const restricted = getHistoryTools(storage, {
        restrictToConversation: true,
      });
      expect(
        (await restricted.search.run({ query: before.text }, ctx)).output,
      ).toBe("[]");
      expect(
        (await restricted.read.run({ id: before.id }, ctx)).error?.code,
      ).toBe("not_found");
      expect(
        (await restricted.read.run({ id: divider.id }, ctx)).error?.code,
      ).toBe("not_found");

      const readAfter = await restricted.read.run(
        { id: after.id, before: 5 },
        ctx,
      );
      expect(readAfter.status).toBe("ok");
      const win = JSON.parse(readAfter.output) as {
        messages: Array<{ id: string; text: string }>;
      };
      expect(win.messages.map((m) => m.id)).toEqual([after.id]);
      expect(win.messages[0]?.text).toBe(after.text);

      expect(
        (await restricted.search.run({ query: "fresh line" }, ctx)).output,
      ).toContain(after.id);
      // The divider itself is never a result, even for a query that matches its label.
      expect(
        (await restricted.search.run({ query: "restarted" }, ctx)).output,
      ).toBe("[]");

      // Owner's own interactive bot CAN recall pre-restart main-chat history (while still hiding the divider).
      const ownerTools = getHistoryTools(storage);
      expect(
        (await ownerTools.search.run({ query: before.text }, ctx)).output,
      ).toContain(before.id);
      expect((await ownerTools.read.run({ id: before.id }, ctx)).status).toBe(
        "ok",
      );
      expect(
        (await ownerTools.read.run({ id: divider.id }, ctx)).error?.code,
      ).toBe("not_found");
    } finally {
      storage.close();
    }
  });

  test("FTS5 triggers stay synchronized on insert, update, and delete, and scrub removes registered secrets", async () => {
    const storage = memoryStorage();
    const logger = createLogger({ level: "silent" });
    const secret = "super-secret-vault-token-99887766";
    logger.addSecret(secret);
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const ctx: HubToolContext = {
        userId: alice.user.id,
        bot: alice.bot,
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      };
      const { search, read } = getHistoryTools(storage, {
        scrub: logger.scrub,
      });

      const msg = storage.messages.create(alice.user.id, {
        id: newId("message"),
        conversationId: alice.conversation.id,
        role: "user",
        text: `Token alpha\x07 value is ${secret}`,
        final: true,
        createdAt: T0 + 20,
      });

      const s1 = await search.run({ query: "alpha" }, ctx);
      expect(s1.output).toContain(msg.id);
      expect(s1.output).not.toContain(secret);
      expect(s1.output).not.toContain("\x07");
      expect(s1.output).toContain("[redacted]");

      const r1 = await read.run({ id: msg.id }, ctx);
      expect(r1.output).not.toContain(secret);
      expect(r1.output).toContain("[redacted]");

      // Update text: old term disappears, new term becomes searchable.
      storage.messages.update(alice.user.id, msg.id, {
        text: "Replaced with omega milestone",
      });
      expect((await search.run({ query: "alpha" }, ctx)).output).toBe("[]");
      expect((await search.run({ query: "omega" }, ctx)).output).toContain(
        msg.id,
      );

      // Delete message: disappears from FTS5 immediately.
      storage.messages.delete(alice.user.id, msg.id);
      expect((await search.run({ query: "omega" }, ctx)).output).toBe("[]");
    } finally {
      storage.close();
    }
  });

  test("backfills messages that existed prior to v142_memory_overhaul", () => {
    const db = new Database(":memory:", { strict: true });
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version < 142),
      );
      const userId = newId("user") as UserId;
      const botId = newId("bot") as BotId;
      const convId = newId("conversation") as ConversationId;
      const msgId = newId("message") as MessageId;
      db.query(
        "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Alice', 'owner', 1, 0)",
      ).run(userId);
      db.query(
        "INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary) VALUES (?, ?, 'Boss', 'preset:boss', 'Help', '{}', '[]', '[]', '\"all\"', 'personal', 1, 1, 1)",
      ).run(botId, userId);
      db.query(
        "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES (?, ?, ?, 'Archive', 1, 1)",
      ).run(convId, userId, botId);
      db.query(
        "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'user', 'Pre-migration observability checklist', 1, 10)",
      ).run(msgId, userId, convId);

      migrate(db);
      const hits = messagesRepo(db).searchHistory(userId, "observability");
      expect(hits.map((h) => h.messageId)).toEqual([msgId]);
    } finally {
      db.close();
    }
  });
});
