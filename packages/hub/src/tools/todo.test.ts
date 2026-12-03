import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type ConversationId,
  type RunId,
  type TrustSource,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import { TODO_CONVERSATION_LIMIT, todoDef, todoTool } from "./todo.ts";
import type { HubToolContext } from "./types.ts";

const ctx = (
  o: {
    userId?: string;
    conversationId?: string;
    runId?: string;
    tainted?: boolean;
    taintSources?: TrustSource[];
    unattended?: boolean;
  } = {},
): HubToolContext => ({
  userId: (o.userId ?? "user_test00") as UserId,
  bot: {} as unknown as Bot,
  ...(o.conversationId
    ? { conversationId: o.conversationId as ConversationId }
    : {}),
  ...(o.runId ? { runId: o.runId as RunId } : {}),
  ...(o.unattended ? { unattended: true } : {}),
  signal: new AbortController().signal,
  tainted: o.tainted ?? false,
  ...(o.taintSources ? { taintSources: o.taintSources } : {}),
});

describe("DA-06 todo", () => {
  test("a write replaces the list and reads back what is now on it", async () => {
    const tool = todoTool();
    const written = await tool.run(
      {
        action: "write",
        items: [
          { content: "find the repo", status: "in_progress" },
          { content: "run the tests", status: "pending" },
          { content: "report", status: "done" },
        ],
      },
      ctx({ conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    expect(written.status).toBe("ok");
    expect(written.output).toBe(
      "1. [in_progress] find the repo\n2. [pending] run the tests\n3. [done] report",
    );
    const read = await tool.run(
      { action: "list" },
      ctx({ conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    expect(read.output).toBe(written.output);
  });

  test("a list nobody has written to is empty, in either conversation", async () => {
    const tool = todoTool();
    const read = await tool.run(
      { action: "list" },
      ctx({ conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    expect(read).toMatchObject({
      status: "ok",
      output: "No items on the list.",
    });
  });

  test("each conversation has its own list, and neither can read the other's", async () => {
    const tool = todoTool();
    const mine = { conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" };
    const theirs = { conversationId: "con_bbbbbbbbbbbbbbbbbbbbbb" };
    await tool.run(
      { action: "write", items: [{ content: "mine", status: "pending" }] },
      ctx(mine),
    );
    expect((await tool.run({ action: "list" }, ctx(mine))).output).toBe(
      "1. [pending] mine",
    );
    expect((await tool.run({ action: "list" }, ctx(theirs))).output).toBe(
      "No items on the list.",
    );
    // Writing theirs cannot reach mine.
    await tool.run(
      { action: "write", items: [{ content: "theirs", status: "pending" }] },
      ctx(theirs),
    );
    expect((await tool.run({ action: "list" }, ctx(mine))).output).toBe(
      "1. [pending] mine",
    );
  });

  test("a list survives from one run of a conversation to the next", async () => {
    const tool = todoTool();
    const first = {
      conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa",
      runId: "run_1",
    };
    const second = {
      conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa",
      runId: "run_2",
    };
    await tool.run(
      { action: "write", items: [{ content: "one", status: "pending" }] },
      ctx(first),
    );
    expect((await tool.run({ action: "list" }, ctx(second))).output).toBe(
      "1. [pending] one",
    );
  });

  test("a caller with no conversation is refused, so there is no shared list to fall back to", async () => {
    const tool = todoTool();
    for (const c of [{}, { runId: "run_aaaaaaaaaaaaaaaaaaaaaaaa" }]) {
      const write = await tool.run(
        { action: "write", items: [{ content: "one", status: "pending" }] },
        ctx(c),
      );
      expect(write.error?.code).toBe("invalid_args");
      const list = await tool.run({ action: "list" }, ctx(c));
      expect(list.error?.code).toBe("invalid_args");
    }
  });

  test("two users with the same conversation id each get their own list (INV-04)", async () => {
    const tool = todoTool();
    const conversationId = "con_aaaaaaaaaaaaaaaaaaaaaaaa";
    await tool.run(
      { action: "write", items: [{ content: "alice's", status: "pending" }] },
      ctx({ userId: "user_alice", conversationId }),
    );
    expect(
      (
        await tool.run(
          { action: "list" },
          ctx({ userId: "user_bob00", conversationId }),
        )
      ).output,
    ).toBe("No items on the list.");
  });

  test("an item is one line, with hidden characters and newlines collapsed", async () => {
    const tool = todoTool();
    const written = await tool.run(
      {
        action: "write",
        items: [
          {
            content: "  first line\nsecond\u0000\u200b end\u202e ",
            status: "pending",
          },
        ],
      },
      ctx({ conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    expect(written.output).toBe("1. [pending] first line second end");
  });

  test("an item that is nothing but hidden characters is refused, not stored", async () => {
    const tool = todoTool();
    const c = { conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" };
    const refused = await tool.run(
      {
        action: "write",
        items: [{ content: "\u0000\u200b ", status: "pending" }],
      },
      ctx(c),
    );
    expect(refused.status).toBe("error");
    expect(refused.error?.code).toBe("invalid_args");
    expect((await tool.run({ action: "list" }, ctx(c))).output).toBe(
      "No items on the list.",
    );
  });

  test("a write with no items is refused rather than clearing the list", async () => {
    const tool = todoTool();
    const c = { conversationId: "con_aaaaaaaaaaaaaaaaaaaaaaaa" };
    await tool.run(
      { action: "write", items: [{ content: "keep", status: "pending" }] },
      ctx(c),
    );
    const refused = await tool.run({ action: "write" }, ctx(c));
    expect(refused.status).toBe("error");
    expect(refused.error?.code).toBe("invalid_args");
    expect((await tool.run({ action: "list" }, ctx(c))).output).toBe(
      "1. [pending] keep",
    );
  });

  test("the Hub keeps a bounded number of conversations, oldest first", async () => {
    const tool = todoTool();
    for (let i = 0; i < TODO_CONVERSATION_LIMIT + 1; i++) {
      await tool.run(
        { action: "write", items: [{ content: `c${i}`, status: "pending" }] },
        ctx({ conversationId: `con_${String(i).padStart(24, "0")}` }),
      );
    }
    // The first conversation's list was dropped; the newest two are still there.
    const read = async (i: number) =>
      (
        await tool.run(
          { action: "list" },
          ctx({ conversationId: `con_${String(i).padStart(24, "0")}` }),
        )
      ).output;
    expect(await read(0)).toBe("No items on the list.");
    expect(await read(TODO_CONVERSATION_LIMIT)).toBe("1. [pending] c64");
  });

  test("reading a list keeps it: writes to other conversations evict an unread one first", async () => {
    const tool = todoTool({ conversations: 2 });
    const c = (i: number) => ctx({ conversationId: `con_${i}` });
    const write = (i: number) =>
      tool.run(
        { action: "write", items: [{ content: `c${i}`, status: "pending" }] },
        c(i),
      );
    await write(0);
    await write(1);
    // Reading 0 makes 1 the oldest, so writing 2 drops 1, not the plan in use.
    await tool.run({ action: "list" }, c(0));
    await write(2);
    expect((await tool.run({ action: "list" }, c(0))).output).toBe(
      "1. [pending] c0",
    );
    expect((await tool.run({ action: "list" }, c(1))).output).toBe(
      "No items on the list.",
    );
  });

  test("it is a Hub-side, read-only tool that sends nothing anywhere", () => {
    expect(todoTool().def.spec).toMatchObject({
      targetable: false,
      risk: "read",
      egress: false,
    });
    expect(todoTool().source).toBe("hub");
    expect(todoTool().taints).toBe(false);
  });

  test("the schema caps the list and the item, and takes no extra argument", () => {
    const params = todoDef.spec.params as unknown as {
      properties: Record<string, { maxItems?: number }>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(params.required).toEqual(["action"]);
    expect(params.additionalProperties).toBe(false);
    expect(params.properties.items?.maxItems).toBe(20);
  });

  test("a call the schema rejects never reaches the tool", () => {
    const item = { content: "step", status: "pending" as const };
    const valid = (args: unknown) => validateArgs(todoDef.spec, args).ok;
    expect(valid({ action: "list" })).toBe(true);
    expect(valid({ action: "write", items: [item] })).toBe(true);
    // More items than the cap, a status that isn't one, an unknown action, an extra
    // argument, and a missing action all fail: the model is told `invalid_args`.
    expect(valid({ action: "write", items: Array(21).fill(item) })).toBe(false);
    expect(
      valid({ action: "write", items: [{ ...item, status: "maybe" }] }),
    ).toBe(false);
    expect(valid({ action: "sort" })).toBe(false);
    expect(valid({ action: "write", items: [item], device: "pc" })).toBe(false);
    expect(valid({ items: [item] })).toBe(false);
  });

  test("a list written by a tainted run hands its taint to whoever reads it, in a later run too (INV-10)", async () => {
    const tool = todoTool();
    const conversationId = "con_aaaaaaaaaaaaaaaaaaaaaaaa";
    const written = await tool.run(
      { action: "write", items: [{ content: "injected", status: "pending" }] },
      ctx({ conversationId, tainted: true, taintSources: ["shell"] }),
    );
    expect(written.taintSources).toEqual(["shell"]);
    // A later, clean run reads the list back with the writer's taint attached.
    const read = await tool.run(
      { action: "list" },
      ctx({ conversationId, runId: "run_2" }),
    );
    expect(read.output).toBe("1. [pending] injected");
    expect(read.taintSources).toEqual(["shell"]);
  });

  test("a tainted writer with no recorded source still taints the list, and a clean rewrite clears it", async () => {
    const tool = todoTool();
    const conversationId = "con_aaaaaaaaaaaaaaaaaaaaaaaa";
    await tool.run(
      { action: "write", items: [{ content: "x", status: "pending" }] },
      ctx({ conversationId, tainted: true }),
    );
    expect(
      (await tool.run({ action: "list" }, ctx({ conversationId })))
        .taintSources,
    ).toEqual(["model"]);
    // A clean run's own new list carries no taint: it replaced every item.
    await tool.run(
      { action: "write", items: [{ content: "y", status: "pending" }] },
      ctx({ conversationId }),
    );
    expect(
      (await tool.run({ action: "list" }, ctx({ conversationId })))
        .taintSources,
    ).toBeUndefined();
  });
});
