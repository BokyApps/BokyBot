import { expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { restartBoundary } from "../agent/boundary.ts";
import type { HubToolContext } from "../tools/types.ts";
import { runtimeHistoryTools } from "./history.ts";

test("history recovery only returns the current user's current conversation", async () => {
  const storage = memoryStorage();
  try {
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");
    const ctx: HubToolContext = {
      userId: alice.user.id,
      bot: alice.bot,
      conversationId: alice.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
    };
    const [search, read] = runtimeHistoryTools(storage);
    if (!search || !read) throw new Error("missing history tools");
    const own = storage.messages.listByConversation(
      alice.user.id,
      alice.conversation.id,
    )[0];
    const foreign = storage.messages.listByConversation(
      bob.user.id,
      bob.conversation.id,
    )[0];
    if (!own || !foreign) throw new Error("missing messages");
    expect((await read.run({ id: own.id }, ctx)).output).toBe(own.text);
    expect((await read.run({ id: foreign.id }, ctx)).error?.code).toBe(
      "not_found",
    );
    expect(
      (
        await read.run(
          { id: own.id },
          { ...ctx, conversationId: bob.conversation.id },
        )
      ).error?.code,
    ).toBe("not_found");
    const result = await search.run({ query: own.text.slice(0, 5) }, ctx);
    expect(result.output).toContain(own.id);
    expect(result.output).not.toContain(foreign.id);
    expect(
      (
        await search.run(
          { query: own.text },
          { ...ctx, conversationId: bob.conversation.id },
        )
      ).output,
    ).toBe("[]");
  } finally {
    storage.close();
  }
});

test("OB-62: the history tools stop at the newest restart line, and refuse an id above it", async () => {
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
    storage.messages.create(
      alice.user.id,
      restartBoundary(alice.conversation.id, alice.bot.name, T0 + 10),
    );
    const after = storage.messages.create(alice.user.id, {
      id: newId("message"),
      conversationId: alice.conversation.id,
      role: "user",
      text: "after the restart line",
      final: true,
      createdAt: T0 + 11,
    });
    const [search, read] = runtimeHistoryTools(storage);
    if (!search || !read) throw new Error("missing history tools");
    // Nothing above the line is found, not even by its exact text.
    const found = await search.run({ query: before.text }, ctx);
    expect(found.output).toBe("[]");
    expect((await read.run({ id: before.id }, ctx)).error?.code).toBe(
      "not_found",
    );
    // What came after it is still readable.
    expect((await read.run({ id: after.id }, ctx)).output).toBe(after.text);
    expect((await search.run({ query: "restart line" }, ctx)).output).toContain(
      after.id,
    );
    // The divider itself is never a result, even for a query that matches its label.
    expect((await search.run({ query: "restarted" }, ctx)).output).toBe("[]");
  } finally {
    storage.close();
  }
});
