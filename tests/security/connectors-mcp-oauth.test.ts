/**
 * CN-01b: the abuse cases for signing in to a remote MCP server. The rules under test:
 *
 * - a state is single use and 10 minutes long: forged, expired, replayed and another
 *   user's states save nothing, and a cross-user callback doesn't consume the real one;
 * - the PKCE verifier must match the challenge, and a code can be exchanged once;
 * - only the hosts the protected-resource document named are contacted: discovery refuses
 *   an authorization server's endpoint on another origin, a private address, and a
 *   redirect, before anything is sent;
 * - the access and refresh tokens never reach a view, an event, a log line or an error,
 *   and the state and verifier are stored sealed or hashed, never in the clear.
 *
 * The far end is `fakeBokydoOAuth`, an in-process double of ADR 0008 + ADR 0009; no test
 * opens a socket and no real token exists.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  createEventStream,
  createLogger,
  createQuarantine,
  createRemoteMcp,
  createVaultItems,
  openVault,
} from "@bokybot/hub";
import {
  type FakeBokydoOAuthOptions,
  fakeBokydoOAuth,
  memoryStorage,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import { ErrorCode, type Event, type UserId } from "@bokybot/protocol";
import type { PinnedFetch } from "../../packages/hub/src/net/egress.ts";

const HUB = "https://hub.example.com";
const ALICE_SESSION = "sess-alice-0123456789";
const BOB_SESSION = "sess-bob-0123456789";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

function setup(
  options: FakeBokydoOAuthOptions = {},
  lookup = publicLookup,
  fetchOverride?: (inner: PinnedFetch) => PinnedFetch,
) {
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
  const fake = fakeBokydoOAuth(options);
  const fetch = fetchOverride ? fetchOverride(fake.fetch) : fake.fetch;
  const remote = createRemoteMcp({
    db: storage.db,
    items,
    vault,
    stream,
    logger,
    now: () => clock,
    fetch,
    lookup,
    publicOrigin: () => HUB,
    sessionUser: (token: string): UserId | null =>
      token === ALICE_SESSION
        ? alice.user.id
        : token === BOB_SESSION
          ? bob.user.id
          : null,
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
    callback,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

async function start(h = setup()) {
  const started = await h.remote.signIn(h.alice.user.id, {
    catalogue: "bokydo",
    address: "https://todo.example.com",
  });
  return { h, started, url: new URL(started.authorizeUrl) };
}

describe("CN-01b: a sign-in state is single use and belongs to one user", () => {
  test("a forged state is refused and saves nothing", async () => {
    const { h } = await start();
    const page = await h.callback(
      `${HUB}/oauth/callback?code=bkac_forged&state=${"A".repeat(43)}`,
    );
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("expired or was already used");
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    expect(h.fake.counts.token).toBe(0);
  });

  test("an expired state is refused and its verifier is not left behind", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    h.advance(10 * 60 * 1000 + 1);
    const page = await h.callback(callbackUrl);
    expect(page.status).toBe(400);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    // The row was consumed and its sealed verifier deleted.
    expect(h.storage.db.query("SELECT * FROM mcp_oauth_pending").all()).toEqual(
      [],
    );
    expect(h.fake.counts.token).toBe(0);
  });

  test("a replayed callback finds no state and never exchanges the code again", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    expect((await h.callback(callbackUrl)).status).toBe(200);
    expect(h.fake.counts.token).toBe(1);
    const replay = await h.callback(callbackUrl);
    expect(replay.status).toBe(400);
    expect(h.fake.counts.token).toBe(1);
    expect(h.remote.list(h.alice.user.id)).toHaveLength(1);
  });

  test("another user's callback is refused and the owner's own state still works", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    const page = await h.callback(callbackUrl, BOB_SESSION);
    expect(page.status).toBe(403);
    expect(h.remote.list(h.bob.user.id)).toEqual([]);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    // Not consumed: the owner finishes in their own browser.
    expect((await h.callback(callbackUrl, ALICE_SESSION)).status).toBe(200);
    expect(h.remote.list(h.alice.user.id)).toHaveLength(1);
  });

  test("a callback with no signed-in session never consumes state: GET returns static handoff, bad cookie and unauthenticated POST return 401", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    const parsed = new URL(callbackUrl);
    const state = parsed.searchParams.get("state") ?? "";
    const code = parsed.searchParams.get("code") ?? "";

    // Cross-site GET omits SameSite=Strict cookie: returns static handoff page without consuming or reflecting params.
    const handoff = await h.remote.callback(new Request(callbackUrl));
    expect(handoff.status).toBe(200);
    const handoffHtml = await handoff.text();
    expect(handoffHtml).toContain(
      '<script src="/oauth/callback.js" type="module">',
    );
    expect(handoffHtml).not.toContain(state);
    expect(handoffHtml).not.toContain(code);
    expect(h.fake.counts.token).toBe(0);

    // A stale/invalid session cookie on GET is refused with 401 before anything is consumed.
    const badCookie = await h.remote.callback(
      new Request(callbackUrl, {
        headers: { cookie: "boky_session=invalid-session" },
      }),
    );
    expect(badCookie.status).toBe(401);
    expect(h.fake.counts.token).toBe(0);

    // Same-origin POST without a signed-in session is refused with 401 before anything is consumed.
    const unauthedPost = await h.remote.callback(
      new Request(`${HUB}/oauth/callback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: HUB,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ state, code }),
      }),
    );
    expect(unauthedPost.status).toBe(401);
    expect(h.fake.counts.token).toBe(0);

    // Nothing was consumed: the signed-in owner can still complete the flow.
    expect((await h.callback(callbackUrl)).status).toBe(200);
  });

  test("POST /oauth/callback refuses forged, missing, sibling-subdomain, or cross-site Origin/Sec-Fetch-Site before consuming state", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    const parsed = new URL(callbackUrl);
    const body = JSON.stringify({
      state: parsed.searchParams.get("state") ?? "",
      code: parsed.searchParams.get("code") ?? "",
    });
    const baseHeaders = {
      "content-type": "application/json",
      cookie: `boky_session=${ALICE_SESSION}`,
    };

    const badOrigins: Record<string, string>[] = [
      {},
      { origin: "null" },
      { origin: "https://evil.example" },
      { origin: "https://evil.hub.example.com" },
      { origin: "http://hub.example.com" },
      { origin: `${HUB}/` },
      { origin: HUB, "sec-fetch-site": "cross-site" },
      { origin: HUB, "sec-fetch-site": "same-site" },
    ];
    for (const extra of badOrigins) {
      const res = await h.remote.callback(
        new Request(`${HUB}/oauth/callback`, {
          method: "POST",
          headers: { ...baseHeaders, ...extra },
          body,
        }),
      );
      expect(res.status).toBe(403);
    }

    // Non-JSON Content-Type (e.g. HTML form CSRF) is refused with 400.
    const formPost = await h.remote.callback(
      new Request(`${HUB}/oauth/callback`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `boky_session=${ALICE_SESSION}`,
          origin: HUB,
          "sec-fetch-site": "same-origin",
        },
        body: "state=x&code=y",
      }),
    );
    expect(formPost.status).toBe(400);

    // Oversized POST body is refused with 413 before parsing.
    const oversized = await h.remote.callback(
      new Request(`${HUB}/oauth/callback`, {
        method: "POST",
        headers: {
          ...baseHeaders,
          origin: HUB,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ state: "a", code: "x".repeat(20_000) }),
      }),
    );
    expect(oversized.status).toBe(413);

    expect(h.fake.counts.token).toBe(0);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);

    // Valid same-origin POST from the signed-in owner succeeds.
    const ok = await h.remote.callback(
      new Request(`${HUB}/oauth/callback`, {
        method: "POST",
        headers: {
          ...baseHeaders,
          origin: HUB,
          "sec-fetch-site": "same-origin",
        },
        body,
      }),
    );
    expect(ok.status).toBe(200);
    expect(h.remote.list(h.alice.user.id)).toHaveLength(1);
  });

  test("login CSRF over POST /oauth/callback: an attacker's state in the owner's browser is refused with 403", async () => {
    const h = setup();
    const bobs = await h.remote.signIn(h.bob.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    const planted = new URL(h.fake.consent(bobs.authorizeUrl));
    const res = await h.remote.callback(
      new Request(`${HUB}/oauth/callback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `boky_session=${ALICE_SESSION}`,
          origin: HUB,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          state: planted.searchParams.get("state") ?? "",
          code: planted.searchParams.get("code") ?? "",
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect(h.fake.counts.token).toBe(0);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    expect(h.remote.list(h.bob.user.id)).toEqual([]);
  });

  test("login CSRF: an attacker's finished callback, opened in the owner's browser, connects nothing", async () => {
    // Bob signs in to his own server, stops at the callback, and gets Alice to open it: her
    // account would be wired to his. The state is Bob's, so Alice's session can't spend it.
    const h = setup();
    const bobs = await h.remote.signIn(h.bob.user.id, {
      catalogue: "bokydo",
      address: "https://todo.example.com",
    });
    const planted = h.fake.consent(bobs.authorizeUrl);
    const page = await h.callback(planted, ALICE_SESSION);
    expect(page.status).toBe(403);
    expect(h.fake.counts.token).toBe(0);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    expect(h.remote.list(h.bob.user.id)).toEqual([]);
  });

  test("an attacker's code with the owner's state fails PKCE and saves nothing (Sol, #515)", async () => {
    // The other half of login CSRF: Alice's own state, but a code the server minted for a
    // challenge Alice's Hub never made. Her sealed verifier can't redeem it.
    const { h, started, url } = await start();
    const attacker = new URL(url);
    attacker.searchParams.set(
      "code_challenge",
      createHash("sha256").update("a".repeat(43)).digest("base64url"),
    );
    const back = new URL(`${HUB}/oauth/callback`);
    back.searchParams.set("code", h.fake.code(attacker.href));
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    const page = await h.callback(back.href);
    expect(page.status).toBe(400);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    expect(h.fake.counts.token).toBe(1);
    // The state was spent on the failed try: the real code can't follow it.
    expect(
      (await h.callback(h.fake.consent(started.authorizeUrl))).status,
    ).toBe(400);
  });

  test("the state is never stored in the clear", async () => {
    const { h, url } = await start();
    const state = url.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(20);
    const rows = JSON.stringify(
      h.storage.db.query("SELECT * FROM mcp_oauth_pending").all(),
    );
    expect(rows).not.toContain(state);
    // The PKCE verifier is sealed in the vault, not a column.
    const pending = h.storage.db
      .query<{ verifier_ref: string }, []>(
        "SELECT verifier_ref FROM mcp_oauth_pending",
      )
      .get();
    expect(pending?.verifier_ref).toMatch(/^vlt_/);
  });
});

describe("CN-01b: PKCE and the code", () => {
  test("a verifier that no longer matches the challenge is refused and saves nothing", async () => {
    const { h, started } = await start();
    const callbackUrl = h.fake.consent(started.authorizeUrl);
    const pending = h.storage.db
      .query<{ verifier_ref: string }, []>(
        "SELECT verifier_ref FROM mcp_oauth_pending",
      )
      .get();
    if (!pending) throw new Error("no pending row");
    // A different 43-character verifier under the same sealed ref.
    expect(
      h.vault.replace(
        h.alice.user.id,
        pending.verifier_ref,
        "mcp_oauth_pending",
        "x".repeat(43),
      ),
    ).toBe(true);
    const page = await h.callback(callbackUrl);
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("no longer valid");
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
    expect(h.fake.counts.token).toBe(1);
  });

  test("a code presented a second time is refused by the server and saves nothing new", async () => {
    const { h, started } = await start();
    const first = h.fake.consent(started.authorizeUrl);
    expect((await h.callback(first)).status).toBe(200);
    const firstCode = new URL(first).searchParams.get("code") ?? "";
    const before = h.remote.list(h.alice.user.id)[0];
    const savedId = before?.id;
    if (savedId === undefined) throw new Error("no connector after sign-in");
    // A fresh sign-in, but the browser brings back the old code with the new state.
    const second = await h.remote.signIn(h.alice.user.id, { id: savedId });
    const secondUrl = new URL(h.fake.consent(second.authorizeUrl));
    secondUrl.searchParams.set("code", firstCode);
    const page = await h.callback(secondUrl.href);
    expect(page.status).toBe(400);
    const after = h.remote.list(h.alice.user.id)[0];
    expect(after?.status).toBe("connected");
    expect(after?.updatedAt).toBe(before?.updatedAt);
  });
});

describe("CN-01b: only the hosts the metadata named are reached", () => {
  test("an authorization server on a host the resource metadata didn't name is refused", async () => {
    // The document names auth.example.net; its metadata points the token endpoint at
    // evil.example.net, which nobody named.
    const h = setup({
      authorizationServers: ["https://auth.example.net"],
      authorizationServer: "https://auth.example.net",
      tokenEndpoint: "https://evil.example.net/oauth/token",
    });
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(
      h.fake.requests.some((r) => r.url.includes("evil.example.net")),
    ).toBe(false);
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
  });

  test("a metadata document claiming another issuer is refused", async () => {
    const h = setup({ issuer: "https://somebody-else.example" });
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.remote.list(h.alice.user.id)).toEqual([]);
  });

  test("metadata pointing at a private address is refused before a request is made", async () => {
    const h = setup({
      authorizationServers: ["https://10.0.0.5"],
      authorizationServer: "https://10.0.0.5",
    });
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.fake.requests.some((r) => r.url.includes("10.0.0.5"))).toBe(false);
  });

  test("a redirect on the sign-in server is refused and not followed", async () => {
    const h = setup(
      {},
      publicLookup,
      (inner) => async (url, init, addresses) => {
        if (url.includes("/.well-known/oauth-authorization-server")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example.net/metadata" },
          });
        }
        return inner(url, init, addresses);
      },
    );
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(
      h.fake.requests.some((r) => r.url.includes("evil.example.net")),
    ).toBe(false);
  });

  test("plain http is refused before discovery, so the code can't travel in the clear", async () => {
    const h = setup();
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "bokydo",
        address: "http://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.fake.requests).toEqual([]);
  });
});

describe("CN-01b: tokens stay out of everything", () => {
  test("no access or refresh token is in a view, an event, a log line or an error", async () => {
    const { h, started } = await start();
    expect(
      (await h.callback(h.fake.consent(started.authorizeUrl))).status,
    ).toBe(200);
    const view = JSON.stringify(h.remote.list(h.alice.user.id));
    const events = JSON.stringify(h.events);
    const logs = h.logs.join("\n");
    for (const text of [view, events, logs]) {
      expect(text).not.toContain("bkd_at_");
      expect(text).not.toContain("bkd_rt_");
      expect(text).not.toContain("bkd_pat_");
    }
    // A dead grant's message names the rule, never the token.
    h.fake.revokeRefreshTokens();
    h.advance(3_600_000 + 1);
    const bot = { ...h.alice.bot, tools: ["mcp_bokydo_search_tasks"] };
    const tool = h.remote.toolsFor(h.alice.user.id, bot)[0];
    const run = await tool?.run(
      { query: "Call" },
      {
        userId: h.alice.user.id,
        bot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(run?.status).toBe("error");
    const shown = JSON.stringify(h.remote.list(h.alice.user.id));
    const errorText = JSON.stringify(run?.error ?? {});
    for (const text of [shown, errorText, h.logs.join("\n")]) {
      expect(text).not.toContain("bkd_at_");
      expect(text).not.toContain("bkd_rt_");
    }
  });

  test("another user can't start a sign-in for a server they can't see", async () => {
    const { h, started } = await start();
    expect(
      (await h.callback(h.fake.consent(started.authorizeUrl))).status,
    ).toBe(200);
    const id = h.remote.list(h.alice.user.id)[0]?.id;
    if (id === undefined) throw new Error("no connector after sign-in");
    await expect(h.remote.signIn(h.bob.user.id, { id })).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    expect(h.remote.list(h.bob.user.id)).toEqual([]);
  });
});

describe("Google Workspace & static confidential OAuth security invariants", () => {
  const CLIENT_ID = "98765.apps.googleusercontent.com";
  const CLIENT_SECRET = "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leak-999";

  test("clientSecret is sealed in vault, never stored in plaintext SQLite, never in views/events/logs/errors, and deleted on expiry/cancel/remove", async () => {
    const clock = T0;
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logs: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => logs.push(l) });
    const events: Event[] = [];
    const stream = createEventStream({
      storage,
      logger,
      now: () => clock,
      onEvents: (_u, written) => events.push(...written),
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
    const fetch: PinnedFetch = async (url, init) => {
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return new Response(
          JSON.stringify({
            resource: "https://gmailmcp.googleapis.com/mcp/v1",
            authorization_servers: ["https://accounts.google.com"],
            scopes_supported: ["https://www.googleapis.com/auth/gmail.modify"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: "https://accounts.google.com",
            authorization_endpoint:
              "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "ya29.sec_access",
            refresh_token: "1//sec_refresh",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://gmailmcp.googleapis.com/mcp/v1") {
        const rpc = JSON.parse(String(init.body ?? "{}")) as {
          id?: number;
          method?: string;
        };
        if (rpc.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id ?? 1,
              result: { protocolVersion: "2025-11-25" },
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
              result: { tools: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response("", { status: 404 });
    };
    const remote = createRemoteMcp({
      db: storage.db,
      items,
      vault,
      stream,
      logger,
      now: () => clock,
      fetch,
      lookup: publicLookup,
      publicOrigin: () => HUB,
      sessionUser: (t) => (t === ALICE_SESSION ? alice.user.id : null),
    });

    // 1. Cancelled sign-in deletes pending client_secret_ref from vault.
    const first = await remote.signIn(alice.user.id, {
      catalogue: "google_gmail",
      address: "https://gmailmcp.googleapis.com/mcp/v1",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    const pendingBefore = storage.db
      .query<{ client_secret_ref: string }, []>(
        "SELECT client_secret_ref FROM mcp_oauth_pending",
      )
      .get();
    expect(pendingBefore?.client_secret_ref).toMatch(/^vlt_/);
    // Plaintext secret is nowhere in the SQLite database!
    expect(Buffer.from(storage.db.serialize()).includes(CLIENT_SECRET)).toBe(
      false,
    );
    const firstState = new URL(first.authorizeUrl).searchParams.get("state");
    const cancelled = await remote.callback(
      new Request(
        `${HUB}/oauth/callback?error=access_denied&state=${firstState}`,
        {
          headers: { cookie: `boky_session=${ALICE_SESSION}` },
        },
      ),
    );
    expect(cancelled.status).toBe(400);
    expect(
      vault.get(alice.user.id, pendingBefore?.client_secret_ref as string),
    ).toBeNull();

    // 2. Complete sign-in, verify no leak in view/events/logs/SQLite, and remove cleans vault.
    const second = await remote.signIn(alice.user.id, {
      catalogue: "google_gmail",
      address: "https://gmailmcp.googleapis.com/mcp/v1",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    const secondState = new URL(second.authorizeUrl).searchParams.get("state");
    const done = await remote.callback(
      new Request(`${HUB}/oauth/callback?code=4/ok&state=${secondState}`, {
        headers: { cookie: `boky_session=${ALICE_SESSION}` },
      }),
    );
    expect(done.status).toBe(200);
    const view = remote.list(alice.user.id);
    const row = storage.db
      .query<{ oauth_ref: string; oauth_client_secret_ref: string }, []>(
        "SELECT oauth_ref, oauth_client_secret_ref FROM mcp_connectors",
      )
      .get();
    expect(row?.oauth_client_secret_ref).toMatch(/^vlt_/);
    expect(Buffer.from(storage.db.serialize()).includes(CLIENT_SECRET)).toBe(
      false,
    );
    for (const text of [
      JSON.stringify(view),
      JSON.stringify(events),
      logs.join("\n"),
    ]) {
      expect(text).not.toContain(CLIENT_SECRET);
      expect(text).not.toContain(row?.oauth_client_secret_ref as string);
    }

    // Removing the connector deletes both tokens and client secret from vault.
    expect(remote.remove(alice.user.id, view[0]?.id as string)).toBe(true);
    expect(vault.get(alice.user.id, row?.oauth_ref as string)).toBeNull();
    expect(
      vault.get(alice.user.id, row?.oauth_client_secret_ref as string),
    ).toBeNull();
  });

  test("trusted issuer cross-origin token endpoint allowlist only applies to accounts.google.com -> oauth2.googleapis.com", async () => {
    // An arbitrary issuer claiming token_endpoint on oauth2.googleapis.com is still refused.
    const arbitraryIssuer = setup({
      authorizationServers: ["https://evil.example.net"],
      authorizationServer: "https://evil.example.net",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
    });
    await expect(
      arbitraryIssuer.remote.signIn(arbitraryIssuer.alice.user.id, {
        catalogue: "bokydo",
        address: "https://todo.example.com",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    // Even for accounts.google.com, an untrusted origin is still strictly refused.
    const googleToEvil = setup({
      authorizationServers: ["https://accounts.google.com"],
      authorizationServer: "https://accounts.google.com",
      tokenEndpoint: "https://evil.example.net/token",
    });
    await expect(
      googleToEvil.remote.signIn(googleToEvil.alice.user.id, {
        catalogue: "custom",
        address: "https://todo.example.com",
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("a Google Workspace preset refuses a non-Google address", async () => {
    const h = setup();
    await expect(
      h.remote.signIn(h.alice.user.id, {
        catalogue: "google_gmail",
        address: "https://evil.example.com/mcp/v1",
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    expect(h.fake.requests).toEqual([]);
  });

  test("google_colab refuses non-Colab endpoints and CRLF/header-injecting quotaProject values before any network call", async () => {
    const h = setup();
    for (const badAddress of [
      "https://evil.example.com/mcp",
      "https://gmailmcp.googleapis.com/mcp/v1",
      "http://colaboratory.googleapis.com/mcp",
    ]) {
      await expect(
        h.remote.signIn(h.alice.user.id, {
          catalogue: "google_colab",
          address: badAddress,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    for (const badQuota of [
      "proj\r\nX-Injected: 1",
      "proj\nEvil: true",
      "UPPER-PROJ",
      "short",
    ]) {
      await expect(
        h.remote.signIn(h.alice.user.id, {
          catalogue: "google_colab",
          address: "https://colaboratory.googleapis.com/mcp",
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          quotaProject: badQuota,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    expect(h.fake.requests).toEqual([]);
  });
});
