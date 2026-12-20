/*
 * Per-Bot Messaging Gateways, client side: every `gateway.*` RPC reaches the Hub under its
 * exact protocol method name and payload shape, and `gateway.changed` / `gateway.deleted`
 * events flow through `subscribeEvents`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { BotGatewayId, BotGatewayView, Event } from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { waitFor } from "../testing/wait.ts";
import { HubClient } from "./client.ts";

const { ids } = fixtures;
const GW_ID = "bgw_tg00000001" as BotGatewayId;
const T0 = 1_791_000_000_000;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

function sampleGateway(over: Partial<BotGatewayView> = {}): BotGatewayView {
  return {
    id: GW_ID,
    userId: ids.owner,
    botId: ids.boss,
    platform: "telegram",
    label: "Family Telegram",
    enabled: true,
    status: "connected",
    hasCredentials: true,
    authHint: "••••9a1f",
    accountLabel: "@family_boky_bot",
    config: { platform: "telegram", pollTimeoutSec: 30 },
    chatMode: "dm_only",
    groupTriggerMode: "mention_or_reply",
    allowedSenders: ["123456789"],
    approverSenders: ["123456789"],
    allowedGroups: [],
    readScopes: [],
    forwardOwnerReplies: true,
    allowPrivateHost: false,
    qrAvailable: false,
    qrUpdatedAt: null,
    qrExpiresAt: null,
    blockedCount: 0,
    threadCount: 1,
    lastConnectedAt: T0,
    lastMessageAt: T0,
    lastError: null,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

describe("the gateway.* RPC calls on HubClient", () => {
  test("list, create, update, credentials, lifecycle, qr, test and blocked reach the Hub as sent", async () => {
    const hub = await FakeHub.start();
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 50,
    });
    clients.push(client);
    await client.connect();
    await waitFor(() => client.state === "live", { label: "live" });

    const draftTest = {
      botId: ids.boss,
      config: { platform: "telegram" as const, pollTimeoutSec: 30 },
      credentials: {
        platform: "telegram" as const,
        botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
      },
    };

    const calls = [
      () => client.gatewayList(),
      () => client.gatewayList(ids.boss),
      () =>
        client.gatewayCreate({
          botId: ids.boss,
          label: "Family Telegram",
          config: { platform: "telegram", pollTimeoutSec: 30 },
          credentials: {
            platform: "telegram",
            botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
          },
          chatMode: "dm_only",
          groupTriggerMode: "mention_or_reply",
          allowedSenders: ["123456789"],
          approverSenders: ["123456789"],
        }),
      () =>
        client.gatewayUpdate({
          id: GW_ID,
          label: "Family Telegram 2",
          chatMode: "allowed_groups",
          allowedGroups: [{ chatId: "-100999", label: "Home" }],
          enabled: false,
        }),
      () =>
        client.gatewayRotateCredentials({
          id: GW_ID,
          credentials: {
            platform: "telegram",
            botToken: "987654321:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu",
          },
        }),
      () => client.gatewayClearCredentials(GW_ID),
      () => client.gatewayTest({ id: GW_ID }),
      () => client.gatewayTest(draftTest),
      () => client.gatewayConnect(GW_ID),
      () => client.gatewayDisconnect(GW_ID),
      () => client.gatewayQr(GW_ID),
      () => client.gatewayBlockedList(GW_ID),
      () => client.gatewayBlockedClear(GW_ID),
      () => client.gatewayDelete(GW_ID),
    ];
    for (const call of calls) await call().catch(() => {});

    const sent = hub.received.filter((c) => c.method.startsWith("gateway."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["gateway.list", {}],
      ["gateway.list", { botId: ids.boss }],
      [
        "gateway.create",
        {
          botId: ids.boss,
          label: "Family Telegram",
          config: { platform: "telegram", pollTimeoutSec: 30 },
          credentials: {
            platform: "telegram",
            botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
          },
          chatMode: "dm_only",
          groupTriggerMode: "mention_or_reply",
          allowedSenders: ["123456789"],
          approverSenders: ["123456789"],
        },
      ],
      [
        "gateway.update",
        {
          id: GW_ID,
          label: "Family Telegram 2",
          chatMode: "allowed_groups",
          allowedGroups: [{ chatId: "-100999", label: "Home" }],
          enabled: false,
        },
      ],
      [
        "gateway.rotateCredentials",
        {
          id: GW_ID,
          credentials: {
            platform: "telegram",
            botToken: "987654321:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu",
          },
        },
      ],
      ["gateway.clearCredentials", { id: GW_ID }],
      ["gateway.test", { id: GW_ID }],
      ["gateway.test", draftTest],
      ["gateway.connect", { id: GW_ID }],
      ["gateway.disconnect", { id: GW_ID }],
      ["gateway.qr", { id: GW_ID }],
      ["gateway.blocked.list", { id: GW_ID }],
      ["gateway.blocked.clear", { id: GW_ID }],
      ["gateway.delete", { id: GW_ID }],
    ]);
  });

  test("subscribeEvents delivers gateway.changed and gateway.deleted in order", async () => {
    const hub = await FakeHub.start();
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
    });
    clients.push(client);
    await client.connect();
    await waitFor(() => client.state === "live", { label: "live" });

    const seen: Event[] = [];
    const unsubscribe = client.subscribeEvents((event) => {
      if (
        event.type === "gateway.changed" ||
        event.type === "gateway.deleted"
      ) {
        seen.push(event);
      }
    });

    const gateway = sampleGateway({ status: "qr_ready", qrAvailable: true });
    hub.emit({ type: "gateway.changed", data: { gateway } });
    hub.emit({
      type: "gateway.deleted",
      data: { gatewayId: GW_ID, botId: ids.boss },
    });

    await waitFor(() => seen.length === 2, { label: "gateway events" });
    unsubscribe();

    expect(seen.map((e) => e.type)).toEqual([
      "gateway.changed",
      "gateway.deleted",
    ]);
    if (seen[0]?.type === "gateway.changed") {
      expect(seen[0].data.gateway).toEqual(gateway);
    }
    if (seen[1]?.type === "gateway.deleted") {
      expect(seen[1].data).toEqual({ gatewayId: GW_ID, botId: ids.boss });
    }
  });
});
