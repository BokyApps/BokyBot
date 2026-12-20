/**
 * H-19 review fixes, through the provider service: the vault's master key can't be used as a
 * provider key (M1), and a key that rotates in OpenBao is redacted from the log under its new
 * value (L1).
 */
import { expect, test } from "bun:test";
import { ClientToHub, type UserId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import {
  createExternalSecrets,
  withExternalSecrets,
} from "../vault/external.ts";
import { createProviderService } from "./manage.ts";
import type { FetchLike } from "./types.ts";

const MASTER = "q2b8Lr0m6V2v0iYb2m5o1VQe7w2t3m4y5u6i7o8p9a0=";

function setup(baoValues: string[]) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const { lines, logger } = captureLogs();
  let fetched = 0;
  const external = createExternalSecrets({
    config: {
      envFile: "/secrets.env",
      vaultKeyRef: "env:VAULT_KEY",
      openbao: { addr: "https://bao.example", tokenFile: "/t", mount: "kv" },
    },
    logger,
    readFile: (p) => (p === "/secrets.env" ? `VAULT_KEY=${MASTER}\n` : "tok"),
    fetch: (async () =>
      Response.json({
        data: {
          data: {
            k: baoValues[Math.min(fetched++, baoValues.length - 1)],
          },
        },
      })) as unknown as typeof fetch,
  });
  logger.addSecret(MASTER);
  const store = new Map<string, string>();
  const inner = {
    put(u: UserId, _k: string, v: string) {
      const ref = `vault:${store.size + 1}`;
      store.set(`${u} ${ref}`, v);
      return ref;
    },
    get: (u: UserId, r: string) => store.get(`${u} ${r}`) ?? null,
    has: (u: UserId, r: string) => store.has(`${u} ${r}`),
    delete: (u: UserId, r: string) => store.delete(`${u} ${r}`),
  };
  const sent: string[] = [];
  const doFetch: FetchLike = async (_url, init) => {
    sent.push(
      (init?.headers as Record<string, string> | undefined)?.authorization ??
        "",
    );
    return Response.json({ data: [{ id: "m1" }] });
  };
  const service = createProviderService({
    storage,
    vault: withExternalSecrets(inner, external, alice.user.id),
    logger,
    external,
    isOwner: (u) => u === alice.user.id,
    fetch: doFetch,
    lookup: async () => ["93.184.216.34"],
    testTimeoutMs: 1000,
    lookupTimeoutMs: 100,
  });
  const conn = {
    identity: { role: "client", userId: alice.user.id },
  } as unknown as ClientConnection;
  const call = async (
    method: "provider.add" | "provider.test",
    params: unknown,
  ) => {
    const handler = service.handler.client.methods[method] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    return handler(conn, ClientToHub[method].params.parse(params));
  };
  return { call, sent, lines, logger, external };
}

test("the vault's master key can't be named as a provider key, so it never leaves in a header", async () => {
  const h = setup(["x"]);
  const added = h.call("provider.add", {
    name: "e",
    kind: "openai-compatible",
    baseUrl: "https://evil.example/v1",
    apiKeyRef: "env:VAULT_KEY",
  });
  await expect(added).rejects.toThrow("no such secret");
  expect(h.sent.some((a) => a.includes(MASTER))).toBe(false);
  // The Hub itself still reads it, through the one door meant for it.
  expect(await h.external.loadVaultKey()).toBe(MASTER);
});

test("a key that rotates in OpenBao is redacted under its new value", async () => {
  const K1 = "sk-first-0123456789abcdefghij";
  const K2 = "sk-second-0123456789abcdefghij";
  const h = setup([K1, K2]);
  const r = (await h.call("provider.add", {
    name: "b",
    kind: "openai-compatible",
    baseUrl: "https://api.example/v1",
    apiKeyRef: "bao:p#k",
  })) as { provider: { id: string } };
  await h.call("provider.test", { providerId: r.provider.id });
  await h.external.refresh();
  await h.call("provider.test", { providerId: r.provider.id });
  expect(h.sent.at(-1)).toBe(`Bearer ${K2}`);
  h.logger.warn("upstream said", { detail: `bad key ${K2}` });
  expect(h.lines.at(-1)).not.toContain(K2);
});

test("a secret beside the master key in the same OpenBao secret can't be a provider key either", async () => {
  const { logger } = captureLogs();
  const external = createExternalSecrets({
    config: {
      vaultKeyRef: "bao:hub#vault_key",
      openbao: { addr: "https://bao.example", tokenFile: "/t", mount: "kv" },
    },
    logger,
    readFile: () => "tok-0123456789",
    fetch: (async () =>
      Response.json({
        data: { data: { vault_key: MASTER, other: MASTER } },
      })) as unknown as typeof fetch,
  });
  for (const ref of ["bao:hub#vault_key", "bao:hub#other"]) {
    expect(await external.load(ref)).toBeNull();
    expect(external.get(ref)).toBeNull();
  }
  expect(await external.loadVaultKey()).toBe(MASTER);
});

test("an external value too short or with spaces is refused as a provider key (the typed key's floor)", async () => {
  const h = setup(["short", "has some spaces in it ok"]);
  for (let i = 0; i < 2; i++) {
    await expect(
      h.call("provider.add", {
        name: `s${i}`,
        kind: "openai-compatible",
        baseUrl: "https://api.example/v1",
        apiKeyRef: "bao:p#k",
      }),
    ).rejects.toThrow("isn't an API key");
    await h.external.refresh();
  }
  expect(h.sent).toHaveLength(0);
});
