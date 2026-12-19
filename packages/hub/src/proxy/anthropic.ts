/** Anthropic Messages API inbound dialect (H-18b) for the LLM proxy. */
import { z } from "zod";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import {
  buildToolDef,
  type Dialect,
  type Frame,
  isPlainObject,
  type MappedRequest,
  ProxyCallId,
  ProxyName,
  ProxyText,
  type Writer,
} from "./frames.ts";
import type { Usage } from "./openai.ts";

const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  529: "overloaded_error",
};

export const anthropicErrorBody = (message: string, status = 500) => ({
  type: "error",
  error: { type: ERROR_TYPES[status] ?? "api_error", message },
});

const ContentBlock = z.record(z.string(), z.unknown());
const BlockContent = z.union([ProxyText, z.array(ContentBlock).max(256)]);
const System = z.union([
  ProxyText,
  z.array(z.object({ type: z.literal("text"), text: ProxyText })).max(256),
]);

export const AnthropicRequest = z.object({
  model: z.string().min(1).max(300),
  max_tokens: z.number().int().positive().optional(),
  system: System.optional(),
  messages: z
    .array(
      z.union([
        z.object({ role: z.literal("user"), content: BlockContent }),
        z.object({ role: z.literal("assistant"), content: BlockContent }),
        z.object({ role: z.literal("system"), content: BlockContent }),
      ]),
    )
    .max(2000),
  tools: z.array(z.unknown()).max(128).optional(),
  stream: z.boolean().optional(),
});
export type AnthropicRequest = z.infer<typeof AnthropicRequest>;

function toolResultText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let out = "";
  for (const part of content) {
    if (
      typeof part !== "object" ||
      part === null ||
      (part as Record<string, unknown>).type !== "text" ||
      typeof (part as Record<string, unknown>).text !== "string"
    ) {
      return null;
    }
    out += (part as Record<string, unknown>).text as string;
  }
  return out;
}

function toolOf(raw: unknown): LlmToolDef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.name !== "string" || t.name === "") return null;
  if (t.type !== undefined && t.type !== "custom") return null;
  return buildToolDef(t.name, t.description, t.input_schema);
}

export function toLlm(req: AnthropicRequest): MappedRequest {
  const messages: LlmMessage[] = [];
  const system =
    req.system === undefined
      ? ""
      : typeof req.system === "string"
        ? req.system
        : req.system.map((p) => p.text).join("");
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
        const id = ProxyCallId.safeParse(block.id);
        const name = ProxyName.safeParse(block.name);
        if (!id.success || !name.success) {
          return { ok: false, error: "tool_use: id and name are required" };
        }
        if (!isPlainObject(block.input)) {
          return { ok: false, error: "tool_use: input must be an object" };
        }
        assistantCalls.push({
          callId: id.data,
          name: name.data,
          args: block.input,
        });
      } else if (type === "tool_result") {
        if (role !== "user") {
          return { ok: false, error: "content: tool_result is user-only" };
        }
        const result = toolResultText(block.content);
        if (result === null) {
          return { ok: false, error: "tool_result: text only" };
        }
        const toolUseId = ProxyCallId.safeParse(block.tool_use_id);
        if (!toolUseId.success) {
          return { ok: false, error: "tool_result: tool_use_id is required" };
        }
        messages.push({
          role: "tool",
          callId: toolUseId.data,
          content: result,
        });
      } else if (type !== "thinking" && type !== "redacted_thinking") {
        return { ok: false, error: "content: text only" };
      }
    }
    if (role === "assistant") {
      if (text !== "" || assistantCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: text,
          ...(assistantCalls.length > 0 ? { toolCalls: assistantCalls } : {}),
        });
      }
    } else if (text !== "") {
      messages.push({ role, content: text });
    }
  }
  const tools: LlmToolDef[] = [];
  for (const raw of req.tools ?? []) {
    const tool = toolOf(raw);
    if (tool) tools.push(tool);
  }
  return { ok: true, messages, tools };
}

const STOP: Record<LlmFinishReason, string | null> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
  cancelled: null,
};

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
    this.#open = null;
    return [
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: this.#index },
      },
    ];
  }

  #start(block: object, delta: object): Frame[] {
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
      this.#delta(delta),
    ];
  }

  #delta(delta: object): Frame {
    return {
      event: "content_block_delta",
      data: { type: "content_block_delta", index: this.#index, delta },
    };
  }

  event(e: LlmEvent): Frame[] {
    if (e.type === "text" || e.type === "reasoning") {
      const kind = e.type === "text" ? "text" : "thinking";
      const delta =
        kind === "text"
          ? { type: "text_delta", text: e.text }
          : { type: "thinking_delta", thinking: e.text };
      if (this.#open === kind) return [this.#delta(delta)];
      const closed = this.#close();
      this.#open = kind;
      const block =
        kind === "text"
          ? { type: "text", text: "" }
          : { type: "thinking", thinking: "" };
      return [...closed, ...this.#start(block, delta)];
    }
    if (e.type === "tool_call") {
      const closed = this.#close();
      this.#open = "tool";
      return [
        ...closed,
        ...this.#start(
          { type: "tool_use", id: e.callId, name: e.name, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(e.args) },
        ),
      ];
    }
    if (e.type === "done") {
      const stop = STOP[e.reason];
      if (stop !== null) this.#stopReason = stop;
      else this.#cancelled = true;
    }
    return [];
  }

  budgeted(): Frame[] {
    this.#stopReason = "max_tokens";
    return [];
  }

  error(message: string): Frame {
    return { event: "error", data: anthropicErrorBody(message) };
  }

  end(usage: Usage, status: string): Frame[] {
    if (status === "timeout") {
      return [this.error("the provider took too long")];
    }
    if ((status !== "ok" && status !== "budget") || this.#cancelled) return [];
    return [
      ...this.#close(),
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: this.#stopReason, stop_sequence: null },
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
    complete: (a) => {
      const content: object[] = [];
      if (a.content !== "" || a.toolCalls.length === 0) {
        content.push({ type: "text", text: a.content });
      }
      for (const c of a.toolCalls) {
        content.push({
          type: "tool_use",
          id: c.callId,
          name: c.name,
          input: c.args,
        });
      }
      return {
        id: a.id,
        type: "message",
        role: "assistant",
        model: a.model,
        content,
        stop_reason: STOP[a.finish] ?? "max_tokens",
        stop_sequence: null,
        usage: {
          input_tokens: a.usage.prompt_tokens,
          output_tokens: a.usage.completion_tokens,
        },
      };
    },
    writer: (base) => new AnthropicWriter(base),
  };
}
