// H-04: OpenAI-compatible POST /chat/completions streaming adapter.
import { randomUUID } from "node:crypto";
import { audioInputFormat, base64Audio } from "./audio.ts";
import {
  clampEffort,
  fallbackReasoning,
  isNanoGptUrl,
  isVercelAiGatewayUrl,
} from "./reasoning.ts";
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
  nonNegNum,
  rateLimitedCode,
  streamSseOrJson,
  TurnBase,
  type UsageInfo,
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
  isOpenRouter?: boolean | undefined;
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

export const OPENROUTER_HOST_RE = /(^|\.)openrouter\.ai$/i;
const OPENROUTER_CACHE_MODEL_RE = /^(anthropic|google)\//i;
const OPENCODE_HOST = /(^|\.)opencode\.ai$/i;
const REASONING_GPT_RE = /^(openai\/)?(gpt-([5-9]|\d{2,})|o[134])/;

export function isOpenRouterProvider(
  row: {
    name?: string | undefined;
    baseUrl?: string | undefined;
    secretRef?: string | undefined;
  },
  apiKey?: string,
): boolean {
  if (row.baseUrl) {
    try {
      const u = new URL(row.baseUrl);
      if (
        OPENROUTER_HOST_RE.test(u.hostname) ||
        u.pathname.toLowerCase().includes("/openrouter")
      )
        return true;
    } catch {
      /* Ignore malformed URL here; transport validation handles it. */
    }
  }
  if (apiKey?.startsWith("sk-or-")) return true;
  return false;
}

export function statusCode(status: number): LlmErrorCode {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "bad_key";
  return "http_error";
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly #t: ReturnType<typeof initTransport>;
  readonly #isOpenRouter: boolean;
  readonly #isNanoGpt: boolean;
  readonly #isVercelAiGateway: boolean;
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
    this.#isOpenRouter =
      options.isOpenRouter ??
      (OPENROUTER_HOST_RE.test(this.#t.base.hostname) ||
        this.#t.base.pathname.toLowerCase().includes("/openrouter") ||
        (apiKey?.startsWith("sk-or-") ?? false) ||
        Object.keys(options.headers ?? {}).some((k) =>
          k.toLowerCase().startsWith("x-openrouter-"),
        ));
    this.#isNanoGpt = isNanoGptUrl(this.#t.base.href);
    this.#isVercelAiGateway = isVercelAiGatewayUrl(this.#t.base.href);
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
    const messages = request.messages.map(toWireMessage);
    if (
      this.#isOpenRouter &&
      OPENROUTER_CACHE_MODEL_RE.test(request.model) &&
      request.cacheControl !== false
    ) {
      applyOpenRouterCacheControl(messages);
    }
    const body: Json = {
      model: request.model,
      messages,
      stream: true,
    };
    if (this.#streamUsage) body.stream_options = { include_usage: true };
    const effort = request.reasoningEffort;
    let sentEffort: string | undefined;
    if (request.disableReasoning) {
      if (this.#isOpenRouter || this.#isNanoGpt || this.#isVercelAiGateway) {
        body.reasoning = { enabled: false };
        sentEffort = "none";
      } else {
        const table = fallbackReasoning(
          { kind: "openai-compatible", baseUrl: this.#t.base.href },
          request.model,
        );
        const minEffort = table ? clampEffort("none", table) : undefined;
        if (minEffort !== undefined) {
          body.reasoning_effort = minEffort;
          sentEffort = minEffort;
        }
      }
    } else if (effort !== undefined) {
      sentEffort = effort;
      if (this.#isOpenRouter || this.#isVercelAiGateway) {
        body.reasoning = { effort };
      } else {
        body.reasoning_effort = effort;
      }
    }
    const isOpenAiReasoningModel =
      !this.#isOpenRouter && REASONING_GPT_RE.test(request.model);
    const mandatoryReasoningActive =
      isOpenAiReasoningModel &&
      sentEffort !== "none" &&
      (sentEffort !== undefined || request.disableReasoning === true);
    if (
      request.temperature !== undefined &&
      !mandatoryReasoningActive &&
      !(
        REASONING_GPT_RE.test(request.model) &&
        sentEffort !== undefined &&
        sentEffort !== "none"
      )
    )
      body.temperature = request.temperature;
    if (
      request.maxTokens !== undefined &&
      Number.isInteger(request.maxTokens) &&
      request.maxTokens > 0
    ) {
      const effectiveMax = mandatoryReasoningActive
        ? Math.max(request.maxTokens, 1024)
        : request.maxTokens;
      if (
        !this.#isOpenRouter &&
        this.#t.base.hostname === "api.openai.com" &&
        REASONING_GPT_RE.test(request.model)
      ) {
        body.max_completion_tokens = effectiveMax;
      } else {
        body.max_tokens = effectiveMax;
      }
    }
    if (request.tools?.length) {
      body.tools = request.tools.map(toWireTool);
      if (request.toolChoice !== undefined) {
        body.tool_choice = request.toolChoice;
      }
    }
    return body;
  }
}

const EPHEMERAL_CACHE = { type: "ephemeral" } as const;

function markMessageCacheControl(msg: Json): boolean {
  if (typeof msg.content === "string") {
    if (msg.content === "") return false;
    msg.content = [
      { type: "text", text: msg.content, cache_control: EPHEMERAL_CACHE },
    ];
    return true;
  }
  if (Array.isArray(msg.content)) {
    for (let i = msg.content.length - 1; i >= 0; i--) {
      const part = msg.content[i];
      if (
        isObject(part) &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text !== ""
      ) {
        msg.content[i] = { ...part, cache_control: EPHEMERAL_CACHE };
        return true;
      }
    }
  }
  return false;
}

function applyOpenRouterCacheControl(messages: Json[]): void {
  // Breakpoint 1: last non-empty system message.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "system" && markMessageCacheControl(m)) break;
  }
  // Breakpoint 2: last stable non-system history message before the newest message.
  let nonSystemCount = 0;
  for (const m of messages) if (m.role !== "system") nonSystemCount++;
  if (nonSystemCount < 2) return;
  for (let i = messages.length - 2; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role === "system") continue;
    if (markMessageCacheControl(m)) break;
  }
}

function toWireMessage(m: LlmMessage): Json {
  if (m.role === "system") return { role: "system", content: m.content };
  if (m.role === "tool")
    return { role: "tool", tool_call_id: m.callId, content: m.content };
  const imgs = m.images ?? [];
  const audios = m.role === "user" ? (m.audio ?? []) : [];
  const wireContent = () => [
    ...(m.content !== "" ? [{ type: "text", text: m.content }] : []),
    ...imgs.map((img) => ({
      type: "image_url",
      image_url: { url: imageDataUrl(img) },
    })),
    ...audios.flatMap((clip) => {
      const format = audioInputFormat(clip.mediaType);
      return format
        ? [
            {
              type: "input_audio",
              input_audio: { data: base64Audio(clip), format },
            },
          ]
        : [];
    }),
  ];
  if (m.role === "user")
    return {
      role: "user",
      content:
        imgs.length === 0 && audios.length === 0 ? m.content : wireContent(),
    };
  const hasCalls = (m.toolCalls?.length ?? 0) > 0;
  const chatReasoning =
    m.reasoning &&
    (!m.reasoning.origin || m.reasoning.origin.protocol === "chat")
      ? m.reasoning
      : undefined;
  const reasoningDetails = chatReasoning?.blocks?.flatMap((b) =>
    b.type === "reasoning_details" ? [...b.items] : [],
  );
  return {
    role: "assistant",
    content:
      imgs.length > 0
        ? wireContent()
        : hasCalls && m.content === ""
          ? null
          : m.content,
    ...(chatReasoning?.text !== undefined && chatReasoning.text !== ""
      ? { reasoning_content: chatReasoning.text }
      : {}),
    ...(reasoningDetails && reasoningDetails.length > 0
      ? { reasoning_details: reasoningDetails }
      : {}),
    ...(hasCalls && {
      tool_calls: m.toolCalls?.map((c) => ({
        id: c.callId,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
        ...(c.extraContent ? { extra_content: c.extraContent } : {}),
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
  #usage: UsageInfo | undefined;
  #reasoningDetails = new Map<string, Json>();
  #reasoningDetailOrder: string[] = [];
  #rawReasoningDetails: unknown[] = [];

  onDoneMarker(): void {
    this.#sawDone = true;
  }

  *onChunk(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("a chunk is not an object", "bad_response");
    if (payload.error !== undefined)
      return yield* this.emitProviderCodeError(errorCodeOf(payload));
    this.recordResolvedModel(payload.model);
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
    this.recordResolvedModel(payload.model);
    this.#takeUsage(payload.usage);
    const choice = firstChoice(payload.choices);
    if (!choice)
      return yield* this.fail("the response has no choices", "bad_response");
    yield* this.#delta(choice.message);
    if (!this.failed) yield* this.#finishReason(choice.finish_reason ?? "stop");
  }

  *end(): Generator<LlmEvent> {
    const mergedDetails: unknown[] = [];
    for (const k of this.#reasoningDetailOrder) {
      const item = this.#reasoningDetails.get(k);
      if (item) mergedDetails.push(item);
    }
    for (const raw of this.#rawReasoningDetails) mergedDetails.push(raw);
    if (mergedDetails.length > 0) {
      yield {
        type: "reasoning_block",
        block: {
          type: "reasoning_details",
          items: mergedDetails,
        },
      };
    }
    yield* this.finishTurn(
      this.#finish !== undefined || this.#sawDone,
      this.#usage,
      this.#finish ?? "stop",
    );
  }

  #mergeReasoningDetails(items: readonly unknown[]): void {
    for (const raw of items) {
      if (!isObject(raw)) {
        this.#rawReasoningDetails.push(raw);
        continue;
      }
      const type = asStr(raw.type) ?? "unknown";
      const idx =
        typeof raw.index === "number"
          ? String(raw.index)
          : (asStr(raw.id) ?? "0");
      const key = `${type}:${idx}`;
      const existing = this.#reasoningDetails.get(key);
      if (!existing) {
        this.#reasoningDetails.set(key, { ...raw });
        this.#reasoningDetailOrder.push(key);
        continue;
      }
      for (const [field, value] of Object.entries(raw)) {
        if (value === undefined || value === null) continue;
        if (
          (field === "text" || field === "summary" || field === "data") &&
          typeof value === "string"
        ) {
          const prev =
            typeof existing[field] === "string" ? existing[field] : "";
          existing[field] = `${prev}${value}`;
        } else if (typeof value !== "string" || value.length > 0) {
          existing[field] = value;
        }
      }
    }
  }

  *#delta(delta: unknown): Generator<LlmEvent> {
    if (!isObject(delta)) return;
    const reasoning = asStr(delta.reasoning_content) ?? asStr(delta.reasoning);
    if (reasoning) yield { type: "reasoning", text: reasoning };
    if (
      Array.isArray(delta.reasoning_details) &&
      delta.reasoning_details.length > 0
    ) {
      this.#mergeReasoningDetails(delta.reasoning_details);
    }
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
    if (isObject(fragment.extra_content)) {
      call.extraContent = fragment.extra_content;
    } else if (typeof fragment.thought_signature === "string") {
      call.extraContent = {
        google: { thought_signature: fragment.thought_signature },
      };
    }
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
    yield* this.flushCalls({ truncated: raw === "length" });
  }

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const inputTokens = nonNegInt(raw.prompt_tokens);
    const outputTokens = nonNegInt(raw.completion_tokens);
    if (inputTokens === undefined || outputTokens === undefined) return;
    const promptDetails = isObject(raw.prompt_tokens_details)
      ? raw.prompt_tokens_details
      : undefined;
    const completionDetails = isObject(raw.completion_tokens_details)
      ? raw.completion_tokens_details
      : undefined;
    const cachedInputTokens =
      nonNegInt(promptDetails?.cached_tokens) ??
      nonNegInt(raw.cache_read_input_tokens);
    const cacheWriteInputTokens =
      nonNegInt(promptDetails?.cache_write_tokens) ??
      nonNegInt(raw.cache_creation_input_tokens);
    const reasoningTokens = nonNegInt(completionDetails?.reasoning_tokens);
    const costUsd = nonNegNum(raw.cost);
    this.#usage = {
      inputTokens,
      outputTokens,
      ...(cachedInputTokens !== undefined && cachedInputTokens > 0
        ? { cachedInputTokens }
        : {}),
      ...(cacheWriteInputTokens !== undefined && cacheWriteInputTokens > 0
        ? { cacheWriteInputTokens }
        : {}),
      ...(reasoningTokens !== undefined && reasoningTokens > 0
        ? { reasoningTokens }
        : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  }
}
