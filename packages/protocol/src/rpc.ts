import { z } from "zod";
import { LIMITS } from "./common.ts";

/*
 * JSON-RPC 2.0 envelope and frame codec (P-01).
 *
 * One JSON-RPC message per WebSocket text frame. Batches are not supported. Every frame
 * goes through `decodeFrame` (size, JSON, depth and key checks, then the envelope), and
 * then `parseInbound` (method lookup and params validation) before any handler sees it.
 */

/** Wire protocol version. Bumped only by a `protocol!:` change. */
export const PROTOCOL_VERSION = 0;

export const RpcId = z.union([
  z.string().min(1).max(64),
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
]);
export type RpcId = z.infer<typeof RpcId>;

export const ErrorCode = {
  // JSON-RPC 2.0
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  // BokyBot
  Unauthenticated: -32000,
  Forbidden: -32001,
  NotFound: -32002,
  RateLimited: -32003,
  PayloadTooLarge: -32004,
  CursorExpired: -32005,
  Conflict: -32006,
  UnsupportedVersion: -32007,
  UnknownTool: -32008,
  WrongDevice: -32009,
  /**
   * A sensitive change (providers, pairing) from a session that hasn't proved who it is
   * recently (H-10 step-up). Re-authenticate over HTTP (`/api/auth/reauth`), then retry.
   */
  ReauthRequired: -32010,
  PermissionDenied: -32011,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const RpcErrorBody = z.object({
  code: z.number().int(),
  message: z.string().max(1000),
  data: z.unknown().optional(),
});
export type RpcErrorBody = z.infer<typeof RpcErrorBody>;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
  toBody(): RpcErrorBody {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

const jsonrpc = z.literal("2.0");
const MethodName = z.string().min(1).max(64);

const RequestEnvelope = z.object({
  jsonrpc,
  id: RpcId,
  method: MethodName,
  params: z.unknown().optional(),
});
const NotificationEnvelope = z.object({
  jsonrpc,
  method: MethodName,
  params: z.unknown().optional(),
});
const SuccessEnvelope = z.object({ jsonrpc, id: RpcId, result: z.unknown() });
const ErrorEnvelope = z.object({
  jsonrpc,
  id: z.union([RpcId, z.null()]),
  error: RpcErrorBody,
});

export type DecodedFrame =
  | { kind: "request"; id: RpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "result"; id: RpcId; result: unknown }
  | { kind: "error"; id: RpcId | null; error: RpcErrorBody }
  /** The frame was rejected. Reply with `error` (to `id` if known) and consider closing. */
  | { kind: "invalid"; id: RpcId | null; error: RpcError };

const encoder = new TextEncoder();

/** True if `s` is over the frame limit in UTF-8. Only encodes when it can't tell from the length. */
export function exceedsFrameLimit(
  s: string,
  maxBytes: number = LIMITS.frameBytes,
): boolean {
  // A UTF-8 encoding takes between 1 and 3 bytes per UTF-16 code unit.
  if (s.length > maxBytes) return true;
  if (s.length * 3 <= maxBytes) return false;
  return encoder.encode(s).length > maxBytes;
}

/**
 * Walks a parsed JSON value without recursion. Rejects values nested deeper than
 * `LIMITS.jsonDepth` and any object with a `__proto__` key (a prototype-pollution
 * vector once the value is spread or merged).
 */
export function checkJsonShape(value: unknown): string | null {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop() as [unknown, number];
    if (v === null || typeof v !== "object") continue;
    if (depth > LIMITS.jsonDepth)
      return `nesting deeper than ${LIMITS.jsonDepth}`;
    if (Array.isArray(v)) {
      for (const item of v) stack.push([item, depth + 1]);
    } else {
      for (const key of Object.keys(v)) {
        if (key === "__proto__") return "forbidden key __proto__";
        stack.push([(v as Record<string, unknown>)[key], depth + 1]);
      }
    }
  }
  return null;
}

function invalid(
  id: RpcId | null,
  code: number,
  message: string,
): DecodedFrame {
  return { kind: "invalid", id, error: new RpcError(code, message) };
}

/**
 * Decodes one WebSocket frame. Never throws. Pass `LIMITS.preAuthFrameBytes` as
 * `maxBytes` until the connection has authenticated.
 */
export function decodeFrame(
  raw: string | ArrayBuffer | Uint8Array,
  maxBytes: number = LIMITS.frameBytes,
): DecodedFrame {
  let text: string;
  if (typeof raw === "string") {
    if (exceedsFrameLimit(raw, maxBytes)) {
      return invalid(null, ErrorCode.PayloadTooLarge, "frame too large");
    }
    text = raw;
  } else {
    if (raw.byteLength > maxBytes) {
      return invalid(null, ErrorCode.PayloadTooLarge, "frame too large");
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      return invalid(null, ErrorCode.ParseError, "frame is not valid UTF-8");
    }
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid(null, ErrorCode.ParseError, "frame is not valid JSON");
  }

  if (Array.isArray(value)) {
    return invalid(null, ErrorCode.InvalidRequest, "batches are not supported");
  }
  if (value === null || typeof value !== "object") {
    return invalid(
      null,
      ErrorCode.InvalidRequest,
      "frame must be a JSON object",
    );
  }

  // Best-effort id so a rejection can still be correlated by the sender.
  const maybeId = RpcId.safeParse((value as { id?: unknown }).id);
  const id = maybeId.success ? maybeId.data : null;

  const shapeError = checkJsonShape(value);
  if (shapeError) return invalid(id, ErrorCode.InvalidRequest, shapeError);

  const has = (k: string) => Object.hasOwn(value, k);

  if (has("method")) {
    if (has("id")) {
      const r = RequestEnvelope.safeParse(value);
      if (!r.success)
        return invalid(id, ErrorCode.InvalidRequest, "malformed request");
      return {
        kind: "request",
        id: r.data.id,
        method: r.data.method,
        params: r.data.params,
      };
    }
    const n = NotificationEnvelope.safeParse(value);
    if (!n.success)
      return invalid(null, ErrorCode.InvalidRequest, "malformed notification");
    return {
      kind: "notification",
      method: n.data.method,
      params: n.data.params,
    };
  }
  if (has("result") && !has("error")) {
    const r = SuccessEnvelope.safeParse(value);
    if (!r.success)
      return invalid(id, ErrorCode.InvalidRequest, "malformed response");
    return { kind: "result", id: r.data.id, result: r.data.result };
  }
  if (has("error") && !has("result")) {
    const r = ErrorEnvelope.safeParse(value);
    if (!r.success)
      return invalid(id, ErrorCode.InvalidRequest, "malformed error response");
    return { kind: "error", id: r.data.id, error: r.data.error };
  }
  return invalid(id, ErrorCode.InvalidRequest, "not a JSON-RPC 2.0 message");
}

// ── Method tables ───────────────────────────────────────────────────────────────

export type RequestDef = {
  kind: "request";
  params: z.ZodType;
  result: z.ZodType;
};
export type NotificationDef = { kind: "notification"; params: z.ZodType };
export type MethodDef = RequestDef | NotificationDef;
export type MethodTable = Record<string, MethodDef>;

export const request = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
) => ({ kind: "request", params, result }) as const;
export const notification = <P extends z.ZodType>(params: P) =>
  ({ kind: "notification", params }) as const;

export type RequestMethods<T extends MethodTable> = {
  [M in keyof T]: T[M] extends RequestDef ? M : never;
}[keyof T] &
  string;
export type NotificationMethods<T extends MethodTable> = {
  [M in keyof T]: T[M] extends NotificationDef ? M : never;
}[keyof T] &
  string;

/** Params after validation (defaults applied). */
export type ParamsOf<T extends MethodTable, M extends keyof T> = z.output<
  T[M]["params"]
>;
/** Params as a sender writes them (defaults optional). */
export type ParamsIn<T extends MethodTable, M extends keyof T> = z.input<
  T[M]["params"]
>;
export type ResultOf<
  T extends MethodTable,
  M extends RequestMethods<T>,
> = T[M] extends RequestDef ? z.output<T[M]["result"]> : never;
export type ResultIn<
  T extends MethodTable,
  M extends RequestMethods<T>,
> = T[M] extends RequestDef ? z.input<T[M]["result"]> : never;

/** A validated inbound call, narrowed by `method`. */
export type Inbound<T extends MethodTable> = {
  [M in keyof T & string]: T[M] extends RequestDef
    ? {
        kind: "request";
        id: RpcId;
        method: M;
        params: z.output<T[M]["params"]>;
      }
    : { kind: "notification"; method: M; params: z.output<T[M]["params"]> };
}[keyof T & string];

export type InboundResult<T extends MethodTable> =
  | { ok: true; msg: Inbound<T> }
  /** `id` is null for notifications: never reply to those, just drop (and maybe close). */
  | { ok: false; id: RpcId | null; error: RpcError };

function issueSummary(error: z.ZodError): { path: string; message: string }[] {
  // Paths and messages only, never the offending input: it may hold a secret.
  return error.issues.slice(0, 10).map((i) => ({
    path: i.path.map(String).join("."),
    message: i.message,
  }));
}

/**
 * Validates a decoded request or notification against the receiver's method table.
 * Unknown methods, the wrong call kind and bad params are all rejected.
 */
export function parseInbound<T extends MethodTable>(
  table: T,
  frame: Extract<DecodedFrame, { kind: "request" | "notification" }>,
): InboundResult<T> {
  const id = frame.kind === "request" ? frame.id : null;
  const def = Object.hasOwn(table, frame.method)
    ? table[frame.method]
    : undefined;
  if (!def) {
    return {
      ok: false,
      id,
      error: new RpcError(ErrorCode.MethodNotFound, "method not found"),
    };
  }
  if (def.kind !== frame.kind) {
    return {
      ok: false,
      id,
      error: new RpcError(
        ErrorCode.InvalidRequest,
        `${frame.method} must be sent as a ${def.kind}`,
      ),
    };
  }
  const params = def.params.safeParse(frame.params ?? {});
  if (!params.success) {
    return {
      ok: false,
      id,
      error: new RpcError(
        ErrorCode.InvalidParams,
        "invalid params",
        issueSummary(params.error),
      ),
    };
  }
  const msg =
    frame.kind === "request"
      ? {
          kind: "request",
          id: frame.id,
          method: frame.method,
          params: params.data,
        }
      : { kind: "notification", method: frame.method, params: params.data };
  return { ok: true, msg: msg as Inbound<T> };
}

/** Validates the result of a request we sent, given the method we sent. */
export function parseResult<T extends MethodTable, M extends RequestMethods<T>>(
  table: T,
  method: M,
  result: unknown,
): { ok: true; result: ResultOf<T, M> } | { ok: false; error: RpcError } {
  const def = table[method] as RequestDef;
  const r = def.result.safeParse(result);
  if (r.success) return { ok: true, result: r.data as ResultOf<T, M> };
  return {
    ok: false,
    error: new RpcError(
      ErrorCode.InvalidParams,
      "invalid result",
      issueSummary(r.error),
    ),
  };
}

// ── Encoding ────────────────────────────────────────────────────────────────────

function serialize(message: object): string {
  const text = JSON.stringify(message);
  if (exceedsFrameLimit(text)) {
    throw new RpcError(ErrorCode.PayloadTooLarge, "outbound frame too large");
  }
  return text;
}

/** Encodes a request. Throws if params don't match the schema (a sender bug). */
export function encodeRequest<
  T extends MethodTable,
  M extends RequestMethods<T>,
>(table: T, method: M, id: RpcId, params: ParamsIn<T, M>): string {
  const def = table[method] as RequestDef;
  return serialize({
    jsonrpc: "2.0",
    id,
    method,
    params: def.params.parse(params),
  });
}

export function encodeNotification<
  T extends MethodTable,
  M extends NotificationMethods<T>,
>(table: T, method: M, params: ParamsIn<T, M>): string {
  const def = table[method] as NotificationDef;
  return serialize({
    jsonrpc: "2.0",
    method,
    params: def.params.parse(params),
  });
}

export function encodeResult<
  T extends MethodTable,
  M extends RequestMethods<T>,
>(table: T, method: M, id: RpcId, result: ResultIn<T, M>): string {
  const def = table[method] as RequestDef;
  return serialize({ jsonrpc: "2.0", id, result: def.result.parse(result) });
}

export function encodeError(
  id: RpcId | null,
  error: RpcError | RpcErrorBody,
): string {
  const body = error instanceof RpcError ? error.toBody() : error;
  return serialize({ jsonrpc: "2.0", id, error: body });
}
