/**
 * `todo` (DA-06): the plan for one conversation. The model rewrites the list as the work
 * changes and reads it back when it needs to remember where it got to, the way Docker
 * Agent's agents keep a to-do while they work.
 *
 * The list is scaffolding for the run, not a record: it lives in memory on the Hub only,
 * is never written to disk or to the conversation, and is lost when the Hub restarts. Its
 * output is the model's own text, so a call does not taint the run by itself (`taints:
 * false`) — checking a plan must never be what turns a later write or command into an
 * approval (INV-10). But a list outlives its run, so it keeps the taint of the run that
 * wrote it and hands that on to whoever reads it (review 1): an injected step can't reach
 * the next run looking like the model's own. Items are one line each, so a list can't grow
 * the Hub or smuggle hidden characters back into the prompt.
 */
import { defineTool, type TrustSource } from "@bokybot/protocol";
import { z } from "zod";
import { type HubTool, stripInvisible, toolError } from "./types.ts";

export const TODO_STATUSES = ["pending", "in_progress", "done"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

/** Items one conversation may hold. */
export const TODO_ITEM_LIMIT = 20;
/** Characters one item may hold. */
export const TODO_ITEM_CHARS = 200;
/** Conversations whose lists the Hub keeps, least recently used dropped first. */
export const TODO_CONVERSATION_LIMIT = 64;

export const todoDef = defineTool({
  name: "todo",
  description:
    "Keep the list of steps for what you are doing. `write` replaces the whole list, `list` reads it back. One item is one short line, in the order you will do it, with its status. The list is yours alone: it is not saved and the user does not see it, so never quote it as your answer.",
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

/** One item as one line: hidden characters gone, whitespace collapsed. */
function oneLine(text: string): string {
  return stripInvisible(text).replace(/\s+/g, " ").trim();
}

function render(items: readonly TodoItem[]): string {
  return items
    .map((item, i) => `${i + 1}. [${item.status}] ${oneLine(item.content)}`)
    .join("\n");
}

export function todoTool(options: { conversations?: number } = {}): HubTool {
  const limit = options.conversations ?? TODO_CONVERSATION_LIMIT;
  /**
   * Keyed by user and conversation (INV-04), so a list outlives one message and reaches the
   * next run, with the taint of the run that wrote it.
   */
  const lists = new Map<
    string,
    { items: TodoItem[]; taint: readonly TrustSource[] }
  >();
  /** Moves a key to the most recently used end, dropping the oldest past the cap. */
  const touch = (
    key: string,
    list: { items: TodoItem[]; taint: readonly TrustSource[] },
  ) => {
    lists.delete(key);
    lists.set(key, list);
    while (lists.size > limit) {
      const oldest = lists.keys().next().value;
      if (oldest === undefined) break;
      lists.delete(oldest);
    }
    return list;
  };

  return {
    def: todoDef,
    source: "hub",
    taints: false,
    async run(args, ctx) {
      // The loop always passes the conversation; without one there is no list to key, and a
      // shared fallback would be one list for every caller (review 5).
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
        // Reading a plan keeps it, so another conversation's writes can't evict it (review 9).
        const { items, taint } = touch(key, found);
        return ok(render(items), taint);
      }
      const written = Array.isArray(args.items) ? args.items : [];
      if (written.length === 0) {
        return toolError("invalid_args", "todo: `write` needs `items`");
      }
      // The loop validated the schema; normalising here keeps what is stored and echoed back
      // one line per item, whatever the model wrote.
      const items = written.map((item) => ({
        content: oneLine(String(item.content ?? "")),
        status: item.status,
      }));
      if (items.some((item) => item.content === "")) {
        // Hidden characters are the only way past the schema's `min(1)`: an item that is
        // nothing but them says nothing, so the write is refused rather than half-taken.
        return toolError("invalid_args", "todo: an item has no text");
      }
      // A tainted run with no recorded source still taints, as history does (loop.ts). The
      // loop fills `taintSources` from its own `TrustSource` set.
      const taint: readonly TrustSource[] = ctx.taintSources?.length
        ? (ctx.taintSources as readonly TrustSource[])
        : ctx.tainted
          ? ["model"]
          : [];
      return ok(render(touch(key, { items, taint }).items), taint);
    },
  };
}

function ok(output: string, taint: readonly TrustSource[] = []) {
  return {
    status: "ok" as const,
    output,
    truncated: false,
    ...(taint.length > 0 ? { taintSources: taint } : {}),
  };
}
