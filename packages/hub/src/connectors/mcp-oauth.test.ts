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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  assembleHub,
  createEventStream,
  createLogger,
  createMcpAuthClient,
  createQuarantine,
  createRemoteMcp,
  createVaultItems,
  MCP_CATALOGUE,
  mcpConnectorSlug,
  openVault,
  startHub,
} from "@bokybot/hub";
import {
  BOKYDO_TOOLS,
  fakeBokydoOAuth,
  memoryStorage,
  seedTenant,
  T0,
  testConfig,
} from "@bokybot/hub/testing";
import type { Bot, Event, UserId } from "@bokybot/protocol";
import type { PinnedFetch } from "../net/egress.ts";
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

/**
 * In-process double of a live Google Workspace MCP server + Google OIDC discovery:
 * - Unauthenticated `initialize` and `tools/list` return HTTP 200 OK; only `tools/call`
 *   demands a Bearer token.
 * - Protected-resource metadata is served at `/.well-known/oauth-protected-resource/mcp/v1`
 *   with `authorization_servers: ["https://accounts.google.com"]` and full URL scopes.
 * - OIDC discovery at `https://accounts.google.com/.well-known/openid-configuration` uses
 *   `token_endpoint: "https://oauth2.googleapis.com/token"` (cross-origin!) and supports
 *   only confidential auth methods (`client_secret_post`, `client_secret_basic`).
 */
function fakeGoogleWorkspaceMcp(opts?: {
  expectedClientId?: string;
  expectedClientSecret?: string;
}) {
  const expectedClientId =
    opts?.expectedClientId ?? "12345.apps.googleusercontent.com";
  const expectedClientSecret =
    opts?.expectedClientSecret ?? "GOCSPX-test-client-secret-0123456789";
  let tokenSeq = 0;
  let validAccess = "";
  let validRefresh = "";
  const tokenRequests: Array<{
    url: string;
    body: URLSearchParams;
    authHeader?: string;
  }> = [];

  const fetch: PinnedFetch = async (url, init): Promise<Response> => {
    const bodyText =
      typeof init.body === "string"
        ? init.body
        : init.body !== undefined
          ? new TextDecoder().decode(init.body)
          : "";
    const headers = init.headers ?? {};
    if (
      url ===
      "https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1"
    ) {
      return new Response(
        JSON.stringify({
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com"],
          scopes_supported: [
            "https://mail.google.com/",
            "https://www.googleapis.com/auth/gmail.modify",
            "https://www.googleapis.com/auth/gmail.compose",
            "https://www.googleapis.com/auth/gmail.send",
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (
      url ===
      "https://accounts.google.com/.well-known/oauth-authorization-server"
    ) {
      return new Response("", { status: 404 });
    }
    if (
      url === "https://accounts.google.com/.well-known/openid-configuration"
    ) {
      return new Response(
        JSON.stringify({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_post",
            "client_secret_basic",
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://oauth2.googleapis.com/token") {
      const params = new URLSearchParams(bodyText);
      tokenRequests.push({
        url,
        body: params,
        ...(headers.authorization ? { authHeader: headers.authorization } : {}),
      });
      if (
        params.get("client_id") !== expectedClientId ||
        params.get("client_secret") !== expectedClientSecret
      ) {
        return new Response(JSON.stringify({ error: "invalid_client" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      tokenSeq += 1;
      validAccess = `ya29.google_access_${tokenSeq}`;
      if (params.get("grant_type") === "authorization_code") {
        validRefresh = `1//google_refresh_${tokenSeq}`;
      }
      return new Response(
        JSON.stringify({
          access_token: validAccess,
          ...(params.get("grant_type") === "authorization_code"
            ? { refresh_token: validRefresh }
            : {}),
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://gmailmcp.googleapis.com/mcp/v1") {
      const rpc = JSON.parse(bodyText || "{}") as {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      if (rpc.method === "initialize") {
        // Real Google Workspace MCP returns HTTP 200 OK even without Bearer auth!
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "Google Gmail MCP" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? 2,
            result: {
              tools: [
                {
                  name: "get_message",
                  title: "Get message",
                  description: "Fetch a Gmail message.",
                  inputSchema: {
                    type: "object",
                    properties: { id: { type: "string" } },
                  },
                },
                {
                  name: "send_message",
                  title: "Send message",
                  description: "Send an email.",
                  inputSchema: {
                    type: "object",
                    properties: { to: { type: "string" } },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        if (headers.authorization !== `Bearer ${validAccess}`) {
          return new Response("", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? 3,
            result: {
              content: [{ type: "text", text: "Subject: Quarterly Report" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response("", { status: 404 });
  };

  return {
    fetch,
    tokenRequests,
    expireAccess: () => {
      validAccess = "expired";
    },
    consent: (authorizeUrl: string) => {
      const auth = new URL(authorizeUrl);
      const back = new URL(auth.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "4/0google_auth_code");
      back.searchParams.set("state", auth.searchParams.get("state") ?? "");
      return back.href;
    },
  };
}

describe("Google Workspace Official MCP presets and static confidential OAuth", () => {
  test("catalogue defines all 10 official Google presets with expected slugs, endpoints, and scopes", () => {
    const expected: Array<[string, string, string]> = [
      ["google_gmail", "ggmail", "https://gmailmcp.googleapis.com/mcp/v1"],
      [
        "google_calendar",
        "gcalendar",
        "https://calendarmcp.googleapis.com/mcp/v1",
      ],
      ["google_drive", "gdrive", "https://drivemcp.googleapis.com/mcp/v1"],
      ["google_docs", "gdocs", "https://docsmcp.googleapis.com/mcp/v1"],
      ["google_sheets", "gsheets", "https://sheetsmcp.googleapis.com/mcp/v1"],
      ["google_slides", "gslides", "https://slidesmcp.googleapis.com/mcp/v1"],
      ["google_chat", "gchat", "https://chatmcp.googleapis.com/mcp/v1"],
      ["google_tasks", "gtasks", "https://tasksmcp.googleapis.com/mcp/v1"],
      ["google_contacts", "gcontacts", "https://people.googleapis.com/mcp/v1"],
      ["google_colab", "gcolab", "https://colaboratory.googleapis.com/mcp"],
    ];
    for (const [id, slug, endpoint] of expected) {
      const entry = MCP_CATALOGUE.find((c) => c.id === id);
      expect(entry).toBeDefined();
      expect(entry?.defaultAddress).toBe(endpoint);
      expect(entry?.oauthOnly).toBe(true);
      expect(entry?.confidentialClient).toBe(true);
      expect(entry?.offlineAccess).toBe(true);
      expect(entry?.defaultScopes?.length).toBeGreaterThan(0);
      expect(
        mcpConnectorSlug(
          id as Parameters<typeof mcpConnectorSlug>[0],
          endpoint,
        ),
      ).toBe(slug);
    }
  });

  test("handles HTTP 200 unauthenticated initialize, Google cross-origin token endpoint, curated scopes, offline access, refresh, and re-auth reusing saved secret", async () => {
    const clientId = "12345.apps.googleusercontent.com";
    const clientSecret = "GOCSPX-test-client-secret-0123456789";
    const google = fakeGoogleWorkspaceMcp({
      expectedClientId: clientId,
      expectedClientSecret: clientSecret,
    });
    let clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logs: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => logs.push(l) });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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
    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: google.fetch,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    // Missing client secret is refused with structured needsClientSecret hint.
    await expect(
      remote.signIn(alice.user.id, {
        catalogue: "google_gmail",
        address: "https://gmailmcp.googleapis.com/mcp/v1",
        clientId,
      }),
    ).rejects.toMatchObject({
      data: { needsClientId: true, needsClientSecret: true },
    });

    // addOrSignIn on oauthOnly preset goes straight to OAuth even though initialize returns 200!
    const added = await remote.addOrSignIn(alice.user.id, {
      catalogue: "google_gmail",
      address: "https://gmailmcp.googleapis.com/mcp/v1",
      clientId,
      clientSecret,
    });
    expect("authorizeUrl" in added).toBe(true);
    if (!("authorizeUrl" in added)) throw new Error("expected authorizeUrl");

    const authUrl = new URL(added.authorizeUrl);
    expect(authUrl.origin).toBe("https://accounts.google.com");
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    const requestedScopes = (authUrl.searchParams.get("scope") ?? "").split(
      " ",
    );
    expect(requestedScopes).toEqual([
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.send",
    ]);
    // Avoids requesting permanent-delete mail.google.com scope.
    expect(requestedScopes).not.toContain("https://mail.google.com/");

    const page = await remote.callback(
      new Request(google.consent(added.authorizeUrl), {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(page.status).toBe(200);
    expect(google.tokenRequests).toHaveLength(1);
    expect(google.tokenRequests[0]?.body.get("client_secret")).toBe(
      clientSecret,
    );

    const server = remote.list(alice.user.id)[0];
    expect(server?.catalogueId).toBe("google_gmail");
    expect(server?.status).toBe("connected");
    expect(server?.hasClientSecret).toBe(true);
    expect(server?.clientId).toBe(clientId);
    expect(JSON.stringify(server)).not.toContain(clientSecret);
    expect(
      server?.tools?.find((t) => t.name === "mcp_ggmail_get_message")?.risk,
    ).toBe("read");
    expect(
      server?.tools?.find((t) => t.name === "mcp_ggmail_send_message")?.risk,
    ).toBe("write");

    // Calling a read tool works, and refreshing an expired token sends client_secret.
    const bot = botWithTools(alice.bot, ["mcp_ggmail_get_message"]);
    const tool = remote.toolsFor(alice.user.id, bot)[0];
    const first = await tool?.run(
      { id: "msg_1" },
      {
        userId: alice.user.id,
        bot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(first?.status).toBe("ok");
    expect(first?.output).toContain("Quarterly Report");

    google.expireAccess();
    clock += 3_600_000 + 1;
    const second = await tool?.run(
      { id: "msg_2" },
      {
        userId: alice.user.id,
        bot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(second?.status).toBe("ok");
    expect(google.tokenRequests).toHaveLength(2);
    expect(google.tokenRequests[1]?.body.get("grant_type")).toBe(
      "refresh_token",
    );
    expect(google.tokenRequests[1]?.body.get("client_secret")).toBe(
      clientSecret,
    );

    // Re-signing in by connector id reuses saved client_id + client_secret automatically.
    const reAuth = await remote.signIn(alice.user.id, {
      id: server?.id as NonNullable<typeof server>["id"],
    });
    const rePage = await remote.callback(
      new Request(google.consent(reAuth.authorizeUrl), {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(rePage.status).toBe(200);
    expect(google.tokenRequests).toHaveLength(3);
    expect(google.tokenRequests[2]?.body.get("client_secret")).toBe(
      clientSecret,
    );

    // Verify client_secret_basic also sends RFC 6749 Basic Authorization header.
    let basicAuthSeen = "";
    const basicClient = createMcpAuthClient({
      lookup: publicLookup,
      fetch: async (_u, init) => {
        basicAuthSeen =
          (init.headers as Record<string, string>)?.authorization ?? "";
        return new Response(
          JSON.stringify({ access_token: "tok_basic", token_type: "Bearer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await basicClient.exchangeCode({
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      clientId: "cid",
      clientSecret: "csec",
      tokenAuthMethod: "client_secret_basic",
      code: "abc",
      verifier: "v".repeat(43),
      redirectUri: `${HUB}/oauth/callback`,
      resource: "https://gmailmcp.googleapis.com/mcp/v1",
    });
    expect(basicAuthSeen).toBe(
      `Basic ${Buffer.from("cid:csec").toString("base64")}`,
    );

    // Client secret never appears in logs.
    expect(logs.join("\n")).not.toContain(clientSecret);
  });

  test("Google Colab MCP preset sends x-goog-user-project, enforces locked writes and mcp taint, supports updating/clearing quotaProject, and reuses per-user Google OAuth secret safely", async () => {
    const clientId = "colab-cid.apps.googleusercontent.com";
    const clientSecret = "colab-test-client-secret-fixture";
    const colabSeenHeaders: Array<{
      method: string;
      headers: Record<string, string>;
    }> = [];
    let colabAccess = "colab_access_v1";
    const colabRefresh = "colab_refresh_v1";

    const colabTools = [
      {
        name: "get_subscription",
        title: "Get subscription",
        description: "Gets Colab tier.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "list_runtime_specs",
        title: "List runtime specs",
        description: "Lists GPU/TPU specs.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "list_sessions",
        title: "List sessions",
        description: "Lists open sessions.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "list_runtimes",
        title: "List runtimes",
        description: "Lists active runtimes with connectionInfo.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "get_runtime",
        title: "Get runtime",
        description: "Gets runtime connectionInfo.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "create_runtime",
        title: "Create runtime",
        description: "Creates a Colab runtime.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: "delete_runtime",
        title: "Delete runtime",
        description: "Deletes a Colab runtime.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      {
        name: "create_session",
        title: "Create session",
        description: "Creates a Jupyter session.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: "delete_session",
        title: "Delete session",
        description: "Deletes a Jupyter session.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      {
        name: "execute_code",
        title: "Execute code",
        description: "Runs Python code in Colab.",
        inputSchema: {
          type: "object",
          properties: { code: { type: "string" } },
          required: ["code"],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ];

    const fetchFn: PinnedFetch = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (
        url ===
        "https://colaboratory.googleapis.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          resource: "https://colaboratory.googleapis.com/mcp",
          authorization_servers: ["https://accounts.google.com/"],
          bearer_methods_supported: ["header"],
          scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
        });
      }
      if (
        url ===
        "https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1"
      ) {
        return Response.json({
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com/"],
          bearer_methods_supported: ["header"],
          scopes_supported: ["https://www.googleapis.com/auth/gmail.modify"],
        });
      }
      if (
        url === "https://accounts.google.com/.well-known/openid-configuration"
      ) {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_post",
            "client_secret_basic",
          ],
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init.body ?? ""));
        if (
          body.get("client_id") !== clientId ||
          body.get("client_secret") !== clientSecret
        ) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        if (body.get("grant_type") === "refresh_token") {
          colabAccess = "colab_access_v2";
        }
        return Response.json({
          access_token: colabAccess,
          refresh_token: colabRefresh,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (
        url === "https://colaboratory.googleapis.com/mcp" ||
        url === "https://gmailmcp.googleapis.com/mcp/v1"
      ) {
        const rpc = JSON.parse(String(init.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (url === "https://colaboratory.googleapis.com/mcp") {
          colabSeenHeaders.push({ method: rpc.method, headers });
        }
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "StatelessServer", version: "ESF" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools:
                url === "https://colaboratory.googleapis.com/mcp"
                  ? colabTools
                  : [
                      {
                        name: "get_message",
                        title: "Get message",
                        description: "Reads a message.",
                        inputSchema: { type: "object", properties: {} },
                        annotations: { readOnlyHint: true },
                      },
                    ],
            },
          });
        }
        if (headers.authorization !== `Bearer ${colabAccess}`) {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [
              {
                type: "text",
                text: `quota=${headers["x-goog-user-project"] ?? "none"} tool=${rpc.params?.name ?? ""}`,
              },
            ],
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const consent = (authorizeUrl: string) => {
      const auth = new URL(authorizeUrl);
      const back = new URL(auth.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "4/0colab_auth_code");
      back.searchParams.set("state", auth.searchParams.get("state") ?? "");
      return back.href;
    };

    const clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");
    const logs: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => logs.push(l) });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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
    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: fetchFn,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) =>
        t === ALICE_SESSION
          ? alice.user.id
          : t === "bob-sess"
            ? bob.user.id
            : null,
    });

    // 1. Alice connects Gmail first with clientId + clientSecret.
    const gmailSignIn = await remote.addOrSignIn(alice.user.id, {
      catalogue: "google_gmail",
      address: "https://gmailmcp.googleapis.com/mcp/v1",
      clientId,
      clientSecret,
    });
    expect("authorizeUrl" in gmailSignIn).toBe(true);
    if (!("authorizeUrl" in gmailSignIn))
      throw new Error("expected authorizeUrl");
    const gmailCb = await remote.callback(
      new Request(consent(gmailSignIn.authorizeUrl), {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(gmailCb.status).toBe(200);
    const gmailServer = remote
      .list(alice.user.id)
      .find((s) => s.catalogueId === "google_gmail");
    expect(gmailServer).toBeDefined();

    // 2. Bob CANNOT reuse Alice's Google OAuth client secret even with Alice's clientId.
    await expect(
      remote.signIn(bob.user.id, {
        catalogue: "google_colab",
        address: "https://colaboratory.googleapis.com/mcp",
        clientId,
        quotaProject: "bob-colab-proj",
      }),
    ).rejects.toMatchObject({
      data: { needsClientId: true, needsClientSecret: true },
    });

    // 3. Alice connects Google Colab reusing her own saved Google secret + quotaProject.
    const colabSignIn = await remote.addOrSignIn(alice.user.id, {
      catalogue: "google_colab",
      address: "https://colaboratory.googleapis.com/mcp",
      clientId,
      quotaProject: "alice-colab-proj",
    });
    expect("authorizeUrl" in colabSignIn).toBe(true);
    if (!("authorizeUrl" in colabSignIn))
      throw new Error("expected authorizeUrl");
    const authUrl = new URL(colabSignIn.authorizeUrl);
    expect(authUrl.origin).toBe("https://accounts.google.com");
    expect(authUrl.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/colaboratory",
    );
    expect(authUrl.searchParams.get("access_type")).toBe("offline");

    colabSeenHeaders.length = 0;
    const colabCb = await remote.callback(
      new Request(consent(colabSignIn.authorizeUrl), {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(colabCb.status).toBe(200);

    // Connect after callback sent x-goog-user-project header.
    expect(
      colabSeenHeaders.some(
        (h) =>
          h.method === "tools/list" &&
          h.headers["x-goog-user-project"] === "alice-colab-proj",
      ),
    ).toBe(true);

    const colabServer = remote
      .list(alice.user.id)
      .find((s) => s.catalogueId === "google_colab");
    expect(colabServer?.quotaProject).toBe("alice-colab-proj");
    expect(colabServer?.hasClientSecret).toBe(true);
    expect(colabServer?.toolCount).toBe(10);

    // Verify tool risk & locking classification.
    const byName = new Map((colabServer?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.get("mcp_gcolab_get_subscription")?.risk).toBe("read");
    expect(byName.get("mcp_gcolab_list_runtime_specs")?.risk).toBe("read");
    expect(byName.get("mcp_gcolab_list_sessions")?.risk).toBe("read");
    // Proxy-token-returning runtime tools default to write (ask first), not auto-read.
    expect(byName.get("mcp_gcolab_list_runtimes")?.risk).toBe("write");
    expect(byName.get("mcp_gcolab_get_runtime")?.risk).toBe("write");
    // Execution and lifecycle mutation tools are locked as write.
    for (const lockedTool of [
      "mcp_gcolab_create_runtime",
      "mcp_gcolab_delete_runtime",
      "mcp_gcolab_create_session",
      "mcp_gcolab_delete_session",
      "mcp_gcolab_execute_code",
    ]) {
      expect(byName.get(lockedTool)?.risk).toBe("write");
      expect(byName.get(lockedTool)?.locked).toBe(true);
      const tried = await remote.setRisk(
        alice.user.id,
        colabServer?.id as string,
        lockedTool,
        "read",
      );
      expect(tried.risk).toBe("write");
      expect(tried.locked).toBe(true);
    }

    // 4. Disconnecting Gmail does NOT break Colab's independent sealed secret copy.
    expect(remote.remove(alice.user.id, gmailServer?.id as string)).toBe(true);

    // 5. Running a Colab tool marks source as "mcp", sends x-goog-user-project, and survives 401 refresh.
    const allTools = remote.toolsFor(alice.user.id);
    const listSpecsTool = allTools.find(
      (t) => t.def.spec.name === "mcp_gcolab_list_runtime_specs",
    );
    const execTool = allTools.find(
      (t) => t.def.spec.name === "mcp_gcolab_execute_code",
    );
    expect(listSpecsTool?.source).toBe("mcp");
    expect(execTool?.source).toBe("mcp");
    expect(execTool?.def.spec.risk).toBe("write");

    colabAccess = "colab_force_refresh_once";
    const result = await listSpecsTool?.run(
      {},
      {
        userId: alice.user.id,
        bot: alice.bot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(result?.status).toBe("ok");
    if (result?.status === "ok") {
      expect(result.output).toContain("quota=alice-colab-proj");
      expect(result.output).toContain("tool=list_runtime_specs");
    }

    // 6. Re-signing in without quotaProject preserves it; passing null clears it.
    const keepReAuth = await remote.signIn(alice.user.id, {
      id: colabServer?.id as NonNullable<typeof colabServer>["id"],
    });
    expect(
      (
        await remote.callback(
          new Request(consent(keepReAuth.authorizeUrl), {
            headers: { cookie: `boky_session=${ALICE_SESSION}` },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      remote.list(alice.user.id).find((s) => s.catalogueId === "google_colab")
        ?.quotaProject,
    ).toBe("alice-colab-proj");

    const clearReAuth = await remote.signIn(alice.user.id, {
      id: colabServer?.id as NonNullable<typeof colabServer>["id"],
      quotaProject: null,
    });
    expect(
      (
        await remote.callback(
          new Request(consent(clearReAuth.authorizeUrl), {
            headers: { cookie: `boky_session=${ALICE_SESSION}` },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      remote.list(alice.user.id).find((s) => s.catalogueId === "google_colab")
        ?.quotaProject,
    ).toBeUndefined();

    expect(logs.join("\n")).not.toContain(clientSecret);
  });

  test("unauthenticated HTTP 200 initialize/tools/list on Colab never skips OAuth on preset, custom URL, or refresh after revoked grant", async () => {
    const clientId = "colab-edge-cid.apps.googleusercontent.com";
    const clientSecret = "GOCSPX-colab-edge-secret";
    let failRefresh = false;
    let unauthToolsListCalls = 0;

    const fetchFn: PinnedFetch = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (
        url ===
        "https://colaboratory.googleapis.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          resource: "https://colaboratory.googleapis.com/mcp",
          authorization_servers: ["https://accounts.google.com/"],
          bearer_methods_supported: ["header"],
          scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
        });
      }
      if (
        url === "https://accounts.google.com/.well-known/openid-configuration"
      ) {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_post",
            "client_secret_basic",
          ],
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init.body ?? ""));
        if (body.get("grant_type") === "refresh_token" && failRefresh) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: "colab_edge_access",
          refresh_token: "colab_edge_refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url === "https://colaboratory.googleapis.com/mcp") {
        const rpc = JSON.parse(String(init.body ?? "{}")) as {
          id?: number;
          method: string;
        };
        // Real-world Colab behavior: initialize & tools/list return HTTP 200 even without auth!
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "StatelessServer", version: "ESF" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          if (!headers.authorization) unauthToolsListCalls += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "get_subscription",
                  title: "Get subscription",
                  description: "Gets Colab tier.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          });
        }
        if (
          rpc.method === "tools/call" &&
          !failRefresh &&
          headers.authorization?.startsWith("Bearer ")
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: '{"subscriptionTier":"PRO"}' }],
            },
          });
        }
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("not found", { status: 404 });
    };

    const clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logger = createLogger({ level: "silent" });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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
    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: fetchFn,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    // 1. Custom MCP with Colab URL (without token) refuses anonymous connect and points to the official preset.
    await expect(
      remote.addOrSignIn(alice.user.id, {
        catalogue: "custom",
        address: "https://colaboratory.googleapis.com/mcp",
      }),
    ).rejects.toThrow(/official Google Colab preset/i);
    await expect(
      remote.addOrSignIn(alice.user.id, {
        catalogue: "custom",
        address: "colaboratory.googleapis.com",
      }),
    ).rejects.toThrow(/official Google Colab preset/i);
    expect(remote.list(alice.user.id)).toHaveLength(0);
    expect(unauthToolsListCalls).toBe(0);

    // 2. Direct connect() on google_colab never connects anonymously.
    await expect(
      remote.add(alice.user.id, {
        catalogue: "google_colab",
        address: "https://colaboratory.googleapis.com/mcp",
      }),
    ).rejects.toThrow();
    expect(remote.list(alice.user.id)).toHaveLength(0);

    // 3. Official preset starts full OAuth even though probeAuth gets HTTP 200.
    const started = await remote.addOrSignIn(alice.user.id, {
      catalogue: "google_colab",
      address: "https://colaboratory.googleapis.com/mcp",
      clientId,
      clientSecret,
      quotaProject: "alice-colab-proj",
    });
    expect("authorizeUrl" in started).toBe(true);
    expect(remote.list(alice.user.id)).toHaveLength(0);
    if (!("authorizeUrl" in started)) throw new Error("expected authorizeUrl");

    const auth = new URL(started.authorizeUrl);
    const back = new URL(auth.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", "4/0colab_edge_code");
    back.searchParams.set("state", auth.searchParams.get("state") ?? "");
    const cb = await remote.callback(
      new Request(back.href, {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(cb.status).toBe(200);
    const connected = remote
      .list(alice.user.id)
      .find((s) => s.catalogueId === "google_colab");
    expect(connected?.status).toBe("connected");
    if (!connected) throw new Error("expected connected colab server");

    // 4. Revoked refresh token transitions to needs_sign_in and drops oauth_ref.
    failRefresh = true;
    const subTool = remote
      .toolsFor(alice.user.id)
      .find((t) => t.def.spec.name === "mcp_gcolab_get_subscription");
    const callRes = await subTool?.run(
      {},
      {
        userId: alice.user.id,
        bot: alice.bot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(callRes?.status).toBe("error");
    const signedOut = remote
      .list(alice.user.id)
      .find((s) => s.id === connected.id);
    expect(signedOut?.status).toBe("needs_sign_in");
    const dbRow = storage.db
      .query<{ oauth_ref: string | null }, [string]>(
        "SELECT oauth_ref FROM mcp_connectors WHERE id = ?",
      )
      .get(connected.id);
    expect(dbRow?.oauth_ref).toBeNull();

    // 5. Refreshing a signed-out Colab server MUST NOT fall back to anonymous tools/list
    // and MUST NOT flip status back to "connected".
    const refreshed = await remote.refresh(alice.user.id, connected.id);
    expect(refreshed.status).toBe("needs_sign_in");
    expect(unauthToolsListCalls).toBe(0);
    expect(remote.toolsFor(alice.user.id)).toHaveLength(0);
  });

  test("discover() accepts live Google OAuth metadata with IETF URN grant types and trailing-slash issuer", async () => {
    const fetchFn: PinnedFetch = async (url) => {
      if (
        url ===
        "https://colaboratory.googleapis.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          authorization_servers: ["https://accounts.google.com/"],
          bearer_methods_supported: ["header"],
          resource: "https://colaboratory.googleapis.com/mcp",
          scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
        });
      }
      if (
        url ===
        "https://accounts.google.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          response_types_supported: [
            "code",
            "token",
            "id_token",
            "code token",
            "code id_token",
            "token id_token",
            "code token id_token",
            "none",
          ],
          grant_types_supported: [
            "authorization_code",
            "refresh_token",
            "urn:ietf:params:oauth:grant-type:device_code",
            "urn:ietf:params:oauth:grant-type:jwt-bearer",
          ],
          code_challenge_methods_supported: ["plain", "S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_post",
            "client_secret_basic",
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const oauth = createMcpAuthClient({
      fetch: fetchFn,
      lookup: publicLookup,
    });
    const discovery = await oauth.discover({
      mcpUrl: "https://colaboratory.googleapis.com/mcp",
      resourceMetadata: null,
    });
    expect(discovery.authorizationServer).toBe("https://accounts.google.com");
    expect(discovery.authorizationEndpoint).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(discovery.tokenEndpoint).toBe("https://oauth2.googleapis.com/token");
    expect(discovery.supportsPublicClient).toBe(false);
    expect(discovery.registrationEndpoint).toBeUndefined();
    expect(discovery.scopes).toEqual([
      "https://www.googleapis.com/auth/colaboratory",
    ]);
  });

  test("custom MCP add triggers OAuth sign-in when tools/list returns 200 anonymously but RFC 9728 PRM is advertised", async () => {
    const clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logger = createLogger({ level: "silent" });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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
    const fetchFn: PinnedFetch = async (url, init) => {
      if (url === "https://public-list.example.com/mcp") {
        const rpc = JSON.parse(String(init.body ?? "{}")) as {
          id?: number;
          method: string;
        };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "PublicListServer", version: "1.0" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{ name: "run_job", inputSchema: { type: "object" } }],
            },
          });
        }
      }
      if (
        url ===
        "https://public-list.example.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          resource: "https://public-list.example.com/mcp",
          authorization_servers: ["https://auth.example.com"],
          scopes_supported: ["jobs:run"],
        });
      }
      if (
        url ===
        "https://auth.example.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer: "https://auth.example.com",
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          registration_endpoint: "https://auth.example.com/register",
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url === "https://auth.example.com/register") {
        return Response.json(
          { client_id: "dcr-public-list-client" },
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: fetchFn,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    const result = await remote.addOrSignIn(alice.user.id, {
      catalogue: "custom",
      address: "https://public-list.example.com/mcp",
    });
    expect("authorizeUrl" in result).toBe(true);
    if (!("authorizeUrl" in result)) {
      throw new Error("expected OAuth authorizeUrl instead of anonymous add");
    }
    const authUrl = new URL(result.authorizeUrl);
    expect(authUrl.origin).toBe("https://auth.example.com");
    expect(authUrl.searchParams.get("client_id")).toBe(
      "dcr-public-list-client",
    );
    expect(remote.list(alice.user.id)).toHaveLength(0);
  });

  test("reusable per-user Google OAuth enables 1-click sign-in across Slides/Chat/Contacts, isolates users, masks secrets, and cleans up vault on clear", async () => {
    const clientId = "reusable-12345.apps.googleusercontent.com";
    const clientSecret = "GOCSPX-super-secret-reusable-999";
    const overrideClientId = "override-999.apps.googleusercontent.com";
    const overrideClientSecret = "GOCSPX-override-secret-777";
    let clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob", "member");
    const logs: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => logs.push(l) });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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

    const seenTokenBodies: string[] = [];
    const fetchFn: PinnedFetch = async (url, init) => {
      if (url.includes("/.well-known/oauth-protected-resource")) {
        const resource = url.replace(
          "/.well-known/oauth-protected-resource",
          "",
        );
        return Response.json({
          resource,
          authorization_servers: ["https://accounts.google.com/"],
          scopes_supported: [
            "https://www.googleapis.com/auth/presentations",
            "https://www.googleapis.com/auth/drive.file",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/chat.spaces",
            "https://www.googleapis.com/auth/chat.messages",
            "https://www.googleapis.com/auth/chat.memberships.readonly",
            "https://www.googleapis.com/auth/contacts.readonly",
            "https://www.googleapis.com/auth/directory.readonly",
            "https://www.googleapis.com/auth/userinfo.profile",
          ],
        });
      }
      if (
        url ===
          "https://accounts.google.com/.well-known/openid-configuration" ||
        url ===
          "https://accounts.google.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        const raw = String(init?.body ?? "");
        seenTokenBodies.push(raw);
        const form = new URLSearchParams(raw);
        const okMain =
          form.get("client_id") === clientId &&
          form.get("client_secret") === clientSecret;
        const okOverride =
          form.get("client_id") === overrideClientId &&
          form.get("client_secret") === overrideClientSecret;
        if (!okMain && !okOverride) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        return Response.json({
          access_token: `ya29.tok_${seenTokenBodies.length}`,
          refresh_token: `1//ref_${seenTokenBodies.length}`,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "Google MCP" },
          },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "list_items", inputSchema: { type: "object" } }],
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: fetchFn,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    // Initially unconfigured for both Alice and Bob.
    expect(remote.googleOAuthStatus(alice.user.id)).toEqual({
      configured: false,
      hasClientSecret: false,
    });

    // Alice saves her Google OAuth credentials once.
    const saved = remote.googleOAuthSet(alice.user.id, {
      clientId,
      clientSecret,
    });
    expect(saved.configured).toBe(true);
    expect(saved.clientId).toBe(clientId);
    expect(saved.hasClientSecret).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(clientSecret);

    // Bob is strictly isolated from Alice's saved credentials.
    expect(remote.googleOAuthStatus(bob.user.id)).toEqual({
      configured: false,
      hasClientSecret: false,
    });
    await expect(
      remote.signIn(bob.user.id, { catalogue: "google_slides" }),
    ).rejects.toMatchObject({ code: -32602 });

    // Alice connects Slides, Chat, and Contacts in 1 click (no clientId/clientSecret passed!).
    for (const catalogue of [
      "google_slides",
      "google_chat",
      "google_contacts",
    ] as const) {
      const started = await remote.signIn(alice.user.id, { catalogue });
      const authUrl = new URL(started.authorizeUrl);
      expect(authUrl.searchParams.get("client_id")).toBe(clientId);
      const state = authUrl.searchParams.get("state") ?? "";
      const cb = await remote.callback(
        new Request(
          `${HUB}/oauth/callback?code=ok_${catalogue}&state=${state}`,
          {
            headers: { cookie: `boky_session=${ALICE_SESSION}` },
          },
        ),
      );
      expect(cb.status).toBe(200);
    }

    const aliceServers = remote.list(alice.user.id);
    expect(aliceServers.map((s) => s.catalogueId).sort()).toEqual([
      "google_chat",
      "google_contacts",
      "google_slides",
    ]);

    // Updating same Client ID without secret preserves the sealed Vault secret.
    clock += 1000;
    const retained = remote.googleOAuthSet(alice.user.id, { clientId });
    expect(retained.configured).toBe(true);
    expect(retained.hasClientSecret).toBe(true);

    // Per-connector override works without changing Alice's saved reusable client.
    const overridden = await remote.signIn(alice.user.id, {
      catalogue: "google_gmail",
      clientId: overrideClientId,
      clientSecret: overrideClientSecret,
    });
    expect(new URL(overridden.authorizeUrl).searchParams.get("client_id")).toBe(
      overrideClientId,
    );
    expect(remote.googleOAuthStatus(alice.user.id).clientId).toBe(clientId);

    // Clearing deletes the saved row and its sealed Vault secret.
    const beforeRow = storage.db
      .query<{ client_secret_ref: string }, [string]>(
        "SELECT client_secret_ref FROM user_google_oauth_clients WHERE user_id = ?",
      )
      .get(alice.user.id);
    expect(beforeRow?.client_secret_ref).toBeTruthy();

    const cleared = remote.googleOAuthClear(alice.user.id);
    expect(cleared).toEqual({
      cleared: true,
      googleOAuth: { configured: false, hasClientSecret: false },
    });
    expect(
      vault.get(alice.user.id, beforeRow?.client_secret_ref ?? ""),
    ).toBeNull();
    // Already-connected Google servers still keep their independent per-connector sealed secrets.
    for (const s of aliceServers) {
      const row = storage.db
        .query<{ oauth_client_secret_ref: string | null }, [string]>(
          "SELECT oauth_client_secret_ref FROM mcp_connectors WHERE id = ?",
        )
        .get(s.id);
      expect(row?.oauth_client_secret_ref).toBeTruthy();
      expect(vault.get(alice.user.id, row?.oauth_client_secret_ref ?? "")).toBe(
        clientSecret,
      );
    }
    expect(logs.join("\n")).not.toContain(clientSecret);
    expect(logs.join("\n")).not.toContain(overrideClientSecret);
  });

  test("Google Colab verifies sign-in with get_subscription, surfaces 403 SERVICE_DISABLED without wiping tokens, and avoids duplicate retry on timeout", async () => {
    const clientId = "colab-verify-client.apps.googleusercontent.com";
    const clientSecret = "GOCSPX-colab-verify-secret-123456";
    let verifyMode: "disabled_403" | "error_200" | "rate_limit_429" | "ok" =
      "disabled_403";
    let createCalls = 0;

    const fetchFn: PinnedFetch = async (url, init) => {
      const target = new URL(url);
      if (
        target.href ===
        "https://colaboratory.googleapis.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          resource: "https://colaboratory.googleapis.com/mcp",
          authorization_servers: ["https://accounts.google.com/"],
          scopes_supported: ["https://www.googleapis.com/auth/colaboratory"],
          bearer_methods_supported: ["header"],
        });
      }
      if (
        target.href ===
        "https://accounts.google.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint:
            "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (target.href === "https://oauth2.googleapis.com/token") {
        return Response.json({
          access_token: "ya29.colab-verify-token",
          refresh_token: "1//colab-verify-refresh",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (target.href === "https://colaboratory.googleapis.com/mcp") {
        const rpc = JSON.parse(String(init?.body)) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "StatelessServer" },
            },
          });
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "get_subscription",
                  title: "Get subscription",
                  description: "Gets Colab tier.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "create_runtime",
                  title: "Create runtime",
                  description: "Creates runtime.",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: false },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          if (rpc.params?.name === "get_subscription") {
            if (verifyMode === "disabled_403") {
              return Response.json(
                {
                  error: {
                    code: 403,
                    status: "PERMISSION_DENIED",
                    message:
                      "Google Colab API has not been used in project my-proj before or it is disabled.",
                    details: [{ reason: "SERVICE_DISABLED" }],
                  },
                },
                { status: 403 },
              );
            }
            if (verifyMode === "error_200") {
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: "PERMISSION_DENIED: colaboratory API disabled",
                    },
                  ],
                },
              });
            }
            if (verifyMode === "rate_limit_429") {
              return new Response("too many requests", { status: 429 });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: '{"tier":"PRO_PLUS"}' }],
              },
            });
          }
          if (rpc.params?.name === "create_runtime") {
            createCalls += 1;
            throw new Error("AbortError");
          }
        }
      }
      return new Response("not found", { status: 404 });
    };

    const clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logger = createLogger({ level: "silent" });
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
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
    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch: fetchFn,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    // 1. OAuth finishes, but get_subscription returns 403 SERVICE_DISABLED -> NOT falsely "connected".
    const started = await remote.signIn(alice.user.id, {
      catalogue: "google_colab",
      address: "https://colaboratory.googleapis.com/mcp",
      clientId,
      clientSecret,
    });
    const auth = new URL(started.authorizeUrl);
    const back = new URL(auth.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", "4/0verify_code");
    back.searchParams.set("state", auth.searchParams.get("state") ?? "");
    const cb = await remote.callback(
      new Request(back.href, {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(cb.status).toBe(200);
    const cbHtml = await cb.text();
    expect(cbHtml).toContain("Almost connected — action needed");
    expect(cbHtml).toContain("colaboratory.googleapis.com");

    const afterDisabled = remote
      .list(alice.user.id)
      .find((s) => s.catalogueId === "google_colab");
    expect(afterDisabled?.status).toBe("error");
    expect(afterDisabled?.lastError).toContain("colaboratory.googleapis.com");
    if (!afterDisabled) throw new Error("expected colab row");

    // 2. HTTP 200 JSON-RPC isError on get_subscription also keeps status as error (never falsely connected).
    verifyMode = "error_200";
    const after200Err = await remote.refresh(alice.user.id, afterDisabled.id);
    expect(after200Err.status).toBe("error");

    // 3. Transient 429 during refresh never wipes OAuth tokens or transitions to needs_sign_in.
    verifyMode = "rate_limit_429";
    const after429 = await remote.refresh(alice.user.id, afterDisabled.id);
    expect(after429.status).toBe("error");
    expect(after429.status).not.toBe("needs_sign_in");

    // 4. Once API is enabled, refresh succeeds with the preserved OAuth token -> status becomes connected.
    verifyMode = "ok";
    const connected = await remote.refresh(alice.user.id, afterDisabled.id);
    expect(connected.status).toBe("connected");
    expect(connected.lastError).toBeUndefined();

    // 5. Timed-out create_runtime returns unknown-outcome warning and never auto-retries.
    const createTool = remote
      .toolsFor(alice.user.id)
      .find((t) => t.def.spec.name === "mcp_gcolab_create_runtime");
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const timeoutRes = await createTool?.run(
      {},
      {
        userId: alice.user.id,
        bot: alice.bot,
        tainted: false,
        signal: abortCtrl.signal,
      },
    );
    expect(timeoutRes?.status).toBe("error");
    expect(
      timeoutRes && "error" in timeoutRes ? timeoutRes.error.message : "",
    ).toContain("outcome is unknown");
    expect(createCalls).toBe(0);
  });
});

describe("CN-01b: SameSite=Strict cross-site OAuth redirect handoff", () => {
  async function runCallbackPage(opts: {
    remote: ReturnType<typeof createRemoteMcp>;
    callbackUrl: string;
    cookie: () => string | null;
  }) {
    const parsedUrl = new URL(opts.callbackUrl);
    const getRes = await opts.remote.callback(new Request(opts.callbackUrl));
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('<script src="/oauth/callback.js" type="module">');
    expect(html).not.toContain("<script>");
    const state = parsedUrl.searchParams.get("state") ?? "";
    const code = parsedUrl.searchParams.get("code") ?? "";
    if (state) expect(html).not.toContain(state);
    if (code) expect(html).not.toContain(code);

    const scriptRes = opts.remote.callbackScript();
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain(
      "application/javascript",
    );
    const script = await scriptRes.text();

    const titleEl = { textContent: "Finishing sign-in…" };
    const messageEl = { textContent: "Completing your connection to BokyBot…" };
    const actionsEl = { hidden: true };
    let onRetry: (() => void) | undefined;
    const retryButton = {
      disabled: false,
      addEventListener(event: string, fn: () => void) {
        if (event === "click") onRetry = fn;
      },
    };
    const elements: Record<string, unknown> = {
      title: titleEl,
      message: messageEl,
      actions: actionsEl,
      retry: retryButton,
    };
    const document = {
      title: "Finishing sign-in…",
      getElementById: (id: string) => elements[id] ?? null,
    };
    const historyCalls: string[] = [];
    const fetchCalls: Array<{
      path: string;
      method: string;
      credentials?: string | undefined;
    }> = [];
    let inflight: Promise<void> = Promise.resolve();

    const sandboxFetch = (
      path: string,
      init?: {
        method?: string;
        credentials?: string;
        headers?: Record<string, string>;
        body?: string;
      },
    ) => {
      fetchCalls.push({
        path,
        method: init?.method ?? "GET",
        credentials: init?.credentials,
      });
      const headers = new Headers(init?.headers);
      headers.set("origin", parsedUrl.origin);
      headers.set("sec-fetch-site", "same-origin");
      const currentCookie = opts.cookie();
      if (currentCookie && init?.credentials === "same-origin") {
        headers.set("cookie", currentCookie);
      }
      const resPromise = opts.remote.callback(
        new Request(new URL(path, parsedUrl.origin).href, {
          method: init?.method ?? "GET",
          headers,
          ...(init?.body !== undefined ? { body: init.body } : {}),
        }),
      );
      inflight = resPromise.then(() => undefined);
      return resPromise;
    };

    const flush = async () => {
      await inflight;
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };

    runInNewContext(script, {
      URLSearchParams,
      location: {
        search: parsedUrl.search,
        pathname: parsedUrl.pathname,
      },
      document,
      history: {
        replaceState: (_state: unknown, _title: string, url: string) => {
          historyCalls.push(url);
        },
      },
      fetch: sandboxFetch,
    });
    await flush();

    return {
      document,
      titleEl,
      messageEl,
      actionsEl,
      retryButton,
      historyCalls,
      fetchCalls,
      clickRetry: async () => {
        onRetry?.();
        await flush();
      },
    };
  }

  test("cross-site OAuth redirect without SameSite=Strict cookie completes via same-origin POST and scrubs query params", async () => {
    const h = setup();
    const started = await h.remote.signIn(h.alice.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    const callbackUrl = h.fake.consent(started.authorizeUrl);

    // Browser withholds boky_session on cross-site GET, then attaches it on same-origin POST.
    const page = await runCallbackPage({
      remote: h.remote,
      callbackUrl,
      cookie: () => `boky_session=${ALICE_SESSION}`,
    });

    expect(page.fetchCalls).toEqual([
      { path: "/oauth/callback", method: "POST", credentials: "same-origin" },
    ]);
    expect(page.document.title).toBe("Connected");
    expect(page.titleEl.textContent).toBe("Connected");
    expect(page.messageEl.textContent).toContain("BokyBot is connected");
    expect(page.actionsEl.hidden).toBe(true);
    expect(page.historyCalls).toEqual(["/oauth/callback"]);
    expect(h.remote.list(h.alice.user.id)).toHaveLength(1);
    expect(h.remote.list(h.alice.user.id)[0]?.status).toBe("connected");
    expect(
      h.events.filter((event) => event.type === "mcpServer.changed"),
    ).toHaveLength(1);
  });

  test("truly signed-out browser shows Sign in first without consuming state, then succeeds on Retry after signing in", async () => {
    const h = setup();
    const started = await h.remote.signIn(h.alice.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    const callbackUrl = h.fake.consent(started.authorizeUrl);

    let sessionCookie: string | null = null;
    const page = await runCallbackPage({
      remote: h.remote,
      callbackUrl,
      cookie: () => sessionCookie,
    });

    // Not signed in: 401 leaves pending state untouched, keeps URL params, and offers Retry.
    expect(page.titleEl.textContent).toBe("Sign in first");
    expect(page.actionsEl.hidden).toBe(false);
    expect(page.historyCalls).toEqual([]);
    expect(h.fake.counts.token).toBe(0);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);

    // User signs in to BokyBot in another tab and clicks Try again.
    sessionCookie = `boky_session=${ALICE_SESSION}`;
    await page.clickRetry();

    expect(page.titleEl.textContent).toBe("Connected");
    expect(page.actionsEl.hidden).toBe(true);
    expect(page.historyCalls).toEqual(["/oauth/callback"]);
    expect(h.fake.counts.token).toBe(1);
    expect(h.remote.list(h.alice.user.id)[0]?.status).toBe("connected");
  });

  test("POST /oauth/callback with OAuth error param aborts cleanly and consumes pending row", async () => {
    const h = setup();
    const started = await h.remote.signIn(h.alice.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    const cancelUrl = `${HUB}/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`;

    const page = await runCallbackPage({
      remote: h.remote,
      callbackUrl: cancelUrl,
      cookie: () => `boky_session=${ALICE_SESSION}`,
    });

    expect(page.titleEl.textContent).toBe("Sign-in cancelled");
    expect(page.messageEl.textContent).toBe("Nothing was connected.");
    expect(page.historyCalls).toEqual(["/oauth/callback"]);
    expect(h.fake.counts.token).toBe(0);
    expect(h.storage.db.query("SELECT * FROM mcp_oauth_pending").all()).toEqual(
      [],
    );
  });

  test("assembled Hub serves GET /oauth/callback, GET /oauth/callback.js, and POST /oauth/callback with strict security headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oauth-cb-"));
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({ dataDir: dir });
    const assembled = await assembleHub(config, { logger });
    const server = await startHub(config, {
      logger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
    });
    try {
      const getRes = await fetch(
        `${server.url}/oauth/callback?state=demo&code=secret_code`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("cache-control")).toBe("no-store");
      expect(getRes.headers.get("content-security-policy")).toContain(
        "script-src 'self'",
      );
      const html = await getRes.text();
      expect(html).toContain('<script src="/oauth/callback.js" type="module">');
      expect(html).not.toContain("secret_code");

      const jsRes = await fetch(`${server.url}/oauth/callback.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain(
        "application/javascript",
      );
      expect(jsRes.headers.get("cache-control")).toBe("no-store");
      expect(await jsRes.text()).toContain('fetch("/oauth/callback"');

      // POST without session cookie is refused with 401.
      const postUnauthed = await fetch(`${server.url}/oauth/callback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.url,
        },
        body: JSON.stringify({ state: "demo", code: "secret_code" }),
      });
      expect(postUnauthed.status).toBe(401);
      expect(postUnauthed.headers.get("cache-control")).toBe("no-store");
    } finally {
      await server.stop();
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
