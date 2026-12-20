/**
 * Device-authenticated LLM proxy (H-18, H-18b, DA-05) serving OpenAI chat-completions,
 * OpenAI Responses, and Anthropic Messages dialects at `/api/llm/v1`.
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
import type { z } from "zod";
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
import {
  type Dialect,
  encodeSseFrame,
  type Frame,
  type MappedRequest,
} from "./frames.ts";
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
export const SERVED_BOT_PREFIX = "bot/";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PER_DEVICE = 4;
const MAX_PER_USER = 8;
const OUTPUT_ALLOWANCE = 32_000;
const METERING_PAUSE_MS = 60_000;
const TIMEOUT_MS = 10 * 60_000;
const SKEW_MS = 5 * 60_000;
const NO_STORE = { "cache-control": "no-store" };

export interface LlmProxyOptions {
  storage: Pick<Storage, "devices" | "users" | "providers" | "audit">;
  usage: UsageRepo;
  resolve: (userId: UserId, ref: ModelRef) => ResolvedProviderModel | null;
  hubKeyId: string;
  isOwner: (userId: UserId) => boolean;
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

interface Call {
  events: AsyncIterable<LlmEvent>;
  signal: AbortSignal;
  timeout: AbortSignal;
  count(e: LlmEvent): boolean;
  usageNow(): Usage;
  status(): string;
  settle(status?: string): void;
  abort(): void;
}

export function createLlmProxy(options: LlmProxyOptions) {
  const { storage, usage, logger } = options;
  const now = options.now ?? Date.now;
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxPerDevice = options.maxPerDevice ?? MAX_PER_DEVICE;
  const maxPerUser = options.maxPerUser ?? MAX_PER_USER;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const inFlight = new Map<string, number>();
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
      c.req.path === `${PROXY_BASE}/messages`
        ? anthropicErrorBody(message, status)
        : errorBody(message, code, type),
      status as 400,
      NO_STORE,
    );
  const unauthorized = (c: Context<HubEnv>) =>
    fail(c, 401, "invalid token", "invalid_api_key", "authentication_error");

  function beginReservation(
    c: Context<HubEnv>,
    caller: Caller,
    rawLength: number,
    detail: Record<string, string>,
  ):
    | {
        refusal: Response;
      }
    | {
        day: string;
        inputEstimate: number;
        allowance: number;
        release: (status: string, inTokens: number, outTokens: number) => void;
      } {
    const { userId, deviceId } = caller;
    if (now() - meteringFailedAt < METERING_PAUSE_MS) {
      return {
        refusal: fail(
          c,
          503,
          "usage can't be recorded right now; try again shortly",
          "unavailable",
          "api_error",
        ),
      };
    }
    const day = dayOf(now());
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
        return {
          refusal: fail(
            c,
            429,
            "today's token budget is spent",
            "insufficient_quota",
            "insufficient_quota",
          ),
        };
      }
      allowance = Math.min(room, OUTPUT_ALLOWANCE);
    }
    if (
      (inFlight.get(deviceId) ?? 0) >= maxPerDevice ||
      (inFlight.get(userId) ?? 0) >= maxPerUser
    ) {
      return {
        refusal: fail(
          c,
          429,
          "too many requests at once",
          "rate_limit_exceeded",
        ),
      };
    }
    const auditId = storage.audit.open({
      userId,
      ts: now(),
      kind: "llm.proxy",
      deviceId,
      detail,
    });
    const hold = budget === null ? 0 : inputEstimate + allowance;
    bump(inFlight, deviceId, 1);
    bump(inFlight, userId, 1);
    bump(reserved, userId, hold);
    return {
      day,
      inputEstimate,
      allowance,
      release(status, inTokens, outTokens) {
        bump(inFlight, deviceId, -1);
        bump(inFlight, userId, -1);
        bump(reserved, userId, -hold);
        try {
          usage.add(userId, deviceId, day, inTokens, outTokens);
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
      },
    };
  }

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

  function refOf(model: string): ModelRef | null {
    const slash = model.indexOf("/");
    if (slash < 0) return null;
    const providerId = ProviderId.safeParse(model.slice(0, slash));
    const name = model.slice(slash + 1);
    return providerId.success && name !== ""
      ? { providerId: providerId.data, model: name }
      : null;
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
    const { userId } = caller;
    const ref = refOf(p.model);
    const provider = ref
      ? storage.providers.getUsable(userId, ref.providerId)
      : null;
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
    const model = options.resolve(userId, ref);
    if (!model) {
      return fail(
        c,
        404,
        "no such model; GET /models lists yours",
        "model_not_found",
      );
    }
    const res = beginReservation(c, caller, p.rawLength, {
      providerId: ref.providerId,
      model: ref.model.slice(0, 200),
    });
    if ("refusal" in res) return res.refusal;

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
      if (status === "ok" && signal.aborted) {
        status = timeout.aborted ? "timeout" : "cancelled";
      }
      res.release(status, input ?? res.inputEstimate, outputSoFar());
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
        logger.warn("a proxied provider request failed", {
          providerId: ref.providerId,
          code: e.code ?? "provider_error",
          message: e.message,
        });
      }
      if (outputSoFar() > res.allowance) {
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
      usageNow: () => usageOf(input ?? res.inputEstimate, outputSoFar()),
      status: () => status,
      settle,
      abort: () => abort.abort(),
    };
    const base = {
      id: `${p.dialect.idPrefix}${crypto.randomUUID().replaceAll("-", "")}`,
      created: Math.floor(now() / 1000),
      model: p.model,
    };
    return p.stream
      ? streamResponse(call, base, p.dialect)
      : bufferedResponse(c, call, base, p.dialect);
  }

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
    if (
      failed === undefined &&
      call.status() === "ok" &&
      call.timeout.aborted
    ) {
      failed = "timeout";
    }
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

  function streamResponse(
    call: Call,
    base: { id: string; created: number; model: string },
    dialect: Dialect,
  ): Response {
    const writer = dialect.writer(base);
    const encoder = new TextEncoder();
    const enqueueAll = (
      ctrl: ReadableStreamDefaultController<Uint8Array>,
      frames: readonly Frame[],
    ) => {
      for (const f of frames) ctrl.enqueue(encodeSseFrame(encoder, f));
    };
    const it = call.events[Symbol.asyncIterator]();
    let started = false;
    let ended = false;
    const end = (ctrl: ReadableStreamDefaultController<Uint8Array>) => {
      if (ended) return;
      ended = true;
      call.settle();
      enqueueAll(ctrl, writer.end(call.usageNow(), call.status()));
      ctrl.close();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (!started) {
          started = true;
          enqueueAll(ctrl, writer.open());
          return;
        }
        try {
          for (;;) {
            const next = await it.next();
            if (next.done) return end(ctrl);
            const e = next.value;
            if (!call.count(e)) {
              enqueueAll(ctrl, writer.budgeted());
              return end(ctrl);
            }
            if (e.type === "error") {
              const code = e.code ?? "provider_error";
              call.settle(code);
              enqueueAll(ctrl, [writer.error("the provider failed", code)]);
              return end(ctrl);
            }
            const frames = writer.event(e);
            if (frames.length > 0) {
              enqueueAll(ctrl, frames);
              return;
            }
          }
        } catch {
          if (call.status() === "ok" && !call.signal.aborted) {
            call.settle("error");
          }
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

  async function parseBody<T>(
    c: Context<HubEnv>,
    schema: z.ZodType<T>,
    map: (req: T) => MappedRequest,
  ): Promise<
    | {
        req: T;
        mapped: Extract<MappedRequest, { ok: true }>;
        rawLength: number;
      }
    | { refusal: Response }
  > {
    const raw = await readBody(c.req.raw);
    if (raw === null) {
      return { refusal: fail(c, 413, "the request is too large", "too_large") };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { refusal: fail(c, 400, "the body must be JSON", "invalid_json") };
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") || "(root)";
      return {
        refusal: fail(
          c,
          400,
          `invalid request at: ${where}`,
          "invalid_request",
        ),
      };
    }
    const mapped = map(parsed.data);
    if (!mapped.ok) {
      return { refusal: fail(c, 400, mapped.error, "invalid_request") };
    }
    return { req: parsed.data, mapped, rawLength: raw.length };
  }

  async function servedChat(
    c: Context<HubEnv>,
    caller: Caller,
    req: ChatRequest,
    messages: readonly LlmMessage[],
    botId: string,
    rawLength: number,
  ): Promise<Response> {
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
    const res = beginReservation(c, caller, rawLength, {
      bot: botId.slice(0, 200),
    });
    if ("refusal" in res) return res.refusal;

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([c.req.raw.signal, timeout]);
    const base = {
      id: `chatcmpl-${crypto.randomUUID().replaceAll("-", "")}`,
      created: Math.floor(now() / 1000),
      model: req.model,
    };
    let status = "ok";
    let input = 0;
    let output = 0;
    let content = "";
    let result: ServedBotResult;
    try {
      result = await bots.run(caller.userId, botId, lastUser.content, signal);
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
      res.release(status, input, output);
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
    const writer = openaiDialect({
      includeUsage: req.stream_options?.include_usage === true,
    }).writer(base);
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const frames = [
          ...writer.open(),
          ...writer.event({ type: "text", text: content }),
          ...writer.event({ type: "done", reason: "stop" }),
          ...writer.end(usageOut, "ok"),
        ];
        for (const f of frames) ctrl.enqueue(encodeSseFrame(encoder, f));
        ctrl.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", ...NO_STORE },
    });
  }

  const authed =
    (
      fn: (c: Context<HubEnv>, caller: Caller) => Promise<Response> | Response,
    ) =>
    async (c: Context<HubEnv>) => {
      const caller = await authenticate(c);
      return caller ? fn(c, caller) : unauthorized(c);
    };

  const routes = (app: HubApp) => {
    app.get(
      `${PROXY_BASE}/models`,
      authed((c, caller) => c.json(listModels(caller.userId), 200, NO_STORE)),
    );
    app.post(
      `${PROXY_BASE}/chat/completions`,
      authed(async (c, caller) => {
        const parsed = await parseBody(c, ChatRequest, toLlm);
        if ("refusal" in parsed) return parsed.refusal;
        const { req, mapped, rawLength } = parsed;
        if (req.model.startsWith(SERVED_BOT_PREFIX)) {
          const botId = req.model.slice(SERVED_BOT_PREFIX.length);
          if (botId !== "") {
            return servedChat(
              c,
              caller,
              req,
              mapped.messages,
              botId,
              rawLength,
            );
          }
        }
        return serveProvider(c, caller, {
          model: req.model,
          messages: mapped.messages,
          tools: mapped.tools,
          stream: req.stream === true,
          rawLength,
          dialect: openaiDialect({
            includeUsage: req.stream_options?.include_usage === true,
          }),
        });
      }),
    );
    app.post(
      `${PROXY_BASE}/responses`,
      authed(async (c, caller) => {
        const parsed = await parseBody(c, ResponsesRequest, responsesToLlm);
        if ("refusal" in parsed) return parsed.refusal;
        return serveProvider(c, caller, {
          model: parsed.req.model,
          messages: parsed.mapped.messages,
          tools: parsed.mapped.tools,
          stream: parsed.req.stream === true,
          rawLength: parsed.rawLength,
          dialect: responsesDialect(),
        });
      }),
    );
    app.post(
      `${PROXY_BASE}/messages`,
      authed(async (c, caller) => {
        const parsed = await parseBody(c, AnthropicRequest, anthropicToLlm);
        if ("refusal" in parsed) return parsed.refusal;
        return serveProvider(c, caller, {
          model: parsed.req.model,
          messages: parsed.mapped.messages,
          tools: parsed.mapped.tools,
          stream: parsed.req.stream === true,
          rawLength: parsed.rawLength,
          dialect: anthropicDialect(),
        });
      }),
    );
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
