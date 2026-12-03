/**
 * The LLM proxy for nodes (H-18): an OpenAI-compatible endpoint at `/api/llm/v1`, so a
 * program on a device (a coding CLI) can use the models its user has without any key on the
 * device (T2.13). Credentials never leave the Hub.
 *
 *   OPENAI_BASE_URL=https://hub/api/llm/v1  OPENAI_API_KEY=<a token the device made>
 *
 * - **Who:** the token is `bkp1.<deviceId>.<expiresAt>.<sig>`, signed by the device's own key
 *   for this Hub and at most a day ahead (`proxyTokenSigningInput`). It is checked on every
 *   request against the device registry, so a revoked device or a disabled user stops at
 *   once (INV-17). Every failure is the same 401.
 * - **What:** `model` is `<providerId>/<model>` on a provider the device's user may use (their
 *   own or a shared one), resolved exactly as a run of theirs would be. No URL, header or key
 *   from the request reaches a provider (T6.06); the body is parsed, not forwarded.
 * - **How much:** each request is metered per user, device and UTC day, from the provider's
 *   usage or, when it reports none, an estimate; an owner-set daily budget refuses requests
 *   once spent (T5.06). Bodies, concurrency per device and duration are bounded.
 * - **Recorded:** one audit row per request (device, provider and model in its `detail`).
 */
import {
  type DeviceId,
  ErrorCode,
  type ModelRef,
  PROXY_TOKEN_MAX_TTL_MS,
  ProviderId,
  parseProxyToken,
  proxyTokenSigningInput,
  RpcError,
  type UserId,
  verify,
} from "@bokybot/protocol";
import type { Context } from "hono";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import type { ResolvedProviderModel } from "../providers/manage.ts";
import type {
  LlmEvent,
  LlmFinishReason,
  LlmMessage,
  LlmToolCall,
  LlmToolDef,
} from "../providers/types.ts";
import type { Storage } from "../storage/index.ts";
import {
  AnthropicRequest,
  anthropicDialect,
  anthropicErrorBody,
  toLlm as anthropicToLlm,
} from "./anthropic.ts";
import type { Dialect, Frame } from "./frames.ts";
import {
  ChatRequest,
  completion,
  errorBody,
  openaiDialect,
  toLlm,
  type Usage,
  usageOf,
} from "./openai.ts";
import {
  ResponsesRequest,
  responsesDialect,
  toLlm as responsesToLlm,
} from "./responses.ts";
import type { ServedBotResult, ServedBots } from "./served.ts";
import { dayOf, type UsageRepo } from "./usage.ts";

export const PROXY_BASE = "/api/llm/v1";
/** DA-05: a bot the caller may use, addressed as a model: `bot/<botId>`. Not a provider id. */
export const SERVED_BOT_PREFIX = "bot/";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PER_DEVICE = 4;
/** Requests one user may have going at once, across all their devices (review M1). */
const MAX_PER_USER = 8;
/**
 * Output tokens reserved against a budget per request, and the most a budgeted request may
 * produce: the stream is stopped there, since the provider isn't told a limit (review M1).
 */
const OUTPUT_ALLOWANCE = 32_000;
/** After a failed usage write, how long requests are refused: unmetered is unbudgeted (L3). */
const METERING_PAUSE_MS = 60_000;
const TIMEOUT_MS = 10 * 60_000;
/** Clock skew allowed for a token's expiry beyond the longest lifetime. */
const SKEW_MS = 5 * 60_000;

export interface LlmProxyOptions {
  storage: Pick<Storage, "devices" | "users" | "providers" | "audit">;
  usage: UsageRepo;
  /** A model on a provider this user may use (`providers.resolveRef`). */
  resolve: (userId: UserId, ref: ModelRef) => ResolvedProviderModel | null;
  hubKeyId: string;
  isOwner: (userId: UserId) => boolean;
  /**
   * DA-05: lets a device's user call a bot as a model (`bot/<botId>`) and runs it. Absent:
   * only provider models are served.
   */
  bots?: ServedBots;
  logger: Logger;
  now?: () => number;
  maxBodyBytes?: number;
  maxPerDevice?: number;
  maxPerUser?: number;
  timeoutMs?: number;
}

interface Caller {
  userId: UserId;
  deviceId: DeviceId;
}

const NO_STORE = { "cache-control": "no-store" };

export function createLlmProxy(options: LlmProxyOptions) {
  const { storage, usage, logger } = options;
  const now = options.now ?? Date.now;
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxPerDevice = options.maxPerDevice ?? MAX_PER_DEVICE;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const maxPerUser = options.maxPerUser ?? MAX_PER_USER;
  const inFlight = new Map<string, number>();
  /** Tokens set aside for requests still running, per user (review M1). */
  const reserved = new Map<UserId, number>();
  let meteringFailedAt = Number.NEGATIVE_INFINITY;
  const bump = <K>(m: Map<K, number>, k: K, by: number) => {
    const v = (m.get(k) ?? 0) + by;
    if (v > 0) m.set(k, v);
    else m.delete(k);
  };

  const fail = (
    c: Context<HubEnv>,
    status: number,
    message: string,
    code: string,
    type?: string,
  ) =>
    c.json(
      // Claude Code reads Anthropic's error shape, the others OpenAI's (H-18b review).
      c.req.path === `${PROXY_BASE}/messages`
        ? anthropicErrorBody(message, status)
        : errorBody(message, code, type),
      status as 400,
      NO_STORE,
    );
  const unauthorized = (c: Context<HubEnv>) =>
    fail(c, 401, "invalid token", "invalid_api_key", "authentication_error");

  async function authenticate(c: Context<HubEnv>): Promise<Caller | null> {
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer ([^\s]{1,400})$/.exec(header);
    const token = m?.[1] ? parseProxyToken(m[1]) : null;
    if (!token) return null;
    const t = now();
    if (
      token.expiresAt <= t ||
      token.issuedAt > t + SKEW_MS ||
      token.expiresAt <= token.issuedAt ||
      token.expiresAt - token.issuedAt > PROXY_TOKEN_MAX_TTL_MS
    ) {
      return null;
    }
    const deviceId = token.deviceId as DeviceId;
    const record = storage.devices.authRecord(deviceId);
    // Unknown, never paired (no key) or revoked: all alike.
    if (!record?.publicKey || record.revoked) return null;
    const valid = await verify(
      record.publicKey,
      proxyTokenSigningInput({
        hubKeyId: options.hubKeyId,
        deviceId,
        issuedAt: token.issuedAt,
        expiresAt: token.expiresAt,
      }),
      token.sig,
    );
    if (!valid) return null;
    // Re-read: revoked, tokens ended, or the user disabled meanwhile still loses.
    const again = storage.devices.authRecord(deviceId);
    if (!again || again.revoked) return null;
    if (
      again.proxyNotBefore !== null &&
      token.issuedAt < again.proxyNotBefore
    ) {
      return null;
    }
    if (storage.users.get(again.userId)?.disabled !== false) return null;
    return { userId: again.userId, deviceId };
  }

  /** The body as text, or null if it is larger than allowed. */
  async function readBody(req: Request): Promise<string | null> {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > maxBody) return null;
    if (!req.body) return "";
    const reader = req.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(parts));
  }

  /** `<providerId>/<model>`: the provider id is everything before the first slash. */
  function refOf(model: string): ModelRef | null {
    const slash = model.indexOf("/");
    if (slash < 0) return null;
    const providerId = ProviderId.safeParse(model.slice(0, slash));
    const name = model.slice(slash + 1);
    if (!providerId.success || name === "") return null;
    return { providerId: providerId.data, model: name };
  }

  /** The bot id behind a `bot/<id>` model, or null: `bot` is not a provider-id prefix. */
  function servedBotId(model: string): string | null {
    if (!model.startsWith(SERVED_BOT_PREFIX)) return null;
    const id = model.slice(SERVED_BOT_PREFIX.length);
    return id === "" ? null : id;
  }

  function listModels(userId: UserId) {
    const data: object[] = [];
    for (const p of storage.providers.listUsable(userId)) {
      if (p.kind !== "openai-compatible" && p.kind !== "anthropic") continue;
      for (const m of p.models) {
        data.push({
          id: `${p.id}/${m}`,
          object: "model",
          created: 0,
          owned_by: "bokybot",
        });
      }
    }
    // DA-05: the user's own and shared bots, each callable as a model of its own.
    for (const b of options.bots?.list(userId) ?? []) {
      data.push({
        id: `${SERVED_BOT_PREFIX}${b.id}`,
        object: "model",
        created: 0,
        owned_by: "bokybot",
        name: b.name,
      });
    }
    return { object: "list", data };
  }

  /** One provider request's accounting (H-18 review M1): the shared, dialect-neutral part. */
  interface Call {
    events: AsyncIterable<LlmEvent>;
    signal: AbortSignal;
    timeout: AbortSignal;
    /** Counts an event; false once a budgeted request has produced its allowance. */
    count(e: LlmEvent): boolean;
    usageNow(): Usage;
    status(): string;
    settle(status?: string): void;
    abort(): void;
  }

  /**
   * The shared provider path every client API runs through (H-18b): resolve the model,
   * check the budget and the concurrency caps, open the audit row and the reservation, and
   * hand back the event stream plus the accounting closures. A dialect only reads a body
   * and writes an answer, so it cannot skip metering, a cap or the audit.
   */
  async function serveProvider(
    c: Context<HubEnv>,
    caller: Caller,
    p: {
      model: string;
      messages: LlmMessage[];
      tools: LlmToolDef[];
      stream: boolean;
      rawLength: number;
      dialect: Dialect;
    },
  ): Promise<Response> {
    const { userId, deviceId } = caller;
    const ref = refOf(p.model);
    const provider = ref
      ? storage.providers.getUsable(userId, ref.providerId)
      : null;
    // A tested provider knows its models; another user's private provider is just "not found".
    if (
      !ref ||
      !provider ||
      (provider.models.length > 0 && !provider.models.includes(ref.model))
    ) {
      return fail(
        c,
        404,
        "no such model; GET /models lists yours",
        "model_not_found",
      );
    }
    if (now() - meteringFailedAt < METERING_PAUSE_MS) {
      return fail(
        c,
        503,
        "usage can't be recorded right now; try again shortly",
        "unavailable",
        "api_error",
      );
    }
    const day = dayOf(now());
    // Reserve what this request may cost before it starts, so requests running at once
    // can't each see the same room under the budget (review M1).
    const inputEstimate = Math.ceil(p.rawLength / 4);
    const budget = usage.budget(userId);
    let allowance = Number.POSITIVE_INFINITY;
    if (budget !== null) {
      const room =
        budget -
        usage.spent(userId, day) -
        (reserved.get(userId) ?? 0) -
        inputEstimate;
      if (room <= 0) {
        return fail(
          c,
          429,
          "today's token budget is spent",
          "insufficient_quota",
          "insufficient_quota",
        );
      }
      allowance = Math.min(room, OUTPUT_ALLOWANCE);
    }
    if (
      (inFlight.get(deviceId) ?? 0) >= maxPerDevice ||
      (inFlight.get(userId) ?? 0) >= maxPerUser
    ) {
      return fail(c, 429, "too many requests at once", "rate_limit_exceeded");
    }
    const model = options.resolve(userId, ref);
    if (!model) {
      return fail(
        c,
        404,
        "no such model; GET /models lists yours",
        "model_not_found",
      );
    }

    // The audit row first: if it can't be written, nothing is held (review L1).
    const auditId = storage.audit.open({
      userId,
      ts: now(),
      kind: "llm.proxy",
      deviceId,
      detail: { providerId: ref.providerId, model: ref.model.slice(0, 200) },
    });
    const hold = budget === null ? 0 : inputEstimate + allowance;
    bump(inFlight, deviceId, 1);
    bump(inFlight, userId, 1);
    bump(reserved, userId, hold);

    const abort = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([abort.signal, c.req.raw.signal, timeout]);
    const events = model.llm.stream({
      model: model.model,
      messages: p.messages,
      ...(p.tools.length > 0 ? { tools: p.tools } : {}),
      signal,
    });
    let input: number | null = null;
    let output: number | null = null;
    let produced = 0;
    let status = "ok";
    let settled = false;
    const outputSoFar = () => output ?? Math.ceil(produced / 4);
    const settle = (next?: string) => {
      if (settled) return;
      if (next !== undefined) status = next;
      settled = true;
      bump(inFlight, deviceId, -1);
      bump(inFlight, userId, -1);
      bump(reserved, userId, -hold);
      if (status === "ok" && signal.aborted) {
        status = timeout.aborted ? "timeout" : "cancelled";
      }
      try {
        usage.add(userId, deviceId, day, input ?? inputEstimate, outputSoFar());
      } catch (e) {
        // Fail closed: refuse requests until usage can be recorded again (review L3).
        meteringFailedAt = now();
        logger.error("recording proxy usage failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      }
      try {
        storage.audit.close(userId, auditId, { status, closedAt: now() });
      } catch (e) {
        logger.error("closing a proxy audit row failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    };
    const count = (e: LlmEvent): boolean => {
      if (e.type === "usage") {
        input = (input ?? 0) + e.inputTokens;
        output = (output ?? 0) + e.outputTokens;
      } else if (e.type === "text" || e.type === "reasoning") {
        produced += e.text.length;
      } else if (e.type === "tool_call") {
        produced += JSON.stringify(e.args).length + e.name.length;
      } else if (e.type === "error") {
        // The client only hears "the provider failed"; the owner needs the upstream status
        // and code to fix it (review #111 e2e finding 3). Adapter messages are fixed text
        // plus a status and a pattern-checked code, with the key already scrubbed.
        logger.warn("a proxied provider request failed", {
          providerId: ref.providerId,
          code: e.code ?? "provider_error",
          message: e.message,
        });
      }
      if (outputSoFar() > allowance) {
        status = "budget";
        abort.abort();
        return false;
      }
      return true;
    };
    const call: Call = {
      events,
      signal,
      timeout,
      count,
      usageNow: () => usageOf(input ?? inputEstimate, outputSoFar()),
      status: () => status,
      settle,
      abort: () => abort.abort(),
    };
    const id = `${p.dialect.idPrefix}${crypto.randomUUID().replaceAll("-", "")}`;
    const base = { id, created: Math.floor(now() / 1000), model: p.model };
    return p.stream
      ? streamResponse(call, base, p.dialect)
      : bufferedResponse(c, call, base, p.dialect);
  }

  /** Reads the whole answer, then writes it in the dialect's non-streaming shape. */
  async function bufferedResponse(
    c: Context<HubEnv>,
    call: Call,
    base: { id: string; created: number; model: string },
    dialect: Dialect,
  ): Promise<Response> {
    let content = "";
    let reasoning = "";
    const toolCalls: LlmToolCall[] = [];
    let finish: LlmFinishReason = "stop";
    let failed: string | undefined;
    try {
      for await (const e of call.events) {
        if (!call.count(e)) {
          finish = "length";
          break;
        }
        if (e.type === "text") content += e.text;
        else if (e.type === "reasoning") reasoning += e.text;
        else if (e.type === "tool_call") {
          toolCalls.push({ callId: e.callId, name: e.name, args: e.args });
        } else if (e.type === "done") finish = e.reason;
        else if (e.type === "error") {
          failed = e.code ?? "provider_error";
          break;
        }
      }
    } catch {
      failed = "error";
    }
    // Only a call that otherwise succeeded can be said to have timed out: a budget stop is
    // not a 504, even if the timeout fires right after it (H-18b review). A provider error
    // keeps its own code rather than being overwritten by a timeout that also fired.
    if (failed === undefined && call.status() === "ok" && call.timeout.aborted)
      failed = "timeout";
    call.settle(failed);
    if (failed === "timeout") {
      return fail(c, 504, "the provider took too long", "timeout", "api_error");
    }
    if (failed !== undefined && failed !== "budget" && failed !== "cancelled") {
      return fail(
        c,
        502,
        "the provider failed",
        failed === "error" ? "provider_error" : failed,
        "api_error",
      );
    }
    return c.json(
      dialect.complete({
        ...base,
        content,
        reasoning,
        toolCalls,
        finish,
        usage: call.usageNow(),
      }),
      200,
      NO_STORE,
    );
  }

  /**
   * Pulled one event at a time, so a slow reader slows the provider instead of making the
   * Hub buffer its whole answer (H-18 review L4). The dialect decides the frames, so the
   * Responses and Anthropic APIs get their own event names and terminators.
   */
  function streamResponse(
    call: Call,
    base: { id: string; created: number; model: string },
    dialect: Dialect,
  ): Response {
    const writer = dialect.writer(base);
    const encoder = new TextEncoder();
    const encode = (frames: readonly Frame[]) =>
      frames.map((f) => {
        const data =
          typeof f.data === "string" ? f.data : JSON.stringify(f.data);
        return encoder.encode(
          `${f.event ? `event: ${f.event}\n` : ""}data: ${data}\n\n`,
        );
      });
    const it = call.events[Symbol.asyncIterator]();
    let started = false;
    let ended = false;
    const end = (ctrl: ReadableStreamDefaultController<Uint8Array>) => {
      if (ended) return;
      ended = true;
      // Resolve the outcome before the writer runs: a stream cut off by the Hub timeout or a
      // client cancel must not be written as a clean, complete turn (H-18b review). `settle`
      // already works out `timeout`/`cancelled` from the signals, so the writer sees it.
      call.settle();
      for (const frame of encode(writer.end(call.usageNow(), call.status())))
        ctrl.enqueue(frame);
      ctrl.close();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (!started) {
          started = true;
          for (const frame of encode(writer.open())) ctrl.enqueue(frame);
          return;
        }
        try {
          for (;;) {
            const next = await it.next();
            if (next.done) return end(ctrl);
            const e = next.value;
            if (!call.count(e)) {
              for (const frame of encode(writer.budgeted()))
                ctrl.enqueue(frame);
              return end(ctrl);
            }
            if (e.type === "error") {
              const code = e.code ?? "provider_error";
              call.settle(code);
              for (const frame of encode([
                writer.error("the provider failed", code),
              ]))
                ctrl.enqueue(frame);
              return end(ctrl);
            }
            const frames = writer.event(e);
            if (frames.length > 0) {
              for (const frame of encode(frames)) ctrl.enqueue(frame);
              return;
            }
          }
        } catch {
          // Let `settle` name an abort (`timeout`/`cancelled`); anything else is an error.
          if (call.status() === "ok" && !call.signal.aborted)
            call.settle("error");
          end(ctrl);
        }
      },
      cancel() {
        call.abort();
        call.settle();
        void it.return?.();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", ...NO_STORE },
    });
  }

  /** Reads and checks the JSON body, or a refusal Response. */
  async function readJson(
    c: Context<HubEnv>,
  ): Promise<{ json: unknown; raw: string } | { refusal: Response }> {
    const raw = await readBody(c.req.raw);
    if (raw === null) {
      return {
        refusal: fail(c, 413, "the request is too large", "too_large"),
      };
    }
    try {
      return { json: JSON.parse(raw), raw };
    } catch {
      return {
        refusal: fail(c, 400, "the body must be JSON", "invalid_json"),
      };
    }
  }

  async function chat(c: Context<HubEnv>, caller: Caller): Promise<Response> {
    const read = await readJson(c);
    if ("refusal" in read) return read.refusal;
    const parsed = ChatRequest.safeParse(read.json);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") || "(root)";
      return fail(c, 400, `invalid request at: ${where}`, "invalid_request");
    }
    const req = parsed.data;
    const mapped = toLlm(req);
    if (!mapped.ok) return fail(c, 400, mapped.error, "invalid_request");

    // DA-05: a bot is served through the same endpoint, so other apps can call it as a model.
    const botId = servedBotId(req.model);
    if (botId !== null) {
      return servedChat(
        c,
        caller,
        req,
        mapped.messages,
        botId,
        read.raw.length,
      );
    }
    return serveProvider(c, caller, {
      model: req.model,
      messages: mapped.messages,
      tools: mapped.tools,
      stream: req.stream === true,
      rawLength: read.raw.length,
      dialect: openaiDialect({
        includeUsage: req.stream_options?.include_usage === true,
      }),
    });
  }

  /** Codex CLI: the OpenAI Responses API (H-18b). */
  async function responses(
    c: Context<HubEnv>,
    caller: Caller,
  ): Promise<Response> {
    const read = await readJson(c);
    if ("refusal" in read) return read.refusal;
    const parsed = ResponsesRequest.safeParse(read.json);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") || "(root)";
      return fail(c, 400, `invalid request at: ${where}`, "invalid_request");
    }
    const mapped = responsesToLlm(parsed.data);
    if (!mapped.ok) return fail(c, 400, mapped.error, "invalid_request");
    return serveProvider(c, caller, {
      model: parsed.data.model,
      messages: mapped.messages,
      tools: mapped.tools,
      stream: parsed.data.stream === true,
      rawLength: read.raw.length,
      dialect: responsesDialect(),
    });
  }

  /** Claude Code: the Anthropic Messages API (H-18b). */
  async function messages(
    c: Context<HubEnv>,
    caller: Caller,
  ): Promise<Response> {
    const read = await readJson(c);
    if ("refusal" in read) return read.refusal;
    const parsed = AnthropicRequest.safeParse(read.json);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") || "(root)";
      return fail(c, 400, `invalid request at: ${where}`, "invalid_request");
    }
    const mapped = anthropicToLlm(parsed.data);
    if (!mapped.ok) return fail(c, 400, mapped.error, "invalid_request");
    return serveProvider(c, caller, {
      model: parsed.data.model,
      messages: mapped.messages,
      tools: mapped.tools,
      stream: parsed.data.stream === true,
      rawLength: read.raw.length,
      dialect: anthropicDialect(),
    });
  }

  /**
   * DA-05: one request for `bot/<id>` — run the bot as the caller and answer with its final
   * turn. Metered and audited like a provider model, so a served bot can't bypass a budget.
   * Only the last user message is used; the run owns the conversation (see `served.ts`).
   */
  async function servedChat(
    c: Context<HubEnv>,
    caller: Caller,
    req: ChatRequest,
    messages: readonly LlmMessage[],
    botId: string,
    rawLength: number,
  ): Promise<Response> {
    const { userId, deviceId } = caller;
    const bots = options.bots;
    if (!bots) {
      return fail(
        c,
        404,
        "no such model; GET /models lists yours",
        "model_not_found",
      );
    }
    const lastUser = [...messages]
      .reverse()
      .find((m) => m.role === "user" && m.content.trim() !== "");
    if (!lastUser) {
      return fail(
        c,
        400,
        "messages: a user message is required",
        "invalid_request",
      );
    }
    if (now() - meteringFailedAt < METERING_PAUSE_MS) {
      return fail(
        c,
        503,
        "usage can't be recorded right now; try again shortly",
        "unavailable",
        "api_error",
      );
    }
    const day = dayOf(now());
    // Same reservation as a provider request: a served run can't each see the same room.
    const inputEstimate = Math.ceil(rawLength / 4);
    const budget = usage.budget(userId);
    let allowance = Number.POSITIVE_INFINITY;
    if (budget !== null) {
      const room =
        budget -
        usage.spent(userId, day) -
        (reserved.get(userId) ?? 0) -
        inputEstimate;
      if (room <= 0) {
        return fail(
          c,
          429,
          "today's token budget is spent",
          "insufficient_quota",
          "insufficient_quota",
        );
      }
      allowance = Math.min(room, OUTPUT_ALLOWANCE);
    }
    if (
      (inFlight.get(deviceId) ?? 0) >= maxPerDevice ||
      (inFlight.get(userId) ?? 0) >= maxPerUser
    ) {
      return fail(c, 429, "too many requests at once", "rate_limit_exceeded");
    }

    const auditId = storage.audit.open({
      userId,
      ts: now(),
      kind: "llm.proxy",
      deviceId,
      detail: { bot: botId.slice(0, 200) },
    });
    const hold = budget === null ? 0 : inputEstimate + allowance;
    bump(inFlight, deviceId, 1);
    bump(inFlight, userId, 1);
    bump(reserved, userId, hold);

    const abort = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([abort.signal, c.req.raw.signal, timeout]);
    const id = `chatcmpl-${crypto.randomUUID().replaceAll("-", "")}`;
    const base = { id, created: Math.floor(now() / 1000), model: req.model };
    let status = "ok";
    let input = 0;
    let output = 0;
    let content = "";
    let result: ServedBotResult;
    try {
      result = await bots.run(userId, botId, lastUser.content, signal);
      if (result.status === "ok") {
        content = result.content;
        input = result.inputTokens;
        output = result.outputTokens;
      } else if (result.status === "not_found") {
        status = "not_found";
      } else if (result.status === "busy") {
        status = "rate_limited";
      } else {
        status = signal.aborted
          ? timeout.aborted
            ? "timeout"
            : "cancelled"
          : result.code;
      }
    } catch {
      status = "error";
      result = { status: "failed", code: "error" };
    } finally {
      bump(inFlight, deviceId, -1);
      bump(inFlight, userId, -1);
      bump(reserved, userId, -hold);
      try {
        usage.add(userId, deviceId, day, input, output);
      } catch (e) {
        meteringFailedAt = now();
        logger.error("recording proxy usage failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      }
      try {
        storage.audit.close(userId, auditId, { status, closedAt: now() });
      } catch (e) {
        logger.error("closing a proxy audit row failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }

    if (status === "not_found") {
      return fail(
        c,
        404,
        "no such model; GET /models lists yours",
        "model_not_found",
      );
    }
    if (result.status !== "ok") {
      if (status === "timeout") {
        return fail(c, 504, "the bot took too long", "timeout", "api_error");
      }
      if (status === "rate_limited") {
        return fail(
          c,
          429,
          "the bot is busy; try again",
          "rate_limit_exceeded",
        );
      }
      return fail(c, 502, "the bot run failed", "provider_error", "api_error");
    }

    const usageOut = usageOf(input, output);
    if (!req.stream) {
      return c.json(
        completion({
          ...base,
          content,
          reasoning: "",
          toolCalls: [],
          finish: "stop",
          usage: usageOut,
        }),
        200,
        NO_STORE,
      );
    }
    const encoder = new TextEncoder();
    const frame = (data: unknown) =>
      encoder.encode(
        `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
      );
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const chunk = (delta: object, finish: string | null) =>
          frame({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }],
          });
        ctrl.enqueue(chunk({ role: "assistant" }, null));
        ctrl.enqueue(chunk({ content }, null));
        ctrl.enqueue(chunk({}, "stop"));
        if (req.stream_options?.include_usage) {
          ctrl.enqueue(
            frame({
              ...base,
              object: "chat.completion.chunk",
              choices: [],
              usage: usageOut,
            }),
          );
        }
        ctrl.enqueue(frame("[DONE]"));
        ctrl.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", ...NO_STORE },
    });
  }

  const routes = (app: HubApp) => {
    app.get(`${PROXY_BASE}/models`, async (c) => {
      const caller = await authenticate(c);
      if (!caller) return unauthorized(c);
      return c.json(listModels(caller.userId), 200, NO_STORE);
    });
    app.post(`${PROXY_BASE}/chat/completions`, async (c) => {
      const caller = await authenticate(c);
      if (!caller) return unauthorized(c);
      return chat(c, caller);
    });
    // Codex CLI calls this route under the `boky` provider's `base_url` (it ignores
    // `OPENAI_BASE_URL`; see `proxyTarget` in coding-cli.ts, H-18b).
    app.post(`${PROXY_BASE}/responses`, async (c) => {
      const caller = await authenticate(c);
      if (!caller) return unauthorized(c);
      return responses(c, caller);
    });
    // Claude Code appends `/v1/messages` to `ANTHROPIC_BASE_URL`, which the node sets to
    // the proxy root (`/api/llm`), so the route is `${PROXY_BASE}/messages` (H-18b review).
    app.post(`${PROXY_BASE}/messages`, async (c) => {
      const caller = await authenticate(c);
      if (!caller) return unauthorized(c);
      return messages(c, caller);
    });
  };

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  const handler: ConnectionHandler = {
    client: {
      methods: {
        "device.revokeProxyTokens": (conn: ClientConnection, p) => ({
          revoked: storage.devices.revokeProxyTokens(
            conn.identity.userId,
            p.deviceId,
            now(),
          ),
        }),
        "usage.get": (conn: ClientConnection, p) => {
          const me = conn.identity.userId;
          const userId = p.targetUserId ?? me;
          // Another user's usage is the owner's to see; to anyone else it doesn't exist.
          if (userId !== me && !options.isOwner(me)) throw notFound();
          if (userId !== me && !storage.users.get(userId)) throw notFound();
          const since = dayOf(now() - (p.days - 1) * 86_400_000);
          return {
            days: usage.recent(userId, since),
            dailyTokens: usage.budget(userId),
          };
        },
        "usage.setBudget": (conn: ClientConnection, p) => {
          if (!options.isOwner(conn.identity.userId)) {
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the owner sets budgets",
            );
          }
          if (!storage.users.get(p.targetUserId)) throw notFound();
          usage.setBudget(p.targetUserId, p.dailyTokens);
          return { dailyTokens: usage.budget(p.targetUserId) };
        },
      },
    },
  };

  return { routes, handler };
}
