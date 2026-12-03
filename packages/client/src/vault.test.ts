/**
 * SV-03: the client's Secret Vault. `vault.list` fills the store with metadata, the two
 * events keep it in step, and `vaultReveal` returns values to its caller without leaving a
 * copy anywhere: not in the store, not in a cache, not in a rendered list.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ErrorCode } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { HubClient } from "./client.ts";
import { selectVaultItems } from "./store.ts";

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];
const NOW = f.vaultItem.createdAt + 60_000;

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function open(clock?: () => number) {
  const hub = await FakeHub.start({
    now: clock ?? (() => NOW),
    vaultItems: [
      {
        item: f.vaultItem,
        values: {
          type: "login",
          username: "sarel@example.com",
          password: "hunter2",
          totp: "JBSWY3DPEHPK3PXP",
        },
      },
      {
        item: f.vaultCard,
        values: {
          type: "card",
          number: "4242 4242 4242 4242",
          expMonth: "04",
          expYear: "2030",
        },
      },
    ],
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  await client.connect();
  for (let i = 0; i < 200 && client.state !== "live"; i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(client.state).toBe("live");
  return { hub, client };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

describe("SV-03: the client's Secret Vault", () => {
  test("vaultList fills the store with metadata, newest first, and never a value", async () => {
    const { client } = await open();
    const { items } = await client.vaultList();
    expect(items).toHaveLength(2);
    const stored = selectVaultItems(client.store.getState());
    expect(stored.map((item) => item.name)).toEqual([
      "Travel card",
      "Facebook",
    ]);
    const text = JSON.stringify(client.store.getState());
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("4242 4242 4242 4242");
    expect(text).not.toContain("JBSWY3DPEHPK3PXP");
  });

  test("vaultReveal answers after step-up and returns values only to its caller", async () => {
    const { hub, client } = await open();
    await client.vaultList();
    hub.vaultStepUp = true;
    let code: unknown;
    try {
      await client.vaultReveal(f.vaultItem.id);
    } catch (e) {
      code = (e as { code?: unknown }).code;
    }
    expect(code).toBe(ErrorCode.ReauthRequired);
    hub.vaultStepUp = false;
    const revealed = await client.vaultReveal(f.vaultItem.id);
    expect(revealed.values).toMatchObject({
      type: "login",
      username: "sarel@example.com",
      password: "hunter2",
    });
    expect(revealed.totp?.code).toMatch(/^[0-9]{6}$/);
    const text = JSON.stringify(client.store.getState());
    expect(text).not.toContain("hunter2");
  });

  test("vault.changed upserts an added item and vault.removed drops it", async () => {
    const { hub, client } = await open();
    const { item } = await client.vaultAdd({
      type: "api_key",
      fields: { name: "Exa", service: "exa", bots: "all" },
      values: { type: "api_key", key: "exa-key" },
    });
    expect(item.hosts).toEqual(["api.exa.ai"]);
    expect(item.envName).toBe("EXA_API_KEY");
    await client.vaultList();
    expect(
      selectVaultItems(client.store.getState()).some((i) => i.id === item.id),
    ).toBe(true);
    await client.vaultDelete([item.id]);
    await waitUntil(
      () =>
        !selectVaultItems(client.store.getState()).some(
          (i) => i.id === item.id,
        ),
      "the delete event",
    );
    expect(
      selectVaultItems(client.store.getState()).some((i) => i.id === item.id),
    ).toBe(false);
    expect(hub.received.map((c) => c.method)).toContain("vault.delete");
  });

  test("vaultRevoke marks items revoked and restores them", async () => {
    const { client } = await open();
    await client.vaultList();
    await client.vaultRevoke([f.vaultCard.id], true);
    await waitUntil(
      () =>
        selectVaultItems(client.store.getState()).find(
          (i) => i.id === f.vaultCard.id,
        )?.status === "revoked",
      "the revoke event",
    );
    expect(
      selectVaultItems(client.store.getState()).find(
        (i) => i.id === f.vaultCard.id,
      )?.status,
    ).toBe("revoked");
    await client.vaultRevoke([f.vaultCard.id], false);
    await waitUntil(
      () =>
        selectVaultItems(client.store.getState()).find(
          (i) => i.id === f.vaultCard.id,
        )?.status === "active",
      "the restore event",
    );
  });

  test("an item past its expiry is gone from the next list, on the hub's clock", async () => {
    let now = 1_791_000_000_000;
    const { client } = await open(() => now);
    const { item } = await client.vaultAdd({
      type: "login",
      fields: { name: "Short", sites: [{ host: "example.com" }], bots: "all" },
      values: { type: "login", password: "pw" },
      expiresIn: 60,
    });
    expect(item.expiresAt).toBe(now + 60_000);
    now += 61_000;
    const { items } = await client.vaultList();
    expect(items.map((i) => i.id)).not.toContain(item.id);
  });

  test("vault.purge deletes everything and announces it", async () => {
    const { client } = await open();
    await client.vaultList();
    const { deleted } = await client.vaultPurge("PURGE");
    expect(deleted).toBe(2);
    await waitUntil(
      () => selectVaultItems(client.store.getState()).length === 0,
      "the purge event",
    );
    expect(selectVaultItems(client.store.getState())).toEqual([]);
  });

  test("an item's values never appear in a received call", async () => {
    const { hub, client } = await open();
    await client.vaultAdd({
      type: "api_key",
      fields: { name: "Tavily", service: "tavily", bots: "all" },
      values: { type: "api_key", key: "tvly-super-secret" },
    });
    const add = hub.received.find((c) => c.method === "vault.add");
    expect(add?.params).toMatchObject({ values: "[redacted]" });
    expect(JSON.stringify(hub.received)).not.toContain("tvly-super-secret");
  });
});
