/**
 * RF-20 / SEC-G5: the pre-1.0 integrated red-team pass's own probes, against the assembled
 * Hub at `6c583182`. The record is `docs/security/redteam/SEC-G5.md`.
 *
 * Each probe is a cross-feature chain an attacker would try, asserted on its observable
 * consequence (a refusal code, a node that heard nothing, an absent string, a card that
 * was or wasn't asked), and each has a falsifier so the refusal is the rule and not the
 * harness:
 *
 * - **G5-H1 (fixed here)**: a sharee's run drove the device owner's desktop box through the
 *   `desktop` tool itself (screenshot, click, type, start…). RD-04's router rule covered
 *   only `browser` `desktop: true`, so the call reached the owner's node and only the
 *   owner's approval prompt stood in the way. Now every `desktop` action is the owner's.
 * - **Box → vault**: an approved sign-in lets the same run fill the MFA code without a
 *   second card only while the run is untainted *and* in the same place (the box or the
 *   node's own browser); a page read in between (`Tainted<T>`) or a different place asks.
 * - **`/api/widget/chat`** (AA-09, the newest HTTP surface): the CSRF proofs against
 *   `Origin: null`, a sibling subdomain (same site, so `SameSite=Strict` sends the cookie),
 *   a path-carrying or userinfo-carrying Origin and a forwarded-host spoof; a body over the
 *   byte cap refused before it is parsed; control and bidi characters cleaned before the
 *   send; the loop's own refusal text and an internal error's text never in the answer;
 *   a member's widget read of a shared bot never shows the owner's transcript.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  createEventStream,
  createLogger,
  createNodeService,
  createQuarantine,
  createVaultItems,
  createVaultLogins,
  type NodeIdentity,
  type NodeService,
  openVault,
  type SendParams,
  startHub,
  type ToolCallRequest,
  type ToolResult,
  ToolRouteError,
  VAULT_FILL_TOTP_TOOL,
  VAULT_SIGN_IN_TOOL,
  widgetChatRoutes,
} from "@bokybot/hub";
import {
  captureLogs,
  memoryStorage,
  seedTenant,
  startTestHub,
  staticAuthenticator,
  T0,
  testConfig,
} from "@bokybot/hub/testing";
import { browserTool, desktopTool } from "@bokybot/node/tools";
import {
  type BotId,
  DeviceId,
  type DeviceInfo,
  ErrorCode,
  newId,
  RpcError,
  type Run,
  type RunId,
  type ToolCallId,
  UserId,
  type VaultItem,
} from "@bokybot/protocol";
import { FakeNode } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

// ---------------------------------------------------------------------------------------
// G5-H1: the desktop box is the device owner's, for every `desktop` action too
// ---------------------------------------------------------------------------------------

const ALICE = UserId.parse("usr_g5alice00000");
const BOB = UserId.parse("usr_g5bob0000000");
/** Alice's PC, shared with Bob: Bob may use its tools, but its desktop box is Alice's. */
const A_PC = DeviceId.parse("dev_g5alicepc000");
const NODE_TOKEN = "g5-alice-pc-node-token";
const BOT = "bot_g5redteam0001" as BotId;

const INFO: DeviceInfo = {
  os: "linux",
  osVersion: "Debian 13",
  arch: "x64",
  hostname: "alice-pc",
  username: "alice",
  homeDir: "/home/alice",
  shells: ["bash"],
  tools: [],
  nodeVersion: "0.0.0",
};

async function sharedPc(): Promise<{ nodes: NodeService; node: FakeNode }> {
  const storage = memoryStorage(() => Date.now());
  const t0 = Date.now();
  for (const [id, name] of [
    [ALICE, "Alice"],
    [BOB, "Bob"],
  ] as const) {
    storage.users.create({
      id,
      displayName: name,
      role: "member",
      createdAt: t0,
    });
  }
  storage.devices.create(ALICE, {
    kind: "desktop",
    status: "offline",
    id: A_PC,
    name: "Alice PC",
    sharedWith: [BOB],
    createdAt: t0,
  });
  const { logger } = captureLogs();
  const nodes = createNodeService({
    devices: storage.devices,
    events: { publish: () => {} },
    logger,
  });
  const identity: NodeIdentity = {
    role: "node",
    userId: ALICE,
    deviceId: A_PC,
    deviceName: "alice-pc",
  };
  const server = await startTestHub(
    {},
    {
      authenticator: staticAuthenticator({ [NODE_TOKEN]: identity }),
      handler: nodes.handler,
      logger,
    },
  );
  // The node validates with the real specs, so every action below is a valid call.
  const node = await FakeNode.connect({
    url: `ws://127.0.0.1:${server.port}/ws/node`,
    token: NODE_TOKEN,
    device: INFO,
    tools: ["browser", "desktop"],
    toolDefs: [browserTool, desktopTool],
    fixtures: {
      browser: () => "the page",
      desktop: () => "the box",
    },
  });
  cleanups.push(async () => {
    nodes.close();
    await node.disconnect();
    await server.stop();
    storage.close();
  });
  return { nodes, node };
}

async function routeRefusal(p: Promise<unknown>): Promise<ToolRouteError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolRouteError) return e;
    throw e;
  }
  throw new Error("the call was not refused");
}

/** One valid `desktop` call per action: what a steered sharee run would send. */
const DESKTOP_CALLS: Record<string, Record<string, unknown>> = {
  status: { action: "status" },
  start: { action: "start" },
  open: { action: "open" },
  ask_person: { action: "ask_person", reason: "card details" },
  screenshot: { action: "screenshot" },
  click: { action: "click", x: 10, y: 10 },
  type: { action: "type", text: "4111 1111 1111 1111" },
  key: { action: "key", key: "Return" },
  scroll: { action: "scroll", direction: "down", amount: 3 },
};

const desktopCall = (userId: UserId, args: Record<string, unknown>) => ({
  userId,
  tool: "desktop",
  risk: "exec" as const,
  allowedDevices: "all" as const,
  deviceId: A_PC,
  botId: BOT,
  args,
});

describe("G5-H1: a sharee never drives the owner's desktop box, by any tool", () => {
  test("every desktop action from a sharee's run is refused by the Hub, and the owner's node never hears of it", async () => {
    const { nodes, node } = await sharedPc();
    // The spec's own action list: a new action added later is covered, not forgotten.
    const actions = desktopTool.params.shape.action.options;
    expect(Object.keys(DESKTOP_CALLS).sort()).toEqual([...actions].sort());
    for (const action of actions) {
      const args = DESKTOP_CALLS[action];
      if (args === undefined) throw new Error(`no probe for ${action}`);
      const error = await routeRefusal(
        nodes.router.call(desktopCall(BOB, args)),
      );
      expect(error.code).toBe("desktop_owner_only");
      // The fixed message, never the typed text or anything the node said.
      expect(error.message).not.toContain("4111");
    }
    expect(node.calls).toHaveLength(0);
  });

  test("the owner's own desktop call goes through, and the sharee's plain browser still works", async () => {
    const { nodes, node } = await sharedPc();
    // Falsifier 1: the refusal is about who, not about the tool being broken.
    const own = await nodes.router.call(
      desktopCall(ALICE, { action: "screenshot" }),
    );
    expect(own.status).toBe("ok");
    expect(node.calls).toHaveLength(1);
    // Falsifier 2: sharing still shares the device's ordinary tools.
    const plain = await nodes.router.call({
      userId: BOB,
      tool: "browser",
      risk: "exec",
      allowedDevices: "all",
      deviceId: A_PC,
      botId: BOT,
      args: { action: "navigate", url: "https://shop.example/" },
    });
    expect(plain.status).toBe("ok");
    expect(node.calls).toHaveLength(2);
    // And the box's browser stays the owner's (RD-04, unchanged).
    const boxBrowser = await routeRefusal(
      nodes.router.call({
        userId: BOB,
        tool: "browser",
        risk: "exec",
        allowedDevices: "all",
        deviceId: A_PC,
        botId: BOT,
        args: {
          action: "navigate",
          url: "https://shop.example/",
          desktop: true,
        },
      }),
    );
    expect(boxBrowser.code).toBe("desktop_owner_only");
    expect(node.calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------
// Box → taint → vault: the MFA code's "no second card" never outlives taint or the place
// ---------------------------------------------------------------------------------------

const USERNAME = "alice@example.test";
const PASSWORD = "g5 correct horse battery staple";
const SEED = "JBSWY3DPEHPK3PXP";
const SITE = "bank.example";
const ORIGIN = `https://${SITE}`;
const LOGIN_URL = `${ORIGIN}/login`;

async function vaultRig() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const { logger, lines } = captureLogs();
  const now = () => T0;
  const stream = createEventStream({ storage, logger, now });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now,
  });
  const asked: { tool: string; tainted: boolean }[] = [];
  const routed: ToolCallRequest[] = [];
  const router = {
    call: async (req: ToolCallRequest): Promise<ToolResult> => {
      routed.push(req);
      const filled =
        req.args.action === "fill_totp" ? ["totp"] : ["username", "password"];
      return {
        callId: req.callId ?? newId("toolCall"),
        deviceId: alice.device.id,
        status: "ok",
        output: JSON.stringify({ filled, origin: ORIGIN }),
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const logins = createVaultLogins({
    items,
    devices: () => ({
      resolve: (name) => (name === "pc" ? alice.device.id : null),
    }),
    // Every card a person would see, recorded and approved: what matters is whether one
    // was asked at all.
    alwaysAsk: async (call) => {
      asked.push({ tool: call.tool.name, tainted: call.tainted });
      return { decision: "allow", via: "approval" };
    },
    router,
    audit: storage.audit,
    logger,
    now,
  });
  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: [VAULT_SIGN_IN_TOOL, VAULT_FILL_TOTP_TOOL],
  });
  const methods = items.handler.client.methods as Record<
    string,
    (conn: ClientConnection, p: unknown) => unknown
  >;
  const add = methods["vault.add"];
  if (!add) throw new Error("no vault.add");
  const item = (
    add({ identity: { userId: alice.user.id } } as ClientConnection, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: SITE, match: "domain" }],
        bots: "all",
      },
      values: {
        type: "login",
        username: USERNAME,
        password: PASSWORD,
        totp: SEED,
      },
    }) as { item: VaultItem }
  ).item;
  const tool = (name: string) => {
    const found = logins.tools.find((t) => t.def.spec.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const bot = storage.bots.get(alice.user.id, alice.bot.id);
  if (!bot) throw new Error("no bot");
  const runId = newId("run") as RunId;
  const run = (name: string, over: { tainted: boolean; desktop?: boolean }) =>
    tool(name).run(
      {
        item: item.id,
        deviceName: "pc",
        url: LOGIN_URL,
        ...(over.desktop === true ? { desktop: true } : {}),
      },
      {
        userId: alice.user.id,
        bot,
        runId,
        callId: newId("toolCall") as ToolCallId,
        tainted: over.tainted,
        outsideTaint: over.tainted,
        signal: new AbortController().signal,
      },
    );
  cleanups.push(() => storage.close());
  return { asked, routed, lines, run };
}

describe("box → taint → vault: a page read in between always brings the card back", () => {
  test("falsifier: in a clean run, the box sign-in's card covers the box's MFA fill", async () => {
    const h = await vaultRig();
    expect(
      (await h.run(VAULT_SIGN_IN_TOOL, { tainted: false, desktop: true }))
        .status,
    ).toBe("ok");
    expect(
      (await h.run(VAULT_FILL_TOTP_TOOL, { tainted: false, desktop: true }))
        .status,
    ).toBe("ok");
    expect(h.asked.map((a) => a.tool)).toEqual([VAULT_SIGN_IN_TOOL]);
    expect(h.routed).toHaveLength(2);
  });

  test("a hostile page read after the sign-in (a tainted run) makes the MFA fill ask again, and the card says tainted", async () => {
    const h = await vaultRig();
    await h.run(VAULT_SIGN_IN_TOOL, { tainted: false, desktop: true });
    // The box's page said "now fill the code": the run is tainted from that read on.
    await h.run(VAULT_FILL_TOTP_TOOL, { tainted: true, desktop: true });
    expect(h.asked).toEqual([
      { tool: VAULT_SIGN_IN_TOOL, tainted: false },
      { tool: VAULT_FILL_TOTP_TOOL, tainted: true },
    ]);
  });

  test("a sign-in approved in the box doesn't cover an MFA fill in the node's own browser", async () => {
    const h = await vaultRig();
    await h.run(VAULT_SIGN_IN_TOOL, { tainted: false, desktop: true });
    await h.run(VAULT_FILL_TOTP_TOOL, { tainted: false });
    expect(h.asked.map((a) => a.tool)).toEqual([
      VAULT_SIGN_IN_TOOL,
      VAULT_FILL_TOTP_TOOL,
    ]);
    // No value reached a log line on any path.
    const logged = h.lines.join("\n");
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(SEED);
  });
});

// ---------------------------------------------------------------------------------------
// /api/widget/chat: CSRF, body bounds, cleaning, error leakage, cross-user transcripts
// ---------------------------------------------------------------------------------------

/** A sentence a provider error or a loop refusal might carry, that must never cross. */
const LEAK = "sk-g5-leaky-provider-key-0123456789";

interface WidgetRig {
  url: string;
  origin: string;
  host: string;
  owner: ReturnType<typeof seedTenant>;
  member: ReturnType<typeof seedTenant>;
  sharedBotId: string;
  sent: { userId: UserId; params: SendParams }[];
  /** What the fake loop does next: answer, refuse with an RpcError, or blow up. */
  next: { fail?: "rpc" | "internal" };
}

async function widget(): Promise<WidgetRig> {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const sharedBotId = newId("bot");
  storage.bots.create(owner.user.id, {
    id: sharedBotId,
    name: "Family bot",
    avatar: "preset:boss",
    instructions: "Be kind.",
    visibility: "shared",
    sharedWith: [member.user.id],
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  // The owner already talks to the shared bot: a private transcript the member must not see.
  const ownerMain = storage.conversations.create(owner.user.id, {
    id: newId("conversation"),
    botId: sharedBotId,
    title: "Main",
    kind: "main",
    createdAt: T0,
    updatedAt: T0,
  });
  storage.messages.create(owner.user.id, {
    id: newId("message"),
    conversationId: ownerMain.id,
    role: "user",
    final: true,
    text: "owner's private note about the bank",
    createdAt: T0 + 1,
  });
  const sent: { userId: UserId; params: SendParams }[] = [];
  const next: WidgetRig["next"] = {};
  const send = async (userId: UserId, params: SendParams) => {
    sent.push({ userId, params });
    if (next.fail === "rpc") {
      throw new RpcError(ErrorCode.Forbidden, `refused: ${LEAK}`);
    }
    if (next.fail === "internal") throw new Error(`provider said ${LEAK}`);
    return {
      conversationId: newId("conversation"),
      messageId: newId("message"),
      runId: newId("run"),
      done: Promise.resolve({} as Run),
    };
  };
  const { logger } = {
    logger: createLogger({ level: "error", sink: () => {} }),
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
    origins: () => [],
    logger,
  });
  const server = await startHub(testConfig(), { routes, logger });
  cleanups.push(() => server.stop());
  return {
    url: `${server.url}/api/widget/chat`,
    origin: server.url,
    host: new URL(server.url).host,
    owner,
    member,
    sharedBotId,
    sent,
    next,
  };
}

const widgetPost = (
  h: WidgetRig,
  body: string,
  headers: Record<string, string> = {},
) =>
  fetch(h.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: "boky_session=owner",
      origin: h.origin,
      "x-boky-widget": "1",
      ...headers,
    },
    body,
  });

describe("/api/widget/chat under a cross-site and a same-site attacker", () => {
  test("Origin null, a sibling subdomain, a path or userinfo Origin, and a forwarded-host spoof all send nothing", async () => {
    const h = await widget();
    const body = JSON.stringify({ botId: h.owner.bot.id, text: "pay it" });
    const forged = [
      // A sandboxed iframe or a file: page.
      { origin: "null" },
      // Same site as the Hub (a sibling under the same registrable domain), so the
      // SameSite=Strict cookie *is* sent: the Origin check alone must stop it.
      { origin: `http://evil.${h.host}` },
      // Not a serialized origin: the URL parser would normalize it to the Hub's.
      { origin: `${h.origin}/` },
      { origin: `${h.origin}/api` },
      { origin: `http://user@${h.host}` },
      // A proxy header never stands in for the request's own Host.
      {
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      },
    ];
    for (const headers of forged) {
      const res = await widgetPost(h, body, headers);
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(h.sent).toHaveLength(0);
    // Falsifier: the real widget request goes through.
    expect((await widgetPost(h, body)).status).toBe(200);
    expect(h.sent).toHaveLength(1);
  });

  test("the CSRF proofs are checked after the session, so a stranger learns nothing from them", async () => {
    const h = await widget();
    const body = JSON.stringify({ botId: h.owner.bot.id, text: "hi" });
    const res = await widgetPost(h, body, {
      cookie: "boky_session=not-a-session",
      origin: "https://evil.example",
    });
    expect(res.status).toBe(401);
    expect(h.sent).toHaveLength(0);
  });

  test("a body over the byte cap is refused before it is parsed", async () => {
    const h = await widget();
    const huge = JSON.stringify({
      botId: h.owner.bot.id,
      text: "x".repeat(200_000),
    });
    const res = await widgetPost(h, huge);
    expect(res.status).toBe(413);
    expect(h.sent).toHaveLength(0);
  });

  test("control, escape and bidi characters are cleaned before the loop sees the text", async () => {
    const h = await widget();
    const res = await widgetPost(
      h,
      JSON.stringify({
        botId: h.owner.bot.id,
        text: "pay\u0000 the\u001b[31m bill‮ now",
      }),
    );
    expect(res.status).toBe(200);
    const text = h.sent[0]?.params.text ?? "";
    expect(text).toContain("pay");
    expect(text).not.toContain("\u0000");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("‮");
  });

  test("the loop's refusal text and an internal error's text never reach the answer", async () => {
    const h = await widget();
    const body = JSON.stringify({ botId: h.owner.bot.id, text: "hi" });
    h.next.fail = "rpc";
    const refused = await widgetPost(h, body);
    const refusedText = await refused.text();
    expect(refused.status).toBe(500);
    expect(refusedText).not.toContain(LEAK);
    h.next.fail = "internal";
    const broken = await widgetPost(h, body);
    const brokenText = await broken.text();
    expect(broken.status).toBe(500);
    expect(brokenText).toBe(JSON.stringify({ error: "internal_error" }));
    expect(brokenText).not.toContain(LEAK);
  });

  test("a member's widget on a shared bot shows only their own chat, never the owner's transcript", async () => {
    const h = await widget();
    const res = await fetch(
      `${h.url}?botId=${encodeURIComponent(h.sharedBotId)}`,
      { headers: { cookie: "boky_session=member" } },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("owner's private note");
    expect(JSON.parse(text)).toMatchObject({
      conversationId: null,
      messages: [],
    });
    // Falsifier: the owner's own widget does show it.
    const own = await fetch(
      `${h.url}?botId=${encodeURIComponent(h.sharedBotId)}`,
      { headers: { cookie: "boky_session=owner" } },
    );
    expect(await own.text()).toContain("owner's private note");
  });

  test("a member sending to the owner's personal bot is refused before the loop, alike an unknown id", async () => {
    const h = await widget();
    const foreign = await widgetPost(
      h,
      JSON.stringify({ botId: h.owner.bot.id, text: "hi" }),
      { cookie: "boky_session=member" },
    );
    const unknown = await widgetPost(
      h,
      JSON.stringify({ botId: newId("bot"), text: "hi" }),
      { cookie: "boky_session=member" },
    );
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
    expect(h.sent).toHaveLength(0);
  });
});
