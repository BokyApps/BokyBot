/**
 * The OpenAI Responses API as an inbound dialect (H-18b), so Codex CLI can use the H-18
 * proxy: Codex posts to `{base}/responses` with `input` items, not chat messages.
 *
 * Like the chat shape, the body is parsed into the Hub's `LlmMessage`s and never forwarded,
 * so nothing in it can name a URL, a header or a key (T6.06). Text only: an image part is
 * refused. Sampling settings are not passed on; `instructions` becomes the system prompt.
 *
 * The answer is written as the Responses API's `output` items and, when asked, as its SSE
 * events (`response.created` … `response.completed`, or `response.incomplete` for a cut-off
 * answer). Codex reads a function call from `response.output_item.added` and
 * `response.function_call_arguments.delta`. A cut-off answer completes no call (BUG-10): the
 * call never finished, and a client that ran it would run it again when it retried the turn.
 */
import { z } from "zod";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import type { Dialect, Frame, Writer } from "./frames.ts";
import type { Usage } from "./openai.ts";

const Text = z.string().max(1_000_000);
const CallId = z.string().min(1).max(200);
const Name = z.string().min(1).max(128);
// An input item is parsed by `toLlm`, not the schema: a replayed turn carries `reasoning`
// and `compaction` items this proxy has nothing to do with, and refusing the whole request
// over one would break a real Codex conversation (H-18b).
const InputItem = z.record(z.string(), z.unknown());

export const ResponsesRequest = z.object({
  model: z.string().min(1).max(300),
  input: z.union([Text, z.array(InputItem).max(2000)]),
  instructions: z.string().max(1_000_000).optional(),
  tools: z.array(z.unknown()).max(128).optional(),
  stream: z.boolean().optional(),
});
export type ResponsesRequest = z.infer<typeof ResponsesRequest>;

/**
 * The text of a message's `content`, refusing anything that isn't text. A replayed assistant
 * turn uses `output_text`, a user turn `input_text`, and a refusal its own part (H-18b).
 */
function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let out = "";
  for (const part of content) {
    if (typeof part !== "object" || part === null) return null;
    const p = part as { type?: unknown; text?: unknown; refusal?: unknown };
    if (p.type === "input_text" || p.type === "output_text") {
      if (typeof p.text !== "string") return null;
      out += p.text;
    } else if (p.type === "refusal") {
      if (typeof p.refusal !== "string") return null;
      out += p.refusal;
    } else {
      // `input_image`, `computer_screenshot` and whatever comes next: text only (H-18).
      return null;
    }
  }
  return out;
}

/** A tool from either the flat Responses shape or the older nested one. */
function toolOf(raw: unknown): LlmToolDef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  // Only `type:"function"` maps to a function tool. Codex's custom/freeform tools
  // (`type:"custom"`, e.g. `apply_patch`) have a name but no JSON parameters; treating one
  // as a function would make the model answer with a `function_call` Codex can't route to
  // it (H-18b review). Anything unrecognised is left out rather than guessed at.
  if (t.type !== "function") return null;
  const fn =
    typeof t.function === "object" && t.function !== null
      ? (t.function as Record<string, unknown>)
      : t;
  if (typeof fn.name !== "string" || fn.name === "") return null;
  const parameters =
    typeof fn.parameters === "object" && fn.parameters !== null
      ? fn.parameters
      : { type: "object", properties: {} };
  return {
    name: fn.name.slice(0, 128),
    description:
      typeof fn.description === "string" ? fn.description.slice(0, 8192) : "",
    parameters: parameters as Record<string, unknown>,
  };
}

/**
 * The request's messages and tools, or the name of the first thing that doesn't map.
 * Consecutive assistant items (a message plus its function calls) merge into one turn; a
 * tool output follows as its own `tool` message, matching the chat shape.
 */
export function toLlm(
  req: ResponsesRequest,
):
  | { ok: true; messages: LlmMessage[]; tools: LlmToolDef[] }
  | { ok: false; error: string } {
  const messages: LlmMessage[] = [];
  if (req.instructions !== undefined && req.instructions !== "") {
    messages.push({ role: "system", content: req.instructions });
  }
  const items =
    typeof req.input === "string"
      ? [{ type: "message", role: "user", content: req.input }]
      : req.input;
  let assistant: { content: string; toolCalls: LlmToolCall[] } | null = null;
  const flush = () => {
    if (!assistant) return;
    messages.push({
      role: "assistant",
      content: assistant.content,
      ...(assistant.toolCalls.length > 0
        ? { toolCalls: assistant.toolCalls }
        : {}),
    });
    assistant = null;
  };
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const it = item as Record<string, unknown>;
    if (it.type === "function_call") {
      const callId = CallId.safeParse(it.call_id);
      const name = Name.safeParse(it.name);
      if (!callId.success || !name.success) {
        return {
          ok: false,
          error: "function_call: call_id and name are required",
        };
      }
      if (it.arguments !== undefined && typeof it.arguments !== "string") {
        return {
          ok: false,
          error: "function_call: arguments must be a string",
        };
      }
      let args: unknown;
      try {
        args = JSON.parse((it.arguments as string) || "{}");
      } catch {
        return { ok: false, error: "function_call: arguments must be JSON" };
      }
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return {
          ok: false,
          error: "function_call: arguments must be an object",
        };
      }
      assistant ??= { content: "", toolCalls: [] };
      assistant.toolCalls.push({
        callId: callId.data,
        name: name.data,
        args: args as Record<string, unknown>,
      });
      continue;
    }
    if (it.type === "function_call_output") {
      const callId = CallId.safeParse(it.call_id);
      if (!callId.success) {
        return {
          ok: false,
          error: "function_call_output: call_id is required",
        };
      }
      flush();
      const output = textOf(it.output);
      if (output === null) {
        return { ok: false, error: "function_call_output: text only" };
      }
      messages.push({
        role: "tool",
        callId: callId.data,
        content: output,
      });
      continue;
    }
    // Everything else the Responses API can carry — a `reasoning` item, a `compaction`
    // item, a web-search call — is not the model's turn: skip it, don't refuse (H-18b).
    if (it.type !== undefined && it.type !== "message") continue;
    const role = it.role as string | undefined;
    if (
      role !== "system" &&
      role !== "developer" &&
      role !== "user" &&
      role !== "assistant"
    ) {
      continue;
    }
    const text = textOf(it.content);
    if (text === null) {
      return { ok: false, error: "content: text only" };
    }
    if (role === "assistant") {
      assistant ??= { content: "", toolCalls: [] };
      assistant.content += text;
      continue;
    }
    flush();
    messages.push({
      role: role === "user" ? "user" : "system",
      content: text,
    });
  }
  flush();
  const tools: LlmToolDef[] = [];
  for (const raw of req.tools ?? []) {
    const tool = toolOf(raw);
    if (tool) tools.push(tool);
  }
  return { ok: true, messages, tools };
}

// ── Response formatting ─────────────────────────────────────────────────────────

const usageOf = (u: Usage) => ({
  input_tokens: u.prompt_tokens,
  output_tokens: u.completion_tokens,
  total_tokens: u.total_tokens,
});

/**
 * The output items of an answer. `a.toolCalls` is what the turn produced, `calls` what it
 * completed: a turn that was cut off completes none (BUG-10), so a client never runs a
 * partial call, and the buffered answer carries the same items as the streamed one. A turn
 * that produced no call always carries a message, even an empty one.
 */
const outputItems = (
  a: { content: string; reasoning: string; toolCalls: LlmToolCall[] },
  calls: readonly LlmToolCall[],
): object[] => {
  const items: object[] = [];
  if (a.reasoning !== "") {
    items.push({
      type: "reasoning",
      summary: [{ type: "summary_text", text: a.reasoning }],
    });
  }
  if (a.content !== "" || a.toolCalls.length === 0) {
    items.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: a.content }],
    });
  }
  for (const c of calls) {
    items.push({
      type: "function_call",
      call_id: c.callId,
      name: c.name,
      arguments: JSON.stringify(c.args),
      status: "completed",
    });
  }
  return items;
};

const responseBody = (
  a: {
    id: string;
    created: number;
    model: string;
    content: string;
    reasoning: string;
    toolCalls: LlmToolCall[];
  },
  status: string,
  usage: Usage,
  output: object[],
) => ({
  id: a.id,
  object: "response",
  created_at: a.created,
  model: a.model,
  status,
  // A cut-off answer needs the reason the Responses API carries; Codex reads the event
  // name, so the buffered body must say why it stopped too (H-18b review).
  ...(status === "incomplete"
    ? { incomplete_details: { reason: "max_output_tokens" } }
    : {}),
  output,
  output_text: a.content,
  usage: usageOf(usage),
});

/** One streamed Responses answer. */
class ResponsesWriter implements Writer {
  readonly #base: { id: string; created: number; model: string };
  #nextIndex = 0;
  #messageIndex = -1;
  #messageId: string | null = null;
  #reasoningIndex = -1;
  #reasoningId: string | null = null;
  #content = "";
  #reasoning = "";
  #calls = new Map<number, { id: string; call: LlmToolCall }>();
  #incomplete = false;

  constructor(base: { id: string; created: number; model: string }) {
    this.#base = base;
  }

  open(): Frame[] {
    const skeleton = (status: string) => ({
      id: this.#base.id,
      object: "response",
      created_at: this.#base.created,
      model: this.#base.model,
      status,
      output: [],
      usage: null,
    });
    return [
      {
        event: "response.created",
        data: { type: "response.created", response: skeleton("in_progress") },
      },
      {
        event: "response.in_progress",
        data: {
          type: "response.in_progress",
          response: skeleton("in_progress"),
        },
      },
    ];
  }

  event(e: LlmEvent): Frame[] {
    switch (e.type) {
      case "text": {
        this.#content += e.text;
        const frames: Frame[] = [];
        if (this.#messageIndex === -1) {
          this.#messageIndex = this.#nextIndex++;
          this.#messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
          frames.push(
            this.#itemAdded(this.#messageIndex, {
              type: "message",
              id: this.#messageId,
              status: "in_progress",
              role: "assistant",
              content: [],
            }),
            {
              event: "response.content_part.added",
              data: {
                type: "response.content_part.added",
                item_id: this.#messageId,
                output_index: this.#messageIndex,
                content_index: 0,
                part: { type: "output_text", text: "" },
              },
            },
          );
        }
        frames.push({
          event: "response.output_text.delta",
          data: {
            type: "response.output_text.delta",
            item_id: this.#messageId,
            output_index: this.#messageIndex,
            content_index: 0,
            delta: e.text,
          },
        });
        return frames;
      }
      case "reasoning": {
        this.#reasoning += e.text;
        const frames: Frame[] = [];
        if (this.#reasoningIndex === -1) {
          this.#reasoningIndex = this.#nextIndex++;
          this.#reasoningId = `rs_${crypto.randomUUID().replaceAll("-", "")}`;
          frames.push(
            this.#itemAdded(this.#reasoningIndex, {
              type: "reasoning",
              id: this.#reasoningId,
              summary: [],
            }),
          );
        }
        frames.push({
          event: "response.reasoning_summary_text.delta",
          data: {
            type: "response.reasoning_summary_text.delta",
            item_id: this.#reasoningId,
            output_index: this.#reasoningIndex,
            summary_index: 0,
            delta: e.text,
          },
        });
        return frames;
      }
      case "done":
        // A provider that stopped on length or was cancelled ends incomplete, like the
        // buffered answer.
        if (e.reason === "length" || e.reason === "cancelled") {
          this.#incomplete = true;
        }
        return [];
      case "tool_call": {
        const index = this.#nextIndex++;
        const id = `fc_${crypto.randomUUID().replaceAll("-", "")}`;
        this.#calls.set(index, {
          id,
          call: { callId: e.callId, name: e.name, args: e.args },
        });
        return [
          this.#itemAdded(index, {
            type: "function_call",
            id,
            call_id: e.callId,
            name: e.name,
            arguments: "",
          }),
          {
            event: "response.function_call_arguments.delta",
            data: {
              type: "response.function_call_arguments.delta",
              item_id: id,
              output_index: index,
              delta: JSON.stringify(e.args),
            },
          },
        ];
      }
      default:
        return [];
    }
  }

  #itemAdded(outputIndex: number, item: object): Frame {
    return {
      event: "response.output_item.added",
      data: {
        type: "response.output_item.added",
        output_index: outputIndex,
        item,
      },
    };
  }

  budgeted(): Frame[] {
    // Stopped at the budget: the answer is incomplete, not a clean finish (H-18b).
    this.#incomplete = true;
    return [];
  }

  error(message: string, code: string): Frame {
    return {
      event: "error",
      data: { type: "error", error: { message, code, type: "api_error" } },
    };
  }

  /**
   * The final output items, completed and ordered by `output_index`. A call is completed
   * only when the turn was: a turn the provider cut off ends with a call that never
   * finished, and a client that ran it would run it again when it retried the turn
   * (BUG-10).
   */
  #entries(completeCalls: boolean): [number, object][] {
    const entries: [number, object][] = [];
    if (this.#reasoningIndex !== -1) {
      entries.push([
        this.#reasoningIndex,
        {
          type: "reasoning",
          id: this.#reasoningId,
          summary: [{ type: "summary_text", text: this.#reasoning }],
        },
      ]);
    }
    if (this.#messageIndex !== -1) {
      entries.push([
        this.#messageIndex,
        {
          type: "message",
          id: this.#messageId,
          status: "completed",
          role: "assistant",
          content: [
            { type: "output_text", text: this.#content, annotations: [] },
          ],
        },
      ]);
    }
    if (completeCalls) {
      for (const [index, { id, call }] of this.#calls) {
        entries.push([
          index,
          {
            type: "function_call",
            id,
            call_id: call.callId,
            name: call.name,
            arguments: JSON.stringify(call.args),
            status: "completed",
          },
        ]);
      }
    }
    entries.sort((a, b) => a[0] - b[0]);
    return entries;
  }

  end(usage: Usage, status: string): Frame[] {
    // A provider failure ends the response as failed, never as a short clean turn
    // (H-18b review): Codex takes the final message from `output_item.done` and an
    // unknown `error` followed by `response.completed` reads as a complete answer.
    const failed =
      status !== "ok" && status !== "budget" && status !== "cancelled";
    if (failed) {
      const a = {
        ...this.#base,
        content: this.#content,
        reasoning: this.#reasoning,
        toolCalls: [...this.#calls.values()].map((c) => c.call),
      };
      return [
        {
          event: "response.failed",
          data: {
            type: "response.failed",
            response: {
              // A failed turn completed no call either (BUG-10).
              ...responseBody(a, "failed", usage, outputItems(a, [])),
              error: {
                code: status,
                message:
                  status === "timeout"
                    ? "the provider took too long"
                    : "the provider failed",
              },
            },
          },
        },
      ];
    }
    this.#incomplete = this.#incomplete || status === "cancelled";
    const entries = this.#entries(!this.#incomplete);
    const frames: Frame[] = [];
    if (this.#messageIndex !== -1) {
      frames.push({
        event: "response.output_text.done",
        data: {
          type: "response.output_text.done",
          item_id: this.#messageId,
          output_index: this.#messageIndex,
          content_index: 0,
          text: this.#content,
        },
      });
    }
    // Done items in the same `output_index` order as the stream, so a client that follows
    // the indices never sees the final output reordered (H-18b review).
    for (const [index, item] of entries) {
      frames.push({
        event: "response.output_item.done",
        data: { type: "response.output_item.done", output_index: index, item },
      });
    }
    // The event name, not just the status, must say a stream was cut off: Codex reads
    // `response.completed` as a clean finish whatever the status, so an incomplete turn
    // is written as `response.incomplete` (H-18b review).
    frames.push({
      event: this.#incomplete ? "response.incomplete" : "response.completed",
      data: {
        type: this.#incomplete ? "response.incomplete" : "response.completed",
        response: responseBody(
          {
            ...this.#base,
            content: this.#content,
            reasoning: this.#reasoning,
            toolCalls: [...this.#calls.values()].map((c) => c.call),
          },
          this.#incomplete ? "incomplete" : "completed",
          usage,
          entries.map(([, item]) => item),
        ),
      },
    });
    return frames;
  }
}

const stopFor = (finish: LlmFinishReason): string =>
  finish === "length" || finish === "cancelled" ? "incomplete" : "completed";

export function responsesDialect(): Dialect {
  return {
    idPrefix: "resp_",
    complete: (a) => {
      const status = stopFor(a.finish);
      // A cut-off turn completes no call, like the streamed shape (BUG-10).
      return responseBody(
        a,
        status,
        a.usage,
        outputItems(a, status === "incomplete" ? [] : a.toolCalls),
      );
    },
    writer: (base) => new ResponsesWriter(base),
  };
}
