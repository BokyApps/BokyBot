/**
 * The audit log's client API (H-14, SB-07): `audit.list` reads the caller's own rows, with
 * the readable line the Hub wrote, and `botId` and `kind` narrow them to one bot's activity.
 */
import { describe, expect, test } from "bun:test";
import { ClientToHub, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { createAuditService } from "./index.ts";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice");
  const bob = seedTenant(storage, "bob");
  const service = createAuditService({ storage });
  const call = async (userId: UserId, params: unknown) => {
    const fn = service.handler.client?.methods?.["audit.list"] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    const conn = {
      identity: { role: "client", userId },
    } as unknown as ClientConnection;
    return ClientToHub["audit.list"].result.parse(
      await fn(conn, ClientToHub["audit.list"].params.parse(params)),
    ) as { entries: { kind: string; summary?: string }[] };
  };
  return { storage, alice, bob, call };
}

describe("audit.list", () => {
  test("it reads the caller's own rows with their readable line, and narrows to one bot and one kind", async () => {
    const h = setup();
    h.storage.audit.open({
      userId: h.alice.user.id,
      ts: T0,
      kind: "tool.call",
      botId: h.alice.bot.id,
      summary: "Ran shell on alice's PC in a sandbox",
    });
    h.storage.audit.open({
      userId: h.alice.user.id,
      ts: T0 + 1,
      kind: "tool.dispatched",
      botId: h.alice.bot.id,
      summary: "Ran shell on alice's PC as the host user",
    });
    h.storage.audit.open({
      userId: h.bob.user.id,
      ts: T0 + 2,
      kind: "tool.call",
      botId: h.bob.bot.id,
    });

    const mine = await h.call(h.alice.user.id, {});
    expect(mine.entries.map((e) => e.kind)).toEqual([
      "tool.dispatched",
      "tool.call",
    ]);
    expect(mine.entries[0]?.summary).toBe(
      "Ran shell on alice's PC as the host user",
    );
    // Another user's rows never show up, whatever is asked for.
    expect(
      (await h.call(h.bob.user.id, {})).entries.map((e) => e.kind),
    ).toEqual(["tool.call"]);
    expect(
      (await h.call(h.bob.user.id, { botId: h.alice.bot.id })).entries,
    ).toEqual([]);

    const one = await h.call(h.alice.user.id, {
      botId: h.alice.bot.id,
      kind: "tool.dispatched",
    });
    expect(one.entries.map((e) => e.kind)).toEqual(["tool.dispatched"]);
  });
});
