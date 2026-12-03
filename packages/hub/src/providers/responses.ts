/**
 * The Responses API adapter (H-17): `POST /responses` with `stream: true`, for the providers
 * whose subscription sign-in only covers that API. xAI serves subscription inference there,
 * and OpenAI's Sign in with ChatGPT covers "eligible Responses API requests only"
 * (`spikes/S-02/FINDINGS.md`).
 *
 * The bearer token is not a fixed key: it comes from `token()` on every request, because a
 * subscription's access token expires and is refreshed (`subscription.ts`). A 401 before
 * the stream starts asks once for a fresh token and retries; a second 401 is the user's to
 * fix (sign in again).
 *
 * Request mapping: system messages become `instructions`; user and assistant turns become
 * `message` items; an assistant's tool calls become `function_call` items and a tool
 * result a `function_call_output`, matched by `call_id`. `store: false`, so the provider
 * keeps nothing between turns: the Hub replays the conversation each time, as it does for
 * every other adapter.
 *
 * Response parsing keeps the chat adapter's rules: sizes are capped, a tool call is emitted
 * whole once the response completes with its arguments parsed (never guessed), nothing
 * from the body reaches an error message except an identifier that passes a strict
 * pattern, and the token goes only to the configured origin (redirects are refused).
 *
 * D-01: the body is read by what it is, not only by its content type. A `text/event-stream`
 * (with any parameters) or a body that opens like SSE is a stream; a body that opens with `{`
 * is one whole Response (or an error object); anything else (HTML) is refused. Every
 * `bad_response` logs the status, the media type, the provider's request id and the first
 * event's type, each only if it passes a strict pattern: never the token, our headers or the
 * body text.
 */
import { randomUUID } from "node:crypto";
import { ReasoningEffort } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { base64Image, checkRequestImages, type LlmImage } from "./images.ts";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_LIMITS,
  ProviderConfigError,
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

export interface ResponsesOptions {
  /** The API root, e.g. `https://api.x.ai/v1`; `/responses` is appended. https only. */
  baseUrl: string;
  /**
   * The bearer for one request. `fresh: true` after a 401: the cached token was
   * refused, so get a new one (or throw if there is none).
   */
  token: (options: { fresh: boolean }) => Promise<ProviderToken>;
  /** Longest silence while waiting for the next bytes, in ms. */
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  /** Makes a call id when the server sends none (or an unusable one). */
  newCallId?: (() => string) | undefined;
  /**
   * More headers per request, from its token and the call's session id (the ChatGPT Codex
   * backend's, H-17, D-01). The session id is one per `stream()`, kept across the 401 retry.
   */
  headers?:
    | ((token: ProviderToken, sessionId: string) => Record<string, string>)
    | undefined;
  /**
   * Instructions to send when the conversation has no system message: a backend that
   * requires the field (ChatGPT's Codex) refuses a request without it.
   */
  defaultInstructions?: string | undefined;
  /** Where a `bad_response` is reported (D-01); nothing is logged without one. */
  logger?: Pick<Logger, "warn"> | undefined;
}

/**
 * What one request is signed with: the bearer, and the id token beside it when the provider
 * issued one. The ChatGPT Codex backend wants the account's claims, and the Codex CLI takes
 * them from the id token (H-17).
 */
export interface ProviderToken {
  /** The access token: the bearer. */
  access: string;
  /** The id token, when there is one. */
  id?: string | undefined;
}

const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TOOL_NAME = 128;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
/** How a body that is a stream opens: a field name and a colon, or a comment. */
const SSE_START = /^(?:data|event|id|retry)?:/;
/** A header value or event type fit for a log line. */
const LOG_SAFE = /^[A-Za-z0-9_.:/+=-]{1,128}$/;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultCallId = () => `call_${randomUUID().replaceAll("-", "")}`;

/** `token()` failed: the sign-in is gone or can't be refreshed. Its message is fixed. */
export class TokenUnavailableError extends Error {
  constructor() {
    super("the subscription sign-in is no longer valid; sign in again");
    this.name = "TokenUnavailableError";
  }
}

export class ResponsesProvider implements LlmProvider {
  readonly #url: string;
  readonly #token: ResponsesOptions["token"];
  readonly #headers: ResponsesOptions["headers"];
  readonly #defaultInstructions: string | undefined;
  readonly #idleTimeoutMs: number;
  readonly #limits: ProviderLimits;
  readonly #fetch: FetchLike;
  readonly #newCallId: () => string;
  readonly #logger: Pick<Logger, "warn"> | undefined;

  constructor(options: ResponsesOptions) {
    let base: URL;
    try {
      base = new URL(options.baseUrl);
    } catch {
      throw new ProviderConfigError("baseUrl: not a URL");
    }
    // A subscription token is the user's whole plan: it never travels in plain text, not
    // even to loopback, since no local server is ever the provider that issued it.
    if (base.protocol !== "https:") {
      throw new ProviderConfigError("baseUrl: must be https");
    }
    if (base.username !== "" || base.password !== "") {
      throw new ProviderConfigError("baseUrl: must not carry credentials");
    }
    if (base.search !== "" || base.hash !== "") {
      throw new ProviderConfigError(
        "baseUrl: must not have a query or fragment",
      );
    }
    const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!(Number.isFinite(idle) && idle > 0)) {
      throw new ProviderConfigError("idleTimeoutMs: must be a positive number");
    }
    this.#url = `${base.href.replace(/\/+$/, "")}/responses`;
    this.#token = options.token;
    this.#idleTimeoutMs = idle;
    this.#limits = { ...DEFAULT_PROVIDER_LIMITS, ...options.limits };
    this.#fetch = options.fetch ?? defaultFetch;
    this.#newCallId = options.newCallId ?? defaultCallId;
    this.#headers = options.headers;
    this.#defaultInstructions = options.defaultInstructions;
    this.#logger = options.logger;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    return this.#scrubbed(request);
  }

  /** A provider-chosen error text that echoes the token never leaves (H-16 review L1). */
  async *#scrubbed(request: LlmRequest): AsyncGenerator<LlmEvent> {
    const used = new Set<string>();
    const facts: ResponseFacts = {};
    for await (const event of this.#run(request, used, facts)) {
      if (event.type !== "error") {
        yield event;
        continue;
      }
      if (event.code === "bad_response") {
        this.#logger?.warn("the provider sent a response the Hub can't read", {
          ...facts,
        });
      }
      let message = event.message;
      for (const token of used)
        message = message.replaceAll(token, "[redacted]");
      yield { ...event, message };
    }
  }

  async *#run(
    request: LlmRequest,
    used: Set<string>,
    facts: ResponseFacts,
  ): AsyncGenerator<LlmEvent> {
    const signal = request.signal;
    if (signal?.aborted) {
      yield { type: "done", reason: "cancelled" };
      return;
    }
    const imageError = checkRequestImages(request.messages);
    if (imageError) {
      yield { type: "error", message: imageError };
      return;
    }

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
      if (e instanceof BadEventError) {
        return { type: "error", code: "bad_response", message: e.message };
      }
      return { type: "error", code: "unreachable", message: what };
    };

    try {
      const body = JSON.stringify(
        requestBody(request, this.#defaultInstructions),
      );
      const sessionId = randomUUID();
      let response: Response | undefined;
      for (const fresh of [false, true]) {
        let current: ProviderToken;
        try {
          current = await this.#token({ fresh });
        } catch {
          yield {
            type: "error",
            code: "bad_key",
            message: new TokenUnavailableError().message,
          };
          return;
        }
        const token = current.access;
        used.add(token);
        if (current.id) used.add(current.id);
        touch();
        try {
          response = await this.#fetch(this.#url, {
            method: "POST",
            headers: {
              ...this.#headers?.(current, sessionId),
              "content-type": "application/json",
              accept: "text/event-stream",
              authorization: `Bearer ${token}`,
            },
            body,
            signal: controller.signal,
            // A redirect would carry the token somewhere nobody configured.
            redirect: "error",
          });
        } catch (e) {
          yield failed(e, "the request to the provider failed");
          return;
        }
        // One retry, and only for 401: the token expired between the check and the call.
        if (response.status !== 401 || fresh) break;
        void response.body?.cancel().catch(() => {});
      }
      if (!response) return;
      facts.status = response.status;
      const media = mediaType(response.headers.get("content-type"));
      if (media) facts.contentType = media;
      const requestId = logSafe(
        response.headers.get("x-request-id") ??
          response.headers.get("openai-request-id") ??
          response.headers.get("cf-ray"),
      );
      if (requestId) facts.requestId = requestId;

      const stream = response.body;
      if (!response.ok) {
        const code = stream
          ? await errorCode(this.#guard(stream, touch, MAX_ERROR_BODY_BYTES))
          : undefined;
        yield {
          type: "error",
          code: statusCode(response.status),
          message:
            response.status === 403 || response.status === 402
              ? // S-02: some subscription tiers sign in fine and are then refused
                // inference (xAI answers 403, or 402 when the plan isn't entitled).
                `the provider refused this subscription (HTTP ${response.status}${code ? `, ${code}` : ""}); use an API key for it instead`
              : `the provider answered HTTP ${response.status}${code ? ` (${code})` : ""}`,
        };
        return;
      }
      if (!stream) {
        yield {
          type: "error",
          code: "bad_response",
          message: "the provider sent an empty response",
        };
        return;
      }
      const turn = new ResponseTurn(this.#limits, this.#newCallId);
      try {
        const body = this.#guard(stream, touch, this.#limits.maxBodyBytes);
        const { kind, rest } = await sniff(body, media);
        if (kind === "sse") {
          const events = readSse(rest, {
            maxLineLength: this.#limits.maxLineLength,
            maxEventLength: this.#limits.maxLineLength,
          });
          let first = true;
          for await (const data of events) {
            if (signal?.aborted) break;
            if (data === "[DONE]") break;
            const event = parseJson(data);
            const type = logSafe(isObject(event) ? event.type : null);
            if (first && type) facts.firstEvent = type;
            first = false;
            yield* turn.event(event);
            if (turn.failed || turn.finished) break;
          }
        } else if (kind === "json") {
          facts.firstEvent = "json";
          const events = wholeResponse(parseJson(await readText(rest)));
          if (!events) {
            yield {
              type: "error",
              code: "bad_response",
              message: "the provider answered with a body the Hub can't read",
            };
            return;
          }
          for (const event of events) {
            yield* turn.event(event);
            if (turn.failed) break;
          }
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
      if (turn.failed) return;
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
      await reader.cancel().catch(() => {});
    }
  }
}

/** What a `bad_response` log line may say (D-01): never a body, a header we sent or a token. */
interface ResponseFacts {
  status?: number;
  contentType?: string;
  requestId?: string;
  firstEvent?: string;
}

function logSafe(value: unknown): string | undefined {
  return typeof value === "string" && LOG_SAFE.test(value) ? value : undefined;
}

/** `Text/Event-Stream; charset=utf-8` → `text/event-stream`, or undefined if odd. */
function mediaType(header: string | null): string | undefined {
  return logSafe(header?.split(";")[0]?.trim().toLowerCase());
}

/**
 * Decides what the body is (D-01): the content type says SSE, or its first bytes do; a body
 * that opens with `{` is JSON. Returns the body whole again, the peeked bytes first.
 */
async function sniff(
  body: AsyncGenerator<Uint8Array>,
  media: string | undefined,
): Promise<{
  kind: "sse" | "json" | undefined;
  rest: AsyncIterable<Uint8Array>;
}> {
  const head: Uint8Array[] = [];
  const replay = async function* () {
    yield* head;
    yield* body;
  };
  if (media === "text/event-stream") return { kind: "sse", rest: replay() };
  const decoder = new TextDecoder();
  let start = "";
  // "retry:" is the longest opening to tell apart; the body's own cap bounds the wait.
  while (start.length < 6 && !start.startsWith("{")) {
    const next = await body.next();
    if (next.done) break;
    head.push(next.value);
    start = (start + decoder.decode(next.value, { stream: true })).trimStart();
  }
  const kind = start.startsWith("{")
    ? "json"
    : SSE_START.test(start)
      ? "sse"
      : undefined;
  return { kind, rest: replay() };
}

async function readText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of body)
    text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/**
 * A whole (non-streamed) Response as the events its stream would have sent, so one parser
 * keeps every rule; an `{ error }` body as an error event. Null for any other shape.
 */
function wholeResponse(payload: unknown): unknown[] | null {
  if (!isObject(payload)) return null;
  if (payload.object !== "response" && typeof payload.status !== "string") {
    return isObject(payload.error)
      ? [{ type: "error", error: payload.error }]
      : null;
  }
  const events: unknown[] = [];
  const output = Array.isArray(payload.output) ? payload.output : [];
  output.forEach((item, index) => {
    if (!isObject(item)) return;
    if (item.type === "function_call") {
      events.push({
        type: "response.output_item.done",
        output_index: index,
        item,
      });
      return;
    }
    if (item.type !== "message" || !Array.isArray(item.content)) return;
    for (const part of item.content) {
      if (isObject(part) && part.type === "output_text") {
        events.push({ type: "response.output_text.delta", delta: part.text });
      }
    }
  });
  const type =
    payload.status === "completed"
      ? "response.completed"
      : payload.status === "incomplete"
        ? "response.incomplete"
        : "response.failed";
  events.push({ type, response: payload });
  return events;
}

// ── Request mapping ─────────────────────────────────────────────────────────────

function requestBody(
  request: LlmRequest,
  defaultInstructions?: string,
): Record<string, unknown> {
  const instructions =
    request.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n") ||
    defaultInstructions ||
    "";
  const body: Record<string, unknown> = {
    model: request.model,
    input: request.messages.flatMap(toInputItems),
    stream: true,
    // The Hub keeps the conversation; the provider keeps nothing.
    store: false,
  };
  // DF-21: the Hub already clamped the effort to what this model takes.
  if (request.reasoningEffort !== undefined)
    body.reasoning = { effort: request.reasoningEffort };
  if (instructions !== "") body.instructions = instructions;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map(toWireTool);
  }
  return body;
}

function toInputItems(message: LlmMessage): Record<string, unknown>[] {
  switch (message.role) {
    case "system":
      return [];
    case "user":
      return [
        {
          type: "message",
          role: "user",
          content: inputContent(message.content, message.images ?? []),
        },
      ];
    case "assistant": {
      const items: Record<string, unknown>[] = [];
      if (message.content !== "") {
        items.push({
          type: "message",
          role: "assistant",
          content: message.content,
        });
      }
      for (const call of message.toolCalls ?? []) {
        items.push({
          type: "function_call",
          call_id: call.callId,
          name: call.name,
          arguments: JSON.stringify(call.args),
        });
      }
      return items;
    }
    case "tool":
      return [
        {
          type: "function_call_output",
          call_id: message.callId,
          output: message.content,
        },
      ];
  }
}

function inputContent(
  text: string,
  images: readonly LlmImage[],
): string | Record<string, unknown>[] {
  if (images.length === 0) return text;
  const content: Record<string, unknown>[] = [];
  if (text !== "") content.push({ type: "input_text", text });
  for (const image of images) {
    content.push({
      type: "input_image",
      image_url: `data:${image.mediaType};base64,${base64Image(image)}`,
    });
  }
  return content;
}

function toWireTool(tool: LlmToolDef): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

// ── Response parsing ────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/** An event that is not JSON. Its message is fixed: the event itself is never echoed. */
class BadEventError extends Error {}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadEventError("the provider sent an event that is not JSON");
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

/** A provider's error code, only if it is a plain identifier. */
function identifier(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === "string" && ERROR_CODE.test(c)) return c;
  }
  return undefined;
}

async function errorCode(
  body: AsyncIterable<Uint8Array>,
): Promise<string | undefined> {
  try {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of body)
      text += decoder.decode(chunk, { stream: true });
    const payload: unknown = JSON.parse(text + decoder.decode());
    if (!isObject(payload) || !isObject(payload.error)) return undefined;
    return identifier(payload.error.code, payload.error.type);
  } catch {
    return undefined;
  }
}

interface PendingCall {
  callId: string | undefined;
  name: string;
  args: string;
  done: boolean;
}

/** One response while its events arrive. */
class ResponseTurn {
  readonly #limits: ProviderLimits;
  readonly #newCallId: () => string;
  /** By `output_index`, so calls come out in the order the model made them. */
  readonly #calls = new Map<number, PendingCall>();
  #finish: LlmFinishReason | undefined;
  #usage: { inputTokens: number; outputTokens: number } | undefined;
  #effort: ReasoningEffort | undefined;
  failed = false;
  finished = false;

  constructor(limits: ProviderLimits, newCallId: () => string) {
    this.#limits = limits;
    this.#newCallId = newCallId;
  }

  *event(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload)) {
      return yield* this.#fail("an event is not an object", "bad_response");
    }
    switch (payload.type) {
      case "response.output_text.delta": {
        const text = str(payload.delta);
        if (text) yield { type: "text", text };
        return;
      }
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const text = str(payload.delta);
        if (text) yield { type: "reasoning", text };
        return;
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        const failure = this.#item(
          payload.output_index,
          payload.item,
          payload.type === "response.output_item.done",
        );
        if (failure) yield* this.#fail(failure, "too_large");
        return;
      }
      case "response.function_call_arguments.delta": {
        const call = this.#callAt(payload.output_index);
        const delta = str(payload.delta);
        if (!call || call.done || delta === undefined) return;
        call.args += delta;
        if (call.args.length > this.#limits.maxToolArgsLength) {
          yield* this.#fail(
            "a tool call's arguments exceed the size limit",
            "too_large",
          );
        }
        return;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = isObject(payload.response) ? payload.response : {};
        this.#takeUsage(response.usage);
        this.#takeEffort(response.reasoning);
        this.finished = true;
        if (payload.type === "response.completed") {
          this.#finish = "stop";
          return;
        }
        const details = isObject(response.incomplete_details)
          ? response.incomplete_details
          : {};
        if (details.reason === "content_filter") {
          return yield* this.#fail(
            "the provider's content filter stopped the response",
            "refused",
          );
        }
        this.#finish = "length";
        return;
      }
      case "response.failed": {
        const response = isObject(payload.response) ? payload.response : {};
        const error = isObject(response.error) ? response.error : {};
        const code = identifier(error.code, error.type);
        return yield* this.#fail(
          `the provider reported an error${code ? ` (${code})` : ""}`,
          rateLimitedCode(code),
        );
      }
      case "error": {
        const error = isObject(payload.error) ? payload.error : payload;
        const code = identifier(error.code, error.type);
        return yield* this.#fail(
          `the provider reported an error${code ? ` (${code})` : ""}`,
          rateLimitedCode(code),
        );
      }
      default:
        // Lifecycle events (`response.created`, `…content_part.added`, …) carry nothing
        // the loop needs.
        return;
    }
  }

  #callAt(index: unknown): PendingCall | undefined {
    return typeof index === "number" && Number.isSafeInteger(index)
      ? this.#calls.get(index)
      : undefined;
  }

  /** A function-call item. `done` makes its arguments final, whatever the deltas said. */
  #item(index: unknown, item: unknown, done: boolean): string | undefined {
    if (!isObject(item) || item.type !== "function_call") return undefined;
    if (typeof index !== "number" || !Number.isSafeInteger(index)) {
      return undefined;
    }
    let call = this.#calls.get(index);
    if (!call) {
      if (this.#calls.size >= this.#limits.maxToolCalls) {
        return "the model made more tool calls than allowed in one turn";
      }
      call = { callId: undefined, name: "", args: "", done: false };
      this.#calls.set(index, call);
    }
    call.callId ??= str(item.call_id);
    const name = str(item.name);
    if (name && call.name === "") call.name = name;
    const args = str(item.arguments);
    if (done && args !== undefined) call.args = args;
    if (call.args.length > this.#limits.maxToolArgsLength) {
      return "a tool call's arguments exceed the size limit";
    }
    if (done) call.done = true;
    return undefined;
  }

  /** After the last event: the calls, then usage, then `done`. */
  *end(): Generator<LlmEvent> {
    if (this.#finish === undefined) {
      return yield* this.#fail(
        "the provider stream ended before the response finished",
        "bad_response",
      );
    }
    const calls: LlmToolCall[] = [];
    for (const [, pending] of [...this.#calls].sort(([a], [b]) => a - b)) {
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
        pending.callId !== undefined && CALL_ID.test(pending.callId)
          ? pending.callId
          : this.#newCallId();
      calls.push({ callId, name: pending.name, args });
    }
    if (new Set(calls.map((c) => c.callId)).size !== calls.length) {
      return yield* this.#fail("two tool calls share an id", "bad_response");
    }
    for (const call of calls) yield { type: "tool_call", ...call };
    if (this.#usage) {
      yield {
        type: "usage",
        ...this.#usage,
        ...(this.#effort !== undefined
          ? { reasoningEffort: this.#effort }
          : {}),
      };
    }
    const reason =
      this.#finish === "stop" && calls.length > 0 ? "tool_calls" : this.#finish;
    yield { type: "done", reason };
  }

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const inputTokens = tokenCount(raw.input_tokens);
    const outputTokens = tokenCount(raw.output_tokens);
    if (inputTokens !== undefined && outputTokens !== undefined) {
      this.#usage = { inputTokens, outputTokens };
    }
  }

  /** DF-12: the effort the response says it ran at; a value we don't know is ignored. */
  #takeEffort(raw: unknown): void {
    if (!isObject(raw)) return;
    const parsed = ReasoningEffort.safeParse(raw.effort);
    if (parsed.success) this.#effort = parsed.data;
  }

  *#fail(message: string, code: LlmErrorCode): Generator<LlmEvent> {
    if (this.failed) return;
    this.failed = true;
    yield { type: "error", code, message };
  }
}
