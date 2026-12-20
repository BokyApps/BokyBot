/**
 * A Hub with a real event stream and two seeded users, for stream tests and the
 * `tests/security` suites. Not imported by production code.
 */
import { ClientToHub, type Event, type User } from "@bokybot/protocol";
import type { Authenticator } from "../../src/auth.ts";
import type { ConnectionHandler } from "../../src/handler.ts";
import { composeHandlers } from "../../src/handler.ts";
import type { Storage } from "../../src/storage/repos.ts";
import {
  createEventStream,
  type EventStream,
} from "../../src/stream/event-stream.ts";
import { memoryStorage, seedTenant, type Tenant } from "../storage/testing.ts";
import { captureLogs, startTestHub, TestSocket } from "../testing.ts";

export interface StreamHub {
  storage: Storage;
  stream: EventStream;
  alice: Tenant;
  bob: Tenant;
  /** `ws://…/ws/client` */
  clientUrl: string;
  logs: string[];
  /** A client authenticated as `who`, hello (with `features`, if any) and auth done. */
  client(who: "alice" | "bob", features?: string[]): Promise<TestSocket>;
  stop(): Promise<void>;
}

export const STREAM_TOKENS = {
  alice: "stream-test-token-alice-0123456789",
  bob: "stream-test-token-bob-0123456789ab",
} as const;

/** Maps fixed tokens to users. Clients only: no node may authenticate. */
export function usersAuthenticator(users: Record<string, User>): Authenticator {
  return {
    async authenticate(role, token) {
      if (role !== "client" || !Object.hasOwn(users, token)) return null;
      const user = users[token] as User;
      return { role: "client", userId: user.id, user };
    },
  };
}

export async function startStreamHub(
  options: { replayPageSize?: number; handler?: ConnectionHandler } = {},
): Promise<StreamHub> {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const { lines, logger } = captureLogs();
  const stream = createEventStream({
    storage,
    logger,
    ...(options.replayPageSize
      ? { replayPageSize: options.replayPageSize }
      : {}),
  });
  const hub = await startTestHub(
    {},
    {
      logger,
      authenticator: usersAuthenticator({
        [STREAM_TOKENS.alice]: alice.user,
        [STREAM_TOKENS.bob]: bob.user,
      }),
      handler: options.handler
        ? composeHandlers(stream.handler, options.handler)
        : stream.handler,
    },
  );
  const clientUrl = `ws://127.0.0.1:${hub.port}/ws/client`;
  const sockets: TestSocket[] = [];
  return {
    storage,
    stream,
    alice,
    bob,
    clientUrl,
    logs: lines,
    async client(who, features) {
      const { socket, auth } = await TestSocket.client(
        clientUrl,
        STREAM_TOKENS[who],
        undefined,
        features,
      );
      if (!("result" in auth)) throw new Error(`auth failed for ${who}`);
      sockets.push(socket);
      return socket;
    },
    async stop() {
      for (const s of sockets) s.close();
      await hub.stop();
      storage.close();
    },
  };
}

/** Subscribes from `cursor` and returns the response (`{ result }` or `{ error }`). */
export function subscribe(
  socket: TestSocket,
  cursor: number,
  includeTraces?: "all" | "live" | "none",
) {
  return socket.call(ClientToHub, "client.subscribe", {
    cursor,
    ...(includeTraces !== undefined ? { includeTraces } : {}),
  });
}

/** The next `n` events the socket receives, skipping anything that isn't an event. */
export async function nextEvents(
  socket: TestSocket,
  n: number,
  timeoutMs = 2000,
): Promise<Event[]> {
  const out: Event[] = [];
  const deadline = Date.now() + timeoutMs;
  while (out.length < n) {
    const frame = await socket.next(Math.max(1, deadline - Date.now()));
    if (frame.kind === "notification" && frame.method === "event") {
      out.push(frame.params as Event);
    }
  }
  return out;
}

/** Every event that arrives within `ms` (the socket must already be subscribed). */
export async function drainEvents(
  socket: TestSocket,
  ms = 150,
): Promise<Event[]> {
  const out: Event[] = [];
  const deadline = Date.now() + ms;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return out;
    let frame: Awaited<ReturnType<TestSocket["next"]>>;
    try {
      frame = await socket.next(left);
    } catch {
      return out;
    }
    if (frame.kind === "notification" && frame.method === "event") {
      out.push(frame.params as Event);
    }
  }
}
