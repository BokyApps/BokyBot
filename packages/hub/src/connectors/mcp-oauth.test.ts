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
  createMcpAuthClient,
  createQuarantine,
  createRemoteMcp,
  createVaultItems,
  MCP_CATALOGUE,
  mcpConnectorSlug,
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
  test("catalogue defines all 6 official Google presets with expected slugs, endpoints, and scopes", () => {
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
      ["google_tasks", "gtasks", "https://tasksmcp.googleapis.com/mcp/v1"],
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
});
