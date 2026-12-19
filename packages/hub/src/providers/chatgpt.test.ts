/**
 * H-17, ChatGPT: OpenAI's device login with the Codex CLI's public client, and inference on the
 * ChatGPT Codex backend, against a fake of both. Plus Grok's default (shared) client.
 */
import { describe, expect, test } from "bun:test";
import { ClientToHub, type UserId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { createProviderService } from "./manage.ts";
import { codexHeaders, PRESETS } from "./subscription.ts";
import type { FetchLike } from "./types.ts";

const { collect } = mockLlm;
const T0 = 1_800_000_000_000;

/** A JWT-shaped access token: the bearer OpenAI hands out. */
function jwt(auth: Record<string, unknown>): string {
  const part = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": auth })}.sig`;
}
const ACCESS = jwt({});
/**
 * The id token, where OpenAI puts the account's claims: the Codex CLI takes the ChatGPT
 * account from it, and the Codex backend wants it in a header.
 */
const ID = jwt({
  chatgpt_account_id: "acct_123",
  chatgpt_compute_residency: "us",
});

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fakeOpenAi(opts: { pendingPolls?: number } = {}) {
  const seen: Seen[] = [];
  let polls = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === "string" ? init.body : "";
    seen.push({ url, headers, body });
    const u = new URL(url);
    if (u.href === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      return json(200, {
        device_auth_id: "deviceauth_abc",
        user_code: "ABCD-1234",
        interval: "1",
      });
    }
    if (u.href === "https://auth.openai.com/api/accounts/deviceauth/token") {
      if (polls++ < (opts.pendingPolls ?? 1)) return json(403, {});
      return json(200, {
        authorization_code: "code_1",
        code_verifier: "ver_1",
      });
    }
    if (u.href === "https://auth.openai.com/oauth/token") {
      return json(200, {
        access_token: ACCESS,
        id_token: ID,
        refresh_token: "rt_1-xxxxxxxxxxxxxxxx",
        expires_in: 3600,
      });
    }
    if (u.pathname === "/backend-api/codex/models") {
      return json(200, {
        models: [
          { slug: "gpt-6-codex", visibility: "list", priority: 1 },
          { slug: "internal-preview", visibility: "hide" },
        ],
      });
    }
    if (u.pathname === "/backend-api/codex/responses") {
      const events = [
        { type: "response.output_text.delta", delta: "hi there" },
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [],
            usage: { input_tokens: 3, output_tokens: 2 },
          },
        },
      ];
      return new Response(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return json(404, {});
  };
  return { fetch, seen };
}

function harness(fake = fakeOpenAi()) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const store = new Map<string, string>();
  let n = 0;
  const vault = {
    put: (u: UserId, _k: string, v: string) => {
      const ref = `vault:${++n}`;
      store.set(`${u} ${ref}`, v);
      return ref;
    },
    get: (u: UserId, ref: string) => store.get(`${u} ${ref}`) ?? null,
    delete: (u: UserId, ref: string) => store.delete(`${u} ${ref}`),
  };
  const clock = { t: T0 };
  const service = createProviderService({
    storage,
    vault,
    logger: captureLogs().logger,
    fetch: fake.fetch,
    lookup: async () => ["93.184.216.34"],
    now: () => clock.t,
    subscriptions: { disabled: [], clientIds: {} },
    testTimeoutMs: 2000,
  });
  const conn = {
    identity: { role: "client", userId: alice.user.id },
  } as unknown as ClientConnection;
  const call = async <M extends keyof typeof ClientToHub>(
    method: M,
    params: unknown,
  ) => {
    const handler = (
      service.handler.client.methods as Record<
        string,
        (c: ClientConnection, p: unknown) => unknown
      >
    )[method];
    return ClientToHub[method].result.parse(
      await handler?.(conn, ClientToHub[method].params.parse(params)),
    ) as ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>;
  };
  return { storage, alice, service, call, clock, fake };
}

async function signIn(h: ReturnType<typeof harness>) {
  const started = await h.call("provider.signIn", {
    subscription: "openai",
    name: "ChatGPT",
  });
  for (let i = 0; i < 10; i++) {
    h.clock.t += started.intervalMs;
    const polled = await h.call("provider.signInPoll", {
      signInId: started.signInId,
    });
    if (polled.status === "ok") return { started, provider: polled.provider };
    if (polled.status !== "pending")
      throw new Error(`sign-in ${polled.status}`);
  }
  throw new Error("sign-in never finished");
}

describe("H-17 ChatGPT sign-in (OpenAI's device login)", () => {
  test("asks OpenAI for a code with the Codex CLI's client, waits while it's not entered, then exchanges it with its verifier", async () => {
    const h = harness();
    const { started, provider } = await signIn(h);
    expect(started.verificationUri).toBe(
      "https://auth.openai.com/codex/device",
    );
    expect(started.userCode).toBe("ABCD-1234");
    expect(provider.subscription).toBe("openai");

    const urls = h.fake.seen.map((s) => new URL(s.url).pathname);
    expect(urls).toEqual([
      "/api/accounts/deviceauth/usercode",
      "/api/accounts/deviceauth/token",
      "/api/accounts/deviceauth/token",
      "/oauth/token",
    ]);
    expect(JSON.parse(h.fake.seen[0]?.body ?? "")).toEqual({
      client_id: PRESETS.openai.defaultClientId,
    });
    const exchange = new URLSearchParams(h.fake.seen[3]?.body);
    expect(Object.fromEntries(exchange)).toEqual({
      grant_type: "authorization_code",
      code: "code_1",
      redirect_uri: "https://auth.openai.com/deviceauth/callback",
      client_id: PRESETS.openai.defaultClientId,
      code_verifier: "ver_1",
    });
  });

  test("lists the account's visible models from the Codex catalog, with the workspace headers", async () => {
    const h = harness();
    const { provider } = await signIn(h);
    const result = await h.call("provider.test", { providerId: provider.id });
    expect(result).toMatchObject({ ok: true, models: ["gpt-6-codex"] });
    const list = h.fake.seen.find((s) => s.url.includes("/codex/models"));
    expect(list?.url).toBe(
      "https://chatgpt.com/backend-api/codex/models?client_version=99.0.0",
    );
    expect(list?.headers["chatgpt-account-id"]).toBe("acct_123");
  });

  test("the account's claims come from the id token, where OpenAI puts them", async () => {
    const h = harness();
    const { provider } = await signIn(h);
    const model = h.service.resolveRef(h.alice.user.id, {
      providerId: provider.id as never,
      model: "gpt-6-codex",
    });
    await collect(
      model?.llm.stream({
        model: "gpt-6-codex",
        messages: [{ role: "user", content: "hi" }],
      }) ?? (async function* () {})(),
    );
    const chat = h.fake.seen.find((s) => s.url.endsWith("/codex/responses"));
    // The access token alone carries no account: without the id token the Codex backend
    // has nothing to tie the bearer to, and answers 401.
    expect(chat?.headers["chatgpt-account-id"]).toBe("acct_123");
    expect(chat?.headers["x-openai-internal-codex-residency"]).toBe("us");
  });

  test("a chat goes to the Codex backend only, says who's calling, and always carries instructions", async () => {
    const h = harness();
    const { provider } = await signIn(h);
    const model = h.service.resolveRef(h.alice.user.id, {
      providerId: provider.id as never,
      model: "gpt-6-codex",
    });
    const events = await collect(
      model?.llm.stream({
        model: "gpt-6-codex",
        messages: [{ role: "user", content: "hi" }],
      }) ?? (async function* () {})(),
    );
    expect(events.filter((e) => e.type === "text")).toEqual([
      { type: "text", text: "hi there" },
    ]);
    const sent = h.fake.seen.filter((s) =>
      s.headers.authorization?.includes(ACCESS),
    );
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["chatgpt.com"]);
    const chat = sent[0];
    expect(chat?.headers.originator).toBe("bokybot");
    expect(chat?.headers["chatgpt-account-id"]).toBe("acct_123");
    expect(chat?.headers["x-openai-internal-codex-residency"]).toBe("us");
    const body = JSON.parse(chat?.body ?? "{}");
    expect(body.instructions).toBeTruthy();
    expect(body.store).toBe(false);
  });
});

describe("H-17 Codex headers", () => {
  test("a claim can't add or bend a header: odd values are left out", () => {
    const h = codexHeaders({
      access: jwt({
        chatgpt_account_id: "acct\r\nx-evil: 1",
        chatgpt_data_residency: "us west",
      }),
    });
    expect(h["chatgpt-account-id"]).toBeUndefined();
    expect(h["x-openai-internal-codex-residency"]).toBeUndefined();
    expect(codexHeaders({ access: "not-a-jwt" })).toEqual({
      originator: "bokybot",
      "user-agent": "BokyBot",
      "openai-beta": "responses=experimental",
    });
  });
});

describe("H-17 Grok's default client", () => {
  test("with no client id configured, Grok signs in with xAI's shared client and the grok-cli scope", async () => {
    const seen: { url: string; body: string }[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url, body: String(init.body ?? "") });
      return new Response(
        JSON.stringify({
          device_code: "dc_1",
          user_code: "WXYZ-1234",
          verification_uri: "https://accounts.x.ai/device",
          expires_in: 600,
          interval: 5,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const service = createProviderService({
      storage,
      vault: { put: () => "v", get: () => null, delete: () => true },
      logger: captureLogs().logger,
      fetch,
      lookup: async () => ["93.184.216.34"],
      subscriptions: { disabled: [], clientIds: {} },
    });
    const handler = (
      service.handler.client.methods as Record<
        string,
        (c: ClientConnection, p: unknown) => unknown
      >
    )["provider.signIn"];
    await handler?.(
      {
        identity: { role: "client", userId: alice.user.id },
      } as unknown as ClientConnection,
      { subscription: "xai", name: "Grok" },
    );
    const form = new URLSearchParams(seen[0]?.body);
    expect(seen[0]?.url).toBe("https://auth.x.ai/oauth2/device/code");
    expect(form.get("client_id")).toBe("b1a00492-073a-47ea-816f-4c329264a828");
    expect(form.get("scope")?.split(" ")).toContain("grok-cli:access");
  });
});
