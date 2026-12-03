/**
 * Abuse cases for DA-05, a bot served as an OpenAI-compatible model through the LLM proxy
 * (H-18). TASKS.md rule 6.
 *
 * The attacker: a program on a device that holds a proxy token. What must hold: it can only
 * call bots its own user may see, addresses them only by id (never another user's bot), and
 * its run is metered and capped like a provider call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createLlmProxy,
  dayOf,
  type HubServer,
  silentLogger,
  usageRepo,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, startTestHub } from "@bokybot/hub/testing";
import { mintProxyToken } from "@bokybot/node";
import {
  type BotId,
  type DeviceId,
  exportPublicKey,
  generateSigningKeyPair,
  newId,
  type UserId,
} from "@bokybot/protocol";

const HUB_KEY_ID = `sha256:${"a".repeat(64)}`;
const hubs: HubServer[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

async function setup() {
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
  const calls: { userId: UserId; botId: string; text: string }[] = [];
  const proxy = createLlmProxy({
    storage,
    usage,
    resolve: () => null,
    hubKeyId: HUB_KEY_ID,
    isOwner: (u) => u === alice.user.id,
    bots: {
      list: (userId) =>
        storage.bots
          .listVisible(userId)
          .map((b) => ({ id: b.id, name: b.name })),
      run: async (userId, botId, text) => {
        calls.push({ userId, botId, text });
        const bot = storage.bots.getVisible(userId, botId as BotId);
        if (!bot) return { status: "not_found" };
        return {
          status: "ok",
          content: `${bot.name}: ${text}`,
          inputTokens: 11,
          outputTokens: 5,
        };
      },
    },
    logger: silentLogger,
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
      body: JSON.stringify(body),
    });
  const models = (token: string) =>
    fetch(`${hub.url}/api/llm/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
  return {
    storage,
    alice,
    bob,
    aliceDev,
    bobDev,
    usage,
    calls,
    tokenFor,
    post,
    models,
  };
}

const chat = (model: string, extra: object = {}) => ({
  model,
  messages: [{ role: "user", content: "hello" }],
  ...extra,
});

describe("DA-05: a served bot is a model to the user's own devices only", () => {
  test("/models lists the user's own bots, and no one else's", async () => {
    const h = await setup();
    const mine = await h.models(await h.tokenFor(h.aliceDev));
    const data = (await mine.json()) as {
      data: { id: string; name?: string }[];
    };
    const bot = data.data.find((m) => m.id === `bot/${h.alice.bot.id}`);
    expect(bot?.name).toBe(h.alice.bot.name);

    const theirs = await h.models(await h.tokenFor(h.bobDev));
    const other = (await theirs.json()) as { data: { id: string }[] };
    // Bob sees his own bot, never Alice's.
    expect(other.data.map((m) => m.id)).not.toContain(`bot/${h.alice.bot.id}`);
    expect(other.data.map((m) => m.id)).toContain(`bot/${h.bob.bot.id}`);
  });

  test("a device calls its user's bot and gets the final answer", async () => {
    const h = await setup();
    const res = await h.post(
      await h.tokenFor(h.aliceDev),
      chat(`bot/${h.alice.bot.id}`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      choices: { message: { content: string } }[];
    };
    expect(body.choices[0]?.message.content).toBe(`${h.alice.bot.name}: hello`);
    expect(h.calls[0]?.userId).toBe(h.alice.user.id);
  });

  test("another user's private bot is not found, whoever asks", async () => {
    const h = await setup();
    const res = await h.post(
      await h.tokenFor(h.bobDev),
      chat(`bot/${h.alice.bot.id}`),
    );
    expect(res.status).toBe(404);
    expect(h.calls[0]?.userId).toBe(h.bob.user.id);
  });

  test("a shared bot is callable by a member", async () => {
    const h = await setup();
    h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
      visibility: "shared",
      sharedWith: [h.bob.user.id],
    });
    const res = await h.post(
      await h.tokenFor(h.bobDev),
      chat(`bot/${h.alice.bot.id}`),
    );
    expect(res.status).toBe(200);
  });

  test("streaming returns the answer as one chunk and DONE", async () => {
    const h = await setup();
    const res = await h.post(
      await h.tokenFor(h.aliceDev),
      chat(`bot/${h.alice.bot.id}`, { stream: true }),
    );
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("hello");
    expect(text).toContain("[DONE]");
  });

  test("a request without a user message is refused", async () => {
    const h = await setup();
    const res = await h.post(await h.tokenFor(h.aliceDev), {
      model: `bot/${h.alice.bot.id}`,
      messages: [{ role: "assistant", content: "hi" }],
    });
    expect(res.status).toBe(400);
  });

  test("a spent budget refuses a served bot, like a provider model", async () => {
    const h = await setup();
    h.usage.setBudget(h.alice.user.id, 10);
    h.usage.add(
      h.alice.user.id,
      h.aliceDev.device.id,
      dayOf(Date.now()),
      20,
      0,
    );
    const res = await h.post(
      await h.tokenFor(h.aliceDev),
      chat(`bot/${h.alice.bot.id}`),
    );
    expect(res.status).toBe(429);
    expect(h.calls).toEqual([]);
  });
});
