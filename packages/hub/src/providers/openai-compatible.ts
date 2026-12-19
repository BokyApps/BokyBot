// H-04: OpenAI-compatible POST /chat/completions streaming adapter.
import { randomUUID } from "node:crypto";
import type {
  FetchLike,
  LlmErrorCode,
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmToolDef,
} from "./types.ts";
import {
  asStr,
  DEFAULT_WIRE_IDLE_MS,
  DEFAULT_WIRE_LIMITS,
  errorCodeOf,
  imageDataUrl,
  initTransport,
  isObject,
  type Json,
  nonNegInt,
  rateLimitedCode,
  streamSseOrJson,
  TurnBase,
  type WireLimits,
} from "./wire.ts";

export { rateLimitedCode };

export type ProviderLimits = WireLimits;
export const DEFAULT_PROVIDER_LIMITS: Readonly<ProviderLimits> =
  DEFAULT_WIRE_LIMITS;
export const DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_WIRE_IDLE_MS;

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  streamUsage?: boolean | undefined;
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  newCallId?: (() => string) | undefined;
}

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

const OPENCODE_HOST = /(^|\.)opencode\.ai$/i;
const REASONING_GPT_RE = /^(openai\/)?(gpt-([5-9]|\d{2,})|o[134])/;

export function statusCode(status: number): LlmErrorCode {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "bad_key";
  return "http_error";
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly #t: ReturnType<typeof initTransport>;
  readonly #isOpenRouter: boolean;
  readonly #apiKey: string | undefined;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #streamUsage: boolean;
  readonly #session: string | undefined;

  constructor(options: OpenAiCompatibleOptions) {
    const apiKey = options.apiKey === "" ? undefined : options.apiKey;
    this.#t = initTransport({
      baseUrl: options.baseUrl,
      path: "/chat/completions",
      allowHttp: true,
      hasKey: apiKey !== undefined,
      idleTimeoutMs: options.idleTimeoutMs,
      limits: options.limits,
      fetch: options.fetch,
      newCallId: options.newCallId,
      ConfigError: ProviderConfigError,
    });
    this.#isOpenRouter = this.#t.base.hostname === "openrouter.ai";
    this.#apiKey = apiKey;
    this.#headers = options.headers ?? {};
    this.#streamUsage = options.streamUsage ?? true;
    this.#session = OPENCODE_HOST.test(this.#t.base.hostname)
      ? `ses_${randomUUID().replaceAll("-", "")}`
      : undefined;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    return streamSseOrJson(request, {
      url: this.#t.url,
      headers: this.#requestHeaders(),
      body: JSON.stringify(this.#requestBody(request)),
      fetch: this.#t.fetch,
      idleTimeoutMs: this.#t.idleTimeoutMs,
      maxBodyBytes: this.#t.limits.maxBodyBytes,
      maxLineLength: this.#t.limits.maxLineLength,
      secrets: () => (this.#apiKey ? [this.#apiKey] : []),
      statusCode,
      errorCodeFromPayload: errorCodeOf,
      createTurn: () => new Turn(this.#t.limits, this.#t.newCallId),
    });
  }

  #requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "user-agent": "BokyBot" };
    if (this.#session !== undefined)
      headers["x-opencode-session"] = this.#session;
    for (const [k, v] of Object.entries(this.#headers)) {
      const lower = k.toLowerCase();
      if (lower !== "authorization") headers[lower] = v;
    }
    headers["content-type"] = "application/json";
    headers.accept = "text/event-stream";
    if (this.#apiKey !== undefined)
      headers.authorization = `Bearer ${this.#apiKey}`;
    return headers;
  }

  #requestBody(request: LlmRequest): Json {
    const body: Json = {
      model: request.model,
      messages: request.messages.map(toWireMessage),
      stream: true,
    };
    if (this.#streamUsage) body.stream_options = { include_usage: true };
    const effort = request.reasoningEffort;
    if (effort !== undefined) {
      if (this.#isOpenRouter) body.reasoning = { effort };
      else body.reasoning_effort = effort;
    }
    if (
      request.temperature !== undefined &&
      !(
        REASONING_GPT_RE.test(request.model) &&
        effort !== undefined &&
        effort !== "none"
      )
    )
      body.temperature = request.temperature;
    if (request.tools?.length) body.tools = request.tools.map(toWireTool);
    return body;
  }
}

function toWireMessage(m: LlmMessage): Json {
  if (m.role === "system") return { role: "system", content: m.content };
  if (m.role === "tool")
    return { role: "tool", tool_call_id: m.callId, content: m.content };
  const imgs = m.images ?? [];
  const wireContent = () => [
    ...(m.content !== "" ? [{ type: "text", text: m.content }] : []),
    ...imgs.map((img) => ({
      type: "image_url",
      image_url: { url: imageDataUrl(img) },
    })),
  ];
  if (m.role === "user")
    return {
      role: "user",
      content: imgs.length === 0 ? m.content : wireContent(),
    };
  const hasCalls = (m.toolCalls?.length ?? 0) > 0;
  return {
    role: "assistant",
    content:
      imgs.length > 0
        ? wireContent()
        : hasCalls && m.content === ""
          ? null
          : m.content,
    ...(hasCalls && {
      tool_calls: m.toolCalls?.map((c) => ({
        id: c.callId,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    }),
  };
}

const toWireTool = (tool: LlmToolDef): Json => ({
  type: "function",
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  },
});

const firstChoice = (choices: unknown): Json | undefined => {
  if (!Array.isArray(choices)) return undefined;
  const choice =
    choices.find((c) => isObject(c) && c.index === 0) ?? choices[0];
  return isObject(choice) ? choice : undefined;
};

class Turn extends TurnBase {
  #lastKey: number | undefined;
  #nextKey = 0;
  #finish: LlmFinishReason | undefined;
  #sawDone = false;
  #usage: { inputTokens: number; outputTokens: number } | undefined;

  onDoneMarker(): void {
    this.#sawDone = true;
  }

  *onChunk(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("a chunk is not an object", "bad_response");
    if (payload.error !== undefined)
      return yield* this.emitProviderCodeError(errorCodeOf(payload));
    this.#takeUsage(payload.usage);
    const choice = firstChoice(payload.choices);
    if (!choice) return;
    yield* this.#delta(choice.delta);
    if (!this.failed) yield* this.#finishReason(choice.finish_reason);
  }

  *onWhole(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("the response is not an object", "bad_response");
    if (payload.error !== undefined)
      return yield* this.emitProviderCodeError(errorCodeOf(payload));
    this.#takeUsage(payload.usage);
    const choice = firstChoice(payload.choices);
    if (!choice)
      return yield* this.fail("the response has no choices", "bad_response");
    yield* this.#delta(choice.message);
    if (!this.failed) yield* this.#finishReason(choice.finish_reason ?? "stop");
  }

  *end(): Generator<LlmEvent> {
    yield* this.finishTurn(
      this.#finish !== undefined || this.#sawDone,
      this.#usage,
      this.#finish ?? "stop",
    );
  }

  *#delta(delta: unknown): Generator<LlmEvent> {
    if (!isObject(delta)) return;
    const reasoning = asStr(delta.reasoning_content) ?? asStr(delta.reasoning);
    if (reasoning) yield { type: "reasoning", text: reasoning };
    const content = asStr(delta.content);
    if (content) yield { type: "text", text: content };
    if (!Array.isArray(delta.tool_calls)) return;
    for (const fragment of delta.tool_calls) {
      if (!isObject(fragment)) continue;
      const err = this.#addFragment(fragment);
      if (err) return yield* this.fail(err, "too_large");
    }
  }

  #addFragment(fragment: Json): string | undefined {
    const id = asStr(fragment.id);
    const fn = isObject(fragment.function) ? fragment.function : {};
    let key: number;
    if (
      typeof fragment.index === "number" &&
      Number.isSafeInteger(fragment.index)
    ) {
      key = fragment.index;
      if (key >= this.#nextKey) this.#nextKey = key + 1;
    } else if (id !== undefined) {
      let found: number | undefined;
      for (const [k, c] of this.calls) {
        if (c.id === id) {
          found = k;
          break;
        }
      }
      key = found ?? this.#nextKey++;
    } else {
      key = this.#lastKey ?? 0;
    }
    const call = this.getOrCreateCall(key);
    if (typeof call === "string") return call;
    this.#lastKey = key;
    this.setCallMeta(call, id, fn.name);
    const args = asStr(fn.arguments);
    return args ? this.appendArgs(call, args) : undefined;
  }

  *#finishReason(raw: unknown): Generator<LlmEvent> {
    if (typeof raw !== "string") return;
    if (raw === "content_filter")
      return yield* this.fail(
        "the provider's content filter stopped the response",
        "refused",
      );
    if (raw === "error")
      return yield* this.fail(
        "the provider reported an error",
        "provider_error",
      );
    this.#finish =
      raw === "length"
        ? "length"
        : raw === "tool_calls" || raw === "function_call"
          ? "tool_calls"
          : "stop";
    yield* this.flushCalls();
  }

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const inputTokens = nonNegInt(raw.prompt_tokens);
    const outputTokens = nonNegInt(raw.completion_tokens);
    if (inputTokens !== undefined && outputTokens !== undefined)
      this.#usage = { inputTokens, outputTokens };
  }
}
