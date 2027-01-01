// H-24: Native Anthropic Messages API streaming adapter.
import { base64Image } from "./images.ts";
import { CONTEXT_OVERFLOW_MSG_RE } from "./limits.ts";
import { type ProviderLimits, statusCode } from "./openai-compatible.ts";
import type {
  FetchLike,
  LlmEvent,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmToolDef,
} from "./types.ts";
import {
  asStr,
  initTransport,
  isObject,
  type Json,
  nonNegInt,
  safeErrorId,
  streamSseOrJson,
  TurnBase,
  type UsageInfo,
} from "./wire.ts";

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_LIMITS,
  type ProviderLimits,
} from "./openai-compatible.ts";

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
export const DEFAULT_MAX_TOKENS = 16_384;

export interface AnthropicOptions {
  baseUrl?: string | undefined;
  apiKey: string;
  anthropicVersion?: string | undefined;
  maxTokens?: number | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  newCallId?: (() => string) | undefined;
}

export class AnthropicConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnthropicConfigError";
  }
}

const MAX_VERSION_LENGTH = 32;
const MAX_TOKENS_LIMIT = 1_000_000;
const ADAPTIVE_ONLY_RE =
  /^claude-(?:opus-4-[7-9]|(?:opus|sonnet|haiku|fable|mythos)-[5-9])(-|$)/;
const OPUS_4_5_RE = /^claude-opus-4-5(-|$)/;

export class AnthropicProvider implements LlmProvider {
  readonly #t: ReturnType<typeof initTransport>;
  readonly #apiKey: string;
  readonly #version: string;
  readonly #maxTokens: number;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(options: AnthropicOptions) {
    if (options.apiKey === "")
      throw new AnthropicConfigError("apiKey: required");
    const version = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    if (version === "" || version.length > MAX_VERSION_LENGTH)
      throw new AnthropicConfigError("anthropicVersion: must not be empty");
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    if (
      !Number.isInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > MAX_TOKENS_LIMIT
    )
      throw new AnthropicConfigError(
        "maxTokens: must be a whole number from 1 to 1000000",
      );
    this.#t = initTransport({
      baseUrl: options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
      path: "/messages",
      allowHttp: true,
      hasKey: true,
      idleTimeoutMs: options.idleTimeoutMs,
      limits: options.limits,
      fetch: options.fetch,
      newCallId: options.newCallId,
      ConfigError: AnthropicConfigError,
    });
    this.#apiKey = options.apiKey;
    this.#version = version;
    this.#maxTokens = maxTokens;
    this.#headers = options.headers ?? {};
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    if (request.messages.some((m) => m.role === "user" && m.audio?.length)) {
      return (async function* () {
        yield {
          type: "error",
          message: "this provider does not support native audio input",
        };
      })();
    }
    return streamSseOrJson(request, {
      url: this.#t.url,
      headers: this.#requestHeaders(),
      body: JSON.stringify(this.#requestBody(request)),
      fetch: this.#t.fetch,
      idleTimeoutMs: this.#t.idleTimeoutMs,
      maxBodyBytes: this.#t.limits.maxBodyBytes,
      maxLineLength: this.#t.limits.maxLineLength,
      secrets: () => [this.#apiKey],
      statusCode,
      errorCodeFromPayload: codeOf,
      createTurn: () => new Turn(this.#t.limits, this.#t.newCallId),
    });
  }

  #requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.#headers)) {
      const lower = k.toLowerCase();
      if (
        lower !== "authorization" &&
        lower !== "x-api-key" &&
        lower !== "anthropic-version"
      )
        headers[k] = v;
    }
    headers["content-type"] = "application/json";
    headers.accept = "text/event-stream";
    headers["x-api-key"] = this.#apiKey;
    headers["anthropic-version"] = this.#version;
    return headers;
  }

  #requestBody(request: LlmRequest): Json {
    const cacheControl = request.cacheControl !== false;
    const { system, messages } = toWireMessages(request.messages);
    if (cacheControl && messages.length >= 2) {
      applyAnthropicMessageCacheControl(messages);
    }
    const requestedMax =
      request.maxTokens !== undefined &&
      Number.isInteger(request.maxTokens) &&
      request.maxTokens > 0
        ? Math.min(MAX_TOKENS_LIMIT, request.maxTokens)
        : undefined;
    const body: Json = {
      model: request.model,
      max_tokens: requestedMax ?? this.#maxTokens,
      messages,
      stream: true,
    };
    if (system !== undefined) {
      body.system =
        cacheControl && system !== ""
          ? [
              {
                type: "text",
                text: system,
                cache_control: EPHEMERAL_CACHE,
              },
            ]
          : system;
    }
    const canEnableThinking = !hasActiveAssistantWithoutThinking(messages);
    const effort = request.reasoningEffort;
    if (request.disableReasoning || !canEnableThinking) {
      if (request.temperature !== undefined)
        body.temperature = request.temperature;
    } else {
      if (effort !== undefined) body.output_config = { effort };
      if (
        ADAPTIVE_ONLY_RE.test(request.model) &&
        (effort !== undefined || request.thinkingBudget !== undefined)
      ) {
        body.thinking = { type: "adaptive" };
      } else if (request.thinkingBudget !== undefined) {
        const boosted = Math.min(
          Math.max(this.#maxTokens, request.thinkingBudget + 1024),
          MAX_TOKENS_LIMIT,
        );
        const finalMax =
          requestedMax !== undefined
            ? Math.min(boosted, requestedMax)
            : boosted;
        const clampedBudget = Math.min(request.thinkingBudget, finalMax - 1024);
        body.max_tokens = finalMax;
        if (clampedBudget >= 1024) {
          body.thinking = {
            type: "enabled",
            budget_tokens: clampedBudget,
          };
        }
      } else if (effort !== undefined && !OPUS_4_5_RE.test(request.model)) {
        body.thinking = { type: "adaptive" };
      } else if (request.temperature !== undefined) {
        body.temperature = request.temperature;
      }
    }
    if (request.tools?.length) {
      const tools = request.tools.map(toWireTool);
      if (cacheControl) {
        const last = tools[tools.length - 1];
        if (last) last.cache_control = EPHEMERAL_CACHE;
      }
      body.tools = tools;
      if (request.toolChoice === "none") {
        body.tool_choice = { type: "none" };
      } else if (request.toolChoice === "auto") {
        body.tool_choice = { type: "auto" };
      }
    }
    return body;
  }
}

const EPHEMERAL_CACHE = { type: "ephemeral" } as const;

function hasActiveAssistantWithoutThinking(
  turns: readonly { role: "user" | "assistant"; content: readonly Json[] }[],
): boolean {
  let lastRealUser = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t?.role === "user" && t.content.some((b) => b.type !== "tool_result")) {
      lastRealUser = i;
      break;
    }
  }
  for (let i = lastRealUser + 1; i < turns.length; i++) {
    const t = turns[i];
    if (t?.role !== "assistant") continue;
    const first = t.content[0];
    if (
      !first ||
      (first.type !== "thinking" && first.type !== "redacted_thinking")
    ) {
      return true;
    }
  }
  return false;
}

function applyAnthropicMessageCacheControl(
  turns: { role: "user" | "assistant"; content: Json[] }[],
): void {
  // Mark the last cacheable block in the last stable message before the current trailing turn.
  for (let i = turns.length - 2; i >= 0; i--) {
    const turn = turns[i];
    if (!turn) continue;
    for (let j = turn.content.length - 1; j >= 0; j--) {
      const block = turn.content[j];
      if (!block) continue;
      if (block.type === "text" && block.text === "") continue;
      turn.content[j] = { ...block, cache_control: EPHEMERAL_CACHE };
      return;
    }
  }
}

function toWireMessages(messages: readonly LlmMessage[]) {
  const sys: string[] = [];
  const turns: { role: "user" | "assistant"; content: Json[] }[] = [];
  const push = (role: "user" | "assistant", block: Json) => {
    const last = turns[turns.length - 1];
    if (last?.role === role) last.content.push(block);
    else turns.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === "system") {
      sys.push(m.content);
      continue;
    }
    if (m.role === "tool") {
      push("user", {
        type: "tool_result",
        tool_use_id: m.callId,
        content: m.content,
      });
      continue;
    }
    const imgs = m.images ?? [];
    const calls = m.role === "assistant" ? (m.toolCalls ?? []) : [];
    const role = m.role === "user" ? "user" : "assistant";
    const thinkingBlocks =
      m.role === "assistant" &&
      m.reasoning &&
      (!m.reasoning.origin || m.reasoning.origin.protocol === "anthropic")
        ? (m.reasoning.blocks ?? [])
        : [];
    let pushedThinking = false;
    for (const block of thinkingBlocks) {
      if (block.type === "thinking") {
        push("assistant", {
          type: "thinking",
          thinking: block.thinking,
          ...(block.signature !== undefined
            ? { signature: block.signature }
            : {}),
        });
        pushedThinking = true;
      } else if (block.type === "redacted_thinking") {
        push("assistant", {
          type: "redacted_thinking",
          data: block.data,
        });
        pushedThinking = true;
      }
    }
    if (
      m.content !== "" ||
      (imgs.length === 0 && calls.length === 0 && !pushedThinking)
    )
      push(role, { type: "text", text: m.content });
    for (const img of imgs)
      push(role, {
        type: "image",
        source: {
          type: "base64",
          media_type: img.mediaType,
          data: base64Image(img),
        },
      });
    for (const call of calls)
      push("assistant", {
        type: "tool_use",
        id: call.callId,
        name: call.name,
        input: call.args,
      });
  }
  return {
    system: sys.length > 0 ? sys.join("\n\n") : undefined,
    messages: turns,
  };
}

const toWireTool = (tool: LlmToolDef): Json => ({
  name: tool.name,
  description: tool.description,
  input_schema: tool.parameters,
});

const ANTHROPIC_BILLING_RE =
  /credit balance is too low|insufficient[_ ]credits|billing/i;

function codeOf(payload: unknown): string | undefined {
  if (!isObject(payload)) return undefined;
  const err = isObject(payload.error) ? payload.error : payload;
  const msg = asStr(err.message);
  if (msg && ANTHROPIC_BILLING_RE.test(msg)) {
    return "insufficient_credits";
  }
  if (msg && CONTEXT_OVERFLOW_MSG_RE.test(msg)) {
    return "context_length_exceeded";
  }
  return safeErrorId(err.type, err.code);
}

class Turn extends TurnBase {
  #stopReason: string | undefined;
  #uncachedInputTokens: number | undefined;
  #outputTokens: number | undefined;
  #cachedInputTokens: number | undefined;
  #cacheWriteInputTokens: number | undefined;
  #sawStop = false;
  #thinkingBlocks = new Map<
    number,
    | { type: "thinking"; thinking: string; signature: string }
    | { type: "redacted_thinking"; data: string }
  >();

  onDoneMarker(): void {
    this.#sawStop = true;
  }

  *onChunk(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("a chunk is not an object", "bad_response");
    switch (payload.type) {
      case "message_start": {
        const message = isObject(payload.message) ? payload.message : undefined;
        this.recordResolvedModel(message?.model ?? payload.model);
        return this.#takeUsage(message?.usage);
      }
      case "content_block_start": {
        const idx = nonNegInt(payload.index);
        const block = isObject(payload.content_block)
          ? payload.content_block
          : undefined;
        if (idx === undefined || !block) return;
        if (block.type === "thinking") {
          this.#thinkingBlocks.set(idx, {
            type: "thinking",
            thinking: asStr(block.thinking) ?? "",
            signature: asStr(block.signature) ?? "",
          });
          return;
        }
        if (block.type === "redacted_thinking") {
          const data = asStr(block.data);
          if (data !== undefined) {
            this.#thinkingBlocks.set(idx, {
              type: "redacted_thinking",
              data,
            });
          }
          return;
        }
        if (block.type !== "tool_use") return;
        const tool = this.getOrCreateCall(idx);
        if (typeof tool === "string")
          return yield* this.fail(tool, "too_large");
        return this.setCallMeta(tool, block.id, block.name);
      }
      case "content_block_stop": {
        const idx = nonNegInt(payload.index);
        if (idx === undefined) return;
        const tb = this.#thinkingBlocks.get(idx);
        if (!tb) return;
        this.#thinkingBlocks.delete(idx);
        if (tb.type === "redacted_thinking") {
          yield { type: "reasoning_block", block: tb };
        } else {
          yield {
            type: "reasoning_block",
            block: {
              type: "thinking",
              thinking: tb.thinking,
              ...(tb.signature !== "" ? { signature: tb.signature } : {}),
            },
          };
        }
        return;
      }
      case "content_block_delta":
        return yield* this.#blockDelta(payload);
      case "message_delta": {
        const reason = isObject(payload.delta)
          ? asStr(payload.delta.stop_reason)
          : undefined;
        if (reason === "refusal")
          return yield* this.fail("the provider refused to answer", "refused");
        if (reason !== undefined) this.#stopReason = reason;
        return this.#takeUsage(payload.usage);
      }
      case "message_stop":
        this.#sawStop = true;
        return;
      case "error":
        return yield* this.#providerError(payload);
    }
  }

  *onWhole(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("the response is not an object", "bad_response");
    if (payload.type === "error" || payload.error !== undefined)
      return yield* this.#providerError(payload);
    this.recordResolvedModel(payload.model);
    this.#takeUsage(payload.usage);
    if (!Array.isArray(payload.content))
      return yield* this.fail("the response has no content", "bad_response");
    for (const block of payload.content) {
      if (!isObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string")
        yield { type: "text", text: block.text };
      else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        yield { type: "reasoning", text: block.thinking };
        const signature = asStr(block.signature);
        yield {
          type: "reasoning_block",
          block: {
            type: "thinking",
            thinking: block.thinking,
            ...(signature !== undefined ? { signature } : {}),
          },
        };
      } else if (
        block.type === "redacted_thinking" &&
        typeof block.data === "string"
      ) {
        yield {
          type: "reasoning_block",
          block: { type: "redacted_thinking", data: block.data },
        };
      } else if (block.type === "tool_use") {
        const call = this.getOrCreateCall(this.calls.size);
        if (typeof call === "string")
          return yield* this.fail(call, "too_large");
        let json: string;
        try {
          json = JSON.stringify(block.input ?? {});
        } catch {
          return yield* this.fail(
            "a tool call's arguments are not valid JSON",
            "bad_response",
          );
        }
        const err = this.appendArgs(call, json);
        if (err) return yield* this.fail(err, "too_large");
        call.id = asStr(block.id);
        call.name = asStr(block.name) ?? "";
      }
    }
    const reason = asStr(payload.stop_reason);
    if (reason === "refusal")
      return yield* this.fail("the provider refused to answer", "refused");
    if (reason !== undefined) this.#stopReason = reason;
    this.#sawStop = true;
  }

  *end(): Generator<LlmEvent> {
    const cached = this.#cachedInputTokens ?? 0;
    const cacheWrite = this.#cacheWriteInputTokens ?? 0;
    // Anthropic's `input_tokens` excludes cache reads and cache writes. Report total input
    // tokens (uncached + cacheRead + cacheCreation) consistent with OpenAI/OpenRouter semantics
    // so downstream cost computation never double-subtracts cached tokens.
    const usage: UsageInfo | undefined =
      this.#uncachedInputTokens !== undefined &&
      this.#outputTokens !== undefined
        ? {
            inputTokens: this.#uncachedInputTokens + cached + cacheWrite,
            outputTokens: this.#outputTokens,
            ...(cached > 0 && { cachedInputTokens: cached }),
            ...(cacheWrite > 0 && { cacheWriteInputTokens: cacheWrite }),
          }
        : undefined;
    yield* this.finishTurn(
      this.#sawStop || this.#stopReason !== undefined,
      usage,
      this.#stopReason === "max_tokens" ? "length" : "stop",
    );
  }

  *#blockDelta(payload: Json): Generator<LlmEvent> {
    const idx = nonNegInt(payload.index);
    const delta = isObject(payload.delta) ? payload.delta : undefined;
    if (idx === undefined || !delta) return;
    if (delta.type === "text_delta") {
      const text = asStr(delta.text);
      if (text) yield { type: "text", text };
    } else if (delta.type === "thinking_delta") {
      const thinking = asStr(delta.thinking);
      if (thinking) {
        const tb = this.#thinkingBlocks.get(idx);
        if (tb?.type === "thinking") tb.thinking += thinking;
        yield { type: "reasoning", text: thinking };
      }
    } else if (delta.type === "signature_delta") {
      const sig = asStr(delta.signature);
      const tb = this.#thinkingBlocks.get(idx);
      if (sig && tb?.type === "thinking") tb.signature += sig;
    } else if (delta.type === "input_json_delta") {
      const partial = asStr(delta.partial_json);
      if (!partial) return;
      const tool = this.getOrCreateCall(idx);
      if (typeof tool === "string") return yield* this.fail(tool, "too_large");
      const err = this.appendArgs(tool, partial);
      if (err) yield* this.fail(err, "too_large");
    }
  }

  #takeUsage(raw: unknown): void {
    if (!isObject(raw)) return;
    const input = nonNegInt(raw.input_tokens);
    const output = nonNegInt(raw.output_tokens);
    const cached = nonNegInt(raw.cache_read_input_tokens);
    const cacheWrite = nonNegInt(raw.cache_creation_input_tokens);
    if (
      input !== undefined &&
      (input > 0 || this.#uncachedInputTokens === undefined)
    )
      this.#uncachedInputTokens = input;
    if (output !== undefined) this.#outputTokens = output;
    if (cached !== undefined && cached > 0) this.#cachedInputTokens = cached;
    if (cacheWrite !== undefined && cacheWrite > 0)
      this.#cacheWriteInputTokens = cacheWrite;
  }

  *#providerError(payload: Json): Generator<LlmEvent> {
    const inner = isObject(payload.error) ? payload.error : payload;
    if (inner.type === "refusal")
      return yield* this.fail("the provider refused to answer", "refused");
    yield* this.emitProviderCodeError(codeOf(payload));
  }
}
