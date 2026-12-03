/**
 * Abuse cases for DA-02, named models (TASKS.md rule 6): a member must never reach another
 * user's named model or the provider key behind it, and must never name a shared model
 * without being the owner. A preset carries no secret itself — the risk is pointing a run
 * at someone else's provider, which must fail closed (INV-03, INV-04, PR-29).
 */
import { describe, expect, test } from "bun:test";
import {
  type ClientConnection,
  createProviderService,
  type FetchLike,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  ClientToHub,
  type ModelPresetId,
  type ProviderId,
  type UserId,
} from "@bokybot/protocol";

function harness() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  let n = 0;
  const vault = new Map<string, string>();
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(String(url));
    return Response.json({ data: [{ id: "m1" }] });
  };
  const service = createProviderService({
    storage,
    vault: {
      put: (userId: UserId, _kind: string, value: string) => {
        const ref = `vault:${++n}`;
        vault.set(`${userId} ${ref}`, value);
        return ref;
      },
      get: (userId: UserId, ref: string) =>
        vault.get(`${userId} ${ref}`) ?? null,
      delete: (userId: UserId, ref: string) => vault.delete(`${userId} ${ref}`),
    },
    logger: silentLogger,
    fetch,
    lookup: async () => ["93.184.216.34"],
    testTimeoutMs: 1000,
    lookupTimeoutMs: 100,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const methods = service.handler.client.methods as unknown as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const call = async (
    userId: UserId,
    method: keyof typeof ClientToHub,
    params: unknown,
  ) => {
    const fn = methods[method] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    const spec = ClientToHub[method] as unknown as {
      params: { parse(v: unknown): unknown };
      result: { parse(v: unknown): unknown };
    };
    const result = await fn(conn(userId), spec.params.parse(params));
    return spec.result.parse(result) as Record<string, unknown>;
  };
  return { storage, alice, bob, service, call, calls };
}

describe("DA-02 named models: abuse cases", () => {
  test("a member cannot reach another user's private named model", async () => {
    const h = harness();
    const { modelPreset } = (await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Alice private",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
    })) as { modelPreset: { id: string } };
    const id = modelPreset.id as ModelPresetId;

    const { modelPresets } = await h.call(
      h.bob.user.id,
      "modelPreset.list",
      {},
    );
    expect(modelPresets).toEqual([]);
    expect(h.storage.modelPresets.getUsable(h.bob.user.id, id)).toBeNull();
  });

  test("a shared bot uses its owner's private named model while the member cannot resolve that provider directly", async () => {
    const h = harness();
    const { modelPreset } = (await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Alice private",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
      temperature: 0.5,
    })) as { modelPreset: { id: ModelPresetId } };
    // Alice shares the bot, but neither the preset nor the provider.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      visibility: "shared",
      sharedWith: [h.bob.user.id],
      modelPresetId: modelPreset.id,
    });
    const bot = h.storage.bots.getVisible(h.bob.user.id, h.alice.bot.id);
    if (!bot) throw new Error("expected the shared bot to be visible");
    expect(h.service.resolveModel(h.bob.user.id, bot)).not.toBeNull();
    expect(
      h.storage.providers.getUsable(h.bob.user.id, h.alice.provider.id),
    ).toBeNull();
  });

  test("a member cannot share a named model with the whole Hub", async () => {
    const h = harness();
    await expect(
      h.call(h.bob.user.id, "modelPreset.add", {
        name: "Mine for all",
        providerId: h.bob.provider.id as ProviderId,
        model: "m1",
        shared: true,
      }),
    ).rejects.toThrow(/shared:/);
    expect(h.storage.modelPresets.list(h.bob.user.id)).toHaveLength(0);
  });

  test("a named model cannot name another user's provider", async () => {
    const h = harness();
    await expect(
      h.call(h.bob.user.id, "modelPreset.add", {
        name: "Rides Alice",
        providerId: h.alice.provider.id as ProviderId,
        model: "m1",
      }),
    ).rejects.toThrow(/not found/);
    expect(h.storage.modelPresets.list(h.bob.user.id)).toHaveLength(0);
  });

  test("a named model cannot be repointed at another user's provider", async () => {
    const h = harness();
    const { modelPreset } = (await h.call(h.bob.user.id, "modelPreset.add", {
      name: "Bob's own",
      providerId: h.bob.provider.id as ProviderId,
      model: "m1",
    })) as { modelPreset: { id: ModelPresetId } };
    await expect(
      h.call(h.bob.user.id, "modelPreset.update", {
        modelPresetId: modelPreset.id,
        providerId: h.alice.provider.id as ProviderId,
      }),
    ).rejects.toThrow(/not found/);
    expect(
      h.storage.modelPresets.get(h.bob.user.id, modelPreset.id)?.providerId,
    ).toBe(h.bob.provider.id);
  });
});
