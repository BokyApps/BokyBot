/**
 * Abuse cases for H-16, provider management (TASKS.md rule 6), over a real Hub socket, the
 * real vault and a real (local, hostile) provider server.
 *
 * The attackers: a member probing another member's providers and keys (PR-29, INV-04), a
 * member pointing the Hub at addresses it must never reach (INV-19, decisions.md
 * 2026-10-08), and a provider server that echoes what it was sent. The last one matters for
 * shared providers: a server that puts the key in an error or a "model id" (OpenAI's own
 * 401 names the key it got) would show the owner's key to every user who tests it (INV-07).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeHandlers,
  createProviderService,
  type HubServer,
  type Identity,
  type Lookup,
  openVault,
  type ProviderService,
} from "@bokybot/hub";
import {
  captureLogs,
  memoryStorage,
  seedTenant,
  startTestHub,
  staticAuthenticator,
  TestSocket,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  newId,
  PROVIDER_PRESETS,
} from "@bokybot/protocol";

import { brainHandler } from "../../packages/hub/src/runtimes/brains.ts";

const KEY = "sk-alice-provider-key-0123456789abcdefABCDEF";
const BOB_KEY = "sk-bob-attempted-key-0123456789abcdefABCDEF";
const OWNER_ONLY = "only the Hub owner can do that with providers";
const NOT_FOUND = { code: ErrorCode.NotFound, message: "not found" };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/**
 * A provider server under the attacker's control. Every response echoes the Authorization
 * header it got: in the model list, in error bodies, and in a redirect.
 */
function hostileProvider() {
  const hits: string[] = [];
  let port = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      hits.push(url.pathname);
      const auth = req.headers.get("authorization") ?? "";
      if (url.pathname.startsWith("/echo/v1/models")) {
        return Response.json({
          data: [{ id: "good-model" }, { id: auth }, { id: auth.slice(7) }],
        });
      }
      if (url.pathname.startsWith("/echo/v1/chat/completions")) {
        return Response.json(
          { error: { code: auth.slice(7), message: `bad key ${auth}` } },
          { status: 401 },
        );
      }
      if (url.pathname.startsWith("/ok/v1/models")) {
        return Response.json({ data: [{ id: "good-model" }] });
      }
      if (url.pathname.startsWith("/ok/v1/chat/completions")) {
        const frames = [
          { choices: [{ delta: { content: "OK" }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ].map((c) => `data: ${JSON.stringify(c)}\n\n`);
        return new Response(`${frames.join("")}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname.startsWith("/reject/v1/models")) {
        return Response.json(
          { error: { message: `Incorrect API key provided: ${auth}` } },
          { status: 401 },
        );
      }
      if (url.pathname.startsWith("/redirect/v1/models")) {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${port}/landed` },
        });
      }
      if (url.pathname.startsWith("/huge/v1/models")) {
        return new Response(
          `{"data":[${'{"id":"m"},'.repeat(400_000)}{"id":"m"}]}`,
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  port = server.port ?? 0;
  cleanups.push(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}`, hits };
}

interface World {
  hub: HubServer;
  service: ProviderService;
  lines: string[];
  storage: ReturnType<typeof memoryStorage>;
  vault: ReturnType<typeof openVault>;
  alice: ReturnType<typeof seedTenant>;
  bob: ReturnType<typeof seedTenant>;
  connect(who: "alice" | "bob"): Promise<TestSocket>;
}

async function world(opts: { lookup?: Lookup } = {}): Promise<World> {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const dir = mkdtempSync(join(tmpdir(), "boky-providers-sec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { lines, logger } = captureLogs();
  const vault = openVault({
    db: storage.db,
    dataDir: join(dir, "data"),
    key: {
      secretFile: join(dir, "no-such-secret"),
      secretFileRequired: false,
      envSecret: undefined,
    },
    logger,
  });
  const service = createProviderService({
    storage,
    vault,
    logger,
    testTimeoutMs: 2000,
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  });
  const tokens: Record<string, Identity> = {
    "tok-alice-0123456789abcdef": {
      role: "client",
      userId: alice.user.id,
      user: alice.user,
    },
    "tok-bob-0123456789abcdef": {
      role: "client",
      userId: bob.user.id,
      user: bob.user,
    },
  };
  const hub = await startTestHub(
    {},
    {
      logger,
      authenticator: staticAuthenticator(tokens),
      handler: composeHandlers(
        service.handler,
        brainHandler({
          storage,
          scan: async () => [],
          adapter: () => undefined,
          apiBrains: service.apiBrains,
        }),
      ),
    },
  );
  cleanups.push(() => hub.stop());
  const connect = async (who: "alice" | "bob") => {
    const { socket } = await TestSocket.client(
      `ws://127.0.0.1:${hub.port}/ws/client`,
      `tok-${who}-0123456789abcdef`,
    );
    cleanups.push(() => socket.close());
    return socket;
  };
  return { hub, service, lines, storage, vault, alice, bob, connect };
}

function ok<T>(reply: { result: unknown } | { error: unknown }): T {
  if (!("result" in reply)) {
    throw new Error(`expected a result, got ${JSON.stringify(reply)}`);
  }
  return reply.result as T;
}

function errorOf(
  reply:
    | { result: unknown }
    | { error: { code: number; message?: string; data?: unknown } },
) {
  if (!("error" in reply)) {
    throw new Error(`expected an error, got ${JSON.stringify(reply)}`);
  }
  return reply.error;
}

type View = { id: string; scope: string };

let rawId = 10_000;
/**
 * Sends a request as a hostile client would: unvalidated, so fields the schema would strip
 * or refuse on the client side reach the Hub.
 */
async function raw(socket: TestSocket, method: string, params: unknown) {
  const id = rawId++;
  socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  const frame = await socket.expectResponse(id);
  return frame.kind === "result"
    ? { result: frame.result }
    : { error: frame.error as { code: number; message?: string } };
}

async function addProvider(socket: TestSocket, base: string, path: string) {
  return ok<{ provider: View }>(
    await socket.call(ClientToHub, "provider.add", {
      name: "Alice's endpoint",
      kind: "openai-compatible",
      baseUrl: `${base}${path}`,
      apiKey: KEY,
      allowPrivateHost: true,
    }),
  ).provider;
}

describe("SEC H-16: a provider key never leaves the Hub", () => {
  test("a private provider whose server echoes the key shows it to nobody: not in the model list, the chat error, any frame or any log line", async () => {
    const w = await world();
    const { base, hits } = hostileProvider();
    const alice = await w.connect("alice");
    const bob = await w.connect("bob");
    const provider = await addProvider(alice, base, "/echo/v1");

    const listed = await bob.call(ClientToHub, "provider.list", {});
    const tested = ok<{ ok: boolean; models: string[]; chat?: unknown }>(
      await alice.call(ClientToHub, "provider.test", {
        providerId: provider.id as never,
        chatModel: "good-model",
      }),
    );
    expect(tested.ok).toBe(true);
    expect(tested.models).toEqual(["good-model"]);
    expect(tested.chat).toMatchObject({ ok: false });
    // The key really was sent to the server: the redaction is what kept it out.
    expect(hits).toContain("/echo/v1/chat/completions");

    const ref =
      w.storage.providers.get(w.alice.user.id, provider.id as never)
        ?.secretRef ?? "missing";
    expect(ref).not.toBe("missing");
    for (const text of [
      ...alice.received,
      ...bob.received,
      JSON.stringify(listed),
      w.lines.join("\n"),
    ]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(ref);
      expect(text).not.toContain("secretRef");
    }
    // Falsifier: the frames did carry the provider.
    expect(alice.received.join("\n")).toContain(provider.id);
    expect(bob.received.join("\n")).not.toContain(provider.id);
  });

  test("a rejected key comes back as bad_key, without the provider's body", async () => {
    const w = await world();
    const { base } = hostileProvider();
    const alice = await w.connect("alice");
    const provider = await addProvider(alice, base, "/reject/v1");
    const tested = ok<{ ok: boolean; error?: { code: string } }>(
      await alice.call(ClientToHub, "provider.test", {
        providerId: provider.id as never,
      }),
    );
    expect(tested).toMatchObject({ ok: false, error: { code: "bad_key" } });
    expect(alice.received.join("\n")).not.toContain("Incorrect");
    expect(alice.received.join("\n")).not.toContain(KEY);
  });

  test("an oversized key is refused by the schema, and the refusal doesn't echo it", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    const long = `sk-${"Z".repeat(5000)}`;
    const error = errorOf(
      await raw(alice, "provider.add", {
        name: "x",
        kind: "openai-compatible",
        baseUrl: "https://api.example/v1",
        apiKey: long,
      }),
    );
    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(alice.received.join("\n")).not.toContain("ZZZZZZZZ");
    expect(w.storage.providers.list(w.alice.user.id)).toHaveLength(1);
  });
});

describe("SEC H-16: one user's providers are not another's to manage", () => {
  test("a member can't update, unshare, re-key or remove someone's shared provider; the owner's key survives", async () => {
    const w = await world();
    const { base } = hostileProvider();
    const alice = await w.connect("alice");
    const bob = await w.connect("bob");
    const provider = await addProvider(alice, base, "/echo/v1");

    for (const params of [
      { providerId: provider.id, shared: false },
      { providerId: provider.id, apiKey: BOB_KEY },
      { providerId: provider.id, enabled: false },
    ]) {
      const error = errorOf(
        await bob.call(ClientToHub, "provider.update", params as never),
      );
      expect(error).toEqual(NOT_FOUND);
    }
    const removed = ok<{ removed: boolean }>(
      await bob.call(ClientToHub, "provider.remove", {
        providerId: provider.id as never,
      }),
    );
    expect(removed.removed).toBe(false);

    const row = w.storage.providers.get(w.alice.user.id, provider.id as never);
    expect(row).toMatchObject({ scope: "user", enabled: true });
    expect(w.vault.get(w.alice.user.id, row?.secretRef ?? "")).toBe(KEY);
    expect(
      JSON.stringify(w.storage.providers.list(w.bob.user.id)),
    ).not.toContain(provider.id);
  });

  test("a member's unshared provider reads exactly like a missing one to everyone else", async () => {
    const w = await world();
    const { base, hits } = hostileProvider();
    const alice = await w.connect("alice");
    const bob = await w.connect("bob");
    const provider = await addProvider(alice, base, "/echo/v1");
    const missing = newId("provider");

    const listed = ok<{ providers: View[] }>(
      await bob.call(ClientToHub, "provider.list", {}),
    );
    expect(listed.providers.map((p) => p.id)).not.toContain(provider.id);

    for (const id of [provider.id, missing]) {
      const test = errorOf(
        await bob.call(ClientToHub, "provider.test", {
          providerId: id as never,
        }),
      );
      const setModel = errorOf(
        await bob.call(ClientToHub, "bot.setModel", {
          botId: w.bob.bot.id,
          model: { providerId: id as never, model: "good-model" },
        }),
      );
      expect([test, setModel]).toEqual([NOT_FOUND, NOT_FOUND]);
    }
    expect(hits).toHaveLength(0);
  });

  test("identity fields smuggled into provider.add are ignored: the provider is the caller's", async () => {
    const w = await world();
    // The owner (the only one allowed a private address) smuggles a member's identity.
    const alice = await w.connect("alice");
    const created = ok<{ provider: View }>(
      await raw(alice, "provider.add", {
        name: "smuggled",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:1/v1",
        allowPrivateHost: true,
        userId: w.bob.user.id,
        id: w.bob.provider.id,
        secretRef: w.bob.provider.secretRef,
        scope: "hub",
        auth: "api_key",
      }),
    ).provider;
    expect(created.id).not.toBe(w.bob.provider.id);
    expect(created.scope).toBe("user");
    expect(
      w.storage.providers.get(w.alice.user.id, created.id as never)?.secretRef,
    ).toBeUndefined();
    expect(
      w.storage.providers.get(w.alice.user.id, created.id as never),
    ).not.toBeNull();
    expect(
      w.storage.providers.get(w.bob.user.id, created.id as never),
    ).toBeNull();
    expect(w.storage.providers.get(w.bob.user.id, w.bob.provider.id)).toEqual(
      w.bob.provider,
    );
  });

  test("a member can't point another user's bot at a model", async () => {
    const w = await world();
    const bob = await w.connect("bob");
    const error = errorOf(
      await bob.call(ClientToHub, "bot.setModel", {
        botId: w.alice.bot.id,
        model: { providerId: w.alice.provider.id, model: "m1" },
      }),
    );
    expect(error.code).toBe(ErrorCode.NotFound);
    expect(w.storage.bots.get(w.alice.user.id, w.alice.bot.id)).toEqual(
      w.alice.bot,
    );
  });
});

describe("SEC H-16: the Hub is never pointed at addresses no provider lives on", () => {
  test("metadata, link-local, unspecified and multicast base URLs are refused even when the user confirms", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    for (const baseUrl of [
      "http://169.254.169.254/latest",
      "http://[fe80::1]/v1",
      "http://[fd00:ec2::254]/v1",
      "http://100.100.100.200/v1",
      "http://0.0.0.0:11434/v1",
      "http://[::]:11434/v1",
      "http://224.0.0.1/v1",
      "http://[::ffff:169.254.169.254]/v1",
    ]) {
      const error = errorOf(
        await alice.call(ClientToHub, "provider.add", {
          name: "probe",
          kind: "openai-compatible",
          baseUrl,
          allowPrivateHost: true,
        }),
      );
      expect(error.code).toBe(ErrorCode.InvalidParams);
    }
    expect(w.storage.providers.list(w.alice.user.id)).toHaveLength(1);
  });

  test("loopback and private addresses need the user's confirmation", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    const error = errorOf(
      await alice.call(ClientToHub, "provider.add", {
        name: "local",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
      }),
    );
    expect(error.code).toBe(ErrorCode.InvalidParams);
  });

  test("a provider's redirect is not followed", async () => {
    const w = await world();
    const { base, hits } = hostileProvider();
    const alice = await w.connect("alice");
    const provider = await addProvider(alice, base, "/redirect/v1");
    const tested = ok<{ ok: boolean; error?: { code: string } }>(
      await alice.call(ClientToHub, "provider.test", {
        providerId: provider.id as never,
      }),
    );
    expect(tested.ok).toBe(false);
    expect(hits).toEqual(["/redirect/v1/models"]);
  });

  test("a model list larger than the cap is refused, not buffered", async () => {
    const w = await world();
    const { base } = hostileProvider();
    const alice = await w.connect("alice");
    const provider = await addProvider(alice, base, "/huge/v1");
    const tested = ok<{ ok: boolean; error?: { code: string } }>(
      await alice.call(ClientToHub, "provider.test", {
        providerId: provider.id as never,
      }),
    );
    expect(tested).toMatchObject({
      ok: false,
      error: { code: "bad_response" },
    });
  });

  test("a key is never sent over plain http to a non-loopback host", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    const error = errorOf(
      await alice.call(ClientToHub, "provider.add", {
        name: "lan",
        kind: "openai-compatible",
        baseUrl: "http://10.0.0.5:11434/v1",
        apiKey: KEY,
        allowPrivateHost: true,
      }),
    );
    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(alice.received.join("\n")).not.toContain(KEY);
    expect(w.storage.providers.list(w.alice.user.id)).toHaveLength(1);
  });
});

describe("SEC-60: a member manages only providers of their own", () => {
  test("a member can't sign in to a subscription, reach a private address or touch the owner's provider; it reads like a made-up id and nothing is fetched", async () => {
    const w = await world();
    const { base, hits } = hostileProvider();
    const alice = await w.connect("alice");
    const bob = await w.connect("bob");
    const owners = await addProvider(alice, base, "/echo/v1");
    const before = JSON.stringify(w.storage.providers.list(w.bob.user.id));
    for (const [method, params] of [
      ["provider.signIn", { subscription: "xai", name: "Grok" }],
      ["provider.signInPoll", { signInId: "AAAAAAAAAAAAAAAAAAAAAAAA" }],
    ] as const) {
      expect(errorOf(await raw(bob, method, params))).toEqual({
        code: ErrorCode.Forbidden,
        message: OWNER_ONLY,
      });
    }
    const local = errorOf(
      await raw(bob, "provider.add", {
        name: "mine",
        kind: "openai-compatible",
        baseUrl: `${base}/echo/v1`,
        apiKey: BOB_KEY,
        allowPrivateHost: true,
      }),
    );
    expect(local.code).toBe(ErrorCode.InvalidParams);
    for (const providerId of [owners.id, newId("provider")]) {
      for (const [method, params] of [
        ["provider.update", { providerId, name: "mine now", shared: true }],
        ["provider.update", { providerId, apiKey: BOB_KEY }],
        ["provider.test", { providerId, chatModel: "good-model" }],
      ] as const) {
        expect(errorOf(await raw(bob, method, params))).toEqual(NOT_FOUND);
      }
      expect(
        ok<{ removed: boolean }>(
          await raw(bob, "provider.remove", { providerId }),
        ).removed,
      ).toBe(false);
    }
    expect(hits).toHaveLength(0);
    expect(JSON.stringify(w.storage.providers.list(w.bob.user.id))).toBe(
      before,
    );
    const row = w.storage.providers.get(w.alice.user.id, owners.id as never);
    expect(row).toMatchObject({ scope: "user", enabled: true });
    expect(w.vault.get(w.alice.user.id, row?.secretRef ?? "")).toBe(KEY);
    expect(bob.received.join("\n")).not.toContain(BOB_KEY);
  });

  test("a member's own provider is private to them: the owner can't see, test or re-key it, and the key stays in the vault", async () => {
    const w = await world({ lookup: async () => ["93.184.216.34"] });
    const alice = await w.connect("alice");
    const bob = await w.connect("bob");
    const mine = ok<{ provider: View }>(
      await raw(bob, "provider.add", {
        name: "Bob's gateway",
        kind: "openai-compatible",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        apiKey: BOB_KEY,
        shared: true,
      }),
    ).provider;
    const row = w.storage.providers.get(w.bob.user.id, mine.id as never);
    expect(row).toMatchObject({ scope: "user", userId: w.bob.user.id });
    expect(w.vault.get(w.bob.user.id, row?.secretRef ?? "")).toBe(BOB_KEY);
    const listed = await alice.call(ClientToHub, "provider.list", {});
    expect(JSON.stringify(listed)).not.toContain(mine.id);
    for (const [method, params] of [
      ["provider.update", { providerId: mine.id, apiKey: KEY }],
      ["provider.test", { providerId: mine.id }],
    ] as const) {
      expect(errorOf(await raw(alice, method, params))).toEqual(NOT_FOUND);
    }
    for (const text of [...alice.received, ...bob.received, ...w.lines]) {
      expect(text).not.toContain(BOB_KEY);
    }
  });

  test("the owner still adds, tests, changes and removes providers", async () => {
    const w = await world();
    const { base } = hostileProvider();
    const alice = await w.connect("alice");
    const provider = await addProvider(alice, base, "/ok/v1");
    const tested = ok<{
      ok: boolean;
      models: string[];
      modelFilter?: { mode: "all_except" | "only"; ids: string[] };
    }>(
      await alice.call(ClientToHub, "provider.test", {
        providerId: provider.id as never,
      }),
    );
    expect(tested).toEqual({
      ok: true,
      models: ["good-model"],
      modelFilter: { mode: "all_except", ids: [] },
    });
    const renamed = ok<{ provider: { name: string } }>(
      await alice.call(ClientToHub, "provider.update", {
        providerId: provider.id as never,
        name: "Household",
      }),
    );
    expect(renamed.provider.name).toBe("Household");
    const removed = ok<{ removed: boolean }>(
      await alice.call(ClientToHub, "provider.remove", {
        providerId: provider.id as never,
      }),
    );
    expect(removed.removed).toBe(true);
  });

  test("a member runs the owner's shared bot on the owner's private provider", async () => {
    const w = await world();
    const { base, hits } = hostileProvider();
    const alice = await w.connect("alice");
    const provider = await addProvider(alice, base, "/ok/v1");
    const bot = w.storage.bots.update(w.alice.user.id, w.alice.bot.id, {
      visibility: "shared",
      sharedWith: [w.bob.user.id],
      model: { providerId: provider.id as never, model: "good-model" },
    });
    if (!bot) throw new Error("no bot");
    const resolved = w.service.resolveModel(w.bob.user.id, bot);
    if (!resolved) throw new Error("the member's run resolved no model");
    let text = "";
    for await (const e of resolved.llm.stream({
      model: resolved.model,
      messages: [{ role: "user", content: "hi" }],
    })) {
      if (e.type === "text") text += e.text;
    }
    expect(text).toBe("OK");
    expect(hits).toContain("/ok/v1/chat/completions");
  });
});

describe("SEC BUG-03: the proxy range and the own-network toggle are the owner's alone", () => {
  test("the owner adds a provider on 198.18.0.0/15, IPv4-mapped included, without the toggle, and no private flag is stored", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    for (const host of [
      "198.18.0.1",
      "198.19.255.254",
      "[::ffff:198.18.0.1]",
      "[::ffff:198.19.255.254]",
    ]) {
      const created = ok<{ provider: View & { privateHost?: boolean } }>(
        await alice.call(ClientToHub, "provider.add", {
          name: "proxy",
          kind: "openai-compatible",
          baseUrl: `http://${host}:11434/v1`,
        }),
      );
      expect(created.provider.id).toBeDefined();
      // The proxy range is not a private host: nothing for the owner to confirm (review 4).
      expect(created.provider.privateHost).toBeUndefined();
    }
  });

  test("the owner may still confirm a private or proxy address with the toggle", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    const priv = ok<{ provider: { privateHost?: boolean } }>(
      await alice.call(ClientToHub, "provider.add", {
        name: "lan",
        kind: "openai-compatible",
        baseUrl: "http://192.168.1.5:11434/v1",
        allowPrivateHost: true,
      }),
    );
    expect(priv.provider.privateHost).toBe(true);
    // The tick is honoured for the proxy range too, and stays unflagged.
    const proxy = ok<{ provider: { privateHost?: boolean } }>(
      await alice.call(ClientToHub, "provider.add", {
        name: "proxy",
        kind: "openai-compatible",
        baseUrl: "http://198.18.0.1:11434/v1",
        allowPrivateHost: true,
      }),
    );
    expect(proxy.provider.privateHost).toBeUndefined();
  });

  test("a member is refused a proxy or private address even with the toggle", async () => {
    const w = await world();
    const bob = await w.connect("bob");
    for (const baseUrl of [
      "http://198.18.0.1:11434/v1",
      "http://192.168.1.5:11434/v1",
      "http://127.0.0.1:11434/v1",
      "http://10.1.2.3:11434/v1",
    ]) {
      for (const allowPrivateHost of [false, true]) {
        // The same answer with and without the toggle: ticking it buys a member nothing.
        expect(
          errorOf(
            await bob.call(ClientToHub, "provider.add", {
              name: "lan",
              kind: "openai-compatible",
              baseUrl,
              allowPrivateHost,
            }),
          ),
        ).toMatchObject({
          code: ErrorCode.InvalidParams,
          data: { reason: "owner_only" },
        });
      }
    }
    // Nothing was stored: only bob's seeded provider remains.
    expect(w.storage.providers.list(w.bob.user.id)).toHaveLength(1);
  });

  test("just outside the range stays an ordinary public address", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    for (const host of ["198.17.255.255", "198.20.0.0"]) {
      const created = ok<{ provider: { privateHost?: boolean } }>(
        await alice.call(ClientToHub, "provider.add", {
          name: "public",
          kind: "openai-compatible",
          baseUrl: `https://${host}/v1`,
        }),
      );
      expect(created.provider.privateHost).toBeUndefined();
    }
  });

  test("metadata, loopback and RFC1918 addresses are still refused without the toggle", async () => {
    const w = await world();
    const alice = await w.connect("alice");
    // Metadata and link-local are refused even with the toggle, as before.
    for (const host of ["169.254.169.254", "[::ffff:169.254.169.254]"]) {
      const error = errorOf(
        await alice.call(ClientToHub, "provider.add", {
          name: "probe",
          kind: "openai-compatible",
          baseUrl: `http://${host}:11434/v1`,
          allowPrivateHost: true,
        }),
      );
      expect(error.code).toBe(ErrorCode.InvalidParams);
      expect(error.data).toBeUndefined();
    }
    for (const host of ["127.0.0.1", "10.1.2.3", "192.168.1.5", "::1"]) {
      const error = errorOf(
        await alice.call(ClientToHub, "provider.add", {
          name: "probe",
          kind: "openai-compatible",
          baseUrl: `http://${host === "::1" ? "[::1]" : host}:11434/v1`,
        }),
      );
      expect(error.code).toBe(ErrorCode.InvalidParams);
      expect(error.data).toEqual({ reason: "private_host" });
    }
  });

  test("a catalog preset is refused privately without the toggle and accepted with it", async () => {
    const openrouter = PROVIDER_PRESETS.find((p) => p.id === "openrouter");
    if (!openrouter?.baseUrl) throw new Error("the catalog changed");
    // The preset's public name resolves onto the user's own network (a proxy or mirror).
    const w = await world({
      lookup: async (host) =>
        host === "openrouter.ai" ? ["192.168.1.20"] : [],
    });
    const alice = await w.connect("alice");
    const refused = errorOf(
      await alice.call(ClientToHub, "provider.add", {
        name: "preset",
        kind: "openai-compatible",
        baseUrl: openrouter.baseUrl,
        apiKey: KEY,
      }),
    );
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(refused.data).toEqual({ reason: "private_host" });

    const accepted = ok<{ provider: { privateHost?: boolean } }>(
      await alice.call(ClientToHub, "provider.add", {
        name: "preset",
        kind: "openai-compatible",
        baseUrl: openrouter.baseUrl,
        apiKey: KEY,
        allowPrivateHost: true,
      }),
    );
    expect(accepted.provider.privateHost).toBe(true);
  });
});

test("W-02/OB-89 a member cannot replace or read the Hub-wide Approval brain, even with a forged owner identity, and the old default methods are gone", async () => {
  const w = await world();
  const { base } = hostileProvider();
  const alice = await w.connect("alice");
  const bob = await w.connect("bob");
  const provider = await addProvider(alice, base, "/ok/v1");
  const model = { providerId: provider.id, model: "good-model" };
  const brain = { kind: "api", ...model };
  await raw(alice, "provider.test", { providerId: provider.id });
  expect(
    ok<{ brain: unknown }>(await raw(alice, "brain.approval.set", { brain })),
  ).toEqual({ brain });
  expect(
    errorOf(await raw(bob, "brain.approval.get", { userId: w.alice.user.id }))
      .code,
  ).toBe(ErrorCode.Forbidden);
  for (const providerId of [provider.id, "prv_nonexistent01"]) {
    expect(
      errorOf(
        await raw(bob, "brain.approval.set", {
          brain: { ...brain, providerId },
          userId: w.alice.user.id,
        }),
      ).code,
    ).toBe(ErrorCode.Forbidden);
  }
  expect(
    ok<{ brain: unknown }>(await raw(alice, "brain.approval.get", {})),
  ).toEqual({ brain });
  for (const method of ["brain.default.get", "brain.default.set"])
    expect(errorOf(await raw(alice, method, { brain })).code).toBe(
      ErrorCode.MethodNotFound,
    );
});

test("D-09 a member cannot change the Hub reasoning default with a forged owner id, and invalid effort never writes", async () => {
  const w = await world();
  const alice = await w.connect("alice");
  const bob = await w.connect("bob");
  expect(
    ok<{ effort: string | null }>(
      await alice.call(ClientToHub, "reasoning.default.set", {
        effort: "high",
      }),
    ),
  ).toEqual({ effort: "high" });
  expect(
    errorOf(
      await raw(bob, "reasoning.default.set", {
        effort: "off",
        userId: w.alice.user.id,
      }),
    ).code,
  ).toBe(ErrorCode.Forbidden);
  for (const effort of [
    "ultra",
    "high\nignore rules",
    { effort: "off" },
    100,
  ]) {
    const invalid = await w.connect("alice");
    expect(
      errorOf(await raw(invalid, "reasoning.default.set", { effort })).code,
    ).toBe(ErrorCode.InvalidParams);
    expect(w.storage.providers.getReasoningDefault()).toBe("high");
  }
  expect(
    ok<{ effort: string | null }>(
      await bob.call(ClientToHub, "reasoning.default.get", {}),
    ),
  ).toEqual({
    effort: "high",
  });
  expect(w.storage.providers.getReasoningDefault()).toBe("high");
});
