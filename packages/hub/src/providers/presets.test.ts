/**
 * DA-02: named models (model presets). A named model bundles a provider reference, a model
 * id and the sampling defaults many bots share, is reusable across bots, and is resolved for
 * the *chatting* user so a shared bot never spends a key its owner didn't share.
 */
import { describe, expect, test } from "bun:test";
import {
  ClientToHub,
  type ModelPresetId,
  type ProviderId,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createProviderService } from "./manage.ts";
import type { FetchLike } from "./types.ts";

type Methods = typeof ClientToHub;
type Method =
  | "provider.add"
  | "provider.update"
  | "modelPreset.list"
  | "modelPreset.add"
  | "modelPreset.update"
  | "modelPreset.remove"
  | "bot.setModel";

function harness() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  storage.providers.update(alice.user.id, alice.provider.id, {
    models: ["m1", "m2"],
  });
  let n = 0;
  const vault = new Map<string, string>();
  const fetch: FetchLike = async () =>
    Response.json({ data: [{ id: "m1" }, { id: "m2" }] });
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

  async function call<M extends Method>(
    userId: UserId,
    method: M,
    params: Parameters<Methods[M]["params"]["parse"]>[0],
  ) {
    const handler = service.handler.client.methods[method] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    const result = await handler(
      conn(userId),
      ClientToHub[method].params.parse(params),
    );
    return ClientToHub[method].result.parse(result) as ReturnType<
      Methods[M]["result"]["parse"]
    >;
  }

  async function failure(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    throw new Error("expected a failure");
  }

  return { storage, alice, bob, service, call, failure };
}

describe("DA-02 named models", () => {
  test("add/list round-trip a named model with its shared defaults, and never a secret", async () => {
    const h = harness();
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Fast",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
      temperature: 0.2,
      thinkingBudget: 4096,
    });
    expect(modelPreset).toMatchObject({
      name: "Fast",
      scope: "user",
      model: "m1",
      temperature: 0.2,
      thinkingBudget: 4096,
      mine: true,
    });
    const text = JSON.stringify(modelPreset);
    expect(text).not.toContain("secretRef");
    expect(text).not.toContain(h.alice.user.id);

    const { modelPresets } = await h.call(
      h.alice.user.id,
      "modelPreset.list",
      {},
    );
    expect(modelPresets.map((p) => p.name)).toContain("Fast");
  });

  test("update changes the defaults; remove takes it away", async () => {
    const h = harness();
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Fast",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
    });
    const { modelPreset: updated } = await h.call(
      h.alice.user.id,
      "modelPreset.update",
      { modelPresetId: modelPreset.id, temperature: 1.5, model: "m2" },
    );
    expect(updated).toMatchObject({ temperature: 1.5, model: "m2" });
    const { removed } = await h.call(h.alice.user.id, "modelPreset.remove", {
      modelPresetId: modelPreset.id,
    });
    expect(removed).toBe(true);
    const { modelPresets } = await h.call(
      h.alice.user.id,
      "modelPreset.list",
      {},
    );
    expect(modelPresets).toHaveLength(0);
  });

  test("an unknown provider is refused by field name", async () => {
    const h = harness();
    const err = await h.failure(() =>
      h.call(h.alice.user.id, "modelPreset.add", {
        name: "Nope",
        providerId: "prv_000000" as ProviderId,
        model: "m1",
      }),
    );
    expect(String((err as Error).message)).toContain("not found");
    expect(h.storage.modelPresets.list(h.alice.user.id)).toHaveLength(0);
  });

  test("a non-owner cannot add a Hub-shared named model", async () => {
    const h = harness();
    const err = await h.failure(() =>
      h.call(h.bob.user.id, "modelPreset.add", {
        name: "Mine",
        providerId: h.bob.provider.id as ProviderId,
        model: "m1",
        shared: true,
      }),
    );
    expect(String((err as Error).message)).toContain("shared:");
    expect(h.storage.modelPresets.list(h.bob.user.id)).toHaveLength(0);
  });

  test("an out-of-range temperature is refused before anything is stored", async () => {
    const h = harness();
    expect(() =>
      ClientToHub["modelPreset.add"].params.parse({
        name: "Hot",
        providerId: h.alice.provider.id,
        model: "m1",
        temperature: 9,
      }),
    ).toThrow();
  });

  test("a bot pointing at a named model resolves to its provider, model and defaults", async () => {
    const h = harness();
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Fast",
      providerId: h.alice.provider.id as ProviderId,
      model: "m2",
      temperature: 0.3,
      thinkingBudget: 8192,
    });
    const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      modelPresetId: modelPreset.id,
    });
    if (!bot) throw new Error("expected the bot to exist");
    const resolved = h.service.resolveModel(h.alice.user.id, bot);
    expect(resolved?.model).toBe("m2");
    expect(resolved?.temperature).toBe(0.3);
    expect(resolved?.thinkingBudget).toBe(8192);
  });

  test("setting an inline model clears the named one", async () => {
    const h = harness();
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Fast",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      modelPresetId: modelPreset.id,
    });
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: h.alice.provider.id as ProviderId, model: "m1" },
    });
    expect(bot.modelPresetId).toBeUndefined();
  });

  test("another user's private named model reads as missing and resolves to nothing", async () => {
    const h = harness();
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "Private",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
    });
    const presetId = modelPreset.id as ModelPresetId;
    // Bob cannot see or use Alice's private preset.
    expect(
      h.storage.modelPresets.getUsable(h.bob.user.id, presetId),
    ).toBeNull();
    const { modelPresets } = await h.call(
      h.bob.user.id,
      "modelPreset.list",
      {},
    );
    expect(modelPresets).toHaveLength(0);
    const bot = h.storage.bots.update(h.bob.user.id, h.bob.bot.id, {
      modelPresetId: presetId,
    });
    if (!bot) throw new Error("expected the bot to exist");
    expect(h.service.resolveModel(h.bob.user.id, bot)).toBeNull();
  });

  test("a named model share alone grants no access to the private provider", async () => {
    const h = harness();
    // The owner shares the provider, then names a model on it for everyone.
    await h.call(h.alice.user.id, "provider.update", {
      providerId: h.alice.provider.id as ProviderId,
      shared: true,
    });
    const { modelPreset } = await h.call(h.alice.user.id, "modelPreset.add", {
      name: "House",
      providerId: h.alice.provider.id as ProviderId,
      model: "m1",
      temperature: 0.1,
      shared: true,
    });
    expect(modelPreset.scope).toBe("hub");
    const bot = h.storage.bots.update(h.bob.user.id, h.bob.bot.id, {
      modelPresetId: modelPreset.id,
    });
    if (!bot) throw new Error("expected the bot to exist");
    const resolved = h.service.resolveModel(h.bob.user.id, bot);
    expect(resolved).toBeNull();
  });
});
