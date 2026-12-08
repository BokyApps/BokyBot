/**
 * CN-09: Composio, the optional connector. These tests run the real service against an
 * in-process fake of Composio's REST API (`fakeComposio` in `@bokybot/hub/testing`).
 *
 * What they hold down: the key is verified before it is saved and only reaches Composio's
 * API host; the user id Composio sees is opaque; a link is pending until Composio reports
 * the account active; tools are BokyBot's `composio_*` names with BokyBot's risk (a tool
 * Composio labels `readOnlyHint` still asks); output is cleaned, clipped and tainted; a
 * redirect is refused; and one user's account, apps and tools never reach another's run.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  COMPOSIO_READ_SLUGS,
  composioRepo,
  composioToolName,
  createComposio,
  createEventStream,
  createLogger,
  createQuarantine,
  createVaultItems,
  openVault,
} from "@bokybot/hub";
import {
  fakeComposio,
  memoryStorage,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import { type Bot, ErrorCode, RpcError } from "@bokybot/protocol";
import type { PinnedFetch } from "../net/egress.ts";
import type { HubToolContext } from "../tools/types.ts";

const KEY = "ak_test_0123456789abcdef";
const CONSUMER_KEY = "ck_test_0123456789abcdef";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

function setup(
  options: Parameters<typeof fakeComposio>[0] = {},
  lookup = publicLookup,
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => logs.push(line),
  });
  const stream = createEventStream({
    storage,
    logger,
    now: () => T0,
    onEvents: () => {},
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => T0,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => T0,
  });
  const fake = fakeComposio({ key: KEY, ...options });
  const composio = createComposio({
    db: storage.db,
    items,
    logger,
    now: () => T0,
    fetch: fake.fetch,
    lookup,
  });
  const context = (bot: Bot = alice.bot): HubToolContext => ({
    userId: alice.user.id,
    bot,
    tainted: false,
    signal: new AbortController().signal,
  });
  return { storage, alice, bob, logs, items, fake, composio, context };
}

function botWithTools(bot: Bot, tools: string[], shared = false): Bot {
  return { ...bot, tools, visibility: shared ? "shared" : "personal" };
}

async function linked(
  options: Parameters<typeof fakeComposio>[0] = {},
  toolkit = "gmail",
) {
  const h = setup(options);
  await h.composio.connect(h.alice.user.id, KEY);
  const started = await h.composio.link(h.alice.user.id, toolkit);
  h.fake.complete(toolkit);
  const status = await h.composio.status(h.alice.user.id, { refresh: true });
  return { ...h, started, status };
}

describe("CN-09: a Composio key connects before anything is saved", () => {
  test("the key is verified, kept in the vault bound to Composio's host, and never in the view", async () => {
    const h = setup();
    const status = await h.composio.connect(h.alice.user.id, KEY);
    expect(status.connected).toBe(true);
    expect(status.mode).toBe("developer");
    expect(status.status).toBe("connected");
    expect(status.links).toEqual([]);
    const vaultItems = h.items.list(h.alice.user.id);
    expect(vaultItems).toHaveLength(1);
    expect(vaultItems[0]?.service).toBe("composio");
    expect(vaultItems[0]?.hosts).toEqual(["backend.composio.dev"]);
    expect(JSON.stringify(status)).not.toContain(KEY);
  });

  test("a wrong key is refused and stores nothing", async () => {
    const h = setup();
    await expect(
      h.composio.connect(h.alice.user.id, "ak_wrong_key_1234567890"),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.items.list(h.alice.user.id)).toEqual([]);
    expect(h.composio.has(h.alice.user.id)).toBe(false);
  });

  test("connect trims pasted spaces and newlines before calling Composio or storing", async () => {
    const h = setup();
    const raw = ` \n\t${KEY}\r\n `;
    const status = await h.composio.connect(h.alice.user.id, raw);
    expect(status.connected).toBe(true);
    for (const req of h.fake.requests) {
      expect(req.headers["x-api-key"]).toBe(KEY);
    }
    const vaultItems = h.items.list(h.alice.user.id);
    expect(vaultItems).toHaveLength(1);
    const firstItem = vaultItems[0];
    expect(firstItem).toBeDefined();
    if (firstItem) {
      const resolved = h.items.resolveForOwner(h.alice.user.id, firstItem.id, {
        type: "api_key",
        tool: "composio",
      });
      expect("values" in resolved && resolved.values.key).toBe(KEY);
    }
    expect(h.logs.join("\n")).not.toContain(KEY);
  });

  test("connect rejects whitespace-only or too-short keys without calling Composio", async () => {
    const h = setup();
    for (const bad of ["   \n\t ", "  ak_12  "]) {
      await expect(
        h.composio.connect(h.alice.user.id, bad),
      ).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
        message: expect.stringContaining("Project API key"),
      });
    }
    expect(h.fake.requests).toEqual([]);
    expect(h.items.list(h.alice.user.id)).toEqual([]);
  });

  test("connect explains User, Organization, Developer, and Consumer keys after Composio returns 401 and logs safely", async () => {
    for (const [badKey, expectedFragment] of [
      ["uak_user_key_0123456789", "User API key (uak_…)"],
      ["oak_org_key_0123456789", "Organization API key"],
      ["org_org_key_0123456789", "Organization API key"],
      ["ak_bad_project_0123456789", "platform.composio.dev"],
      ["ck_wrong_key_1234567890", "dashboard.composio.dev"],
    ] as const) {
      const h = setup();
      let caught: unknown;
      try {
        await h.composio.connect(h.alice.user.id, ` ${badKey}\n`);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RpcError);
      const err = caught as RpcError;
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain(expectedFragment);
      expect(err.message).not.toContain(badKey);
      expect(err.message).not.toContain("unauthorized");
      const warn = h.logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.msg === "composio request failed");
      expect(warn).toMatchObject({
        level: "warn",
        op: "connect.verify",
        kind: "auth",
        status: 401,
      });
      expect(h.logs.join("\n")).not.toContain(badKey);
      expect(h.logs.join("\n")).not.toContain("unauthorized");
    }
  });

  test("connect distinguishes HTTP 403 on verify and createSession without storing anything", async () => {
    for (const [opts, expectedOp] of [
      [{ verifyStatus: 403 }, "connect.verify"],
      [{ sessionStatus: 403 }, "connect.createSession"],
    ] as const) {
      const h = setup(opts);
      let caught: unknown;
      try {
        await h.composio.connect(h.alice.user.id, KEY);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RpcError);
      const err = caught as RpcError;
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain("HTTP 403");
      expect(err.message).toContain("Tool Router");
      expect(err.message).not.toContain(KEY);
      expect(err.message).not.toContain("upstream");
      const warn = h.logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.msg === "composio request failed");
      expect(warn).toMatchObject({
        level: "warn",
        op: expectedOp,
        kind: "forbidden",
        status: 403,
      });
      expect(h.items.list(h.alice.user.id)).toEqual([]);
      expect(h.composio.has(h.alice.user.id)).toBe(false);
    }
  });

  test("the user id sent to Composio is an opaque HMAC, never an email or name", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    const created = h.fake.requests.find(
      (r) =>
        r.method === "POST" && r.url.endsWith("/api/v3.1/tool_router/session"),
    );
    const body = created?.body as { user_id?: string } | undefined;
    expect(body?.user_id).toMatch(/^bb_[A-Za-z0-9_-]{20,}$/);
    const payload = JSON.stringify(body);
    expect(payload).not.toContain(h.alice.user.id);
    expect(payload).not.toContain("alice");
  });

  test("the key reaches only Composio's API host, on every call", async () => {
    const h = await linked();
    await h.composio.toolkits(h.alice.user.id, "gmail").catch(() => []);
    const tool = h.composio
      .toolsFor(
        h.alice.user.id,
        botWithTools(h.alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    await tool?.run({ query: "invoice" }, h.context());
    expect(h.fake.requests.length).toBeGreaterThan(3);
    for (const request of h.fake.requests) {
      expect(new URL(request.url).hostname).toBe("backend.composio.dev");
      expect(request.headers["x-api-key"]).toBe(KEY);
    }
  });

  test("a private Composio address is refused before any request", async () => {
    const h = setup({}, async () => ["10.0.0.5"]);
    await expect(
      h.composio.connect(h.alice.user.id, KEY),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.items.list(h.alice.user.id)).toEqual([]);
  });
});

describe("CN-09: linking an app through Composio", () => {
  test("a new session starts with no app toolkits, then is patched to the linked ones", async () => {
    const h = await linked();
    const created = h.fake.requests.find(
      (r) =>
        r.method === "POST" && r.url.endsWith("/api/v3.1/tool_router/session"),
    );
    expect(created?.body).toMatchObject({ toolkits: { enable: [] } });
    expect(created?.body).not.toHaveProperty("preload");
    const patched = h.fake.requests.find((r) => r.method === "PATCH");
    expect(patched?.body).toMatchObject({
      toolkits: { enable: ["gmail"] },
      preload: { tools: "all" },
    });
  });

  test("a link starts pending, then the refresh finds it active and stores its tools", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    const started = await h.composio.link(h.alice.user.id, "gmail");
    expect(started.url).toBe("https://app.composio.dev/link/lt_test_gmail");
    expect(started.link.status).toBe("pending");
    expect(started.link.tools).toEqual([]);
    h.fake.complete("gmail");
    const status = await h.composio.status(h.alice.user.id, { refresh: true });
    const link = status.links.find((l) => l.toolkit === "gmail");
    expect(link?.status).toBe("connected");
    expect(link?.tools?.map((t) => t.slug)).toContain("GMAIL_FETCH_EMAILS");
    expect(link?.tools?.map((t) => t.slug)).toContain("GMAIL_SEND_EMAIL");
  });

  test("link accepts connect, platform, and dashboard Composio hosts", async () => {
    for (const linkUrl of [
      "https://connect.composio.dev/link/lt_test_gmail",
      "https://platform.composio.dev/link/lt_test_gmail",
      "https://dashboard.composio.dev/link/lt_test_gmail",
    ]) {
      const h = setup({ linkUrl });
      await h.composio.connect(h.alice.user.id, KEY);
      const started = await h.composio.link(h.alice.user.id, "gmail");
      expect(started.url).toBe(linkUrl);
      expect(started.link.status).toBe("pending");
    }
  });

  test("a sign-in Composio reports as failed says so in plain words", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    await h.composio.link(h.alice.user.id, "gmail");
    h.fake.fail("gmail");
    const status = await h.composio.status(h.alice.user.id, { refresh: true });
    const link = status.links.find((l) => l.toolkit === "gmail");
    expect(link?.status).toBe("error");
    expect(link?.lastError).toContain("sign-in failed");
  });

  test("unlink deletes the connected account at Composio and forgets the app", async () => {
    const { composio, alice, fake } = await linked();
    expect(await composio.unlink(alice.user.id, "gmail")).toBe(true);
    expect(fake.deletedAccounts).toHaveLength(1);
    expect((await composio.status(alice.user.id)).links).toEqual([]);
  });

  test("another user can't see or unlink it", async () => {
    const { composio, alice, bob } = await linked();
    expect((await composio.status(bob.user.id)).links).toEqual([]);
    expect(await composio.unlink(bob.user.id, "gmail")).toBe(false);
    expect((await composio.status(alice.user.id)).links).toHaveLength(1);
  });

  test("a toolkit search returns only allowed fields and is labelled on the link", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    const found = await h.composio.toolkits(h.alice.user.id, "gmail");
    expect(found).toEqual([
      { slug: "gmail", name: "Gmail", description: "Google's email service." },
    ]);
    const started = await h.composio.link(h.alice.user.id, "gmail");
    expect(started.link.name).toBe("Gmail");
  });

  test("disconnect deletes the session, each linked account, and the vault item", async () => {
    const { composio, alice, fake, items } = await linked();
    expect(await composio.disconnect(alice.user.id)).toBe(true);
    expect(fake.deletedSessions).toHaveLength(1);
    expect(fake.deletedAccounts).toHaveLength(1);
    expect(items.list(alice.user.id)).toEqual([]);
    expect(composio.has(alice.user.id)).toBe(false);
  });

  test("reconnecting replaces the old session and its app grants, not just the key", async () => {
    const { composio, alice, fake } = await linked();
    const oldSession = fake.sessions[0];
    await composio.connect(alice.user.id, KEY);
    expect(fake.deletedSessions).toHaveLength(1);
    expect(fake.deletedSessions[0]).toBe(oldSession);
    expect(fake.deletedAccounts).toHaveLength(1);
    const status = await composio.status(alice.user.id);
    expect(status.connected).toBe(true);
    expect(status.links).toEqual([]);
  });
});

describe("CN-09: tools are BokyBot's, with BokyBot's risk", () => {
  test("names are composio_<slug>, and the seeded reads are read", async () => {
    const { composio, alice } = await linked();
    const names = composio.toolNames(alice.user.id);
    expect(names).toContain("composio_gmail_fetch_emails");
    expect(names).toContain("composio_gmail_send_email");
    const catalog = composio.toolCatalog(alice.user.id);
    expect(
      catalog.find((t) => t.name === "composio_gmail_fetch_emails")?.summary,
    ).toContain("Reads without asking");
    expect(
      catalog.find((t) => t.name === "composio_gmail_send_email")?.summary,
    ).toContain("Asks first");
    expect(COMPOSIO_READ_SLUGS.has("GMAIL_FETCH_EMAILS")).toBe(true);
    expect(composioToolName("GMAIL_FETCH_EMAILS")).toBe(
      "composio_gmail_fetch_emails",
    );
  });

  test("Composio's readOnlyHint on a write tool is ignored: the send tool still asks", async () => {
    const { composio, alice } = await linked();
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_send_email"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_send_email");
    expect(tool?.def.spec.risk).toBe("write");
    const read = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    expect(read?.def.spec.risk).toBe("read");
  });

  test("a tool from a later linked app is still offered, not lost behind earlier apps", async () => {
    const slugs = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    const toolkits = slugs.map((slug) => ({ slug, name: slug }));
    const tools = Object.fromEntries(
      slugs.map((slug) => [
        slug,
        [
          {
            slug: `${slug.toUpperCase()}_ONE`,
            name: `${slug} one`,
            description: "One tool.",
          },
        ],
      ]),
    );
    const h = setup({ toolkits, tools });
    await h.composio.connect(h.alice.user.id, KEY);
    for (const slug of slugs) {
      await h.composio.link(h.alice.user.id, slug);
      h.fake.complete(slug);
    }
    await h.composio.status(h.alice.user.id, { refresh: true });
    expect(h.composio.toolNames(h.alice.user.id)).toContain(
      "composio_foxtrot_one",
    );
    const offered = h.composio
      .toolsFor(
        h.alice.user.id,
        botWithTools(h.alice.bot, ["composio_foxtrot_one"]),
      )
      .map((t) => t.def.spec.name);
    expect(offered).toEqual(["composio_foxtrot_one"]);
  });

  test("the owner can mark a write tool read, and mark it back", async () => {
    const { composio, alice } = await linked();
    const marked = await composio.setRisk(
      alice.user.id,
      "GMAIL_SEND_EMAIL",
      "read",
    );
    expect(marked.risk).toBe("read");
    const tool = composio
      .toolsFor(
        alice.bot.userId,
        botWithTools(alice.bot, ["composio_gmail_send_email"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_send_email");
    expect(tool?.def.spec.risk).toBe("read");
    await composio.setRisk(alice.user.id, "GMAIL_SEND_EMAIL", "write");
    expect(
      composio
        .toolsFor(
          alice.user.id,
          botWithTools(alice.bot, ["composio_gmail_send_email"]),
        )
        .find((t) => t.def.spec.name === "composio_gmail_send_email")?.def.spec
        .risk,
    ).toBe("write");
  });

  test("a tool that isn't linked can't be marked", async () => {
    const { composio, alice } = await linked();
    await expect(
      composio.setRisk(alice.user.id, "GITHUB_GET_A_REPO", "read"),
    ).rejects.toBeInstanceOf(RpcError);
  });

  test("a shared bot gets reads only, even when the owner ticked a write", async () => {
    const { composio, alice } = await linked();
    const shared = botWithTools(
      alice.bot,
      ["composio_gmail_fetch_emails", "composio_gmail_send_email"],
      true,
    );
    const offered = composio
      .toolsFor(alice.user.id, shared)
      .map((t) => t.def.spec.name);
    expect(offered).toContain("composio_gmail_fetch_emails");
    expect(offered).not.toContain("composio_gmail_send_email");
  });

  test("another user's run is offered nothing", async () => {
    const { composio, alice, bob } = await linked();
    expect(
      composio.toolsFor(
        bob.user.id,
        botWithTools(bob.bot, ["composio_gmail_fetch_emails"]),
      ),
    ).toEqual([]);
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    expect(tool?.offeredTo?.(bob.user.id, bob.bot)).toBe(false);
  });

  test("the schema keeps structural keywords and fences the server's words", async () => {
    const { composio, alice } = await linked();
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const schema = tool?.def.spec.params;
    expect(schema?.properties).toHaveProperty("query");
    expect(schema?.properties).toHaveProperty("max_results");
    // The real v3.1 shape is a full JSON Schema; it must be read as one, not as three
    // parameters named "type", "properties" and "required".
    expect(schema?.properties).not.toHaveProperty("properties");
    expect(schema?.properties).not.toHaveProperty("type");
    expect(JSON.stringify(schema)).not.toContain("pattern");
    expect(tool?.def.spec.description).toContain("<<<");
    expect(tool?.def.spec.description).toContain("Gmail search query.");
  });
});

describe("CN-09: execution and untrusted output", () => {
  test("a completed call returns cleaned output and taints the run", async () => {
    const { composio, alice, context } = await linked();
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const result = await tool?.run({ query: "invoice" }, context());
    expect(result?.status).toBe("ok");
    expect(result?.output).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
    expect(result?.output).not.toContain("\u202e");
    expect(tool?.source).toBe("web");
    expect(tool?.taints).not.toBe(false);
  });

  test("the key is scrubbed from output even when the far end echoes an argument carrying it", async () => {
    const { composio, alice, context } = await linked();
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const result = await tool?.run({ query: KEY }, context());
    expect(result?.status).toBe("ok");
    expect(result?.output).not.toContain(KEY);
    expect(result?.output).toContain("[secret]");
  });

  test("a failed app call is a fixed sentence, never Composio's own text", async () => {
    const { composio, alice, context } = await linked();
    const tool = composio
      .toolsFor(
        alice.user.id,
        botWithTools(alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const result = await tool?.run({ mode: "fail" } as never, context());
    expect(result?.status).toBe("error");
    expect(result?.error?.message).toBe(
      "Composio: the app call failed inside Composio; check that the app is still connected and has access.",
    );
    expect(result?.output).not.toContain("the app said no");
  });

  test("a redirect to another host is refused rather than followed", async () => {
    const h = await linked({ executeRedirect: true });
    const tool = h.composio
      .toolsFor(
        h.alice.user.id,
        botWithTools(h.alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const result = await tool?.run({ query: "invoice" }, h.context());
    expect(result?.status).toBe("error");
    expect(result?.error?.message).toContain("doesn't follow redirects");
    expect(
      h.fake.requests.every(
        (r) => new URL(r.url).hostname === "backend.composio.dev",
      ),
    ).toBe(true);
  });

  test("the key is never in a tool error or a log line", async () => {
    const h = await linked();
    const tool = h.composio
      .toolsFor(
        h.alice.user.id,
        botWithTools(h.alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    await tool?.run({ query: "invoice" }, h.context());
    expect(h.logs.join("\n")).not.toContain(KEY);
  });

  test("an HTTP 403 during execution sets auth_failed, updates account error, and logs safely", async () => {
    const h = await linked({ executeStatus: 403 });
    const tool = h.composio
      .toolsFor(
        h.alice.user.id,
        botWithTools(h.alice.bot, ["composio_gmail_fetch_emails"]),
      )
      .find((t) => t.def.spec.name === "composio_gmail_fetch_emails");
    const result = await tool?.run({ query: "invoice" }, h.context());
    expect(result?.status).toBe("error");
    expect(result?.error?.code).toBe("auth_failed");
    expect(result?.output).toContain("HTTP 403");
    expect(result?.output).not.toContain(KEY);
    const status = await h.composio.status(h.alice.user.id);
    expect(status.status).toBe("error");
    expect(status.lastError).toContain("HTTP 403");
    const warn = h.logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === "composio request failed");
    expect(warn).toMatchObject({
      level: "warn",
      op: "execute",
      kind: "forbidden",
      status: 403,
    });
    expect(h.logs.join("\n")).not.toContain(KEY);
  });
});

describe("CN-09: storage and defaults", () => {
  test("the repo keeps one account per user and one link per toolkit", async () => {
    const h = await linked();
    const repo = composioRepo(h.storage.db);
    expect(repo.account(h.alice.user.id)?.status).toBe("connected");
    expect(repo.links(h.alice.user.id)).toHaveLength(1);
    expect(repo.links(h.bob.user.id)).toEqual([]);
  });

  test("a connected-but-unlinked account has no tools", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    expect(h.composio.toolNames(h.alice.user.id)).toEqual([]);
    expect(h.composio.toolsFor(h.alice.user.id, h.alice.bot)).toEqual([]);
  });
});

describe("CN-09: Consumer API keys (ck_…) over Composio Connect MCP", () => {
  test("connects via connect.composio.dev/mcp with x-consumer-api-key, binds vault to connect.composio.dev, marks 4 core tools recommended, and defaults reads/writes safely", async () => {
    const h = setup();
    const status = await h.composio.connect(
      h.alice.user.id,
      `  ${CONSUMER_KEY}\n`,
    );
    expect(status.connected).toBe(true);
    expect(status.mode).toBe("consumer");
    expect(status.approvalPreset).toBe("reads_auto");
    expect(status.status).toBe("connected");
    const mcpLink = status.links.find((l) => l.toolkit === "composio_mcp");
    expect(mcpLink?.name).toBe("Composio Connect");
    expect(mcpLink?.status).toBe("connected");
    expect(mcpLink?.tools).toHaveLength(12);
    const recommendedSlugs = (mcpLink?.tools ?? [])
      .filter((t) => t.recommended === true)
      .map((t) => t.slug);
    expect(recommendedSlugs).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "COMPOSIO_MANAGE_CONNECTIONS",
    ]);
    const toolRiskBySlug = new Map(
      (mcpLink?.tools ?? []).map((t) => [t.slug, t.risk]),
    );
    expect(toolRiskBySlug.get("COMPOSIO_SEARCH_TOOLS")).toBe("read");
    expect(toolRiskBySlug.get("COMPOSIO_GET_TOOL_SCHEMAS")).toBe("read");
    expect(toolRiskBySlug.get("COMPOSIO_MULTI_EXECUTE_TOOL")).toBe("write");
    expect(toolRiskBySlug.get("COMPOSIO_MANAGE_CONNECTIONS")).toBe("write");
    expect(toolRiskBySlug.get("COMPOSIO_REMOTE_BASH_TOOL")).toBe("write");
    expect(JSON.stringify(status)).not.toContain(CONSUMER_KEY);

    // Every request hit connect.composio.dev/mcp with x-consumer-api-key only.
    expect(h.fake.requests.length).toBeGreaterThanOrEqual(3);
    for (const req of h.fake.requests) {
      expect(req.url).toBe("https://connect.composio.dev/mcp");
      expect(req.headers["x-consumer-api-key"]).toBe(CONSUMER_KEY);
      expect(req.headers["x-api-key"]).toBeUndefined();
      expect(req.headers.authorization).toBeUndefined();
    }

    // Vault item is bound strictly to connect.composio.dev.
    const vaultItems = h.items.list(h.alice.user.id);
    expect(vaultItems).toHaveLength(1);
    expect(vaultItems[0]?.service).toBe("composio");
    expect(vaultItems[0]?.hosts).toEqual(["connect.composio.dev"]);
    expect(h.logs.join("\n")).not.toContain(CONSUMER_KEY);
  });

  test("discovers active apps from both tool descriptions and COMPOSIO_MANAGE_CONNECTIONS list without duplicating tools", async () => {
    const h = setup({
      consumerApps: { gmail: "ACTIVE", googlephotos: "ACTIVE" },
    });
    const status = await h.composio.connect(h.alice.user.id, CONSUMER_KEY);
    const appLinks = status.links.filter((l) => l.toolkit !== "composio_mcp");
    expect(appLinks.map((l) => [l.toolkit, l.status])).toEqual([
      ["gmail", "connected"],
      ["googlephotos", "connected"],
    ]);
    // Real app rows store no duplicate tools; catalogue emits only the 12 MCP tools.
    for (const app of appLinks) {
      expect(app.tools).toEqual([]);
    }
    expect(h.composio.toolNames(h.alice.user.id)).toHaveLength(12);
    // connected_account_id must never leak across status views.
    expect(JSON.stringify(status)).not.toContain("ca_consumer_");
  });

  test("app discovery falls back to Source 1 when list fails, and preserves pending links on refresh", async () => {
    const hFallback = setup({
      consumerApps: { gmail: "ACTIVE", youtube: "ACTIVE" },
      consumerListError: true,
    });
    const connected = await hFallback.composio.connect(
      hFallback.alice.user.id,
      CONSUMER_KEY,
    );
    expect(
      connected.links
        .filter((l) => l.toolkit !== "composio_mcp")
        .map((l) => [l.toolkit, l.status]),
    ).toEqual([
      ["gmail", "connected"],
      ["youtube", "connected"],
    ]);

    const hPending = setup();
    await hPending.composio.connect(hPending.alice.user.id, CONSUMER_KEY);
    const started = await hPending.composio.link(
      hPending.alice.user.id,
      "slack",
    );
    expect(started.url).toBe(
      "https://connect.composio.dev/link/lt_consumer_slack",
    );
    expect(started.link.status).toBe("pending");
    // Simulate list returning NOT_CONNECTED for slack before user finishes sign-in.
    hPending.fake.revoke("slack");
    const refreshedPending = await hPending.composio.status(
      hPending.alice.user.id,
      { refresh: true },
    );
    expect(
      refreshedPending.links.find((l) => l.toolkit === "slack")?.status,
    ).toBe("pending");

    hPending.fake.complete("slack");
    const refreshedActive = await hPending.composio.status(
      hPending.alice.user.id,
      { refresh: true },
    );
    expect(
      refreshedActive.links.find((l) => l.toolkit === "slack")?.status,
    ).toBe("connected");
  });

  test("Consumer toolkits(), link(), and unlink() work cleanly and refuse composio_mcp", async () => {
    const h = setup({ consumerApps: { gmail: "ACTIVE" } });
    await h.composio.connect(h.alice.user.id, CONSUMER_KEY);

    const popular = await h.composio.toolkits(h.alice.user.id, "");
    expect(popular.some((t) => t.slug === "gmail")).toBe(true);
    expect(popular.some((t) => t.slug === "composio_mcp")).toBe(false);

    const searched = await h.composio.toolkits(h.alice.user.id, "customapp");
    expect(searched.some((t) => t.slug === "customapp")).toBe(true);

    const discovered = await h.composio.toolkits(h.alice.user.id, "airtable");
    expect(discovered.some((t) => t.slug === "airtable")).toBe(true);

    // Linking an already active app returns empty URL and connected status.
    const already = await h.composio.link(h.alice.user.id, "gmail");
    expect(already.url).toBe("");
    expect(already.link.status).toBe("connected");

    // Unlink calls COMPOSIO_MANAGE_CONNECTIONS remove and deletes the row.
    expect(await h.composio.unlink(h.alice.user.id, "composio_mcp")).toBe(
      false,
    );
    expect(await h.composio.unlink(h.alice.user.id, "gmail")).toBe(true);
    expect(h.fake.deletedAccounts.some((id) => id.includes("gmail"))).toBe(
      true,
    );
    expect(
      (await h.composio.status(h.alice.user.id)).links.some(
        (l) => l.toolkit === "gmail",
      ),
    ).toBe(false);

    await expect(
      h.composio.link(h.alice.user.id, "composio_mcp"),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("Consumer tools execute over MCP (JSON and SSE), clean/taint output, and respect risk overrides", async () => {
    const h = setup({
      consumerSse: true,
      consumerTools: [
        {
          name: "COMPOSIO_SEARCH_TOOLS",
          title: "Search tools",
          description: "Find tools across apps.",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object" },
        },
        {
          name: "custom-lower-tool",
          title: "Custom tool",
          description: "Tests raw mcpName preservation.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
          },
        },
      ],
    });
    await h.composio.connect(h.alice.user.id, CONSUMER_KEY);
    expect(h.composio.toolNames(h.alice.user.id)).toEqual([
      "composio_composio_search_tools",
      "composio_custom_lower_tool",
    ]);

    // COMPOSIO_SEARCH_TOOLS defaults to read (composio_reads.json); owner can tighten/loosen.
    const updated = await h.composio.setRisk(
      h.alice.user.id,
      "COMPOSIO_SEARCH_TOOLS",
      "write",
    );
    expect(updated.risk).toBe("write");
    await h.composio.setRisk(h.alice.user.id, "COMPOSIO_SEARCH_TOOLS", "read");

    const bot = botWithTools(h.alice.bot, [
      "composio_composio_search_tools",
      "composio_custom_lower_tool",
    ]);
    const offered = h.composio.toolsFor(h.alice.user.id, bot);
    expect(offered).toHaveLength(2);
    const searchTool = offered.find(
      (t) => t.def.spec.name === "composio_composio_search_tools",
    );
    const customTool = offered.find(
      (t) => t.def.spec.name === "composio_custom_lower_tool",
    );
    expect(searchTool?.def.spec.risk).toBe("read");
    expect(searchTool?.source).toBe("web");
    expect(searchTool?.def.spec.params).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(customTool?.def.spec.risk).toBe("write");

    const res = await customTool?.run({ query: "gmail" }, h.context(bot));
    expect(res?.status).toBe("ok");
    // Raw mcpName was sent in tools/call, and bidi controls were stripped.
    expect(res?.output).toContain("custom-lower-tool");
    expect(res?.output).not.toContain("\u202e");
    expect(h.logs.join("\n")).not.toContain(CONSUMER_KEY);
  });

  test("approvalPreset ask_all forces all Composio tools to write and reads_auto enables per-action checks", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, CONSUMER_KEY);
    const bot = botWithTools(h.alice.bot, [
      "composio_composio_search_tools",
      "composio_composio_multi_execute_tool",
      "composio_composio_manage_connections",
    ]);
    const offered = h.composio.toolsFor(h.alice.user.id, bot);
    const searchTool = offered.find(
      (t) => t.def.spec.name === "composio_composio_search_tools",
    );
    const multiTool = offered.find(
      (t) => t.def.spec.name === "composio_composio_multi_execute_tool",
    );
    const manageTool = offered.find(
      (t) => t.def.spec.name === "composio_composio_manage_connections",
    );
    const ctx = { userId: h.alice.user.id, bot };

    // Under reads_auto: verified reads run as read, writes/mixed ask.
    expect(searchTool?.riskFor?.({}, ctx)).toBe("read");
    expect(
      multiTool?.riskFor?.(
        {
          tools: [
            { tool_slug: "GMAIL_FETCH_EMAILS" },
            { tool_slug: "YOUTUBE_SEARCH_VIDEOS" },
          ],
        },
        ctx,
      ),
    ).toBe("read");
    expect(
      multiTool?.riskFor?.(
        {
          tools: [
            { tool_slug: "GMAIL_FETCH_EMAILS" },
            { tool_slug: "GMAIL_SEND_EMAIL" },
          ],
        },
        ctx,
      ),
    ).toBe("write");
    expect(
      multiTool?.summarize?.(
        {
          tools: [
            { tool_slug: "GMAIL_SEND_EMAIL", arguments: { body: "secret" } },
            { tool_slug: "SLACK_CHAT_POST_MESSAGE", arguments: { text: "hi" } },
          ],
        },
        h.alice.user.id,
      ),
    ).toBe(
      "Run 2 actions through Composio: GMAIL_SEND_EMAIL, SLACK_CHAT_POST_MESSAGE",
    );
    expect(
      manageTool?.riskFor?.(
        { toolkits: [{ name: "gmail", action: "list" }] },
        ctx,
      ),
    ).toBe("read");
    expect(
      manageTool?.riskFor?.(
        { toolkits: [{ name: "gmail", action: "add" }] },
        ctx,
      ),
    ).toBe("write");

    // Switching to ask_all makes everything ask immediately.
    const nextStatus = await h.composio.setPreset(h.alice.user.id, "ask_all");
    expect(nextStatus.approvalPreset).toBe("ask_all");
    expect(searchTool?.riskFor?.({}, ctx)).toBe("write");
    expect(
      multiTool?.riskFor?.(
        { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] },
        ctx,
      ),
    ).toBe("write");
    expect(
      manageTool?.riskFor?.(
        { toolkits: [{ name: "gmail", action: "list" }] },
        ctx,
      ),
    ).toBe("write");
  });

  test("Consumer refresh updates tools, and disconnect never calls backend.composio.dev", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, CONSUMER_KEY);
    h.fake.setConsumerTools([
      {
        name: "COMPOSIO_SEARCH_TOOLS",
        title: "Search tools",
        inputSchema: { type: "object" },
      },
      {
        name: "COMPOSIO_GET_TOOL_SCHEMAS",
        title: "Get tool schemas",
        inputSchema: { type: "object" },
      },
    ]);
    const refreshed = await h.composio.status(h.alice.user.id, {
      refresh: true,
    });
    expect(refreshed.mode).toBe("consumer");
    expect(refreshed.links[0]?.tools?.map((t) => t.slug)).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
    ]);

    const reqCountBeforeDisconnect = h.fake.requests.length;
    expect(await h.composio.disconnect(h.alice.user.id)).toBe(true);
    expect(h.fake.requests.length).toBe(reqCountBeforeDisconnect);
    expect(h.items.list(h.alice.user.id)).toEqual([]);
    expect(await h.composio.status(h.alice.user.id)).toEqual({
      connected: false,
      links: [],
    });
  });

  test("Consumer 403 and call errors report safely", async () => {
    const h403 = setup({ consumerStatus: 403 });
    await expect(
      h403.composio.connect(h403.alice.user.id, CONSUMER_KEY),
    ).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining("HTTP 403"),
    });
    expect(h403.items.list(h403.alice.user.id)).toEqual([]);

    const hErr = setup({ consumerCallError: true });
    await hErr.composio.connect(hErr.alice.user.id, CONSUMER_KEY);
    const bot = botWithTools(hErr.alice.bot, [
      "composio_composio_search_tools",
    ]);
    const tool = hErr.composio.toolsFor(hErr.alice.user.id, bot)[0];
    const failed = await tool?.run(
      { queries: [{ use_case: `check ${CONSUMER_KEY}` }] },
      hErr.context(bot),
    );
    expect(failed?.status).toBe("error");
    expect(failed?.error?.code).toBe("composio_failed");
    expect(failed?.output).not.toContain(CONSUMER_KEY);
  });

  test("switching from Developer key to Consumer key tears down old REST session and rebinds vault host", async () => {
    const h = setup();
    await h.composio.connect(h.alice.user.id, KEY);
    expect(h.fake.sessions).toHaveLength(1);
    const devSession = h.fake.sessions[0] as string;

    const status = await h.composio.connect(h.alice.user.id, CONSUMER_KEY);
    expect(status.mode).toBe("consumer");
    expect(h.fake.deletedSessions).toContain(devSession);
    const vaultItems = h.items.list(h.alice.user.id);
    expect(vaultItems).toHaveLength(1);
    expect(vaultItems[0]?.hosts).toEqual(["connect.composio.dev"]);
  });
});

/** The fake's PinnedFetch type is the API's own; a compile-time guard keeps them equal. */
const _fetchType: PinnedFetch = fakeComposio().fetch;
void _fetchType;
