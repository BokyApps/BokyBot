import type {
  ClientToHub,
  MethodTable,
  NodeToHub,
  RequestDef,
} from "@bokybot/protocol";
import type { z } from "zod";
import type { ClientConnection, NodeConnection } from "./connection.ts";

/**
 * Where the rest of the Hub plugs into the connection layer.
 *
 * The server owns the wire: framing, limits, `*.hello`, `*.auth`, `ping`, strikes and
 * timeouts. Once a connection has authenticated, every other method it sends is handed to
 * the `ConnectionHandler`, already validated against the protocol schema and bound to the
 * identity the connection authenticated as. Handlers never see raw frames and never take
 * a user or device id from params.
 *
 * Who plugs in what:
 * - H-03 (event log): `client.onOpen/onClose` to track subscribers, `client.methods["client.subscribe"]`.
 * - H-05 (agent loop): `client.methods["chat.send" | "run.cancel" | "approval.respond"]`.
 * - H-06 (node registry and router): `node.onOpen/onClose` to register devices, `node.methods["tool.result" | "tool.progress"]`,
 *   and `NodeConnection.request("tool.call" | "tool.cancel", ...)` to send work.
 *
 * Combine several with `composeHandlers`.
 */

/** Methods the server answers itself. A handler can't intercept them. */
type LifecycleMethod =
  | "client.hello"
  | "client.auth"
  | "node.hello"
  | "node.auth"
  | "ping";

type ResultInput<D> = D extends { result: infer R extends z.ZodType }
  ? z.input<R>
  : never;

/**
 * One function per method the peer may send. A request handler returns the result (checked
 * against the protocol schema before it goes out) or throws an `RpcError` to answer with
 * that error. Any other throw becomes a generic `Internal` error: the message is logged,
 * never sent. A notification handler's return value and errors are only logged.
 *
 * Requests from one connection run concurrently, in arrival order of their start.
 */
export type MethodHandlers<T extends MethodTable, C> = {
  [M in keyof T & string as M extends LifecycleMethod
    ? never
    : M]?: T[M] extends RequestDef
    ? (
        conn: C,
        params: z.output<T[M]["params"]>,
      ) => ResultInput<T[M]> | Promise<ResultInput<T[M]>>
    : (conn: C, params: z.output<T[M]["params"]>) => void | Promise<void>;
};

export interface PeerHandler<T extends MethodTable, C> {
  /**
   * The peer has proven who it is (`conn.identity`) and said hello (`conn.hello`). Runs
   * before the `*.auth` reply is sent. Throw to refuse the connection (the peer gets an
   * `Internal` error and is closed).
   */
  onOpen?(conn: C): void | Promise<void>;
  /**
   * The connection is gone, for any reason. Called once for every connection whose
   * `onOpen` was called, including one that threw. Errors are logged and swallowed.
   */
  onClose?(conn: C): void | Promise<void>;
  methods?: MethodHandlers<T, C>;
}

export interface ConnectionHandler {
  client?: PeerHandler<typeof ClientToHub, ClientConnection>;
  node?: PeerHandler<typeof NodeToHub, NodeConnection>;
}

/**
 * The handler used until real ones are plugged in. It implements nothing, so every request
 * after auth is answered `MethodNotFound: not implemented` and notifications are dropped.
 * Lifecycle (hello, auth, ping) still works.
 */
export const defaultHandler: ConnectionHandler = Object.freeze({});

type AnyPeer = PeerHandler<MethodTable, never>;

function composePeers(parts: (AnyPeer | undefined)[]): AnyPeer | undefined {
  const present = parts.filter((p): p is AnyPeer => p !== undefined);
  if (present.length === 0) return undefined;
  const methods: Record<string, unknown> = {};
  for (const part of present) {
    for (const name of Object.keys(part.methods ?? {})) {
      if (Object.hasOwn(methods, name)) {
        throw new Error(`two handlers claim the method ${name}`);
      }
      methods[name] = (part.methods as Record<string, unknown>)[name];
    }
  }
  return {
    onOpen: async (conn) => {
      for (const part of present) await part.onOpen?.(conn);
    },
    onClose: async (conn) => {
      // Every part gets to clean up, even if an earlier one failed.
      const failures: unknown[] = [];
      for (const part of present) {
        try {
          await part.onClose?.(conn);
        } catch (err) {
          failures.push(err);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
    methods: methods as NonNullable<AnyPeer["methods"]>,
  };
}

/**
 * Merges handlers: `onOpen` and `onClose` of every part run in order, and each method
 * belongs to exactly one part. Two parts claiming the same method is a wiring bug and
 * throws immediately.
 */
export function composeHandlers(
  ...handlers: ConnectionHandler[]
): ConnectionHandler {
  const client = composePeers(
    handlers.map((h) => h.client as AnyPeer | undefined),
  );
  const node = composePeers(handlers.map((h) => h.node as AnyPeer | undefined));
  // Cast: each part was type-checked against its own role by `ConnectionHandler`.
  return {
    ...(client ? { client } : {}),
    ...(node ? { node } : {}),
  } as ConnectionHandler;
}
