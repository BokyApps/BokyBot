import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  defineTool,
  ErrorCode,
  type Event,
  newId,
  type RpcError,
  type SecretRequest,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { createAgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool, HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import { vaultItemsRepo } from "../vault-items/repo.ts";
import { createSecrets, MAX_SECRET_REQUESTS_PER_RUN } from "./index.ts";
import { destination } from "./service.ts";

const { MockLlm, reply } = mockLlm;

// No well-known key shape, so only the vault's registration can make the logger redact it.
const CANARY = "canary-H61-7f3a9c0e5b1d2468ace-pw";

/** A Hub tool whose output comes from a web page: it taints the run. */
const readWeb: HubTool = {
  def: defineTool({
    name: "read_web",
    description: "test",
    params: z.object({}),
    targetable: false,
    risk: "read",
  }),
  source: "web",
  run: async () => ({ status: "ok", output: "a page", truncated: false }),
};

const ask = (args: Record<string, unknown>) =>
  reply({ toolCalls: [{ name: "secret_request", args }] });

const OPENROUTER = {
  label: "OpenRouter API key",
  purpose: "to add OpenRouter as your provider",
  use: "provider",
  preset: "openrouter",
};

function setup(
  script: mockLlm.Script,
  opts: {
    tools?: string[];
    ttlMs?: number;
    db?: ReturnType<typeof memoryStorage>;
    now?: () => number;
    store?: {
      save: (
        backend: "bitwarden" | "openbao",
        name: string,
        value: string,
      ) => Promise<{ ok: true } | { ok: false; error: string }>;
      available?: (backend: "bitwarden" | "openbao") => boolean;
    };
    /** Sees the summary the loop hands the policy for each call (H-63 review 3). */
    onAuthorize?: (summary: string | undefined) => void;
  } = {},
) {
  const storage = opts.db ?? memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.runs.update(t.user.id, t.run.id, {
      status: "succeeded",
      finishedAt: T0 + 10,
    });
    storage.bots.update(t.user.id, t.bot.id, {
      tools: opts.tools ?? ["secret_request", "read_web", "subagent"],
    });
  }
  const { logger, lines } = captureLogs();
  const events: { userId: UserId; event: Event }[] = [];
  const stream = createEventStream({
    storage,
    logger,
    onEvents: (userId, es) => {
      for (const event of es) events.push({ userId, event });
    },
  });
  const vault = openVault({
    db: storage.db,
    dataDir: join("/nonexistent", "data"),
    key: {
      secretFile: join("/nonexistent", "secret"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
  });
  const devices = (userId: UserId) => ({
    resolve: (name: string) =>
      name === "pc" && userId === alice.user.id ? alice.device.id : null,
  });
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices,
    ...(opts.store
      ? {
          store: {
            ownerId: alice.user.id,
            available: opts.store.available ?? (() => true),
            save: opts.store.save,
          },
        }
      : {}),
    logger,
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async () => {
        throw new Error("no node in this test");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "m1" }),
    tools: [],
    hubTools: [
      secrets.tool,
      readWeb,
      ...(secrets.storeTool ? [secrets.storeTool] : []),
    ],
    authorize: (call) => {
      opts.onAuthorize?.(call.summary);
      return { decision: "allow" };
    },
    subagents: {},
    logger,
  });
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (secrets.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: UserId, method: string, params: unknown) => {
    const handle = methods[method];
    if (!handle) throw new Error(`no ${method}`);
    return handle(conn(userId), params);
  };
  const requests = () =>
    events
      .filter((e) => e.event.type === "secret.requested")
      .map((e) => ({
        userId: e.userId,
        request: (e.event.data as { request: SecretRequest }).request,
      }));
  /** The next request a run raises, once the call is waiting on it. */
  const nextRequest = async (seen = requests().length) => {
    const deadline = Date.now() + 2000;
    while (requests().length <= seen || secrets.pending === 0) {
      if (Date.now() > deadline) throw new Error("no secret request came");
      await Bun.sleep(2);
    }
    return requests()[seen] as { userId: UserId; request: SecretRequest };
  };
  const send = (text: string, origin?: Parameters<typeof agent.send>[2]) =>
    agent.send(
      alice.user.id,
      { conversationId: alice.conversation.id, text },
      origin,
    );
  /** What the model was given back for each tool call, in order. */
  const toolResults = () =>
    (llm.requests.at(-1)?.messages ?? [])
      .filter((m) => m.role === "tool")
      .map((m) => String(m.content));
  return {
    storage,
    alice,
    bob,
    vault,
    secrets,
    agent,
    llm,
    events,
    lines,
    logger,
    call,
    requests,
    nextRequest,
    send,
    toolResults,
  };
}

describe("secret_request (H-61)", () => {
  test("the value goes to the vault under the run's user, and the model, events, trace, messages and logs only ever hold the handle", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "Added." })]);
    const { done } = await h.send("add my OpenRouter key");
    const { userId, request } = await h.nextRequest();
    expect(userId).toBe(h.alice.user.id);
    expect(request.userId).toBe(h.alice.user.id);
    expect(request.use).toEqual({ kind: "provider", preset: "openrouter" });
    expect(request.tainted).toBe(false);
    // The card sits beside the call that asked, in the trace.
    const calls = h.storage.traceSteps
      .listForRun(h.alice.user.id, request.runId)
      .filter((s) => s.kind === "tool_call");
    expect(calls.map((s) => s.callId)).toContain(request.callId);

    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: CANARY,
      }),
    ).toEqual({ status: "submitted" });
    const run = await done;
    expect(run.status).toBe("succeeded");

    const { secrets } = h.call(h.alice.user.id, "secret.list", {});
    expect(secrets).toHaveLength(1);
    const handle = secrets[0].handle as string;
    expect(handle).toMatch(/^vlt_/);
    expect(h.vault.get(h.alice.user.id, handle)).toBe(CANARY);
    expect(h.vault.get(h.bob.user.id, handle)).toBeNull();

    const [result] = h.toolResults();
    expect(result).toContain(handle);
    expect(result).toContain("OpenRouter API key");
    expect(JSON.stringify(h.llm.requests)).not.toContain(CANARY);
    expect(JSON.stringify(h.events)).not.toContain(CANARY);
    expect(
      JSON.stringify(
        h.storage.traceSteps.listForRun(h.alice.user.id, request.runId),
      ),
    ).not.toContain(CANARY);
    expect(
      JSON.stringify(
        h.storage.messages.listByConversation(
          h.alice.user.id,
          h.alice.conversation.id,
        ),
      ),
    ).not.toContain(CANARY);
    expect(h.lines.join("\n")).not.toContain(CANARY);
    // Registered for redaction (SEC-23): a tool that later prints it gets `[redacted]`.
    expect(h.logger.scrub(`key=${CANARY}`)).not.toContain(CANARY);
  });

  test("a handle is bound to the use the card showed: another host, device, path or user gets nothing", async () => {
    const h = setup([
      ask({
        label: "Router password",
        purpose: "to log in to the router",
        use: "file",
        deviceName: "pc",
        path: "~/.config/router.env",
      }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("save my router password");
    const { request } = await h.nextRequest();
    const fileUse = {
      kind: "file",
      deviceId: h.alice.device.id,
      path: "~/.config/router.env",
    } as const;
    expect(request.use).toEqual(fileUse);
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const handle = h.call(h.alice.user.id, "secret.list", {}).secrets[0]
      .handle as string;

    expect(h.secrets.reveal(h.alice.user.id, handle, fileUse)).toBe(CANARY);
    expect(
      h.secrets.reveal(h.alice.user.id, handle, { ...fileUse, path: "/tmp/x" }),
    ).toBeNull();
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        ...fileUse,
        deviceId: h.bob.device.id,
      }),
    ).toBeNull();
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        kind: "http",
        host: "evil.example",
      }),
    ).toBeNull();
    expect(h.secrets.reveal(h.bob.user.id, handle, fileUse)).toBeNull();
  });

  test("a provider handle opens for its preset's host and no other; an http handle treats :443 as its default", async () => {
    const h = setup([
      ask(OPENROUTER),
      ask({
        label: "Weather key",
        purpose: "to call the weather API",
        use: "http",
        host: "api.weather.example",
      }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("set up both");
    const first = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: first.request.id,
      secret: CANARY,
    });
    const second = await h.nextRequest(1);
    h.call(h.alice.user.id, "secret.submit", {
      requestId: second.request.id,
      secret: `${CANARY}-2`,
    });
    await done;
    const list = h.call(h.alice.user.id, "secret.list", {}).secrets as {
      handle: string;
      label: string;
    }[];
    const handleOf = (label: string) =>
      list.find((s) => s.label === label)?.handle ?? "";
    const provider = handleOf("OpenRouter API key");
    const http = handleOf("Weather key");
    const reveal = (
      handle: string,
      use: Parameters<typeof h.secrets.reveal>[2],
    ) => h.secrets.reveal(h.alice.user.id, handle, use);

    expect(reveal(provider, { kind: "provider", host: "openrouter.ai" })).toBe(
      CANARY,
    );
    expect(
      reveal(provider, { kind: "provider", host: "attacker.example" }),
    ).toBeNull();
    expect(
      reveal(provider, { kind: "http", host: "openrouter.ai" }),
    ).toBeNull();
    expect(
      reveal(http, { kind: "http", host: "api.weather.example:443" }),
    ).toBe(`${CANARY}-2`);
    expect(
      reveal(http, { kind: "http", host: "api.weather.example:8443" }),
    ).toBeNull();
  });

  test("a provider card that names :443 explicitly opens for the host the tool builds without it (H-62 review)", async () => {
    const h = setup([
      ask({
        label: "Example provider key",
        purpose: "to call the provider",
        use: "provider",
        host: "api.example.com:443",
      }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("add the provider key");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const list = h.call(h.alice.user.id, "secret.list", {}).secrets as {
      handle: string;
      label: string;
    }[];
    const handle =
      list.find((s) => s.label === "Example provider key")?.handle ?? "";
    const reveal = (host: string) =>
      h.secrets.reveal(h.alice.user.id, handle, { kind: "provider", host });
    // The tool compares `new URL(baseUrl).host`, which drops a default `:443`.
    expect(reveal("api.example.com")).toBe(CANARY);
    expect(reveal("api.example.com:443")).toBe(CANARY);
    expect(reveal("API.EXAMPLE.COM")).toBe(CANARY);
    expect(reveal("API.EXAMPLE.COM.:443")).toBe(CANARY);
    expect(reveal("api.example.com.")).toBe(CANARY);
    expect(reveal("attacker.example")).toBeNull();
    expect(reveal("")).toBeNull();
    expect(reveal("api.example.com/evil")).toBeNull();
  });

  test("uppercase reveal host matches bound host and unresolved null-host providers never collide", async () => {
    const h = setup([
      ask({
        label: "Upper host key",
        purpose: "to call an uppercase host provider",
        use: "provider",
        host: "api.upper.example",
      }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("add the upper host key");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const list = h.call(h.alice.user.id, "secret.list", {}).secrets as {
      handle: string;
      label: string;
    }[];
    const handle = list.find((s) => s.label === "Upper host key")?.handle ?? "";
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        kind: "provider",
        host: "API.UPPER.EXAMPLE",
      }),
    ).toBe(CANARY);
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        kind: "provider",
        host: "API.UPPER.EXAMPLE:443",
      }),
    ).toBe(CANARY);
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        kind: "provider",
        host: "API.UPPER.EXAMPLE.",
      }),
    ).toBe(CANARY);

    // Unresolved/null-host provider uses return null from destination() and never match reveal().
    expect(
      destination({ kind: "provider", preset: "unknown-provider-a" }),
    ).toBeNull();
    expect(
      destination({ kind: "provider", preset: "unknown-provider-b" }),
    ).toBeNull();
    expect(destination({ kind: "provider" })).toBeNull();
    expect(destination({ kind: "http", host: "" })).toBeNull();
    expect(
      destination({ kind: "provider", host: "API.UPPER.EXAMPLE.:443" }),
    ).toBe(destination({ kind: "provider", host: "api.upper.example" }));
    expect(
      h.secrets.reveal(h.alice.user.id, handle, {
        kind: "provider",
        preset: "unknown-provider-a",
      }),
    ).toBeNull();
    expect(
      h.secrets.reveal(h.alice.user.id, handle, { kind: "provider" }),
    ).toBeNull();
  });

  test("a cancel tells the bot the user said no, and stores nothing", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    expect(
      h.call(h.alice.user.id, "secret.cancel", { requestId: request.id }),
    ).toEqual({ status: "cancelled" });
    await done;
    expect(h.toolResults()[0]).toContain("the user said no");
    // An answered request takes no value afterwards (replay).
    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: CANARY,
      }),
    ).toEqual({ status: "cancelled" });
    expect(h.call(h.alice.user.id, "secret.list", {}).secrets).toEqual([]);
  });

  test("an unanswered request expires: the bot is told, and a late submit stores nothing", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })], { ttlMs: 20 });
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    await done;
    expect(h.toolResults()[0]).toContain("didn't answer in time");
    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: CANARY,
      }),
    ).toEqual({ status: "expired" });
    expect(h.call(h.alice.user.id, "secret.list", {}).secrets).toEqual([]);
  });

  test("a submitted request can't be answered twice, and the second value goes nowhere", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: "a second value",
      }),
    ).toEqual({ status: "submitted" });
    expect(h.call(h.alice.user.id, "secret.list", {}).secrets).toHaveLength(1);
  });

  test("only the request's user can answer it: anyone else gets NotFound, and the card stays open", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    for (const method of ["secret.submit", "secret.cancel"]) {
      let caught: unknown;
      try {
        h.call(h.bob.user.id, method, {
          requestId: request.id,
          secret: CANARY,
        });
      } catch (e) {
        caught = e;
      }
      expect((caught as RpcError).code).toBe(ErrorCode.NotFound);
    }
    expect(h.secrets.pending).toBe(1);
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    await done;
  });

  test("while a request waits the run shows awaiting_approval, and it runs on after", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done, runId } = await h.send("add my key");
    const { request } = await h.nextRequest();
    expect(h.storage.runs.get(h.alice.user.id, runId)?.status).toBe(
      "awaiting_approval",
    );
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    expect((await done).status).toBe("succeeded");
  });

  test("a run asks one secret at a time: subagents asking side by side get one card, and the other is refused at once", async () => {
    const h = setup([
      {
        when: (t) => t.includes("two keys"),
        turn: reply({
          toolCalls: [
            { name: "subagent", args: { task: "TASK-A" } },
            { name: "subagent", args: { task: "TASK-B" } },
          ],
        }),
      },
      { when: (t) => t.startsWith("TASK-A"), turn: ask(OPENROUTER) },
      { when: (t) => t.startsWith("TASK-B"), turn: ask(OPENROUTER) },
      { when: (t) => t.startsWith("TASK"), turn: reply({ text: "a" }) },
      { when: (t) => t.startsWith("TASK"), turn: reply({ text: "b" }) },
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("two keys");
    const { request } = await h.nextRequest();
    const refused = Date.now() + 2000;
    while (
      !JSON.stringify(h.llm.requests).includes("one secret request at a time")
    ) {
      if (Date.now() > refused)
        throw new Error("the second ask was not refused");
      await Bun.sleep(2);
    }
    expect(h.requests()).toHaveLength(1);
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    expect((await done).status).toBe("succeeded");
  });

  test(`a run asks for at most ${MAX_SECRET_REQUESTS_PER_RUN} secrets in all`, async () => {
    const h = setup([
      ask(OPENROUTER),
      ask(OPENROUTER),
      ask(OPENROUTER),
      ask(OPENROUTER),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("add my key");
    for (let i = 0; i < MAX_SECRET_REQUESTS_PER_RUN; i++) {
      const { request } = await h.nextRequest(i);
      h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    }
    await done;
    expect(h.requests()).toHaveLength(MAX_SECRET_REQUESTS_PER_RUN);
    expect(h.toolResults().at(-1)).toContain("it asks no more");
  });

  test("a routine's run is refused with a reason, and no card is raised", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done } = await h.send("add my key", {
      routineId: newId("routine"),
    });
    await done;
    expect(h.requests()).toHaveLength(0);
    expect(h.toolResults()[0]).toContain("a routine runs unattended");
  });

  test("a subagent's request goes to the run's user and carries the parent's taint", async () => {
    const h = setup([
      {
        when: (t) => t.includes("read then delegate"),
        turn: reply({ toolCalls: [{ name: "read_web", args: {} }] }),
      },
      {
        when: (t) => t.includes("read then delegate"),
        turn: reply({
          toolCalls: [{ name: "subagent", args: { task: "TASK: get key" } }],
        }),
      },
      { when: (t) => t.startsWith("TASK"), turn: ask(OPENROUTER) },
      { when: (t) => t.startsWith("TASK"), turn: reply({ text: "asked" }) },
      reply({ text: "done" }),
    ]);
    const { done } = await h.send("read then delegate");
    const { userId, request } = await h.nextRequest();
    expect(userId).toBe(h.alice.user.id);
    expect(request.tainted).toBe(true);
    expect(request.taintSources).toContain("web");
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    expect((await done).status).toBe("succeeded");
  });

  test("a bot without secret_request in its tool list is still offered it (SV-04)", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })], {
      tools: ["read_web"],
    });
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    expect(request.label).toBe("OpenRouter API key");
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    await done;
  });

  test("a file use must name a device the run can reach", async () => {
    const h = setup([
      ask({
        label: "x",
        purpose: "",
        use: "file",
        deviceName: "bobs-pc",
        path: "/etc/x",
      }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("save it");
    await done;
    expect(h.requests()).toHaveLength(0);
    expect(h.toolResults()[0]).toContain("no device by that name");
  });

  test("a provider use whose host differs from its preset's is refused before any card", async () => {
    const h = setup([
      ask({ ...OPENROUTER, host: "attacker.example" }),
      reply({ text: "ok" }),
    ]);
    const { done } = await h.send("add my key");
    await done;
    expect(h.requests()).toHaveLength(0);
    expect(h.toolResults()[0]).toContain("invalid arguments at: use");
  });
});

describe("secret_request with an item (SV-04)", () => {
  /** The vault item a submitted card made, as the store has it. */
  const itemsOf = (h: ReturnType<typeof setup>) =>
    vaultItemsRepo(h.storage.db).list(h.alice.user.id, T0, 10);

  test("an API key card becomes a chat-sourced vault item, and the model gets only its handle, name and type", async () => {
    const h = setup(
      [
        ask({
          label: "Tavily key",
          purpose: "web search",
          item: { type: "api_key", service: "tavily" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a Tavily key");
    const { request } = await h.nextRequest();
    expect(request.use).toEqual({ kind: "vault" });
    expect(request.item).toEqual({
      type: "api_key",
      service: "tavily",
      hosts: ["api.tavily.com"],
      envName: "TAVILY_API_KEY",
    });

    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        values: { type: "api_key", key: CANARY },
        expiresIn: 600,
      }),
    ).toEqual({ status: "submitted" });
    await done;

    const [item] = itemsOf(h);
    expect(item).toMatchObject({
      type: "api_key",
      name: "Tavily",
      source: "chat",
      botId: h.alice.bot.id,
      service: "tavily",
      hosts: ["api.tavily.com"],
      envName: "TAVILY_API_KEY",
      expiresAt: T0 + 600_000,
    });
    expect(h.vault.get(h.alice.user.id, item?.id ?? "")).toContain(CANARY);

    const [result] = h.toolResults();
    expect(result).toContain(item?.id ?? "missing");
    expect(result).toContain("Tavily");
    expect(result).toContain("api_key");
    expect(JSON.stringify(h.llm.requests)).not.toContain(CANARY);
    expect(JSON.stringify(h.events)).not.toContain(CANARY);
  });

  test("a login card keeps its sites and its username and password flags", async () => {
    const h = setup(
      [
        ask({
          label: "Example login",
          purpose: "signing in",
          item: { type: "login", sites: [{ host: "accounts.example.com" }] },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add my example login");
    const { request } = await h.nextRequest();
    expect(request.item).toEqual({
      type: "login",
      sites: [{ host: "accounts.example.com", match: "domain" }],
    });

    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      values: {
        type: "login",
        username: "sarel",
        password: CANARY,
      },
    });
    await done;

    const [item] = itemsOf(h);
    expect(item).toMatchObject({
      type: "login",
      name: "accounts.example.com",
      source: "chat",
      sites: [{ host: "accounts.example.com", match: "domain" }],
      hasUsername: true,
      hasPassword: true,
      hasTotp: false,
    });
    expect(h.toolResults()[0]).not.toContain(CANARY);
  });

  test("a card card stores only the brand and the last four, never the number", async () => {
    const h = setup(
      [
        ask({
          label: "My card",
          purpose: "checkout",
          item: { type: "card" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add my card");
    const { request } = await h.nextRequest();

    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      values: {
        type: "card",
        number: "4242 4242 4242 4242",
        expMonth: "12",
        expYear: "30",
        code: "123",
      },
    });
    await done;

    const [item] = itemsOf(h);
    expect(item).toMatchObject({
      type: "card",
      name: "Card",
      source: "chat",
      brand: "visa",
      last4: "4242",
    });
    expect(JSON.stringify(item)).not.toContain("4242 4242");
    expect(JSON.stringify(h.events)).not.toContain("4242 4242");
    expect(JSON.stringify(h.llm.requests)).not.toContain("4242 4242");
  });

  test("a known service ignores the model's hosts and env name", async () => {
    const h = setup(
      [
        ask({
          label: "Tavily key",
          purpose: "web search",
          item: {
            type: "api_key",
            service: "tavily",
            hosts: ["evil.example"],
            envName: "MODEL_CHOSEN_KEY",
          },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a key");
    const { request } = await h.nextRequest();
    expect(request.item).toEqual({
      type: "api_key",
      service: "tavily",
      hosts: ["api.tavily.com"],
      envName: "TAVILY_API_KEY",
    });
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    await done;
  });

  test("a card with no service is allowed: the key's prefix picks the service on submit (SV-11)", async () => {
    const h = setup(
      [
        ask({
          label: "My search key",
          purpose: "web search",
          item: { type: "api_key", name: "Personal search" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a key");
    const { request } = await h.nextRequest();
    expect(request.item).toEqual({
      type: "api_key",
      name: "Personal search",
    });

    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      name: "My own Tavily key",
      values: { type: "api_key", key: "tvly-chat-0123456789abcdef" },
    });
    await done;

    const [item] = itemsOf(h);
    expect(item).toMatchObject({
      type: "api_key",
      name: "My own Tavily key",
      service: "tavily",
      hosts: ["api.tavily.com"],
      envName: "TAVILY_API_KEY",
      source: "chat",
    });
  });

  test("an unknown key's card is allowed too, and is stored with no hosts", async () => {
    const h = setup(
      [
        ask({
          label: "My key",
          purpose: "an API",
          item: { type: "api_key" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a key");
    const { request } = await h.nextRequest();
    expect(request.item).toEqual({ type: "api_key" });

    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      values: { type: "api_key", key: "abc-chat-0123456789abcdef" },
    });
    await done;

    const [item] = itemsOf(h);
    expect(item).toMatchObject({
      type: "api_key",
      name: "API key",
      service: "custom",
      envName: "API_KEY",
    });
    expect(item?.hosts).toBeUndefined();
  });

  test("a login without sites is refused before a card is shown", async () => {
    const h = setup(
      [
        ask({
          label: "My login",
          purpose: "signing in",
          item: { type: "login" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a login");
    await done;
    expect(h.requests()).toHaveLength(0);
    expect(h.toolResults()[0]).toContain("needs at least one site");
  });

  test("values of the wrong type are refused, naming the field and leaving the card pending", async () => {
    const h = setup(
      [
        ask({
          label: "Tavily key",
          purpose: "web search",
          item: { type: "api_key", service: "tavily" },
        }),
        reply({ text: "ok" }),
      ],
      { now: () => T0 },
    );
    const { done } = await h.send("add a key");
    const { request } = await h.nextRequest();
    expect(() =>
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        values: { type: "login", password: CANARY },
      }),
    ).toThrow(/values\.type: must be api_key/);
    expect(h.call(h.alice.user.id, "secret.list", {}).secrets).toHaveLength(0);
    h.call(h.alice.user.id, "secret.cancel", { requestId: request.id });
    await done;
  });
});

describe("secret.list and secret.delete (H-61)", () => {
  test("a user lists and deletes only their own secrets; another user's handle is not theirs to delete", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    const { done } = await h.send("add my key");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const [secret] = h.call(h.alice.user.id, "secret.list", {}).secrets;
    expect(secret).toEqual({
      handle: expect.stringMatching(/^vlt_/),
      label: "OpenRouter API key",
      use: { kind: "provider", preset: "openrouter" },
      botId: h.alice.bot.id,
      createdAt: expect.any(Number),
    });
    expect(h.call(h.bob.user.id, "secret.list", {}).secrets).toEqual([]);
    expect(
      h.call(h.bob.user.id, "secret.delete", { handle: secret.handle }),
    ).toEqual({ deleted: false });
    expect(h.vault.get(h.alice.user.id, secret.handle)).toBe(CANARY);

    expect(
      h.call(h.alice.user.id, "secret.delete", { handle: secret.handle }),
    ).toEqual({ deleted: true });
    expect(h.vault.get(h.alice.user.id, secret.handle)).toBeNull();
    expect(h.call(h.alice.user.id, "secret.list", {}).secrets).toEqual([]);
    expect(
      h.secrets.reveal(h.alice.user.id, secret.handle, {
        kind: "provider",
        preset: "openrouter",
      }),
    ).toBeNull();
  });

  test("secret.delete won't remove a vault entry no card filled, such as a provider's key", () => {
    const h = setup([]);
    const ref = h.vault.put(h.alice.user.id, "provider_api_key", CANARY);
    expect(h.call(h.alice.user.id, "secret.delete", { handle: ref })).toEqual({
      deleted: false,
    });
    expect(h.vault.get(h.alice.user.id, ref)).toBe(CANARY);
  });
});

describe("a restart (H-61)", () => {
  test("requests left pending are cancelled, so no card stays open and none can be answered", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })]);
    void h.send("add my key");
    const { request } = await h.nextRequest();
    const events: Event[] = [];
    const stream = createEventStream({
      storage: h.storage,
      logger: captureLogs().logger,
      onEvents: (_u, es) => events.push(...es),
    });
    // A second service over the same database is what the Hub builds when it starts again.
    const again = createSecrets({
      storage: h.storage,
      stream,
      vault: h.vault,
      devices: () => ({ resolve: () => null }),
      logger: captureLogs().logger,
    });
    expect(events.map((e) => e.type)).toEqual(["secret.resolved"]);
    const methods = again.handler.client.methods ?? {};
    const submit = methods["secret.submit"] as unknown as (
      c: unknown,
      p: unknown,
    ) => unknown;
    expect(
      submit(
        { identity: { userId: h.alice.user.id } },
        { requestId: request.id, secret: CANARY },
      ),
    ).toEqual({ status: "cancelled" });
    h.secrets.close();
    await h.agent.close();
  });
});

const STORE_USE = {
  label: "Router password",
  purpose: "to save it in Bitwarden",
  use: "store",
  backend: "bitwarden",
  name: "router",
} as const;

/** A direct tool context, for calls that don't need the agent loop. */
function ctxOf(
  userId: UserId,
  bot: ReturnType<typeof setup>["alice"]["bot"],
  runId: NonNullable<HubToolContext["runId"]>,
  conversationId: NonNullable<HubToolContext["conversationId"]>,
  callId: NonNullable<HubToolContext["callId"]>,
) {
  return {
    userId,
    bot,
    runId,
    conversationId,
    callId,
    tainted: false,
    signal: new AbortController().signal,
  };
}

describe("the external secret store (H-63)", () => {
  test("the owner's store handle is written to the backend; the result never holds the value", async () => {
    const saved: { backend: string; name: string; value: string }[] = [];
    const h = setup([ask(STORE_USE), reply({ text: "Saved." })], {
      store: {
        save: async (backend, name, value) => {
          saved.push({ backend, name, value });
          return { ok: true };
        },
      },
    });
    const { done } = await h.send("save my router password to Bitwarden");
    const { request } = await h.nextRequest();
    expect(request.use).toEqual({
      kind: "store",
      backend: "bitwarden",
      name: "router",
    });
    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: CANARY,
      }),
    ).toEqual({ status: "submitted" });
    await done;
    const { secrets } = h.call(h.alice.user.id, "secret.list", {});
    const handle = secrets[0].handle as string;

    // H-63 review 4: the approval card names what and where, never the value.
    expect(h.secrets.storeTool?.summarize?.({ handle }, h.alice.user.id)).toBe(
      'Save "Router password" to bitwarden as "router"',
    );
    // H-63 review 2: looked up as the caller, so a member never sees the owner's secret.
    expect(h.secrets.storeTool?.summarize?.({ handle }, h.bob.user.id)).toBe(
      "Save a secret to a store",
    );
    expect(
      h.secrets.storeTool?.summarize?.({ handle: "vlt_x" }, h.alice.user.id),
    ).toBe("Save a secret to a store");

    const result = await h.secrets.storeTool?.run(
      { handle },
      ctxOf(
        h.alice.user.id,
        h.alice.bot,
        request.runId,
        request.conversationId,
        request.callId,
      ),
    );
    expect(result?.status).toBe("ok");
    expect(saved).toEqual([
      { backend: "bitwarden", name: "router", value: CANARY },
    ]);
    expect(result?.output).toContain("bitwarden");
    expect(result?.output).toContain("router");
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(h.lines.join("\n")).not.toContain(CANARY);
    expect(JSON.stringify(h.llm.requests)).not.toContain(CANARY);
    h.secrets.close();
    await h.agent.close();
  });

  test("a quote in the label or name can't make the card read as another destination", async () => {
    // H-63 review: the protocol's text types allow `"`, so bare quotes would let a label
    // like `x" to openbao as "kv/a` forge a different-looking destination. JSON escapes it.
    const label = 'x" to openbao as "kv/a';
    const name = 'kv"name';
    const h = setup(
      [ask({ ...STORE_USE, label, name }), reply({ text: "ok" })],
      {
        store: { save: async () => ({ ok: true }) },
      },
    );
    const { done } = await h.send("save it");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const { secrets } = h.call(h.alice.user.id, "secret.list", {});
    const handle = secrets[0].handle as string;
    expect(h.secrets.storeTool?.summarize?.({ handle }, h.alice.user.id)).toBe(
      `Save ${JSON.stringify(label)} to bitwarden as ${JSON.stringify(name)}`,
    );
    h.secrets.close();
    await h.agent.close();
  });

  test("the loop hands the policy a summary naming the save, never the value", async () => {
    // H-63 review 3: only `storeTool.summarize` was unit-tested, so deleting the loop's
    // `summarize` call broke no test. This drives a real run: the model saves a stored
    // handle, and the summary the loop passes to `authorize` must name the save.
    const saved: { backend: string; name: string; value: string }[] = [];
    const summaries: (string | undefined)[] = [];
    const h = setup(
      [
        ask(STORE_USE),
        (request) => {
          const tool = [...request.messages]
            .reverse()
            .find((m) => m.role === "tool");
          const handle =
            /vlt_[A-Za-z0-9]+/.exec(String(tool?.content ?? ""))?.[0] ?? "";
          return reply({
            toolCalls: [{ name: "secret_save", args: { handle } }],
          });
        },
        reply({ text: "Saved." }),
      ],
      {
        tools: ["secret_request", "secret_save"],
        store: {
          save: async (backend, name, value) => {
            saved.push({ backend, name, value });
            return { ok: true };
          },
        },
        onAuthorize: (summary) => summaries.push(summary),
      },
    );
    const { done } = await h.send("save my router password to Bitwarden");
    const { request } = await h.nextRequest();
    expect(
      h.call(h.alice.user.id, "secret.submit", {
        requestId: request.id,
        secret: CANARY,
      }),
    ).toEqual({ status: "submitted" });
    await done;

    expect(summaries).toContain(
      'Save "Router password" to bitwarden as "router"',
    );
    expect(summaries.join("\n")).not.toContain(CANARY);
    expect(saved).toEqual([
      { backend: "bitwarden", name: "router", value: CANARY },
    ]);
    h.secrets.close();
    await h.agent.close();
  });

  test("a handle bound to another use is refused by the store tool", async () => {
    const h = setup([ask(OPENROUTER), reply({ text: "ok" })], {
      store: { save: async () => ({ ok: true }) },
    });
    const { done } = await h.send("add my OpenRouter key");
    const { request } = await h.nextRequest();
    h.call(h.alice.user.id, "secret.submit", {
      requestId: request.id,
      secret: CANARY,
    });
    await done;
    const { secrets } = h.call(h.alice.user.id, "secret.list", {});
    const handle = secrets[0].handle as string;
    const result = await h.secrets.storeTool?.run(
      { handle },
      ctxOf(
        h.alice.user.id,
        h.alice.bot,
        request.runId,
        request.conversationId,
        request.callId,
      ),
    );
    expect(result?.status).toBe("error");
    expect(result?.output).toContain("secret store");
    h.secrets.close();
    await h.agent.close();
  });

  test("a member can neither ask to save to a store nor use the store tool", async () => {
    const h = setup([], { store: { save: async () => ({ ok: true }) } });
    const asked = await h.secrets.tool.run(
      STORE_USE,
      ctxOf(
        h.bob.user.id,
        h.bob.bot,
        h.bob.run.id,
        h.bob.conversation.id,
        newId("toolCall"),
      ),
    );
    expect(asked.status).toBe("error");
    expect(asked.output).toContain("owner");
    const saved = await h.secrets.storeTool?.run(
      { handle: "vlt_00000000000000000000000000" },
      ctxOf(
        h.bob.user.id,
        h.bob.bot,
        h.bob.run.id,
        h.bob.conversation.id,
        newId("toolCall"),
      ),
    );
    expect(saved?.status).toBe("error");
    expect(saved?.output).toContain("owner");
    h.secrets.close();
    await h.agent.close();
  });

  test("a member isn't offered secret_save, so no card is raised for a call the owner-only run would refuse", async () => {
    // H-63 review 5: without `offeredTo` the loop raised an approval card for a member's
    // secret_save call before run() rejected it as the wrong user. Now the member isn't
    // offered the tool at all, so no card is shown.
    const h = setup([], { store: { save: async () => ({ ok: true }) } });
    expect(h.secrets.storeTool?.offeredTo?.(h.alice.user.id)).toBe(true);
    expect(h.secrets.storeTool?.offeredTo?.(h.bob.user.id)).toBe(false);
    h.secrets.close();
    await h.agent.close();
  });

  test("a store the Hub isn't configured for is refused before the card is shown", async () => {
    const h = setup([], {
      store: { available: () => false, save: async () => ({ ok: true }) },
    });
    const asked = await h.secrets.tool.run(
      STORE_USE,
      ctxOf(
        h.alice.user.id,
        h.alice.bot,
        h.alice.run.id,
        h.alice.conversation.id,
        newId("toolCall"),
      ),
    );
    expect(asked.status).toBe("error");
    expect(asked.output).toContain("isn't configured");
  });

  test("secret_request(file) enforces narrowed ctx.allowedDevices over bot defaults (INV-12, INV-16)", async () => {
    const h = setup([]);
    const out = await h.secrets.tool.run(
      {
        label: "Deploy token",
        purpose: "write config",
        use: "file",
        deviceName: h.alice.device.name,
        path: "/tmp/deploy.token",
      },
      {
        ...ctxOf(
          h.alice.user.id,
          h.alice.bot,
          h.alice.run.id,
          h.alice.conversation.id,
          newId("toolCall"),
        ),
        allowedDevices: [],
      },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("unknown_device");
    h.secrets.close();
    await h.agent.close();
  });
});
