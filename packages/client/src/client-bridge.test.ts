/*
 * External Bot Bridge, client side: the `bridge.*` calls Settings makes reach the Hub under
 * their protocol names with only what was sent, and a conversation's `externalApp` mark
 * survives every way a conversation reaches the store (bootstrap snapshot, live events, the
 * cache reload).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Conversation, Event, ExternalAppId } from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { waitFor } from "../testing/wait.ts";
import { parseSnapshot } from "./cache.ts";
import { HubClient } from "./client.ts";
import {
  applyEvents,
  fromSnapshot,
  initialState,
  selectConversations,
  toSnapshot,
} from "./store.ts";

const { ids } = fixtures;
const APP = "ext_hermes01" as ExternalAppId;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

describe("the bridge calls Settings → External bot apps makes", () => {
  test("list, create, update, rotate, delete and test reach the Hub as sent", async () => {
    const hub = await FakeHub.start();
    hubs.push(hub);
    // The fake hub doesn't model the bridge: what is checked is what reached it.
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 50,
    });
    clients.push(client);
    await client.connect();
    await waitFor(() => client.state === "live", { label: "live" });

    const calls = [
      () => client.bridgeList(),
      () =>
        client.bridgeCreate({
          name: "Hermes",
          botIds: [ids.boss],
          webhookUrl: "https://hermes.example.com/hook",
          generateWebhookSecret: true,
        }),
      () => client.bridgeUpdate({ id: APP, enabled: false }),
      () => client.bridgeRotateToken(APP),
      () => client.bridgeRotateWebhookSecret(APP),
      () => client.bridgeTestWebhook(APP),
      () => client.bridgeDelete(APP),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("bridge."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["bridge.list", {}],
      [
        "bridge.create",
        {
          name: "Hermes",
          botIds: [ids.boss],
          webhookUrl: "https://hermes.example.com/hook",
          generateWebhookSecret: true,
        },
      ],
      ["bridge.update", { id: APP, enabled: false }],
      ["bridge.rotateToken", { id: APP }],
      ["bridge.rotateWebhookSecret", { id: APP }],
      ["bridge.testWebhook", { id: APP }],
      ["bridge.delete", { id: APP }],
    ]);
  });
});

describe("a conversation's externalApp mark", () => {
  const T0 = 1_791_000_000_000;
  const thread: Conversation = {
    id: "cnv_bridge01" as Conversation["id"],
    userId: ids.owner,
    botId: ids.boss,
    title: "Hermes",
    kind: "topic",
    expiryDays: null,
    createdAt: T0,
    updatedAt: T0,
    externalApp: { id: APP, name: "Hermes", slug: "hermes" },
  };
  const ev = (seq: number, e: Omit<Event, "seq" | "ts">): Event =>
    ({ seq, ts: T0 + seq, ...e }) as Event;

  test("is kept from conversation.created and conversation.updated", () => {
    const created = applyEvents(initialState, [
      ev(1, { type: "conversation.created", data: { conversation: thread } }),
    ]);
    expect(
      selectConversations(created).find((c) => c.id === thread.id)?.externalApp,
    ).toEqual({ id: APP, name: "Hermes", slug: "hermes" });

    const renamed = applyEvents(created, [
      ev(2, {
        type: "conversation.updated",
        data: {
          conversation: {
            ...thread,
            updatedAt: T0 + 5,
            externalApp: { id: APP, name: "Hermes 2", slug: "hermes" },
          },
        },
      }),
    ]);
    expect(
      selectConversations(renamed).find((c) => c.id === thread.id)?.externalApp
        ?.name,
    ).toBe("Hermes 2");
  });

  test("survives the bootstrap snapshot and the cache's schema check", () => {
    const state = applyEvents(initialState, [
      ev(1, {
        type: "conversation.created",
        data: { conversation: fixtures.conversation },
      }),
      ev(2, { type: "conversation.created", data: { conversation: thread } }),
    ]);
    const parsed = parseSnapshot(structuredClone(toSnapshot(state)));
    expect(parsed).toBeDefined();
    const reloaded = fromSnapshot(parsed as NonNullable<typeof parsed>);
    const byId = new Map(selectConversations(reloaded).map((c) => [c.id, c]));
    expect(byId.get(thread.id)?.externalApp).toEqual(thread.externalApp);
    // An ordinary chat stays unmarked: no empty object appears on the way through.
    expect(byId.get(fixtures.conversation.id)?.externalApp).toBeUndefined();
    expect("externalApp" in (byId.get(fixtures.conversation.id) ?? {})).toBe(
      false,
    );
  });
});
