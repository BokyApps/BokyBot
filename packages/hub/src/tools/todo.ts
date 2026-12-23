/** `todo` (DA-06): in-memory per-conversation plan; propagates taint of the writer (INV-10). */
import {
  type ConversationId,
  defineTool,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { type HubTool, stripInvisible, toolError } from "./types.ts";

export const TODO_STATUSES = ["pending", "in_progress", "done"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export const TODO_ITEM_LIMIT = 20;
export const TODO_ITEM_CHARS = 200;
export const TODO_CONVERSATION_LIMIT = 64;

const WS_RE = /\s+/g;

export const todoDef = defineTool({
  name: "todo",
  description:
    "Keep the list of steps for what you are doing. `write` replaces the whole list, `list` reads it back. One item is one short plain-English line, in the order you will do it, with its status. Never quote it as your final answer; in background tasks, step labels power the user's live progress bar, so keep them concise and free of secrets, raw commands, or file paths.",
  params: z.object({
    action: z.enum(["list", "write"]),
    items: z
      .array(
        z.object({
          content: z.string().min(1).max(TODO_ITEM_CHARS),
          status: z.enum(TODO_STATUSES),
        }),
      )
      .min(1)
      .max(TODO_ITEM_LIMIT)
      .optional(),
  }),
  targetable: false,
  risk: "read",
});

const oneLine = (text: string): string =>
  stripInvisible(text).replace(WS_RE, " ").trim();

const render = (items: readonly TodoItem[]): string =>
  items
    .map((it, i) => `${i + 1}. [${it.status}] ${oneLine(it.content)}`)
    .join("\n");

const ok = (output: string, taint: readonly TrustSource[] = []) => ({
  status: "ok" as const,
  output,
  truncated: false,
  ...(taint.length > 0 ? { taintSources: taint } : {}),
});

export interface TodoWriteEvent {
  userId: UserId;
  conversationId: ConversationId;
  items: readonly TodoItem[];
}

export function todoTool(
  options: {
    conversations?: number;
    onWrite?: (event: TodoWriteEvent) => void;
  } = {},
): HubTool {
  const limit = options.conversations ?? TODO_CONVERSATION_LIMIT;
  const lists = new Map<
    string,
    { items: TodoItem[]; taint: readonly TrustSource[] }
  >();
  const touch = (
    key: string,
    entry: { items: TodoItem[]; taint: readonly TrustSource[] },
  ) => {
    lists.delete(key);
    lists.set(key, entry);
    while (lists.size > limit) {
      const oldest = lists.keys().next().value;
      if (oldest === undefined) break;
      lists.delete(oldest);
    }
    return entry;
  };

  return {
    def: todoDef,
    source: "hub",
    taints: false,
    async run(args, ctx) {
      if (!ctx.conversationId) {
        return toolError(
          "invalid_args",
          "todo: no conversation to keep a list in",
        );
      }
      const key = `${ctx.userId}:${ctx.conversationId}`;
      if (args.action === "list") {
        const found = lists.get(key);
        if (!found) return ok("No items on the list.");
        const { items, taint } = touch(key, found);
        return ok(render(items), taint);
      }
      const written = Array.isArray(args.items) ? args.items : [];
      if (!written.length) {
        return toolError("invalid_args", "todo: `write` needs `items`");
      }
      const items = written.map((it) => ({
        content: oneLine(String(it.content ?? "")),
        status: it.status,
      }));
      if (items.some((it) => !it.content)) {
        return toolError("invalid_args", "todo: an item has no text");
      }
      const taint: readonly TrustSource[] = ctx.taintSources?.length
        ? (ctx.taintSources as readonly TrustSource[])
        : ctx.tainted
          ? ["model"]
          : [];
      const saved = touch(key, { items, taint }).items;
      try {
        options.onWrite?.({
          userId: ctx.userId,
          conversationId: ctx.conversationId,
          items: saved,
        });
      } catch {
        // Progress listeners must never break the todo tool.
      }
      return ok(render(saved), taint);
    },
  };
}
