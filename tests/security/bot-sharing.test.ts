import { afterEach, expect, test } from "bun:test";
import {
  botManager,
  type ClientConnection,
  createAgentLoop,
  createEventStream,
  createProviderService,
  type LlmEvent,
  silentLogger,
  thinkTool,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { ClientToHub, ErrorCode, newId, type UserId } from "@bokybot/protocol";

const stores: ReturnType<typeof memoryStorage>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});

function household() {
  const storage = memoryStorage();
  stores.push(storage);
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const other = seedTenant(storage, "other");
  const stream = createEventStream({ storage, logger: silentLogger });
  const manager = botManager({
    storage,
    stream,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    isOwner: (id) => id === owner.user.id,
  });
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as ClientConnection;
  const call = async <
    M extends "bot.create" | "bot.update" | "bot.list" | "bot.readConversation",
  >(
    userId: UserId,
    method: M,
    params: unknown,
  ) => {
    const fn = manager.client?.methods?.[method] as (
      conn: ClientConnection,
      params: unknown,
    ) => unknown;
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    );
  };
  const key = "sk-owner-sharing-canary-0123456789abcdef";
  const requests: { key: string | null; body: string }[] = [];
  const providers = createProviderService({
    storage,
    logger: silentLogger,
    vault: {
      get: (id, ref) =>
        id === owner.user.id && ref === owner.provider.secretRef ? key : null,
      put: () => {
        throw new Error("unexpected write");
      },
      delete: () => false,
    },
    lookup: async () => ["93.184.216.34"],
    fetch: async (_url, init) => {
      requests.push({
        key: new Headers(init?.headers).get("authorization"),
        body: String(init?.body),
      });
      return new Response(
        'data: {"choices":[{"delta":{"content":"Shared reply"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const agent = createAgentLoop({
    storage,
    stream,
    logger: silentLogger,
    router: {
      call: async () => {
        throw new Error("no tools granted");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      resolve: () => null,
      prompt: () => "",
    }),
    tools: [],
    provider: (bot, userId) => providers.resolveModel(userId, bot),
    authorize: () => ({ decision: "deny", reason: "no tools" }),
  });
  return {
    storage,
    owner,
    member,
    other,
    call,
    providers,
    conn,
    requests,
    agent,
    key,
  };
}

test("only chosen members can chat, using the owner's private model without receiving its key or other chats", async () => {
  const h = household();
  const result = await h.call(h.owner.user.id, "bot.create", {
    name: "Family",
    sharedWith: [h.member.user.id],
    model: { providerId: h.owner.provider.id, model: "m1" },
  });
  if (!("bot" in result)) throw new Error("expected bot");
  const bot = result.bot;
  expect(h.storage.bots.getVisible(h.other.user.id, bot.id)).toBeNull();
  await expect(
    h.agent.send(h.other.user.id, { botId: bot.id, text: "probe" }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  const listed = await h.call(h.member.user.id, "bot.list", {});
  expect(JSON.stringify(listed)).not.toContain(h.other.user.id);
  if (!("bots" in listed)) throw new Error("expected bot list");
  expect(listed.bots.find((b) => b.id === bot.id)?.sharedWith).toEqual([]);
  await expect(
    h.call(h.member.user.id, "bot.update", {
      botId: bot.id,
      instructions: "attack",
    }),
  ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  expect(
    h.providers.resolveRef(h.member.user.id, {
      providerId: h.owner.provider.id,
      model: "m1",
    }),
  ).toBeNull();
  expect(
    h.storage.providers.getUsable(h.member.user.id, h.owner.provider.id),
  ).toBeNull();
  const providerList = h.providers.handler.client.methods["provider.list"];
  const seen = await providerList?.(h.conn(h.member.user.id), {});
  expect(JSON.stringify(seen)).not.toContain(h.owner.provider.id);
  const own = await h.agent.send(h.owner.user.id, {
    botId: bot.id,
    text: "private owner message",
  });
  expect(await own.done).toMatchObject({ status: "succeeded" });
  const chat = await h.agent.send(h.member.user.id, {
    botId: bot.id,
    text: "hello family",
  });
  expect((await chat.done).status).toBe("succeeded");
  expect(chat.conversationId).not.toBe(own.conversationId);
  expect(h.requests).toHaveLength(2);
  expect(h.requests[1]?.key).toBe(`Bearer ${h.key}`);
  expect(h.requests[1]?.body).toContain('"model":"m1"');
  expect(h.requests[1]?.body).not.toContain("private owner message");
  expect(
    h.storage.conversations.get(h.member.user.id, own.conversationId),
  ).toBeNull();
  await expect(
    h.call(h.member.user.id, "bot.readConversation", {
      botId: bot.id,
      conversationId: own.conversationId,
    }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  const clientData = JSON.stringify({
    listed,
    seen,
    events: h.storage.events.list(h.member.user.id),
    messages: h.storage.messages.listByConversation(
      h.member.user.id,
      chat.conversationId,
    ),
    audit: h.storage.audit.list(h.member.user.id),
  });
  expect(clientData).not.toContain(h.key);
  expect(clientData).not.toContain(h.owner.provider.secretRef ?? "vault:owner");
  const saved = h.storage.bots.get(h.owner.user.id, bot.id);
  await h.call(h.owner.user.id, "bot.update", {
    botId: bot.id,
    sharedWith: [],
  });
  expect(h.providers.resolveModel(h.member.user.id, saved ?? bot)).toBeNull();
  await expect(
    h.agent.send(h.member.user.id, {
      conversationId: chat.conversationId,
      text: "after revoke",
    }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  expect(
    h.storage.messages
      .listByConversation(h.member.user.id, chat.conversationId)
      .some((m) => m.text === "Shared reply"),
  ).toBe(true);
  expect(
    h.storage.audit
      .list(h.owner.user.id, { botId: bot.id })
      .map((r) => r.kind)
      .sort(),
  ).toEqual(["bot.shared", "bot.unshared"]);
  await h.call(h.owner.user.id, "bot.update", {
    botId: bot.id,
    sharedWith: [h.member.user.id],
  });
  expect(
    (
      await (
        await h.agent.send(h.member.user.id, {
          conversationId: chat.conversationId,
          text: "back",
        })
      ).done
    ).status,
  ).toBe("succeeded");
});

test("invalid recipients and host sharing fail closed and disabled owners grant no model access", async () => {
  const h = household();
  for (const sharedWith of [[newId("user")], [h.owner.user.id]]) {
    await expect(
      h.call(h.owner.user.id, "bot.create", { name: "Bad", sharedWith }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  }
  h.storage.users.update(h.other.user.id, { disabled: true });
  await expect(
    h.call(h.owner.user.id, "bot.create", {
      name: "Bad",
      sharedWith: [h.other.user.id],
    }),
  ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  await expect(
    h.call(h.owner.user.id, "bot.create", {
      name: "Bad",
      sharedWith: [h.member.user.id],
      sandbox: { mode: "host" },
    }),
  ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
    model: { providerId: h.owner.provider.id, model: "m1" },
  });
  h.storage.users.update(h.owner.user.id, { disabled: true });
  expect(
    h.storage.bots.getVisible(h.member.user.id, h.owner.bot.id),
  ).toBeNull();
  expect(h.providers.resolveModel(h.member.user.id, h.owner.bot)).toBeNull();
});

test("revocation during a provider response prevents its tool call and every subsequent model request", async () => {
  const h = household();
  const bot = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
    tools: ["think"],
  });
  if (!bot) throw new Error("missing bot");
  let requests = 0;
  let executed = 0;
  const agent = createAgentLoop({
    storage: h.storage,
    stream: createEventStream({ storage: h.storage, logger: silentLogger }),
    logger: silentLogger,
    router: {
      call: async () => {
        throw new Error("unexpected dispatch");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      resolve: () => null,
      prompt: () => "",
    }),
    tools: [],
    provider: () => ({
      model: "m1",
      llm: {
        async *stream(): AsyncGenerator<LlmEvent> {
          requests++;
          h.storage.bots.update(h.owner.user.id, bot.id, { sharedWith: [] });
          yield {
            type: "tool_call",
            callId: "provider-call",
            name: "think",
            args: { thought: "after revocation" },
          };
          yield { type: "done", reason: "tool_calls" };
        },
      },
    }),
    hubTools: [
      {
        ...thinkTool,
        run: async () => {
          executed++;
          return { status: "ok", output: "should never run", truncated: false };
        },
      },
    ],
    authorize: () => ({ decision: "allow" }),
  });
  const run = await (
    await agent.send(h.member.user.id, {
      botId: bot.id,
      text: "start while allowed",
    })
  ).done;
  expect(run.status).toBe("failed");
  expect(requests).toBe(1);
  expect(executed).toBe(0);
  expect(
    h.storage.audit.list(h.member.user.id, { runId: run.id }),
  ).toContainEqual(
    expect.objectContaining({ kind: "tool.refused", status: "not_found" }),
  );
});
