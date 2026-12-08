import { describe, expect, test } from "bun:test";
import {
  ErrorCode,
  type Event,
  newId,
  RpcError,
  type Run,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { ClientConnection } from "../connection.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import type { PushOutcome, PushRequest } from "./sender.ts";
import { createPushSender } from "./sender.ts";
import { createPush } from "./service.ts";

const ENDPOINT = "https://push.example/sub/abc";
const KEYS = {
  p256dh:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

function setup(maxFailures?: number) {
  const storage = memoryStorage(() => T0);
  const owner = seedTenant(storage, "Sarel", "owner");
  const other = seedTenant(storage, "Anna");
  for (const t of [owner, other]) {
    storage.runs.update(t.user.id, t.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    // A run is news only when it wrote an answer (review 90 #3): seed the final message.
    storage.messages.create(t.user.id, {
      id: newId("message"),
      conversationId: t.conversation.id,
      role: "assistant",
      text: "the answer",
      final: true,
      runId: t.run.id,
      createdAt: T0 + 2,
    });
  }
  // A subscription is bound to a session row (INV-17): `list` fails closed on one whose
  // session is gone. Seed the digests the tests subscribe with.
  const addSession = (digest: string, userId: string) =>
    storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, NULL)",
      )
      .run(digest, userId, T0, T0, T0 + 1_000_000);
  addSession("s1", owner.user.id);
  addSession("session-digest", owner.user.id);
  const { logger } = captureLogs();
  const sends: PushRequest[] = [];
  let outcome: PushOutcome = "sent";
  const push = createPush({
    db: storage.db,
    vapidPublicKey: "B".repeat(87),
    send: async (request) => {
      sends.push(request);
      return outcome;
    },
    logger,
    now: () => T0,
    ...(maxFailures === undefined ? {} : { maxFailures }),
  });
  const conn = (userId: UserId, session: string | undefined) =>
    ({
      identity: { userId, ...(session ? { session } : {}) },
    }) as unknown as ClientConnection;
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (push.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: UserId, session: string | undefined, params: unknown) =>
    methods["push.subscribe"]?.(conn(userId, session), params);
  const runEvent = (run: Run, seq = 1): Event =>
    ({ seq, ts: T0, type: "run.finished", data: { run } }) as unknown as Event;
  const approvalEvent = (seq = 1): Event =>
    ({
      seq,
      ts: T0,
      type: "approval.requested",
      data: { approval: owner.approval },
    }) as unknown as Event;
  const subscriptionCount = (): number =>
    (
      storage.db
        .query("SELECT count(*) AS n FROM push_subscriptions")
        .get() as { n: number }
    ).n;
  return {
    storage,
    owner,
    other,
    push,
    sends,
    methods,
    conn,
    call,
    runEvent,
    approvalEvent,
    subscriptionCount,
    setOutcome: (o: PushOutcome) => {
      outcome = o;
    },
  };
}

describe("push subscriptions", () => {
  test("push.config returns the Hub's VAPID public key", () => {
    const { methods } = setup();
    expect(methods["push.config"]?.({} as ClientConnection, {})).toEqual({
      publicKey: "B".repeat(87),
    });
  });

  test("a subscription is scoped to the user and the session, and unsubscribing removes it", () => {
    const { call, methods, owner, subscriptionCount } = setup();
    const result = call(owner.user.id, "session-digest", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    expect(result.subscriptionId).toMatch(/^psh_[A-Za-z0-9]{6,64}$/);
    expect(subscriptionCount()).toBe(1);
    expect(
      methods["push.unsubscribe"]?.(
        { identity: { userId: owner.user.id } } as unknown as ClientConnection,
        { endpoint: ENDPOINT },
      ),
    ).toEqual({ removed: true });
    expect(subscriptionCount()).toBe(0);
  });

  test("re-subscribing the same endpoint replaces the keys instead of duplicating", () => {
    const { call, owner, subscriptionCount } = setup();
    const first = call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    const again = call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: { ...KEYS, p256dh: "A".repeat(87) },
    });
    expect(again.subscriptionId).toBe(first.subscriptionId);
    expect(subscriptionCount()).toBe(1);
  });
});

describe("which events wake a user", () => {
  test("a finished run wakes its user with normal urgency", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.urgency).toBe("normal");
    expect(sends[0]?.topic).toBe("run");
  });

  test("an approval needed wakes the decider with high urgency", async () => {
    const { call, owner, push, sends, approvalEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [approvalEvent()]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.urgency).toBe("high");
    expect(sends[0]?.topic).toBe("approval");
  });

  test("a routine result wakes as its own kind", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [
      runEvent({ ...owner.run, trigger: "routine" }),
    ]);
    await push.close();
    expect(sends[0]?.topic).toBe("routine");
  });

  test("a burst of the same kind collapses to one wake-up", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [
      runEvent(owner.run, 1),
      runEvent(owner.run, 2),
    ]);
    await push.close();
    expect(sends).toHaveLength(1);
  });

  test("nothing is sent without a subscription", async () => {
    const { owner, push, sends, runEvent } = setup();
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("an ordinary event is not news and wakes nobody", async () => {
    const { call, owner, push, sends } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "message.created",
        data: { message: owner.message },
      } as unknown as Event,
    ]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("the Hub's 'could not start' notice wakes the user", async () => {
    const { call, owner, push, sends } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // When a handoff hop can't start, the Hub posts this final assistant message with no
    // runId; it is the only news the user gets, so it must wake them (review 90 #4).
    push.notify(owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "message.created",
        data: {
          message: {
            ...owner.message,
            id: newId("message"),
            role: "assistant",
            text: "The next bot in this handoff could not start.",
            final: true,
          },
        },
      } as unknown as Event,
    ]);
    await push.close();
    expect(sends.map((s) => s.topic)).toEqual(["run"]);
  });
});

const payloadOf = (
  request: PushRequest | undefined,
): Record<string, unknown> | null =>
  request?.payload
    ? (JSON.parse(new TextDecoder().decode(request.payload)) as Record<
        string,
        unknown
      >)
    : null;

describe("preview subscriptions (AA-03)", () => {
  test("a finished run's preview is the v1 JSON with the bot's name and its answer", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(payloadOf(sends[0])).toEqual({
      v: 1,
      kind: "message",
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      botName: owner.bot.name,
      title: owner.bot.name,
      body: "the answer",
      at: T0,
    });
  });

  test("a routine result is its own kind and carries the result text", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    push.notify(owner.user.id, [
      runEvent({ ...owner.run, trigger: "routine" }),
    ]);
    await push.close();
    expect(payloadOf(sends[0])?.kind).toBe("routine");
    expect(payloadOf(sends[0])?.body).toBe("the answer");
  });

  test("an approval names the tool and device and never the arguments", async () => {
    const { call, owner, push, sends, approvalEvent } = setup();
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    push.notify(owner.user.id, [approvalEvent()]);
    await push.close();
    const payload = payloadOf(sends[0]);
    expect(payload?.kind).toBe("approval");
    expect(payload?.body).toBe(
      `${owner.approval.tool} on ${owner.device.name}`,
    );
    expect(payload?.conversationId).toBe(owner.conversation.id);
    expect(payload?.botId).toBe(owner.bot.id);
    expect(payload?.title).toBe(owner.bot.name);
    expect(JSON.stringify(payload)).not.toContain("hello.txt");
  });

  test("a background task approval preview routes conversationId, botId, and botName to the target bot chat", async () => {
    const { call, owner, push, sends, storage } = setup();
    const helperBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Helper",
      avatar: "preset:worker",
      instructions: "",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const helperMain = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: helperBot.id,
      title: helperBot.name,
      createdAt: T0,
      updatedAt: T0,
      kind: "main",
    });
    const taskConv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: helperBot.id,
      title: "Background audit",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    const tasks = (await import("../projects/repo.ts")).tasksRepo(storage.db);
    const taskWithSource = tasks.insert({
      id: newId("task"),
      userId: owner.user.id,
      botId: helperBot.id,
      conversationId: taskConv.id,
      sourceConversationId: owner.conversation.id,
      title: "Background audit",
      prompt: "Run",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    push.notify(owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "approval.requested",
        data: {
          approval: {
            ...owner.approval,
            conversationId: taskWithSource.conversationId,
          },
        },
      } as Event,
    ]);
    await push.close();
    const routedToSource = payloadOf(sends[0]);
    expect(routedToSource?.conversationId).toBe(owner.conversation.id);
    expect(routedToSource?.botId).toBe(owner.bot.id);
    expect(routedToSource?.botName).toBe(owner.bot.name);

    // Without sourceConversationId (or after source is archived), routes to assigned bot's main chat.
    const taskConv2 = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: helperBot.id,
      title: "Helper task 2",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    tasks.insert({
      id: newId("task"),
      userId: owner.user.id,
      botId: helperBot.id,
      conversationId: taskConv2.id,
      title: "Helper task 2",
      prompt: "Run",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });
    push.notify(owner.user.id, [
      {
        seq: 2,
        ts: T0 + 1,
        type: "approval.requested",
        data: {
          approval: {
            ...owner.approval,
            id: newId("approval"),
            conversationId: taskConv2.id,
          },
        },
      } as Event,
    ]);
    await push.close();
    const routedToMain = payloadOf(sends[1]);
    expect(routedToMain?.conversationId).toBe(helperMain.id);
    expect(routedToMain?.botId).toBe(helperBot.id);
    expect(routedToMain?.botName).toBe(helperBot.name);
  });

  test("a content-free subscription's request is unchanged: no payload", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.payload).toBeUndefined();
  });

  test("mixed subscriptions for one user each get their own content mode", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    const quiet = "https://push.example/sub/quiet";
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    call(owner.user.id, "s1", { endpoint: quiet, keys: KEYS });
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends.map((s) => s.endpoint)).toEqual([ENDPOINT, quiet]);
    expect(payloadOf(sends[0])?.kind).toBe("message");
    expect(sends[1]?.payload).toBeUndefined();
  });

  test("re-subscribing the same endpoint switches its content mode", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    // A re-subscribe without `content` is the default "none".
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(payloadOf(sends[0])).toBeNull();
    // And back on.
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    push.notify(owner.user.id, [runEvent(owner.run, 2)]);
    await push.close();
    expect(payloadOf(sends[1])?.kind).toBe("message");
  });

  test("the newest event of a collapsed topic supplies the preview", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "preview",
    });
    const second = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      startedAt: T0 + 3,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: owner.conversation.id,
      role: "assistant",
      text: "the second answer",
      final: true,
      runId: second.id,
      createdAt: T0 + 4,
    });
    storage.runs.update(owner.user.id, second.id, {
      status: "succeeded",
      finishedAt: T0 + 5,
    });
    const ended = storage.runs.get(owner.user.id, second.id);
    if (!ended) throw new Error("run vanished");
    push.notify(owner.user.id, [runEvent(owner.run, 1), runEvent(ended, 2)]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(payloadOf(sends[0])?.body).toBe("the second answer");
  });
});

describe("failing subscriptions", () => {
  test("a 404 deletes the subscription so it is never retried", async () => {
    const {
      call,
      owner,
      push,
      sends,
      runEvent,
      subscriptionCount,
      setOutcome,
    } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    setOutcome("gone");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(subscriptionCount()).toBe(0);
    // The next event has nowhere to go.
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(1);
  });

  test("failures back a subscription off after the cap", async () => {
    const { call, owner, push, sends, runEvent, setOutcome } = setup(2);
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    setOutcome("failed");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(2);
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(2);
  });

  test("a revoked session stops being woken", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    push.removeSessions(["s1"]);
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("disabling a user forgets every subscription they had", () => {
    const { call, owner, push, subscriptionCount } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    expect(subscriptionCount()).toBe(1);
    push.removeUser(owner.user.id);
    expect(subscriptionCount()).toBe(0);
  });
});

describe("push subscription abuse cases (H-31 review)", () => {
  test("push.subscribe without a session is refused", () => {
    const { call, owner } = setup();
    let err: unknown;
    try {
      call(owner.user.id, undefined, { endpoint: ENDPOINT, keys: KEYS });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.Forbidden);
  });

  test("a user cannot exceed the cap, but may refresh an endpoint they already have", () => {
    const { call, owner } = setup();
    for (let i = 0; i < 10; i++) {
      call(owner.user.id, "s1", {
        endpoint: `https://push.example/sub/${i}`,
        keys: KEYS,
      });
    }
    let err: unknown;
    try {
      call(owner.user.id, "s1", {
        endpoint: "https://push.example/sub/extra",
        keys: KEYS,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.Conflict);
    // Refreshing one of the ten replaces its keys, not adds a row.
    expect(
      call(owner.user.id, "s1", {
        endpoint: "https://push.example/sub/0",
        keys: KEYS,
      }).subscriptionId,
    ).toBeTruthy();
  });

  test("an expired session is not woken and its orphaned subscription is dropped", async () => {
    const { call, owner, push, sends, runEvent, subscriptionCount, storage } =
      setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // `sessionUser` deletes an expired row without `onRevoke`; `list` must still fail closed.
    storage.db
      .query("UPDATE sessions SET expires_at = ? WHERE digest = 's1'")
      .run(T0 - 1);
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(0);
    expect(subscriptionCount()).toBe(0);
  });

  test("a blocked endpoint is deleted rather than retried", async () => {
    const {
      call,
      owner,
      push,
      sends,
      runEvent,
      subscriptionCount,
      setOutcome,
    } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    setOutcome("blocked");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    expect(sends).toHaveLength(1);
    expect(subscriptionCount()).toBe(0);
  });

  test("a DNS lookup failure keeps the subscription and counts one failure", async () => {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Sarel", "owner");
    storage.runs.update(owner.user.id, owner.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: owner.conversation.id,
      role: "assistant",
      text: "the answer",
      final: true,
      runId: owner.run.id,
      createdAt: T0 + 2,
    });
    storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('s1', ?, 0, 0, ?, NULL)",
      )
      .run(owner.user.id, T0 + 1_000_000);
    const { logger } = captureLogs();
    const push = createPush({
      db: storage.db,
      vapidPublicKey: "B".repeat(87),
      // A real sender whose resolver throws: the outcome must be a counted failure, not a
      // delete, or a DNS blip silently wipes every subscription (H-31 review).
      send: createPushSender({
        authorization: () => "vapid t=stub, k=stub",
        subject: "mailto:admin@localhost",
        lookup: async () => {
          throw new Error("EAI_AGAIN");
        },
        now: () => T0,
      }),
      logger,
      now: () => T0,
    });
    push.handler.client.methods?.["push.subscribe"]?.(
      {
        identity: { userId: owner.user.id, session: "s1" },
      } as unknown as ClientConnection,
      { endpoint: ENDPOINT, keys: KEYS },
    );
    push.notify(owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "run.finished",
        data: {
          run: { ...owner.run, status: "succeeded", finishedAt: T0 + 1 },
        },
      } as unknown as Event,
    ]);
    await push.close();
    const row = storage.db
      .query("SELECT failures FROM push_subscriptions")
      .get() as { failures: number } | null;
    expect(row?.failures).toBe(1);
  });

  test("dead rows don't count against the subscription cap", () => {
    const { call, owner, subscriptionCount, storage } = setup();
    for (let i = 0; i < 10; i++) {
      call(owner.user.id, "s1", {
        endpoint: `https://push.example/sub/${i}`,
        keys: KEYS,
      });
    }
    // Every row is at the failure cap: none will ever be tried again, so a fresh endpoint
    // must not be refused because of them (H-31 review).
    storage.db.query("UPDATE push_subscriptions SET failures = 999").run();
    expect(
      call(owner.user.id, "s1", {
        endpoint: "https://push.example/sub/new",
        keys: KEYS,
      }).subscriptionId,
    ).toBeTruthy();
    expect(subscriptionCount()).toBe(1);
  });

  test("orphaned rows don't count against the subscription cap", () => {
    const { call, owner, storage } = setup();
    for (let i = 0; i < 10; i++) {
      call(owner.user.id, "s1", {
        endpoint: `https://push.example/sub/${i}`,
        keys: KEYS,
      });
    }
    storage.db.query("DELETE FROM sessions WHERE digest = 's1'").run();
    expect(
      call(owner.user.id, "s1", {
        endpoint: "https://push.example/sub/new",
        keys: KEYS,
      }).subscriptionId,
    ).toBeTruthy();
  });

  test("re-registering the same keys keeps the failure back-off", async () => {
    const { call, owner, push, runEvent, setOutcome, storage } = setup(2);
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    setOutcome("failed");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();
    const failures = () =>
      (
        storage.db.query("SELECT failures FROM push_subscriptions").get() as {
          failures: number;
        }
      ).failures;
    expect(failures()).toBe(1);
    // The same keys are the same subscription: the strikes stay.
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    expect(failures()).toBe(1);
    // New keys are a fresh subscription: the back-off resets.
    call(owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: { ...KEYS, p256dh: "A".repeat(87) },
    });
    expect(failures()).toBe(0);
  });

  test("an approval queues ahead of a run result in the same commit", async () => {
    const { call, owner, push, sends, runEvent, approvalEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // The run event comes first, but the approval is high-urgency and must go first.
    push.notify(owner.user.id, [runEvent(owner.run), approvalEvent()]);
    await push.close();
    expect(sends.map((s) => s.topic)).toEqual(["approval", "run"]);
  });

  test("a delegated sub-run does not wake the user", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // A delegated helper writes no answer of its own: its report goes to the parent run.
    push.notify(owner.user.id, [
      runEvent({
        ...owner.run,
        id: newId("run"),
        status: "succeeded",
        trigger: "delegation",
      }),
    ]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("a run that handed the conversation off does not wake the user", async () => {
    const { call, owner, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // H-51: the run that hands off ends succeeded with no answer of its own; only the run
    // that answers is news, so the user is not woken before the answer exists (review 90 #3).
    push.notify(owner.user.id, [
      runEvent({
        ...owner.run,
        id: newId("run"),
        status: "succeeded",
        trigger: "user",
      }),
    ]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("a handoff run's answer wakes the user", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    const child = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      trigger: "delegation",
      parentRunId: owner.run.id,
      startedAt: T0 + 3,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: owner.conversation.id,
      role: "assistant",
      text: "the peer's answer",
      final: true,
      runId: child.id,
      createdAt: T0 + 4,
    });
    storage.runs.update(owner.user.id, child.id, {
      status: "succeeded",
      finishedAt: T0 + 5,
    });
    const ended = storage.runs.get(owner.user.id, child.id);
    if (!ended) throw new Error("child run vanished");
    push.notify(owner.user.id, [runEvent(ended)]);
    await push.close();
    // The peer's run is the one carrying the user's answer, so it wakes (review 90 #3).
    expect(sends.map((s) => s.topic)).toEqual(["run"]);
  });

  test("a failed handoff run wakes the user, so a dead chain is not silent", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    // setup() finished `owner.run`, so it is a parent that has already ended: the child is a
    // handoff hop, not an H-41 helper. It fails with no answer; the user must still learn the
    // chain died (review 90 #3).
    const hop = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      trigger: "delegation",
      parentRunId: owner.run.id,
      startedAt: T0 + 3,
    });
    storage.runs.update(owner.user.id, hop.id, {
      status: "failed",
      finishedAt: T0 + 4,
    });
    const ended = storage.runs.get(owner.user.id, hop.id);
    if (!ended) throw new Error("hop run vanished");
    push.notify(owner.user.id, [runEvent(ended)]);
    await push.close();
    expect(sends.map((s) => s.topic)).toEqual(["run"]);
  });

  test("a failed H-41 helper stays quiet while its parent is still running", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    const parent = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      startedAt: T0 + 3,
    });
    const helper = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      trigger: "delegation",
      parentRunId: parent.id,
      startedAt: T0 + 4,
    });
    storage.runs.update(owner.user.id, helper.id, {
      status: "failed",
      finishedAt: T0 + 5,
    });
    const ended = storage.runs.get(owner.user.id, helper.id);
    if (!ended) throw new Error("helper run vanished");
    push.notify(owner.user.id, [runEvent(ended)]);
    await push.close();
    // The parent is still running and waiting for the report, so this is not the user's news.
    expect(sends).toHaveLength(0);
  });

  test("a cancelled H-41 parent's helper does not wake the user a second time", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    const parent = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      startedAt: T0 + 3,
    });
    const helper = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      trigger: "delegation",
      parentRunId: parent.id,
      startedAt: T0 + 4,
    });
    // The user cancels: the parent ends first, then its helper, in separate commits. Only the
    // parent's cancellation is the user's news — the helper's parent was cancelled, not a
    // successful handoff, so it must not wake them again (review 90 #6).
    storage.runs.update(owner.user.id, parent.id, {
      status: "cancelled",
      finishedAt: T0 + 5,
    });
    storage.runs.update(owner.user.id, helper.id, {
      status: "cancelled",
      finishedAt: T0 + 6,
    });
    const endedParent = storage.runs.get(owner.user.id, parent.id);
    const endedHelper = storage.runs.get(owner.user.id, helper.id);
    if (!endedParent || !endedHelper) throw new Error("runs vanished");
    push.notify(owner.user.id, [runEvent(endedParent)]);
    push.notify(owner.user.id, [runEvent(endedHelper, 2)]);
    await push.close();
    expect(sends.map((s) => s.topic)).toEqual(["run"]);
  });

  test("an answer in another conversation does not count as this run's answer", async () => {
    const { call, owner, storage, push, sends, runEvent } = setup();
    call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    const elsewhere = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: owner.bot.id,
      title: "elsewhere",
      createdAt: T0 + 1,
      updatedAt: T0 + 1,
    });
    const run = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      startedAt: T0 + 3,
    });
    storage.runs.update(owner.user.id, run.id, {
      status: "succeeded",
      finishedAt: T0 + 4,
    });
    // A stray final assistant message carrying this run's id but sitting in another
    // conversation must not make the run look answered (review 90 #6): the query is scoped
    // to the run's own conversation, so a succeeded run with no answer there stays quiet.
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: elsewhere.id,
      role: "assistant",
      text: "not this run's answer",
      final: true,
      runId: run.id,
      createdAt: T0 + 5,
    });
    const ended = storage.runs.get(owner.user.id, run.id);
    if (!ended) throw new Error("run vanished");
    push.notify(owner.user.id, [runEvent(ended)]);
    await push.close();
    expect(sends).toHaveLength(0);
  });

  test("no more than four sends run at once", async () => {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Sarel", "owner");
    storage.runs.update(owner.user.id, owner.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: owner.conversation.id,
      role: "assistant",
      text: "the answer",
      final: true,
      runId: owner.run.id,
      createdAt: T0 + 2,
    });
    storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('s1', ?, 0, 0, ?, NULL)",
      )
      .run(owner.user.id, T0 + 1_000_000);
    const { logger } = captureLogs();
    let inFlight = 0;
    let peak = 0;
    let started = 0;
    const releases: (() => void)[] = [];
    const push = createPush({
      db: storage.db,
      vapidPublicKey: "B".repeat(87),
      send: () =>
        new Promise((resolve) => {
          started++;
          inFlight++;
          peak = Math.max(peak, inFlight);
          releases.push(() => {
            inFlight--;
            resolve("sent");
          });
        }),
      logger,
      now: () => T0,
    });
    const subscribe = push.handler.client.methods?.["push.subscribe"];
    for (let i = 0; i < 6; i++) {
      subscribe?.(
        {
          identity: { userId: owner.user.id, session: "s1" },
        } as unknown as ClientConnection,
        { endpoint: `https://push.example/sub/${i}`, keys: KEYS },
      );
    }
    push.notify(owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "run.finished",
        data: {
          run: { ...owner.run, status: "succeeded", finishedAt: T0 + 1 },
        },
      } as unknown as Event,
    ]);
    expect(peak).toBeLessThanOrEqual(4);
    // Drain: each release lets one more queued send start.
    while (releases.length > 0) {
      releases.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await push.close();
    // All six ran, never more than four at a time.
    expect(started).toBe(6);
    expect(peak).toBe(4);
  });
});

describe("the event-stream hook (H-31 wiring)", () => {
  test("a committed run.finished actually wakes the user", async () => {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Sarel", "owner");
    storage.runs.update(owner.user.id, owner.run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    storage.messages.create(owner.user.id, {
      id: newId("message"),
      conversationId: owner.conversation.id,
      role: "assistant",
      text: "the answer",
      final: true,
      runId: owner.run.id,
      createdAt: T0 + 2,
    });
    storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('s1', ?, 0, 0, ?, NULL)",
      )
      .run(owner.user.id, T0 + 1_000_000);
    const { logger } = captureLogs();
    const sends: PushRequest[] = [];
    const push = createPush({
      db: storage.db,
      vapidPublicKey: "B".repeat(87),
      send: async (request) => {
        sends.push(request);
        return "sent";
      },
      logger,
      now: () => T0,
    });
    push.handler.client.methods?.["push.subscribe"]?.(
      {
        identity: { userId: owner.user.id, session: "s1" },
      } as unknown as ClientConnection,
      { endpoint: ENDPOINT, keys: KEYS },
    );
    const stream = createEventStream({
      storage,
      logger,
      onEvents: (userId, events) => push.notify(userId, events),
    });
    stream.publish(owner.user.id, {
      type: "run.finished",
      data: {
        run: { ...owner.run, status: "succeeded", finishedAt: T0 + 1 },
      },
    });
    await push.close();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.topic).toBe("run");
  });
});

test("task upserts stay quiet without triggering push notifications", async () => {
  const { call, owner, push, sends } = setup();
  call(owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
  const task = { ...fixtures.task, userId: owner.user.id };
  const updatedEvent: Event = {
    seq: 1,
    ts: T0,
    type: "task.updated",
    data: { task },
  };
  const deletedEvent: Event = {
    seq: 2,
    ts: T0 + 1,
    type: "task.deleted",
    data: { taskId: task.id, userId: owner.user.id },
  };
  push.notify(owner.user.id, [updatedEvent, deletedEvent]);
  await push.close();
  expect(sends).toHaveLength(0);
});
