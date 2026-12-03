/**
 * The Anthropic Messages API as an inbound dialect (H-18b), so Claude Code can use the H-18
 * proxy: Claude Code posts to `{base}/v1/messages` with an Anthropic-shaped body.
 *
 * Like the chat shape, the body is parsed into the Hub's `LlmMessage`s and never forwarded
 * (T6.06). Text only: an image, a document or any other unknown block is refused. Sampling
 * settings (`max_tokens`, `temperature`…) are not passed on; the top-level `system` becomes
 * the system prompt.
 *
 * History blocks map the way H-24's outbound adapter maps them in reverse: `tool_use` is an
 * assistant call, `tool_result` a `tool` message, `thinking` reasoning. The answer is written
 * as a `message` object, or as the Anthropic SSE events (`message_start` … `message_stop`).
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

/**
 * Anthropic's error types by HTTP status (H-18b review): Claude Code reads
 * `{type:"error",error:{type,message}}`, and a Hub code (`provider_error`, `timeout`) must
 * not stand in for `error.type`. Anything unlisted is `api_error`.
 */
const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  529: "overloaded_error",
};

/** An error the way Anthropic clients read one. The message is ours, never the provider's. */
export const anthropicErrorBody = (message: string, status = 500) => ({
  type: "error",
  error: { type: ERROR_TYPES[status] ?? "api_error", message },
});

const Text = z.string().max(1_000_000);
// Tool ids and names are as bounded here as the Responses mapping's (H-18b review): an
// empty id or name, or one of unbounded length, is refused rather than passed on.
const CallId = z.string().min(1).max(200);
const Name = z.string().min(1).max(128);
const System = z.union([
  Text,
  z.array(z.object({ type: z.literal("text"), text: Text })).max(256),
]);
const ContentBlock = z.record(z.string(), z.unknown());
const UserMessage = z.object({
  role: z.literal("user"),
  content: z.union([Text, z.array(ContentBlock).max(256)]),
});
const AssistantMessage = z.object({
  role: z.literal("assistant"),
  content: z.union([Text, z.array(ContentBlock).max(256)]),
});
// Claude Code 2.1.x also sends a `role:"system"` message inside `messages` (its environment
// preamble), which the Anthropic API itself doesn't define; refusing it fails the whole turn
// at `messages.1` (H-18b e2e). It maps to a system `LlmMessage` like the top-level `system`.
const SystemMessage = z.object({
  role: z.literal("system"),
  content: z.union([Text, z.array(ContentBlock).max(256)]),
});
const Messages = z
  .array(z.union([UserMessage, AssistantMessage, SystemMessage]))
  .max(2000);

export const AnthropicRequest = z.object({
  model: z.string().min(1).max(300),
  max_tokens: z.number().int().positive().optional(),
  system: System.optional(),
  messages: Messages,
  tools: z.array(z.unknown()).max(128).optional(),
  stream: z.boolean().optional(),
});
export type AnthropicRequest = z.infer<typeof AnthropicRequest>;

function systemText(system: AnthropicRequest["system"]): string {
  if (system === undefined) return "";
  if (typeof system === "string") return system;
  return system.map((p) => p.text).join("");
}

/** The text of a tool result's content: a string, or text blocks; anything else is refused. */
function toolResultText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let out = "";
  for (const part of content) {
    if (typeof part !== "object" || part === null) return null;
    const p = part as Record<string, unknown>;
    if (p.type !== "text" || typeof p.text !== "string") return null;
    out += p.text;
  }
  return out;
}

function toolOf(raw: unknown): LlmToolDef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.name !== "string" || t.name === "") return null;
  // A built-in tool (`web_search_*`, `bash_*`, `text_editor_*`) has no JSON parameters:
  // mapped to a function, the model would answer with a call the client can't fill in
  // (BUG-10). Only a custom tool, typed or not, is passed on.
  if (t.type !== undefined && t.type !== "custom") return null;
  const schema =
    typeof t.input_schema === "object" && t.input_schema !== null
      ? t.input_schema
      : { type: "object", properties: {} };
  return {
    name: t.name.slice(0, 128),
    description:
      typeof t.description === "string" ? t.description.slice(0, 8192) : "",
    parameters: schema as Record<string, unknown>,
  };
}

/** The request's messages and tools, or the name of the first thing that doesn't map. */
export function toLlm(
  req: AnthropicRequest,
):
  | { ok: true; messages: LlmMessage[]; tools: LlmToolDef[] }
  | { ok: false; error: string } {
  const messages: LlmMessage[] = [];
  const system = systemText(req.system);
  if (system !== "") messages.push({ role: "system", content: system });
  for (const message of req.messages) {
    const role = message.role;
    if (typeof message.content === "string") {
      messages.push({ role, content: message.content });
      continue;
    }
    let text = "";
    const assistantCalls: LlmToolCall[] = [];
    for (const block of message.content) {
      const type = block.type;
      if (type === "text") {
        if (typeof block.text !== "string") {
          return { ok: false, error: "content: text must be a string" };
        }
        text += block.text;
      } else if (type === "tool_use") {
        if (role !== "assistant") {
          return { ok: false, error: "content: tool_use is assistant-only" };
        }
        const id = CallId.safeParse(block.id);
        const name = Name.safeParse(block.name);
        if (!id.success || !name.success) {
          return { ok: false, error: "tool_use: id and name are required" };
        }
        if (
          typeof block.input !== "object" ||
          block.input === null ||
          Array.isArray(block.input)
        ) {
          return { ok: false, error: "tool_use: input must be an object" };
        }
        assistantCalls.push({
          callId: id.data,
          name: name.data,
          args: block.input as Record<string, unknown>,
        });
      } else if (type === "tool_result") {
        if (role !== "user") {
          return { ok: false, error: "content: tool_result is user-only" };
        }
        const result = toolResultText(block.content);
        if (result === null) {
          return { ok: false, error: "tool_result: text only" };
        }
        const toolUseId = CallId.safeParse(block.tool_use_id);
        if (!toolUseId.success) {
          return { ok: false, error: "tool_result: tool_use_id is required" };
        }
        messages.push({
          role: "tool",
          callId: toolUseId.data,
          content: result,
        });
      } else if (type !== "thinking" && type !== "redacted_thinking") {
        // `image`, `document`, `search_result` and whatever comes next: text only, refused
        // rather than silently dropped, like the Responses side (H-18b review).
        return { ok: false, error: "content: text only" };
      }
      // `thinking` and `redacted_thinking` carry nothing the loop needs.
    }
    if (role === "user") {
      // A user turn of only `tool_result` blocks is already its `tool` messages. Any text
      // goes after them on purpose: chat-completions upstreams refuse a `tool` message that
      // doesn't directly follow its assistant call, and Anthropic puts results first too.
      if (text !== "") messages.push({ role: "user", content: text });
    } else if (role === "assistant") {
      if (text !== "" || assistantCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: text,
          ...(assistantCalls.length > 0 ? { toolCalls: assistantCalls } : {}),
        });
      }
    } else if (text !== "") {
      // Claude Code's in-`messages` system message, alongside the top-level `system`.
      messages.push({ role: "system", content: text });
    }
  }
  const tools: LlmToolDef[] = [];
  for (const raw of req.tools ?? []) {
    // A nameless or built-in tool can't be called back, so it is dropped rather than
    // refused, like the Responses side drops `custom` tools.
    const tool = toolOf(raw);
    if (tool) tools.push(tool);
  }
  return { ok: true, messages, tools };
}

// ── Response formatting ─────────────────────────────────────────────────────────

const STOP: Record<LlmFinishReason, string | null> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
  // Anthropic has no stop reason for a cancelled turn; it must not read as `end_turn`
  // (H-18b review).
  cancelled: null,
};

const blocks = (a: { content: string; toolCalls: LlmToolCall[] }): object[] => {
  const out: object[] = [];
  if (a.content !== "" || a.toolCalls.length === 0) {
    out.push({ type: "text", text: a.content });
  }
  for (const c of a.toolCalls) {
    out.push({ type: "tool_use", id: c.callId, name: c.name, input: c.args });
  }
  return out;
};

/** One streamed Anthropic message. */
class AnthropicWriter implements Writer {
  readonly #base: { id: string; created: number; model: string };
  #index = -1;
  #open: "text" | "thinking" | "tool" | null = null;
  #stopReason = "end_turn";
  #cancelled = false;

  constructor(base: { id: string; created: number; model: string }) {
    this.#base = base;
  }

  open(): Frame[] {
    return [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: this.#base.id,
            type: "message",
            role: "assistant",
            model: this.#base.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        },
      },
    ];
  }

  #close(): Frame[] {
    if (this.#open === null) return [];
    const index = this.#index;
    this.#open = null;
    return [
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index },
      },
    ];
  }

  #start(block: object): Frame[] {
    this.#index++;
    return [
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: this.#index,
          content_block: block,
        },
      },
    ];
  }

  #delta(delta: object): Frame[] {
    return [
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: this.#index, delta },
      },
    ];
  }

  event(e: LlmEvent): Frame[] {
    switch (e.type) {
      case "text": {
        const frames =
          this.#open === "text"
            ? []
            : [...this.#close(), ...this.#start({ type: "text", text: "" })];
        this.#open = "text";
        return [
          ...frames,
          ...this.#delta({ type: "text_delta", text: e.text }),
        ];
      }
      case "reasoning": {
        const frames =
          this.#open === "thinking"
            ? []
            : [
                ...this.#close(),
                ...this.#start({ type: "thinking", thinking: "" }),
              ];
        this.#open = "thinking";
        return [
          ...frames,
          ...this.#delta({ type: "thinking_delta", thinking: e.text }),
        ];
      }
      case "tool_call": {
        const frames = [
          ...this.#close(),
          ...this.#start({
            type: "tool_use",
            id: e.callId,
            name: e.name,
            input: {},
          }),
        ];
        this.#open = "tool";
        return [
          ...frames,
          ...this.#delta({
            type: "input_json_delta",
            partial_json: JSON.stringify(e.args),
          }),
        ];
      }
      case "done": {
        // `cancelled` has no Anthropic stop reason. Mark the turn so `end` closes it
        // without a `message_stop`: a turn the provider itself cut off must not read as a
        // clean `end_turn` (H-18b review).
        const stop = STOP[e.reason];
        if (stop !== null) this.#stopReason = stop;
        else this.#cancelled = true;
        return [];
      }
      default:
        return [];
    }
  }

  budgeted(): Frame[] {
    // Stopped at the budget: the turn hit `max_tokens`, not a clean end (H-18b).
    this.#stopReason = "max_tokens";
    return [];
  }

  error(message: string): Frame {
    return { event: "error", data: anthropicErrorBody(message) };
  }

  end(usage: Usage, status: string): Frame[] {
    // After an `error` event or a cut-off stream, no `message_stop`: a failed or truncated
    // stream must not read as a clean end (H-18b review). A Hub timeout warns explicitly;
    // only a clean or budget-stopped turn closes the message.
    if (status === "timeout") {
      return [this.error("the provider took too long")];
    }
    if (status !== "ok" && status !== "budget") return [];
    // A provider that cancelled its own turn (status `ok`, no abort) ends without a
    // `message_stop`, like a truncated stream: no clean end is claimed (H-18b review).
    if (this.#cancelled) return [];
    const stop = this.#stopReason;
    return [
      ...this.#close(),
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: stop, stop_sequence: null },
          usage: {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
          },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
  }
}

export function anthropicDialect(): Dialect {
  return {
    idPrefix: "msg_",
    complete: (a) => ({
      id: a.id,
      type: "message",
      role: "assistant",
      model: a.model,
      content: blocks(a),
      // `cancelled` has no Anthropic stop reason; a truncated answer reports `max_tokens`
      // rather than `null`, which no client expects (H-18b review).
      stop_reason: STOP[a.finish] ?? "max_tokens",
      stop_sequence: null,
      usage: {
        input_tokens: a.usage.prompt_tokens,
        output_tokens: a.usage.completion_tokens,
      },
    }),
    writer: (base) => new AnthropicWriter(base),
  };
}
