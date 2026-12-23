import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  ErrorCode,
  type Event,
  type EventOf,
  newId,
  RpcError,
  type Run,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { HUB_RESTART_ERROR_CODE } from "../agent/runs/shared.ts";
import { bridgeStore } from "../bridge/store.ts";
import type { ClientConnection } from "../connection.ts";
import { tasksRepo } from "../projects/repo.ts";
import { createEventStream } from "../stream/index.ts";
import type { PushOutcome, PushRequest } from "./sender.ts";
import { createPushSender } from "./sender.ts";
import { createPush, type PushServiceOptions } from "./service.ts";

const ENDPOINT = "https://push.example/sub/abc";
const KEYS = {
  p256dh:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

function setup(
  maxFailures?: number,
  extra: Pick<
    PushServiceOptions,
    "onPreferencesChanged" | "onNotificationsCleared"
  > = {},
) {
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
  addSession("s2", other.user.id);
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
    ...extra,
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
    expect(sends.map((s) => s.topic)).toEqual(["error"]);
  });

  describe("a Hub restart's cancellations", () => {
    const cancelledRun = (
      ctx: ReturnType<typeof setup>,
      conversationId: Run["conversationId"],
      opts: { trigger?: Run["trigger"]; hubRestart: boolean },
    ): Run => {
      const id = newId("run");
      ctx.storage.runs.create(ctx.owner.user.id, {
        id,
        conversationId,
        botId: ctx.owner.bot.id,
        status: "running",
        trigger: opts.trigger ?? "user",
        startedAt: T0 + 20,
      });
      const ended = ctx.storage.runs.update(ctx.owner.user.id, id, {
        status: "cancelled",
        finishedAt: T0 + 22,
        ...(opts.hubRestart
          ? { error: { code: HUB_RESTART_ERROR_CODE, message: "restart" } }
          : {}),
      });
      if (!ended) throw new Error("run vanished");
      return ended;
    };
    /** Subscribed with the `tasks` category on (it is off by default). */
    const subscribeWithTasks = (ctx: ReturnType<typeof setup>) => {
      ctx.call(ctx.owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
      ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        tasks: true,
      });
    };
    const taskConversation = (ctx: ReturnType<typeof setup>) => {
      const conv = ctx.storage.conversations.create(ctx.owner.user.id, {
        id: newId("conversation"),
        botId: ctx.owner.bot.id,
        title: "Long job",
        kind: "topic",
        createdAt: T0 + 10,
        updatedAt: T0 + 10,
      });
      tasksRepo(ctx.storage.db).insert({
        id: newId("task"),
        userId: ctx.owner.user.id,
        botId: ctx.owner.bot.id,
        conversationId: conv.id,
        title: "Long job",
        prompt: "Do the work",
        state: "working",
        createdBy: { kind: "user" },
        createdAt: T0 + 10,
        updatedAt: T0 + 10,
      });
      return conv;
    };

    test("a background task run interrupted by a Hub restart stays quiet", async () => {
      const ctx = setup();
      subscribeWithTasks(ctx);
      const conv = taskConversation(ctx);
      ctx.push.notify(ctx.owner.user.id, [
        ctx.runEvent(
          cancelledRun(ctx, conv.id, { trigger: "task", hubRestart: true }),
        ),
        // Recognised by its trigger alone too, e.g. a task already deleted.
        ctx.runEvent(
          cancelledRun(ctx, ctx.owner.conversation.id, {
            trigger: "task",
            hubRestart: true,
          }),
          2,
        ),
        // ...and by its conversation, whatever started the run.
        ctx.runEvent(cancelledRun(ctx, conv.id, { hubRestart: true }), 3),
      ]);
      await ctx.push.close();
      expect(ctx.sends).toHaveLength(0);
    });

    test("a task run a person stopped still wakes the user as before", async () => {
      const ctx = setup();
      subscribeWithTasks(ctx);
      const conv = taskConversation(ctx);
      ctx.push.notify(ctx.owner.user.id, [
        ctx.runEvent(
          cancelledRun(ctx, conv.id, { trigger: "task", hubRestart: false }),
        ),
      ]);
      await ctx.push.close();
      expect(ctx.sends).toHaveLength(1);
      expect(ctx.sends[0]?.topic).toBe("task");
    });

    test("an ordinary chat run a Hub restart interrupted still wakes the user", async () => {
      const ctx = setup();
      subscribeWithTasks(ctx);
      ctx.push.notify(ctx.owner.user.id, [
        ctx.runEvent(
          cancelledRun(ctx, ctx.owner.conversation.id, { hubRestart: true }),
        ),
      ]);
      await ctx.push.close();
      expect(ctx.sends).toHaveLength(1);
      expect(ctx.sends[0]?.topic).toBe("run");
    });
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
      notificationId: `run:${owner.run.id}`,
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
    expect(payload?.notificationId).toBe(`approval:${owner.approval.id}`);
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
    expect(sends.map((s) => s.topic)).toEqual(["error"]);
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

describe("summary subscriptions (detailed privacy-safe metadata)", () => {
  const subscribeSummary = (
    ctx: ReturnType<typeof setup>,
    endpoint = ENDPOINT,
  ) =>
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint,
      keys: KEYS,
      content: "summary",
    });

  const makeMainChat = (ctx: ReturnType<typeof setup>, bot = ctx.owner.bot) => {
    const conv = ctx.storage.conversations.create(ctx.owner.user.id, {
      id: newId("conversation"),
      botId: bot.id,
      title: bot.name,
      kind: "main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    return conv;
  };

  const makeTopicChat = (
    ctx: ReturnType<typeof setup>,
    title: string,
    bot = ctx.owner.bot,
  ) =>
    ctx.storage.conversations.create(ctx.owner.user.id, {
      id: newId("conversation"),
      botId: bot.id,
      title,
      kind: "topic",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });

  const makeTaskWithConv = (
    ctx: ReturnType<typeof setup>,
    title: string,
    sourceConversationId?: ReturnType<typeof newId<"conversation">>,
  ) => {
    const conv = makeTopicChat(ctx, title);
    const task = tasksRepo(ctx.storage.db).insert({
      id: newId("task"),
      userId: ctx.owner.user.id,
      botId: ctx.owner.bot.id,
      conversationId: conv.id,
      ...(sourceConversationId ? { sourceConversationId } : {}),
      title,
      prompt: "Do the work",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    return { conv, task };
  };

  const finishRun = (
    ctx: ReturnType<typeof setup>,
    conversationId: ReturnType<typeof newId<"conversation">>,
    opts: {
      status?: "succeeded" | "failed" | "cancelled";
      trigger?: Run["trigger"];
      answerText?: string;
      errorMessage?: string;
    } = {},
  ): Run => {
    const status = opts.status ?? "succeeded";
    const run = ctx.storage.runs.create(ctx.owner.user.id, {
      id: newId("run"),
      conversationId,
      botId: ctx.owner.bot.id,
      status: "running",
      trigger: opts.trigger ?? "user",
      startedAt: T0 + 20,
    });
    if (opts.answerText !== undefined) {
      ctx.storage.messages.create(ctx.owner.user.id, {
        id: newId("message"),
        conversationId,
        role: "assistant",
        text: opts.answerText,
        final: true,
        runId: run.id,
        createdAt: T0 + 21,
      });
    }
    ctx.storage.runs.update(ctx.owner.user.id, run.id, {
      status,
      finishedAt: T0 + 22,
      ...(opts.errorMessage
        ? { error: { code: "provider_error", message: opts.errorMessage } }
        : {}),
    });
    const updated = ctx.storage.runs.get(ctx.owner.user.id, run.id);
    if (!updated) throw new Error("run vanished");
    return updated;
  };

  test("1. direct bot message (main chat): bot name title, 'New message' or 'Routine finished'", async () => {
    const ctx = setup();
    subscribeSummary(ctx);
    const main = makeMainChat(ctx);
    const msgRun = finishRun(ctx, main.id, { answerText: "Top secret reply" });
    const routineRun = finishRun(ctx, main.id, {
      trigger: "routine",
      answerText: "Disk check output",
    });

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(msgRun, 1)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(routineRun, 2)]);
    await ctx.push.close();

    expect(payloadOf(ctx.sends[0])).toEqual({
      v: 1,
      notificationId: `run:${msgRun.id}`,
      kind: "message",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: ctx.owner.bot.name,
      body: "New message",
      at: T0,
    });
    expect(payloadOf(ctx.sends[1])).toEqual({
      v: 1,
      notificationId: `run:${routineRun.id}`,
      kind: "routine",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: ctx.owner.bot.name,
      body: "Routine finished",
      at: T0,
    });
  });

  test("2. topical chat message: '<Bot Name> · <Chat Title>', preserves bot name when truncating long title", async () => {
    const ctx = setup();
    subscribeSummary(ctx);
    const topic = makeTopicChat(ctx, "Server TLS migration");
    const run = finishRun(ctx, topic.id, { answerText: "Secret body" });

    const longTopic = makeTopicChat(
      ctx,
      "Very long topical chat title that keeps going well past eighty characters to test truncation",
    );
    const longRun = finishRun(ctx, longTopic.id, {
      answerText: "Another secret",
    });

    const sameNameTopic = makeTopicChat(ctx, ctx.owner.bot.name);
    const sameNameRun = finishRun(ctx, sameNameTopic.id, {
      answerText: "Deduped",
    });

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(run, 1)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(longRun, 2)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(sameNameRun, 3)]);
    await ctx.push.close();

    expect(payloadOf(ctx.sends[0])).toEqual({
      v: 1,
      notificationId: `run:${run.id}`,
      kind: "message",
      conversationId: topic.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `${ctx.owner.bot.name} · Server TLS migration`,
      body: "New message",
      at: T0,
    });

    const truncated = payloadOf(ctx.sends[1]);
    expect(
      String(truncated?.title).startsWith(`${ctx.owner.bot.name} · `),
    ).toBe(true);
    expect(String(truncated?.title).endsWith("…")).toBe(true);
    expect(Array.from(String(truncated?.title)).length).toBeLessThanOrEqual(80);
    expect(truncated?.body).toBe("New message");

    expect(payloadOf(ctx.sends[2])?.title).toBe(ctx.owner.bot.name);
  });

  test("3. approval needed: tool approval, secret.requested, browser.help, and desktop.help", async () => {
    const ctx = setup();
    subscribeSummary(ctx);
    const main = makeMainChat(ctx);
    const topic = makeTopicChat(ctx, "Deploy prod");
    const { conv: taskConv, task } = makeTaskWithConv(ctx, "Rotate TLS certs");

    const mainApproval: Event = {
      seq: 1,
      ts: T0,
      type: "approval.requested",
      data: {
        approval: {
          ...ctx.owner.approval,
          conversationId: main.id,
          args: { path: "/etc/shadow" },
          summary: "Sensitive arg summary",
        },
      },
    };
    const topicApproval: Event = {
      seq: 2,
      ts: T0,
      type: "approval.requested",
      data: {
        approval: {
          ...ctx.owner.approval,
          id: newId("approval"),
          conversationId: topic.id,
          deviceId: undefined,
          tool: "shell",
        },
      },
    };
    const taskApproval: Event = {
      seq: 3,
      ts: T0,
      type: "approval.requested",
      data: {
        approval: {
          ...ctx.owner.approval,
          id: newId("approval"),
          conversationId: taskConv.id,
        },
      },
    };
    const secretReq: Event = {
      seq: 4,
      ts: T0,
      type: "secret.requested",
      data: {
        request: {
          id: newId("secretRequest"),
          userId: ctx.owner.user.id,
          botId: ctx.owner.bot.id,
          runId: ctx.owner.run.id,
          conversationId: taskConv.id,
          callId: newId("toolCall"),
          label: "Private API Key Label",
          purpose: "Secret purpose string",
          use: { kind: "http", host: "internal.example" },
          tainted: false,
          status: "pending",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const browserHelpWaiting: Event = {
      seq: 5,
      ts: T0,
      type: "browser.help",
      data: {
        help: {
          id: newId("browserHelp"),
          userId: ctx.owner.user.id,
          runId: ctx.owner.run.id,
          conversationId: topic.id,
          botId: ctx.owner.bot.id,
          deviceId: ctx.owner.device.id,
          host: "secret-bank.example",
          reason: "Sensitive reason text",
          status: "waiting",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const desktopHelpWaiting: Event = {
      seq: 6,
      ts: T0,
      type: "desktop.help",
      data: {
        help: {
          id: newId("desktopHelp"),
          userId: ctx.owner.user.id,
          runId: ctx.owner.run.id,
          conversationId: main.id,
          botId: ctx.owner.bot.id,
          deviceId: ctx.owner.device.id,
          boxId: "dsb_0123456789ab" as never,
          reason: "Sensitive desktop reason",
          status: "waiting",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const browserHelpWatching: Event = {
      seq: 7,
      ts: T0,
      type: "browser.help",
      data: {
        help: {
          ...browserHelpWaiting.data.help,
          status: "watching",
        },
      },
    };
    const secretResolved: Event = {
      seq: 8,
      ts: T0,
      type: "secret.requested",
      data: {
        request: {
          ...secretReq.data.request,
          status: "submitted",
        },
      },
    };

    for (const ev of [
      mainApproval,
      topicApproval,
      taskApproval,
      secretReq,
      browserHelpWaiting,
      desktopHelpWaiting,
      browserHelpWatching,
      secretResolved,
    ]) {
      ctx.push.notify(ctx.owner.user.id, [ev]);
    }
    await ctx.push.close();

    expect(ctx.sends).toHaveLength(6);
    for (const send of ctx.sends) {
      expect(send.urgency).toBe("high");
      expect(send.topic).toBe("approval");
    }

    expect(payloadOf(ctx.sends[0])).toEqual({
      v: 1,
      notificationId: `approval:${mainApproval.data.approval.id}`,
      kind: "approval",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: `${ctx.owner.approval.tool} on ${ctx.owner.device.name}`,
      at: T0,
    });
    expect(payloadOf(ctx.sends[1])).toEqual({
      v: 1,
      notificationId: `approval:${topicApproval.data.approval.id}`,
      kind: "approval",
      conversationId: topic.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: "Deploy prod · shell",
      at: T0,
    });
    expect(payloadOf(ctx.sends[2])).toEqual({
      v: 1,
      notificationId: `approval:${taskApproval.data.approval.id}`,
      kind: "approval",
      conversationId: taskConv.id,
      taskId: task.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: `Rotate TLS certs · ${ctx.owner.approval.tool} on ${ctx.owner.device.name}`,
      at: T0,
    });
    expect(payloadOf(ctx.sends[3])).toEqual({
      v: 1,
      notificationId: `secret:${secretReq.data.request.id}`,
      kind: "approval",
      conversationId: taskConv.id,
      taskId: task.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: "Rotate TLS certs · Secret requested",
      at: T0,
    });
    expect(payloadOf(ctx.sends[4])).toEqual({
      v: 1,
      notificationId: `browser_help:${browserHelpWaiting.data.help.id}`,
      kind: "approval",
      conversationId: topic.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: "Deploy prod · Help needed",
      at: T0,
    });
    expect(payloadOf(ctx.sends[5])).toEqual({
      v: 1,
      notificationId: `desktop_help:${desktopHelpWaiting.data.help.id}`,
      kind: "approval",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Approval needed — ${ctx.owner.bot.name}`,
      body: "Help needed",
      at: T0,
    });
  });

  test("4. errors: failed main run, failed topical run, failed task (+ source chat), Hub failure notice, and broken recipe", async () => {
    const ctx = setup();
    subscribeSummary(ctx);
    const main = makeMainChat(ctx);
    const topic = makeTopicChat(ctx, "Nightly build");
    const { conv: taskConvA, task: taskA } = makeTaskWithConv(
      ctx,
      "Check backups",
      main.id,
    );
    const { conv: taskConvB, task: taskB } = makeTaskWithConv(
      ctx,
      "Patch proxy",
      topic.id,
    );

    const failedMain = finishRun(ctx, main.id, {
      status: "failed",
      errorMessage: "sk-live-secret-in-provider-error",
    });
    const failedTopic = finishRun(ctx, topic.id, {
      status: "failed",
      errorMessage: "raw stack trace",
    });
    const failedTaskMain = finishRun(ctx, taskConvA.id, {
      status: "failed",
      errorMessage: "sensitive error",
    });
    const failedTaskTopic = finishRun(ctx, taskConvB.id, {
      status: "failed",
      errorMessage: "sensitive error",
    });
    const hubNotice: Event = {
      seq: 5,
      ts: T0,
      type: "message.created",
      data: {
        message: {
          ...ctx.owner.message,
          id: newId("message"),
          conversationId: main.id,
          role: "assistant",
          text: "Internal failure details should not appear",
          final: true,
        },
      },
    };
    const brokenRecipe: Event = {
      seq: 6,
      ts: T0,
      type: "recipe.changed",
      data: {
        recipe: {
          id: newId("recipe"),
          userId: ctx.owner.user.id,
          name: "Search web",
          service: "tavily",
          slot: "search" as never,
          hosts: ["api.tavily.com"],
          version: 1,
          status: "broken",
          draft: false,
          createdAt: T0,
          updatedAt: T0,
        },
      },
    };
    const activeRecipe: Event = {
      seq: 7,
      ts: T0,
      type: "recipe.changed",
      data: {
        recipe: {
          ...brokenRecipe.data.recipe,
          status: "active",
        },
      },
    };

    for (const ev of [
      ctx.runEvent(failedMain, 1),
      ctx.runEvent(failedTopic, 2),
      ctx.runEvent(failedTaskMain, 3),
      ctx.runEvent(failedTaskTopic, 4),
      hubNotice,
      brokenRecipe,
      activeRecipe,
    ]) {
      ctx.push.notify(ctx.owner.user.id, [ev]);
    }
    await ctx.push.close();

    expect(ctx.sends).toHaveLength(6);
    expect(ctx.sends.slice(0, 5).map((s) => s.topic)).toEqual([
      "error",
      "error",
      "error",
      "error",
      "error",
    ]);
    expect(ctx.sends[5]?.topic).toBe("recipe");

    expect(payloadOf(ctx.sends[0])).toEqual({
      v: 1,
      notificationId: `run:${failedMain.id}`,
      kind: "error",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Error — ${ctx.owner.bot.name}`,
      body: "Run failed",
      at: T0,
    });
    expect(payloadOf(ctx.sends[1])).toEqual({
      v: 1,
      notificationId: `run:${failedTopic.id}`,
      kind: "error",
      conversationId: topic.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Error — ${ctx.owner.bot.name}`,
      body: "Run failed · Nightly build",
      at: T0,
    });
    expect(payloadOf(ctx.sends[2])).toEqual({
      v: 1,
      notificationId: `run:${failedTaskMain.id}`,
      kind: "error",
      conversationId: taskConvA.id,
      taskId: taskA.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Error — ${ctx.owner.bot.name}`,
      body: "Task failed: Check backups",
      at: T0,
    });
    expect(payloadOf(ctx.sends[3])).toEqual({
      v: 1,
      notificationId: `run:${failedTaskTopic.id}`,
      kind: "error",
      conversationId: taskConvB.id,
      taskId: taskB.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Error — ${ctx.owner.bot.name}`,
      body: "Task failed: Patch proxy · Nightly build",
      at: T0,
    });
    expect(payloadOf(ctx.sends[4])).toEqual({
      v: 1,
      notificationId: `message:${hubNotice.data.message.id}`,
      kind: "error",
      conversationId: main.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Error — ${ctx.owner.bot.name}`,
      body: "Something went wrong",
      at: T0,
    });
    expect(payloadOf(ctx.sends[5])).toEqual({
      v: 1,
      notificationId: `event:${brokenRecipe.seq}`,
      kind: "error",
      title: "Error — BokyBot",
      body: "Recipe broken: Search web",
      at: T0,
    });
  });

  test("5. task completion: standalone, main source, topical source, same-title dedup, and no duplicate from report message", async () => {
    const ctx = setup();
    subscribeSummary(ctx);
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    const main = makeMainChat(ctx);
    const topic = makeTopicChat(ctx, "Server rollout");
    const sameTopic = makeTopicChat(ctx, "Audit logs");

    const standalone = makeTaskWithConv(ctx, "Vacuum SQLite");
    const fromMain = makeTaskWithConv(ctx, "Configure Caddy", main.id);
    const fromTopic = makeTaskWithConv(ctx, "Renew certs", topic.id);
    const fromSameTopic = makeTaskWithConv(ctx, "Audit logs", sameTopic.id);

    const runStandalone = finishRun(ctx, standalone.conv.id, {
      trigger: "task",
      answerText: "Vacuum complete",
    });
    const runMain = finishRun(ctx, fromMain.conv.id, {
      trigger: "task",
      answerText: "Caddy updated",
    });
    const runTopic = finishRun(ctx, fromTopic.conv.id, {
      trigger: "task",
      answerText: "Certs renewed",
    });
    const runSame = finishRun(ctx, fromSameTopic.conv.id, {
      trigger: "task",
      answerText: "Audit ok",
    });

    // Simulate projects/service.ts posting the task report message WITH runId.
    const reportMessage: Event = {
      seq: 99,
      ts: T0,
      type: "message.created",
      data: {
        message: {
          ...ctx.owner.message,
          id: newId("message"),
          conversationId: topic.id,
          role: "assistant",
          text: "**Task completed:** Renew certs",
          final: true,
          runId: runTopic.id,
        },
      },
    };

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(runStandalone, 1)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(runMain, 2)]);
    ctx.push.notify(ctx.owner.user.id, [
      ctx.runEvent(runTopic, 3),
      reportMessage,
    ]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(runSame, 4)]);
    await ctx.push.close();

    expect(ctx.sends).toHaveLength(4);
    for (const send of ctx.sends) {
      expect(send.topic).toBe("task");
      expect(send.urgency).toBe("normal");
    }

    expect(payloadOf(ctx.sends[0])).toEqual({
      v: 1,
      notificationId: `run:${runStandalone.id}`,
      kind: "task",
      conversationId: standalone.conv.id,
      taskId: standalone.task.id,
      botId: ctx.owner.bot.id,
      botName: ctx.owner.bot.name,
      title: `Task completed — ${ctx.owner.bot.name}`,
      body: "Vacuum SQLite",
      at: T0,
    });
    // Main source chat title must not be appended.
    expect(payloadOf(ctx.sends[1])?.body).toBe("Configure Caddy");
    // Topical source chat title is appended.
    expect(payloadOf(ctx.sends[2])?.body).toBe("Renew certs · Server rollout");
    // Same title as source topical chat is deduplicated.
    expect(payloadOf(ctx.sends[3])?.body).toBe("Audit logs");
  });

  test("mixed none, summary, and preview subscriptions receive distinct payloads and Android preview keeps allowed kinds", async () => {
    const ctx = setup();
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    const quietEp = "https://push.example/sub/none";
    const summaryEp = "https://push.example/sub/summary";
    const previewEp = "https://push.example/sub/preview";

    ctx.call(ctx.owner.user.id, "s1", { endpoint: quietEp, keys: KEYS });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: summaryEp,
      keys: KEYS,
      content: "summary",
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: previewEp,
      keys: KEYS,
      content: "preview",
    });

    const { conv, task } = makeTaskWithConv(ctx, "Check DNS");
    const taskRun = finishRun(ctx, conv.id, {
      trigger: "task",
      answerText: "All DNS records look good.",
    });

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(taskRun, 1)]);
    await ctx.push.close();

    expect(ctx.sends).toHaveLength(3);
    const byEp = new Map(ctx.sends.map((s) => [s.endpoint, s]));
    expect(byEp.get(quietEp)?.payload).toBeUndefined();

    const summary = payloadOf(byEp.get(summaryEp));
    expect(summary?.kind).toBe("task");
    expect(summary?.title).toBe(`Task completed — ${ctx.owner.bot.name}`);
    expect(summary?.body).toBe("Check DNS");
    expect(summary?.taskId).toBe(task.id);

    const preview = payloadOf(byEp.get(previewEp));
    // Android PushPayload.kt strictly requires kind in message | approval | routine | note.
    expect(["message", "approval", "routine", "note"]).toContain(
      String(preview?.kind),
    );
    expect(preview?.kind).toBe("note");
    expect(preview?.title).toBe(ctx.owner.bot.name);
    expect(preview?.body).toBe(
      "Task completed: Check DNS — All DNS records look good.",
    );
  });

  test("not_completed settled tasks push Task could not be completed in summary and preview modes", async () => {
    const ctx = setup();
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    const summaryEp = "https://push.example/sub/summary-nc";
    const previewEp = "https://push.example/sub/preview-nc";

    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: summaryEp,
      keys: KEYS,
      content: "summary",
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: previewEp,
      keys: KEYS,
      content: "preview",
    });

    const { conv, task } = makeTaskWithConv(ctx, "Open Stremio on Asus");
    tasksRepo(ctx.storage.db).update(ctx.owner.user.id, {
      ...task,
      state: "settled",
      outcome: "not_completed",
      settledAt: T0 + 25,
      updatedAt: T0 + 25,
    });
    const taskRun = finishRun(ctx, conv.id, {
      trigger: "task",
      answerText: "Desktop access is disabled on Asus.",
    });

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(taskRun, 1)]);
    await ctx.push.close();

    const byEp = new Map(ctx.sends.map((s) => [s.endpoint, s]));
    const summary = payloadOf(byEp.get(summaryEp));
    expect(summary?.kind).toBe("task");
    expect(summary?.title).toBe(
      `Task could not be completed — ${ctx.owner.bot.name}`,
    );
    expect(summary?.body).toBe("Open Stremio on Asus");

    const preview = payloadOf(byEp.get(previewEp));
    expect(preview?.kind).toBe("note");
    expect(preview?.body).toBe(
      "Task could not be completed: Open Stremio on Asus — Desktop access is disabled on Asus.",
    );
  });
});

describe("notification preferences", () => {
  const makeTaskRun = (
    ctx: ReturnType<typeof setup>,
    title: string,
    opts: { status?: "succeeded" | "failed" | "cancelled" } = {},
  ) => {
    const conv = ctx.storage.conversations.create(ctx.owner.user.id, {
      id: newId("conversation"),
      botId: ctx.owner.bot.id,
      title,
      kind: "topic",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    tasksRepo(ctx.storage.db).insert({
      id: newId("task"),
      userId: ctx.owner.user.id,
      botId: ctx.owner.bot.id,
      conversationId: conv.id,
      title,
      prompt: "Do the work",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const status = opts.status ?? "succeeded";
    const run = ctx.storage.runs.create(ctx.owner.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: ctx.owner.bot.id,
      status: "running",
      trigger: "task",
      startedAt: T0 + 20,
    });
    ctx.storage.messages.create(ctx.owner.user.id, {
      id: newId("message"),
      conversationId: conv.id,
      role: "assistant",
      text: status === "cancelled" ? "Partial work" : "Task result",
      final: true,
      runId: run.id,
      createdAt: T0 + 21,
    });
    ctx.storage.runs.update(ctx.owner.user.id, run.id, {
      status,
      finishedAt: T0 + 22,
      ...(status === "failed"
        ? { error: { code: "provider_error", message: "boom" } }
        : {}),
    });
    const updated = ctx.storage.runs.get(ctx.owner.user.id, run.id);
    if (!updated) throw new Error("task run vanished");
    return updated;
  };

  test("push.preferences.get defaults tasks to false and others to true, and push.preferences.set merges partial updates", () => {
    const ctx = setup();
    expect(
      ctx.methods["push.preferences.get"]?.(
        ctx.conn(ctx.owner.user.id, "s1"),
        {},
      ),
    ).toEqual({ preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES } });

    expect(
      ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        tasks: true,
      }),
    ).toEqual({
      preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: true },
    });

    expect(
      ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        routines: false,
      }),
    ).toEqual({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        tasks: true,
        routines: false,
      },
    });

    expect(
      ctx.methods["push.preferences.get"]?.(
        ctx.conn(ctx.owner.user.id, undefined),
        {},
      ),
    ).toEqual({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        tasks: true,
        routines: false,
      },
    });
  });

  test("default preferences suppress completed and cancelled tasks across none, summary, and preview while messages, approvals, errors, and routines notify", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/none",
      keys: KEYS,
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/summary",
      keys: KEYS,
      content: "summary",
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/preview",
      keys: KEYS,
      content: "preview",
    });

    const completedTask = makeTaskRun(ctx, "Background cleanup");
    const cancelledTask = makeTaskRun(ctx, "Cancelled job", {
      status: "cancelled",
    });
    ctx.push.notify(ctx.owner.user.id, [
      ctx.runEvent(completedTask, 1),
      ctx.runEvent(cancelledTask, 2),
    ]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);

    // Messages, approvals, failed task runs (errors), and routines all notify by default.
    const failedTask = makeTaskRun(ctx, "Broken deploy", { status: "failed" });
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(ctx.owner.run, 3)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.approvalEvent(4)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(failedTask, 5)]);
    ctx.push.notify(ctx.owner.user.id, [
      ctx.runEvent({ ...ctx.owner.run, trigger: "routine" }, 6),
    ]);
    await ctx.push.close();
    // 4 events * 3 subscription modes = 12 sends.
    expect(ctx.sends).toHaveLength(12);
    expect(new Set(ctx.sends.map((s) => s.topic))).toEqual(
      new Set(["run", "approval", "error", "routine"]),
    );
  });

  test("enabling tasks delivers task completion and cancellation across none, summary, and preview", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/none",
      keys: KEYS,
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/summary",
      keys: KEYS,
      content: "summary",
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/preview",
      keys: KEYS,
      content: "preview",
    });

    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    const completedTask = makeTaskRun(ctx, "Rotate certs");
    const cancelledTask = makeTaskRun(ctx, "Sync mirrors", {
      status: "cancelled",
    });
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(completedTask, 1)]);
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(cancelledTask, 2)]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(6);
    expect(ctx.sends.every((s) => s.topic === "task")).toBe(true);
  });

  test("toggling each category OFF suppresses it and toggling ON resumes delivery", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: ENDPOINT,
      keys: KEYS,
      content: "summary",
    });

    const failedRun = {
      ...ctx.owner.run,
      id: newId("run"),
      status: "failed" as const,
      error: { code: "provider_error", message: "boom" },
    };
    const routineRun = {
      ...ctx.owner.run,
      id: newId("run"),
      trigger: "routine" as const,
    };
    const taskRun = makeTaskRun(ctx, "Audit logs");
    const brokenRecipe: Event = {
      seq: 9,
      ts: T0,
      type: "recipe.changed",
      data: {
        recipe: {
          id: newId("recipe"),
          userId: ctx.owner.user.id,
          name: "Search",
          service: "tavily",
          slot: "search" as never,
          hosts: ["api.tavily.com"],
          version: 1,
          status: "broken",
          draft: false,
          createdAt: T0,
          updatedAt: T0,
        },
      },
    };
    const hubNotice: Event = {
      seq: 10,
      ts: T0,
      type: "message.created",
      data: {
        message: {
          ...ctx.owner.message,
          id: newId("message"),
          role: "assistant",
          text: "Could not start next bot",
          final: true,
        },
      },
    };

    // Disable messages, approvals, errors, routines; keep tasks false.
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      messages: false,
      approvals: false,
      errors: false,
      routines: false,
      tasks: false,
    });
    ctx.push.notify(ctx.owner.user.id, [
      ctx.runEvent(ctx.owner.run, 1),
      ctx.approvalEvent(2),
      ctx.runEvent(failedRun, 3),
      brokenRecipe,
      hubNotice,
      ctx.runEvent(routineRun, 4),
      ctx.runEvent(taskRun, 5),
    ]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);

    // Enable each category one by one and confirm delivery resumes.
    const cases: [
      keyof typeof DEFAULT_NOTIFICATION_PREFERENCES,
      Event[],
      string[],
    ][] = [
      ["messages", [ctx.runEvent(ctx.owner.run, 1)], ["run"]],
      ["approvals", [ctx.approvalEvent(2)], ["approval"]],
      [
        "errors",
        [ctx.runEvent(failedRun, 3), brokenRecipe, hubNotice],
        ["error", "recipe"],
      ],
      ["routines", [ctx.runEvent(routineRun, 4)], ["routine"]],
      ["tasks", [ctx.runEvent(taskRun, 5)], ["task"]],
    ];
    for (const [key, events, expectedTopics] of cases) {
      const before = ctx.sends.length;
      ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        [key]: true,
      });
      ctx.push.notify(ctx.owner.user.id, events);
      await ctx.push.close();
      expect(ctx.sends.slice(before).map((s) => s.topic)).toEqual(
        expectedTopics,
      );
    }
  });

  test("a task's report posted to the main chat never wakes on its own, whatever the categories", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/summary",
      keys: KEYS,
      content: "summary",
    });
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/preview",
      keys: KEYS,
      content: "preview",
    });
    const taskRun = makeTaskRun(ctx, "Add first-class Wiki");
    // What `projects/service.ts` posts back: a final assistant message in the bot's main
    // chat that carries the task run's id.
    const report: Event = {
      seq: 2,
      ts: T0,
      type: "message.created",
      data: {
        message: {
          ...ctx.owner.message,
          id: newId("message"),
          conversationId: ctx.owner.conversation.id,
          role: "assistant",
          text: "**Task completed:** Add first-class Wiki\n\nDone.",
          final: true,
          runId: taskRun.id,
        },
      },
    } as unknown as Event;
    // Defaults (tasks off): neither the task run nor its report wakes anyone, in any mode.
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(taskRun, 1), report]);
    // The report on its own, in a later commit, stays quiet too.
    ctx.push.notify(ctx.owner.user.id, [report]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);

    // Tasks on: exactly one "task" wake per subscription, none from the report.
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(taskRun, 3), report]);
    await ctx.push.close();
    expect(ctx.sends.map((s) => s.topic)).toEqual(["task", "task", "task"]);
  });

  test("a bridge app thread's copy of a bot's outbound message is not an error wake-up", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    const thread = ctx.storage.conversations.create(ctx.owner.user.id, {
      id: newId("conversation"),
      botId: ctx.owner.bot.id,
      title: "Ops app",
      kind: "topic",
      createdAt: T0,
      updatedAt: T0,
    });
    const store = bridgeStore(ctx.storage.db);
    const appId = newId("externalApp");
    store.insertApp(
      {
        id: appId,
        user_id: ctx.owner.user.id,
        name: "Ops app",
        slug: "ops-app",
        token_hash: "hash",
        token_prefix: "bkb_",
        enabled: 1,
        webhook_url: null,
        webhook_secret_enc: null,
        allow_private_webhook: 0,
        read_scopes: null,
        forward_owner_replies: 0,
        created_at: T0,
        updated_at: T0,
        last_seen_at: null,
      },
      [ctx.owner.bot.id],
    );
    store.setThread(appId, ctx.owner.bot.id, thread.id);
    const outbound = (seq: number, conversationId = thread.id): Event =>
      ({
        seq,
        ts: T0,
        type: "message.created",
        data: {
          message: {
            ...ctx.owner.message,
            id: newId("message"),
            conversationId,
            role: "assistant",
            text: "Deploy finished",
            final: true,
          },
        },
      }) as unknown as Event;
    // A task or routine bot messaging an app must not wake as "errors" (and so bypass
    // `tasks: false`): the run that sent it wakes under its own category.
    ctx.push.notify(ctx.owner.user.id, [outbound(1)]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);
    // The Hub's own notice outside a bridge thread is still an error wake-up.
    ctx.push.notify(ctx.owner.user.id, [
      outbound(2, ctx.owner.conversation.id),
    ]);
    await ctx.push.close();
    expect(ctx.sends.map((s) => s.topic)).toEqual(["error"]);
    // ...and it is gated by `errors`.
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      errors: false,
    });
    ctx.push.notify(ctx.owner.user.id, [
      outbound(3, ctx.owner.conversation.id),
    ]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(1);
  });

  test("push.preferences.set announces a real change once, and that event wakes nobody", async () => {
    const changes: { userId: UserId; preferences: unknown }[] = [];
    const ctx = setup(undefined, {
      onPreferencesChanged: (userId, preferences) =>
        changes.push({ userId, preferences }),
    });
    ctx.call(ctx.owner.user.id, "s1", { endpoint: ENDPOINT, keys: KEYS });
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    // The same value again is not a change.
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      tasks: true,
    });
    expect(changes).toEqual([
      {
        userId: ctx.owner.user.id,
        preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: true },
      },
    ]);
    ctx.push.notify(ctx.owner.user.id, [
      {
        seq: 1,
        ts: T0,
        type: "push.preferences.changed",
        data: {
          preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, tasks: true },
        },
      },
    ]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);
  });

  test("a failing change listener never fails push.preferences.set", () => {
    const ctx = setup(undefined, {
      onPreferencesChanged: () => {
        throw new Error("stream closed");
      },
    });
    expect(
      ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        messages: false,
      }),
    ).toEqual({
      preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, messages: false },
    });
  });

  test("preferences are isolated per user", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/owner",
      keys: KEYS,
    });
    ctx.call(ctx.other.user.id, "s2", {
      endpoint: "https://push.example/sub/other",
      keys: KEYS,
    });

    // Owner disables messages and enables tasks; other stays on defaults.
    ctx.methods["push.preferences.set"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      messages: false,
      tasks: true,
    });
    expect(
      ctx.methods["push.preferences.get"]?.(
        ctx.conn(ctx.other.user.id, "s2"),
        {},
      ),
    ).toEqual({ preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES } });

    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(ctx.owner.run, 1)]);
    ctx.push.notify(ctx.other.user.id, [ctx.runEvent(ctx.other.run, 2)]);
    await ctx.push.close();

    expect(ctx.sends.map((s) => s.endpoint)).toEqual([
      "https://push.example/sub/other",
    ]);
  });

  test("proactive runs wake with message kind only when succeeded and answered; silent proactive/routine and failed proactive stay quiet", async () => {
    const ctx = setup();
    ctx.call(ctx.owner.user.id, "s1", {
      endpoint: "https://push.example/sub/summary",
      keys: KEYS,
      content: "summary",
    });

    const answeredProactive = ctx.storage.runs.create(ctx.owner.user.id, {
      id: newId("run"),
      conversationId: ctx.owner.conversation.id,
      botId: ctx.owner.bot.id,
      status: "running",
      trigger: "proactive",
      startedAt: T0 + 30,
    });
    ctx.storage.messages.create(ctx.owner.user.id, {
      id: newId("message"),
      conversationId: ctx.owner.conversation.id,
      role: "assistant",
      text: "Check-in update",
      final: true,
      runId: answeredProactive.id,
      createdAt: T0 + 31,
    });
    const endedAnswered = ctx.storage.runs.update(
      ctx.owner.user.id,
      answeredProactive.id,
      { status: "succeeded", finishedAt: T0 + 32 },
    );

    const silentProactive = ctx.storage.runs.update(
      ctx.owner.user.id,
      ctx.storage.runs.create(ctx.owner.user.id, {
        id: newId("run"),
        conversationId: ctx.owner.conversation.id,
        botId: ctx.owner.bot.id,
        status: "running",
        trigger: "proactive",
        startedAt: T0 + 40,
      }).id,
      { status: "succeeded", finishedAt: T0 + 41 },
    );

    const failedProactive = ctx.storage.runs.update(
      ctx.owner.user.id,
      ctx.storage.runs.create(ctx.owner.user.id, {
        id: newId("run"),
        conversationId: ctx.owner.conversation.id,
        botId: ctx.owner.bot.id,
        status: "running",
        trigger: "proactive",
        startedAt: T0 + 50,
      }).id,
      {
        status: "failed",
        error: { code: "provider_error", message: "boom" },
        finishedAt: T0 + 51,
      },
    );

    const silentRoutine = ctx.storage.runs.update(
      ctx.owner.user.id,
      ctx.storage.runs.create(ctx.owner.user.id, {
        id: newId("run"),
        conversationId: ctx.owner.conversation.id,
        botId: ctx.owner.bot.id,
        status: "running",
        trigger: "routine",
        startedAt: T0 + 60,
      }).id,
      { status: "succeeded", finishedAt: T0 + 61 },
    );

    if (
      !endedAnswered ||
      !silentProactive ||
      !failedProactive ||
      !silentRoutine
    ) {
      throw new Error("test run vanished");
    }

    ctx.push.notify(ctx.owner.user.id, [
      ctx.runEvent(endedAnswered, 1),
      ctx.runEvent(silentProactive, 2),
      ctx.runEvent(failedProactive, 3),
      ctx.runEvent(silentRoutine, 4),
    ]);
    await ctx.push.close();

    expect(ctx.sends).toHaveLength(1);
    expect(ctx.sends[0]?.topic).toBe("proactive");
    expect(payloadOf(ctx.sends[0])?.kind).toBe("message");
  });
});

describe("automatic notification clearing (conversation.read & cross-device sync)", () => {
  test("conversation.read emits notifications.cleared once per activity, wakes nobody, and includes taskId for task threads", async () => {
    const cleared: Array<{
      userId: UserId;
      data: EventOf<"notifications.cleared">["data"];
    }> = [];
    let seq = 100;
    const ctx = setup(undefined, {
      onNotificationsCleared: (userId, data) => {
        cleared.push({ userId, data });
        seq += 1;
        return seq;
      },
    });
    ctx.methods["push.subscribe"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
      endpoint: "https://push.example/sub/read-sync",
      keys: { p256dh: `B${"A".repeat(86)}`, auth: "B".repeat(22) },
      content: "summary",
    });
    const conv = ctx.owner.conversation;

    // First read after boot emits once.
    const first = ctx.methods["conversation.read"]?.(
      ctx.conn(ctx.owner.user.id, "s1"),
      { conversationId: conv.id },
    );
    expect(first).toEqual({ ok: true, cleared: true });
    expect(cleared).toEqual([
      {
        userId: ctx.owner.user.id,
        data: { conversationId: conv.id, scope: "conversation" },
      },
    ]);

    // Second read with no new conversation activity is an idempotent no-op.
    const repeat = ctx.methods["conversation.read"]?.(
      ctx.conn(ctx.owner.user.id, "s1"),
      { conversationId: conv.id },
    );
    expect(repeat).toEqual({ ok: true, cleared: false });
    expect(cleared).toHaveLength(1);

    // Passing notifications.cleared into push.notify wakes nobody.
    ctx.push.notify(ctx.owner.user.id, [
      {
        seq: 101,
        ts: T0 + 1,
        type: "notifications.cleared",
        data: { conversationId: conv.id, scope: "conversation" },
      },
    ]);
    await ctx.push.close();
    expect(ctx.sends).toHaveLength(0);

    // A new finished run with an answer bumps conversation activity, so the next read clears again.
    const run = ctx.storage.runs.create(ctx.owner.user.id, {
      id: newId("run"),
      conversationId: conv.id,
      botId: ctx.owner.bot.id,
      status: "running",
      trigger: "user",
      startedAt: T0 + 10,
    });
    ctx.storage.messages.create(ctx.owner.user.id, {
      id: newId("message"),
      conversationId: conv.id,
      role: "assistant",
      text: "New message",
      final: true,
      runId: run.id,
      createdAt: T0 + 11,
    });
    const ended = ctx.storage.runs.update(ctx.owner.user.id, run.id, {
      status: "succeeded",
      finishedAt: T0 + 12,
    });
    if (!ended) throw new Error("run vanished");
    ctx.push.notify(ctx.owner.user.id, [ctx.runEvent(ended, 200)]);

    const afterNewMessage = ctx.methods["conversation.read"]?.(
      ctx.conn(ctx.owner.user.id, "s2"),
      { conversationId: conv.id },
    );
    expect(afterNewMessage).toEqual({ ok: true, cleared: true });
    expect(cleared).toHaveLength(2);

    // Task conversations include taskId in the emitted clear event.
    const taskConv = ctx.storage.conversations.create(ctx.owner.user.id, {
      id: newId("conversation"),
      botId: ctx.owner.bot.id,
      kind: "topic",
      title: "Check release",
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    const task = tasksRepo(ctx.storage.db).insert({
      id: newId("task"),
      userId: ctx.owner.user.id,
      conversationId: taskConv.id,
      sourceConversationId: conv.id,
      botId: ctx.owner.bot.id,
      title: "Check release",
      prompt: "Check release status",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
    });
    const taskRead = ctx.methods["conversation.read"]?.(
      ctx.conn(ctx.owner.user.id, "s1"),
      { conversationId: taskConv.id },
    );
    expect(taskRead).toEqual({ ok: true, cleared: true });
    expect(cleared[2]).toEqual({
      userId: ctx.owner.user.id,
      data: {
        conversationId: taskConv.id,
        taskId: task.id,
        scope: "conversation",
      },
    });
  });

  test("user isolation: another user can never clear or probe the owner's conversations", () => {
    const cleared: Array<{ userId: UserId }> = [];
    const ctx = setup(undefined, {
      onNotificationsCleared: (userId) => {
        cleared.push({ userId });
        return 1;
      },
    });
    const otherUserId = newId("user");
    ctx.storage.users.create({
      id: otherUserId,
      displayName: "Other",
      role: "member",
      createdAt: T0,
    });

    expect(() =>
      ctx.methods["conversation.read"]?.(ctx.conn(otherUserId, "s-other"), {
        conversationId: ctx.owner.conversation.id,
      }),
    ).toThrow(RpcError);

    expect(() =>
      ctx.methods["conversation.read"]?.(ctx.conn(ctx.owner.user.id, "s1"), {
        conversationId: newId("conversation"),
      }),
    ).toThrow(RpcError);

    expect(cleared).toHaveLength(0);
  });
});
