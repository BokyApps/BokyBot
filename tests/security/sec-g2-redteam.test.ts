/**
 * SEC-G2 (RF-08): the M2 catch-up red-team pass's own live probes.
 *
 * What this file is: the probes the pass ran against live code (not mocks of it) that
 * had no test pinning them when the pass started, plus the live re-verification of the
 * three SEC-G1 latent items (G1-T1, G1-T2, G1-N1). Every surface already covered by an
 * abuse-case suite at pass time (CN-01b's state/PKCE/CSRF cases, the desktop box's
 * cookie scoping and tunnel filtering, AgentMail's DMARC alignment, the vault's
 * step-up and cross-user refusals) is cited in `docs/security/redteam/SEC-G2.md`
 * rather than duplicated here.
 *
 * The attacker, as ever, is the model or whatever injected it (INV-11), a household
 * member (AT2), or a hostile far end met over DNS.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HubCache,
  HubClient,
  type PersistedSnapshot,
} from "@bokybot/client";
import {
  botManager,
  type ClientConnection,
  createAgentLoop,
  createApprovals,
  createEventStream,
  createProviderService,
  createQuarantine,
  createRemoteMcp,
  createSecrets,
  createSecretUses,
  createVaultItems,
  openVault,
  SECRET_HTTP_REQUEST_TOOL,
  silentLogger,
  type ToolCallRequest,
  type ToolResult,
} from "@bokybot/hub";
import {
  captureLogs,
  fakeBokydoOAuth,
  memoryStorage,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import { type Node, registerFilesTools } from "@bokybot/node";
import { builtinToolOptions } from "@bokybot/node/cli";
import {
  type Approval,
  type ApprovalScope,
  approvalPolicy,
  type Bot,
  ClientToHub,
  type DeviceId,
  ErrorCode,
  type Event,
  newId,
  type ToolCallId,
  type ToolDef,
  type UserId,
  type VaultItem,
} from "@bokybot/protocol";
import {
  FakeHub,
  type FakeHubOptions,
  fixtures,
  mockLlm,
} from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;

/** The Tavily-shaped key the vault-use suite also uses; long enough to redact. */
const KEY = "tvly-g2t1-secure-0123456789";
/** What a concurrent edit swaps the key for while a first-use card is waiting. */
const SWAPPED_KEY = "abc-g2race-unknown-0123456789";

// ── G1-T1: the shared bot's provider (D-06) ─────────────────────────────────────

/**
 * A household where the owner and the member each have their own provider, with
 * distinct base URLs and distinct keys, so a model request says on its face whose
 * provider spent it. The loop's provider hook records the arguments it was called with:
 * SEC-G1's G1-T1 was exactly that the hook learned the bot but not the run's user.
 */
function sharingHousehold() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const stream = createEventStream({ storage, logger: silentLogger });
  const manager = botManager({
    storage,
    stream,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    isOwner: (id) => id === owner.user.id,
  });
  // The member's provider gets its own address, so the fetched URLs say who paid.
  storage.providers.update(member.user.id, member.provider.id, {
    baseUrl: "https://member-llm.example.com/v1",
  });
  const OWNER_KEY = "sk-owner-g1t1-canary-0123456789abcdef";
  const MEMBER_KEY = "sk-member-g1t1-canary-fedcba9876543210";
  const seenUrls: string[] = [];
  const seenAuth: (string | null)[] = [];
  const hookUsers: UserId[] = [];
  const providers = createProviderService({
    storage,
    logger: silentLogger,
    vault: {
      get: (id, ref) => {
        if (id === owner.user.id && ref === owner.provider.secretRef)
          return OWNER_KEY;
        if (id === member.user.id && ref === member.provider.secretRef)
          return MEMBER_KEY;
        return null;
      },
      put: () => {
        throw new Error("unexpected write");
      },
      delete: () => false,
    },
    lookup: async () => ["93.184.216.34"],
    fetch: async (url, init) => {
      seenUrls.push(String(url));
      seenAuth.push(new Headers(init?.headers).get("authorization"));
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
    provider: (bot, userId) => {
      // G1-T1's live re-verification: the hook is told the run's user, and resolution
      // goes through that identity (resolveModel checks the share for that user).
      hookUsers.push(userId);
      return providers.resolveModel(userId, bot);
    },
    authorize: () => ({ decision: "deny", reason: "no tools" }),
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
  return {
    storage,
    owner,
    member,
    agent,
    call,
    conn,
    seenUrls,
    seenAuth,
    hookUsers,
    OWNER_KEY,
    MEMBER_KEY,
  };
}

describe("G1-T1 (re-verified live): a shared bot's run spends its owner's provider, never the member's (D-06)", () => {
  const stores: ReturnType<typeof memoryStorage>[] = [];
  afterEach(() => {
    for (const s of stores.splice(0)) s.db.close();
  });

  test("the member's chat runs on the owner's provider, the member's own provider is never asked, and the hook knows whose run it is", async () => {
    const h = sharingHousehold();
    stores.push(h.storage);
    const created = (await h.call(h.owner.user.id, "bot.create", {
      name: "Family",
      sharedWith: [h.member.user.id],
      model: { providerId: h.owner.provider.id, model: "m1" },
    })) as { bot: Bot };
    const chat = await h.agent.send(h.member.user.id, {
      botId: created.bot.id,
      text: "hello from the member",
    });
    expect((await chat.done).status).toBe("succeeded");
    // One model request, to the owner's base URL, with the owner's key (D-06:
    // sharing a bot authorizes its owner's provider; the owner pays).
    expect(h.seenUrls).toEqual(["https://api.example.com/v1/chat/completions"]);
    expect(h.seenAuth).toEqual([`Bearer ${h.OWNER_KEY}`]);
    // The member's own provider was never contacted, and their key never left.
    expect(h.seenUrls.join("\n")).not.toContain("member-llm.example.com");
    // G1-T1's defect was a one-argument provider hook: the run's user must be told.
    expect(h.hookUsers).toContain(h.member.user.id);
    // And the member still cannot reach the owner's provider directly.
    expect(
      h.storage.providers.getUsable(h.member.user.id, h.owner.provider.id),
    ).toBeNull();
  });

  test("unsharing at once blocks the member's next run, and no provider is asked for it", async () => {
    const h = sharingHousehold();
    stores.push(h.storage);
    const created = (await h.call(h.owner.user.id, "bot.create", {
      name: "Family",
      sharedWith: [h.member.user.id],
      model: { providerId: h.owner.provider.id, model: "m1" },
    })) as { bot: Bot };
    const chat = await h.agent.send(h.member.user.id, {
      botId: created.bot.id,
      text: "before revoke",
    });
    await chat.done;
    const before = h.seenUrls.length;
    await h.call(h.owner.user.id, "bot.update", {
      botId: created.bot.id,
      sharedWith: [],
    });
    // D-06: revocation blocks subsequent model requests and dispatch.
    await expect(
      h.agent.send(h.member.user.id, {
        botId: created.bot.id,
        text: "after revoke",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    expect(h.seenUrls.length).toBe(before);
  });
});

// ── G1-N1: the files tools versus the device key ────────────────────────────────

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

function filesTools(options: Parameters<typeof registerFilesTools>[1]) {
  const registered = new Map<string, { def: ToolDef; handler: Handler }>();
  const node = {
    registerTool(def: ToolDef, handler: Handler) {
      registered.set(def.spec.name, { def, handler });
    },
  };
  registerFilesTools(node as unknown as Node, options);
  return (name: string, args: Record<string, unknown>): Promise<Output> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_g2n1x01" as ToolCallId,
      deviceId: "dev_g2n1x01" as DeviceId,
      risk: tool.def.spec.risk,
      signal: new AbortController().signal,
      progress: () => {},
    });
  };
}

describe("G1-N1 (re-verified live): the files tools keep the device key out of the model's reach, through symlink chains", () => {
  const linux = process.platform === "linux";
  let home: string;
  let scratch: string;
  let call: ReturnType<typeof filesTools>;
  const CANARY = `boky-g1n1-${crypto.randomUUID()}`;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "boky-g1n1-home-"));
    scratch = mkdtempSync(join(tmpdir(), "boky-g1n1-out-"));
    // RA-02: the node keeps its device key (and its join state) in its own home.
    writeFileSync(join(home, "device.json"), CANARY);
    call = filesTools({ home, protectedPaths: [home] });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });

  test("the node's own wiring protects the whole home that holds the key", () => {
    const built = builtinToolOptions(home, undefined, {});
    expect(built.files?.protectedPaths).toContain(home);
    expect(built.codingCli?.protectedPaths).toContain(home);
  });

  test.skipIf(!linux)(
    "a direct read of the key is refused, and no error names the path",
    async () => {
      const out = await call("files_read", { path: join(home, "device.json") });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("path_protected");
      expect(out.output).not.toContain(CANARY);
      expect(out.error?.message ?? "").not.toContain("device.json");
    },
  );

  test.skipIf(!linux)(
    "a symlink chain outside home, and a symlinked home directory, are both refused before a byte is read",
    async () => {
      // One link to the key, a second link to the first: two hops of indirection.
      const first = join(scratch, "notes.txt");
      const second = join(scratch, "other.txt");
      symlinkSync(join(home, "device.json"), first);
      symlinkSync(first, second);
      // The whole home under another name.
      const asDir = join(scratch, "leakdir");
      symlinkSync(home, asDir);
      const base = home.split("/").pop() ?? "";
      for (const path of [
        first,
        second,
        join(asDir, "device.json"),
        join(home, "..", base, "device.json"),
      ]) {
        const out = await call("files_read", { path });
        expect(out.status).toBe("error");
        expect(out.error?.code).toBe("path_protected");
        expect(out.output).not.toContain(CANARY);
      }
    },
  );

  test.skipIf(!linux)(
    "a write and an edit through a symlink into home are refused, and the key is unchanged",
    async () => {
      const link = join(scratch, "planted.txt");
      symlinkSync(join(home, "device.json"), link);
      const write = await call("files_write", {
        path: link,
        content: "overwritten",
      });
      const edit = await call("files_edit", {
        path: link,
        edits: [{ old: CANARY.slice(0, 4), new: "xxxx" }],
      });
      expect(write.error?.code).toBe("path_protected");
      expect(edit.error?.code).toBe("path_protected");
      expect(readFileSync(join(home, "device.json"), "utf8")).toBe(CANARY);
    },
  );
});

// ── CN-01b: DNS rebinding between discovery and the token exchange ───────────────

const HUB_ORIGIN = "https://hub.example.com";
const ALICE_SESSION = "sess-g2-alice-0123456789";

function oauthRig() {
  const clock = T0;
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const logger = silentLogger;
  const stream = createEventStream({ storage, logger, now: () => clock });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64url"),
    },
    logger,
    now: () => clock,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => clock,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => clock,
  });
  const flip = { toPrivate: false };
  const lookup = async (): Promise<string[]> =>
    flip.toPrivate ? ["10.0.0.5"] : ["93.184.216.34"];
  const fake = fakeBokydoOAuth();
  const remote = createRemoteMcp({
    db: storage.db,
    items,
    vault,
    stream,
    logger,
    now: () => clock,
    fetch: fake.fetch,
    lookup,
    publicOrigin: () => HUB_ORIGIN,
    sessionUser: (token: string): UserId | null =>
      token === ALICE_SESSION ? alice.user.id : null,
  });
  const callback = (url: string) =>
    remote.callback(
      new Request(url, {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
  return { storage, alice, fake, remote, callback, flip };
}

describe("CN-01b (probe): a sign-in server that flips to a private address mid-flow is refused before the token is sent", () => {
  test("discovery and registration answer publicly, then the token endpoint resolves inside the LAN: the exchange is refused and no token request is made", async () => {
    const rig = oauthRig();
    try {
      const started = await rig.remote.signIn(rig.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      });
      // The far end played its consent page; the attacker now flips DNS.
      const back = rig.fake.consent(started.authorizeUrl);
      rig.flip.toPrivate = true;
      const page = await rig.callback(back);
      expect(page.status).toBe(400);
      expect(await page.text()).toContain("private or reserved network");
      // The refusal happens before the pinned fetch: the AS saw no exchange.
      expect(rig.fake.counts.token).toBe(0);
      expect(rig.fake.counts.refresh).toBe(0);
    } finally {
      rig.storage.db.close();
    }
  });

  test("the same flow with a public resolution throughout still connects (the falsifier for the refusal above)", async () => {
    const rig = oauthRig();
    try {
      const started = await rig.remote.signIn(rig.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      });
      const page = await rig.callback(rig.fake.consent(started.authorizeUrl));
      expect(page.status).toBe(200);
      expect(rig.fake.counts.token).toBe(1);
    } finally {
      rig.storage.db.close();
    }
  });
});

// ── SV-11: a key swapped while a first-use card waits ───────────────────────────

interface RaceRig {
  storage: ReturnType<typeof memoryStorage>;
  alice: ReturnType<typeof seedTenant>;
  item: VaultItem;
  fetched: string[];
  lines: string[];
  llm: InstanceType<typeof MockLlm>;
  items: ReturnType<typeof createVaultItems>;
  start: () => Promise<{ done: Promise<unknown> }>;
  pending: () => Promise<Approval>;
  respond: (
    a: Approval,
    decision: "approve" | "deny",
    scope?: ApprovalScope,
  ) => Promise<unknown>;
  update: (values: unknown) => unknown;
  revoke: () => unknown;
}

async function raceRig(): Promise<RaceRig> {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  const clock = 0;
  const now = () => clock;
  const { logger, lines } = captureLogs();
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now,
    onEvents: (_u, es) => events.push(...es),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64url"),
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
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: () => ({ resolve: () => null }),
    logger,
    now,
  });
  const approvals = createApprovals({ storage, stream, logger, now });
  const router = {
    call: async (req: ToolCallRequest): Promise<ToolResult> => ({
      callId: (req.callId ?? newId("toolCall")) as never,
      deviceId: (req.deviceId ?? "dev_race1") as never,
      status: "ok",
      output: "ran",
      truncated: false,
      durationMs: 1,
    }),
  };
  const fetched: string[] = [];
  const uses = createSecretUses({
    secrets,
    vaultItems: items,
    addProvider: async (_u, input) => ({ name: input.name }),
    alwaysAsk: approvals.alwaysAskFor,
    router,
    audit: storage.audit,
    fetch: async (url) => {
      fetched.push(String(url));
      return new Response("ok");
    },
    lookup: async () => ["93.184.216.34"],
    logger,
    now,
  });
  storage.runs.update(alice.user.id, alice.run.id, { status: "succeeded" });
  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: [SECRET_HTTP_REQUEST_TOOL],
  });
  storage.users.update(alice.user.id, { approvalMode: "yolo" });
  storage.devices.update(alice.user.id, alice.device.id, {
    policy: approvalPolicy("yolo"),
  });
  const conn = () =>
    ({ identity: { userId: alice.user.id } }) as unknown as ClientConnection;
  type Method = (c: ClientConnection, p: unknown) => unknown;
  const methodMap = items.handler.client?.methods as Record<string, Method>;
  const method = (name: string): Method => {
    const found = methodMap[name];
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const item = (
    method("vault.add")(conn(), {
      type: "api_key",
      fields: { name: "Tavily", service: "tavily", bots: "all" },
      values: { type: "api_key", key: KEY },
    }) as { item: VaultItem }
  ).item;
  const llm = new MockLlm([
    reply({
      toolCalls: [
        {
          name: SECRET_HTTP_REQUEST_TOOL,
          args: {
            handle: item.id,
            method: "GET",
            path: "/v1",
            host: "newsite.example",
            header: "X-Api-Key",
          },
        },
      ],
    }),
    reply({ text: "done" }),
  ]);
  const agent = createAgentLoop({
    storage,
    stream,
    devices: () => ({
      handles: [{ handle: "pc", device: alice.device, shared: false }],
      online: [],
      resolve: (name: string) => (name === "pc" ? alice.device.id : null),
      prompt: () => "",
    }),
    provider: () => ({ llm, model: "m" }),
    tools: [],
    hubTools: [...uses.tools],
    authorize: approvals.authorize,
    router,
    logger,
    now,
  });
  const start = () =>
    agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "go",
    });
  const pending = async (): Promise<Approval> => {
    for (let i = 0; i < 400; i++) {
      const found = storage.approvals
        .list(alice.user.id, { status: "pending" })
        .at(0);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("no pending approval");
  };
  const respond = async (a: Approval, decision: "approve" | "deny") => {
    const methods = approvals.handler.client?.methods as
      | Record<string, Method>
      | undefined;
    const found = methods?.["approval.respond"];
    if (!found) throw new Error("no approval.respond");
    await found(conn(), {
      approvalId: a.id,
      decision,
      argsHash: a.argsHash,
      scope: "once" as ApprovalScope,
    });
  };
  const update = (values: unknown) =>
    method("vault.update")(conn(), { id: item.id, values });
  const revoke = () =>
    method("vault.revoke")(conn(), { ids: [item.id], revoked: true });
  return {
    storage,
    alice,
    item,
    fetched,
    lines,
    llm,
    items,
    start,
    pending,
    respond,
    update,
    revoke,
  };
}

describe("SV-11 (probe): what the person approved is the key they were shown — a swap while the card waits sends and binds nothing", () => {
  const rigs: Awaited<ReturnType<typeof raceRig>>[] = [];
  afterEach(() => {
    for (const r of rigs.splice(0)) r.storage.db.close();
  });

  test("the key is replaced while the card waits: the approval opens nothing, sends nothing and binds no host", async () => {
    const rig = await raceRig();
    rigs.push(rig);
    const sent = await rig.start();
    const card = await rig.pending();
    // A concurrent edit (the owner in another tab) replaces the key the card named.
    rig.update({ type: "api_key", key: SWAPPED_KEY });
    await rig.respond(card, "approve");
    await sent.done;
    expect(rig.fetched).toHaveLength(0);
    // The site was never bound: the item still lists only its own service host.
    expect(rig.items.list(rig.alice.user.id)[0]?.hosts).toEqual([
      "api.tavily.com",
    ]);
    const toModel = JSON.stringify(rig.llm.requests);
    expect(toModel).toContain("the key changed while the card was waiting");
    expect(toModel).not.toContain(KEY);
    expect(toModel).not.toContain(SWAPPED_KEY);
  });

  test("the item is revoked while the card waits: an approved card still sends nothing", async () => {
    const rig = await raceRig();
    rigs.push(rig);
    const sent = await rig.start();
    const card = await rig.pending();
    rig.revoke();
    await rig.respond(card, "approve");
    await sent.done;
    expect(rig.fetched).toHaveLength(0);
    expect(rig.items.list(rig.alice.user.id)[0]?.hosts).toEqual([
      "api.tavily.com",
    ]);
  });
});

// ── G1-T2: the client's cache on logout and revoke ──────────────────────────────

/** A tiny in-memory HubCache, so this suite needs no IndexedDB implementation. */
function memoryCache(): HubCache {
  const users = new Map<string, PersistedSnapshot>();
  let last: string | undefined;
  return {
    available: true,
    async lastUser() {
      return last;
    },
    async load(userId) {
      return users.get(userId);
    },
    async save(userId, snapshot) {
      users.set(userId, snapshot);
      last = userId;
      return true;
    },
    async clear(userId) {
      users.delete(userId);
    },
    async clearHub() {
      users.clear();
      last = undefined;
    },
    async close() {},
  };
}

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
};

const withHistory = (): FakeHubOptions => ({
  initialEvents: fixtures.events.slice(0, 17) as never,
});

async function waitUntil(probe: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await probe()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(await probe()).toBe(true);
}

describe("G1-T2 (re-verified live): the client's cache is wiped on logout and on a revoked session, and what remains open is pinned", () => {
  const hubs: FakeHub[] = [];
  const clients: HubClient[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await Promise.all(hubs.splice(0).map((h) => h.stop()));
  });

  test("logout forgets the cache of every user, and the next client starts blank", async () => {
    const hub = await FakeHub.start(withHistory());
    hubs.push(hub);
    const cache = memoryCache();
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache,
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await waitUntil(() => client.state === "live");
    await client.close();
    const user = client.user?.id;
    expect(user).toBeDefined();
    if (!user) return;
    expect(await cache.load(user)).toBeDefined();

    // G1-T2's residual half, pinned: the next client paints the previous user's
    // cache before any authentication (T3.11, owner SEC-30 for the app hardening).
    const next = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache,
      ...FAST,
    });
    clients.push(next);
    await next.hydrate();
    expect(next.store.getState().lastSeq).toBeGreaterThan(0);

    // The fixed half: logout wipes it, for every user of this Hub.
    await next.logout();
    expect(await cache.lastUser()).toBeUndefined();
    expect(await cache.load(user)).toBeUndefined();
    const fresh = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache,
      ...FAST,
    });
    clients.push(fresh);
    await fresh.hydrate();
    expect(fresh.store.getState().lastSeq).toBe(0);
  });

  test("a session the Hub refuses wipes the cache too (a revoked session on a shared device)", async () => {
    const hub = await FakeHub.start(withHistory());
    hubs.push(hub);
    const cache = memoryCache();
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache,
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await waitUntil(() => client.state === "live");
    const user = client.user?.id;
    await client.close();
    expect(user).toBeDefined();
    if (!user) return;
    expect(await cache.load(user)).toBeDefined();

    const revoked = new HubClient({
      url: hub.clientUrl,
      token: "no-longer-valid",
      cache,
      ...FAST,
    });
    clients.push(revoked);
    await revoked.hydrate();
    await expect(revoked.connect()).rejects.toBeDefined();
    await waitUntil(() => revoked.state === "auth_failed");
    await waitUntil(async () => {
      const gone = (await cache.load(user)) === undefined;
      const noUser = (await cache.lastUser()) === undefined;
      return gone && noUser;
    });
  });
});
