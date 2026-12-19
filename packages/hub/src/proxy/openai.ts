/** OpenAI chat-completions inbound dialect (H-18) for the LLM proxy. */
import { z } from "zod";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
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
} from "./frames.ts";

const Content = z
  .union([
    ProxyText,
    z.array(z.object({ type: z.literal("text"), text: ProxyText })).max(256),
  ])
  .nullable()
  .optional();
const ToolCallIn = z.object({
  id: ProxyCallId,
  type: z.literal("function").optional(),
  function: z.object({ name: ProxyName, arguments: ProxyText }),
});
const Message = z.union([
  z.object({ role: z.enum(["system", "developer"]), content: Content }),
  z.object({ role: z.literal("user"), content: Content }),
  z.object({
    role: z.literal("assistant"),
    content: Content,
    tool_calls: z.array(ToolCallIn).max(128).optional(),
  }),
  z.object({
    role: z.literal("tool"),
    tool_call_id: ProxyCallId,
    content: Content,
  }),
]);

export const ChatRequest = z.object({
  model: z.string().min(1).max(300),
  messages: z.array(Message).min(1).max(2000),
  tools: z
    .array(
      z.object({
        type: z.literal("function"),
        function: z.object({
          name: ProxyName,
          description: z.string().max(8192).optional(),
          parameters: z.record(z.string(), z.unknown()).optional(),
        }),
      }),
    )
    .max(128)
    .optional(),
  stream: z.boolean().optional(),
  stream_options: z
    .object({ include_usage: z.boolean().optional() })
    .optional(),
});
export type ChatRequest = z.infer<typeof ChatRequest>;

const textOf = (c: z.infer<typeof Content>): string =>
  c == null ? "" : typeof c === "string" ? c : c.map((p) => p.text).join("");

export function toLlm(req: ChatRequest): MappedRequest {
  const messages: LlmMessage[] = [];
  for (const m of req.messages) {
    if (m.role === "system" || m.role === "developer") {
      messages.push({ role: "system", content: textOf(m.content) });
    } else if (m.role === "user") {
      messages.push({ role: "user", content: textOf(m.content) });
    } else if (m.role === "tool") {
      messages.push({
        role: "tool",
        callId: m.tool_call_id,
        content: textOf(m.content),
      });
    } else if (m.role === "assistant") {
      const toolCalls: LlmToolCall[] = [];
      for (const c of m.tool_calls ?? []) {
        const parsed = parseArgsObject(c.function.arguments, "tool_calls");
        if (!parsed.ok) return parsed;
        toolCalls.push({
          callId: c.id,
          name: c.function.name,
          args: parsed.args,
        });
      }
      messages.push({
        role: "assistant",
        content: textOf(m.content),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    }
  }
  const tools = (req.tools ?? []).map((t) =>
    buildToolDef(
      t.function.name,
      t.function.description,
      t.function.parameters,
    ),
  );
  return { ok: true, messages, tools };
}

const FINISH: Record<LlmFinishReason, string> = {
  stop: "stop",
  tool_calls: "tool_calls",
  length: "length",
  cancelled: "stop",
};

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export const usageOf = (input: number, output: number): Usage => ({
  prompt_tokens: input,
  completion_tokens: output,
  total_tokens: input + output,
});

const toolCallOut = (c: LlmToolCall, index?: number) => ({
  ...(index !== undefined ? { index } : {}),
  id: c.callId,
  type: "function" as const,
  function: { name: c.name, arguments: JSON.stringify(c.args) },
});

export function completion(p: {
  id: string;
  created: number;
  model: string;
  content: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  finish: LlmFinishReason;
  usage: Usage;
}) {
  return {
    id: p.id,
    object: "chat.completion",
    created: p.created,
    model: p.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content:
            p.content === "" && p.toolCalls.length > 0 ? null : p.content,
          ...(p.reasoning ? { reasoning_content: p.reasoning } : {}),
          ...(p.toolCalls.length > 0
            ? { tool_calls: p.toolCalls.map((c) => toolCallOut(c)) }
            : {}),
        },
        finish_reason: FINISH[p.finish],
      },
    ],
    usage: p.usage,
  };
}

export function chunkFor(
  base: { id: string; created: number; model: string },
  e: LlmEvent,
  toolIndex: number,
): object | null {
  const chunk = (delta: object, finish: string | null = null) => ({
    ...base,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  switch (e.type) {
    case "text":
      return chunk({ content: e.text });
    case "reasoning":
      return chunk({ reasoning_content: e.text });
    case "tool_call":
      return chunk({ tool_calls: [toolCallOut(e, toolIndex)] });
    case "done":
      return chunk({}, FINISH[e.reason]);
    default:
      return null;
  }
}

export function errorBody(
  message: string,
  code: string,
  type = "invalid_request_error",
) {
  return { error: { message, type, code } };
}

export function openaiDialect(options: { includeUsage: boolean }): Dialect {
  const base = (b: { id: string; created: number; model: string }) => ({
    ...b,
    object: "chat.completion.chunk",
  });
  return {
    idPrefix: "chatcmpl-",
    complete: completion,
    writer: (b) => {
      let toolIndex = 0;
      return {
        open: () => [
          {
            data: {
              ...base(b),
              choices: [
                { index: 0, delta: { role: "assistant" }, finish_reason: null },
              ],
            },
          },
        ],
        event: (e) => {
          const chunk = chunkFor(
            b,
            e,
            e.type === "tool_call" ? toolIndex++ : 0,
          );
          return chunk ? [{ data: chunk }] : [];
        },
        budgeted: () => [
          {
            data: {
              ...base(b),
              choices: [{ index: 0, delta: {}, finish_reason: "length" }],
            },
          },
        ],
        error: (message, code) => ({
          data: errorBody(message, code, "api_error"),
        }),
        end: (usage) => {
          const frames: Frame[] = [];
          if (options.includeUsage) {
            frames.push({ data: { ...base(b), choices: [], usage } });
          }
          frames.push({ data: "[DONE]" });
          return frames;
        },
      };
    },
  };
}
