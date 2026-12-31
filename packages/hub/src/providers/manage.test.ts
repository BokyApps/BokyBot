import { describe, expect, test } from "bun:test";
import {
  ClientToHub,
  ErrorCode,
  newId,
  type ProviderId,
  RpcError,
  type RuntimeId,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { AnthropicProvider, DEFAULT_ANTHROPIC_VERSION } from "./anthropic.ts";
import type { Lookup } from "./hosts.ts";
import { createProviderService, MAX_FALLBACK_MODELS } from "./manage.ts";
import { PoolingProvider } from "./pool.ts";
import type { FetchLike } from "./types.ts";

// ── Harness ─────────────────────────────────────────────────────────────────────

type Methods = typeof ClientToHub;
type Name =
  | "reasoning.default.get"
  | "reasoning.default.set"
  | "provider.list"
  | "provider.add"
  | "provider.update"
  | "provider.remove"
  | "provider.test"
  | "bot.setModel"
  | "model.trust.list"
  | "model.trust.set";

const KEY = "sk-test-0123456789abcdefghijklmnop";

/** A vault that keeps refs per user, as the real one does: another user's ref reads as null. */
function fakeVault() {
  const store = new Map<string, string>();
  let n = 0;
  return {
    store,
    put(userId: UserId, _kind: string, value: string) {
      const ref = `vault:${++n}`;
      store.set(`${userId} ${ref}`, value);
      return ref;
    },
    get: (userId: UserId, ref: string) => store.get(`${userId} ${ref}`) ?? null,
    delete: (userId: UserId, ref: string) => store.delete(`${userId} ${ref}`),
  };
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  redirect: string | undefined;
  body?: string | undefined;
  signal?: AbortSignal | undefined;
}

type Reply = { status?: number; body: string; contentType?: string };

function harness(
  opts: {
    reply?: (sent: Sent) => Reply | Error | Promise<Reply | Error>;
    lookup?: Lookup;
    now?: () => number;
    testTimeoutMs?: number;
    storage?: (
      s: ReturnType<typeof memoryStorage>,
    ) => Pick<
      ReturnType<typeof memoryStorage>,
      "providers" | "bots" | "modelPresets" | "users"
    >;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const vault = fakeVault();
  const { lines, logger } = captureLogs();
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    const s: Sent = {
      url: String(url),
      headers: { ...(init?.headers as Record<string, string>) },
      redirect: init?.redirect,
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal ?? undefined,
    };
    sent.push(s);
    const r = (await opts.reply?.(s)) ?? {
      body: JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }),
    };
    if (r instanceof Error) throw r;
    return new Response(r.body, {
      status: r.status ?? 200,
      headers: { "content-type": r.contentType ?? "application/json" },
    });
  };
  const service = createProviderService({
    storage: opts.storage ? opts.storage(storage) : storage,
    vault,
    logger,
    fetch,
    lookup: opts.lookup ?? (async () => ["93.184.216.34"]),
    ...(opts.now ? { now: opts.now } : {}),
    testTimeoutMs: opts.testTimeoutMs ?? 1000,
    lookupTimeoutMs: 100,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;

  /** Parses params and the result through the protocol, as the Hub does. */
  async function call<M extends Name>(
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

  async function failure(fn: () => Promise<unknown>): Promise<RpcError> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof RpcError) return e;
      throw e;
    }
    throw new Error("expected an RpcError");
  }

  const add = (userId: UserId, extra: Record<string, unknown> = {}) =>
    call(userId, "provider.add", {
      name: "OpenRouter",
      kind: "openai-compatible",
      baseUrl: "https://openrouter.example/api/v1",
      apiKey: KEY,
      ...extra,
    });

  return {
    storage,
    alice,
    bob,
    vault,
    logger,
    lines,
    fetch,
    sent,
    service,
    call,
    failure,
    add,
  };
}

// ── provider.add / list ─────────────────────────────────────────────────────────

describe("H-16 provider.add", () => {
  test("stores the key in the vault under the adding user and returns a view without it", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    expect(provider).toMatchObject({
      name: "OpenRouter",
      kind: "openai-compatible",
      scope: "user",
      auth: "api_key",
      mine: true,
      hasKey: true,
      models: [],
    });
    const text = JSON.stringify(provider);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("secretRef");
    expect(text).not.toContain(h.alice.user.id);
    const row = h.storage.providers.get(h.alice.user.id, provider.id);
    expect(row?.secretRef).toBeDefined();
    expect(h.vault.get(h.alice.user.id, row?.secretRef ?? "")).toBe(KEY);
  });

  test("a keyless provider (a local Ollama) has auth none and no vault entry", async () => {
    const h = harness({ lookup: async () => ["127.0.0.1"] });
    const { provider } = await h.add(h.alice.user.id, {
      baseUrl: "http://localhost:11434/v1",
      apiKey: undefined,
      allowPrivateHost: true,
    });
    expect(provider).toMatchObject({ auth: "none", hasKey: false });
    expect(h.vault.store.size).toBe(0);
  });

  test("a private address is refused until the user confirms it is their own", async () => {
    const h = harness({ lookup: async () => ["192.168.1.20"] });
    const err = await h.failure(() =>
      h.add(h.alice.user.id, { baseUrl: "http://ollama.lan:11434/v1" }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toContain("private network");
    expect(h.storage.providers.list(h.alice.user.id)).toHaveLength(1); // the seeded one
  });

  test("a fake-IP proxy address is allowed without confirmation, and every request still passes the rule (BUG-03)", async () => {
    const h = harness({ lookup: async () => ["198.18.0.1"] });
    const { provider } = await h.add(h.alice.user.id, {
      baseUrl: "https://proxy.example/v1",
      apiKey: undefined,
    });
    // No private-host flag is stored: there is nothing for the user to confirm.
    expect(
      h.storage.providers.get(h.alice.user.id, provider.id)?.privateHost,
    ).toBeUndefined();
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested).toMatchObject({ ok: true });
    expect(h.sent).toHaveLength(1);
  });

  test("a private-address refusal carries a machine-readable reason for the UI (BUG-03)", async () => {
    const h = harness({ lookup: async () => ["192.168.1.20"] });
    const err = await h.failure(() =>
      h.add(h.alice.user.id, { baseUrl: "http://ollama.lan:11434/v1" }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.data).toEqual({ reason: "private_host" });
    expect(err.message).toContain("private network");
  });

  test("a member's provider whose name later resolves into the proxy range is refused on the run path (BUG-03)", async () => {
    let address = "93.184.216.34";
    const h = harness({ lookup: async () => [address] });
    // A member's row from before SEC-60, on a public name: only the run-time check stands
    // between it and the proxy range once DNS moves (review #2). Members can't add one now
    // (SEC-60's suite covers that), so the seeded row stands in.
    const { bot } = await h.call(h.bob.user.id, "bot.setModel", {
      botId: h.bob.bot.id,
      model: { providerId: h.bob.provider.id, model: "m1" },
    });
    address = "198.18.0.1";
    const events: string[] = [];
    for await (const e of h.service
      .resolveModel(h.bob.user.id, bot)
      ?.llm.stream({
        model: "m1",
        messages: [{ role: "user", content: "hi" }],
      }) ?? []) {
      events.push(e.type);
    }
    expect(events).toContain("error");
    expect(h.sent).toHaveLength(0);
  });

  test("the owner's provider in the proxy range is still fetched on the run path (BUG-03)", async () => {
    const h = harness({ lookup: async () => ["198.18.0.1"] });
    const { provider } = await h.add(h.alice.user.id, {
      baseUrl: "https://proxy.example/v1",
      apiKey: undefined,
    });
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: provider.id, model: "m1" },
    });
    for await (const _ of h.service
      .resolveModel(h.alice.user.id, bot)
      ?.llm.stream({
        model: "m1",
        messages: [{ role: "user", content: "hi" }],
      }) ?? []) {
      // Drain the stream; only the fetch reaching the wire matters here.
    }
    expect(h.sent).toHaveLength(1);
  });

  test("a link-local or metadata address is refused even when confirmed", async () => {
    for (const address of [
      "169.254.169.254",
      "fd00:ec2::254",
      "100.100.100.200",
    ]) {
      const h = harness({ lookup: async () => [address] });
      const err = await h.failure(() =>
        h.add(h.alice.user.id, {
          baseUrl: "https://looks-public.example/v1",
          allowPrivateHost: true,
        }),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(h.vault.store.size).toBe(0);
    }
  });

  test("a key over plain http to a non-loopback host is refused before anything is stored", async () => {
    const h = harness({ lookup: async () => ["192.168.1.20"] });
    const err = await h.failure(() =>
      h.add(h.alice.user.id, {
        baseUrl: "http://ollama.lan:11434/v1",
        allowPrivateHost: true,
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).not.toContain(KEY);
    expect(h.vault.store.size).toBe(0);
  });

  test("a base URL carrying a credential, query or fragment is refused (a shared one is shown to everyone)", async () => {
    const h = harness();
    for (const baseUrl of [
      "https://user:hunter2@api.example/v1",
      "https://api.example/v1?key=abc",
      "https://api.example/v1#x",
    ]) {
      const err = await h.failure(() => h.add(h.alice.user.id, { baseUrl }));
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).not.toContain("hunter2");
      expect(err.message).not.toContain("abc");
    }
    expect(h.vault.store.size).toBe(0);
  });

  test("the key is registered with the logger, so a line that carries it is redacted", async () => {
    const h = harness();
    await h.add(h.alice.user.id);
    h.logger.info("leak", { detail: `key=${KEY}` });
    expect(h.lines.join("\n")).toContain("key=");
    expect(h.lines.join("\n")).not.toContain(KEY);
  });

  test("after a restart, a key read from the vault for a run is registered too", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: provider.id, model: "m1" },
    });
    const fresh = captureLogs();
    const restarted = createProviderService({
      storage: h.storage,
      vault: h.vault,
      logger: fresh.logger,
      fetch: h.fetch,
    });
    expect(restarted.resolveModel(h.alice.user.id, bot)).not.toBeNull();
    fresh.logger.info("leak", { detail: KEY });
    expect(fresh.lines.join("\n")).not.toContain(KEY);
  });

  test("a user may hold at most 64 providers", async () => {
    const h = harness();
    for (let i = 0; i < 63; i++)
      await h.add(h.alice.user.id, { apiKey: undefined });
    const err = await h.failure(() => h.add(h.alice.user.id));
    expect(err.code).toBe(ErrorCode.Conflict);
  });
});

describe("H-16 provider.list", () => {
  test("lists only the caller's own providers, even when an old client asks to share", async () => {
    const h = harness();
    // A member's own provider from before SEC-60 still lists as theirs.
    const mine = h.bob.provider;
    const ownerShared = (
      await h.add(h.alice.user.id, { name: "alice shared", shared: true })
    ).provider;
    await h.add(h.alice.user.id, { name: "alice private" });
    const { providers } = await h.call(h.bob.user.id, "provider.list", {});
    const names = providers.map((p) => p.name).sort();
    expect(names).toEqual(["bob provider"]);
    expect(providers.find((p) => p.id === mine.id)?.mine).toBe(true);
    expect(providers.find((p) => p.id === ownerShared.id)).toBeUndefined();
    expect(JSON.stringify(providers)).not.toContain(h.alice.user.id);
  });

  test("a disabled shared provider disappears for everyone else", async () => {
    const h = harness();
    const shared = (await h.add(h.alice.user.id, { shared: true })).provider;
    await h.call(h.alice.user.id, "provider.update", {
      providerId: shared.id,
      enabled: false,
    });
    const { providers } = await h.call(h.bob.user.id, "provider.list", {});
    expect(providers.map((p) => p.id)).not.toContain(shared.id);
  });

  test("a member adds only public providers of their own, and someone else's reads like one that doesn't exist", async () => {
    const lan = harness({ lookup: async () => ["192.168.1.10"] });
    const owners = (
      await lan.add(lan.alice.user.id, { shared: true, allowPrivateHost: true })
    ).provider;
    const sent = lan.sent.length;
    const bob = lan.bob.user.id;
    for (const extra of [
      {},
      { shared: true },
      { baseUrl: "http://router.lan/v1", apiKey: undefined },
    ]) {
      const err = await lan.failure(() =>
        lan.add(bob, { allowPrivateHost: true, ...extra }),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.data).toEqual({ reason: "owner_only" });
    }
    for (const providerId of [owners.id, newId("provider") as ProviderId]) {
      for (const method of ["provider.update", "provider.test"] as const) {
        const err = await lan.failure(() =>
          lan.call(bob, method, { providerId }),
        );
        expect([err.code, err.message]).toEqual([
          ErrorCode.NotFound,
          "not found",
        ]);
      }
      expect(await lan.call(bob, "provider.remove", { providerId })).toEqual({
        removed: false,
      });
    }
    expect(lan.sent).toHaveLength(sent);
    expect(lan.storage.providers.list(bob)).toEqual([lan.bob.provider]);
    // The owner may reach a private address, as before.
    await lan.add(lan.alice.user.id, {
      baseUrl: "http://router.lan/v1",
      apiKey: undefined,
      allowPrivateHost: true,
    });
  });
});

// ── provider.update / remove ────────────────────────────────────────────────────

describe("H-16 provider.update and provider.remove", () => {
  test("a new key replaces the old one, and the old one leaves the vault", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const before = h.storage.providers.get(
      h.alice.user.id,
      provider.id,
    )?.secretRef;
    const NEW = "sk-new-key-abcdefghijklmnopqrstuvwxyz";
    await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      apiKey: NEW,
    });
    const after = h.storage.providers.get(
      h.alice.user.id,
      provider.id,
    )?.secretRef;
    expect(after).not.toBe(before);
    expect(h.vault.get(h.alice.user.id, after ?? "")).toBe(NEW);
    expect(h.vault.get(h.alice.user.id, before ?? "")).toBeNull();
  });

  test("retired sharing inputs never publish a provider", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const shared = await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      shared: true,
    });
    expect(shared.provider.scope).toBe("user");
    expect(
      h.storage.providers.getUsable(h.bob.user.id, provider.id),
    ).toBeNull();
    const back = await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      shared: false,
    });
    expect(back.provider.scope).toBe("user");
  });

  test("another user can neither change nor remove a shared provider, and learns nothing from trying", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id, { shared: true });
    const update = await h.failure(() =>
      h.call(h.bob.user.id, "provider.update", {
        providerId: provider.id,
        shared: false,
        apiKey: "sk-bob-hijack-0000000000000000",
      }),
    );
    expect(update.code).toBe(ErrorCode.NotFound);
    const missing = await h.failure(() =>
      h.call(h.bob.user.id, "provider.update", {
        providerId: newId("provider") as ProviderId,
        shared: false,
      }),
    );
    expect(missing.message).toBe(update.message);
    expect(
      await h.call(h.bob.user.id, "provider.remove", {
        providerId: provider.id,
      }),
    ).toEqual({ removed: false });
    const row = h.storage.providers.get(h.alice.user.id, provider.id);
    expect(row?.scope).toBe("user");
    expect(h.vault.get(h.alice.user.id, row?.secretRef ?? "")).toBe(KEY);
  });

  test("remove deletes the row and its key", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const ref =
      h.storage.providers.get(h.alice.user.id, provider.id)?.secretRef ?? "";
    const { removed } = await h.call(h.alice.user.id, "provider.remove", {
      providerId: provider.id,
    });
    expect(removed).toBe(true);
    expect(h.storage.providers.get(h.alice.user.id, provider.id)).toBeNull();
    expect(h.vault.get(h.alice.user.id, ref)).toBeNull();
  });
});

// ── provider.test ───────────────────────────────────────────────────────────────

describe("H-16 provider.test", () => {
  test("lists models with the key as a bearer token, refuses redirects, and stores the list", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toEqual({
      ok: true,
      models: ["m1", "m2"],
      modelFilter: { mode: "all_except", ids: [] },
    });
    expect(h.sent[0]).toMatchObject({
      url: "https://openrouter.example/api/v1/models",
      redirect: "error",
    });
    expect(h.sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(
      h.storage.providers.get(h.alice.user.id, provider.id)?.models,
    ).toEqual(["m1", "m2"]);
  });

  test("a rejected key reads as bad_key, and the provider's error body is not echoed", async () => {
    const h = harness({
      reply: () => ({
        status: 401,
        body: JSON.stringify({
          error: { message: `Incorrect API key ${KEY}` },
        }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("bad_key");
    expect(JSON.stringify(result)).not.toContain("Incorrect");
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  test("an unreachable provider, a non-JSON body and an oversized list each fail with a code", async () => {
    const cases: [() => Reply | Error, string][] = [
      [() => new Error("ECONNREFUSED 10.0.0.1"), "unreachable"],
      [() => ({ body: "<html>hello</html>" }), "bad_response"],
      [() => ({ body: JSON.stringify({ models: [] }) }), "bad_response"],
      [() => ({ body: "x".repeat(3 * 1024 * 1024) }), "bad_response"],
    ];
    for (const [reply, code] of cases) {
      const h = harness({ reply });
      const { provider } = await h.add(h.alice.user.id);
      const result = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(result).toMatchObject({ ok: false, models: [], error: { code } });
      expect(JSON.stringify(result)).not.toContain("10.0.0.1");
      expect(JSON.stringify(result)).not.toContain("html");
    }
  });

  test("model ids with control characters or line separators are dropped; the rest are sorted and unique", async () => {
    const h = harness({
      reply: () => ({
        body: JSON.stringify({
          data: [
            { id: "b" },
            { id: "a" },
            { id: "b" },
            { id: "bad\nline" },
            { id: "bad sep" },
            { id: "" },
            { id: 42 },
            "not an object",
            { id: "x".repeat(500) },
          ],
        }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.models).toEqual(["a", "b"]);
  });

  test("an optional chat test sends one message and reports the latency", async () => {
    const h = harness({
      reply: (s) =>
        s.url.endsWith("/chat/completions")
          ? {
              contentType: "text/event-stream",
              body: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            }
          : { body: JSON.stringify({ data: [{ id: "m1" }] }) },
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
      chatModel: "m1",
    });
    expect(result.ok).toBe(true);
    expect(result.chat?.ok).toBe(true);
    expect(h.sent.map((s) => s.url.split("/").pop())).toEqual([
      "models",
      "completions",
    ]);
  });

  test("a chat error that echoes the key comes back with the key cut out", async () => {
    const h = harness({
      reply: (s) =>
        s.url.endsWith("/chat/completions")
          ? { status: 400, body: JSON.stringify({ error: { code: KEY } }) }
          : { body: JSON.stringify({ data: [{ id: "m1" }] }) },
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
      chatModel: "m1",
    });
    expect(result.chat?.ok).toBe(false);
    expect(result.chat?.error?.message).toContain("[redacted]");
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  test("SEC-60: a member can't test someone else's provider, and nothing is fetched on the owner's key", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id, { shared: true });
    const err = await h.failure(() =>
      h.call(h.bob.user.id, "provider.test", { providerId: provider.id }),
    );
    expect(err.code).toBe(ErrorCode.NotFound);
    expect(h.sent).toHaveLength(0);
  });

  test("a name that now resolves to a metadata address is not fetched", async () => {
    let address = "93.184.216.34";
    const h = harness({ lookup: async () => [address] });
    const { provider } = await h.add(h.alice.user.id);
    address = "169.254.169.254";
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.error?.code).toBe("bad_address");
    expect(h.sent).toHaveLength(0);
  });

  test("one test at a time per user", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({
      reply: async () => {
        await gate;
        return { body: JSON.stringify({ data: [{ id: "m1" }] }) };
      },
    });
    const { provider } = await h.add(h.alice.user.id);
    const first = h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    const second = await h.failure(() =>
      h.call(h.alice.user.id, "provider.test", { providerId: provider.id }),
    );
    expect(second.code).toBe(ErrorCode.Conflict);
    release();
    expect((await first).ok).toBe(true);
    // Once it is done, the next one may start.
    expect(
      (
        await h.call(h.alice.user.id, "provider.test", {
          providerId: provider.id,
        })
      ).ok,
    ).toBe(true);
  });
});

describe("F1 provider.test makes one tiny real call", () => {
  // OpenRouter serves its model list without a key, so only the call can refuse one.
  const publicList =
    (chat: Reply) =>
    (s: Sent): Reply =>
      s.url.endsWith("/chat/completions")
        ? chat
        : {
            body: JSON.stringify({
              data: [{ id: "big/paid" }, { id: "small/free:free" }],
            }),
          };

  test("asks a free model for one token with the key, and a working key keeps the old result", async () => {
    const h = harness({ reply: publicList({ body: "{}" }) });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toEqual({
      ok: true,
      models: ["big/paid", "small/free:free"],
      modelFilter: { mode: "all_except", ids: [] },
    });
    const chat = h.sent.find((s) => s.url.endsWith("/chat/completions"));
    expect(chat?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(chat?.redirect).toBe("error");
    expect(JSON.parse(chat?.body ?? "{}")).toMatchObject({
      model: "small/free:free",
      max_tokens: 1,
    });
  });

  test("with no free model it asks the first one", async () => {
    const h = harness({
      reply: () => ({
        body: JSON.stringify({ data: [{ id: "b" }, { id: "a" }] }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    const chat = h.sent.find((s) => s.url.endsWith("/chat/completions"));
    expect(JSON.parse(chat?.body ?? "{}").model).toBe("a");
  });

  test("Google Gemini catalogs probe a curated working chat model instead of non-chat alphabetical entries", async () => {
    const geminiModels = [
      "models/antigravity-preview-05-2026",
      "models/aqa",
      "models/deep-research-preview-04-2026",
      "models/gemini-2.5-flash",
      "models/gemini-2.5-flash-image",
      "models/gemini-3.5-flash-lite",
      "models/gemini-decision-2",
      "models/gemini-flash-latest",
      ...Array.from({ length: 25 }, (_, i) => `models/extra-${i}`),
    ];
    const h = harness({
      reply: (s) =>
        s.url.endsWith("/chat/completions")
          ? {
              body: JSON.stringify({
                choices: [{ message: { content: "Hi" } }],
              }),
            }
          : {
              body: JSON.stringify({
                data: geminiModels.map((id) => ({ id })),
              }),
            },
    });
    const { provider } = await h.add(h.alice.user.id, {
      name: "Google Gemini API",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    });
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.ok).toBe(true);
    expect(result.chat).toBeUndefined();
    const chat = h.sent.find((s) => s.url.endsWith("/chat/completions"));
    expect(JSON.parse(chat?.body ?? "{}").model).toBe(
      "models/gemini-flash-latest",
    );
    expect(result.modelFilter?.mode).toBe("only");
    expect(result.modelFilter?.ids).toContain("models/gemini-flash-latest");
    expect(result.modelFilter?.ids).toContain("models/gemini-3.5-flash-lite");
    expect(result.modelFilter?.ids).not.toContain("models/gemini-2.5-flash");
    expect(result.modelFilter?.ids).not.toContain(
      "models/antigravity-preview-05-2026",
    );
  });

  test("a bad key fails with the provider's status even though the list is public, echoes nothing, and keeps the stored list", async () => {
    const h = harness({
      reply: publicList({
        status: 401,
        body: JSON.stringify({ error: { message: `No auth for ${KEY}` } }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toEqual({
      ok: false,
      models: [],
      error: { code: "bad_key", message: "the provider answered HTTP 401" },
    });
    expect(JSON.stringify(result)).not.toContain("No auth");
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(
      h.storage.providers.get(h.alice.user.id, provider.id)?.models,
    ).toEqual([]);
  });

  test("a rate-limited model still proves the key, and the chat result says why", async () => {
    const h = harness({ reply: publicList({ status: 429, body: "{}" }) });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.ok).toBe(true);
    expect(result.chat?.ok).toBe(false);
    expect(result.chat?.error).toEqual({
      code: "rate_limited",
      message: "the provider answered HTTP 429",
    });
  });

  test("any other refusal past the key check (402, 400, 404) still proves the key, and the chat result says why", async () => {
    for (const status of [402, 400, 404]) {
      const h = harness({ reply: publicList({ status, body: "{}" }) });
      const { provider } = await h.add(h.alice.user.id);
      const result = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(result).toMatchObject({
        ok: true,
        models: ["big/paid", "small/free:free"],
        modelFilter: { mode: "all_except", ids: [] },
        chat: {
          ok: false,
          error: {
            code: "http_error",
            message: `the provider answered HTTP ${status}`,
          },
        },
      });
      expect(
        h.storage.providers.get(h.alice.user.id, provider.id)?.models,
      ).toEqual(["big/paid", "small/free:free"]);
    }
  });

  test("a 403 fails like a 401", async () => {
    const h = harness({ reply: publicList({ status: 403, body: "{}" }) });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "bad_key" } });
  });

  test("an unreachable chat endpoint fails the test without naming the address", async () => {
    const h = harness({
      reply: (s) =>
        s.url.endsWith("/chat/completions")
          ? new Error("ECONNREFUSED 10.0.0.1")
          : publicList({ body: "{}" })(s),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toEqual({
      ok: false,
      models: [],
      error: {
        code: "unreachable",
        message: "the provider could not be reached",
      },
    });
    expect(JSON.stringify(result)).not.toContain("10.0.0.1");
  });

  test("a non-anthropic row with no base URL fails as bad_address and fetches nothing, never a relative URL", async () => {
    const h = harness({ reply: publicList({ body: "{}" }) });
    const { provider } = await h.add(h.alice.user.id);
    h.storage.providers.update(h.alice.user.id, provider.id, {
      baseUrl: null,
    });
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toMatchObject({
      ok: false,
      models: [],
      error: { code: "bad_address" },
    });
    expect(h.sent).toEqual([]);
  });

  test("a chat endpoint that never answers fails the test as a timeout", async () => {
    const h = harness({
      testTimeoutMs: 50,
      reply: (s) =>
        s.url.endsWith("/chat/completions")
          ? new Promise<Error>((resolve) =>
              s.signal?.addEventListener("abort", () =>
                resolve(new Error("aborted")),
              ),
            )
          : publicList({ body: "{}" })(s),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result).toMatchObject({
      ok: false,
      models: [],
      error: { code: "timeout" },
    });
  });

  test("an embedding, image or moderation model is never the one asked, even when it sorts first", async () => {
    const h = harness({
      reply: () => ({
        body: JSON.stringify({
          data: [
            { id: "whisper-1" },
            { id: "gpt-4o-mini" },
            { id: "codestral-embed" },
            { id: "dall-e-3" },
            { id: "omni-moderation-latest" },
          ],
        }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    const chat = h.sent.find((s) => s.url.endsWith("/chat/completions"));
    expect(JSON.parse(chat?.body ?? "{}").model).toBe("gpt-4o-mini");
  });

  test("no probe is sent when a chat test was asked for: that test is the call", async () => {
    const h = harness({ reply: publicList({ body: "{}" }) });
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
      chatModel: "big/paid",
    });
    const probes = h.sent.filter(
      (s) =>
        s.url.endsWith("/chat/completions") &&
        JSON.parse(s.body ?? "{}").max_tokens === 1,
    );
    expect(probes).toHaveLength(0);
  });

  test("a keyless provider (a local Ollama) gets no probe: there is no key to prove", async () => {
    const h = harness({
      lookup: async () => ["127.0.0.1"],
      reply: publicList({ status: 401, body: "{}" }),
    });
    const { provider } = await h.add(h.alice.user.id, {
      baseUrl: "http://localhost:11434/v1",
      apiKey: undefined,
      allowPrivateHost: true,
    });
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.ok).toBe(true);
    expect(h.sent.some((s) => s.url.endsWith("/chat/completions"))).toBe(false);
  });

  test("an anthropic row is probed at /messages with its own key header, never a bearer", async () => {
    const h = harness({
      reply: (s) =>
        s.url.endsWith("/messages")
          ? { status: 401, body: JSON.stringify({ error: KEY }) }
          : { body: JSON.stringify({ data: [{ id: "claude-x" }] }) },
    });
    const ref = h.vault.put(h.alice.user.id, "provider_api_key", KEY);
    const created = h.storage.providers.create(h.alice.user.id, {
      id: newId("provider") as ProviderId,
      scope: "user",
      kind: "anthropic",
      name: "Anthropic",
      auth: "api_key",
      secretRef: ref,
      models: [],
      enabled: true,
      createdAt: 1,
    });
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: created.id,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "bad_key" } });
    expect(JSON.stringify(result)).not.toContain(KEY);
    const probe = h.sent.find((s) => s.url.endsWith("/messages"));
    expect(probe?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(probe?.headers["x-api-key"]).toBe(KEY);
    expect(probe?.headers["anthropic-version"]).toBe(DEFAULT_ANTHROPIC_VERSION);
    expect(probe?.headers.authorization).toBeUndefined();
    expect(probe?.redirect).toBe("error");
    expect(JSON.parse(probe?.body ?? "{}")).toMatchObject({
      model: "claude-x",
      max_tokens: 1,
    });
  });
});

// ── bot.setModel / resolveModel ─────────────────────────────────────────────────

describe("H-16 bot.setModel and resolveModel", () => {
  test("sets a bot's model to one of a usable provider's models", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: provider.id, model: "m2" },
    });
    expect(bot.model).toEqual({ providerId: provider.id, model: "m2" });
    const resolved = h.service.resolveModel(h.alice.user.id, bot);
    expect(resolved?.model).toBe("m2");
  });

  test("OB-89: a bot with no model of its own resolves to no model; it never borrows the Approval brain or another bot's", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: provider.id,
      model: "m1",
    });
    const bare = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      brain: { kind: "api" },
      model: null,
    } as never);
    expect(bare?.model).toBeUndefined();
    expect(
      h.service.resolveModel(h.alice.user.id, bare ?? h.alice.bot),
    ).toBeNull();
  });

  test("OB-50 another model from the bot's own provider keeps the session; another provider drops it", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    // The bot thinks with an API brain on this provider.
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      brain: { kind: "api" },
      model: { providerId: provider.id, model: "m1" },
    });
    const key = `fake:default:${h.alice.bot.id}` as RuntimeId;
    h.storage.runtimeSessions.put(
      h.alice.user.id,
      h.alice.conversation.id,
      key,
      "sess-1",
    );

    await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: provider.id, model: "m2" },
    });
    expect(
      h.storage.runtimeSessions.get(
        h.alice.user.id,
        h.alice.conversation.id,
        key,
      ),
    ).toBe("sess-1");

    h.storage.runtimeSessions.put(
      h.alice.user.id,
      h.alice.conversation.id,
      key,
      "sess-2",
    );
    await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: h.alice.provider.id, model: "m1" },
    });
    // A different provider is a different brain: the session must not resume.
    expect(
      h.storage.runtimeSessions.get(
        h.alice.user.id,
        h.alice.conversation.id,
        key,
      ),
    ).toBeNull();
  });

  test("a model the tested provider doesn't list is refused", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.test", { providerId: provider.id });
    const err = await h.failure(() =>
      h.call(h.alice.user.id, "bot.setModel", {
        botId: h.alice.bot.id,
        model: { providerId: provider.id, model: "gpt-nope" },
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
  });

  test("another user's bot, or another user's unshared provider, reads as not found", async () => {
    const h = harness();
    const mine = (await h.add(h.alice.user.id)).provider;
    const bobs = h.bob.provider;
    const otherBot = await h.failure(() =>
      h.call(h.alice.user.id, "bot.setModel", {
        botId: h.bob.bot.id,
        model: { providerId: mine.id, model: "m1" },
      }),
    );
    expect(otherBot.code).toBe(ErrorCode.NotFound);
    const otherProvider = await h.failure(() =>
      h.call(h.alice.user.id, "bot.setModel", {
        botId: h.alice.bot.id,
        model: { providerId: bobs.id, model: "m1" },
      }),
    );
    expect(otherProvider.code).toBe(ErrorCode.NotFound);
    expect(h.storage.bots.get(h.bob.user.id, h.bob.bot.id)?.model).toEqual(
      h.bob.bot.model,
    );
  });

  test("a bot share, rather than a provider share, grants the owner's selected model", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      model: { providerId: provider.id, model: "m1" },
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    if (!bot) throw new Error("missing bot");
    expect(h.service.resolveModel(h.bob.user.id, bot)).not.toBeNull();
    expect(
      h.service.resolveRef(h.bob.user.id, {
        providerId: provider.id,
        model: "m1",
      }),
    ).toBeNull();
    h.storage.bots.update(h.alice.user.id, bot.id, { sharedWith: [] });
    expect(h.service.resolveModel(h.bob.user.id, bot)).toBeNull();
    expect(h.service.resolveModel(h.alice.user.id, bot)).not.toBeNull();
  });
});

// ── Regressions from the independent review ─────────────────────────────────────

describe("H-16 review fixes", () => {
  test("M1: a provider's model list is still capped, at the protocol's maximum", async () => {
    const h = harness({
      reply: () => ({
        body: JSON.stringify({
          data: Array.from({ length: 2048 }, (_, i) => ({
            id: `${String(i).padStart(4, "0")}${"x".repeat(196)}`,
          })),
        }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.models).toHaveLength(1024);
    expect(result.models.join("").length).toBeLessThanOrEqual(1024 * 200);
  });

  test("BUG-06: a provider listing more than 256 models keeps every one", async () => {
    const h = harness({
      reply: () => ({
        body: JSON.stringify({
          data: Array.from({ length: 422 }, (_, i) => ({
            id: i === 421 ? "poolside/laguna-s-2.1:free" : `model-${i}`,
          })),
        }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id);
    const result = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(result.models).toHaveLength(422);
    expect(result.models).toContain("poolside/laguna-s-2.1:free");
  });

  test("M1: no member's shared providers can push provider.list past the frame limit", async () => {
    const h = harness();
    const big = Array.from(
      { length: 1024 },
      (_, i) => `${i}${"y".repeat(190)}`,
    );
    for (let i = 0; i < 40; i++) {
      h.storage.providers.create(h.bob.user.id, {
        id: newId("provider") as ProviderId,
        scope: "hub",
        kind: "openai-compatible",
        name: `bob ${i}`,
        baseUrl: "https://api.example/v1",
        auth: "none",
        models: big,
        enabled: true,
        createdAt: i,
      });
    }
    const { providers } = await h.call(h.alice.user.id, "provider.list", {});
    expect(JSON.stringify(providers).length).toBeLessThanOrEqual(512 * 1024);
    // Alice's own provider is listed first, whatever the others share.
    expect(providers[0]?.mine).toBe(true);
  });

  test("M2: a short or spaced key is refused before it is stored or registered", async () => {
    const h = harness();
    for (const apiKey of ["auth.denied", "handler failed with spaces ok"]) {
      const err = await h.failure(() => h.add(h.alice.user.id, { apiKey }));
      expect(err.code).toBe(ErrorCode.InvalidParams);
    }
    expect(h.vault.store.size).toBe(0);
    h.logger.info("auth.denied");
    expect(h.lines.join("\n")).toContain("auth.denied");
  });

  test("M2: rotating or removing a key releases its redaction, but not a value another holder registered", async () => {
    const h = harness();
    const shared = "sk-also-registered-elsewhere-000000";
    h.logger.addSecret(shared); // another holder, e.g. the Hub's own token
    const { provider } = await h.add(h.alice.user.id, { apiKey: shared });
    await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      apiKey: KEY,
    });
    await h.call(h.alice.user.id, "provider.remove", {
      providerId: provider.id,
    });
    h.logger.info("probe", { a: shared, b: KEY });
    const out = h.lines.join("\n");
    expect(out).not.toContain(shared);
    expect(out).toContain(KEY); // released: nothing holds it any more
  });

  test("L1: a run's error that echoes the key reaches the chatting user without it", async () => {
    const h = harness({
      reply: () => ({
        status: 400,
        body: JSON.stringify({ error: { code: KEY } }),
      }),
    });
    const { provider } = await h.add(h.alice.user.id, { shared: true });
    const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      model: { providerId: provider.id, model: "m1" },
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    if (!bot) throw new Error("missing bot");
    const resolved = h.service.resolveModel(h.bob.user.id, bot);
    const events: string[] = [];
    for await (const e of resolved?.llm.stream({
      model: "m1",
      messages: [{ role: "user", content: "hi" }],
    }) ?? []) {
      events.push(JSON.stringify(e));
    }
    expect(events.join("\n")).toContain("[redacted]");
    expect(events.join("\n")).not.toContain(KEY);
  });

  test("L3: a public name that later moves to a private address is refused at test and run time unless the owner confirmed it", async () => {
    let address = "93.184.216.34";
    const h = harness({ lookup: async () => [address] });
    const { provider } = await h.add(h.alice.user.id, { apiKey: undefined });
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: provider.id, model: "m1" },
    });
    address = "10.0.0.7";
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested.error?.code).toBe("bad_address");
    const events: string[] = [];
    for await (const e of h.service
      .resolveModel(h.alice.user.id, bot)
      ?.llm.stream({
        model: "m1",
        messages: [{ role: "user", content: "hi" }],
      }) ?? []) {
      events.push(e.type);
    }
    expect(events).toContain("error");
    expect(h.sent).toHaveLength(0);
  });

  test("L3: a provider the owner confirmed as private keeps working there", async () => {
    const h = harness({ lookup: async () => ["192.168.1.20"] });
    const { provider } = await h.add(h.alice.user.id, {
      baseUrl: "http://ollama.lan:11434/v1",
      apiKey: undefined,
      allowPrivateHost: true,
    });
    expect(provider.privateHost).toBe(true);
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested.ok).toBe(true);
  });

  test("L4: a resolver that never answers fails the test instead of holding the slot", async () => {
    let hang = false;
    const h = harness({
      lookup: (async () => {
        if (hang) await new Promise(() => {});
        return ["93.184.216.34"];
      }) as Lookup,
    });
    const { provider } = await h.add(h.alice.user.id);
    hang = true;
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested.error?.code).toBe("bad_address");
    hang = false;
    expect(
      (
        await h.call(h.alice.user.id, "provider.test", {
          providerId: provider.id,
        })
      ).ok,
    ).toBe(true);
  });

  test("an owner can test their own provider while it is disabled", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      enabled: false,
    });
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested.ok).toBe(true);
  });

  test("a failure to store the row leaves no key in the vault", async () => {
    const h = harness({
      storage: (s) => ({
        bots: s.bots,
        modelPresets: s.modelPresets,
        users: s.users,
        providers: {
          ...s.providers,
          create: () => {
            throw new Error("disk full");
          },
        },
      }),
    });
    await expect(h.add(h.alice.user.id)).rejects.toThrow("disk full");
    expect(h.vault.store.size).toBe(0);
  });
});

// ── Anthropic rows (H-24) ───────────────────────────────────────────────────────
describe("H-24 anthropic rows end to end", () => {
  test("provider.test lists models with the key header, and a bot on it resolves to the native adapter", async () => {
    const h = harness();
    const ref = h.vault.put(h.alice.user.id, "provider_api_key", KEY);
    const created = h.storage.providers.create(h.alice.user.id, {
      id: newId("provider") as ProviderId,
      scope: "user",
      kind: "anthropic",
      name: "Anthropic",
      auth: "api_key",
      secretRef: ref,
      models: [],
      enabled: true,
      createdAt: 1,
    });
    const tested = await h.call(h.alice.user.id, "provider.test", {
      providerId: created.id,
    });
    expect(tested.ok).toBe(true);
    expect(tested.models).toEqual(["m1", "m2"]);
    // No base URL stored: the default API root is tested, with the native headers.
    expect(h.sent[0]?.url).toBe(
      "https://api.anthropic.com/v1/models?limit=1000",
    );
    expect(h.sent[0]?.headers["x-api-key"]).toBe(KEY);
    expect(h.sent[0]?.headers["anthropic-version"]).toBe(
      DEFAULT_ANTHROPIC_VERSION,
    );
    expect(h.sent[0]?.headers.authorization).toBeUndefined();
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: { providerId: created.id, model: "m1" },
    });
    const resolved = h.service.resolveModel(h.alice.user.id, bot);
    expect(resolved?.model).toBe("m1");
    expect(resolved?.llm).toBeInstanceOf(AnthropicProvider);
  });
});

describe("H-16 follow-up: provider.add for anthropic (H-24)", () => {
  test("an anthropic provider can be added without a base URL; it gets the default API root and a vaulted key", async () => {
    const h = harness();
    const { provider } = await h.call(h.alice.user.id, "provider.add", {
      name: "Claude",
      kind: "anthropic",
      apiKey: KEY,
    });
    expect(provider).toMatchObject({
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      auth: "api_key",
      hasKey: true,
    });
    expect(JSON.stringify(provider)).not.toContain(KEY);
  });

  test("an anthropic provider without a key is refused before anything is stored", async () => {
    const h = harness();
    const err = await h.failure(() =>
      h.call(h.alice.user.id, "provider.add", {
        name: "Claude",
        kind: "anthropic",
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(h.vault.store.size).toBe(0);
  });

  test("an openai-compatible provider still needs a base URL", async () => {
    const h = harness();
    const err = await h.failure(() =>
      h.call(h.alice.user.id, "provider.add", {
        name: "x",
        kind: "openai-compatible",
        apiKey: KEY,
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(h.vault.store.size).toBe(0);
  });

  test("an anthropic key over plain http to a non-loopback host is refused", async () => {
    const h = harness({ lookup: async () => ["192.168.1.20"] });
    const err = await h.failure(() =>
      h.call(h.alice.user.id, "provider.add", {
        name: "Claude proxy",
        kind: "anthropic",
        baseUrl: "http://proxy.lan:8080/v1",
        apiKey: KEY,
        allowPrivateHost: true,
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(h.vault.store.size).toBe(0);
  });
});

// ── Credential pools (H-43) ───────────────────────────────────────────────────

describe("H-43 resolvePool", () => {
  test("an ordered list resolves to a pool over the usable providers", async () => {
    const h = harness();
    const ref = h.vault.put(h.alice.user.id, "provider_api_key", KEY);
    const first = h.storage.providers.create(h.alice.user.id, {
      id: newId("provider") as ProviderId,
      scope: "user",
      kind: "anthropic",
      name: "Anthropic",
      auth: "api_key",
      secretRef: ref,
      models: [],
      enabled: true,
      createdAt: 1,
    });
    const { provider: second } = await h.add(h.alice.user.id);
    const pool = h.service.resolvePool(h.alice.user.id, [
      { providerId: first.id, model: "claude-sonnet-4-5" },
      { providerId: second.id, model: "m1" },
    ]);
    expect(pool).not.toBeNull();
    expect(pool?.models).toEqual(["claude-sonnet-4-5", "m1"]);
    expect(pool?.llm).toBeInstanceOf(PoolingProvider);
  });

  test("unusable entries are skipped; nothing usable resolves to null", async () => {
    const h = harness();
    const { provider } = await h.add(h.alice.user.id);
    await h.call(h.alice.user.id, "provider.update", {
      providerId: provider.id,
      enabled: false,
    });
    // Disabled rows and unknown ids alike: skipped, then null.
    expect(
      h.service.resolvePool(h.alice.user.id, [
        { providerId: provider.id, model: "m1" },
        { providerId: newId("provider") as ProviderId, model: "m2" },
      ]),
    ).toBeNull();
    expect(h.service.resolvePool(h.bob.user.id, [])).toBeNull();
  });
});

// ── F2: fallback models ─────────────────────────────────────────────────────────

describe("F2 resolveModel offers fallback models", () => {
  /** Alice's two providers with these models, and her bot on `primary` on the first. */
  async function setup(primary: string, own: string[], other: string[]) {
    const h = harness();
    const a = (await h.add(h.alice.user.id)).provider;
    const b = (await h.add(h.alice.user.id, { name: "Other" })).provider;
    h.storage.providers.update(h.alice.user.id, a.id, { models: own });
    h.storage.providers.update(h.alice.user.id, b.id, { models: other });
    const preset = (
      providerId: ProviderId,
      model: string,
      temperature?: number,
    ) =>
      h.storage.modelPresets.create(h.alice.user.id, {
        id: newId("modelPreset"),
        scope: "user",
        name: model,
        providerId,
        model,
        ...(temperature !== undefined ? { temperature } : {}),
        createdAt: 1,
      });
    const fallbacks = () => {
      const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        model: { providerId: a.id, model: primary },
      });
      if (!bot) throw new Error("no bot");
      return h.service.resolveModel(h.alice.user.id, bot)?.fallbacks?.() ?? [];
    };
    return { a, b, preset, fallbacks };
  }

  test("a free model falls back to free models on its own provider only, never to another provider's", async () => {
    const t = await setup(
      "laguna:free",
      ["laguna:free", "gpt-paid", "nemotron:free"],
      ["paid-b", "other:free"],
    );
    t.preset(t.b.id, "b-named:free");
    expect(t.fallbacks().map((m) => m.model)).toEqual(["nemotron:free"]);
  });

  test("a paid model tries its provider's free models first, then the named models on that provider, each with its own defaults", async () => {
    const t = await setup("gpt-paid", ["gpt-paid", "x:free"], ["other:free"]);
    t.preset(t.a.id, "big-paid", 0.7);
    t.preset(t.b.id, "b-paid");
    const out = t.fallbacks();
    expect(out.map((m) => m.model)).toEqual(["x:free", "big-paid"]);
    expect(out[0]?.temperature).toBeUndefined();
    expect(out[1]?.temperature).toBe(0.7);
  });

  test("a model offered twice is offered once, and the primary never", async () => {
    const t = await setup("laguna:free", ["laguna:free", "nemotron:free"], []);
    t.preset(t.a.id, "nemotron:free");
    t.preset(t.a.id, "laguna:free");
    expect(t.fallbacks().map((m) => m.model)).toEqual(["nemotron:free"]);
  });

  test("at most MAX_FALLBACK_MODELS are offered, however many qualify", async () => {
    const t = await setup(
      "a:free",
      ["a:free", "b:free", "c:free", "d:free", "e:free"],
      [],
    );
    expect(t.fallbacks().map((m) => m.model)).toEqual(
      ["b:free", "c:free", "d:free", "e:free"].slice(0, MAX_FALLBACK_MODELS),
    );
  });
});

describe("OB-96 bot.setModel on a host bot: any model, no tick", () => {
  async function setup() {
    const h = harness();
    const p = (await h.add(h.alice.user.id)).provider;
    h.storage.providers.update(h.alice.user.id, p.id, {
      models: ["gpt-4o", "nemotron:free", "mystery-1"],
    });
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      sandbox: { mode: "host" },
      model: { providerId: p.id, model: "gpt-4o" },
    });
    return { ...h, p, ref: (model: string) => ({ providerId: p.id, model }) };
  }

  test("a host bot moves to a free model with no tick, and nothing is audited as an override", async () => {
    const h = await setup();
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: h.ref("nemotron:free"),
    });
    expect(bot.model?.model).toBe("nemotron:free");
    expect(bot.untrustedModelAck).toBeUndefined();
    expect(
      h.storage.audit
        .list(h.alice.user.id, {})
        .filter((r) => r.kind === "model.untrusted_accepted"),
    ).toEqual([]);
  });

  test("an older client's acceptUntrustedModel is accepted and ignored", async () => {
    const h = await setup();
    const { bot } = await h.call(h.alice.user.id, "bot.setModel", {
      botId: h.alice.bot.id,
      model: h.ref("mystery-1"),
      acceptUntrustedModel: true,
    });
    expect(bot.model?.model).toBe("mystery-1");
    expect(bot.untrustedModelAck).toBeUndefined();
  });
});

describe("OB-96 the retired model.trust.* methods", () => {
  test("model.trust.set changes nothing and both answer an empty list", async () => {
    const h = harness();
    const set = await h.call(h.alice.user.id, "model.trust.set", {
      trusted: ["gpt-4o"],
    });
    expect(set.trusted).toEqual([]);
    const listed = await h.call(h.alice.user.id, "model.trust.list", {});
    expect(listed.trusted).toEqual([]);
    expect(
      h.storage.audit
        .list(h.alice.user.id, {})
        .filter((r) => r.kind === "model.trust"),
    ).toEqual([]);
  });
});

describe("D-09 reasoning defaults", () => {
  test("the Hub default persists and only the owner can change it", async () => {
    const h = harness();
    try {
      const user = h.alice.user.id;
      expect(await h.call(user, "reasoning.default.get", {})).toEqual({
        effort: null,
      });
      expect(
        await h.call(user, "reasoning.default.set", { effort: "high" }),
      ).toEqual({ effort: "high" });
      expect(h.storage.providers.getReasoningDefault()).toBe("high");
      expect(
        (
          await h.failure(() =>
            h.call(h.bob.user.id, "reasoning.default.set", { effort: "off" }),
          )
        ).code,
      ).toBe(ErrorCode.Forbidden);
      expect(await h.call(h.bob.user.id, "reasoning.default.get", {})).toEqual({
        effort: "high",
      });
      await h.call(user, "reasoning.default.set", { effort: null });
      expect(h.storage.providers.getReasoningDefault()).toBeNull();
    } finally {
      h.storage.close();
    }
  });

  test("a bot override wins over the Hub default, a model without a knob omits effort, and an unsupported one is clamped", async () => {
    const h = harness();
    try {
      const user = h.alice.user.id;
      const { provider } = await h.add(user, {
        baseUrl: "https://api.openai.com/v1",
      });
      // D-06: resolveModel reads the stored bot, so each case is saved first.
      const resolve = (patch: Parameters<typeof h.storage.bots.update>[2]) => {
        const saved = h.storage.bots.update(user, h.alice.bot.id, patch);
        return saved ? h.service.resolveModel(user, saved) : null;
      };
      const model = { providerId: provider.id, model: "gpt-5.2" };
      h.storage.providers.setReasoningDefault("high");
      expect(resolve({ model })).toMatchObject({
        model: "gpt-5.2",
        providerName: provider.name,
        reasoningEffort: "high",
      });
      expect(resolve({ reasoningEffort: "none" })?.reasoningEffort).toBe(
        "none",
      );
      expect(
        resolve({
          model: { ...model, model: "gpt-4o" },
          reasoningEffort: null,
        })?.reasoningEffort,
      ).toBeUndefined();
      expect(
        resolve({
          model: { ...model, model: "gpt-5.1" },
          reasoningEffort: "xhigh",
        })?.reasoningEffort,
      ).toBe("high");
    } finally {
      h.storage.close();
    }
  });
});

test("capability requests use the stored redacted key, refuse other origins and stop after provider removal", async () => {
  const h = harness();
  const view = await h.add(h.alice.user.id, { baseUrl: "https://api.x.ai/v1" });
  const p = h.storage.providers.get(h.alice.user.id, view.provider.id);
  if (!p) throw new Error("missing provider");
  const fetch = h.service.capabilityFetch(p);
  await fetch("https://api.x.ai/v1/tts", { method: "POST" });
  expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(h.sent.at(-1)?.redirect).toBe("error");
  h.logger.info("probe", { key: KEY });
  expect(h.lines.join(" ")).not.toContain(KEY);
  const count = h.sent.length;
  for (const url of [
    "https://evil.example/v1/tts",
    "http://api.x.ai/v1/tts",
    "https://api.x.ai/outside",
    "https://user@api.x.ai/v1/tts",
  ]) {
    await expect(fetch(url, {})).rejects.toThrow("destination refused");
  }
  expect(h.sent).toHaveLength(count);
  h.storage.providers.update(h.alice.user.id, p.id, {
    baseUrl: "https://other.example/v1",
  });
  await expect(fetch("https://api.x.ai/v1/tts", {})).rejects.toThrow(
    "unavailable",
  );
  h.storage.providers.delete(h.alice.user.id, p.id);
  await expect(fetch("https://api.x.ai/v1/tts", {})).rejects.toThrow(
    "unavailable",
  );
  expect(h.sent).toHaveLength(count);
});

describe("DF-29 provider model filters", () => {
  test("the first successful catalog chooses defaults once and refreshes preserve curation", async () => {
    let count = 31;
    const h = harness({
      reply: () => ({
        body: JSON.stringify({
          data: Array.from({ length: count }, (_, i) => ({ id: `m${i}` })),
        }),
      }),
    });
    try {
      const { provider } = await h.add(h.alice.user.id);
      const first = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(first.modelFilter).toEqual({
        mode: "only",
        ids: Array.from({ length: 31 }, (_, i) => `m${i}`)
          .sort()
          .slice(0, 10),
      });
      await h.call(h.alice.user.id, "provider.update", {
        providerId: provider.id,
        modelFilter: { mode: "only", ids: ["m3"] },
      });
      count = 32;
      const again = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(again.modelFilter).toEqual({ mode: "only", ids: ["m3"] });
      const { provider: small } = await h.add(h.alice.user.id);
      count = 30;
      expect(
        (
          await h.call(h.alice.user.id, "provider.test", {
            providerId: small.id,
          })
        ).modelFilter,
      ).toEqual({ mode: "all_except", ids: [] });
    } finally {
      h.storage.close();
    }
  });

  test("initial curation retains bot, Approval brain and capability selections and never changes execution", async () => {
    const h = harness();
    try {
      const { provider } = await h.add(h.alice.user.id);
      const ref = { providerId: provider.id, model: "m1" };
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, { model: ref });
      h.storage.runtimeSettings.setApprovalBrain({
        kind: "api",
        ...ref,
        model: "default",
      });
      h.storage.db
        .query(
          "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?)",
        )
        .run(
          h.alice.user.id,
          JSON.stringify({ image: { ...ref, model: "image" } }),
        );
      const filter = h.storage.providers.initializeModelFilter(
        h.alice.user.id,
        provider.id,
        Array.from({ length: 31 }, (_, i) => `m${i}`),
      );
      expect(new Set(filter.ids)).toEqual(
        new Set([
          "m1",
          "default",
          "image",
          "m0",
          "m2",
          "m3",
          "m4",
          "m5",
          "m6",
          "m7",
          "m8",
          "m9",
          "m10",
        ]),
      );
      await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      await h.call(h.alice.user.id, "provider.update", {
        providerId: provider.id,
        modelFilter: { mode: "only", ids: [] },
      });
      expect(
        h.service.resolveModel(
          h.alice.user.id,
          h.storage.bots.get(h.alice.user.id, h.alice.bot.id) ?? h.alice.bot,
        ),
      ).toBeTruthy();
      expect(
        h.storage.bots.get(h.alice.user.id, h.alice.bot.id)?.model,
      ).toEqual(ref);
    } finally {
      h.storage.close();
    }
  });

  test("neither a member nor the owner can change a filter on another user's provider", async () => {
    const h = harness();
    try {
      const params = {
        providerId: h.alice.provider.id,
        modelFilter: { mode: "only", ids: [] },
      };
      expect(
        (
          await h.failure(() =>
            h.call(h.bob.user.id, "provider.update", params),
          )
        ).code,
      ).toBe(ErrorCode.NotFound);
      expect(
        (
          await h.failure(() =>
            h.call(h.alice.user.id, "provider.update", {
              ...params,
              providerId: h.bob.provider.id,
            }),
          )
        ).code,
      ).toBe(ErrorCode.NotFound);
    } finally {
      h.storage.close();
    }
  });
});

describe("per-brain allowSwarm on API providers", () => {
  test("provider.list, provider.update, and apiBrains include allowSwarm: true only when enabled, and provider.remove deletes brain_settings", async () => {
    const h = harness();
    try {
      const { provider } = await h.add(h.alice.user.id, { name: "SwarmAPI" });
      await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });

      const listBefore = await h.call(h.alice.user.id, "provider.list", {});
      const viewBefore = listBefore.providers.find((p) => p.id === provider.id);
      expect(viewBefore).toBeDefined();
      expect(viewBefore).not.toHaveProperty("allowSwarm");

      const brainsBefore = await h.service.apiBrains(h.alice.user.id);
      const brainBefore = brainsBefore.find(
        (b) => b.id === `api:${provider.id}`,
      );
      expect(brainBefore).toBeDefined();
      expect(brainBefore).not.toHaveProperty("allowSwarm");

      h.storage.runtimeSettings.setAllowSwarm(`api:${provider.id}`, true, 100);

      const listAfter = await h.call(h.alice.user.id, "provider.list", {});
      expect(
        listAfter.providers.find((p) => p.id === provider.id)?.allowSwarm,
      ).toBe(true);

      const updated = await h.call(h.alice.user.id, "provider.update", {
        providerId: provider.id,
        name: "SwarmAPI2",
      });
      expect(updated.provider.allowSwarm).toBe(true);

      const brainsAfter = await h.service.apiBrains(h.alice.user.id);
      expect(
        brainsAfter.find((b) => b.id === `api:${provider.id}`)?.allowSwarm,
      ).toBe(true);

      await h.call(h.alice.user.id, "provider.remove", {
        providerId: provider.id,
      });
      expect(h.storage.runtimeSettings.allowSwarm(`api:${provider.id}`)).toBe(
        false,
      );
    } finally {
      h.storage.close();
    }
  });

  test("Google Gemini API provider uses x-goog-api-key for /v1beta/decisions via capabilityFetch and provider.test", async () => {
    const h = harness({
      reply: (sent) => {
        if (sent.url.endsWith("/models")) {
          return {
            status: 200,
            body: JSON.stringify({
              data: [
                { id: "models/gemini-2.5-flash" },
                { id: "models/gemini-decision-2" },
              ],
            }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            answers: {
              ping: { type: "choice", choice: "yes", confidence: 0.99 },
            },
          }),
        };
      },
    });
    try {
      const { provider } = await h.call(h.alice.user.id, "provider.add", {
        name: "Google Gemini API",
        kind: "openai-compatible",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        auth: "api_key",
        apiKey: "AIza-test-gemini-key-12345",
      });
      const testRes = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
        chatModel: "models/gemini-decision-2",
      });
      expect(testRes.ok).toBe(true);
      expect(testRes.chat?.ok).toBe(true);

      const decisionTestReq = h.sent.find((r) => r.url.endsWith("/decisions"));
      expect(decisionTestReq?.url).toBe(
        "https://generativelanguage.googleapis.com/v1beta/decisions",
      );
      expect(decisionTestReq?.headers["x-goog-api-key"]).toBe(
        "AIza-test-gemini-key-12345",
      );
      expect(decisionTestReq?.headers.authorization).toBeUndefined();
      expect(JSON.parse(decisionTestReq?.body ?? "{}")).toMatchObject({
        model: "models/gemini-decision-2",
        input: "Ping check: select yes.",
      });

      const stored = h.storage.providers.get(h.alice.user.id, provider.id);
      if (!stored) throw new Error("expected provider");
      const capFetch = h.service.capabilityFetch(stored);
      await capFetch(
        "https://generativelanguage.googleapis.com/v1beta/decisions",
        { method: "POST", body: "{}" },
      );
      const capDecision = h.sent.at(-1);
      expect(capDecision?.headers["x-goog-api-key"]).toBe(
        "AIza-test-gemini-key-12345",
      );
      expect(capDecision?.headers.authorization).toBeUndefined();

      await capFetch(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        { method: "POST", body: "{}" },
      );
      const capOpenAi = h.sent.at(-1);
      expect(capOpenAi?.headers.authorization).toBe(
        "Bearer AIza-test-gemini-key-12345",
      );
      expect(capOpenAi?.headers["x-goog-api-key"]).toBeUndefined();
    } finally {
      h.storage.close();
    }
  });
});

describe("resolveBrainModel reasoning override and untested provider fail-closed", () => {
  test("sends brain.reasoning on OpenRouter even when bot has a different saved reasoningEffort, and rejects untested providers", async () => {
    const h = harness({
      reply: (sent) => {
        if (sent.url.endsWith("/models")) {
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "deepseek/deepseek-r1",
                  reasoning: {
                    supported_efforts: ["low", "medium", "high"],
                    default_effort: "medium",
                  },
                },
              ],
            }),
          };
        }
        return {
          contentType: "text/event-stream",
          body: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
      });
      const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        reasoningEffort: "high",
      });
      if (!bot) throw new Error("expected bot");

      // Untested provider (models: []) must fail closed
      expect(
        h.service.resolveBrainModel(h.alice.user.id, bot, {
          kind: "api",
          providerId: provider.id,
          model: "deepseek/deepseek-r1",
          reasoning: "low",
        }),
      ).toBeNull();

      await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });

      const resolved = h.service.resolveBrainModel(h.alice.user.id, bot, {
        kind: "api",
        providerId: provider.id,
        model: "deepseek/deepseek-r1",
        reasoning: "low",
      });
      expect(resolved).not.toBeNull();
      expect(resolved?.reasoningEffort).toBe("low");
      if (!resolved) throw new Error("expected resolved model");

      for await (const _ev of resolved.llm.stream({
        model: resolved.model,
        messages: [{ role: "user", content: "hi" }],
        ...(resolved.reasoningEffort !== undefined
          ? { reasoningEffort: resolved.reasoningEffort }
          : {}),
      })) {
        // drain
      }
      const chatReq = h.sent.at(-1);
      const parsed = JSON.parse(chatReq?.body ?? "{}") as {
        reasoning?: { effort?: string };
      };
      expect(parsed.reasoning?.effort).toBe("low");
    } finally {
      h.storage.close();
    }
  });

  test("Anthropic provider paginates /v1/models and auto-refreshes newly released 5.6 models on TTL", async () => {
    let clock = 1_000_000;
    let release56 = false;
    const h = harness({
      now: () => clock,
      reply: (s) => {
        if (s.url.includes("/messages")) {
          return { body: JSON.stringify({ id: "msg_1" }) };
        }
        if (s.url.includes("after_id=claude-sonnet-5-5")) {
          return {
            body: JSON.stringify({
              data: [{ id: "claude-opus-5-6" }, { id: "claude-sonnet-5-6" }],
              has_more: false,
            }),
          };
        }
        return {
          body: JSON.stringify({
            data: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5" }],
            has_more: release56,
            ...(release56 ? { last_id: "claude-sonnet-5-5" } : {}),
          }),
        };
      },
    });
    try {
      const { provider } = await h.call(h.alice.user.id, "provider.add", {
        name: "Anthropic",
        kind: "anthropic",
        apiKey: KEY,
      });
      const initial = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(initial.ok).toBe(true);
      expect(initial.models).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);

      // Upstream releases Claude 5.6 across a paginated /v1/models response;
      // after the refresh TTL, provider.list & apiBrains discover them automatically.
      release56 = true;
      clock += 61 * 60 * 1000;
      const listed = await h.call(h.alice.user.id, "provider.list", {});
      const updated = listed.providers.find((p) => p.id === provider.id);
      expect(updated?.models).toEqual([
        "claude-haiku-5-5",
        "claude-opus-5-6",
        "claude-sonnet-5-5",
        "claude-sonnet-5-6",
      ]);
      expect(updated?.reasoning?.["claude-opus-5-6"]).toEqual({
        levels: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      });
      expect(updated?.reasoning?.["claude-sonnet-5-6"]).toEqual({
        levels: ["low", "medium", "high", "xhigh", "max"],
        default: "medium",
      });
      const brains = await h.service.apiBrains(h.alice.user.id);
      const brain = brains.find((b) => b.id === `api:${provider.id}`);
      expect(brain?.models.map((m) => m.id)).toContain("claude-opus-5-6");
      expect(brain?.models.map((m) => m.id)).toContain("claude-sonnet-5-6");
    } finally {
      h.storage.close();
    }
  });
});

describe("live stream idle timeout and proxy OpenRouter detection", () => {
  test("live streams from resolveRef do not inherit the short provider.test timeout", async () => {
    const h = harness({
      testTimeoutMs: 40,
      reply: async (s) => {
        if (s.url.endsWith("/chat/completions")) {
          await Bun.sleep(70);
          return {
            contentType: "text/event-stream",
            body: `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { content: "slow ok" },
                  finish_reason: "stop",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
          };
        }
        return { body: JSON.stringify({ data: [{ id: "m1" }] }) };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        apiKey: "sk-or-v1-proxy-test",
      });
      h.storage.providers.update(h.alice.user.id, provider.id, {
        models: ["m1"],
      });
      const resolved = h.service.resolveRef(h.alice.user.id, {
        providerId: provider.id,
        model: "m1",
      });
      expect(resolved).not.toBeNull();
      if (!resolved) throw new Error("expected resolved provider");
      const events = [];
      for await (const ev of resolved.llm.stream({
        model: "m1",
        messages: [{ role: "user", content: "hi" }],
        disableReasoning: true,
      })) {
        events.push(ev);
      }
      expect(events).toContainEqual({ type: "text", text: "slow ok" });
      expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
      const sentBody = JSON.parse(
        String(h.sent.find((s) => s.url.endsWith("/chat/completions"))?.body),
      );
      // Provider named "OpenRouter" behind custom baseUrl still sends OpenRouter reasoning disable.
      expect(sentBody.reasoning).toEqual({ enabled: false });
    } finally {
      h.storage.close();
    }
  });
});

describe("live catalog token pricing (OpenRouter, NanoGPT, auto-refresh)", () => {
  test("OpenRouter populates normalized pricing on provider.test, provider.list, and apiBrains — and auto-refreshes already-configured accounts", async () => {
    let modelCalls = 0;
    const h = harness({
      reply: (sent) => {
        if (sent.url === "https://openrouter.ai/api/v1/models") {
          modelCalls++;
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "moonshotai/kimi-k3.2-flash",
                  pricing: {
                    prompt: "0.0000003",
                    completion: "0.0000012",
                    input_cache_read: "0.000000006",
                  },
                },
                {
                  id: "prime-intellect/intellect-4:free",
                  pricing: { prompt: "0", completion: "0" },
                },
                {
                  id: "openrouter/auto",
                  pricing: { prompt: "-1", completion: "-1" },
                },
              ],
            }),
          };
        }
        return {
          body: JSON.stringify({
            choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          }),
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
      });
      // Simulate an already-configured account stored in SQLite before pricing shipped.
      h.storage.providers.update(h.alice.user.id, provider.id, {
        models: [
          "moonshotai/kimi-k3.2-flash",
          "prime-intellect/intellect-4:free",
          "openrouter/auto",
        ],
      });
      const listed = await h.call(h.alice.user.id, "provider.list", {});
      expect(modelCalls).toBe(1);
      const pv = listed.providers.find((p) => p.id === provider.id);
      expect(pv?.pricing).toMatchObject({
        "moonshotai/kimi-k3.2-flash": {
          input: 0.3,
          output: 1.2,
          cached: 0.006,
        },
        "prime-intellect/intellect-4:free": { input: 0, output: 0 },
        "google/gemini-decision-2": { input: 0.1, output: 0, cached: 0.01 },
        "typesafe/jev-1.16": { input: 0.2, output: 0.8, cached: 0.02 },
      });
      // Dynamic router (-1) must be omitted.
      expect(pv?.pricing?.["openrouter/auto"]).toBeUndefined();

      // apiBrains exposes pricing on BrainView.models too.
      const brains = await h.service.apiBrains(h.alice.user.id);
      const orBrain = brains.find((b) => b.id === `api:${provider.id}`);
      expect(
        orBrain?.models.find((m) => m.id === "moonshotai/kimi-k3.2-flash")
          ?.pricing,
      ).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });
      expect(
        orBrain?.models.find((m) => m.id === "openrouter/auto")?.pricing,
      ).toBeUndefined();

      // Toggling modelFilter via provider.update preserves live pricing without flicker.
      const updated = await h.call(h.alice.user.id, "provider.update", {
        providerId: provider.id,
        modelFilter: { mode: "only", ids: ["moonshotai/kimi-k3.2-flash"] },
      });
      expect(updated.provider.pricing?.["moonshotai/kimi-k3.2-flash"]).toEqual({
        input: 0.3,
        output: 1.2,
        cached: 0.006,
      });

      // provider.test also returns pricing in ProviderTestResult.
      const tested = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(tested.ok).toBe(true);
      expect(tested.pricing?.["moonshotai/kimi-k3.2-flash"]).toEqual({
        input: 0.3,
        output: 1.2,
        cached: 0.006,
      });
    } finally {
      h.storage.close();
    }
  });

  test("NanoGPT requests ?detailed=true, normalizes per-1k cached reads, and auto-refreshes existing accounts", async () => {
    const requestedUrls: string[] = [];
    const h = harness({
      reply: (sent) => {
        requestedUrls.push(sent.url);
        if (sent.url === "https://nano-gpt.com/api/v1/models?detailed=true") {
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "particle-ai/particle-1",
                  pricing: {
                    prompt: 0.25,
                    completion: 1,
                    cacheReadInputPer1kTokens: 0.00003,
                    currency: "USD",
                    unit: "per_million_tokens",
                  },
                },
                {
                  id: "nano-gpt-help",
                  pricing: {
                    prompt: 0,
                    completion: 0,
                    currency: "USD",
                    unit: "per_million_tokens",
                  },
                },
              ],
            }),
          };
        }
        return {
          body: JSON.stringify({
            choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          }),
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "NanoGPT",
        baseUrl: "https://nano-gpt.com/api/v1",
      });
      // Pre-existing NanoGPT account with cached model names only.
      h.storage.providers.update(h.alice.user.id, provider.id, {
        models: ["particle-ai/particle-1", "nano-gpt-help"],
      });

      const listed = await h.call(h.alice.user.id, "provider.list", {});
      expect(requestedUrls).toContain(
        "https://nano-gpt.com/api/v1/models?detailed=true",
      );
      const pv = listed.providers.find((p) => p.id === provider.id);
      expect(pv?.pricing).toEqual({
        "particle-ai/particle-1": { input: 0.25, output: 1, cached: 0.03 },
        "nano-gpt-help": { input: 0, output: 0 },
      });

      const brains = await h.service.apiBrains(h.alice.user.id);
      const nanoBrain = brains.find((b) => b.id === `api:${provider.id}`);
      expect(
        nanoBrain?.models.find((m) => m.id === "particle-ai/particle-1")
          ?.pricing,
      ).toEqual({ input: 0.25, output: 1, cached: 0.03 });
    } finally {
      h.storage.close();
    }
  });

  test("NanoGPT discovers live reasoning effort levels via ?detailed=true, omits toggle-only models, and forwards clamped reasoning_effort", async () => {
    const h = harness({
      reply: (sent) => {
        if (sent.url === "https://nano-gpt.com/api/v1/models?detailed=true") {
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "deepseek/deepseek-v4.1-flash-1214-abliterated",
                  capabilities: { reasoning: true },
                  reasoning: {
                    default_enabled: true,
                    toggleable: true,
                    supports_budget: false,
                  },
                },
                {
                  id: "lyber/deepseek-v4.1-flash-1214-abliterated",
                  capabilities: { reasoning: true },
                  reasoning: {
                    supported_efforts: ["none", "low", "high", "xhigh", "max"],
                    default_enabled: false,
                    toggleable: true,
                  },
                  reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
                },
              ],
            }),
          };
        }
        return {
          contentType: "text/event-stream",
          body: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "NanoGPT",
        baseUrl: "https://nano-gpt.com/api/v1",
      });
      h.storage.providers.update(h.alice.user.id, provider.id, {
        models: [
          "deepseek/deepseek-v4.1-flash-1214-abliterated",
          "lyber/deepseek-v4.1-flash-1214-abliterated",
        ],
      });

      const listed = await h.call(h.alice.user.id, "provider.list", {});
      const pv = listed.providers.find((p) => p.id === provider.id);
      expect(pv?.reasoning).toEqual({
        "lyber/deepseek-v4.1-flash-1214-abliterated": {
          levels: ["none", "low", "high", "xhigh", "max"],
        },
      });

      const brains = await h.service.apiBrains(h.alice.user.id);
      const nanoBrain = brains.find((b) => b.id === `api:${provider.id}`);
      expect(
        nanoBrain?.models.find(
          (m) => m.id === "lyber/deepseek-v4.1-flash-1214-abliterated",
        )?.reasoning,
      ).toEqual(["none", "low", "high", "xhigh", "max"]);
      expect(
        nanoBrain?.models.find(
          (m) => m.id === "deepseek/deepseek-v4.1-flash-1214-abliterated",
        )?.reasoning,
      ).toEqual([]);

      const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        model: {
          providerId: provider.id,
          model: "lyber/deepseek-v4.1-flash-1214-abliterated",
        },
        reasoningEffort: "xhigh",
      });
      if (!bot) throw new Error("expected bot");

      const resolved = h.service.resolveModel(h.alice.user.id, bot);
      expect(resolved?.reasoningEffort).toBe("xhigh");
      if (!resolved) throw new Error("expected resolved model");
      for await (const _ev of resolved.llm.stream({
        model: resolved.model,
        messages: [{ role: "user", content: "hi" }],
      })) {
        // drain
      }
      const chatReq = h.sent.at(-1);
      const parsed = JSON.parse(chatReq?.body ?? "{}") as {
        reasoning_effort?: string;
        reasoning?: unknown;
      };
      expect(parsed.reasoning_effort).toBe("xhigh");
      expect(parsed.reasoning).toBeUndefined();
    } finally {
      h.storage.close();
    }
  });

  test("Vercel AI Gateway discovers live reasoning_options and sends reasoning.effort on live streams", async () => {
    const h = harness({
      reply: (sent) => {
        if (sent.url === "https://ai-gateway.vercel.sh/v1/models") {
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "deepseek/deepseek-v3.2",
                  reasoning_options: [
                    { type: "toggle" },
                    {
                      type: "effort",
                      values: ["none", "low", "medium", "high"],
                    },
                  ],
                },
              ],
            }),
          };
        }
        return {
          contentType: "text/event-stream",
          body: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "Vercel AI Gateway",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
      });
      const tested = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(tested.ok).toBe(true);
      expect(tested.reasoning).toEqual({
        "deepseek/deepseek-v3.2": {
          levels: ["none", "low", "medium", "high"],
        },
      });

      const bot = h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        model: {
          providerId: provider.id,
          model: "deepseek/deepseek-v3.2",
        },
        reasoningEffort: "high",
      });
      if (!bot) throw new Error("expected bot");

      const resolved = h.service.resolveModel(h.alice.user.id, bot);
      expect(resolved?.reasoningEffort).toBe("high");
      if (!resolved) throw new Error("expected resolved model");
      for await (const _ev of resolved.llm.stream({
        model: resolved.model,
        messages: [{ role: "user", content: "hi" }],
      })) {
        // drain
      }
      const chatReq = h.sent.at(-1);
      const parsed = JSON.parse(chatReq?.body ?? "{}") as {
        reasoning?: { effort?: string };
        reasoning_effort?: string;
      };
      expect(parsed.reasoning).toEqual({ effort: "high" });
      expect(parsed.reasoning_effort).toBeUndefined();
    } finally {
      h.storage.close();
    }
  });

  test("custom OpenAI-compatible gateway publishing reasoning.supported_efforts is discovered dynamically without hardcoded hosts", async () => {
    const h = harness({
      reply: (sent) => {
        if (sent.url === "https://gateway.example/v1/models") {
          return {
            body: JSON.stringify({
              data: [
                {
                  id: "deepseek/deepseek-v4.1-flash",
                  reasoning: {
                    supported_efforts: ["none", "low", "high", "max"],
                    default_effort: "high",
                  },
                },
              ],
            }),
          };
        }
        return {
          contentType: "text/event-stream",
          body: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      },
    });
    try {
      const { provider } = await h.add(h.alice.user.id, {
        name: "Custom Gateway",
        baseUrl: "https://gateway.example/v1",
      });
      const tested = await h.call(h.alice.user.id, "provider.test", {
        providerId: provider.id,
      });
      expect(tested.ok).toBe(true);
      expect(tested.reasoning).toEqual({
        "deepseek/deepseek-v4.1-flash": {
          levels: ["none", "low", "high", "max"],
          default: "high",
        },
      });
    } finally {
      h.storage.close();
    }
  });
});
