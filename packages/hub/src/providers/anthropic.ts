/**
 * The Anthropic native provider adapter (H-24): one `LlmProvider` for the Anthropic
 * Messages API (`POST {baseUrl}/messages` with `stream: true`), as opposed to the
 * OpenAI-compatibility layer (H-04), which Anthropic itself calls a testing tool and
 * which drops the reasoning output.
 *
 * Wire shape (Anthropic Messages API):
 *
 * - Request: `{ model, max_tokens, system?, messages, tools?, stream: true }` with
 *   `x-api-key` and `anthropic-version` headers. `max_tokens` is required by the API;
 *   `LlmRequest` carries none, so a default applies (overridable per adapter).
 * - History: system messages become the top-level `system` string; anything else
 *   becomes `user`/`assistant` turns with content blocks. Tool calls become
 *   `tool_use` blocks and their results `tool_result` blocks inside a `user` turn.
 *   Consecutive same-role turns are merged, because the API requires strict
 *   user/assistant alternation while the loop emits one message per tool result.
 * - Response: server-sent events (`message_start`, `content_block_start/delta/stop`,
 *   `message_delta`, `message_stop`). Text deltas become `text` events, thinking
 *   deltas become `reasoning` events (kept in the trace, out of the conversation,
 *   like H-04's `reasoning_content`), and `tool_use` blocks are reassembled from
 *   their `input_json` deltas and emitted whole with parsed arguments.
 * - `stop_reason` maps to `done`: `tool_use` (and a `stop` with calls pending) to
 *   `tool_calls`, `max_tokens` to `length`, the rest to `stop`. `refusal` is an
 *   `error`, like H-04's `content_filter`. Usage (`input_tokens`, `output_tokens`)
 *   is held back and emitted before `done`, as the contract requires.
 *
 * Everything in a response is untrusted: sizes are capped, nothing from the body is
 * echoed into an error message except a provider error code that passes a strict
 * pattern, and the API key goes only to the configured origin (redirects are
 * refused, plain http only to loopback).
 */
import { randomUUID } from "node:crypto";
import { isLoopbackHost } from "../config.ts";
import { base64Image, checkRequestImages } from "./images.ts";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_LIMITS,
  type ProviderLimits,
  rateLimitedCode,
  statusCode,
} from "./openai-compatible.ts";
import { readSse, StreamLimitError } from "./sse.ts";
import type {
  FetchLike,
  LlmErrorCode,
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmToolCall,
  LlmToolDef,
} from "./types.ts";

export type { ProviderLimits };
export { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_PROVIDER_LIMITS };

/** Where keys go when the row names no base URL (a direct Anthropic account). */
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
/** The API version header. Pinned so a provider-side default change can't move us. */
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
/** `max_tokens` is required and has no server default; the loop sends no budget. */
export const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicOptions {
  /** The API root, e.g. `https://api.anthropic.com/v1`; `/messages` is appended. */
  baseUrl?: string | undefined;
  /** Sent as `x-api-key`. The native API has no keyless mode. */
  apiKey: string;
  /** Sent as `anthropic-version`. Pinned by default; override only for a proxy. */
  anthropicVersion?: string | undefined;
  /** Per-request output cap. Must be positive; the API rejects absurd values itself. */
  maxTokens?: number | undefined;
  /** Extra request headers (a proxy's routing header, say). Cannot replace auth. */
  headers?: Readonly<Record<string, string>> | undefined;
  /** Longest silence while waiting for the next bytes, in ms. */
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  /** Makes a call id when the server sends none (or an unusable one). */
  newCallId?: (() => string) | undefined;
}

/** Invalid adapter configuration. A setup bug, so it throws rather than streaming an error. */
export class AnthropicConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnthropicConfigError";
  }
}

/** A provider call id we pass back to the same provider; anything else is replaced. */
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A provider error code safe to show: an identifier, never free text that could echo input. */
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TOOL_NAME = 128;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_VERSION_LENGTH = 32;
const MAX_TOKENS_LIMIT = 1_000_000;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultCallId = () => `call_${randomUUID().replaceAll("-", "")}`;

export class AnthropicProvider implements LlmProvider {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #version: string;
  readonly #maxTokens: number;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #idleTimeoutMs: number;
  readonly #limits: ProviderLimits;
  readonly #fetch: FetchLike;
  readonly #newCallId: () => string;

  constructor(options: AnthropicOptions) {
    const base = options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL;
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new AnthropicConfigError("baseUrl: not a URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new AnthropicConfigError("baseUrl: must be http or https");
    }
    if (url.username !== "" || url.password !== "") {
      throw new AnthropicConfigError("baseUrl: must not carry credentials");
    }
    if (url.search !== "" || url.hash !== "") {
      throw new AnthropicConfigError(
        "baseUrl: must not have a query or fragment",
      );
    }
    const apiKey = options.apiKey;
    if (apiKey === "") {
      throw new AnthropicConfigError("apiKey: required");
    }
    // A key over plain http is readable by anyone on the path. Loopback is the one
    // place that is fine (a local proxy); anything else must be https.
    if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
      throw new AnthropicConfigError(
        "baseUrl: an API key is only sent over https, or http to loopback",
      );
    }
    const version = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    if (version === "" || version.length > MAX_VERSION_LENGTH) {
      throw new AnthropicConfigError("anthropicVersion: must not be empty");
    }
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    if (
      !Number.isInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > MAX_TOKENS_LIMIT
    ) {
      throw new AnthropicConfigError(
        "maxTokens: must be a whole number from 1 to 1000000",
      );
    }
    const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!(Number.isFinite(idle) && idle > 0)) {
      throw new AnthropicConfigError(
        "idleTimeoutMs: must be a positive number",
      );
    }
    this.#url = `${url.href.replace(/\/+$/, "")}/messages`;
    this.#apiKey = apiKey;
    this.#version = version;
    this.#maxTokens = maxTokens;
    this.#headers = options.headers ?? {};
    this.#idleTimeoutMs = idle;
    this.#limits = { ...DEFAULT_PROVIDER_LIMITS, ...options.limits };
    this.#fetch = options.fetch ?? defaultFetch;
    this.#newCallId = options.newCallId ?? defaultCallId;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    return this.#scrubbed(request);
  }

  /**
   * An error message can carry text the provider chose (its error code). One that echoes
   * the key would hand a shared provider's key to whoever is chatting (H-16 review L1).
   */
  async *#scrubbed(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const key = this.#apiKey;
    for await (const event of this.#run(request)) {
      yield event.type === "error"
        ? { ...event, message: event.message.replaceAll(key, "[redacted]") }
        : event;
    }
  }

  async *#run(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const signal = request.signal;
    if (signal?.aborted) {
      yield { type: "done", reason: "cancelled" };
      return;
    }

    // Images validate before anything goes on the wire: a bad one fails the
    // turn here instead of one provider's 400.
    const imageError = checkRequestImages(request.messages);
    if (imageError) {
      yield { type: "error", message: imageError };
      return;
    }

    // One controller for the whole call: the caller's cancel, the idle timer and an early
    // `return()` from the consumer all end the HTTP request through it.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#idleTimeoutMs);
    };
    /** The terminal event for a failure, telling cancel and timeout apart from the rest. */
    const failed = (e: unknown, what: string): LlmEvent => {
      if (signal?.aborted) return { type: "done", reason: "cancelled" };
      if (timedOut) {
        return {
          type: "error",
          code: "timeout",
          message: `the provider sent nothing for ${this.#idleTimeoutMs} ms`,
        };
      }
      if (e instanceof StreamLimitError) {
        return { type: "error", code: "too_large", message: e.message };
      }
      if (e instanceof BadChunkError) {
        return { type: "error", code: "bad_response", message: e.message };
      }
      return { type: "error", code: "unreachable", message: what };
    };

    try {
      touch();
      let response: Response;
      try {
        response = await this.#fetch(this.#url, {
          method: "POST",
          headers: this.#requestHeaders(),
          body: JSON.stringify(this.#requestBody(request)),
          signal: controller.signal,
          // A redirect would carry the key somewhere nobody configured. Fail instead.
          redirect: "error",
        });
      } catch (e) {
        yield failed(e, "the request to the provider failed");
        return;
      }

      const body = response.body;
      if (!response.ok) {
        const code = body
          ? await errorCode(this.#guard(body, touch, MAX_ERROR_BODY_BYTES))
          : undefined;
        yield {
          type: "error",
          code: statusCode(response.status),
          message: `the provider answered HTTP ${response.status}${code ? ` (${code})` : ""}`,
        };
        return;
      }
      if (!body) {
        yield {
          type: "error",
          code: "bad_response",
          message: "the provider sent an empty response",
        };
        return;
      }

      const type = response.headers.get("content-type") ?? "";
      const turn = new Turn(this.#limits, this.#newCallId);
      try {
        if (type.includes("text/event-stream")) {
          const events = readSse(
            this.#guard(body, touch, this.#limits.maxBodyBytes),
            {
              maxLineLength: this.#limits.maxLineLength,
              maxEventLength: this.#limits.maxLineLength,
            },
          );
          for await (const data of events) {
            if (signal?.aborted) break;
            // The stream ends with `message_stop` and no `[DONE]` marker; anything that
            // is not JSON after the headers is a broken stream, never content.
            if (data === "[DONE]") {
              turn.sawStop = true;
              break;
            }
            yield* turn.event(parseJson(data));
            if (turn.failed) return;
          }
        } else if (type.includes("json")) {
          // A server that ignored `stream: true` answers with one whole message.
          const text = await readText(
            this.#guard(body, touch, this.#limits.maxBodyBytes),
          );
          yield* turn.whole(parseJson(text));
          if (turn.failed) return;
        } else {
          yield {
            type: "error",
            code: "bad_response",
            message: "the provider answered with an unexpected content type",
          };
          return;
        }
      } catch (e) {
        yield failed(e, "the provider stream failed");
        return;
      }

      if (signal?.aborted) {
        yield { type: "done", reason: "cancelled" };
        return;
      }
      yield* turn.end();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  #requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.#headers)) {
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "x-api-key" ||
        lower === "anthropic-version"
      ) {
        continue;
      }
      headers[name] = value;
    }
    headers["content-type"] = "application/json";
    headers.accept = "text/event-stream";
    headers["x-api-key"] = this.#apiKey;
    headers["anthropic-version"] = this.#version;
    return headers;
  }

  #requestBody(request: LlmRequest): Record<string, unknown> {
    const { system, messages } = toWireMessages(request.messages);
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: this.#maxTokens,
      messages,
      stream: true,
    };
    if (system !== undefined) body.system = system;
    // DF-21: the Hub already clamped the effort to what this model takes.
    const effort = request.reasoningEffort;
    if (effort !== undefined) body.output_config = { effort };
    // A named model (DA-02): a thinking budget enables extended thinking, and the API
    // requires `max_tokens` to exceed it. Thinking is incompatible with a custom
    // temperature, so when thinking is on the temperature is left out.
    const adaptiveOnly =
      /^claude-(?:opus-4-[7-9]|(?:opus|sonnet|haiku|fable|mythos)-[5-9])(-|$)/.test(
        request.model,
      );
    if (
      adaptiveOnly &&
      (effort !== undefined || request.thinkingBudget !== undefined)
    ) {
      body.thinking = { type: "adaptive" };
    } else if (request.thinkingBudget !== undefined) {
      body.thinking = {
        type: "enabled",
        budget_tokens: request.thinkingBudget,
      };
      body.max_tokens = Math.min(
        Math.max(this.#maxTokens, request.thinkingBudget + 1024),
        MAX_TOKENS_LIMIT,
      );
    } else if (
      effort !== undefined &&
      !/^claude-opus-4-5(-|$)/.test(request.model)
    ) {
      // DF-21: effort steers adaptive thinking, which Opus 4.7 and later run only when
      // asked; Opus 4.5 takes effort but predates adaptive thinking.
      body.thinking = { type: "adaptive" };
    } else if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(toWireTool);
    }
    return body;
  }

  /** Counts bytes against `max` and re-arms the idle timer on every chunk. */
  async *#guard(
    body: ReadableStream<Uint8Array>,
    touch: () => void,
    max: number,
  ): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        touch();
        total += value.byteLength;
        if (total > max) throw new StreamLimitError("body");
        yield value;
      }
    } finally {
      // Stop the download when the consumer stops early or a cap is hit.
      await reader.cancel().catch(() => {});
    }
  }
}

// ── Request mapping ─────────────────────────────────────────────────────────────

type WireBlock = Record<string, unknown>;
interface WireMessage {
  role: "user" | "assistant";
  content: WireBlock[];
}

/**
 * Splits system prompts out and merges consecutive same-role turns. The loop emits one
 * message per tool result, but the API requires strict user/assistant alternation, so
 * back-to-back `tool` messages (parallel calls) become one `user` turn with several
 * `tool_result` blocks. Nothing is dropped: every text and every result survives.
 */
function toWireMessages(messages: readonly LlmMessage[]): {
  system: string | undefined;
  messages: WireMessage[];
} {
  const systemParts: string[] = [];
  const turns: WireMessage[] = [];
  const push = (role: "user" | "assistant", block: WireBlock) => {
    const last = turns[turns.length - 1];
    if (last !== undefined && last.role === role) {
      last.content.push(block);
    } else {
      turns.push({ role, content: [block] });
    }
  };

  for (const message of messages) {
    switch (message.role) {
      case "system":
        systemParts.push(message.content);
        break;
      case "user":
        // Without images the text goes as one block, as before; with images an
        // empty narration is left out and the images follow the words.
        if (message.content !== "" || (message.images ?? []).length === 0) {
          push("user", { type: "text", text: message.content });
        }
        for (const image of message.images ?? []) {
          push("user", {
            type: "image",
            source: {
              type: "base64",
              media_type: image.mediaType,
              data: base64Image(image),
            },
          });
        }
        break;
      case "assistant": {
        // Text first, so a turn reads the way the model wrote it; an empty narration
        // beside tool calls carries nothing and is left out.
        if (message.content !== "") {
          push("assistant", { type: "text", text: message.content });
        }
        for (const image of message.images ?? []) {
          push("assistant", {
            type: "image",
            source: {
              type: "base64",
              media_type: image.mediaType,
              data: base64Image(image),
            },
          });
        }
        for (const call of message.toolCalls ?? []) {
          push("assistant", {
            type: "tool_use",
            id: call.callId,
            name: call.name,
            input: call.args,
          });
        }
        // A bare empty assistant turn has nothing to send; keep the turn so the shape
        // of the conversation survives, and let the provider judge it.
        if (
          message.content === "" &&
          (message.toolCalls ?? []).length === 0 &&
          (message.images ?? []).length === 0
        ) {
          push("assistant", { type: "text", text: "" });
        }
        break;
      }
      case "tool":
        push("user", {
          type: "tool_result",
          tool_use_id: message.callId,
          content: message.content,
        });
        break;
    }
  }
  const system = systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  return { system, messages: turns };
}

function toWireTool(tool: LlmToolDef): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  };
}

// ── Response parsing ────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/** A response chunk that is not JSON. Its message is fixed: the chunk itself is never echoed. */
class BadChunkError extends Error {}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadChunkError("the provider sent a chunk that is not JSON");
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** A provider's error code, only if it is a plain identifier. */
function codeOf(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  const err = isObject(payload.error) ? payload.error : undefined;
  const candidates = err ? [err.type, err.code] : [payload.type, payload.code];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && ERROR_CODE.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function readText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of body)
    text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function errorCode(
  body: AsyncIterable<Uint8Array>,
): Promise<string | undefined> {
  try {
    return codeOf(JSON.parse(await readText(body)));
  } catch {
    return undefined;
  }
}

interface PendingTool {
  id: string | undefined;
  name: string;
  json: string;
}

/** The state of one assistant turn while its events arrive. */
class Turn {
  readonly #limits: ProviderLimits;
  readonly #newCallId: () => string;
  readonly #tools = new Map<number, PendingTool>();
  readonly #seenBlock = new Set<number>();
  #stopReason: string | undefined;
  #flushed = false;
  #emittedCalls = 0;
  #inputTokens: number | undefined;
  #outputTokens: number | undefined;
  #cachedInputTokens: number | undefined;
  sawStop = false;
  failed = false;

  constructor(limits: ProviderLimits, newCallId: () => string) {
    this.#limits = limits;
    this.#newCallId = newCallId;
  }

  /** One streamed server-sent event, dispatched on its `type`. */
  *event(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload)) {
      return yield* this.#fail("a chunk is not an object", "bad_response");
    }
    switch (payload.type) {
      case "message_start":
        this.#takeUsage(
          isObject(payload.message) ? payload.message.usage : undefined,
        );
        return;
      case "content_block_start":
        return yield* this.#blockStart(payload);
      case "content_block_delta":
        return yield* this.#blockDelta(payload);
      case "content_block_stop":
        // Blocks are reassembled at the end, in index order; the stop marker itself
        // carries nothing to emit.
        return;
      case "message_delta": {
        const delta = isObject(payload.delta) ? payload.delta : undefined;
        const reason = delta ? str(delta.stop_reason) : undefined;
        // A refusal stops the turn the way a content filter does on the OpenAI
        // shape: surfacing it as an error keeps policy stops visible (H-04).
        if (reason === "refusal") {
          return yield* this.#fail("the provider refused to answer", "refused");
        }
        if (reason !== undefined) this.#stopReason = reason;
        this.#takeUsage(payload.usage);
        return;
      }
      case "message_stop":
        this.sawStop = true;
        return;
      case "ping":
        return;
      case "error":
        return yield* this.#providerError(payload);
      default:
        // Forward-compatible: a new event type the adapter doesn't know yet is ignored;
        // the text already delivered still decides the turn.
        return;
    }
  }

  /** One non-streamed message, from a server that ignored `stream: true`. */
  *whole(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload)) {
      return yield* this.#fail("the response is not an object", "bad_response");
    }
    if (payload.type === "error" || payload.error !== undefined) {
      return yield* this.#providerError(payload);
    }
    this.#takeUsage(payload.usage);
    const content = Array.isArray(payload.content)
      ? payload.content
      : undefined;
    if (content === undefined) {
      return yield* this.#fail("the response has no content", "bad_response");
    }
    for (const block of content) {
      if (!isObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        yield { type: "text", text: block.text };
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        yield { type: "reasoning", text: block.thinking };
      } else if (block.type === "tool_use") {
        const failure = this.#addWholeTool(block);
        if (failure) return yield* this.#fail(failure.message, failure.code);
      }
      // `redacted_thinking` is opaque ciphertext: nothing to show, nothing to keep.
    }
    const reason = str(payload.stop_reason);
    if (reason === "refusal") {
      return yield* this.#fail("the provider refused to answer", "refused");
    }
    if (reason !== undefined) this.#stopReason = reason;
    this.sawStop = true;
  }

  /** After the last event: any tool calls not yet emitted, then usage, then `done`. */
  *end(): Generator<LlmEvent> {
    if (!this.sawStop && this.#stopReason === undefined) {
      return yield* this.#fail(
        "the provider stream ended before the response finished",
        "bad_response",
      );
    }
    yield* this.#flush();
    if (this.failed) return;
    if (this.#inputTokens !== undefined && this.#outputTokens !== undefined) {
      yield {
        type: "usage",
        inputTokens: this.#inputTokens,
        outputTokens: this.#outputTokens,
        ...(this.#cachedInputTokens !== undefined
          ? { cachedInputTokens: this.#cachedInputTokens }
          : {}),
      };
    }
    yield { type: "done", reason: this.#doneReason() };
  }

  *#blockStart(payload: Json): Generator<LlmEvent> {
    const index = num(payload.index);
    if (index === undefined) return;
    this.#seenBlock.add(index);
    const block = isObject(payload.content_block)
      ? payload.content_block
      : undefined;
    if (block?.type !== "tool_use") return;
    let tool = this.#tools.get(index);
    if (!tool) {
      if (this.#tools.size >= this.#limits.maxToolCalls) {
        return yield* this.#fail(
          "the model made more tool calls than allowed in one turn",
          "too_large",
        );
      }
      tool = { id: undefined, name: "", json: "" };
      this.#tools.set(index, tool);
    }
    const id = str(block.id);
    if (id) tool.id ??= id;
    const name = str(block.name);
    // The name arrives once, in the start event; a repeat never overwrites it.
    if (name && tool.name === "") tool.name = name;
  }

  *#blockDelta(payload: Json): Generator<LlmEvent> {
    const index = num(payload.index);
    const delta = isObject(payload.delta) ? payload.delta : undefined;
    if (index === undefined || !delta) return;
    switch (delta.type) {
      case "text_delta": {
        const text = str(delta.text);
        if (text) yield { type: "text", text };
        return;
      }
      case "thinking_delta": {
        const thinking = str(delta.thinking);
        if (thinking) yield { type: "reasoning", text: thinking };
        return;
      }
      case "signature_delta":
        // Proves the thinking block came from the model; nothing to show.
        return;
      case "input_json_delta": {
        const partial = str(delta.partial_json);
        if (!partial) return;
        let tool = this.#tools.get(index);
        if (!tool) {
          if (this.#tools.size >= this.#limits.maxToolCalls) {
            return yield* this.#fail(
              "the model made more tool calls than allowed in one turn",
              "too_large",
            );
          }
          tool = { id: undefined, name: "", json: "" };
          this.#tools.set(index, tool);
        }
        tool.json += partial;
        if (tool.json.length > this.#limits.maxToolArgsLength) {
          return yield* this.#fail(
            "a tool call's arguments exceed the size limit",
            "too_large",
          );
        }
        return;
      }
      default:
        // `citations_delta` and whatever comes next: part of a text block the adapter
        // already streams; ignoring it loses nothing the loop needs.
        return;
    }
  }

  #addWholeTool(
    block: Json,
  ): { message: string; code: LlmErrorCode } | undefined {
    if (this.#tools.size >= this.#limits.maxToolCalls) {
      return {
        message: "the model made more tool calls than allowed in one turn",
        code: "too_large",
      };
    }
    const id = str(block.id);
    const name = str(block.name) ?? "";
    let json: string;
    try {
      json = JSON.stringify(block.input ?? {});
    } catch {
      return {
        message: "a tool call's arguments are not valid JSON",
        code: "bad_response",
      };
    }
    if (json.length > this.#limits.maxToolArgsLength) {
      return {
        message: "a tool call's arguments exceed the size limit",
        code: "too_large",
      };
    }
    this.#tools.set(this.#tools.size, { id, name, json });
    return undefined;
  }

  *#flush(): Generator<LlmEvent> {
    if (this.#flushed) return;
    this.#flushed = true;
    const ordered = [...this.#tools].sort(([a], [b]) => a - b);
    const calls: LlmToolCall[] = [];
    for (const [, pending] of ordered) {
      if (pending.name === "" || pending.name.length > MAX_TOOL_NAME) {
        return yield* this.#fail(
          "a tool call has no usable name",
          "bad_response",
        );
      }
      let args: unknown;
      try {
        args = pending.json.trim() === "" ? {} : JSON.parse(pending.json);
      } catch {
        return yield* this.#fail(
          "a tool call's arguments are not valid JSON",
          "bad_response",
        );
      }
      if (!isObject(args)) {
        return yield* this.#fail(
          "a tool call's arguments are not a JSON object",
          "bad_response",
        );
      }
      const callId =
        pending.id !== undefined && CALL_ID.test(pending.id)
          ? pending.id
          : this.#newCallId();
      calls.push({ callId, name: pending.name, args });
    }
    // Ids must be unique within the conversation: two calls sharing one is a broken turn.
    if (new Set(calls.map((c) => c.callId)).size !== calls.length) {
      return yield* this.#fail("two tool calls share an id", "bad_response");
    }
    for (const call of calls) {
      this.#emittedCalls++;
      yield { type: "tool_call", ...call };
    }
  }

  #doneReason(): LlmFinishReason {
    if (this.#stopReason === "max_tokens") return "length";
    if (this.#stopReason === undefined) {
      return this.#emittedCalls > 0 ? "tool_calls" : "stop";
    }
    switch (this.#stopReason) {
      case "end_turn":
      case "stop_sequence":
      case "pause_turn":
      case "tool_use":
        return this.#emittedCalls > 0 ? "tool_calls" : "stop";
      default:
        // The API versions its stop reasons; the text is already delivered.
        return this.#emittedCalls > 0 ? "tool_calls" : "stop";
    }
  }

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const input = num(raw.input_tokens);
    const output = num(raw.output_tokens);
    const cached = num(raw.cache_read_input_tokens);
    if (input !== undefined) this.#inputTokens = input;
    if (output !== undefined) this.#outputTokens = output;
    if (cached !== undefined && cached > 0) this.#cachedInputTokens = cached;
  }

  *#providerError(payload: Json): Generator<LlmEvent> {
    // A refusal stops the turn like a content filter does on the OpenAI shape.
    const inner = isObject(payload.error) ? payload.error : payload;
    if (inner.type === "refusal") {
      return yield* this.#fail("the provider refused to answer", "refused");
    }
    const code = codeOf(payload);
    yield* this.#fail(
      `the provider reported an error${code ? ` (${code})` : ""}`,
      rateLimitedCode(code),
    );
  }

  *#fail(message: string, code: LlmErrorCode): Generator<LlmEvent> {
    if (this.failed) return;
    this.failed = true;
    yield { type: "error", code, message };
  }
}
