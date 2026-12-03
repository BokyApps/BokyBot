/**
 * The OpenAI chat-completions format the LLM proxy speaks (H-18), mapped onto the Hub's own
 * `LlmProvider` interface: what a node's program sends is parsed into `LlmMessage`s, never
 * forwarded as bytes, so nothing in it can pick a URL, a header or a key (T6.06). Text only:
 * image parts are refused. Sampling settings (temperature, max_tokens…) are not passed on.
 */
import { z } from "zod";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import type { Dialect, Frame } from "./frames.ts";

const Text = z.string().max(1_000_000);
const Content = z
  .union([
    Text,
    z.array(z.object({ type: z.literal("text"), text: Text })).max(256),
  ])
  .nullable()
  .optional();
const CallId = z.string().min(1).max(200);
const ToolCallIn = z.object({
  id: CallId,
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1).max(128),
    arguments: z.string().max(1_000_000),
  }),
});
const Message = z.union([
  z.object({ role: z.enum(["system", "developer"]), content: Content }),
  z.object({ role: z.literal("user"), content: Content }),
  z.object({
    role: z.literal("assistant"),
    content: Content,
    tool_calls: z.array(ToolCallIn).max(128).optional(),
  }),
  z.object({ role: z.literal("tool"), tool_call_id: CallId, content: Content }),
]);

export const ChatRequest = z.object({
  model: z.string().min(1).max(300),
  messages: z.array(Message).min(1).max(2000),
  tools: z
    .array(
      z.object({
        type: z.literal("function"),
        function: z.object({
          name: z.string().min(1).max(128),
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

const text = (c: z.infer<typeof Content>): string =>
  c == null ? "" : typeof c === "string" ? c : c.map((p) => p.text).join("");

/** The request's messages and tools, or the name of the first thing that doesn't map. */
export function toLlm(
  req: ChatRequest,
):
  | { ok: true; messages: LlmMessage[]; tools: LlmToolDef[] }
  | { ok: false; error: string } {
  const messages: LlmMessage[] = [];
  for (const m of req.messages) {
    switch (m.role) {
      case "system":
      case "developer":
        messages.push({ role: "system", content: text(m.content) });
        break;
      case "user":
        messages.push({ role: "user", content: text(m.content) });
        break;
      case "tool":
        messages.push({
          role: "tool",
          callId: m.tool_call_id,
          content: text(m.content),
        });
        break;
      case "assistant": {
        const toolCalls: LlmToolCall[] = [];
        for (const c of m.tool_calls ?? []) {
          let args: unknown;
          try {
            args = JSON.parse(c.function.arguments || "{}");
          } catch {
            return { ok: false, error: "tool_calls: arguments must be JSON" };
          }
          if (
            typeof args !== "object" ||
            args === null ||
            Array.isArray(args)
          ) {
            return {
              ok: false,
              error: "tool_calls: arguments must be an object",
            };
          }
          toolCalls.push({
            callId: c.id,
            name: c.function.name,
            args: args as Record<string, unknown>,
          });
        }
        messages.push({
          role: "assistant",
          content: text(m.content),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        break;
      }
    }
  }
  const tools = (req.tools ?? []).map((t) => ({
    name: t.function.name,
    description: t.function.description ?? "",
    parameters: t.function.parameters ?? { type: "object", properties: {} },
  }));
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

/** One whole answer, for a request without `stream`. */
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

/** The `data:` payload of one streamed chunk for an event, or null for none. */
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

/** An error the way OpenAI clients read one. The message is ours, never the provider's. */
export function errorBody(
  message: string,
  code: string,
  type = "invalid_request_error",
) {
  return { error: { message, type, code } };
}

/** The chat-completions shape as a dialect (H-18b): this is what H-18 already served. */
export function openaiDialect(options: { includeUsage: boolean }): Dialect {
  const base = (b: { id: string; created: number; model: string }) => ({
    ...b,
    object: "chat.completion.chunk",
  });
  return {
    idPrefix: "chatcmpl-",
    complete: completion,
    writer: (b) => {
      // The OpenAI shape numbers tool calls by order, so the writer counts them itself.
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
          const index = e.type === "tool_call" ? toolIndex++ : 0;
          const chunk = chunkFor(b, e, index);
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
        end: (usage, _status) => {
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
