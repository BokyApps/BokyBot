/**
 * External Bot Bridge, the service on its own: the owner's RPCs (scoped to the caller),
 * token hashing / rotation / revocation, the disabled-app refusal, bot resolution inside
 * the allowlist, the dedicated thread (made once, reused, marked with `externalApp`), and
 * the outbound path — thread message, outbox row, signed webhook, SSRF refusal — through
 * the bot tools themselves. The inbound HTTP/MCP paths run in `bridge.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  ClientToHub,
  ErrorCode,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import type { ClientConnection } from "../connection.ts";
import { createLogger, scrubCredentials } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import {
  BRIDGE_MAX_STREAMS_PER_APP,
  BridgeError,
  createBridgeService,
} from "./service.ts";
import { bridgeStore } from "./store.ts";
import { hashToken } from "./tokens.ts";
import { bridgeTools } from "./tools.ts";
import { createWebhookSender } from "./webhook.ts";

type BridgeMethod = Extract<keyof typeof ClientToHub, `bridge.${string}`>;

interface Delivery {
  url: string;
  headers: Record<string, string>;
  body: string;
  addresses: readonly string[];
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let now = T0 + 5_000_000;

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "bridge-svc-"));
  dirs.push(dataDir);
  const storage: Storage = memoryStorage(() => now);
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({ storage, logger, now: () => now });
  const vault = openVault({
    db: storage.db,
    dataDir,
    key: {
      secretFile: join(dataDir, "vault.key"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => now,
  });
  const mkBot = (userId: UserId, name: string): Bot =>
    storage.bots.create(userId, {
      id: newId("bot"),
      name,
      avatar: "preset:boss",
      instructions: "Be brief.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
  const alfred = mkBot(alice.user.id, "Alfred");
  const chuck = mkBot(alice.user.id, "Chuck");
  const bobBot = mkBot(bob.user.id, "Robert");

  const deliveries: Delivery[] = [];
  let answerStatus = 200;
  const lookups = new Map<string, string[]>([
    ["hooks.example.com", ["93.184.216.34"]],
    ["lan.example.com", ["192.168.1.20"]],
    ["meta.example.com", ["169.254.169.254"]],
  ]);
  const webhook = createWebhookSender({
    now: () => now,
    lookup: async (host) => lookups.get(host) ?? [],
    fetch: async (url, init, addresses) => {
      const body = new TextDecoder().decode(init.body as Uint8Array);
      deliveries.push({
        url,
        headers: { ...(init.headers as Record<string, string>) },
        body,
        addresses,
      });
      return new Response("ignored body", { status: answerStatus });
    },
  });
  const bridge = createBridgeService({
    storage,
    stream,
    vault,
    logger,
    now: () => now,
    webhook,
  });

  const rpc = (userId: UserId) => {
    const conn = {
      identity: { role: "client", userId },
    } as unknown as ClientConnection;
    return async <M extends BridgeMethod>(
      method: M,
      params: z.input<(typeof ClientToHub)[M]["params"]>,
    ): Promise<z.infer<(typeof ClientToHub)[M]["result"]>> => {
      const fn = bridge.handler.client?.methods?.[method] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => unknown;
      const result = await fn(conn, ClientToHub[method].params.parse(params));
      return ClientToHub[method].result.parse(result) as z.infer<
        (typeof ClientToHub)[M]["result"]
      >;
    };
  };

  const tools = bridgeTools(bridge);
  const tool = (name: string) => {
    const t = tools.find((x) => x.def.spec.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  const ctx = (bot: Bot, userId: UserId = bot.userId): HubToolContext =>
    ({
      userId,
      bot,
      tainted: false,
      signal: new AbortController().signal,
    }) as HubToolContext;

  return {
    storage,
    bridge,
    alice,
    bob,
    alfred,
    chuck,
    bobBot,
    deliveries,
    setAnswer: (s: number) => {
      answerStatus = s;
    },
    rpc,
    tool,
    ctx,
  };
}

const auth = (token: string) => `Bearer ${token}`;

async function rpcError(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RpcError) return e.code;
    throw e;
  }
  throw new Error("expected an RpcError");
}

beforeEach(() => {
  now = T0 + 5_000_000;
});

describe("owner RPCs", () => {
  test("create returns the token once, stores only its SHA-256, and links only the owner's bots", async () => {
    const h = setup();
    const created = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
      webhookUrl: "https://hooks.example.com/boky",
      generateWebhookSecret: true,
    });
    expect(created.token).toMatch(/^boky_ext_[A-Za-z0-9_-]{43}$/);
    expect(created.webhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.app).toMatchObject({
      name: "Hermes",
      slug: "hermes",
      enabled: true,
      botIds: [h.alfred.id],
      webhookUrl: "https://hooks.example.com/boky",
      hasWebhookSecret: true,
      allowPrivateWebhook: false,
      pendingOutboxCount: 0,
      lastSeenAt: null,
    });
    expect(created.token.startsWith(created.app.tokenPrefix)).toBe(true);
    const row = h.storage.db
      .query<{ token_hash: string; webhook_secret_enc: string }, []>(
        "SELECT token_hash, webhook_secret_enc FROM external_apps",
      )
      .get();
    expect(row?.token_hash).toBe(
      createHash("sha256").update(created.token).digest("hex"),
    );
    expect(row?.token_hash).toBe(hashToken(created.token));
    // Neither the token nor the secret is in any column in the clear.
    const dump = JSON.stringify(
      h.storage.db.query("SELECT * FROM external_apps").all(),
    );
    expect(dump).not.toContain(created.token);
    expect(dump).not.toContain(created.webhookSecret as string);
    expect(row?.webhook_secret_enc.startsWith("vlt_")).toBe(true);

    // Another user's bot can't be linked, on create or update.
    expect(
      await rpcError(
        h.rpc(h.alice.user.id)("bridge.create", {
          name: "Sneaky",
          botIds: [h.bobBot.id],
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    expect(
      await rpcError(
        h.rpc(h.alice.user.id)("bridge.update", {
          id: created.app.id,
          botIds: [h.alfred.id, h.bobBot.id],
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    // Slugs are unique per user, and derived ones get a suffix.
    const second = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [],
    });
    expect(second.app.slug).toBe("hermes-2");
    expect(
      await rpcError(
        h.rpc(h.alice.user.id)("bridge.create", {
          name: "Other",
          slug: "hermes",
          botIds: [],
        }),
      ),
    ).toBe(ErrorCode.Conflict);
  });

  test("every RPC is scoped to the caller: another user's app is NotFound and untouched", async () => {
    const h = setup();
    const { app } = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const bob = h.rpc(h.bob.user.id);
    expect((await bob("bridge.list", {})).apps).toEqual([]);
    for (const call of [
      () => bob("bridge.update", { id: app.id, name: "Mine" }),
      () => bob("bridge.rotateToken", { id: app.id }),
      () => bob("bridge.rotateWebhookSecret", { id: app.id }),
      () => bob("bridge.delete", { id: app.id }),
      () => bob("bridge.testWebhook", { id: app.id }),
    ]) {
      expect(await rpcError(call())).toBe(ErrorCode.NotFound);
    }
    const [still] = (await h.rpc(h.alice.user.id)("bridge.list", {})).apps;
    expect(still?.name).toBe("Hermes");
    expect(h.deliveries).toHaveLength(0);
  });

  test("rotation revokes the old token, deletion revokes the new one, and a disabled app is refused", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { app, token } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const first = h.bridge.authenticate(auth(token));
    expect(first.ok).toBe(true);
    expect(h.bridge.authenticate(undefined)).toMatchObject({ ok: false });
    expect(h.bridge.authenticate("Bearer nope")).toMatchObject({ ok: false });
    expect(
      h.bridge.authenticate(`Bearer boky_ext_${"A".repeat(43)}`),
    ).toMatchObject({ ok: false });

    // last_seen_at is recorded.
    expect((await alice("bridge.list", {})).apps[0]?.lastSeenAt).toBe(now);

    const rotated = await alice("bridge.rotateToken", { id: app.id });
    expect(rotated.token).not.toBe(token);
    const old = h.bridge.authenticate(auth(token));
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.error.status).toBe(401);
    expect(h.bridge.authenticate(auth(rotated.token)).ok).toBe(true);

    await alice("bridge.update", { id: app.id, enabled: false });
    const disabled = h.bridge.authenticate(auth(rotated.token));
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.error.status).toBe(403);
    await alice("bridge.update", { id: app.id, enabled: true });
    expect(h.bridge.authenticate(auth(rotated.token)).ok).toBe(true);

    expect(await alice("bridge.delete", { id: app.id })).toEqual({ ok: true });
    const gone = h.bridge.authenticate(auth(rotated.token));
    expect(gone.ok).toBe(false);
    if (!gone.ok) expect(gone.error.status).toBe(401);
  });

  test("rotating the webhook secret replaces the sealed one", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { app, webhookSecret } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
      webhookUrl: "https://hooks.example.com/boky",
      generateWebhookSecret: true,
    });
    const rotated = await alice("bridge.rotateWebhookSecret", { id: app.id });
    expect(rotated.webhookSecret).not.toBe(webhookSecret);
    expect(rotated.app.hasWebhookSecret).toBe(true);
    const test = await alice("bridge.testWebhook", { id: app.id });
    expect(test.ok).toBe(true);
    const ping = h.deliveries.at(-1);
    expect(ping?.headers["x-bokybot-event"]).toBe("ping");
    const ts = ping?.headers["x-bokybot-timestamp"];
    expect(ping?.headers["x-bokybot-signature"]).toBe(
      `sha256=${createHmac("sha256", rotated.webhookSecret).update(`${ts}.${ping?.body}`).digest("hex")}`,
    );
  });
});

describe("allowlist and dedicated thread", () => {
  test("a bot resolves by id or case-insensitive name only inside the allowlist", async () => {
    const h = setup();
    const { token } = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const authed = h.bridge.authenticate(auth(token));
    if (!authed.ok) throw new Error("auth failed");
    const app = authed.app;
    expect(h.bridge.resolveBot(app, h.alfred.id)?.id).toBe(h.alfred.id);
    expect(h.bridge.resolveBot(app, "alfred")?.id).toBe(h.alfred.id);
    expect(h.bridge.resolveBot(app, "ALFRED")?.id).toBe(h.alfred.id);
    expect(h.bridge.resolveBot(app, "Chuck")).toBeNull();
    expect(h.bridge.resolveBot(app, h.chuck.id)).toBeNull();
    expect(h.bridge.resolveBot(app, h.bobBot.id)).toBeNull();
    expect(h.bridge.resolveBot(app, "Alf")).toBeNull();
    expect(h.bridge.listBots(app).map((b) => b.name)).toEqual(["Alfred"]);
  });

  test("outbound: the thread is made once, reused, and carries externalApp; the message lands in thread and outbox", async () => {
    const h = setup();
    const { app } = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const send = h.tool("external_app_send");
    const first = await send.run(
      { app: "hermes", text: "Hello Hermes", metadata: { n: 1 } },
      h.ctx(h.alfred),
    );
    expect(first.status).toBe("ok");
    const one = JSON.parse(first.output);
    expect(one).toMatchObject({ delivered: false, mode: "inbox", seq: 1 });
    const second = await send.run(
      { app: "Hermes", text: "Again" },
      h.ctx(h.alfred),
    );
    const two = JSON.parse(second.output);
    expect(two.conversationId).toBe(one.conversationId);
    expect(two.seq).toBe(2);

    const conversation = h.storage.conversations.get(
      h.alice.user.id,
      one.conversationId,
    );
    expect(conversation).toMatchObject({
      botId: h.alfred.id,
      title: "Hermes",
      kind: "topic",
      externalApp: { id: app.id, name: "Hermes", slug: "hermes" },
    });
    expect(conversation?.expiryDays ?? null).toBeNull();
    const listed = h.storage.conversations
      .list(h.alice.user.id)
      .find((c) => c.id === one.conversationId);
    expect(listed?.externalApp?.id).toBe(app.id);
    // Only one thread for (app, bot).
    expect(
      h.storage.conversations
        .list(h.alice.user.id)
        .filter((c) => c.externalApp !== undefined),
    ).toHaveLength(1);

    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      one.conversationId,
    );
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["assistant", "Hello Hermes"],
      ["assistant", "Again"],
    ]);
    const authed = h.bridge.authenticate(
      auth(
        (await h.rpc(h.alice.user.id)("bridge.rotateToken", { id: app.id }))
          .token,
      ),
    );
    if (!authed.ok) throw new Error("auth failed");
    const inbox = h.bridge.inbox(authed.app, {
      since: 0,
      limit: 50,
      unackedOnly: true,
    });
    expect(inbox.map((i) => [i.direction, i.text, i.metadata])).toEqual([
      ["outbound", "Hello Hermes", { n: 1 }],
      ["outbound", "Again", null],
    ]);
    expect(inbox[0]?.bot).toEqual({ id: h.alfred.id, name: "Alfred" });
    expect(h.bridge.ack(authed.app, { upToSeq: 1 })).toBe(1);
    expect(
      h.bridge
        .inbox(authed.app, { since: 0, limit: 50, unackedOnly: true })
        .map((i) => i.seq),
    ).toEqual([2]);
    expect(h.bridge.ack(authed.app, { ids: [inbox[1]?.id] })).toBe(1);
    expect(
      h.bridge.inbox(authed.app, { since: 0, limit: 50, unackedOnly: true }),
    ).toEqual([]);
  });

  test("outbound is fail-closed: Chuck (not on the allowlist), another user's bot, a disabled app", async () => {
    const h = setup();
    const { app } = await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const send = h.tool("external_app_send");
    const list = h.tool("external_apps_list");
    // Offered only to an allow-listed bot of the run user's own.
    expect(send.offeredTo?.(h.alice.user.id, h.alfred)).toBe(true);
    expect(send.offeredTo?.(h.alice.user.id, h.chuck)).toBe(false);
    expect(send.offeredTo?.(h.bob.user.id, h.alfred)).toBe(false);
    expect(send.offeredTo?.(h.bob.user.id, h.bobBot)).toBe(false);

    const denied = await send.run(
      { app: "hermes", text: "hi" },
      h.ctx(h.chuck),
    );
    expect(denied.status).toBe("error");
    expect(denied.error?.code).toBe("not_found");
    const foreign = await send.run(
      { app: "hermes", text: "hi" },
      h.ctx(h.alfred, h.bob.user.id),
    );
    expect(foreign.status).toBe("error");
    expect(
      JSON.parse((await list.run({}, h.ctx(h.alfred))).output).apps,
    ).toEqual([
      { id: app.id, name: "Hermes", slug: "hermes", hasWebhook: false },
    ]);
    expect(
      JSON.parse((await list.run({}, h.ctx(h.chuck))).output).apps,
    ).toEqual([]);

    await h.rpc(h.alice.user.id)("bridge.update", {
      id: app.id,
      enabled: false,
    });
    expect(send.offeredTo?.(h.alice.user.id, h.alfred)).toBe(false);
    const off = await send.run({ app: "hermes", text: "hi" }, h.ctx(h.alfred));
    expect(off.status).toBe("error");
    expect(
      h.storage.db.query("SELECT COUNT(*) AS n FROM external_app_outbox").get(),
    ).toEqual({ n: 0 });
  });

  test("the prompt names connected apps, and the dedicated thread says who is talking", async () => {
    const h = setup();
    await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const out = JSON.parse(
      (
        await h
          .tool("external_app_send")
          .run({ app: "hermes", text: "hi" }, h.ctx(h.alfred))
      ).output,
    );
    const elsewhere = h.bridge.promptContext(
      h.alice.user.id,
      h.alfred,
      h.alice.conversation.id,
    );
    expect(elsewhere).toContain("external_app_send");
    expect(elsewhere).toContain("slug: hermes");
    expect(elsewhere).not.toContain("dedicated thread");
    expect(
      h.bridge.promptContext(h.alice.user.id, h.alfred, out.conversationId),
    ).toContain("dedicated thread");
    expect(
      h.bridge.promptContext(h.alice.user.id, h.chuck, h.alice.conversation.id),
    ).toBe("");
  });
});

describe("webhook delivery", () => {
  test("a signed bot.message reaches the webhook with the documented headers", async () => {
    const h = setup();
    const { app, webhookSecret } = await h.rpc(h.alice.user.id)(
      "bridge.create",
      {
        name: "Hermes",
        botIds: [h.alfred.id],
        webhookUrl: "https://hooks.example.com/boky",
        generateWebhookSecret: true,
      },
    );
    const result = JSON.parse(
      (
        await h
          .tool("external_app_send")
          .run({ app: app.id, text: "Ping from Alfred" }, h.ctx(h.alfred))
      ).output,
    );
    expect(result).toMatchObject({
      delivered: true,
      mode: "webhook",
      webhookStatus: 200,
    });
    const [d] = h.deliveries;
    if (!d) throw new Error("no delivery");
    expect(d.url).toBe("https://hooks.example.com/boky");
    expect(d.addresses).toEqual(["93.184.216.34"]);
    expect(d.headers["content-type"]).toBe("application/json");
    expect(d.headers["x-bokybot-event"]).toBe("bot.message");
    expect(d.headers["x-bokybot-delivery"]).toBe(result.deliveryId);
    const ts = d.headers["x-bokybot-timestamp"];
    expect(ts).toBe(String(Math.floor(now / 1000)));
    expect(d.headers["x-bokybot-signature"]).toBe(
      `sha256=${createHmac("sha256", webhookSecret as string)
        .update(`${ts}.${d.body}`)
        .digest("hex")}`,
    );
    const payload = JSON.parse(d.body);
    expect(payload).toMatchObject({
      event: "bot.message",
      deliveryId: result.deliveryId,
      app: { id: app.id, slug: "hermes" },
      item: {
        direction: "outbound",
        text: "Ping from Alfred",
        bot: { id: h.alfred.id, name: "Alfred" },
      },
    });
    const row = h.storage.db
      .query<{ delivered_at: number | null; delivery_attempts: number }, []>(
        "SELECT delivered_at, delivery_attempts FROM external_app_outbox",
      )
      .get();
    expect(row?.delivered_at).toBe(now);
  });

  test("no secret: no signature header; a failing receiver is reported and the item stays in the inbox", async () => {
    const h = setup();
    await h.rpc(h.alice.user.id)("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
      webhookUrl: "https://hooks.example.com/boky",
    });
    h.setAnswer(500);
    const result = JSON.parse(
      (
        await h
          .tool("external_app_send")
          .run({ app: "hermes", text: "hi" }, h.ctx(h.alfred))
      ).output,
    );
    expect(result).toMatchObject({
      delivered: false,
      mode: "webhook",
      webhookStatus: 500,
    });
    expect(result.error).toContain("500");
    expect(h.deliveries[0]?.headers["x-bokybot-signature"]).toBeUndefined();
    const row = h.storage.db
      .query<{ delivered_at: number | null; acked_at: number | null }, []>(
        "SELECT delivered_at, acked_at FROM external_app_outbox",
      )
      .get();
    expect(row).toEqual({ delivered_at: null, acked_at: null });
  });

  test("SSRF: a private host is refused unless the owner allowed it; metadata addresses never", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { app } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
      webhookUrl: "http://lan.example.com:8080/hook",
    });
    const send = () =>
      h
        .tool("external_app_send")
        .run({ app: "hermes", text: "hi" }, h.ctx(h.alfred))
        .then((r) => JSON.parse(r.output));
    const refused = await send();
    expect(refused.delivered).toBe(false);
    expect(refused.error).toContain("private");
    expect(h.deliveries).toHaveLength(0);

    await alice("bridge.update", { id: app.id, allowPrivateWebhook: true });
    expect((await send()).delivered).toBe(true);
    expect(h.deliveries.at(-1)?.addresses).toEqual(["192.168.1.20"]);

    await alice("bridge.update", {
      id: app.id,
      webhookUrl: "http://meta.example.com/latest",
    });
    const meta = await send();
    expect(meta.delivered).toBe(false);
    expect(h.deliveries).toHaveLength(1);
    // And straight IP literals, too.
    await alice("bridge.update", {
      id: app.id,
      allowPrivateWebhook: false,
      webhookUrl: "http://127.0.0.1:9/hook",
    });
    expect((await send()).delivered).toBe(false);
    expect(h.deliveries).toHaveLength(1);
    const test = await alice("bridge.testWebhook", { id: app.id });
    expect(test.ok).toBe(false);
  });

  test("the protocol refuses a webhook URL that isn't http(s) or carries credentials", () => {
    for (const webhookUrl of [
      "ftp://hooks.example.com/x",
      "file:///etc/passwd",
      "https://user:pw@hooks.example.com/x",
      "javascript:alert(1)",
    ]) {
      expect(
        ClientToHub["bridge.create"].params.safeParse({
          name: "X",
          botIds: [],
          webhookUrl,
        }).success,
      ).toBe(false);
    }
  });
});

/** The BridgeError `fn` throws (its status and code), or a failure. */
function bridgeErrorOf(fn: () => unknown): { status: number; code: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof BridgeError) return { status: e.status, code: e.code };
    throw e;
  }
  throw new Error("expected a BridgeError");
}

describe("security review hardening", () => {
  test("B4: rotating, disabling, deleting or changing the allowlist revokes what an authenticated app holds", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { app, token } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id, h.chuck.id],
    });
    const authed = () => {
      const a = h.bridge.authenticate(auth(token));
      if (!a.ok) throw new Error("not authenticated");
      return a.app;
    };

    // A token rotated while a request is in flight fails that request's next step.
    const before = authed();
    const signal = h.bridge.revocationSignal(before);
    let closed = 0;
    h.bridge.subscribe(before, { push() {}, close: () => closed++ });
    const rotated = await alice("bridge.rotateToken", { id: app.id });
    expect(signal.aborted).toBe(true);
    expect(closed).toBe(1);
    expect(bridgeErrorOf(() => h.bridge.listBots(before))).toEqual({
      status: 401,
      code: "revoked",
    });
    expect(
      bridgeErrorOf(() =>
        h.bridge.inbox(before, { since: 0, limit: 10, unackedOnly: true }),
      ).code,
    ).toBe("revoked");
    expect(bridgeErrorOf(() => h.bridge.ack(before, { upToSeq: 1 })).code).toBe(
      "revoked",
    );
    expect(
      bridgeErrorOf(() => h.bridge.resolveBot(before, "alfred")).code,
    ).toBe("revoked");
    expect(h.bridge.revocationSignal(before).aborted).toBe(true);

    // An allowlist change revokes too, even with the same token.
    const fresh = h.bridge.authenticate(auth(rotated.token));
    if (!fresh.ok) throw new Error("rotated token refused");
    expect(h.bridge.listBots(fresh.app).map((b) => b.name)).toEqual([
      "Alfred",
      "Chuck",
    ]);
    await alice("bridge.update", { id: app.id, botIds: [h.chuck.id] });
    expect(bridgeErrorOf(() => h.bridge.listBots(fresh.app)).code).toBe(
      "revoked",
    );
    // ...and the next request sees the new list only.
    const after = h.bridge.authenticate(auth(rotated.token));
    if (!after.ok) throw new Error("token refused after allowlist change");
    expect(h.bridge.listBots(after.app).map((b) => b.name)).toEqual(["Chuck"]);
    expect(h.bridge.resolveBot(after.app, "alfred")).toBeNull();

    // A rename is not a revocation; disabling is.
    await alice("bridge.update", { id: app.id, name: "Hermes 2" });
    expect(h.bridge.listBots(after.app)).toHaveLength(1);
    await alice("bridge.update", { id: app.id, enabled: false });
    expect(bridgeErrorOf(() => h.bridge.listBots(after.app)).code).toBe(
      "revoked",
    );
    await alice("bridge.update", { id: app.id, enabled: true });
    const live = h.bridge.authenticate(auth(rotated.token));
    if (!live.ok) throw new Error("re-enabled app refused");
    await alice("bridge.delete", { id: app.id });
    expect(bridgeErrorOf(() => h.bridge.listBots(live.app)).code).toBe(
      "revoked",
    );
  });

  test("B4: at most a few event streams per app", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { token } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const a = h.bridge.authenticate(auth(token));
    if (!a.ok) throw new Error("refused");
    const subs = Array.from({ length: BRIDGE_MAX_STREAMS_PER_APP }, () =>
      h.bridge.subscribe(a.app, { push() {}, close() {} }),
    );
    expect(
      bridgeErrorOf(() => h.bridge.subscribe(a.app, { push() {}, close() {} })),
    ).toEqual({ status: 429, code: "too_many_streams" });
    subs[0]?.();
    expect(() =>
      h.bridge.subscribe(a.app, { push() {}, close() {} }),
    ).not.toThrow();
  });

  test("B5: only the Hub's owner may allow a private webhook, and delivery re-checks it", async () => {
    const h = setup();
    const bob = h.rpc(h.bob.user.id);
    for (const attempt of [
      () =>
        bob("bridge.create", {
          name: "Lan",
          botIds: [h.bobBot.id],
          webhookUrl: "http://lan.example.com/hook",
          allowPrivateWebhook: true,
        }),
    ]) {
      try {
        await attempt();
        throw new Error("expected a refusal");
      } catch (e) {
        expect(e).toBeInstanceOf(RpcError);
        expect((e as RpcError).code).toBe(ErrorCode.InvalidParams);
        expect((e as RpcError).data).toMatchObject({ reason: "owner_only" });
      }
    }
    const { app } = await bob("bridge.create", {
      name: "Lan",
      botIds: [h.bobBot.id],
      webhookUrl: "http://lan.example.com/hook",
    });
    expect(
      await rpcError(
        bob("bridge.update", { id: app.id, allowPrivateWebhook: true }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    // `false` is always fine.
    await bob("bridge.update", { id: app.id, allowPrivateWebhook: false });

    // A row that says "private allowed" for a member (written before a demotion, say)
    // still never reaches a private address: delivery and the test ping re-check.
    h.storage.db
      .query("UPDATE external_apps SET allow_private_webhook = 1 WHERE id = ?")
      .run(app.id);
    const sent = JSON.parse(
      (
        await h
          .tool("external_app_send")
          .run({ app: "lan", text: "hi" }, h.ctx(h.bobBot))
      ).output,
    );
    expect(sent.delivered).toBe(false);
    expect(sent.error).toContain("private");
    expect((await bob("bridge.testWebhook", { id: app.id })).ok).toBe(false);
    expect(h.deliveries).toHaveLength(0);

    // The owner may; and a demoted owner loses it at the next delivery.
    const alice = h.rpc(h.alice.user.id);
    const own = await alice("bridge.create", {
      name: "Mine",
      botIds: [h.alfred.id],
      webhookUrl: "http://lan.example.com/hook",
      allowPrivateWebhook: true,
    });
    expect((await alice("bridge.testWebhook", { id: own.app.id })).ok).toBe(
      true,
    );
    expect(h.deliveries).toHaveLength(1);
    h.storage.users.update(h.alice.user.id, { role: "member" });
    expect((await alice("bridge.testWebhook", { id: own.app.id })).ok).toBe(
      false,
    );
    expect(h.deliveries).toHaveLength(1);
  });

  test("B8: bridge tokens are redacted, and outbound text and nested metadata are scrubbed", async () => {
    const leaked = `boky_ext_${"Ab1-_".repeat(9)}`;
    expect(scrubCredentials(`token=${leaked} ok`)).not.toContain(leaked);
    expect(scrubCredentials("boky_ext_short")).toBe("boky_ext_short");

    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    await alice("bridge.create", { name: "Hermes", botIds: [h.alfred.id] });
    const out = JSON.parse(
      (
        await h.tool("external_app_send").run(
          {
            app: "hermes",
            text: `use ${leaked} please`,
            metadata: { nested: { deep: [`key ${leaked}`] } },
          },
          h.ctx(h.alfred),
        )
      ).output,
    );
    const rows = h.storage.db
      .query<{ text: string; metadata_json: string | null }, []>(
        "SELECT text, metadata_json FROM external_app_outbox",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).not.toContain(leaked);
    expect(rows[0]?.metadata_json ?? "").not.toContain(leaked);
    expect(rows[0]?.metadata_json ?? "").toContain("deep");
    const thread = h.storage.messages.listByConversation(
      h.alice.user.id,
      out.conversationId,
      { limit: 10 },
    );
    expect(thread.map((m) => m.text).join("\n")).not.toContain(leaked);
  });

  test("a run's reply is queued once per app (database uniqueness on run_id)", () => {
    const h = setup();
    const store = bridgeStore(h.storage.db);
    const appId = newId("externalApp");
    const convId = newId("conversation");
    h.storage.conversations.create(h.alice.user.id, {
      id: convId,
      botId: h.alfred.id,
      title: "Hermes",
      createdAt: T0,
      updatedAt: T0,
    });
    store.insertApp(
      {
        id: appId,
        user_id: h.alice.user.id,
        name: "Hermes",
        slug: "hermes",
        token_hash: "f".repeat(64),
        token_prefix: "boky_ext_ffff",
        enabled: 1,
        webhook_url: null,
        webhook_secret_enc: null,
        allow_private_webhook: 0,
        created_at: T0,
        updated_at: T0,
        last_seen_at: null,
      },
      [h.alfred.id],
    );
    const runId = newId("run");
    const row = () => ({
      id: newId("externalBridgeMessage"),
      app_id: appId,
      bot_id: h.alfred.id,
      conversation_id: convId,
      message_id: null,
      run_id: runId,
      direction: "reply" as const,
      text: "done",
      metadata_json: null,
      created_at: T0,
    });
    expect(store.insertOutbox(row())).not.toBeNull();
    expect(store.insertOutbox(row())).toBeNull();
    expect(store.insertOutbox({ ...row(), run_id: null })).not.toBeNull();
  });

  test("renaming or deleting an app tells clients its threads changed", async () => {
    const h = setup();
    const alice = h.rpc(h.alice.user.id);
    const { app } = await alice("bridge.create", {
      name: "Hermes",
      botIds: [h.alfred.id],
    });
    const out = JSON.parse(
      (
        await h
          .tool("external_app_send")
          .run({ app: "hermes", text: "hi" }, h.ctx(h.alfred))
      ).output,
    );
    const updates = () =>
      h.storage.events
        .list(h.alice.user.id, { after: 0, limit: 500 })
        .filter(
          (e) =>
            e.type === "conversation.updated" &&
            (e.data as { conversation: { id: string } }).conversation.id ===
              out.conversationId,
        )
        .map(
          (e) =>
            (e.data as { conversation: { externalApp?: { name: string } } })
              .conversation.externalApp?.name ?? null,
        );
    const seen = updates().length;
    await alice("bridge.update", { id: app.id, name: "Hermes Two" });
    expect(updates().slice(seen)).toEqual(["Hermes Two"]);
    await alice("bridge.delete", { id: app.id });
    expect(updates().slice(seen)).toEqual(["Hermes Two", null]);
  });
});
