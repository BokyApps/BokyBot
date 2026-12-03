/**
 * The OpenAI-compatible provider adapter (H-04): one `LlmProvider` for every server that
 * speaks `POST /chat/completions` with `stream: true` (OpenAI, xAI, DeepSeek, OpenRouter,
 * Ollama, LM Studio).
 *
 * The servers agree on the shape and differ in the details, so the parser is lenient where
 * they differ and strict where a mistake would cost something:
 *
 * - Reasoning arrives as `reasoning_content` (DeepSeek, xAI, older vLLM) or `reasoning`
 *   (OpenRouter, Ollama, newer vLLM). Either becomes a `reasoning` event; the agent loop
 *   keeps it in the trace and out of the conversation (PLAN §3, H-05).
 * - Tool calls stream as fragments keyed by `index`. Some servers omit the index (Gemini's
 *   compatibility layer) or repeat the name on every fragment; both are handled. A call is
 *   emitted whole once its turn finishes, with its arguments parsed. Arguments that are not
 *   a JSON object are an `error`, never `{}`: running a tool with guessed arguments is worse
 *   than not running it.
 * - `finish_reason: "stop"` with tool calls (some Ollama versions) is reported as
 *   `tool_calls`, so the loop never drops calls the model made.
 * - Usage comes in a final chunk with no choices (`stream_options.include_usage`); `done` is
 *   held back until the stream ends so `usage` always precedes it, as the contract says.
 *
 * Everything in a response is untrusted: sizes are capped, nothing from the body is echoed
 * into an error message except a provider error code that passes a strict pattern, and the
 * API key goes only to the configured origin (redirects are refused, plain http only to
 * loopback).
 */
import { randomUUID } from "node:crypto";
import { isLoopbackHost } from "../config.ts";
import { base64Image, checkRequestImages, type LlmImage } from "./images.ts";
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

export interface ProviderLimits {
  /** Longest SSE line, in characters. A whole tool call can arrive on one line. */
  maxLineLength: number;
  /** Most bytes read from one response. */
  maxBodyBytes: number;
  /** Most tool calls in one turn. */
  maxToolCalls: number;
  /** Longest arguments string of one tool call, in characters. */
  maxToolArgsLength: number;
}

export const DEFAULT_PROVIDER_LIMITS: Readonly<ProviderLimits> = {
  maxLineLength: 2 * 1024 * 1024,
  maxBodyBytes: 32 * 1024 * 1024,
  maxToolCalls: 64,
  maxToolArgsLength: 1024 * 1024,
};

/** Reasoning models can think for a while between chunks; a stalled socket should not hang a run. */
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

export interface OpenAiCompatibleOptions {
  /** The API root, e.g. `https://api.openai.com/v1`; `/chat/completions` is appended. */
  baseUrl: string;
  /** Sent as a bearer token. Absent for servers without auth (a local Ollama). */
  apiKey?: string | undefined;
  /** Extra request headers (OpenRouter's `HTTP-Referer`, say). Cannot replace auth. */
  headers?: Readonly<Record<string, string>> | undefined;
  /**
   * Ask for the usage chunk (`stream_options.include_usage`). Default true; turn it off for
   * a server that rejects the field.
   */
  streamUsage?: boolean | undefined;
  /** Longest silence while waiting for the next bytes, in ms. */
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  /** Makes a call id when the server sends none (or an unusable one). */
  newCallId?: (() => string) | undefined;
}

/** Invalid adapter configuration. A setup bug, so it throws rather than streaming an error. */
export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

/** A provider call id we pass back to the same provider; anything else is replaced. */
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A provider error code safe to show: an identifier, never free text that could echo input. */
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TOOL_NAME = 128;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
/** Our own name, not `Bun/…`: OpenCode Go asks clients to identify themselves. */
const USER_AGENT = "BokyBot";
/** OpenCode's hosted inference (Zen, Go), the one host that needs a session header. */
const OPENCODE_HOST = /(^|\.)opencode\.ai$/i;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultCallId = () => `call_${randomUUID().replaceAll("-", "")}`;

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly #url: string;
  readonly #apiKey: string | undefined;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #streamUsage: boolean;
  readonly #idleTimeoutMs: number;
  readonly #limits: ProviderLimits;
  readonly #fetch: FetchLike;
  readonly #newCallId: () => string;
  /** OpenCode Go refuses a request without one (`MissingSessionID`); see `#requestHeaders`. */
  readonly #session: string | undefined;

  constructor(options: OpenAiCompatibleOptions) {
    let base: URL;
    try {
      base = new URL(options.baseUrl);
    } catch {
      throw new ProviderConfigError("baseUrl: not a URL");
    }
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new ProviderConfigError("baseUrl: must be http or https");
    }
    if (base.username !== "" || base.password !== "") {
      throw new ProviderConfigError("baseUrl: must not carry credentials");
    }
    if (base.search !== "" || base.hash !== "") {
      throw new ProviderConfigError(
        "baseUrl: must not have a query or fragment",
      );
    }
    const apiKey = options.apiKey === "" ? undefined : options.apiKey;
    // A key over plain http is readable by anyone on the path. Loopback is the one place
    // that is fine (a local proxy, LM Studio); a LAN Ollama needs no key at all.
    if (
      apiKey !== undefined &&
      base.protocol === "http:" &&
      !isLoopbackHost(base.hostname)
    ) {
      throw new ProviderConfigError(
        "baseUrl: an API key is only sent over https, or http to loopback",
      );
    }
    const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!(Number.isFinite(idle) && idle > 0)) {
      throw new ProviderConfigError("idleTimeoutMs: must be a positive number");
    }
    this.#url = `${base.href.replace(/\/+$/, "")}/chat/completions`;
    this.#apiKey = apiKey;
    this.#headers = options.headers ?? {};
    this.#streamUsage = options.streamUsage ?? true;
    this.#idleTimeoutMs = idle;
    this.#limits = { ...DEFAULT_PROVIDER_LIMITS, ...options.limits };
    this.#fetch = options.fetch ?? defaultFetch;
    this.#newCallId = options.newCallId ?? defaultCallId;
    this.#session = OPENCODE_HOST.test(base.hostname)
      ? `ses_${randomUUID().replaceAll("-", "")}`
      : undefined;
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
      yield key && event.type === "error"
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
            if (data === "[DONE]") {
              turn.sawDone = true;
              break;
            }
            yield* turn.chunk(parseJson(data));
            if (turn.failed) return;
          }
        } else if (type.includes("json")) {
          // A server that ignored `stream: true` answers with one whole completion.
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
    // OpenCode Go answers 400 to a request without `x-opencode-session`, and asks clients for
    // their own user agent rather than an HTTP library's (review #111 e2e finding 1). The id
    // is random per adapter, so it names one run (or one proxied request) and nothing else.
    const headers: Record<string, string> = { "user-agent": USER_AGENT };
    if (this.#session !== undefined) {
      headers["x-opencode-session"] = this.#session;
    }
    for (const [name, value] of Object.entries(this.#headers)) {
      // Header names are case-insensitive: the owner's `User-Agent` must replace the
      // default, not travel beside it as a second one (BUG-10).
      const key = name.toLowerCase();
      if (key === "authorization") continue;
      headers[key] = value;
    }
    headers["content-type"] = "application/json";
    headers.accept = "text/event-stream";
    if (this.#apiKey !== undefined) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }
    return headers;
  }

  #requestBody(request: LlmRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      stream: true,
    };
    if (this.#streamUsage) body.stream_options = { include_usage: true };
    // DF-21: the Hub already clamped the effort to what this model takes. OpenRouter
    // takes it as `reasoning.effort`, every other Chat Completions API as `reasoning_effort`.
    const effort = request.reasoningEffort;
    if (effort !== undefined) {
      if (new URL(this.#url).hostname === "openrouter.ai")
        body.reasoning = { effort };
      else body.reasoning_effort = effort;
    }
    // Reasoning GPT models reject custom sampling (D-09); none preserves sampling.
    const reasoningGpt =
      /^(openai\/)?(gpt-([5-9]|\d{2,})|o[134])/.test(request.model) &&
      effort !== undefined &&
      effort !== "none";
    // A named model (DA-02) may set a temperature; absent, the provider's default stands.
    if (request.temperature !== undefined && !reasoningGpt) {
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

function toWireMessage(message: LlmMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: message.role, content: message.content };
    case "user": {
      const images = message.images ?? [];
      // No images: the plain string form every server accepts.
      if (images.length === 0) {
        return { role: message.role, content: message.content };
      }
      return {
        role: message.role,
        content: wireContent(message.content, images),
      };
    }
    case "assistant": {
      const images = message.images ?? [];
      if (!message.toolCalls || message.toolCalls.length === 0) {
        if (images.length === 0) {
          return { role: "assistant", content: message.content };
        }
        return {
          role: "assistant",
          content: wireContent(message.content, images),
        };
      }
      // Several servers reject an empty string next to tool calls; null is the spec.
      let content: unknown = message.content === "" ? null : message.content;
      if (images.length > 0) {
        content = wireContent(message.content, images);
      }
      return {
        role: "assistant",
        content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.callId,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      };
    }
    case "tool":
      return {
        role: "tool",
        tool_call_id: message.callId,
        content: message.content,
      };
  }
}

/**
 * A text plus its images as a content array. The text part is left out when it
 * is empty: with images alongside, an empty string is filler, not content.
 */
function wireContent(
  text: string,
  images: readonly LlmImage[],
): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [];
  if (text !== "") content.push({ type: "text", text });
  for (const image of images) {
    content.push({
      type: "image_url",
      image_url: {
        url: `data:${image.mediaType};base64,${base64Image(image)}`,
      },
    });
  }
  return content;
}

function toWireTool(tool: LlmToolDef): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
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

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** A provider's error code (`error.code`, else `error.type`), only if it is a plain identifier. */
function codeOf(payload: unknown): string | undefined {
  if (!isObject(payload) || !isObject(payload.error)) return undefined;
  for (const candidate of [payload.error.code, payload.error.type]) {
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

interface PendingCall {
  id: string | undefined;
  name: string;
  args: string;
}

/** The state of one assistant turn while its chunks arrive. */
class Turn {
  readonly #limits: ProviderLimits;
  readonly #newCallId: () => string;
  readonly #calls = new Map<number, PendingCall>();
  #lastKey: number | undefined;
  #finish: LlmFinishReason | undefined;
  #flushed = false;
  #emittedCalls = 0;
  #usage: { inputTokens: number; outputTokens: number } | undefined;
  sawDone = false;
  failed = false;

  constructor(limits: ProviderLimits, newCallId: () => string) {
    this.#limits = limits;
    this.#newCallId = newCallId;
  }

  /** One streamed `chat.completion.chunk`. */
  *chunk(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.#fail("a chunk is not an object", "bad_response");
    // OpenRouter reports a failure after the 200 as a chunk with a top-level `error`.
    if (payload.error !== undefined) return yield* this.#providerError(payload);
    this.#takeUsage(payload.usage);
    const choice = firstChoice(payload.choices);
    if (choice === undefined) return;
    yield* this.#delta(choice.delta);
    if (this.failed) return;
    yield* this.#finishReason(choice.finish_reason);
  }

  /** One non-streamed `chat.completion`, from a server that ignored `stream: true`. */
  *whole(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.#fail("the response is not an object", "bad_response");
    if (payload.error !== undefined) return yield* this.#providerError(payload);
    this.#takeUsage(payload.usage);
    const choice = firstChoice(payload.choices);
    if (choice === undefined) {
      return yield* this.#fail("the response has no choices", "bad_response");
    }
    yield* this.#delta(choice.message);
    if (this.failed) return;
    yield* this.#finishReason(choice.finish_reason ?? "stop");
  }

  /** After the last chunk: any calls not yet emitted, then usage, then `done`. */
  *end(): Generator<LlmEvent> {
    if (this.#finish === undefined && !this.sawDone) {
      return yield* this.#fail(
        "the provider stream ended before the response finished",
        "bad_response",
      );
    }
    yield* this.#flush();
    if (this.failed) return;
    if (this.#usage) yield { type: "usage", ...this.#usage };
    let reason = this.#finish ?? "stop";
    if (reason === "stop" && this.#emittedCalls > 0) reason = "tool_calls";
    yield { type: "done", reason };
  }

  *#delta(delta: unknown): Generator<LlmEvent> {
    if (!isObject(delta)) return;
    const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
    if (reasoning) yield { type: "reasoning", text: reasoning };
    const content = str(delta.content);
    if (content) yield { type: "text", text: content };
    if (!Array.isArray(delta.tool_calls)) return;
    for (const fragment of delta.tool_calls) {
      if (!isObject(fragment)) continue;
      const failure = this.#addFragment(fragment);
      // Fragment rejections are always size caps.
      if (failure) return yield* this.#fail(failure, "too_large");
    }
  }

  #addFragment(fragment: Json): string | undefined {
    const id = str(fragment.id);
    const fn = isObject(fragment.function) ? fragment.function : {};
    let key: number | undefined;
    if (
      typeof fragment.index === "number" &&
      Number.isSafeInteger(fragment.index)
    ) {
      key = fragment.index;
    } else if (id !== undefined) {
      // No index: a fragment with a new id is a new call, a known id continues one.
      key = [...this.#calls].find(([, call]) => call.id === id)?.[0];
      key ??= this.#calls.size === 0 ? 0 : Math.max(...this.#calls.keys()) + 1;
    } else {
      key = this.#lastKey ?? 0;
    }
    let call = this.#calls.get(key);
    if (!call) {
      if (this.#calls.size >= this.#limits.maxToolCalls) {
        return "the model made more tool calls than allowed in one turn";
      }
      call = { id: undefined, name: "", args: "" };
      this.#calls.set(key, call);
    }
    this.#lastKey = key;
    call.id ??= id;
    // The name comes once, but some servers repeat it on every fragment: never concatenate.
    const name = str(fn.name);
    if (name && call.name === "") call.name = name;
    const args = str(fn.arguments);
    if (args) {
      call.args += args;
      if (call.args.length > this.#limits.maxToolArgsLength) {
        return "a tool call's arguments exceed the size limit";
      }
    }
    return undefined;
  }

  *#finishReason(raw: unknown): Generator<LlmEvent> {
    if (typeof raw !== "string") return;
    switch (raw) {
      case "stop":
      case "length":
        this.#finish = raw;
        break;
      case "tool_calls":
      case "function_call":
        this.#finish = "tool_calls";
        break;
      case "content_filter":
        return yield* this.#fail(
          "the provider's content filter stopped the response",
          "refused",
        );
      case "error":
        return yield* this.#fail(
          "the provider reported an error",
          "provider_error",
        );
      default:
        // Servers invent their own (`eos`, `end_turn`); the text is already delivered.
        this.#finish = "stop";
    }
    yield* this.#flush();
  }

  *#flush(): Generator<LlmEvent> {
    if (this.#flushed) return;
    this.#flushed = true;
    const ordered = [...this.#calls].sort(([a], [b]) => a - b);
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
        args = pending.args.trim() === "" ? {} : JSON.parse(pending.args);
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

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const inputTokens = tokenCount(raw.prompt_tokens);
    const outputTokens = tokenCount(raw.completion_tokens);
    if (inputTokens !== undefined && outputTokens !== undefined) {
      this.#usage = { inputTokens, outputTokens };
    }
  }

  *#providerError(payload: Json): Generator<LlmEvent> {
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

/**
 * An HTTP status as an error code. 429 means back off and retry elsewhere
 * (H-43 rotates the pool); 401/403 mean the key is wrong, not the network.
 */
export function statusCode(status: number): LlmErrorCode {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "bad_key";
  return "http_error";
}

/**
 * A provider-reported error identifier as an error code. A rate-limit-shaped
 * identifier rotates the pool; anything else is a generic provider failure.
 */
export function rateLimitedCode(code: string | undefined): LlmErrorCode {
  return code !== undefined &&
    /rate_limit|overloaded|quota|capacity/i.test(code)
    ? "rate_limited"
    : "provider_error";
}

function firstChoice(choices: unknown): Json | undefined {
  if (!Array.isArray(choices)) return undefined;
  // We never ask for `n > 1`, so choice 0 is the only one; take it by index if labelled.
  const labelled = choices.find((c) => isObject(c) && c.index === 0);
  const choice = labelled ?? choices[0];
  return isObject(choice) ? choice : undefined;
}
