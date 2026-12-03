/**
 * A `ConnectionHandler` that records everything that got past the Hub's connection layer, then
 * hands it to an inner handler (or answers exactly as the Hub would without one).
 *
 * This is the "no side effect" probe: an attack the connection layer refused must never show up
 * in `spy.calls` or `spy.opened`. Because the spy registers every method of both tables, it can
 * see a call the inner handler doesn't implement; it then answers `MethodNotFound: not
 * implemented`, byte for byte what `defaultHandler` produces, so wrapping changes nothing on the
 * wire.
 */
import type {
  ClientConnection,
  ConnectionHandler,
  ConnectionRole,
  Identity,
  NodeConnection,
} from "@bokybot/hub";
import {
  ClientToHub,
  type DeviceId,
  ErrorCode,
  type MethodTable,
  NodeToHub,
  RpcError,
} from "@bokybot/protocol";

/** The Hub answers these itself; a handler never sees them (handler.ts). */
const LIFECYCLE = new Set([
  "client.hello",
  "client.auth",
  "node.hello",
  "node.auth",
  "ping",
]);

export interface SpyCall {
  role: ConnectionRole;
  /** The Hub's connection id. */
  conn: number;
  identity: Identity;
  method: string;
  kind: "request" | "notification";
  /** The params as the handler got them (after schema parsing), copied. */
  params: unknown;
}

export interface SpyOpen {
  role: ConnectionRole;
  conn: number;
  identity: Identity;
  /** What the peer said in its hello, after parsing (untrusted). */
  hello: unknown;
}

export interface HandlerSpy {
  /** Pass this to the Hub. */
  readonly handler: ConnectionHandler;
  readonly opened: SpyOpen[];
  readonly closed: { role: ConnectionRole; conn: number }[];
  readonly calls: SpyCall[];
  /** Live node connections by the device id they authenticated as (the latest per device). */
  readonly nodes: Map<DeviceId, NodeConnection>;
  /** Live client connections. */
  readonly clients: Set<ClientConnection>;
}

type Conn = ClientConnection | NodeConnection;
type Fn = (conn: Conn, params: unknown) => unknown;
type Peer = {
  onOpen?(conn: Conn): unknown;
  onClose?(conn: Conn): unknown;
  methods?: Record<string, Fn | undefined>;
};

export function spyHandler(inner: ConnectionHandler = {}): HandlerSpy {
  const spy: Omit<HandlerSpy, "handler"> = {
    opened: [],
    closed: [],
    calls: [],
    nodes: new Map(),
    clients: new Set(),
  };

  const wrap = (role: ConnectionRole, table: MethodTable): Peer => {
    const peer = (role === "client" ? inner.client : inner.node) as
      | Peer
      | undefined;
    const methods: Record<string, Fn> = {};
    for (const [method, def] of Object.entries(table)) {
      if (LIFECYCLE.has(method)) continue;
      const impl =
        peer?.methods && Object.hasOwn(peer.methods, method)
          ? peer.methods[method]
          : undefined;
      methods[method] = (conn, params) => {
        spy.calls.push({
          role,
          conn: conn.id,
          identity: conn.identity,
          method,
          kind: def.kind,
          params: structuredClone(params),
        });
        if (impl) return impl(conn, params);
        if (def.kind === "request") {
          throw new RpcError(ErrorCode.MethodNotFound, "not implemented");
        }
        return undefined;
      };
    }
    return {
      async onOpen(conn) {
        spy.opened.push({
          role,
          conn: conn.id,
          identity: conn.identity,
          hello: structuredClone(conn.hello),
        });
        if (role === "node") {
          const node = conn as NodeConnection;
          spy.nodes.set(node.identity.deviceId, node);
        } else {
          spy.clients.add(conn as ClientConnection);
        }
        await peer?.onOpen?.(conn);
      },
      async onClose(conn) {
        spy.closed.push({ role, conn: conn.id });
        if (role === "node") {
          const node = conn as NodeConnection;
          if (spy.nodes.get(node.identity.deviceId) === node) {
            spy.nodes.delete(node.identity.deviceId);
          }
        } else {
          spy.clients.delete(conn as ClientConnection);
        }
        await peer?.onClose?.(conn);
      },
      methods,
    };
  };

  // Cast: each peer is built from its own role's table above.
  const handler = {
    client: wrap("client", ClientToHub),
    node: wrap("node", NodeToHub),
  } as unknown as ConnectionHandler;
  return { ...spy, handler };
}
