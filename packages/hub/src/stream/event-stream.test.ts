import { afterEach, describe, expect, test } from "bun:test";
import {
  CLIENT_FEATURE_RUN_TEXT,
  CLIENT_FEATURE_SECRET_SUDO,
  CLIENT_FEATURE_SECRET_TERMINAL,
  ErrorCode,
  type Event,
  newId,
  SecretRequest,
  SecretUse,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  drainEvents,
  nextEvents,
  type StreamHub,
  startStreamHub,
  subscribe,
} from "../../testing/stream/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { canDeliverEvent, createEventStream } from "./event-stream.ts";

let hub: StreamHub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

const seqs = (events: Event[]) => events.map((e) => e.seq);

/** A message.created event for the tenant's conversation with the given text. */
function messageEvent(h: StreamHub, who: "alice" | "bob", text: string) {
  const t = h[who];
  return {
    type: "message.created" as const,
    data: { message: { ...t.message, id: newId("message"), text } },
  };
}

describe("subscribe and replay", () => {
  test("replies with the head first, then replays everything after the cursor in order", async () => {
    hub = await startStreamHub();
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "two"));
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "three"));
    const alice = await hub.client("alice");

    const res = await subscribe(alice, 0);
    expect(res).toMatchObject({ result: { headSeq: 3 } });
    expect(seqs(await nextEvents(alice, 3))).toEqual([1, 2, 3]);
  });

  test("resuming from a cursor sends only newer events", async () => {
    hub = await startStreamHub();
    for (const t of ["a", "b", "c"]) {
      hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", t));
    }
    const alice = await hub.client("alice");
    await subscribe(alice, 2);
    expect(seqs(await nextEvents(alice, 2))).toEqual([3, 4]);
    expect(await drainEvents(alice)).toEqual([]);
  });

  test("goes live after the replay: new events arrive without re-subscribing", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    expect(await drainEvents(alice)).toEqual([]);
    const sent = hub.stream.publish(
      hub.alice.user.id,
      messageEvent(hub, "alice", "live"),
    );
    expect(await nextEvents(alice, 1)).toEqual([sent]);
  });

  test("a cursor ahead of the log is CursorExpired, so the client starts over", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    const res = await subscribe(alice, 99);
    expect("error" in res && res.error.code).toBe(ErrorCode.CursorExpired);
    expect(hub.stream.subscriberCount()).toBe(0);
  });

  test("events published during a long replay are neither lost nor sent twice", async () => {
    hub = await startStreamHub({ replayPageSize: 3 });
    for (let i = 0; i < 20; i++) {
      hub.stream.publish(
        hub.alice.user.id,
        messageEvent(hub, "alice", `old ${i}`),
      );
    }
    const alice = await hub.client("alice");
    await subscribe(alice, 0);
    // Interleave live publishes with the paged replay.
    for (let i = 0; i < 10; i++) {
      hub.stream.publish(
        hub.alice.user.id,
        messageEvent(hub, "alice", `new ${i}`),
      );
      await new Promise((r) => setTimeout(r, 0));
    }
    const got = await nextEvents(alice, 31);
    expect(seqs(got)).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
    expect(await drainEvents(alice)).toEqual([]);
  });

  test("every connection of a user gets the event, and only once", async () => {
    hub = await startStreamHub();
    const phone = await hub.client("alice");
    const laptop = await hub.client("alice");
    await subscribe(phone, 1);
    await subscribe(laptop, 1);
    expect(hub.stream.subscriberCount(hub.alice.user.id)).toBe(2);
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "x"));
    expect(seqs(await drainEvents(phone))).toEqual([2]);
    expect(seqs(await drainEvents(laptop))).toEqual([2]);
  });

  test("subscribing again on the same connection restarts from the new cursor", async () => {
    hub = await startStreamHub();
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "two"));
    const alice = await hub.client("alice");
    await subscribe(alice, 2);
    expect(await drainEvents(alice)).toEqual([]);
    await subscribe(alice, 0);
    expect(seqs(await nextEvents(alice, 2))).toEqual([1, 2]);
    expect(hub.stream.subscriberCount()).toBe(1);
  });

  test("closing the connection removes the subscription", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    alice.close();
    await alice.closed();
    for (let i = 0; i < 50 && hub.stream.subscriberCount() > 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(hub.stream.subscriberCount()).toBe(0);
    // Publishing with nobody listening is fine.
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "x"));
  });

  test("a connection that never subscribed receives no events", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "x"));
    expect(await drainEvents(alice)).toEqual([]);
  });
});

describe("commit", () => {
  test("state and events land together, and events go out only after the commit", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    const title = hub.stream.commit((emit) => {
      const c = h.storage.conversations.update(
        h.alice.user.id,
        h.alice.conversation.id,
        { title: "renamed" },
      );
      if (!c) throw new Error("missing");
      emit(h.alice.user.id, {
        type: "conversation.updated",
        data: { conversation: c },
      });
      return c.title;
    });
    expect(title).toBe("renamed");
    const [e] = await nextEvents(alice, 1);
    expect(e?.type).toBe("conversation.updated");
  });

  test("a failed commit stores nothing and sends nothing", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    expect(() =>
      h.stream.commit((emit) => {
        emit(h.alice.user.id, messageEvent(h, "alice", "phantom"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(hub.storage.events.headSeq(hub.alice.user.id)).toBe(1);
    expect(await drainEvents(alice)).toEqual([]);
  });

  test("refuses to run inside another transaction, where fan-out would precede the commit", () => {
    const storage = memoryStorage();
    const t = seedTenant(storage, "solo");
    const stream = createEventStream({ storage, logger: captureLogs().logger });
    const outer = storage.db.transaction(() =>
      stream.publish(t.user.id, {
        type: "message.created",
        data: { message: t.message },
      }),
    );
    expect(() => outer()).toThrow("outermost transaction");
    expect(storage.events.headSeq(t.user.id)).toBe(1);
  });

  test("ts defaults to the injected clock", () => {
    const storage = memoryStorage();
    const t = seedTenant(storage, "solo");
    const stream = createEventStream({
      storage,
      logger: captureLogs().logger,
      now: () => T0 + 42,
    });
    const e = stream.publish(t.user.id, {
      type: "message.created",
      data: { message: t.message },
    });
    expect(e.ts).toBe(T0 + 42);
    expect(e.seq).toBe(2);
  });
});

describe("deleting a conversation (G7)", () => {
  test("purges its events, keeps seq increasing, and replays only the tombstone", async () => {
    hub = await startStreamHub();
    const id = hub.alice.user.id;
    hub.stream.publish(id, messageEvent(hub, "alice", "secret plans"));
    const live = await hub.client("alice");
    await subscribe(live, 2);

    expect(hub.stream.deleteConversation(id, hub.alice.conversation.id)).toBe(
      true,
    );
    const [tombstone] = await nextEvents(live, 1);
    expect(tombstone).toMatchObject({
      seq: 3,
      type: "conversation.deleted",
      data: { conversationId: hub.alice.conversation.id },
    });

    const fresh = await hub.client("alice");
    await subscribe(fresh, 0);
    const replayed = await nextEvents(fresh, 1);
    expect(replayed).toEqual([tombstone as Event]);
    expect(fresh.received.join("\n")).not.toContain("secret plans");
    expect(
      hub.storage.conversations.get(id, hub.alice.conversation.id),
    ).toBeNull();
  });

  test("another user's conversation is not deleted and nothing is emitted", async () => {
    hub = await startStreamHub();
    const bob = await hub.client("bob");
    await subscribe(bob, 1);
    expect(
      hub.stream.deleteConversation(hub.alice.user.id, hub.bob.conversation.id),
    ).toBe(false);
    expect(
      hub.storage.conversations.get(hub.bob.user.id, hub.bob.conversation.id),
    ).not.toBeNull();
    expect(hub.storage.events.headSeq(hub.alice.user.id)).toBe(1);
    expect(await drainEvents(bob)).toEqual([]);
  });

  test("a tombstone can't be published directly", () => {
    const storage = memoryStorage();
    const t = seedTenant(storage, "solo");
    const stream = createEventStream({ storage, logger: captureLogs().logger });
    expect(() =>
      stream.publish(t.user.id, {
        type: "conversation.deleted",
        data: { conversationId: t.conversation.id },
      }),
    ).toThrow("deleteConversation");
  });
});

describe("device events (PR-27)", () => {
  test("go to the owner and to sharees, and a sharee doesn't learn who else it's shared with", async () => {
    hub = await startStreamHub();
    const { alice, bob, storage } = hub;
    const device = storage.devices.update(alice.user.id, alice.device.id, {
      sharedWith: [bob.user.id],
    });
    if (!device) throw new Error("missing device");

    const bobSock = await hub.client("bob");
    await subscribe(bobSock, 1);
    hub.stream.commit((emit) => {
      emit(alice.user.id, { type: "device.updated", data: { device } });
      emit(bob.user.id, { type: "device.updated", data: { device } });
    });
    const [seen] = await nextEvents(bobSock, 1);
    expect(
      seen?.type === "device.updated" && seen.data.device.sharedWith,
    ).toEqual([]);
    const ownerCopy = storage.events.list(alice.user.id).at(-1);
    expect(
      ownerCopy?.type === "device.updated" && ownerCopy.data.device.sharedWith,
    ).toEqual([bob.user.id]);
  });

  test("are refused for a user who can't see the device", () => {
    const storage = memoryStorage();
    const a = seedTenant(storage, "a");
    const b = seedTenant(storage, "b");
    const stream = createEventStream({ storage, logger: captureLogs().logger });
    expect(() =>
      stream.publish(b.user.id, {
        type: "device.status",
        data: { deviceId: a.device.id, status: "online" },
      }),
    ).toThrow("can't see the device");
    expect(storage.events.headSeq(b.user.id)).toBe(1);
  });
});

describe("review regressions (H-03 security review)", () => {
  test("1: a log bigger than the socket's buffer limit replays in full instead of killing the session", async () => {
    hub = await startStreamHub();
    const big = "x".repeat(60_000);
    for (let i = 0; i < 400; i++) {
      hub.stream.publish(
        hub.alice.user.id,
        messageEvent(hub, "alice", `${i}${big}`),
      );
    }
    const alice = await hub.client("alice");
    await subscribe(alice, 0);
    const got = await nextEvents(alice, 401, 30_000);
    expect(got.at(-1)?.seq).toBe(401);
    expect(alice.closeInfo).toBeUndefined();
  }, 40_000);

  test("2: an event too big for one frame is refused before it is stored, and the stream keeps flowing", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    const step = { ...h.alice.steps[1], args: { blob: "y".repeat(2_000_000) } };
    expect(() =>
      h.stream.publish(h.alice.user.id, {
        type: "trace.step",
        data: { step } as never,
      }),
    ).toThrow("too large");
    expect(hub.storage.events.headSeq(hub.alice.user.id)).toBe(1);
    const next = hub.stream.publish(
      hub.alice.user.id,
      messageEvent(hub, "alice", "after"),
    );
    expect(await nextEvents(alice, 1)).toEqual([next]);
  });

  test("3: an event from a rolled-back savepoint never reaches a client, and the real one does", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    h.stream.commit((emit) => {
      try {
        h.storage.db.transaction(() => {
          emit(h.alice.user.id, messageEvent(h, "alice", "PHANTOM"));
          throw new Error("inner step failed");
        })();
      } catch {
        // the caller recovers and carries on
      }
      emit(h.alice.user.id, messageEvent(h, "alice", "REAL"));
    });
    const got = await drainEvents(alice);
    expect(seqs(got)).toEqual([2]);
    expect(JSON.stringify(got)).toContain("REAL");
    expect(alice.received.join("\n")).not.toContain("PHANTOM");
  });

  test("4: an async commit callback is refused, and nothing it emits later escapes fan-out", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    expect(() =>
      h.stream.commit(async (emit) => {
        await 0;
        emit(h.alice.user.id, messageEvent(h, "alice", "late"));
      }),
    ).toThrow("synchronous");
    await new Promise((r) => setTimeout(r, 10));
    expect(hub.storage.events.headSeq(hub.alice.user.id)).toBe(1);
    hub.stream.publish(hub.alice.user.id, messageEvent(hub, "alice", "next"));
    expect(seqs(await drainEvents(alice))).toEqual([2]);
  });

  test("5: nothing about a deleted conversation can enter the log after its tombstone", async () => {
    hub = await startStreamHub();
    const { alice, stream } = hub;
    stream.deleteConversation(alice.user.id, alice.conversation.id);
    for (const event of [
      messageEvent(hub, "alice", "RESURRECTED"),
      {
        type: "conversation.updated" as const,
        data: { conversation: alice.conversation },
      },
      { type: "run.updated" as const, data: { run: alice.run } },
      { type: "trace.step" as const, data: { step: alice.steps[0] as never } },
    ]) {
      expect(() => stream.publish(alice.user.id, event)).toThrow(
        "doesn't have",
      );
    }
    const sock = await hub.client("alice");
    await subscribe(sock, 0);
    expect((await drainEvents(sock)).map((e) => e.type)).toEqual([
      "conversation.deleted",
    ]);
  });

  test("6: an ex-sharee's replay no longer includes the device", async () => {
    hub = await startStreamHub();
    const { alice, bob, storage, stream } = hub;
    const device = storage.devices.update(alice.user.id, alice.device.id, {
      sharedWith: [bob.user.id],
    });
    if (!device) throw new Error("missing device");
    stream.publish(bob.user.id, { type: "device.updated", data: { device } });
    storage.devices.update(alice.user.id, alice.device.id, { sharedWith: [] });

    const sock = await hub.client("bob");
    await subscribe(sock, 0);
    const replayed = await drainEvents(sock);
    expect(replayed.map((e) => e.type)).toEqual(["message.created"]);
    expect(sock.received.join("\n")).not.toContain(alice.device.id);
  });

  test("7: revoking a shared device works when sharees are told first, in the same commit", () => {
    const storage = memoryStorage();
    const a = seedTenant(storage, "a");
    const b = seedTenant(storage, "b");
    const shared = storage.devices.update(a.user.id, a.device.id, {
      sharedWith: [b.user.id],
    });
    if (!shared) throw new Error("missing");
    const stream = createEventStream({ storage, logger: captureLogs().logger });
    const revoked = { ...shared, revokedAt: T0 + 5 };
    stream.commit((emit) => {
      // Sharees first: after the revoke they can no longer see the device.
      emit(b.user.id, { type: "device.updated", data: { device: revoked } });
      storage.devices.update(a.user.id, a.device.id, { revokedAt: T0 + 5 });
      emit(a.user.id, { type: "device.updated", data: { device: revoked } });
    });
    expect(storage.devices.get(a.user.id, a.device.id)?.revokedAt).toBe(T0 + 5);
    expect(storage.events.headSeq(b.user.id)).toBe(2);
  });

  test("8: a failed send ends the subscription and closes the connection, never a silent gap", async () => {
    const storage = memoryStorage();
    const t = seedTenant(storage, "solo");
    const { logger, lines } = captureLogs();
    const stream = createEventStream({ storage, logger });
    let closedWith: number | undefined;
    const conn = {
      id: 987_654,
      identity: { role: "client", userId: t.user.id, user: t.user },
      closed: false,
      sendEncoded: () => false,
      backpressured: () => false,
      drained: async () => {},
      close(code: number) {
        closedWith = code;
        this.closed = true;
      },
    };
    const subscribeFn = stream.handler.client?.methods?.["client.subscribe"];
    if (!subscribeFn) throw new Error("no subscribe");
    subscribeFn(conn as never, { cursor: 0 });
    await new Promise((r) => setTimeout(r, 20));
    expect(closedWith).toBe(1011);
    expect(stream.subscriberCount()).toBe(0);
    expect(lines.join("\n")).toContain("send failed");
  });
});

test("only the event stream appends to the event log, so nothing bypasses its checks and fan-out", async () => {
  const { Glob } = await import("bun");
  const offenders: string[] = [];
  for await (const found of new Glob("**/*.ts").scan({
    cwd: `${import.meta.dir}/..`,
  })) {
    // Glob answers with the OS separator; the allow-list below is written with `/`.
    const file = found.replaceAll("\\", "/");
    if (
      file.endsWith(".test.ts") ||
      file === "storage/testing.ts" ||
      file === "stream/event-stream.ts"
    )
      continue;
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    if (/events\.append\(/.test(text)) offenders.push(file);
  }
  expect(offenders).toEqual([]);
});

describe("re-review regressions (H-03)", () => {
  test("2b: catching the size refusal and retrying smaller leaves only the small event in the log", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    const step = (n: number) =>
      ({
        type: "trace.step",
        data: { step: { ...h.alice.steps[1], args: { blob: "y".repeat(n) } } },
      }) as never;
    h.stream.commit((emit) => {
      try {
        emit(h.alice.user.id, step(2_000_000));
      } catch {
        emit(h.alice.user.id, step(1000));
      }
    });
    expect(
      hub.storage.events.list(hub.alice.user.id).map((e) => e.seq),
    ).toEqual([1, 2]);
    expect(seqs(await drainEvents(alice))).toEqual([2]);
    const fresh = await hub.client("alice");
    await subscribe(fresh, 0);
    expect(seqs(await nextEvents(fresh, 2))).toEqual([1, 2]);
    expect(fresh.closeInfo).toBeUndefined();
  });

  test("N2: headSeq is a seq the client will actually receive, even when replay skips the tail", async () => {
    hub = await startStreamHub();
    const { alice, bob, storage, stream } = hub;
    storage.devices.update(alice.user.id, alice.device.id, {
      sharedWith: [bob.user.id],
    });
    stream.publish(bob.user.id, {
      type: "device.status",
      data: { deviceId: alice.device.id, status: "online" },
    });
    storage.devices.update(alice.user.id, alice.device.id, { sharedWith: [] });

    const fresh = await hub.client("bob");
    expect(await subscribe(fresh, 0)).toMatchObject({ result: { headSeq: 1 } });
    // A client that already had seq 2 is not sent backwards or reset.
    const old = await hub.client("bob");
    expect(await subscribe(old, 2)).toMatchObject({ result: { headSeq: 2 } });
  });
});

describe("the post-commit observer (H-31)", () => {
  test("sees the events a commit wrote, and a throw in it never fails the write", () => {
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Sarel", "owner");
    const { lines, logger } = captureLogs();
    const seen: Event[][] = [];
    const stream = createEventStream({
      storage,
      logger,
      onEvents: (_userId, events) => {
        seen.push([...events]);
        throw new Error("observer boom");
      },
    });
    const before = storage.events.list(owner.user.id).length;
    const event = stream.publish(owner.user.id, {
      type: "message.created",
      data: { message: owner.message },
    });
    expect(event.seq).toBe(before + 1);
    // The commit stands and is replayable, despite the observer throwing.
    expect(storage.events.list(owner.user.id)).toHaveLength(before + 1);
    expect(seen.map((e) => e.map((x) => x.seq))).toEqual([[event.seq]]);
    expect(lines.some((l) => l.includes("observer"))).toBe(true);
  });
});

/*
 * OB-92 (Sol's review of #556): a client from before OB-92 parses `secret.*` events with a
 * `SecretUse` that has no `terminal` member, and five frames it can't parse close its
 * connection. The Hub sends a terminal card only to a client whose hello says it can show
 * one; an older client of the same user still gets everything else, in order.
 */
describe("terminal secret cards and older clients (OB-92)", () => {
  /** The `SecretRequest` an older client parses with: every use but `terminal`. */
  const OldSecretRequest = SecretRequest.extend({
    use: z.discriminatedUnion(
      "kind",
      SecretUse.options.filter(
        (o) => o.shape.kind.value !== "terminal",
      ) as unknown as Parameters<typeof z.discriminatedUnion>[1],
    ),
  });

  const terminalCard = (h: StreamHub) => ({
    type: "secret.requested" as const,
    data: {
      request: {
        ...f.secretRequest,
        userId: h.alice.user.id,
        botId: h.alice.bot.id,
        runId: h.alice.run.id,
        conversationId: h.alice.conversation.id,
        use: {
          kind: "terminal" as const,
          sessionId: "term_aaaaaaaaaaaaaaaaaaaaaaaaaa",
          deviceId: h.alice.device.id,
          command: "sudo -v",
        },
      },
    },
  });

  test("the older schema really can't parse a terminal card", () => {
    const request = {
      ...f.secretRequest,
      use: {
        kind: "terminal",
        sessionId: "term_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        deviceId: f.pc.id,
      },
    };
    expect(SecretRequest.safeParse(request).success).toBe(true);
    expect(OldSecretRequest.safeParse(request).success).toBe(false);
    // A card it can parse still parses.
    expect(OldSecretRequest.safeParse(f.secretRequest).success).toBe(true);
  });

  test("a client without the feature gets no terminal card, live or replayed, and goes live", async () => {
    hub = await startStreamHub();
    const h = hub;
    // In the log before it subscribes, and last, so headSeq must skip it too.
    h.stream.publish(h.alice.user.id, messageEvent(h, "alice", "before"));
    h.stream.publish(h.alice.user.id, terminalCard(h));

    const old = await h.client("alice");
    const res = await subscribe(old, 0);
    // headSeq is the last event this client will get (the seed's and "before"), not the card.
    expect(res).toMatchObject({ result: { headSeq: 2 } });
    const replayed = await nextEvents(old, 2);
    expect(replayed.map((e) => e.type)).not.toContain("secret.requested");

    const current = await h.client("alice", [CLIENT_FEATURE_SECRET_TERMINAL]);
    expect(await subscribe(current, 0)).toMatchObject({
      result: { headSeq: 3 },
    });
    const all = await nextEvents(current, 3);
    expect(all.at(-1)?.type).toBe("secret.requested");

    // Live: the card goes only to the current client; the message after it to both.
    h.stream.publish(h.alice.user.id, terminalCard(h));
    const after = h.stream.publish(
      h.alice.user.id,
      messageEvent(h, "alice", "after"),
    );
    expect(await nextEvents(old, 1)).toEqual([after]);
    expect(await drainEvents(old)).toEqual([]);
    const live = await nextEvents(current, 2);
    expect(live.map((e) => e.type)).toEqual([
      "secret.requested",
      "message.created",
    ]);

    // Everything the older client got, it can parse with its own schema.
    for (const event of [...replayed, after]) {
      if (
        event.type === "secret.requested" ||
        event.type === "secret.resolved"
      ) {
        expect(OldSecretRequest.safeParse(event.data.request).success).toBe(
          true,
        );
      }
    }
  });
});

describe("run-scoped sudo secret cards and older clients (OB-95)", () => {
  const sudoCard = (
    h: StreamHub,
  ): Parameters<StreamHub["stream"]["publish"]>[1] => ({
    type: "secret.requested",
    data: {
      request: {
        ...f.secretRequest,
        id: newId("secretRequest"),
        userId: h.alice.user.id,
        botId: h.alice.bot.id,
        runId: h.alice.run.id,
        conversationId: h.alice.conversation.id,
        use: { kind: "sudo", deviceId: h.alice.device.id },
      },
    },
  });

  test("a client without secret.sudo gets no sudo card (live or replayed) and hasClientFeature tracks live clients", async () => {
    hub = await startStreamHub();
    const h = hub;
    h.stream.publish(h.alice.user.id, messageEvent(h, "alice", "before"));
    h.stream.publish(h.alice.user.id, sudoCard(h));

    const old = await h.client("alice", [CLIENT_FEATURE_SECRET_TERMINAL]);
    expect(await subscribe(old, 0)).toMatchObject({ result: { headSeq: 2 } });
    const replayed = await nextEvents(old, 2);
    expect(replayed.map((e) => e.type)).not.toContain("secret.requested");
    expect(
      h.stream.hasClientFeature(h.alice.user.id, CLIENT_FEATURE_SECRET_SUDO),
    ).toBe(false);

    const current = await h.client("alice", [
      CLIENT_FEATURE_SECRET_TERMINAL,
      CLIENT_FEATURE_SECRET_SUDO,
    ]);
    expect(await subscribe(current, 0)).toMatchObject({
      result: { headSeq: 3 },
    });
    expect(
      h.stream.hasClientFeature(h.alice.user.id, CLIENT_FEATURE_SECRET_SUDO),
    ).toBe(true);
    const all = await nextEvents(current, 3);
    expect(all.at(-1)?.type).toBe("secret.requested");

    h.stream.publish(h.alice.user.id, sudoCard(h));
    const after = h.stream.publish(
      h.alice.user.id,
      messageEvent(h, "alice", "after"),
    );
    expect(await nextEvents(old, 1)).toEqual([after]);
    expect(await drainEvents(old)).toEqual([]);
    const live = await nextEvents(current, 2);
    expect(live.map((e) => e.type)).toEqual([
      "secret.requested",
      "message.created",
    ]);
  });

  test("client.subscribe returns authoritative deviceIds and replays device.deleted after deletion", async () => {
    hub = await startStreamHub();
    const h = hub;
    const deleted = h.alice.device.id;
    h.storage.devices.delete(h.alice.user.id, deleted);
    h.stream.publish(h.alice.user.id, {
      type: "device.deleted",
      data: { deviceId: deleted },
    });

    const alice = await h.client("alice");
    const res = await subscribe(alice, 0);
    expect(res).toMatchObject({
      result: { headSeq: 2, deviceIds: [] },
    });
    const events = await nextEvents(alice, 2);
    expect(events.map((e) => e.type)).toContain("device.deleted");
  });

  test("includeTraces: 'live' skips historical trace.step replay but delivers live trace.step events", async () => {
    hub = await startStreamHub();
    const h = hub;
    const run = h.storage.runs.create(h.alice.user.id, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "user",
      startedAt: T0,
    });
    const makeTraceEvent = (index: number, text: string) => ({
      type: "trace.step" as const,
      data: {
        step: {
          id: newId("traceStep"),
          userId: h.alice.user.id,
          runId: run.id,
          conversationId: h.alice.conversation.id,
          index,
          kind: "reasoning" as const,
          text,
          startedAt: T0 + index,
        },
      },
    });

    // Historical events: seq 1 (seeded), seq 2 (msg), seq 3 (trace), seq 4 (trace)
    const histMsg = h.stream.publish(
      h.alice.user.id,
      messageEvent(h, "alice", "hello"),
    );
    h.stream.publish(h.alice.user.id, makeTraceEvent(0, "historical 0"));
    h.stream.publish(h.alice.user.id, makeTraceEvent(1, "historical 1"));

    const alice = await h.client("alice");
    const res = await subscribe(alice, 0, "live");
    // Trailing historical trace.step events (3, 4) are skipped, so headSeq is 2.
    expect(res).toMatchObject({ result: { headSeq: histMsg.seq } });
    const replayed = await nextEvents(alice, 2);
    expect(replayed.map((e) => e.type)).not.toContain("trace.step");
    expect(replayed.at(-1)?.seq).toBe(histMsg.seq);
    expect(await drainEvents(alice)).toEqual([]);

    // Live trace.step committed after subscribe MUST arrive!
    const liveTrace = h.stream.publish(
      h.alice.user.id,
      makeTraceEvent(2, "live step"),
    );
    const liveEvents = await nextEvents(alice, 1);
    expect(liveEvents).toEqual([liveTrace]);
  });

  test("includeTraces: 'none' suppresses both historical and live trace.step events", async () => {
    hub = await startStreamHub();
    const h = hub;
    const run = h.storage.runs.create(h.alice.user.id, {
      id: newId("run"),
      conversationId: h.alice.conversation.id,
      botId: h.alice.bot.id,
      status: "running",
      trigger: "user",
      startedAt: T0,
    });
    const traceInput = (index: number) => ({
      type: "trace.step" as const,
      data: {
        step: {
          id: newId("traceStep"),
          userId: h.alice.user.id,
          runId: run.id,
          conversationId: h.alice.conversation.id,
          index,
          kind: "note" as const,
          text: `step ${index}`,
          level: "info" as const,
          startedAt: T0 + index,
        },
      },
    });
    h.stream.publish(h.alice.user.id, traceInput(0));
    const alice = await h.client("alice");
    const res = await subscribe(alice, 0, "none");
    expect(res).toMatchObject({ result: { headSeq: 1 } });
    expect((await nextEvents(alice, 1)).map((e) => e.seq)).toEqual([1]);

    // Live trace.step is suppressed, while subsequent message.created arrives.
    h.stream.publish(h.alice.user.id, traceInput(1));
    const msg = h.stream.publish(
      h.alice.user.id,
      messageEvent(h, "alice", "after suppressed trace"),
    );
    expect(await nextEvents(alice, 1)).toEqual([msg]);
    expect(await drainEvents(alice)).toEqual([]);
  });

  test("post-delete secret.requested, secret.resolved, and task.updated are refused", async () => {
    hub = await startStreamHub();
    const h = hub;
    const deletedConvId = h.alice.conversation.id;
    expect(h.stream.deleteConversation(h.alice.user.id, deletedConvId)).toBe(
      true,
    );

    const req = {
      ...f.secretRequest,
      id: newId("secretRequest"),
      userId: h.alice.user.id,
      botId: h.alice.bot.id,
      runId: h.alice.run.id,
      conversationId: deletedConvId,
    };
    expect(() =>
      h.stream.publish(h.alice.user.id, {
        type: "secret.requested",
        data: { request: req },
      }),
    ).toThrow("refusing an event for a conversation the user doesn't have");

    expect(() =>
      h.stream.publish(h.alice.user.id, {
        type: "secret.resolved",
        data: { request: { ...req, status: "cancelled" } },
      }),
    ).toThrow("refusing an event for a conversation the user doesn't have");

    expect(() =>
      h.stream.publish(h.alice.user.id, {
        type: "task.updated",
        data: {
          task: {
            id: newId("task"),
            userId: h.alice.user.id,
            botId: h.alice.bot.id,
            conversationId: deletedConvId,
            title: "Orphaned task",
            prompt: "Should be refused",
            state: "working",
            createdBy: { kind: "user" },
            createdAt: T0,
            updatedAt: T0,
          },
        },
      }),
    ).toThrow("refusing an event for a conversation the user doesn't have");
  });

  test("headSeq stays accurate past 2,000 trailing filtered events", async () => {
    hub = await startStreamHub();
    const h = hub;
    const deliverable = h.stream.publish(
      h.alice.user.id,
      messageEvent(h, "alice", "deliverable before 2100 filtered events"),
    );

    // Append 2,100 sudo secret.requested events directly in one transaction (unreadable for client without secret.sudo).
    h.stream.commit((emit) => {
      for (let i = 0; i < 2_100; i++) {
        emit(h.alice.user.id, {
          type: "secret.requested",
          data: {
            request: {
              ...f.secretRequest,
              id: newId("secretRequest"),
              userId: h.alice.user.id,
              botId: h.alice.bot.id,
              runId: h.alice.run.id,
              conversationId: h.alice.conversation.id,
              use: { kind: "sudo", deviceId: h.alice.device.id },
            },
          },
        });
      }
    });

    const rawCounter = h.storage.events.headSeq(h.alice.user.id);
    expect(rawCounter).toBeGreaterThan(2_100);

    // Client without secret.sudo must get deliverable.seq (NOT rawCounter).
    const legacy = await h.client("alice", []);
    const res0 = await subscribe(legacy, 0);
    expect(res0).toMatchObject({ result: { headSeq: deliverable.seq } });
    const replayed = await nextEvents(legacy, 2);
    expect(replayed.at(-1)?.seq).toBe(deliverable.seq);
    expect(await drainEvents(legacy)).toEqual([]);

    // Resuming from deliverable.seq must return cursor (deliverable.seq), not rawCounter.
    const legacy2 = await h.client("alice", []);
    const resAtDeliverable = await subscribe(legacy2, deliverable.seq);
    expect(resAtDeliverable).toMatchObject({
      result: { headSeq: deliverable.seq },
    });
    expect(await drainEvents(legacy2)).toEqual([]);

    // Client WITH secret.sudo gets rawCounter as headSeq.
    const modern = await h.client("alice", [CLIENT_FEATURE_SECRET_SUDO]);
    const resModern = await subscribe(modern, rawCounter - 1);
    expect(resModern).toMatchObject({ result: { headSeq: rawCounter } });
  });

  test("emitLive enforces device visibility and unreadable secret feature filters", async () => {
    hub = await startStreamHub();
    const h = hub;
    const oldClient = await h.client("alice", []);
    const liveClient = await h.client("alice", [
      CLIENT_FEATURE_RUN_TEXT,
      CLIENT_FEATURE_SECRET_SUDO,
      CLIENT_FEATURE_SECRET_TERMINAL,
    ]);
    await subscribe(oldClient, 1);
    await subscribe(liveClient, 1);
    expect(await drainEvents(oldClient)).toEqual([]);
    expect(await drainEvents(liveClient)).toEqual([]);

    // 1. Live run.text arrives ONLY on clients advertising CLIENT_FEATURE_RUN_TEXT.
    h.stream.emitLive?.(h.alice.user.id, {
      type: "run.text",
      data: {
        runId: h.alice.run.id,
        conversationId: h.alice.conversation.id,
        text: "streaming draft",
      },
    });

    // 2. Invisible device events and unreadable secret cards via emitLive are never sent.
    h.stream.emitLive?.(h.alice.user.id, {
      type: "device.status",
      data: { deviceId: h.bob.device.id, status: "online" },
    });
    h.stream.emitLive?.(h.alice.user.id, {
      type: "secret.requested",
      data: {
        request: {
          ...f.secretRequest,
          id: newId("secretRequest"),
          userId: h.alice.user.id,
          botId: h.alice.bot.id,
          runId: h.alice.run.id,
          conversationId: h.alice.conversation.id,
          use: { kind: "sudo", deviceId: h.alice.device.id },
        },
      },
    });

    const liveEvents = await nextEvents(liveClient, 1);
    expect(liveEvents.map((e) => e.type)).toEqual(["run.text"]);
    expect(await drainEvents(liveClient)).toEqual([]);
    expect(await drainEvents(oldClient)).toEqual([]);

    // 3. Shared visibility gate used by emitLive/replay enforces deviceOf & unreadable filters.
    const oldSub = {
      conn: { hello: { features: [] } },
      includeTraces: "all" as const,
    };
    const sudoSub = {
      conn: { hello: { features: [CLIENT_FEATURE_SECRET_SUDO] } },
      includeTraces: "all" as const,
    };
    const termSub = {
      conn: { hello: { features: [CLIENT_FEATURE_SECRET_TERMINAL] } },
      includeTraces: "all" as const,
    };
    const sudoReq = {
      type: "secret.requested" as const,
      data: {
        request: {
          ...f.secretRequest,
          id: newId("secretRequest"),
          userId: h.alice.user.id,
          botId: h.alice.bot.id,
          runId: h.alice.run.id,
          conversationId: h.alice.conversation.id,
          use: { kind: "sudo" as const, deviceId: h.alice.device.id },
        },
      },
    };
    const termRes = {
      type: "secret.resolved" as const,
      data: {
        request: {
          ...f.secretRequest,
          id: newId("secretRequest"),
          userId: h.alice.user.id,
          botId: h.alice.bot.id,
          runId: h.alice.run.id,
          conversationId: h.alice.conversation.id,
          use: {
            kind: "terminal" as const,
            deviceId: h.alice.device.id,
            sessionId: "s1",
          },
        },
      },
    };
    const devStatus = {
      type: "device.status" as const,
      data: { deviceId: h.bob.device.id, status: "online" as const },
    };

    expect(canDeliverEvent(oldSub, sudoReq, () => true)).toBe(false);
    expect(canDeliverEvent(sudoSub, sudoReq, () => true)).toBe(true);
    expect(canDeliverEvent(oldSub, termRes, () => true)).toBe(false);
    expect(canDeliverEvent(termSub, termRes, () => true)).toBe(true);
    expect(canDeliverEvent(oldSub, devStatus, () => false)).toBe(false);
    expect(canDeliverEvent(oldSub, devStatus, () => true)).toBe(true);
  });
});
