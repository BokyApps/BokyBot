// Shared internal wire, HTTP, stream-guard, pinned-egress, and turn helpers.
import { randomUUID } from "node:crypto";
import { isLoopbackHost } from "../config.ts";
import {
  type EgressPolicy,
  egressPolicy,
  type PinnedFetch,
  pinnedFetch,
} from "../net/egress.ts";
import { withAbort } from "../tools/web/fetch.ts";
import { checkRequestAudio } from "./audio.ts";
import { defaultLookup, type Lookup, resolveHost } from "./hosts.ts";
import { base64Image, checkRequestImages, type LlmImage } from "./images.ts";
import { readSse, StreamLimitError } from "./sse.ts";
import type {
  FetchLike,
  LlmErrorCode,
  LlmEvent,
  LlmFinishReason,
  LlmRequest,
  LlmToolCall,
} from "./types.ts";

export type Json = Record<string, unknown>;
export type UsageInfo = Omit<Extract<LlmEvent, { type: "usage" }>, "type">;
export interface WireLimits {
  maxLineLength: number;
  maxBodyBytes: number;
  maxToolCalls: number;
  maxToolArgsLength: number;
}
export const DEFAULT_WIRE_LIMITS: Readonly<WireLimits> = {
  maxLineLength: 2 * 1024 * 1024,
  maxBodyBytes: 32 * 1024 * 1024,
  maxToolCalls: 64,
  maxToolArgsLength: 1024 * 1024,
};
export const DEFAULT_WIRE_IDLE_MS = 120_000;
export const CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const MAX_TOOL_NAME = 128;
export const MAX_ERROR_BODY_BYTES = 16 * 1024;
export const UTF8_DECODER = new TextDecoder();
export const UTF8_LOSSY = new TextDecoder("utf-8", { fatal: false });
export const UTF8_ENCODER = new TextEncoder();
const RATE_LIMIT_RE =
  /rate_limit|overloaded|quota|capacity|resource_exhausted/i;
export const rateLimitedCode = (code: string | undefined): LlmErrorCode =>
  code !== undefined && RATE_LIMIT_RE.test(code)
    ? "rate_limited"
    : "provider_error";

export const defaultFetch: FetchLike = (url, init) => fetch(url, init);
export const defaultCallId = () => `call_${randomUUID().replaceAll("-", "")}`;
export const imageDataUrl = (img: LlmImage) =>
  `data:${img.mediaType};base64,${base64Image(img)}`;
export const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const asStr = (v: unknown) => (typeof v === "string" ? v : undefined);
export const nonNegInt = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
export const nonNegNum = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const errEv = (code: LlmErrorCode, message: string): LlmEvent => ({
  type: "error",
  code,
  message,
});

export class BadChunkError extends Error {}

export function parseChunkJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadChunkError("the provider sent a chunk that is not JSON");
  }
}

export function safeErrorId(...candidates: unknown[]): string | undefined {
  for (const c of candidates)
    if (typeof c === "string" && ERROR_CODE_RE.test(c)) return c;
  return undefined;
}

export const errorCodeOf = (payload: unknown): string | undefined => {
  const root = Array.isArray(payload) ? payload[0] : payload;
  return isObject(root) && isObject(root.error)
    ? safeErrorId(root.error.code, root.error.type, root.error.status)
    : undefined;
};

export function validateBaseUrl(
  baseUrl: string,
  opts: {
    allowHttp: boolean;
    hasKey: boolean;
    ConfigError: new (msg: string) => Error;
  },
): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new opts.ConfigError("baseUrl: not a URL");
  }
  const ok =
    base.protocol === "https:" || (opts.allowHttp && base.protocol === "http:");
  if (!ok)
    throw new opts.ConfigError(
      opts.allowHttp
        ? "baseUrl: must be http or https"
        : "baseUrl: must be https",
    );
  if (base.username !== "" || base.password !== "")
    throw new opts.ConfigError("baseUrl: must not carry credentials");
  if (base.search !== "" || base.hash !== "")
    throw new opts.ConfigError("baseUrl: must not have a query or fragment");
  // Keys travel in plain text only to loopback (e.g. local proxy/Ollama).
  if (
    opts.hasKey &&
    base.protocol === "http:" &&
    !isLoopbackHost(base.hostname)
  )
    throw new opts.ConfigError(
      "baseUrl: an API key is only sent over https, or http to loopback",
    );
  return base;
}

export function initTransport(opts: {
  baseUrl: string;
  path: string;
  allowHttp: boolean;
  hasKey: boolean;
  idleTimeoutMs?: number | undefined;
  limits?: Partial<WireLimits> | undefined;
  fetch?: FetchLike | undefined;
  newCallId?: (() => string) | undefined;
  ConfigError: new (msg: string) => Error;
}) {
  const base = validateBaseUrl(opts.baseUrl, opts);
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_WIRE_IDLE_MS;
  if (!(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0))
    throw new opts.ConfigError("idleTimeoutMs: must be a positive number");
  return {
    base,
    url: `${base.href.replace(/\/+$/, "")}${opts.path}`,
    idleTimeoutMs,
    limits: { ...DEFAULT_WIRE_LIMITS, ...opts.limits },
    fetch: opts.fetch ?? defaultFetch,
    newCallId: opts.newCallId ?? defaultCallId,
  };
}

export async function readStreamText(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of body)
    text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

export async function readCappedBytes(
  body: ReadableStream<Uint8Array> | null,
  max: number,
) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  for (let i = 0, at = 0; i < chunks.length; i++) {
    const c = chunks[i] as Uint8Array;
    merged.set(c, at);
    at += c.byteLength;
  }
  return merged;
}

export const readCappedText = async (res: Response, max: number) =>
  UTF8_DECODER.decode(await readCappedBytes(res.body, max));

export async function* guardStream(
  body: ReadableStream<Uint8Array>,
  touch: () => void,
  max: number,
) {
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

export interface StreamContext {
  signal: AbortSignal;
  touch: () => void;
  failed: (e: unknown, what: string) => LlmEvent;
}

export async function* runWithIdleTimeout(
  request: LlmRequest,
  idleTimeoutMs: number,
  secrets: () => Iterable<string>,
  execute: (ctx: StreamContext) => AsyncGenerator<LlmEvent>,
): AsyncGenerator<LlmEvent> {
  const signal = request.signal;
  if (signal?.aborted) return yield { type: "done", reason: "cancelled" };
  const imageError = checkRequestImages(request.messages);
  if (imageError) return yield { type: "error", message: imageError };
  const audioError = checkRequestAudio(request.messages);
  if (audioError) return yield { type: "error", message: audioError };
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
    }, idleTimeoutMs);
  };
  const failed = (e: unknown, what: string): LlmEvent => {
    if (signal?.aborted) return { type: "done", reason: "cancelled" };
    if (timedOut)
      return errEv(
        "timeout",
        `the provider sent nothing for ${idleTimeoutMs} ms`,
      );
    if (e instanceof StreamLimitError) return errEv("too_large", e.message);
    if (e instanceof BadChunkError) return errEv("bad_response", e.message);
    return errEv("unreachable", what);
  };
  try {
    for await (const ev of execute({
      signal: controller.signal,
      touch,
      failed,
    })) {
      if (ev.type !== "error") {
        yield ev;
        continue;
      }
      let message = ev.message;
      for (const s of secrets())
        if (s) message = message.replaceAll(s, "[redacted]");
      yield { ...ev, message };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}

export async function extractErrorCode(
  body: ReadableStream<Uint8Array> | null,
  touch: () => void,
  fromPayload: (payload: unknown) => string | undefined,
): Promise<string | undefined> {
  if (!body) return undefined;
  try {
    return fromPayload(
      JSON.parse(
        await readStreamText(guardStream(body, touch, MAX_ERROR_BODY_BYTES)),
      ),
    );
  } catch {
    return undefined;
  }
}

export async function* streamSseOrJson(
  request: LlmRequest,
  opts: {
    url: string;
    headers: Record<string, string>;
    body: string;
    fetch: FetchLike;
    idleTimeoutMs: number;
    maxBodyBytes: number;
    maxLineLength: number;
    secrets: () => Iterable<string>;
    statusCode: (status: number) => LlmErrorCode;
    errorCodeFromPayload: (payload: unknown) => string | undefined;
    createTurn: () => {
      failed: boolean;
      onChunk(payload: unknown): Generator<LlmEvent>;
      onWhole(payload: unknown): Generator<LlmEvent>;
      onDoneMarker(): void;
      end(): Generator<LlmEvent>;
    };
  },
): AsyncGenerator<LlmEvent> {
  yield* runWithIdleTimeout(
    request,
    opts.idleTimeoutMs,
    opts.secrets,
    async function* (ctx) {
      ctx.touch();
      let res: Response;
      try {
        res = await opts.fetch(opts.url, {
          method: "POST",
          headers: opts.headers,
          body: opts.body,
          signal: ctx.signal,
          redirect: "error",
        });
      } catch (e) {
        return yield ctx.failed(e, "the request to the provider failed");
      }
      if (!res.ok) {
        const code = await extractErrorCode(
          res.body,
          ctx.touch,
          opts.errorCodeFromPayload,
        );
        return yield errEv(
          opts.statusCode(res.status),
          `the provider answered HTTP ${res.status}${code ? ` (${code})` : ""}`,
        );
      }
      if (!res.body)
        return yield errEv(
          "bad_response",
          "the provider sent an empty response",
        );
      const type = res.headers.get("content-type") ?? "";
      const turn = opts.createTurn();
      const guarded = guardStream(res.body, ctx.touch, opts.maxBodyBytes);
      try {
        if (type.includes("text/event-stream")) {
          const sse = readSse(guarded, {
            maxLineLength: opts.maxLineLength,
            maxEventLength: opts.maxLineLength,
          });
          for await (const data of sse) {
            if (request.signal?.aborted) break;
            if (data === "[DONE]") {
              turn.onDoneMarker();
              break;
            }
            yield* turn.onChunk(parseChunkJson(data));
            if (turn.failed) return;
          }
        } else if (type.includes("json")) {
          yield* turn.onWhole(parseChunkJson(await readStreamText(guarded)));
          if (turn.failed) return;
        } else {
          return yield errEv(
            "bad_response",
            "the provider answered with an unexpected content type",
          );
        }
      } catch (e) {
        return yield ctx.failed(e, "the provider stream failed");
      }
      if (request.signal?.aborted)
        return yield { type: "done", reason: "cancelled" };
      yield* turn.end();
    },
  );
}

export function decodeJwtPayload(jwt: string | undefined): Json | null {
  if (!jwt) return null;
  try {
    const payload = jwt.split(".")[1];
    if (!payload) return null;
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

export interface PendingToolCall {
  id: string | undefined;
  name: string;
  args: string;
  done: boolean;
}

export class TurnBase {
  readonly calls = new Map<number, PendingToolCall>();
  emitted = 0;
  failed = false;
  #flushed = false;

  constructor(
    readonly limits: { maxToolCalls: number; maxToolArgsLength: number },
    readonly newCallId: () => string,
  ) {}

  *fail(message: string, code: LlmErrorCode): Generator<LlmEvent> {
    if (this.failed) return;
    this.failed = true;
    yield errEv(code, message);
  }

  *emitProviderCodeError(code: string | undefined): Generator<LlmEvent> {
    yield* this.fail(
      `the provider reported an error${code ? ` (${code})` : ""}`,
      rateLimitedCode(code),
    );
  }

  getOrCreateCall(index: number): PendingToolCall | string {
    let call = this.calls.get(index);
    if (call) return call;
    if (this.calls.size >= this.limits.maxToolCalls)
      return "the model made more tool calls than allowed in one turn";
    call = { id: undefined, name: "", args: "", done: false };
    this.calls.set(index, call);
    return call;
  }

  setCallMeta(call: PendingToolCall, id: unknown, name: unknown): void {
    const callId = asStr(id);
    if (callId) call.id ??= callId;
    const fn = asStr(name);
    if (fn && call.name === "") call.name = fn;
  }

  appendArgs(call: PendingToolCall, delta: string): string | undefined {
    call.args += delta;
    return call.args.length > this.limits.maxToolArgsLength
      ? "a tool call's arguments exceed the size limit"
      : undefined;
  }

  *flushCalls(): Generator<LlmEvent> {
    if (this.#flushed) return;
    this.#flushed = true;
    const ready: LlmToolCall[] = [];
    for (const [, p] of [...this.calls].sort(([a], [b]) => a - b)) {
      if (p.name === "" || p.name.length > MAX_TOOL_NAME)
        return yield* this.fail(
          "a tool call has no usable name",
          "bad_response",
        );
      let args: unknown;
      try {
        args = p.args.trim() === "" ? {} : JSON.parse(p.args);
      } catch {
        return yield* this.fail(
          "a tool call's arguments are not valid JSON",
          "bad_response",
        );
      }
      if (!isObject(args))
        return yield* this.fail(
          "a tool call's arguments are not a JSON object",
          "bad_response",
        );
      ready.push({
        callId:
          p.id !== undefined && CALL_ID_RE.test(p.id) ? p.id : this.newCallId(),
        name: p.name,
        args,
      });
    }
    if (new Set(ready.map((c) => c.callId)).size !== ready.length)
      return yield* this.fail("two tool calls share an id", "bad_response");
    for (const call of ready) {
      this.emitted++;
      yield { type: "tool_call", ...call };
    }
  }

  *finishTurn(
    endedOk: boolean,
    usage: UsageInfo | undefined,
    reason: LlmFinishReason,
  ): Generator<LlmEvent> {
    if (!endedOk)
      return yield* this.fail(
        "the provider stream ended before the response finished",
        "bad_response",
      );
    yield* this.flushCalls();
    if (this.failed) return;
    if (usage) yield { type: "usage", ...usage };
    yield {
      type: "done",
      reason: reason === "stop" && this.emitted > 0 ? "tool_calls" : reason,
    };
  }
}

export class PinnedGetError extends Error {
  constructor(
    readonly kind:
      | "invalid_url"
      | "blocked"
      | "network"
      | "redirect"
      | "http_error",
    readonly status?: number,
  ) {
    super(kind);
  }
}

/** Resolves DNS and sends a manual-redirect request only to egress-approved IPs. */
export async function pinnedSend(
  url: string,
  init: Omit<Parameters<PinnedFetch>[1], "redirect" | "signal">,
  signal: AbortSignal,
  opts: {
    fetch?: PinnedFetch | undefined;
    lookup?: Lookup | undefined;
    policy?: EgressPolicy | undefined;
  } = {},
): Promise<{ response: Response } | { error: "blocked" | "network" }> {
  let addresses: string[] | null;
  try {
    addresses = await withAbort(
      resolveHost(new URL(url).hostname, opts.lookup ?? defaultLookup),
      signal,
    );
  } catch {
    addresses = null;
  }
  if (!addresses || (opts.policy ?? egressPolicy()).check(addresses) !== "ok")
    return { error: "blocked" };
  try {
    return {
      response: await withAbort(
        (opts.fetch ?? pinnedFetch)(
          url,
          { ...init, redirect: "manual", signal },
          addresses,
        ),
        signal,
      ),
    };
  } catch (e) {
    if (signal.aborted) throw e;
    return { error: "network" };
  }
}

/** Pinned-DNS public GET with manual redirect following (no credentials sent). */
export async function pinnedPublicGet(
  url: string,
  signal: AbortSignal,
  opts: {
    fetch?: PinnedFetch | undefined;
    lookup?: Lookup | undefined;
    allow?: readonly string[];
    allowedHosts?: ReadonlySet<string>;
    allowHttp?: boolean;
    rejectPort?: boolean;
    maxRedirects?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  if (url.length === 0 || url.length > 4000)
    throw new PinnedGetError("invalid_url");
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new PinnedGetError("invalid_url");
  }
  const policy = egressPolicy(opts.allow);
  const maxRedirects = opts.maxRedirects ?? 3;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    signal.throwIfAborted();
    if (
      !(
        target.protocol === "https:" ||
        (opts.allowHttp && target.protocol === "http:")
      ) ||
      target.username !== "" ||
      target.password !== "" ||
      (opts.rejectPort && target.port !== "") ||
      target.href.length > 4000 ||
      (opts.allowedHosts && !opts.allowedHosts.has(target.hostname))
    )
      throw new PinnedGetError("invalid_url");
    const sent = await pinnedSend(
      target.href,
      { method: "GET", headers: opts.headers ?? {} },
      signal,
      {
        fetch: opts.fetch,
        lookup: opts.lookup,
        policy,
      },
    );
    if ("error" in sent) throw new PinnedGetError(sent.error);
    const { response } = sent;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const loc = response.headers.get("location");
      if (!loc || hop === maxRedirects) throw new PinnedGetError("redirect");
      try {
        target = new URL(loc, target);
      } catch {
        throw new PinnedGetError("invalid_url");
      }
      if (opts.allowedHosts && !opts.allowedHosts.has(target.hostname))
        throw new PinnedGetError("redirect");
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new PinnedGetError("http_error", response.status);
    }
    return response;
  }
  throw new PinnedGetError("redirect");
}
