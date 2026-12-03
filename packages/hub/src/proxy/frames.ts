/**
 * The pieces the H-18b client dialects share (H-18b): the LLM proxy answers three APIs —
 * OpenAI chat-completions (H-18), the OpenAI Responses API (Codex) and the Anthropic
 * Messages API (Claude Code) — and the only differences are how a request is read and how
 * an answer is written. Auth, metering, budgets, caps and auditing are shared, so a dialect
 * cannot forget one of them.
 *
 * A dialect turns the Hub's `LlmEvent` stream into SSE frames. A frame is one `event:`/
 * `data:` pair; `data` may be the string `"[DONE]"` (the OpenAI sentinel). Nothing from a
 * provider ever becomes a frame: the writer only writes what the loop produced.
 */
import type {
  LlmEvent,
  LlmFinishReason,
  LlmToolCall,
} from "../providers/types.ts";
import type { Usage } from "./openai.ts";

/** One SSE frame: an optional `event:` name and a JSON body (or `[DONE]`). */
export interface Frame {
  event?: string;
  data: unknown;
}

/** The whole, non-streamed answer, in the shape the client's API uses. */
export interface Answer {
  id: string;
  created: number;
  model: string;
  content: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  finish: LlmFinishReason;
  usage: Usage;
}

/** A stateful formatter for one streamed answer. */
export interface Writer {
  /** Frames sent before the first event (role/message_start/response.created). */
  open(): Frame[];
  /** Frames for one event. */
  event(e: LlmEvent): Frame[];
  /** Frames for a budget stop, emitted just before `end`. */
  budgeted(): Frame[];
  /** The frame for a provider failure mid-stream. */
  error(message: string, code: string): Frame;
  /**
   * Final frames: usage and the terminator. `status` is the call's outcome (`"ok"`, a
   * provider error code, `"budget"`, `"cancelled"`…), so a failed or cut-off stream
   * never ends as if it completed (H-18b review).
   */
  end(usage: Usage, status: string): Frame[];
}

export interface Dialect {
  /** The response id prefix, e.g. `chatcmpl-`, `resp_`, `msg_`. */
  readonly idPrefix: string;
  /** The whole answer for a request without `stream`. */
  complete(answer: Answer): object;
  /** A formatter for a streamed answer. */
  writer(base: { id: string; created: number; model: string }): Writer;
}
