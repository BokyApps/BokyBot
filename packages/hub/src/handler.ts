import type {
  ClientToHub,
  MethodTable,
  NodeToHub,
  RequestDef,
} from "@bokybot/protocol";
import type { z } from "zod";
import type { ClientConnection, NodeConnection } from "./connection.ts";

type LifecycleMethod =
  | "client.hello"
  | "client.auth"
  | "node.hello"
  | "node.auth"
  | "ping";

type ResultInput<D> = D extends { result: infer R extends z.ZodType }
  ? z.input<R>
  : never;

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
  onOpen?(conn: C): void | Promise<void>;
  onClose?(conn: C): void | Promise<void>;
  methods?: MethodHandlers<T, C>;
}

export interface ConnectionHandler {
  client?: PeerHandler<typeof ClientToHub, ClientConnection>;
  node?: PeerHandler<typeof NodeToHub, NodeConnection>;
}

export const defaultHandler: ConnectionHandler = Object.freeze({});

type AnyPeer = PeerHandler<MethodTable, never>;

function composePeers(parts: (AnyPeer | undefined)[]): AnyPeer | undefined {
  const present = parts.filter((p): p is AnyPeer => p !== undefined);
  if (present.length === 0) return undefined;
  const methods: Record<string, unknown> = {};
  const opens: NonNullable<AnyPeer["onOpen"]>[] = [];
  const closes: NonNullable<AnyPeer["onClose"]>[] = [];
  for (const part of present) {
    if (part.onOpen) opens.push(part.onOpen.bind(part));
    if (part.onClose) closes.push(part.onClose.bind(part));
    for (const name of Object.keys(part.methods ?? {})) {
      if (Object.hasOwn(methods, name)) {
        throw new Error(`two handlers claim the method ${name}`);
      }
      methods[name] = (part.methods as Record<string, unknown>)[name];
    }
  }
  return {
    ...(opens.length > 0
      ? {
          onOpen: async (conn) => {
            for (const fn of opens) await fn(conn);
          },
        }
      : {}),
    ...(closes.length > 0
      ? {
          onClose: async (conn) => {
            const failures: unknown[] = [];
            for (const fn of closes) {
              try {
                await fn(conn);
              } catch (err) {
                failures.push(err);
              }
            }
            if (failures.length > 0) throw failures[0];
          },
        }
      : {}),
    methods: methods as NonNullable<AnyPeer["methods"]>,
  };
}

/** Merges handlers; throws if two parts claim the same method. */
export function composeHandlers(
  ...handlers: ConnectionHandler[]
): ConnectionHandler {
  const client = composePeers(
    handlers.map((h) => h.client as AnyPeer | undefined),
  );
  const node = composePeers(handlers.map((h) => h.node as AnyPeer | undefined));
  return {
    ...(client ? { client } : {}),
    ...(node ? { node } : {}),
  } as ConnectionHandler;
}
