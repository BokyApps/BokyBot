/** Shared brains, client side: each call reaches the Hub under its own method, as sent. */
import { afterEach, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { FakeHub } from "@bokybot/protocol/testing";
import { waitFor } from "../testing/wait.ts";
import { HubClient } from "./client.ts";

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

test("list, share, stop sharing and the spend summary reach the Hub as sent", async () => {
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

  const brain = { kind: "api", providerId: newId("provider") } as const;
  const share = {
    brain,
    targetKind: "user",
    targetUserId: newId("user"),
    allowedModels: ["openai/gpt-5"],
    dailyLimitUsd: 2,
    monthlyLimitUsd: null,
  } as const;
  const shareId = newId("brainShare");
  const calls = [
    () => client.brainShareList(),
    () => client.brainShareList(brain),
    () =>
      client.brainShareUpsert({
        ...share,
        allowedModels: [...share.allowedModels],
      }),
    () => client.brainShareRemove(shareId),
    () => client.brainSpendSummary(),
    () => client.brainSpendSummary(brain),
  ];
  // The fake Hub has no handler for these: what matters here is what it was asked.
  for (const call of calls) await call().catch(() => {});

  const sent = hub.received.filter((c) =>
    /^brain\.(share|spend)\./.test(c.method),
  );
  expect(sent.map((c) => [c.method, c.params] as unknown[])).toEqual([
    ["brain.share.list", {}],
    ["brain.share.list", { brain }],
    ["brain.share.upsert", { ...share, allowedModels: ["openai/gpt-5"] }],
    ["brain.share.remove", { shareId }],
    ["brain.spend.summary", {}],
    ["brain.spend.summary", { brain }],
  ]);
});
