/** OpenAI Responses API inbound dialect (H-18b) for the LLM proxy. */
import { z } from "zod";
import type {
  LlmEvent,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import {
  buildToolDef,
  type Dialect,
  type Frame,
  type MappedRequest,
  ProxyCallId,
  ProxyName,
  ProxyText,
  parseArgsObject,
  type Writer,
} from "./frames.ts";
import type { Usage } from "./openai.ts";

export const ResponsesRequest = z.object({
  model: z.string().min(1).max(300),
  input: z.union([
    ProxyText,
    z.array(z.record(z.string(), z.unknown())).max(2000),
  ]),
  instructions: ProxyText.optional(),
  tools: z.array(z.unknown()).max(128).optional(),
  stream: z.boolean().optional(),
});
export type ResponsesRequest = z.infer<typeof ResponsesRequest>;

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let out = "";
  for (const part of content) {
    if (typeof part !== "object" || part === null) return null;
    const p = part as { type?: unknown; text?: unknown; refusal?: unknown };
    if (
      (p.type === "input_text" || p.type === "output_text") &&
      typeof p.text === "string"
    ) {
      out += p.text;
    } else if (p.type === "refusal" && typeof p.refusal === "string") {
      out += p.refusal;
    } else {
      return null;
    }
  }
  return out;
}

function toolOf(raw: unknown): LlmToolDef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (t.type !== "function") return null;
  const fn =
    typeof t.function === "object" && t.function !== null
      ? (t.function as Record<string, unknown>)
      : t;
  if (typeof fn.name !== "string" || fn.name === "") return null;
  return buildToolDef(fn.name, fn.description, fn.parameters);
}

export function toLlm(req: ResponsesRequest): MappedRequest {
  const messages: LlmMessage[] = [];
  if (req.instructions) {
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
      const callId = ProxyCallId.safeParse(it.call_id);
      const name = ProxyName.safeParse(it.name);
      if (!callId.success || !name.success) {
        return {
          ok: false,
          error: "function_call: call_id and name are required",
        };
      }
      const parsed = parseArgsObject(it.arguments, "function_call");
      if (!parsed.ok) return parsed;
      assistant ??= { content: "", toolCalls: [] };
      assistant.toolCalls.push({
        callId: callId.data,
        name: name.data,
        args: parsed.args,
      });
      continue;
    }
    if (it.type === "function_call_output") {
      const callId = ProxyCallId.safeParse(it.call_id);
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
      messages.push({ role: "tool", callId: callId.data, content: output });
      continue;
    }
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
    if (text === null) return { ok: false, error: "content: text only" };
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

const uid = (prefix: string) =>
  `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;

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
  a: { id: string; created: number; model: string; content: string },
  status: string,
  usage: Usage,
  output: object[],
) => ({
  id: a.id,
  object: "response",
  created_at: a.created,
  model: a.model,
  status,
  ...(status === "incomplete"
    ? { incomplete_details: { reason: "max_output_tokens" } }
    : {}),
  output,
  output_text: a.content,
  usage: {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
  },
});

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
    const response = {
      id: this.#base.id,
      object: "response",
      created_at: this.#base.created,
      model: this.#base.model,
      status: "in_progress",
      output: [],
      usage: null,
    };
    return [
      {
        event: "response.created",
        data: { type: "response.created", response },
      },
      {
        event: "response.in_progress",
        data: { type: "response.in_progress", response },
      },
    ];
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

  event(e: LlmEvent): Frame[] {
    if (e.type === "text") {
      this.#content += e.text;
      const frames: Frame[] = [];
      if (this.#messageIndex === -1) {
        this.#messageIndex = this.#nextIndex++;
        this.#messageId = uid("msg_");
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
    if (e.type === "reasoning") {
      this.#reasoning += e.text;
      const frames: Frame[] = [];
      if (this.#reasoningIndex === -1) {
        this.#reasoningIndex = this.#nextIndex++;
        this.#reasoningId = uid("rs_");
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
    if (e.type === "done") {
      if (e.reason === "length" || e.reason === "cancelled") {
        this.#incomplete = true;
      }
      return [];
    }
    if (e.type === "tool_call") {
      const index = this.#nextIndex++;
      const id = uid("fc_");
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
    return [];
  }

  budgeted(): Frame[] {
    this.#incomplete = true;
    return [];
  }

  error(message: string, code: string): Frame {
    return {
      event: "error",
      data: { type: "error", error: { message, code, type: "api_error" } },
    };
  }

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
    return entries.sort((a, b) => a[0] - b[0]);
  }

  end(usage: Usage, status: string): Frame[] {
    const a = {
      ...this.#base,
      content: this.#content,
      reasoning: this.#reasoning,
      toolCalls: [...this.#calls.values()].map((c) => c.call),
    };
    if (status !== "ok" && status !== "budget" && status !== "cancelled") {
      return [
        {
          event: "response.failed",
          data: {
            type: "response.failed",
            response: {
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
    for (const [index, item] of entries) {
      frames.push({
        event: "response.output_item.done",
        data: { type: "response.output_item.done", output_index: index, item },
      });
    }
    const event = this.#incomplete
      ? "response.incomplete"
      : "response.completed";
    frames.push({
      event,
      data: {
        type: event,
        response: responseBody(
          a,
          this.#incomplete ? "incomplete" : "completed",
          usage,
          entries.map(([, item]) => item),
        ),
      },
    });
    return frames;
  }
}

export function responsesDialect(): Dialect {
  return {
    idPrefix: "resp_",
    complete: (a) => {
      const status =
        a.finish === "length" || a.finish === "cancelled"
          ? "incomplete"
          : "completed";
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
