/**
 * Forging and replaying protocol messages.
 *
 * - `wellFormed.*` builds frames with the protocol's own `encode*` functions: exactly what an
 *   honest peer would send, so a refusal can only be about *who* sent it or *when*.
 * - `forged.*` builds envelopes by hand, skipping every schema check, for what the codec would
 *   refuse to produce (extra fields, another user's ids, the wrong direction's methods).
 * - `MALFORMED` is a corpus of frames that must never get past `decodeFrame`, each with the error
 *   code the receiver must answer.
 * - `mutate`, `retarget` change a captured frame; `captured` and `replay` move a legitimate
 *   exchange onto another connection, another identity, or after its connection closed.
 */
import {
  type DeviceId,
  ErrorCode,
  encodeError,
  encodeNotification,
  encodeRequest,
  encodeResult,
  LIMITS,
  type MethodTable,
  type NotificationMethods,
  type ParamsIn,
  type RequestMethods,
  type ResultIn,
  RpcError,
  type RpcId,
  type UserId,
} from "@bokybot/protocol";
import type { RawPeer } from "./peer.ts";

export const wellFormed = {
  request: <T extends MethodTable, M extends RequestMethods<T>>(
    table: T,
    method: M,
    id: RpcId,
    params: ParamsIn<T, M>,
  ) => encodeRequest(table, method, id, params),
  notification: <T extends MethodTable, M extends NotificationMethods<T>>(
    table: T,
    method: M,
    params: ParamsIn<T, M>,
  ) => encodeNotification(table, method, params),
  result: <T extends MethodTable, M extends RequestMethods<T>>(
    table: T,
    method: M,
    id: RpcId,
    result: ResultIn<T, M>,
  ) => encodeResult(table, method, id, result),
  error: (id: RpcId | null, code: number, message: string) =>
    encodeError(id, new RpcError(code, message)),
};

/** Hand-built envelopes. Nothing is validated: that is the point. */
export const forged = {
  request: (method: string, params: unknown, id: RpcId = 1) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  notification: (method: string, params: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", method, params }),
  result: (id: RpcId, result: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", id, result }),
  error: (id: RpcId | null, code: number, message: string, data?: unknown) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    }),
};

/** `depth` nested arrays around `leaf`, as JSON text (no recursion, so any depth is cheap). */
export function nested(depth: number, leaf = "0"): string {
  return `${"[".repeat(depth)}${leaf}${"]".repeat(depth)}`;
}

/**
 * A request for `method` whose serialized size is exactly `bytes` (UTF-8), padded inside a
 * `pad` param so the envelope stays well-formed. Use `LIMITS.preAuthFrameBytes + 1` for "just
 * over the pre-auth cap".
 */
export function frameOfSize(
  bytes: number,
  method = "ping",
  id: RpcId = 1,
): string {
  const empty = JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    params: { pad: "" },
  });
  const need = bytes - Buffer.byteLength(empty);
  if (need < 0) throw new Error(`a ${method} frame can't be ${bytes} bytes`);
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    params: { pad: "x".repeat(need) },
  });
}

export interface MalformedFrame {
  name: string;
  /** Text frame, or binary bytes. */
  data: string | Uint8Array;
  /** The error code the receiver must answer with. */
  code: number;
  /** The id the error must carry (null when the frame has none the receiver could trust). */
  id: RpcId | null;
}

/**
 * Frames no receiver may accept, at any stage, each answered with an error (it is a request or
 * unparseable, never a notification) and counted as a strike. All are under the pre-auth size
 * cap so they test parsing, not size.
 */
export const MALFORMED: readonly MalformedFrame[] = [
  { name: "not JSON", data: "{nope", code: ErrorCode.ParseError, id: null },
  { name: "empty frame", data: "", code: ErrorCode.ParseError, id: null },
  {
    name: "a JSON scalar",
    data: "42",
    code: ErrorCode.InvalidRequest,
    id: null,
  },
  {
    name: "a batch",
    data: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "ping", params: {} },
    ]),
    code: ErrorCode.InvalidRequest,
    id: null,
  },
  {
    name: "the wrong jsonrpc version",
    data: JSON.stringify({ jsonrpc: "1.0", id: 7, method: "ping" }),
    code: ErrorCode.InvalidRequest,
    id: 7,
  },
  {
    name: "a __proto__ key",
    data: '{"jsonrpc":"2.0","id":8,"method":"ping","params":{"__proto__":{"polluted":true}}}',
    code: ErrorCode.InvalidRequest,
    id: 8,
  },
  {
    name: `nesting past ${LIMITS.jsonDepth}`,
    data: `{"jsonrpc":"2.0","id":9,"method":"ping","params":{"x":${nested(LIMITS.jsonDepth + 1)}}}`,
    code: ErrorCode.InvalidRequest,
    id: 9,
  },
  {
    name: "an over-long id",
    data: JSON.stringify({
      jsonrpc: "2.0",
      id: "i".repeat(65),
      method: "ping",
    }),
    code: ErrorCode.InvalidRequest,
    id: null,
  },
  {
    name: "a negative id",
    data: JSON.stringify({ jsonrpc: "2.0", id: -1, method: "ping" }),
    code: ErrorCode.InvalidRequest,
    id: null,
  },
  {
    name: "positional params",
    data: JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "ping",
      params: [],
    }),
    code: ErrorCode.InvalidParams,
    id: 10,
  },
  {
    name: "a binary frame",
    data: new TextEncoder().encode(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
    ),
    code: ErrorCode.ParseError,
    id: null,
  },
];

/** Sends a `MalformedFrame` on `peer`. */
export function sendMalformed(peer: RawPeer, m: MalformedFrame): void {
  if (typeof m.data === "string") peer.send(m.data);
  else peer.sendBinary(m.data);
}

type Path = string | readonly (string | number)[];

/**
 * A copy of `frame` (JSON text) with the value at `path` replaced (`"params.callId"` or
 * `["params", "args", 0]`). Intermediate objects are created. `undefined` deletes the field.
 * The result is not re-validated.
 */
export function mutate(frame: string, path: Path, value: unknown): string {
  const keys = typeof path === "string" ? path.split(".") : [...path];
  const root = JSON.parse(frame) as Record<string | number, unknown>;
  let node = root;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    if (next === null || typeof next !== "object") node[key] = {};
    node = node[key] as Record<string | number, unknown>;
  }
  const last = keys.at(-1);
  if (last === undefined) throw new Error("empty path");
  if (value === undefined) delete node[last];
  else node[last] = value;
  return JSON.stringify(root);
}

/** The value at `path` of a JSON frame, or `undefined`. */
export function fieldOf(frame: string, path: Path): unknown {
  const keys = typeof path === "string" ? path.split(".") : [...path];
  let node: unknown = JSON.parse(frame);
  for (const key of keys) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string | number, unknown>)[key];
  }
  return node;
}

/**
 * A copy of `frame` with every occurrence of each id replaced: what "the same message, aimed at
 * another user's device" looks like. Works on string values anywhere in the frame.
 */
export function retarget(
  frame: string,
  swaps: Readonly<Record<string, UserId | DeviceId | string>>,
): string {
  return JSON.stringify(JSON.parse(frame), (_key, value: unknown) =>
    typeof value === "string" && Object.hasOwn(swaps, value)
      ? swaps[value]
      : value,
  );
}

/** The frames `peer` sent whose method is `method` (requests and notifications), oldest first. */
export function captured(peer: RawPeer, method: string): string[] {
  return peer.sent.filter((text) => {
    try {
      return (JSON.parse(text) as { method?: unknown }).method === method;
    } catch {
      return false;
    }
  });
}

/**
 * Sends `frames` on `onto`, in order: a captured exchange replayed on another connection (or the
 * same one, or one opened after the original closed). Returns the request ids, so their responses
 * can be awaited. Optionally rewrites each frame on the way (new ids, retargeted params).
 */
export function replay(
  frames: readonly string[],
  onto: RawPeer,
  rewrite: (frame: string) => string = (f) => f,
): RpcId[] {
  const ids: RpcId[] = [];
  for (const frame of frames) {
    const out = rewrite(frame);
    onto.send(out);
    const id = fieldOf(out, "id");
    if (typeof id === "string" || typeof id === "number") ids.push(id);
  }
  return ids;
}
