/**
 * H-03 abuse cases: the client event stream must only ever carry the authenticated user's
 * own log (INV-05, PR-20, PR-21), and deleted content must not come back (G7).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  drainEvents,
  nextEvents,
  type StreamHub,
  startStreamHub,
  subscribe,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  encodeRequest,
  newId,
} from "@bokybot/protocol";

let hub: StreamHub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

function aliceSecret(h: StreamHub, text: string) {
  return h.stream.publish(h.alice.user.id, {
    type: "message.created",
    data: { message: { ...h.alice.message, id: newId("message"), text } },
  });
}

describe("cross-user isolation", () => {
  test("bob replaying from 0 and listening live never receives a byte of alice's log", async () => {
    hub = await startStreamHub();
    aliceSecret(hub, "ALICE-SECRET-1");
    const bob = await hub.client("bob");
    await subscribe(bob, 0);
    const replayed = await drainEvents(bob);
    aliceSecret(hub, "ALICE-SECRET-2");
    const live = await drainEvents(bob);

    // Bob sees exactly his own seeded event, and nothing that names alice.
    expect(replayed.map((e) => e.type)).toEqual(["message.created"]);
    expect(live).toEqual([]);
    const wire = bob.received.join("\n");
    for (const needle of [
      "ALICE-SECRET",
      hub.alice.user.id,
      hub.alice.conversation.id,
    ]) {
      expect(wire).not.toContain(needle);
    }
  });

  test("a userId smuggled into client.subscribe is ignored: the stream stays the caller's", async () => {
    hub = await startStreamHub();
    aliceSecret(hub, "ALICE-SECRET");
    const bob = await hub.client("bob");
    const params = { cursor: 0, userId: hub.alice.user.id } as unknown as {
      cursor: number;
    };
    bob.send(encodeRequest(ClientToHub, "client.subscribe", 7, params));
    const events = await nextEvents(bob, 1);
    expect(
      events[0]?.type === "message.created" && events[0].data.message.userId,
    ).toBe(hub.bob.user.id);
    expect(await drainEvents(bob)).toEqual([]);
    expect(bob.received.join("\n")).not.toContain("ALICE-SECRET");
  });

  test("bob's head reveals nothing about how busy alice is", async () => {
    hub = await startStreamHub();
    for (let i = 0; i < 25; i++) aliceSecret(hub, `noise ${i}`);
    const bob = await hub.client("bob");
    expect(await subscribe(bob, 0)).toEqual({ result: { headSeq: 1 } });
  });

  test("an event carrying another user's entity is refused before it is stored or sent", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    await subscribe(alice, 1);
    const h = hub;
    expect(() =>
      h.stream.publish(h.alice.user.id, {
        type: "message.created",
        data: { message: h.bob.message },
      }),
    ).toThrow();
    expect(hub.storage.events.headSeq(hub.alice.user.id)).toBe(1);
    expect(await drainEvents(alice)).toEqual([]);
  });

  test("device events stop once a share is revoked", async () => {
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
    expect(() =>
      stream.publish(bob.user.id, {
        type: "device.status",
        data: { deviceId: alice.device.id, status: "offline" },
      }),
    ).toThrow();
    expect(storage.events.headSeq(bob.user.id)).toBe(2);
  });
});

describe("hostile cursors and subscriptions", () => {
  test("malformed cursors are InvalidParams; a cursor past the head is CursorExpired", async () => {
    hub = await startStreamHub();
    // A fresh connection each time: repeated invalid frames get a socket closed (strikes).
    for (const cursor of [-1, 1.5, "0", null, 2 ** 60, Number.NaN]) {
      const bob = await hub.client("bob");
      const raw = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "client.subscribe",
        params: { cursor },
      });
      bob.send(raw);
      const frame = await bob.expectResponse(1);
      expect(frame.kind === "error" && frame.error.code).toBe(
        ErrorCode.InvalidParams,
      );
    }
    const bob = await hub.client("bob");
    const res = await subscribe(bob, Number.MAX_SAFE_INTEGER);
    expect("error" in res && res.error.code).toBe(ErrorCode.CursorExpired);
    expect(hub.stream.subscriberCount()).toBe(0);
  });

  test("re-subscribing in a loop never multiplies the subscription or duplicates events", async () => {
    hub = await startStreamHub();
    const alice = await hub.client("alice");
    for (let i = 0; i < 20; i++) await subscribe(alice, 1);
    expect(hub.stream.subscriberCount()).toBe(1);
    aliceSecret(hub, "once");
    const got = await drainEvents(alice);
    expect(got.map((e) => e.seq)).toEqual([2]);
  });

  test("client.subscribe before auth is refused and the connection closed", async () => {
    hub = await startStreamHub();
    const { TestSocket } = await import("@bokybot/hub/testing");
    const sock = await TestSocket.connect(hub.clientUrl);
    await sock.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "x", version: "0" },
    });
    const res = await sock.call(ClientToHub, "client.subscribe", { cursor: 0 });
    expect("error" in res && res.error.code).toBe(ErrorCode.Unauthenticated);
    await sock.closed();
    expect(hub.stream.subscriberCount()).toBe(0);
  });
});

describe("deleted conversations (G7)", () => {
  test("nothing from a deleted conversation is replayable, from any cursor", async () => {
    hub = await startStreamHub();
    const { alice, stream, storage } = hub;
    aliceSecret(hub, "DELETE-ME");
    stream.publish(alice.user.id, {
      type: "run.started",
      data: { run: alice.run },
    });
    for (const step of alice.steps) {
      stream.publish(alice.user.id, { type: "trace.step", data: { step } });
    }
    expect(
      stream.deleteConversation(alice.user.id, alice.conversation.id),
    ).toBe(true);

    for (const cursor of [0, 1, 3]) {
      const sock = await hub.client("alice");
      await subscribe(sock, cursor);
      const events = await drainEvents(sock);
      expect(events.map((e) => e.type)).toEqual(["conversation.deleted"]);
      expect(sock.received.join("\n")).not.toContain("DELETE-ME");
      expect(sock.received.join("\n")).not.toContain(alice.run.id);
    }
    expect(storage.events.list(alice.user.id).map((e) => e.type)).toEqual([
      "conversation.deleted",
    ]);
  });
});
