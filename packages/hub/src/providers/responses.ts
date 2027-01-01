// H-17/D-01: Streaming OpenAI Responses API adapter for subscription sign-in providers.

import { randomUUID } from "node:crypto";
import { ReasoningEffort } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { audioDataUrl } from "./audio.ts";
import {
  ProviderConfigError,
  type ProviderLimits,
  statusCode,
} from "./openai-compatible.ts";
import { clampEffort, fallbackReasoning } from "./reasoning.ts";
import { readSse } from "./sse.ts";
import type {
  FetchLike,
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmToolDef,
} from "./types.ts";
import {
  asStr,
  errorCodeOf,
  extractErrorCode,
  guardStream,
  imageDataUrl,
  initTransport,
  isObject,
  type Json,
  nonNegInt,
  nonNegNum,
  parseChunkJson,
  readStreamText,
  runWithIdleTimeout,
  safeErrorId,
  TurnBase,
  type UsageInfo,
} from "./wire.ts";

export interface ResponsesOptions {
  baseUrl: string;
  token: (options: { fresh: boolean }) => Promise<ProviderToken>;
  idleTimeoutMs?: number | undefined;
  limits?: Partial<ProviderLimits> | undefined;
  fetch?: FetchLike | undefined;
  newCallId?: (() => string) | undefined;
  headers?:
    | ((token: ProviderToken, sessionId: string) => Record<string, string>)
    | undefined;
  defaultInstructions?: string | undefined;
  logger?: Pick<Logger, "warn"> | undefined;
}
export interface ProviderToken {
  access: string;
  id?: string | undefined;
}
export class TokenUnavailableError extends Error {
  constructor() {
    super("the subscription sign-in is no longer valid; sign in again");
    this.name = "TokenUnavailableError";
  }
}

const SSE_START = /^(?:data|event|id|retry)?:/;
const LOG_SAFE = /^[A-Za-z0-9_.:/+=-]{1,128}$/;
interface ResponseFacts {
  status?: number;
  contentType?: string;
  requestId?: string;
  firstEvent?: string;
}
const logSafe = (v: unknown) =>
  typeof v === "string" && LOG_SAFE.test(v) ? v : undefined;

export class ResponsesProvider implements LlmProvider {
  readonly #t: ReturnType<typeof initTransport>;
  readonly #token: ResponsesOptions["token"];
  readonly #headers: ResponsesOptions["headers"];
  readonly #defaultInstructions: string | undefined;
  readonly #logger: Pick<Logger, "warn"> | undefined;

  constructor(options: ResponsesOptions) {
    // Subscription tokens travel over HTTPS only (never plaintext/loopback).
    this.#t = initTransport({
      baseUrl: options.baseUrl,
      path: "/responses",
      allowHttp: false,
      hasKey: false,
      idleTimeoutMs: options.idleTimeoutMs,
      limits: options.limits,
      fetch: options.fetch,
      newCallId: options.newCallId,
      ConfigError: ProviderConfigError,
    });
    this.#token = options.token;
    this.#headers = options.headers;
    this.#defaultInstructions = options.defaultInstructions;
    this.#logger = options.logger;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    const used = new Set<string>();
    const facts: ResponseFacts = {};
    const logger = this.#logger;
    return (async function* (inner: AsyncGenerator<LlmEvent>) {
      for await (const event of inner) {
        if (event.type === "error" && event.code === "bad_response")
          logger?.warn("the provider sent a response the Hub can't read", {
            ...facts,
          });
        yield event;
      }
    })(
      runWithIdleTimeout(
        request,
        this.#t.idleTimeoutMs,
        () => used,
        (ctx) => this.#run(request, used, facts, ctx),
      ),
    );
  }

  async *#run(
    request: LlmRequest,
    used: Set<string>,
    facts: ResponseFacts,
    ctx: {
      signal: AbortSignal;
      touch: () => void;
      failed: (e: unknown, what: string) => LlmEvent;
    },
  ): AsyncGenerator<LlmEvent> {
    const body = JSON.stringify(
      requestBody(request, this.#defaultInstructions),
    );
    const sessionId = randomUUID();
    let res: Response | undefined;
    for (const fresh of [false, true]) {
      let current: ProviderToken;
      try {
        current = await this.#token({ fresh });
      } catch {
        return yield {
          type: "error",
          code: "bad_key",
          message: new TokenUnavailableError().message,
        };
      }
      used.add(current.access);
      if (current.id) used.add(current.id);
      ctx.touch();
      try {
        res = await this.#t.fetch(this.#t.url, {
          method: "POST",
          headers: {
            ...this.#headers?.(current, sessionId),
            "content-type": "application/json",
            accept: "text/event-stream",
            authorization: `Bearer ${current.access}`,
          },
          body,
          signal: ctx.signal,
          redirect: "error",
        });
      } catch (e) {
        return yield ctx.failed(e, "the request to the provider failed");
      }
      if (res.status !== 401 || fresh) break;
      void res.body?.cancel().catch(() => {});
    }
    if (!res) return;
    facts.status = res.status;
    const media = logSafe(
      res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase(),
    );
    if (media) facts.contentType = media;
    const reqId = logSafe(
      res.headers.get("x-request-id") ??
        res.headers.get("openai-request-id") ??
        res.headers.get("cf-ray"),
    );
    if (reqId) facts.requestId = reqId;
    const stream = res.body;
    if (!res.ok) {
      const code = await extractErrorCode(stream, ctx.touch, errorCodeOf);
      return yield {
        type: "error",
        code: statusCode(res.status),
        message:
          res.status === 403 || res.status === 402
            ? `the provider refused this subscription (HTTP ${res.status}${code ? `, ${code}` : ""}); use an API key for it instead`
            : `the provider answered HTTP ${res.status}${code ? ` (${code})` : ""}`,
      };
    }
    if (!stream)
      return yield {
        type: "error",
        code: "bad_response",
        message: "the provider sent an empty response",
      };

    const turn = new ResponseTurn(this.#t.limits, this.#t.newCallId);
    try {
      const { kind, rest } = await sniff(
        guardStream(stream, ctx.touch, this.#t.limits.maxBodyBytes),
        media,
      );
      if (kind === "sse") {
        let first = true;
        for await (const data of readSse(rest, {
          maxLineLength: this.#t.limits.maxLineLength,
          maxEventLength: this.#t.limits.maxLineLength,
        })) {
          if (request.signal?.aborted) break;
          if (data === "[DONE]") break;
          const event = parseChunkJson(data);
          const type = logSafe(isObject(event) ? event.type : null);
          if (first && type) facts.firstEvent = type;
          first = false;
          yield* turn.event(event);
          if (turn.failed || turn.finished) break;
        }
      } else if (kind === "json") {
        facts.firstEvent = "json";
        const events = wholeResponse(
          parseChunkJson(await readStreamText(rest)),
        );
        if (!events)
          return yield {
            type: "error",
            code: "bad_response",
            message: "the provider answered with a body the Hub can't read",
          };
        for (const event of events) {
          yield* turn.event(event);
          if (turn.failed) break;
        }
      } else {
        return yield {
          type: "error",
          code: "bad_response",
          message: "the provider answered with an unexpected content type",
        };
      }
    } catch (e) {
      return yield ctx.failed(e, "the provider stream failed");
    }
    if (turn.failed) return;
    if (request.signal?.aborted)
      return yield { type: "done", reason: "cancelled" };
    yield* turn.end();
  }
}

async function sniff(
  body: AsyncGenerator<Uint8Array>,
  media: string | undefined,
) {
  const head: Uint8Array[] = [];
  const replay = async function* () {
    yield* head;
    yield* body;
  };
  if (media === "text/event-stream")
    return { kind: "sse" as const, rest: replay() };
  const decoder = new TextDecoder();
  let start = "";
  while (start.length < 6 && !start.startsWith("{")) {
    const next = await body.next();
    if (next.done) break;
    head.push(next.value);
    start = (start + decoder.decode(next.value, { stream: true })).trimStart();
  }
  return {
    kind: start.startsWith("{")
      ? ("json" as const)
      : SSE_START.test(start)
        ? ("sse" as const)
        : undefined,
    rest: replay(),
  };
}

function wholeResponse(payload: unknown): unknown[] | null {
  if (!isObject(payload)) return null;
  if (payload.object !== "response" && typeof payload.status !== "string")
    return isObject(payload.error)
      ? [{ type: "error", error: payload.error }]
      : null;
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
    for (const part of item.content)
      if (isObject(part) && part.type === "output_text")
        events.push({ type: "response.output_text.delta", delta: part.text });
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

function requestBody(request: LlmRequest, defaultInstructions?: string): Json {
  const instructions =
    request.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n") ||
    defaultInstructions ||
    "";
  const body: Json = {
    model: request.model,
    input: request.messages.flatMap(toInputItems),
    stream: true,
    store: false,
  };
  let minReasoningActive = false;
  if (request.disableReasoning) {
    const table = fallbackReasoning(
      { kind: "openai-compatible", baseUrl: "https://api.openai.com/v1" },
      request.model,
    );
    const minEffort = table ? clampEffort("none", table) : undefined;
    if (minEffort !== undefined) {
      body.reasoning = { effort: minEffort };
      if (minEffort !== "none") minReasoningActive = true;
    }
  } else if (request.reasoningEffort !== undefined) {
    body.reasoning = { effort: request.reasoningEffort };
    body.include = ["reasoning.encrypted_content"];
  } else {
    body.include = ["reasoning.encrypted_content"];
  }
  if (minReasoningActive) {
    body.include = ["reasoning.encrypted_content"];
  }
  if (
    request.maxTokens !== undefined &&
    Number.isInteger(request.maxTokens) &&
    request.maxTokens > 0
  )
    body.max_output_tokens = minReasoningActive
      ? Math.max(request.maxTokens, 1024)
      : request.maxTokens;
  if (instructions !== "") body.instructions = instructions;
  if (request.tools?.length) {
    body.tools = request.tools.map(toWireTool);
    if (request.toolChoice !== undefined) {
      body.tool_choice = request.toolChoice;
    }
  }
  return body;
}

function toInputItems(m: LlmMessage): Json[] {
  if (m.role === "system") return [];
  if (m.role === "user") {
    const imgs = m.images ?? [];
    const audios = m.audio ?? [];
    return [
      {
        type: "message",
        role: "user",
        content:
          imgs.length === 0 && audios.length === 0
            ? m.content
            : [
                ...(m.content !== ""
                  ? [{ type: "input_text", text: m.content }]
                  : []),
                ...imgs.map((img) => ({
                  type: "input_image",
                  image_url: imageDataUrl(img),
                })),
                ...audios.map((clip) => ({
                  type: "input_audio",
                  audio_url: audioDataUrl(clip),
                })),
              ],
      },
    ];
  }
  if (m.role === "tool")
    return [
      { type: "function_call_output", call_id: m.callId, output: m.content },
    ];
  const reasoningItems =
    m.reasoning &&
    (!m.reasoning.origin || m.reasoning.origin.protocol === "responses")
      ? (m.reasoning.blocks ?? [])
          .filter(
            (b): b is Extract<typeof b, { type: "responses_item" }> =>
              b.type === "responses_item" &&
              (b.item.type !== "reasoning" ||
                (typeof b.item.encrypted_content === "string" &&
                  b.item.encrypted_content.length > 0)),
          )
          .map((b) => b.item)
      : [];
  return [
    ...reasoningItems,
    ...(m.content !== ""
      ? [{ type: "message", role: "assistant", content: m.content }]
      : []),
    ...(m.toolCalls ?? []).map((c) => ({
      type: "function_call",
      call_id: c.callId,
      name: c.name,
      arguments: JSON.stringify(c.args),
    })),
  ];
}

const toWireTool = (tool: LlmToolDef): Json => ({
  type: "function",
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
});

class ResponseTurn extends TurnBase {
  #finish: LlmFinishReason | undefined;
  #usage: UsageInfo | undefined;
  #effort: ReasoningEffort | undefined;
  finished = false;

  *event(payload: unknown): Generator<LlmEvent> {
    if (!isObject(payload))
      return yield* this.fail("an event is not an object", "bad_response");
    switch (payload.type) {
      case "response.created":
      case "response.in_progress": {
        const response = isObject(payload.response)
          ? payload.response
          : undefined;
        this.recordResolvedModel(response?.model ?? payload.model);
        return;
      }
      case "response.output_text.delta": {
        const text = asStr(payload.delta);
        if (text) yield { type: "text", text };
        return;
      }
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const text = asStr(payload.delta);
        if (text) yield { type: "reasoning", text };
        return;
      }
      case "response.output_item.added":
      case "response.output_item.done": {
        if (
          payload.type === "response.output_item.done" &&
          isObject(payload.item) &&
          payload.item.type === "reasoning"
        ) {
          yield {
            type: "reasoning_block",
            block: { type: "responses_item", item: payload.item },
          };
          return;
        }
        const err = this.#item(
          payload.output_index,
          payload.item,
          payload.type === "response.output_item.done",
        );
        if (err) yield* this.fail(err, "too_large");
        return;
      }
      case "response.function_call_arguments.delta": {
        const idx = nonNegInt(payload.output_index);
        const call = idx !== undefined ? this.calls.get(idx) : undefined;
        const delta = asStr(payload.delta);
        if (!call || call.done || delta === undefined) return;
        const err = this.appendArgs(call, delta);
        if (err) yield* this.fail(err, "too_large");
        return;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = isObject(payload.response) ? payload.response : {};
        this.recordResolvedModel(response.model ?? payload.model);
        const usage = isObject(response.usage) ? response.usage : undefined;
        if (usage) {
          const inputTokens = nonNegInt(usage.input_tokens);
          const outputTokens = nonNegInt(usage.output_tokens);
          if (inputTokens !== undefined && outputTokens !== undefined) {
            const inputDetails = isObject(usage.input_tokens_details)
              ? usage.input_tokens_details
              : undefined;
            const outputDetails = isObject(usage.output_tokens_details)
              ? usage.output_tokens_details
              : undefined;
            const cachedInputTokens = nonNegInt(inputDetails?.cached_tokens);
            const reasoningTokens = nonNegInt(outputDetails?.reasoning_tokens);
            const costUsd = nonNegNum(usage.cost);
            this.#usage = {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens !== undefined && cachedInputTokens > 0
                ? { cachedInputTokens }
                : {}),
              ...(reasoningTokens !== undefined && reasoningTokens > 0
                ? { reasoningTokens }
                : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
            };
          }
        }
        const reasoning = isObject(response.reasoning)
          ? ReasoningEffort.safeParse(response.reasoning.effort)
          : undefined;
        if (reasoning?.success) this.#effort = reasoning.data;
        this.finished = true;
        if (payload.type === "response.completed") {
          this.#finish = "stop";
          return;
        }
        const details = isObject(response.incomplete_details)
          ? response.incomplete_details
          : {};
        if (details.reason === "content_filter")
          return yield* this.fail(
            "the provider's content filter stopped the response",
            "refused",
          );
        this.#finish = "length";
        return;
      }
      case "response.failed":
      case "error": {
        const container =
          payload.type === "response.failed" && isObject(payload.response)
            ? payload.response
            : payload;
        const err = isObject(container.error) ? container.error : container;
        return yield* this.emitProviderCodeError(
          safeErrorId(err.code, err.type),
        );
      }
    }
  }

  #item(index: unknown, item: unknown, done: boolean): string | undefined {
    const idx = nonNegInt(index);
    if (idx === undefined || !isObject(item) || item.type !== "function_call")
      return undefined;
    const call = this.getOrCreateCall(idx);
    if (typeof call === "string") return call;
    this.setCallMeta(call, item.call_id, item.name);
    const args = asStr(item.arguments);
    if (done && args !== undefined) {
      call.args = "";
      const err = this.appendArgs(call, args);
      if (err) return err;
    }
    if (done) call.done = true;
    return undefined;
  }

  *end(): Generator<LlmEvent> {
    yield* this.finishTurn(
      this.#finish !== undefined,
      this.#usage
        ? {
            ...this.#usage,
            ...(this.#effort !== undefined && {
              reasoningEffort: this.#effort,
            }),
          }
        : undefined,
      this.#finish ?? "stop",
    );
  }
}
