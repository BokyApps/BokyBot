/**
 * CN-01b: signing in to a remote MCP server, end to end, against `fakeBokydoOAuth` — the
 * ADR 0008 authorization server in front of ADR 0009's tools. What these tests hold down:
 *
 * - discovery reads the 401's `resource_metadata`, the protected-resource document and the
 *   authorization server's metadata, and registers BokyBot as a public PKCE client;
 * - the browser's `consent` gets a code, the callback exchanges it with the verifier, the
 *   tokens live sealed in the vault, and the server's tools are listed;
 * - a ticked read runs with the access token, and nothing about the token is in the view;
 * - the access token expiring refreshes once and the call succeeds; a dead grant turns the
 *   tile into "Sign in again", and signing in again reconnects it;
 * - the callback emits `mcpServer.changed`, so an open Settings tab updates.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  createEventStream,
  createLogger,
  createQuarantine,
  createRemoteMcp,
  createVaultItems,
  openVault,
} from "@bokybot/hub";
import {
  BOKYDO_TOOLS,
  fakeBokydoOAuth,
  memoryStorage,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import type { Bot, Event, UserId } from "@bokybot/protocol";
import type { HubToolContext } from "../tools/types.ts";

const HUB = "https://hub.example.com";
const ALICE_SESSION = "sess-alice-0123456789";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

function setup() {
  let clock = T0;
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => logs.push(line),
  });
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now: () => clock,
    onEvents: (userId, written) => {
      if (userId === alice.user.id) events.push(...written);
    },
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
  const fake = fakeBokydoOAuth();
  const remote = createRemoteMcp({
    db: storage.db,
    items,
    vault,
    stream,
    logger,
    now: () => clock,
    fetch: fake.fetch,
    lookup: publicLookup,
    publicOrigin: () => HUB,
    sessionUser: (token: string): UserId | null =>
      token === ALICE_SESSION
        ? alice.user.id
        : token === "sess-bob-0123456789"
          ? bob.user.id
          : null,
  });
  const context = (bot: Bot = alice.bot): HubToolContext => ({
    userId: alice.user.id,
    bot,
    tainted: false,
    signal: new AbortController().signal,
  });
  const callback = (url: string, session = ALICE_SESSION) =>
    remote.callback(
      new Request(url, { headers: { cookie: `boky_session=${session}` } }),
    );
  return {
    storage,
    alice,
    bob,
    logs,
    events,
    vault,
    fake,
    remote,
    context,
    callback,
    advance: (ms: number) => {
      clock += ms;
    },
    at: () => clock,
  };
}

function botWithTools(bot: Bot, tools: string[], shared = false): Bot {
  return { ...bot, tools, visibility: shared ? "shared" : "personal" };
}

/** Sign in from scratch and return the connected view. */
async function signedIn(h = setup()) {
  const started = await h.remote.signIn(h.alice.user.id, {
    catalogue: "bokydo",
    address: "https://todo.example.com",
  });
  const page = await h.callback(h.fake.consent(started.authorizeUrl));
  expect(page.status).toBe(200);
  const server = h.remote.list(h.alice.user.id)[0];
  if (!server) throw new Error("no server after sign-in");
  return { h, server };
}

describe("CN-01b: signing in to BokyDo", () => {
  test("the address and Sign in discover, register, consent and connect with its real tools", async () => {
    const h = setup();
    const started = await h.remote.signIn(h.alice.user.id, {
      catalogue: "bokydo",
      address: "todo.example.com",
    });
    const authorize = new URL(started.authorizeUrl);
    expect(authorize.protocol).toBe("https:");
    expect(authorize.pathname).toBe("/oauth/authorize");
    expect(authorize.searchParams.get("response_type")).toBe("code");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe(
      "https://todo.example.com/mcp",
    );
    expect(authorize.searchParams.get("scope")).toContain("tasks:read");
    // The PKCE verifier never travels in the URL the browser opens.
    expect(started.authorizeUrl).not.toContain("code_verifier");

    const page = await h.callback(h.fake.consent(started.authorizeUrl));
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("Connected");
    expect(html).toContain("close this tab");

    const server = h.remote.list(h.alice.user.id)[0];
    expect(server?.status).toBe("connected");
    expect(server?.catalogueId).toBe("bokydo");
    expect(server?.address).toBe("https://todo.example.com/mcp");
    expect(server?.toolCount).toBe(BOKYDO_TOOLS.length);
    expect(server?.tools?.map((tool) => tool.name)).toContain(
      "mcp_bokydo_search_tasks",
    );
    // No token, no vault ref, no client id in the view the screen gets.
    expect(JSON.stringify(server)).not.toContain("bkd_at_");
    expect(JSON.stringify(server)).not.toContain("bkd_rt_");
    // The token pair is one sealed vault secret, not a plain column.
    const row = h.storage.db
      .query<{ oauth_ref: string; vault_ref: string | null }, []>(
        "SELECT oauth_ref, vault_ref FROM mcp_connectors",
      )
      .get();
    expect(row?.oauth_ref).toMatch(/^vlt_/);
    expect(row?.vault_ref).toBeNull();
  });

  test("a ticked read runs with the access token and its result is framed", async () => {
    const { h, server } = await signedIn();
    expect(server.status).toBe("connected");
    const before = h.fake.requests.length;
    const bot = botWithTools(h.alice.bot, ["mcp_bokydo_search_tasks"]);
    const tool = h.remote
      .toolsFor(h.alice.user.id, bot)
      .find((t) => t.def.spec.name === "mcp_bokydo_search_tasks");
    expect(tool?.def.spec.risk).toBe("read");
    const result = await tool?.run({ query: "Call" }, h.context(bot));
    expect(result?.status).toBe("ok");
    expect(result?.output).toContain("<bokydo_data>");
    // Every request the call made carries the access token, to that one host only.
    const calls = h.fake.requests.slice(before);
    expect(calls.length).toBeGreaterThan(0);
    for (const request of calls) {
      expect(new URL(request.url).host).toBe("todo.example.com");
      expect(request.headers.authorization).toMatch(/^Bearer bkd_at_/);
    }
  });

  test("an expired access token refreshes once and the call succeeds", async () => {
    const { h, server } = await signedIn();
    h.fake.expireAccessTokens();
    h.advance(3_600_000 + 1);
    const bot = botWithTools(h.alice.bot, ["mcp_bokydo_search_tasks"]);
    const tool = h.remote.toolsFor(h.alice.user.id, bot)[0];
    const result = await tool?.run({ query: "Call" }, h.context(bot));
    expect(result?.status).toBe("ok");
    expect(h.fake.counts.refresh).toBe(1);
    expect(h.remote.list(h.alice.user.id)[0]?.status).toBe("connected");
    expect(h.remote.list(h.alice.user.id)[0]?.id).toBe(server.id);
    // The rotated refresh token is in the vault: a second refresh works.
    h.fake.expireAccessTokens();
    h.advance(3_600_000 + 1);
    const again = await tool?.run({ query: "Call" }, h.context(bot));
    expect(again?.status).toBe("ok");
    expect(h.fake.counts.refresh).toBe(2);
  });

  test("calls that find the token expired at the same moment share one refresh (Sol, #515)", async () => {
    // Refresh tokens rotate and are single use: two refreshes in parallel would spend the
    // same one twice, and the loser would see a dead grant and say Sign in again.
    const { h } = await signedIn();
    h.fake.expireAccessTokens();
    h.advance(3_600_000 + 1);
    const bot = botWithTools(h.alice.bot, ["mcp_bokydo_search_tasks"]);
    const tool = h.remote.toolsFor(h.alice.user.id, bot)[0];
    if (!tool) throw new Error("no tool");
    const results = await Promise.all(
      [1, 2, 3].map(() => tool.run({ query: "Call" }, h.context(bot))),
    );
    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
    expect(h.fake.counts.refresh).toBe(1);
    expect(h.remote.list(h.alice.user.id)[0]?.status).toBe("connected");
  });

  test("a 401 on a token that hasn't expired yet refreshes once and retries", async () => {
    const { h } = await signedIn();
    // The access token is revoked early; the clock has not moved, so the row still says it
    // is valid and the 401 is what triggers the refresh.
    h.fake.expireAccessTokens();
    const bot = botWithTools(h.alice.bot, ["mcp_bokydo_search_tasks"]);
    const tool = h.remote.toolsFor(h.alice.user.id, bot)[0];
    const result = await tool?.run({ query: "Call" }, h.context(bot));
    expect(result?.status).toBe("ok");
    expect(h.fake.counts.refresh).toBe(1);
    expect(h.remote.list(h.alice.user.id)[0]?.status).toBe("connected");
  });

  test("a dead grant says Sign in again once, and a new sign-in reconnects it", async () => {
    const { h, server } = await signedIn();
    h.fake.revokeRefreshTokens();
    h.advance(3_600_000 + 1);
    const bot = botWithTools(h.alice.bot, ["mcp_bokydo_search_tasks"]);
    const tool = h.remote.toolsFor(h.alice.user.id, bot)[0];
    const failed = await tool?.run({ query: "Call" }, h.context(bot));
    expect(failed?.status).toBe("error");
    const signedOut = h.remote.list(h.alice.user.id)[0];
    expect(signedOut?.status).toBe("needs_sign_in");
    expect(signedOut?.lastError).toContain("Sign in again");
    expect(h.fake.counts.refresh).toBe(1);

    // No loop: another call does not try the dead refresh token again.
    const second = await tool?.run({ query: "Call" }, h.context(bot));
    expect(second?.status).toBe("error");
    expect(h.fake.counts.refresh).toBe(1);

    const started = await h.remote.signIn(h.alice.user.id, { id: server.id });
    const page = await h.callback(h.fake.consent(started.authorizeUrl));
    expect(page.status).toBe(200);
    const back = h.remote.list(h.alice.user.id)[0];
    expect(back?.status).toBe("connected");
    expect(back?.id).toBe(server.id);
    const worked = await tool?.run({ query: "Call" }, h.context(bot));
    expect(worked?.status).toBe("ok");
  });

  test("the callback's event carries the connected server to the owner's stream", async () => {
    const { h } = await signedIn();
    const changed = h.events.filter(
      (event) => event.type === "mcpServer.changed",
    );
    expect(changed).toHaveLength(1);
    const data = changed[0]?.data as { server?: { status?: string } };
    expect(data.server?.status).toBe("connected");
  });

  test("BokyDo's tile keeps the token path for a headless setup", async () => {
    const h = setup();
    // The same fake is behind an access token; a PAT is a different credential, so this
    // path is the existing CN-01a one and the fake refuses it: nothing is saved.
    await expect(
      h.remote.add(h.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
        token: "bkd_pat_headless",
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    // A tokenless add starts the sign-in instead of failing.
    const result = await h.remote.addOrSignIn(h.alice.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    expect("authorizeUrl" in result).toBe(true);
  });

  test("the token pair, verifier and code are in no log line", async () => {
    const { h } = await signedIn();
    const joined = h.logs.join("\n");
    expect(joined).not.toContain("bkd_at_");
    expect(joined).not.toContain("bkd_rt_");
    expect(joined).not.toContain("bkac_");
    expect(joined).not.toContain("code_verifier");
  });
});
