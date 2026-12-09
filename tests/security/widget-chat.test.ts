/**
 * AA-09 (widget chat): the home-screen widget's HTTP chat endpoints under attack.
 *
 * The route's contract, each tested as an observable consequence:
 * - no session cookie → 401, and nothing reaches the agent loop;
 * - a bot the caller cannot see (another user's personal bot, an unknown id) → 404,
 *   indistinguishable, so the endpoint is not an oracle;
 * - a POST must prove where it comes from: a same-origin `Origin` and the widget header,
 *   and a missing or foreign `Origin` → 403 with nothing sent;
 * - blank or oversized text → 400 with nothing sent;
 * - an authorized POST dispatches through the same `send` a WebSocket `chat.send` uses,
 *   and the GET round-trips the message, the running state and the bot's reply.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLogger,
  type SendParams,
  startHub,
  widgetChatRoutes,
} from "@bokybot/hub";
import {
  memoryStorage,
  seedTenant,
  T0,
  testConfig,
} from "@bokybot/hub/testing";
import { newId, type Run, type UserId } from "@bokybot/protocol";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Setup {
  url: string;
  origin: string;
  owner: ReturnType<typeof seedTenant>;
  member: ReturnType<typeof seedTenant>;
  sharedBotId: string;
  sent: { userId: UserId; params: SendParams }[];
  /** Marks the run the fake send started as finished, and answers as the bot. */
  finishRun: () => void;
}

async function setup(): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "aa09-widget-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  // A shared bot: the owner's, with the member named. `memoryStorage`'s sharing switch is
  // on by default, so `getVisible` admits the member for this one and no other.
  const sharedBotId = newId("bot");
  storage.bots.create(owner.user.id, {
    id: sharedBotId,
    name: "Shared family bot",
    avatar: "preset:boss",
    instructions: "Be kind.",
    visibility: "shared",
    sharedWith: [member.user.id],
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  const logger = createLogger({ level: "error", sink: () => {} });
  const sent: { userId: UserId; params: SendParams }[] = [];
  // The fake send is the loop's own contract: it records the call, stores the message in
  // the main conversation (creating it on first use) and leaves a running run behind, so
  // the GET sees exactly what the real `chat.send` leaves after its reply on the socket.
  const send = async (userId: UserId, params: SendParams) => {
    sent.push({ userId, params });
    if (params.botId === undefined) throw new Error("widget sends name a bot");
    let conversation = storage.conversations.main(userId, params.botId);
    if (conversation === null) {
      conversation = storage.conversations.create(userId, {
        id: newId("conversation"),
        botId: params.botId,
        title: "Main",
        kind: "main",
        createdAt: T0 + 10,
        updatedAt: T0 + 10,
      });
    }
    const message = storage.messages.create(userId, {
      id: newId("message"),
      conversationId: conversation.id,
      role: "user",
      final: true,
      text: params.text,
      createdAt: T0 + 20,
    });
    const run = storage.runs.create(userId, {
      id: newId("run"),
      conversationId: conversation.id,
      botId: params.botId,
      triggerMessageId: message.id,
      status: "running",
      startedAt: T0 + 21,
    });
    return {
      conversationId: conversation.id,
      messageId: message.id,
      runId: run.id,
      done: Promise.resolve({ id: run.id } as Run),
    };
  };
  const finishRun = () => {
    const runs = storage.runs.list(owner.user.id, {
      statuses: ["running"],
    });
    for (const run of runs) {
      storage.runs.update(owner.user.id, run.id, { status: "succeeded" });
      storage.messages.create(owner.user.id, {
        id: newId("message"),
        conversationId: run.conversationId,
        role: "assistant",
        final: true,
        text: "Here is the reply.",
        runId: run.id,
        createdAt: T0 + 30,
      });
    }
  };
  const routes = widgetChatRoutes({
    sessionUser: (token) =>
      token === "owner"
        ? owner.user.id
        : token === "member"
          ? member.user.id
          : null,
    storage,
    agent: { send },
    // Deliberately empty: only the request's own Host may vouch for its Origin, so a
    // configured origin can't mask the CSRF checks' behaviour.
    origins: () => [],
    logger,
  });
  const server = await startHub(testConfig(), { routes, logger });
  cleanups.push(() => server.stop());
  return {
    url: `${server.url}/api/widget/chat`,
    origin: server.url,
    owner,
    member,
    sharedBotId,
    sent,
    finishRun,
  };
}

const get = (h: Setup, botId: string, token?: string) =>
  fetch(`${h.url}?botId=${encodeURIComponent(botId)}`, {
    headers: token === undefined ? {} : { cookie: `boky_session=${token}` },
  });

const post = (
  h: Setup,
  body: string,
  options: { token?: string; origin?: string; widget?: boolean } = {},
) =>
  fetch(h.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.token === undefined
        ? {}
        : { cookie: `boky_session=${options.token}` }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.widget === undefined || !options.widget
        ? {}
        : { "x-boky-widget": "1" }),
    },
    body,
  });

test("without a session the widget endpoints answer 401 and send nothing", async () => {
  const h = await setup();
  const anonGet = await get(h, h.owner.bot.id);
  expect(anonGet.status).toBe(401);
  const anonPost = await post(
    h,
    JSON.stringify({ botId: h.owner.bot.id, text: "hello" }),
    { origin: h.origin, widget: true },
  );
  expect(anonPost.status).toBe(401);
  expect(h.sent).toHaveLength(0);
});

test("a bot the caller cannot see answers 404, same as an unknown one", async () => {
  const h = await setup();
  const unknown = await get(h, "bot_does-not-exist", "owner");
  expect(unknown.status).toBe(404);
  // The member asking for the owner's personal bot: not shared, so not visible.
  const foreign = await get(h, h.owner.bot.id, "member");
  expect(foreign.status).toBe(404);
  const body = (await foreign.json()) as { error: string };
  expect(body.error).toBe("not_found");
});

test("a member with access to a shared bot reads it, with no conversation yet", async () => {
  const h = await setup();
  const res = await get(h, h.sharedBotId, "member");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    bot: { id: string; name: string };
    conversationId: string | null;
    running: boolean;
    messages: unknown[];
  };
  expect(body.bot.name).toBe("Shared family bot");
  expect(body.conversationId).toBeNull();
  expect(body.running).toBe(false);
  expect(body.messages).toEqual([]);
});

test("a POST without a same-origin Origin and the widget header is refused and sends nothing", async () => {
  const h = await setup();
  const text = JSON.stringify({ botId: h.owner.bot.id, text: "hi" });
  // No Origin at all.
  expect((await post(h, text, { token: "owner", widget: true })).status).toBe(
    403,
  );
  // A foreign Origin, the cookie's SameSite story on its own.
  expect(
    (
      await post(h, text, {
        token: "owner",
        origin: "https://evil.example",
        widget: true,
      })
    ).status,
  ).toBe(403);
  // The right Origin but no widget header: a hostile page can send the first, never the
  // second, so both are required together.
  expect(
    (await post(h, text, { token: "owner", origin: h.origin })).status,
  ).toBe(403);
  expect(h.sent).toHaveLength(0);
});

test("blank or oversized text is refused and never reaches the send", async () => {
  const h = await setup();
  const blank = await post(
    h,
    JSON.stringify({ botId: h.owner.bot.id, text: "   \u0000 " }),
    { token: "owner", origin: h.origin, widget: true },
  );
  expect(blank.status).toBe(400);
  const oversized = await post(
    h,
    JSON.stringify({ botId: h.owner.bot.id, text: "a".repeat(8_001) }),
    { token: "owner", origin: h.origin, widget: true },
  );
  expect(oversized.status).toBe(400);
  // A malformed body, not even the shape of a send.
  const malformed = await post(h, JSON.stringify({ text: "hi" }), {
    token: "owner",
    origin: h.origin,
    widget: true,
  });
  expect(malformed.status).toBe(400);
  expect(h.sent).toHaveLength(0);
});

test("an authorized POST dispatches through the chat-send path and the GET round-trips the reply", async () => {
  const h = await setup();
  const clientMessageId = "widget-12345678";
  const res = await post(
    h,
    JSON.stringify({
      botId: h.owner.bot.id,
      text: "  please answer\u001b[0m ",
      clientMessageId,
    }),
    { token: "owner", origin: h.origin, widget: true },
  );
  expect(res.status).toBe(200);
  const sent = (await res.json()) as {
    conversationId: string;
    messageId: string;
    runId: string;
  };
  expect(sent.conversationId).toBeTruthy();
  expect(sent.messageId).toBeTruthy();
  expect(sent.runId).toBeTruthy();
  // Identity comes from the session, the text arrives cleaned, the client id rides along:
  // exactly what the socket's `chat.send` would have handed the loop.
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.userId).toBe(h.owner.user.id);
  expect(h.sent[0]?.params.botId).toBe(h.owner.bot.id);
  expect(h.sent[0]?.params.text).toBe("please answer");
  expect(h.sent[0]?.params.clientMessageId).toBe(clientMessageId);

  // The GET sees the user's message and the run still going, so it keeps polling.
  const during = await get(h, h.owner.bot.id, "owner");
  expect(during.status).toBe(200);
  const running = (await during.json()) as {
    conversationId: string | null;
    running: boolean;
    messages: { role: string; text: string }[];
  };
  expect(running.conversationId).toBe(sent.conversationId);
  expect(running.running).toBe(true);
  expect(running.messages.map((m) => m.text)).toContain("please answer");

  h.finishRun();
  const after = await get(h, h.owner.bot.id, "owner");
  expect(after.status).toBe(200);
  const done = (await after.json()) as {
    running: boolean;
    messages: { role: string; text: string }[];
  };
  expect(done.running).toBe(false);
  const texts = done.messages.map((m) => m.text);
  expect(texts).toContain("please answer");
  expect(texts).toContain("Here is the reply.");
});

test("a member's send to a shared bot is allowed; to a foreign bot it is refused", async () => {
  const h = await setup();
  const shared = await post(
    h,
    JSON.stringify({ botId: h.sharedBotId, text: "hello family" }),
    { token: "member", origin: h.origin, widget: true },
  );
  expect(shared.status).toBe(200);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.userId).toBe(h.member.user.id);
  // The same member, the owner's personal bot: refused before anything is sent.
  const foreign = await post(
    h,
    JSON.stringify({ botId: h.owner.bot.id, text: "sneaky" }),
    { token: "member", origin: h.origin, widget: true },
  );
  expect(foreign.status).toBe(404);
  expect(h.sent).toHaveLength(1);
});

test("Bearer auth succeeds without Origin, cookie, or X-Boky-Widget, enforces isolation, and never falls back to cookie", async () => {
  const h = await setup();
  const bearerGet = (botId: string, authorization: string, cookie?: string) =>
    fetch(`${h.url}?botId=${encodeURIComponent(botId)}`, {
      headers: {
        authorization,
        ...(cookie ? { cookie } : {}),
      },
    });
  const bearerPost = (
    body: string,
    authorization: string,
    extra: Record<string, string> = {},
  ) =>
    fetch(h.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization,
        ...extra,
      },
      body,
    });

  // Valid Bearer GET & POST work with no Origin, Cookie, or X-Boky-Widget.
  const initialGet = await bearerGet(h.owner.bot.id, "Bearer owner");
  expect(initialGet.status).toBe(200);

  const sentRes = await bearerPost(
    JSON.stringify({ botId: h.owner.bot.id, text: "hello from widget" }),
    "Bearer owner",
  );
  expect(sentRes.status).toBe(200);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.userId).toBe(h.owner.user.id);

  const afterGet = await bearerGet(h.owner.bot.id, "Bearer owner");
  expect(afterGet.status).toBe(200);
  expect(
    ((await afterGet.json()) as { messages: { text: string }[] }).messages.map(
      (m) => m.text,
    ),
  ).toContain("hello from widget");

  // Cross-user isolation with Bearer auth: member sees shared bot, never owner's personal bot.
  expect((await bearerGet(h.sharedBotId, "Bearer member")).status).toBe(200);
  expect((await bearerGet(h.owner.bot.id, "Bearer member")).status).toBe(404);
  expect(
    (
      await bearerPost(
        JSON.stringify({ botId: h.owner.bot.id, text: "cross-user" }),
        "Bearer member",
      )
    ).status,
  ).toBe(404);
  expect(h.sent).toHaveLength(1);

  // Invalid or empty Bearer alongside valid cookie + valid Origin + X-Boky-Widget MUST return 401.
  for (const badAuth of ["Bearer bogus", "Bearer", "Bearer   "]) {
    expect(
      (await bearerGet(h.owner.bot.id, badAuth, "boky_session=owner")).status,
    ).toBe(401);
    expect(
      (
        await bearerPost(
          JSON.stringify({ botId: h.owner.bot.id, text: "bypass" }),
          badAuth,
          {
            cookie: "boky_session=owner",
            origin: h.origin,
            "x-boky-widget": "1",
          },
        )
      ).status,
    ).toBe(401);
  }
  expect(h.sent).toHaveLength(1);
});
