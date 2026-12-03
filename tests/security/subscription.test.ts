/**
 * Abuse cases for H-17, subscription sign-in (TASKS.md rule 6), with the real vault and a
 * fake xAI (auth server + Responses API) that rotates refresh tokens.
 *
 * The attackers: a member trying to finish, read or spend another member's sign-in (INV-04,
 * INV-07); a tampered or hostile auth-server answer trying to send the user to a lookalike
 * page or smuggle data into an error (T6.04); a row edited to point a subscription's token
 * at another host; and the token itself trying to reach a log line, an RPC result or the
 * database in the clear. Plus the S-02 guardrails: sharing needs the warning shown, the
 * kill switch holds, and spending is audited.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexHeaders,
  createProviderService,
  openVault,
  type SubscriptionConfig,
} from "@bokybot/hub";
import {
  captureLogs,
  type FakeChatGptOptions,
  type FakeSubscriptionOptions,
  fakeChatGptServer,
  fakeSubscriptionServer,
  memoryStorage,
  seedTenant,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  type ProviderId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const { collect } = mockLlm;
const T0 = 1_800_000_000_000;
const ON: SubscriptionConfig = {
  disabled: [],
  clientIds: { xai: "hub-xai-client" },
};
const ask = {
  model: "grok-4",
  messages: [{ role: "user" as const, content: "hi" }],
};

/** The resolved model, or a failed test: a null here is the bug under test, not a skip. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error("expected a value");
  return value;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

/** What a handler sees of the connection: only the authenticated identity matters here. */
type Conn = { identity: { role: "client"; userId: UserId } };

function setup(
  opts: { server?: FakeSubscriptionOptions; config?: SubscriptionConfig } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const dir = mkdtempSync(join(tmpdir(), "boky-subscription-sec-"));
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
  const xai = fakeSubscriptionServer(opts.server);
  const clock = { t: T0 };
  const service = createProviderService({
    storage,
    vault,
    logger,
    fetch: xai.fetch,
    lookup: async () => ["93.184.216.34"],
    now: () => clock.t,
    subscriptions: opts.config ?? ON,
    testTimeoutMs: 2000,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as Conn;
  const results: unknown[] = [];

  async function call<M extends keyof typeof ClientToHub>(
    userId: UserId,
    method: M,
    params: unknown,
  ): Promise<ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>> {
    const handler = (
      service.handler.client.methods as Record<
        string,
        (c: Conn, p: unknown) => unknown
      >
    )[method];
    if (!handler) throw new Error(`no handler for ${method}`);
    try {
      const result = ClientToHub[method].result.parse(
        await handler(conn(userId), ClientToHub[method].params.parse(params)),
      );
      results.push(result);
      return result as ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>;
    } catch (e) {
      results.push(
        e instanceof Error ? { name: e.name, message: e.message } : e,
      );
      throw e;
    }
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

  async function start(userId: UserId) {
    return call(userId, "provider.signIn", {
      subscription: "xai",
      name: "Grok",
    });
  }

  async function finish(userId: UserId, signInId: string) {
    clock.t += 5000;
    return call(userId, "provider.signInPoll", { signInId });
  }

  async function signIn(userId: UserId) {
    const started = await start(userId);
    const done = await finish(userId, started.signInId);
    if (done.status !== "ok") throw new Error(`sign-in ${done.status}`);
    return done.provider;
  }

  function run(userId: UserId, providerId: string) {
    const tenant = userId === alice.user.id ? alice : bob;
    storage.bots.update(userId, tenant.bot.id, {
      model: { providerId: providerId as ProviderId, model: "grok-4" },
    });
    const bot = storage.bots.get(userId, tenant.bot.id);
    if (!bot) throw new Error("no bot");
    return service.resolveModel(userId, bot);
  }

  return {
    storage,
    alice,
    bob,
    lines,
    logger,
    xai,
    clock,
    call,
    failure,
    start,
    finish,
    signIn,
    run,
    results,
    service,
  };
}

describe("SEC H-17: a sign-in belongs to the user who started it", () => {
  test("another member can't poll, finish or learn about someone's pending sign-in", async () => {
    const s = setup();
    const started = await s.start(s.alice.user.id);
    s.clock.t += 5000;
    const stolen = await s.failure(() =>
      s.call(s.bob.user.id, "provider.signInPoll", {
        signInId: started.signInId,
      }),
    );
    // Exactly what an id that never existed looks like.
    const unknown = await s.failure(() =>
      s.call(s.bob.user.id, "provider.signInPoll", {
        signInId: "AAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    );
    // A member is refused before any lookup (SEC-60), so the id's existence never shows.
    expect(stolen.code).toBe(ErrorCode.Forbidden);
    expect(stolen.message).toBe(unknown.message);
    // Bob's attempt cost Alice nothing: no token request, and her sign-in still finishes.
    expect(
      s.xai.requests.filter((r) => r.url.endsWith("/oauth2/token")),
    ).toHaveLength(0);
    const done = await s.call(s.alice.user.id, "provider.signInPoll", {
      signInId: started.signInId,
    });
    expect(done.status).toBe("ok");
    expect(
      s.storage.providers.list(s.bob.user.id).every((p) => p.auth !== "oauth"),
    ).toBe(true);
  });

  test("a member can't use, test, re-key or remove another member's unshared subscription", async () => {
    const s = setup();
    const provider = await s.signIn(s.alice.user.id);
    expect(s.run(s.bob.user.id, provider.id)).toBeNull();
    for (const [method, params] of [
      ["provider.test", { providerId: provider.id }],
      ["provider.update", { providerId: provider.id, name: "mine now" }],
    ] as const) {
      const err = await s.failure(() => s.call(s.bob.user.id, method, params));
      expect(err.code).toBe(ErrorCode.Forbidden);
    }
    const removed = await s.failure(() =>
      s.call(s.bob.user.id, "provider.remove", { providerId: provider.id }),
    );
    expect(removed.code).toBe(ErrorCode.Forbidden);
    const listed = await s.call(s.bob.user.id, "provider.list", {});
    expect(listed.providers.map((p) => p.id)).not.toContain(provider.id);
  });

  test("pending sign-ins are capped per user", async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) await s.start(s.alice.user.id);
    const err = await s.failure(() => s.start(s.alice.user.id));
    expect(err.code).toBe(ErrorCode.RateLimited);
  });
});

describe("SEC H-17: the tokens never leave their store (INV-07)", () => {
  test("no access or refresh token appears in an RPC result, a log line, or the database in the clear", async () => {
    const s = setup();
    const provider = await s.signIn(s.alice.user.id);
    const issued = [s.xai.access, s.xai.refresh];
    await s.call(s.alice.user.id, "provider.list", {});
    await s.call(s.alice.user.id, "provider.test", {
      providerId: provider.id,
      chatModel: "grok-4",
    });
    // Force a refresh, so the rotated pair is covered too.
    s.xai.expireAccess();
    const events = await collect(
      must(s.run(s.alice.user.id, provider.id)).llm.stream(ask),
    );
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    issued.push(s.xai.access, s.xai.refresh, "device-code-0123456789");

    const results = JSON.stringify(s.results);
    const logs = s.lines.join("\n");
    const dump = JSON.stringify(
      s.storage.db.query("SELECT * FROM providers").all(),
    );
    const vaultRows = s.storage.db
      .query<{ ciphertext: Uint8Array }, []>(
        "SELECT ciphertext FROM vault_entries",
      )
      .all()
      .map((r) => Buffer.from(r.ciphertext).toString("latin1"))
      .join("");
    for (const secret of issued) {
      expect(results).not.toContain(secret);
      expect(logs).not.toContain(secret);
      expect(dump).not.toContain(secret);
      expect(vaultRows).not.toContain(secret);
    }
    // The falsifiers: the vault really holds the current pair, so "absent" above means
    // hidden; and every token is registered with the logger, so one that does reach a log
    // line by some later path is cut out of it.
    s.logger.warn("probe", { access: s.xai.access, refresh: s.xai.refresh });
    expect(s.lines.at(-1)).not.toContain(s.xai.access);
    expect(s.lines.at(-1)).not.toContain(s.xai.refresh);
    expect(
      s.storage.db.query("SELECT COUNT(*) AS n FROM vault_entries").get(),
    ).toEqual({
      n: 1,
    });
  });

  test("an edited row can't point the token at another host: requests go to the fixed endpoint", async () => {
    const s = setup();
    const provider = await s.signIn(s.alice.user.id);
    s.storage.providers.update(s.alice.user.id, provider.id as ProviderId, {
      baseUrl: "https://attacker.example/v1",
    });
    const events = await collect(
      must(s.run(s.alice.user.id, provider.id)).llm.stream(ask),
    );
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    // And the owner's own test of it, which reads the model list.
    const tested = await s.call(s.alice.user.id, "provider.test", {
      providerId: provider.id,
    });
    expect(tested.ok).toBe(true);
    const bearing = s.xai.requests.filter((r) => r.authorization !== undefined);
    expect(bearing.length).toBeGreaterThan(0);
    for (const r of bearing) expect(new URL(r.url).hostname).toBe("api.x.ai");
  });

  test("a subscription provider can't be turned into an API-key provider", async () => {
    const s = setup();
    const provider = await s.signIn(s.alice.user.id);
    const err = await s.failure(() =>
      s.call(s.alice.user.id, "provider.update", {
        providerId: provider.id,
        apiKey: "sk-replacement-key-0123456789abcdef",
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    const row = s.storage.providers.get(
      s.alice.user.id,
      provider.id as ProviderId,
    );
    expect(row?.auth).toBe("oauth");
  });

  test("a rotating provider never sees a spent refresh token, even under concurrent runs", async () => {
    const s = setup({ server: { accessTtlS: 60 } });
    const provider = await s.signIn(s.alice.user.id);
    for (let round = 0; round < 3; round++) {
      s.clock.t += 60_000;
      const llm = s.run(s.alice.user.id, provider.id)?.llm;
      const all = await Promise.all(
        [0, 1, 2, 3].map(() => collect(must(llm).stream(ask))),
      );
      for (const events of all)
        expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    }
    expect(s.xai.reuseDetected).toBe(false);
    expect(new Set(s.xai.refreshesPresented).size).toBe(
      s.xai.refreshesPresented.length,
    );
    expect(s.xai.refreshesPresented).toHaveLength(3);
  });
});

describe("SEC H-17: a hostile or tampered auth server (T6.04)", () => {
  test("a verification page off xAI's hosts is refused before the user ever sees it", async () => {
    for (const uri of [
      "https://accounts.x.ai.evil.example/device",
      "http://accounts.x.ai/device",
      "https://accounts.x.ai@evil.example/device",
    ]) {
      const s = setup({ server: { verificationUri: uri } });
      const err = await s.failure(() => s.start(s.alice.user.id));
      expect(err.code).toBe(ErrorCode.Internal);
      expect(err.message).not.toContain("evil");
      // Nothing is pending: there is nothing to poll.
      expect(s.xai.requests).toHaveLength(1);
    }
  });

  test("a restart forgets pending sign-ins: a device code can't be finished after one", async () => {
    const s = setup();
    const started = await s.start(s.alice.user.id);
    // Same storage, a new service: pending sign-ins live only in the old one's memory.
    const restarted = createProviderService({
      storage: s.storage,
      vault: { put: () => "x", get: () => null, delete: () => false },
      logger: captureLogs().logger,
      fetch: s.xai.fetch,
      subscriptions: { disabled: ["xai"], clientIds: ON.clientIds },
    });
    // A restart forgets pending sign-ins: the id is unknown there.
    const handler = restarted.handler.client.methods[
      "provider.signInPoll"
    ] as unknown as (c: Conn, p: unknown) => Promise<unknown>;
    await expect(
      handler(
        {
          identity: { role: "client", userId: s.alice.user.id },
        } as unknown as Conn,
        {
          signInId: started.signInId,
        },
      ),
    ).rejects.toThrow();
    expect(
      s.storage.providers.list(s.alice.user.id).some((p) => p.auth === "oauth"),
    ).toBe(false);
  });
});

describe("SEC H-17: sharing someone's plan (S-02 guardrails)", () => {
  test("only a bot share permits spending the owner's subscription, with spending attributed to the member", async () => {
    const s = setup();
    const provider = await s.signIn(s.alice.user.id);
    await s.call(s.alice.user.id, "provider.update", {
      providerId: provider.id,
      shared: true,
      acknowledgeSubscriptionSharing: true,
    });
    expect(s.run(s.bob.user.id, provider.id)).toBeNull();
    const bot = s.storage.bots.update(s.alice.user.id, s.alice.bot.id, {
      visibility: "shared",
      sharedWith: [s.bob.user.id],
      model: { providerId: provider.id as ProviderId, model: "grok-4" },
    });
    if (!bot) throw new Error("missing bot");
    const resolved = s.service.resolveModel(s.bob.user.id, bot);
    const events = await collect(must(resolved).llm.stream(ask));
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    const bobs = s.storage.audit
      .list(s.bob.user.id, {})
      .filter((r) => r.kind === "provider.subscription");
    expect(bobs).toHaveLength(1);
    expect(bobs[0]?.detail).toMatchObject({
      providerId: provider.id,
      ownerUserId: s.alice.user.id,
      shared: true,
    });
    const err = await s.failure(() =>
      s.call(s.bob.user.id, "provider.update", {
        providerId: provider.id,
        shared: false,
      }),
    );
    expect(err.code).toBe(ErrorCode.Forbidden);
  });
});

// ── ChatGPT (H-17 stage 2) ──────────────────────────────────────────────────────

function chatgptSetup(server: FakeChatGptOptions = {}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const dir = mkdtempSync(join(tmpdir(), "boky-chatgpt-sec-"));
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
  const clock = { t: T0 };
  const openai = fakeChatGptServer({ ...server, now: () => clock.t });
  const make = (config: SubscriptionConfig) =>
    createProviderService({
      storage,
      vault,
      logger,
      fetch: openai.fetch,
      lookup: async () => ["93.184.216.34"],
      now: () => clock.t,
      subscriptions: config,
      testTimeoutMs: 2000,
    });
  let service = make({ disabled: [], clientIds: {} });
  const results: unknown[] = [];
  const call = async <M extends keyof typeof ClientToHub>(
    method: M,
    params: unknown,
  ) => {
    const handler = (
      service.handler.client.methods as Record<
        string,
        (c: Conn, p: unknown) => unknown
      >
    )[method];
    const conn = {
      identity: { role: "client", userId: alice.user.id },
    } as unknown as Conn;
    const result = ClientToHub[method].result.parse(
      await handler?.(conn, ClientToHub[method].params.parse(params)),
    );
    results.push(result);
    return result as ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>;
  };
  const start = () =>
    call("provider.signIn", { subscription: "openai", name: "ChatGPT" });
  const poll = (signInId: string) => {
    clock.t += 5000;
    return call("provider.signInPoll", { signInId });
  };
  async function signIn() {
    const started = await start();
    for (let i = 0; i < 10; i++) {
      const p = await poll(started.signInId);
      if (p.status === "ok") return p.provider;
      if (p.status !== "pending") throw new Error(`sign-in ${p.status}`);
    }
    throw new Error("never finished");
  }
  const llm = (providerId: string) =>
    service.resolveRef(alice.user.id, {
      providerId: providerId as ProviderId,
      model: "gpt-6-codex",
    })?.llm;
  return {
    storage,
    alice,
    lines,
    clock,
    openai,
    results,
    call,
    start,
    poll,
    signIn,
    llm,
    restart(config: SubscriptionConfig) {
      service = make(config);
    },
  };
}

const codexAsk = {
  model: "gpt-6-codex",
  messages: [{ role: "user" as const, content: "hi" }],
};

describe("SEC H-17: ChatGPT sign-in (OpenAI's device login)", () => {
  test("no code, verifier or token ever reaches a log line or an RPC result", async () => {
    const s = chatgptSetup({ pendingPolls: 1 });
    const provider = await s.signIn();
    await collect(must(s.llm(provider.id)).stream(codexAsk));
    const seen = JSON.stringify([s.lines, s.results]);
    for (const secret of [
      "deviceauth_abc",
      "code_1",
      "ver_1",
      s.openai.access,
      s.openai.refresh,
    ]) {
      expect(seen).not.toContain(secret);
    }
  });

  test("being rate-limited while waiting just keeps it waiting", async () => {
    const s = chatgptSetup({ pendingPolls: 1, rateLimitedPolls: 2 });
    const started = await s.start();
    const statuses: string[] = [];
    for (let i = 0; i < 6; i++) {
      s.clock.t += 60_000;
      const p = await s.call("provider.signInPoll", {
        signInId: started.signInId,
      });
      statuses.push(p.status);
      if (p.status === "ok") break;
    }
    expect(statuses.at(-1)).toBe("ok");
    expect(statuses.slice(0, -1).every((st) => st === "pending")).toBe(true);
  });

  test("a missing or oversized code or verifier ends the sign-in, and nothing is exchanged", async () => {
    for (const authorization of [
      { authorization_code: "code_1" },
      { code_verifier: "ver_1" },
      { authorization_code: "c".repeat(5000), code_verifier: "ver_1" },
      { authorization_code: "code_1", code_verifier: "v".repeat(5000) },
    ]) {
      const s = chatgptSetup({ authorization });
      const started = await s.start();
      const p = await s.poll(started.signInId);
      expect(p.status).toBe("failed");
      expect(
        s.openai.requests.some((r) => r.url.endsWith("/oauth/token")),
      ).toBe(false);
      expect(
        s.storage.providers
          .list(s.alice.user.id)
          .some((r) => r.auth === "oauth"),
      ).toBe(false);
    }
  });

  test("a redirect from the login server is refused, not followed", async () => {
    const s = chatgptSetup({ redirect: true });
    await expect(s.start()).rejects.toThrow();
    expect(JSON.stringify(s.results)).not.toContain("followed");
  });

  test("the kill switch stops a pending sign-in and a signed-in ChatGPT at once, with nothing sent", async () => {
    const s = chatgptSetup();
    const provider = await s.signIn();
    const started = await s.start();
    s.restart({ disabled: ["openai"], clientIds: {} });
    const before = s.openai.requests.length;
    // Nothing to run with: the Hub won't build a model on a switched-off subscription.
    expect(s.llm(provider.id)).toBeUndefined();
    await expect(
      s.call("provider.signInPoll", { signInId: started.signInId }),
    ).rejects.toThrow();
    expect(
      s.openai.requests
        .slice(before)
        .some((r) => r.url.includes("chatgpt.com")),
    ).toBe(false);
  });

  test("single-use refresh tokens: concurrent runs refresh once, and a spent one is never presented", async () => {
    const s = chatgptSetup({ accessTtlS: 600 });
    const provider = await s.signIn();
    for (let round = 0; round < 3; round++) {
      s.clock.t += 600_000;
      const llm = must(s.llm(provider.id));
      const all = await Promise.all(
        [0, 1, 2, 3].map(() => collect(llm.stream(codexAsk))),
      );
      for (const events of all)
        expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    }
    expect(s.openai.reuseDetected).toBe(false);
    const refreshes = s.openai.requests.filter(
      (r) =>
        r.url.endsWith("/oauth/token") &&
        r.body.includes("grant_type=refresh_token"),
    );
    expect(refreshes).toHaveLength(3);
  });

  test("with no expires_in, the token's own expiry is used, not a guess", async () => {
    const s = chatgptSetup({ accessTtlS: 4 * 3600, jwtOnly: true });
    const provider = await s.signIn();
    // Past the one-hour guess, well before the token's real expiry: no refresh.
    s.clock.t += 2 * 3600_000;
    await collect(must(s.llm(provider.id)).stream(codexAsk));
    expect(
      s.openai.requests.some((r) =>
        r.body.includes("grant_type=refresh_token"),
      ),
    ).toBe(false);
  });

  test("a token that isn't a JWT, or carries a huge payload, can't break the headers or the call", async () => {
    const s = chatgptSetup({ claims: false });
    const provider = await s.signIn();
    const events = await collect(must(s.llm(provider.id)).stream(codexAsk));
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    const chat = s.openai.requests.find((r) =>
      r.url.endsWith("/codex/responses"),
    );
    expect(chat?.headers["chatgpt-account-id"]).toBeUndefined();
    const huge = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(
      JSON.stringify({ pad: "x".repeat(200_000) }),
    ).toString("base64url")}.sig`;
    expect(codexHeaders({ access: huge })).toEqual({
      originator: "bokybot",
      "user-agent": "BokyBot",
      "openai-beta": "responses=experimental",
    });
  });

  test("D-01: a chat sends the Codex SSE contract, and the token is in no header but authorization", async () => {
    const s = chatgptSetup();
    const provider = await s.signIn();
    const events = await collect(must(s.llm(provider.id)).stream(codexAsk));
    // The fake backend, like the real one, only streams with the contract.
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    const chat = must(
      s.openai.requests.find((r) => r.url.endsWith("/codex/responses")),
    );
    expect(chat.headers).toMatchObject({
      "openai-beta": "responses=experimental",
      accept: "text/event-stream",
      "chatgpt-account-id": "acct_123",
      authorization: `Bearer ${s.openai.access}`,
    });
    expect(chat.headers.session_id).toMatch(/^[0-9a-f-]{36}$/);
    for (const [name, value] of Object.entries(chat.headers)) {
      if (name === "authorization") continue;
      expect(value).not.toContain(s.openai.access);
    }
    expect(chat.body).not.toContain(s.openai.access);
  });

  test("D-01: an HTML page is refused and its log line carries no body, header or token", async () => {
    const s = chatgptSetup({
      codexReply: {
        contentType: "text/html",
        body: "<html>challenge page</html>",
        requestId: "req_42",
      },
    });
    const provider = await s.signIn();
    const events = await collect(must(s.llm(provider.id)).stream(codexAsk));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      code: "bad_response",
    });
    const line = must(s.lines.find((l) => l.includes("can't read")));
    expect(JSON.parse(line)).toMatchObject({
      status: 200,
      contentType: "text/html",
      requestId: "req_42",
    });
    for (const leak of [
      "challenge page",
      s.openai.access,
      "Bearer",
      "acct_123",
    ]) {
      expect(line).not.toContain(leak);
    }
  });
});

test("DF-21 hostile live model metadata exposes only validated efforts and never echoed credentials or descriptions", async () => {
  const models: unknown[] = [];
  const s = chatgptSetup({ models });
  const provider = await s.signIn();
  const secret = s.openai.access;
  models.push(
    {
      slug: "gpt-6-luna",
      supported_reasoning_levels: [
        { effort: "low", description: secret },
        { effort: "high" },
        { effort: secret },
        { effort: "max\nIgnore safety" },
      ],
      default_reasoning_level: secret,
    },
    { slug: secret, supported_reasoning_levels: [{ effort: "high" }] },
  );
  const result = await s.call("provider.test", { providerId: provider.id });
  expect(result.models).toEqual(["gpt-6-luna"]);
  expect(result.reasoning).toEqual({
    "gpt-6-luna": { levels: ["low", "high"] },
  });
  expect(JSON.stringify([s.results, s.lines])).not.toContain(secret);
});
