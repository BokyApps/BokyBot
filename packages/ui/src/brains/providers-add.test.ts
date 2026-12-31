/**
 * U-32 review blocker: every preset in the H-46 catalog can be added from Settings, against the
 * real Hub.
 *
 * The first version of the providers screen built its own `provider.add` params: it left out
 * the preset's address, sent an empty key for a keyless server and an empty address for
 * Anthropic, so 10 of the 11 key presets were refused and only `custom` worked. The screen now
 * sends what U-10's key form sends (`addParams` over `formFor`), and this file runs those
 * params, for every preset, through the protocol schema and then the Hub's own `provider.add`
 * handler. The Hub's DNS and network are injected: nothing here leaves the machine.
 */
import { describe, expect, test } from "bun:test";
import { createProviderService } from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  PROVIDER_PRESETS,
  type ProviderPreset,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { addParams, formFor, KEY_PRESETS } from "../onboarding/onboarding.ts";

const KEY = "sk-test-0123456789abcdefghijklmnop";
const PUBLIC_IP = "93.184.216.34";
// Docker Desktop's address for the machine running the Hub: a private one.
const HOST_IP = "192.168.65.254";

/** A real provider service, as the Hub assembles it, with the vault and network faked. */
function realHub() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner").user.id;
  const member = seedTenant(storage, "member").user.id;
  const vault = new Map<string, string>();
  let n = 0;
  const { logger } = captureLogs();
  const service = createProviderService({
    storage,
    vault: {
      put: (userId, _kind, value) => {
        const ref = `vault:${++n}`;
        vault.set(`${userId} ${ref}`, value);
        return ref;
      },
      get: (userId, ref) => vault.get(`${userId} ${ref}`) ?? null,
      delete: (userId, ref) => vault.delete(`${userId} ${ref}`),
    },
    logger,
    lookup: async (host) =>
      host === "host.docker.internal" ? [HOST_IP] : [PUBLIC_IP],
    // Adding a provider never calls it: a call here would be the test leaving the machine.
    fetch: async () => {
      throw new Error("provider.add must not reach the network");
    },
  });
  const add = async (userId: UserId, sent: unknown) => {
    const handler = service.handler.client.methods[
      "provider.add"
    ] as unknown as (conn: unknown, params: unknown) => Promise<unknown>;
    const result = await handler(
      { identity: { role: "client", userId } },
      ClientToHub["provider.add"].params.parse(sent),
    );
    return ClientToHub["provider.add"].result.parse(result);
  };
  return { owner, member, add };
}

/**
 * What a person does with the form as it opens on `preset`: keep the name, paste a key where
 * one is asked for, type an address where none is filled in, and tick "on my own network" for
 * a server at home.
 */
function filledIn(preset: ProviderPreset) {
  const form = formFor(preset);
  return addParams(preset, {
    ...form,
    // Only an editable address can be typed in: Anthropic's has no field at all.
    baseUrl:
      form.baseUrl ||
      (preset.baseUrlEditable ? "https://llm.example.com/v1" : ""),
    key: preset.auth === "api_key" ? KEY : "",
    onOwnNetwork: preset.privateHost === true,
  });
}

describe("adding a provider from the catalog", () => {
  test("every preset in the catalog is reachable: a key preset by the form, a subscription by Sign in", () => {
    for (const p of PROVIDER_PRESETS) {
      const byKey = KEY_PRESETS.includes(p);
      expect({ preset: p.id, byKey }).toEqual({
        preset: p.id,
        byKey: p.auth !== "subscription",
      });
      if (!byKey) expect(p.subscription).toBeDefined();
    }
  });

  test("every key preset's params pass provider.add's schema, with the preset's own address", () => {
    for (const p of KEY_PRESETS) {
      const sent = filledIn(p);
      const parsed = ClientToHub["provider.add"].params.safeParse(sent);
      expect({ preset: p.id, ok: parsed.success }).toEqual({
        preset: p.id,
        ok: true,
      });
      // A preset's address goes out as it is: the Hub has no default for it (only for the
      // native Anthropic API, which has no address in the catalog).
      if (p.baseUrl !== undefined) {
        expect({ preset: p.id, baseUrl: sent.baseUrl }).toEqual({
          preset: p.id,
          baseUrl: p.baseUrl,
        });
      }
      // Never an empty key or address: the schema refuses both.
      expect(sent.apiKey).not.toBe("");
      expect(sent.baseUrl).not.toBe("");
    }
  });

  test("every key preset is added by the real Hub, as the owner fills the form in", async () => {
    const hub = realHub();
    const refused: string[] = [];
    for (const p of KEY_PRESETS) {
      try {
        const { provider } = await hub.add(hub.owner, filledIn(p));
        expect({
          preset: p.id,
          name: provider.name,
          kind: provider.kind,
        }).toEqual({
          preset: p.id,
          name: p.label,
          kind: p.kind ?? "openai-compatible",
        });
        expect(provider.hasKey).toBe(p.auth === "api_key");
        if (p.baseUrl) expect(provider.baseUrl).toBe(p.baseUrl);
      } catch (e) {
        refused.push(`${p.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    expect(refused).toEqual([]);
  });

  test("a member adds every hosted preset for themselves, and none on the owner's network", async () => {
    const hub = realHub();
    for (const p of KEY_PRESETS) {
      const outcome = await hub.add(hub.member, filledIn(p)).then(
        ({ provider }) => provider.mine,
        (e: unknown) => (e instanceof RpcError ? e.code : e),
      );
      expect({ preset: p.id, outcome }).toEqual({
        preset: p.id,
        outcome: p.privateHost ? ErrorCode.InvalidParams : true,
      });
    }
  });
});
