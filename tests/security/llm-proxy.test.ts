/**
 * Abuse cases for H-18, the LLM proxy for nodes. TASKS.md rule 6; T2.13, T5.06, T6.05,
 * T6.06, INV-17.
 *
 * The attackers: a program on a device that holds (or stole) a proxy token, a member trying
 * to spend what isn't theirs, and anyone on the network guessing tokens. What must hold:
 * only a token the device's own key signed, for this Hub, unexpired, from a device that is
 * still paired to an active user, gets anything; it reaches only that user's models, never a
 * URL or key from the request; what it spends is metered and capped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createLlmProxy,
  type HubServer,
  OpenAiCompatibleProvider,
  STEP_UP_METHODS,
  silentLogger,
  usageRepo,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, startTestHub } from "@bokybot/hub/testing";
import { mintProxyToken } from "@bokybot/node";
import {
  type DeviceId,
  exportPublicKey,
  formatProxyToken,
  generateSigningKeyPair,
  type ModelRef,
  newId,
  PROXY_TOKEN_MAX_TTL_MS,
  proxyTokenSigningInput,
  sign,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;
const HUB_KEY_ID = `sha256:${"a".repeat(64)}`;

const hubs: HubServer[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

/** The SSE frames of a streamed answer, in order. */
function sse(text: string): { event: string | undefined; data: unknown }[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const raw = lines.find((l) => l.startsWith("data: "))?.slice(6);
      return { event, data: raw === undefined ? undefined : JSON.parse(raw) };
    });
}

async function setup(
  script: mockLlm.Script = [reply({ text: "hi" })],
  opts: {
    maxBodyBytes?: number;
    maxPerDevice?: number;
    llm?: mockLlm.LlmProvider;
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const keyed = async (userId: UserId) => {
    const keys = await generateSigningKeyPair();
    const device = storage.devices.create(userId, {
      id: newId("device"),
      name: "laptop",
      kind: "desktop",
      status: "online",
      createdAt: 1,
      publicKey: await exportPublicKey(keys.publicKey),
      certSerial: crypto.randomUUID().replaceAll("-", ""),
    });
    return { device, privateKey: keys.privateKey };
  };
  const aliceDev = await keyed(alice.user.id);
  const bobDev = await keyed(bob.user.id);
  const usage = usageRepo(storage.db);
  const llm = new MockLlm(script);
  const resolved: { userId: UserId; ref: ModelRef }[] = [];
  const proxy = createLlmProxy({
    storage,
    usage,
    resolve: (userId, ref) => {
      resolved.push({ userId, ref });
      return { llm: opts.llm ?? llm, model: ref.model };
    },
    hubKeyId: HUB_KEY_ID,
    isOwner: (u) => u === alice.user.id,
    logger: silentLogger,
    ...(opts.maxBodyBytes ? { maxBodyBytes: opts.maxBodyBytes } : {}),
    ...(opts.maxPerDevice ? { maxPerDevice: opts.maxPerDevice } : {}),
  });
  const hub = await startTestHub({}, { routes: proxy.routes });
  hubs.push(hub);
  const tokenFor = (d: { device: { id: DeviceId }; privateKey: CryptoKey }) =>
    mintProxyToken({
      deviceId: d.device.id,
      hubKeyId: HUB_KEY_ID,
      privateKey: d.privateKey,
    });
  const post = (token: string, body: unknown, path = "chat/completions") =>
    fetch(`${hub.url}/api/llm/v1/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const models = (token: string) =>
    fetch(`${hub.url}/api/llm/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
  const methods = proxy.handler.client?.methods as Record<
    string,
    (c: unknown, p: unknown) => unknown
  >;
  const rpc = (userId: UserId, method: string, params: unknown) =>
    methods[method]?.({ identity: { userId } }, params);
  return {
    storage,
    alice,
    bob,
    aliceDev,
    bobDev,
    usage,
    llm,
    resolved,
    tokenFor,
    post,
    models,
    rpc,
  };
}

const chat = (model: string, extra: object = {}) => ({
  model,
  messages: [{ role: "user", content: "hello" }],
  ...extra,
});

describe("SEC H-18: only a valid device token gets in (T6.05, INV-17)", () => {
  test("every bad token gets the same 401, and none reaches a model", async () => {
    const h = await setup();
    const model = `${h.alice.provider.id}/m1`;
    const id = h.aliceDev.device.id;
    const t0 = Date.now();
    const signed = async (
      key: CryptoKey,
      p: { hubKeyId?: string; issuedAt?: number; expiresAt?: number },
    ) => {
      const claims = {
        deviceId: id,
        issuedAt: p.issuedAt ?? t0,
        expiresAt: p.expiresAt ?? t0 + 60_000,
      };
      return formatProxyToken({
        ...claims,
        sig: await sign(
          key,
          proxyTokenSigningInput({
            ...claims,
            hubKeyId: p.hubKeyId ?? HUB_KEY_ID,
          }),
        ),
      });
    };
    const good = await h.tokenFor(h.aliceDev);
    const bad = [
      "",
      "sk-not-ours",
      `${good}x`,
      // Bob's key claiming Alice's device.
      await signed(h.bobDev.privateKey, {}),
      // Made for another Hub.
      await signed(h.aliceDev.privateKey, {
        hubKeyId: `sha256:${"b".repeat(64)}`,
      }),
      // Expired; good for longer than any token may be; issued in the future.
      await signed(h.aliceDev.privateKey, {
        issuedAt: t0 - 120_000,
        expiresAt: t0 - 1,
      }),
      await signed(h.aliceDev.privateKey, {
        expiresAt: t0 + PROXY_TOKEN_MAX_TTL_MS + 60_000,
      }),
      await signed(h.aliceDev.privateKey, {
        issuedAt: t0 + 60 * 60_000,
        expiresAt: t0 + 2 * 60 * 60_000,
      }),
      // The signature of one expiry with another.
      good.replace(
        /\.(\d{13})\.([A-Za-z0-9_-]{86})$/,
        (_m, e, sig) => `.${Number(e) + 1}.${sig}`,
      ),
    ];
    const bodies = new Set<string>();
    for (const token of bad) {
      const r = await h.post(token, chat(model));
      expect(r.status).toBe(401);
      bodies.add(await r.text());
      expect((await h.models(token)).status).toBe(401);
    }
    expect(bodies.size).toBe(1);
    expect(h.llm.requests).toHaveLength(0);
    expect((await h.post(good, chat(model))).status).toBe(200);
  });

  test("revoking the device or disabling its user stops its tokens at once", async () => {
    const h = await setup([reply({ text: "a" }), reply({ text: "b" })]);
    const model = `${h.alice.provider.id}/m1`;
    const aliceToken = await h.tokenFor(h.aliceDev);
    const bobToken = await h.tokenFor(h.bobDev);
    expect((await h.post(aliceToken, chat(model))).status).toBe(200);
    h.storage.devices.update(h.alice.user.id, h.aliceDev.device.id, {
      revokedAt: Date.now(),
    });
    expect((await h.post(aliceToken, chat(model))).status).toBe(401);

    const bobModel = `${h.bob.provider.id}/m1`;
    expect((await h.post(bobToken, chat(bobModel))).status).toBe(200);
    h.storage.users.update(h.bob.user.id, { disabled: true });
    expect((await h.post(bobToken, chat(bobModel))).status).toBe(401);
  });
});

describe("SEC H-18: review fixes", () => {
  test("the owner can end a leaked token without unpairing the device; new tokens still work", async () => {
    const h = await setup([reply({ text: "a" }), reply({ text: "b" })]);
    const model = `${h.alice.provider.id}/m1`;
    const leaked = await h.tokenFor(h.aliceDev);
    expect((await h.post(leaked, chat(model))).status).toBe(200);
    // Bob can't end Alice's tokens.
    expect(
      h.rpc(h.bob.user.id, "device.revokeProxyTokens", {
        deviceId: h.aliceDev.device.id,
      }),
    ).toEqual({ revoked: false });
    expect(
      h.rpc(h.alice.user.id, "device.revokeProxyTokens", {
        deviceId: h.aliceDev.device.id,
      }),
    ).toEqual({ revoked: true });
    expect((await h.post(leaked, chat(model))).status).toBe(401);
    await new Promise((r) => setTimeout(r, 2));
    expect(
      (await h.post(await h.tokenFor(h.aliceDev), chat(model))).status,
    ).toBe(200);
  });

  test("requests at once can't each spend the same room under a budget, and a long answer is stopped at it", async () => {
    let calls = 0;
    const slow: mockLlm.LlmProvider = {
      async *stream() {
        calls++;
        await new Promise((r) => setTimeout(r, 100));
        yield { type: "text", text: "x".repeat(4000) };
        yield { type: "text", text: "y".repeat(4000) };
        yield { type: "done", reason: "stop" };
      },
    };
    const h = await setup([], { llm: slow });
    h.rpc(h.alice.user.id, "usage.setBudget", {
      targetUserId: h.bob.user.id,
      dailyTokens: 1500,
    });
    const token = await h.tokenFor(h.bobDev);
    const model = `${h.bob.provider.id}/m1`;
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => h.post(token, chat(model))),
    );
    const ok = all.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    expect(calls).toBe(1);
    const body = (await ok[0]?.json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
    };
    // Stopped once past its allowance: the second 4000 characters never came.
    expect(body.choices[0]?.finish_reason).toBe("length");
    expect(body.choices[0]?.message.content).not.toContain("y");
  });
});

describe("SEC H-18: a token reaches only its user's models (T6.06)", () => {
  test("another user's private provider looks like no provider at all, and nothing in the body picks a URL or key", async () => {
    const h = await setup();
    const token = await h.tokenFor(h.bobDev);
    const theirs = await h.post(token, chat(`${h.alice.provider.id}/m1`));
    const unknown = await h.post(token, chat(`${newId("provider")}/m1`));
    const notListed = await h.post(token, chat(`${h.bob.provider.id}/other`));
    for (const r of [theirs, unknown, notListed]) expect(r.status).toBe(404);
    expect(new Set([await theirs.text(), await unknown.text()]).size).toBe(1);

    const listed = (await (await h.models(token)).json()) as {
      data: { id: string }[];
    };
    expect(listed.data.map((m) => m.id)).toEqual([`${h.bob.provider.id}/m1`]);

    const r = await h.post(
      token,
      chat(`${h.bob.provider.id}/m1`, {
        base_url: "http://169.254.169.254/",
        api_key: "sk-attacker",
        headers: { authorization: "x" },
      }),
    );
    expect(r.status).toBe(200);
    expect(h.resolved).toEqual([
      {
        userId: h.bob.user.id,
        ref: { providerId: h.bob.provider.id, model: "m1" },
      },
    ]);
    expect(JSON.stringify(h.llm.requests)).not.toContain("169.254");
    expect(JSON.stringify(h.llm.requests)).not.toContain("sk-attacker");
  });

  test("a retired provider scope cannot grant a member direct proxy access", async () => {
    const h = await setup();
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      scope: "hub",
    });
    const token = await h.tokenFor(h.bobDev);
    const r = await h.post(token, chat(`${h.alice.provider.id}/m1`));
    expect(r.status).toBe(404);
    expect(h.llm.requests).toHaveLength(0);
  });
});

describe("SEC H-18: what a device spends is metered and capped (T5.06)", () => {
  test("usage is recorded per user, the owner's budget refuses once spent, and only the owner sets one", async () => {
    const h = await setup([
      reply({ text: "a" }),
      [
        { type: "text", text: "b" },
        { type: "usage", inputTokens: 900, outputTokens: 200 },
        { type: "done", reason: "stop" },
      ],
      reply({ text: "never" }),
    ]);
    const token = await h.tokenFor(h.bobDev);
    const model = `${h.bob.provider.id}/m1`;

    await expect(
      Promise.resolve().then(() =>
        h.rpc(h.bob.user.id, "usage.setBudget", {
          targetUserId: h.bob.user.id,
          dailyTokens: null,
        }),
      ),
    ).rejects.toThrow();
    h.rpc(h.alice.user.id, "usage.setBudget", {
      targetUserId: h.bob.user.id,
      dailyTokens: 1000,
    });

    expect((await h.post(token, chat(model))).status).toBe(200);
    const second = (await (await h.post(token, chat(model))).json()) as {
      usage: { total_tokens: number };
    };
    expect(second.usage.total_tokens).toBe(1100);
    const refused = await h.post(token, chat(model));
    expect(refused.status).toBe(429);
    expect(h.llm.requests).toHaveLength(2);

    const mine = h.rpc(h.bob.user.id, "usage.get", { days: 7 }) as {
      days: { requests: number; inputTokens: number }[];
      dailyTokens: number;
    };
    expect(mine.dailyTokens).toBe(1000);
    expect(mine.days[0]?.requests).toBe(2);
    // A member can't read the owner's usage: to them, the owner doesn't exist.
    expect(() =>
      h.rpc(h.bob.user.id, "usage.get", {
        targetUserId: h.alice.user.id,
        days: 7,
      }),
    ).toThrow("not found");
    const audit = h.storage.audit.list(h.bob.user.id, {});
    expect(audit.filter((e) => e.kind === "llm.proxy")).toHaveLength(2);
  });

  test("an oversized body and too many requests at once are refused before a model is called", async () => {
    let called = 0;
    const slow: mockLlm.LlmProvider = {
      async *stream() {
        called++;
        await new Promise((r) => setTimeout(r, 200));
        yield { type: "text", text: "x" };
        yield { type: "done", reason: "stop" };
      },
    };
    const h = await setup([], {
      maxBodyBytes: 4096,
      maxPerDevice: 2,
      llm: slow,
    });
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const big = await h.post(
      token,
      chat(model, { messages: [{ role: "user", content: "x".repeat(5000) }] }),
    );
    expect(big.status).toBe(413);
    const at = await Promise.all(
      [1, 2, 3].map(() => h.post(token, chat(model))),
    );
    expect(at.map((r) => r.status).sort()).toEqual([200, 200, 429]);
    expect(called).toBe(2);
  });
});

describe("the OpenAI format", () => {
  test("tools, tool calls and tool results map both ways", async () => {
    const h = await setup([
      [
        {
          type: "tool_call",
          callId: "call_1",
          name: "read_file",
          args: { path: "a.ts" },
        },
        { type: "done", reason: "tool_calls" },
      ],
    ]);
    const token = await h.tokenFor(h.aliceDev);
    const r = await h.post(token, {
      model: `${h.alice.provider.id}/m1`,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: [{ type: "text", text: "fix a.ts" }] },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c0",
              type: "function",
              function: { name: "ls", arguments: '{"dir":"."}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "c0", content: "a.ts" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "read_file", parameters: { type: "object" } },
        },
      ],
    });
    const body = (await r.json()) as {
      choices: {
        message: {
          tool_calls: { id: string; function: { arguments: string } }[];
        };
        finish_reason: string;
      }[];
    };
    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(body.choices[0]?.message.tool_calls[0]?.function.arguments).toBe(
      '{"path":"a.ts"}',
    );
    const sent = h.llm.requests[0];
    expect(sent?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ]);
    expect(sent?.tools?.[0]?.name).toBe("read_file");
  });

  test("streaming sends chunks, the usage chunk when asked, and [DONE]; a provider's error text never reaches the device", async () => {
    const h = await setup([
      reply({ text: "hello" }),
      [{ type: "error", message: "upstream said: key sk-live-123 is wrong" }],
    ]);
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const text = await (
      await h.post(
        token,
        chat(model, { stream: true, stream_options: { include_usage: true } }),
      )
    ).text();
    const lines = text.split("\n\n").filter(Boolean);
    expect(lines.at(-1)).toBe("data: [DONE]");
    expect(text).toContain('"content":"hello"');
    expect(text).toContain('"usage"');
    const failed = await h.post(token, chat(model));
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("sk-live");
  });
});

describe("SEC H-18b: the CLIs' APIs share every check", () => {
  const responses = (model: string, extra: object = {}) => ({
    model,
    input: "hello",
    ...extra,
  });
  const messages = (model: string, extra: object = {}) => ({
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content: "hello" }],
    ...extra,
  });

  test("every bad token gets the same 401 on /responses and /messages too", async () => {
    const h = await setup();
    const model = `${h.alice.provider.id}/m1`;
    const good = await h.tokenFor(h.aliceDev);
    for (const path of ["responses", "messages"] as const) {
      for (const token of ["", "sk-not-ours", `${good}x`]) {
        const r = await h.post(token, responses(model), path);
        expect(r.status).toBe(401);
      }
    }
    expect(h.llm.requests).toHaveLength(0);
  });

  test("a revoked device's token is refused on the CLIs' APIs too", async () => {
    const h = await setup([reply({ text: "a" }), reply({ text: "b" })]);
    const model = `${h.alice.provider.id}/m1`;
    const token = await h.tokenFor(h.aliceDev);
    expect((await h.post(token, responses(model), "responses")).status).toBe(
      200,
    );
    h.storage.devices.update(h.alice.user.id, h.aliceDev.device.id, {
      revokedAt: Date.now(),
    });
    for (const path of ["responses", "messages"] as const) {
      expect((await h.post(token, responses(model), path)).status).toBe(401);
    }
    expect(h.llm.requests).toHaveLength(1);
  });

  test("the concurrency caps apply on the CLIs' APIs too", async () => {
    let called = 0;
    const slow: mockLlm.LlmProvider = {
      async *stream() {
        called++;
        await new Promise((r) => setTimeout(r, 200));
        yield { type: "text", text: "x" };
        yield { type: "done", reason: "stop" };
      },
    };
    const h = await setup([], { maxPerDevice: 2, llm: slow });
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const all = await Promise.all(
      [1, 2, 3].map(() => h.post(token, responses(model), "responses")),
    );
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 429]);
    expect(called).toBe(2);
  });

  test("nothing in a CLI body picks a URL or key the proxy uses", async () => {
    const h = await setup([reply({ text: "a" }), reply({ text: "b" })]);
    const token = await h.tokenFor(h.bobDev);
    const model = `${h.bob.provider.id}/m1`;
    const injected = {
      base_url: "http://169.254.169.254/",
      api_key: "sk-attacker",
      headers: { authorization: "x" },
    };
    expect(
      (await h.post(token, responses(model, injected), "responses")).status,
    ).toBe(200);
    expect(
      (await h.post(token, messages(model, injected), "messages")).status,
    ).toBe(200);
    expect(JSON.stringify(h.llm.requests)).not.toContain("169.254");
    expect(JSON.stringify(h.llm.requests)).not.toContain("sk-attacker");
  });

  test("a built-in tool sent to /messages never reaches the model, a custom tool still does", async () => {
    // A built-in tool (`bash_*`, `text_editor_*`, `web_search_*`) has no JSON parameters:
    // passed on as a function, the model would make a call no client can fill in (BUG-10).
    const h = await setup();
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const tools = [
      { type: "bash_20250124", name: "bash" },
      { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
      { type: "web_search_20250305", name: "web_search" },
      { name: "ls", input_schema: { type: "object", properties: {} } },
    ];
    const r = await h.post(token, messages(model, { tools }), "messages");
    expect(r.status).toBe(200);
    expect(h.llm.requests[0]?.tools?.map((t) => t.name)).toEqual(["ls"]);
  });

  test("a turn cut off after a call completes no call, so a retry can't run the tool twice", async () => {
    // Codex retries an incomplete turn (`stream_max_retries=1`). A call completed before
    // the cut-off would run on the first turn and again on the retry: a write or a shell
    // command would happen twice (BUG-10).
    const h = await setup([
      [
        {
          type: "tool_call",
          callId: "call_1",
          name: "read_file",
          args: { path: "a.ts" },
        },
        { type: "done", reason: "length" },
      ],
    ]);
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const r = await h.post(
      token,
      responses(model, { stream: true }),
      "responses",
    );
    expect(r.status).toBe(200);
    const events = sse(await r.text());
    const names = events.map((e) => e.event);
    // The turn says it was cut off ...
    expect(names).toContain("response.incomplete");
    expect(names).not.toContain("response.completed");
    // ... and no call is completed, so the client runs nothing.
    const completed = events
      .filter((e) => e.event === "response.output_item.done")
      .map((e) => e.data as { item?: { type?: string } });
    expect(
      completed.filter((d) => d.item?.type === "function_call"),
    ).toHaveLength(0);
    const incomplete = events.find((e) => e.event === "response.incomplete");
    const output = (
      incomplete?.data as {
        response?: { output?: { type?: string }[] };
      }
    )?.response?.output;
    expect(output?.map((i) => i.type)).not.toContain("function_call");
  });

  test("a cut-off turn's buffered answer carries no call either, so nothing runs it twice", async () => {
    // The same abuse case without the stream: a client that reads the answer's `output`
    // finds no call to run, so its retry can't run the tool a second time (BUG-10).
    const h = await setup([
      [
        {
          type: "tool_call",
          callId: "call_1",
          name: "read_file",
          args: { path: "a.ts" },
        },
        { type: "done", reason: "length" },
      ],
    ]);
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const r = await h.post(token, responses(model), "responses");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      status: string;
      output: { type: string }[];
    };
    expect(body.status).toBe("incomplete");
    expect(body.output.map((i) => i.type)).not.toContain("function_call");
  });

  test("an oversized body is refused on the CLIs' APIs before a model is called", async () => {
    const h = await setup([], { maxBodyBytes: 4096 });
    const token = await h.tokenFor(h.aliceDev);
    const model = `${h.alice.provider.id}/m1`;
    const big = await h.post(
      token,
      responses(model, { input: "x".repeat(5000) }),
      "responses",
    );
    expect(big.status).toBe(413);
    expect(h.llm.requests).toHaveLength(0);
  });
});

describe("SEC BUG-10: a provider sees one User-Agent", () => {
  test("the owner's User-Agent replaces the Hub's on the wire instead of riding beside it", async () => {
    // Two user agents reach a provider as one comma list, which some refuse or misread.
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("user-agent"));
        return new Response(
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      for (const headers of [{ "User-Agent": "MyAgent/1.0" }, {}]) {
        await mockLlm.collect(
          new OpenAiCompatibleProvider({
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            apiKey: undefined,
            headers,
          }).stream({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
          }),
        );
      }
    } finally {
      await server.stop(true);
    }
    expect(seen).toEqual(["MyAgent/1.0", "BokyBot"]);
  });
});

test("setting a budget needs a recent sign-in", () => {
  expect(STEP_UP_METHODS as readonly string[]).toContain("usage.setBudget");
});
