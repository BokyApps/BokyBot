/**
 * Abuse cases for H-10 (accounts, sessions, the owner claim; first-run setup itself is
 * `first-run-setup.test.ts`, W-01): T1.02 (account takeover), T1.04 (CSRF), T3.01 (session theft), INV-17 (revocation is
 * immediate), R11 (the bootstrap token stops being a user credential once the Hub is claimed).
 * A real assembled Hub on loopback; HTTP and WebSocket from outside, as a browser or attacker.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  base32Decode,
  createLogger,
  REAUTH_MS,
  startHub,
  totpAt,
} from "@bokybot/hub";
import { TEST_TOKEN, testConfig } from "@bokybot/hub/testing";
import {
  ErrorCode,
  newId,
  PROTOCOL_VERSION,
  type User,
} from "@bokybot/protocol";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";

async function hub(options: { now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "h10-"));
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line: string) => lines.push(line),
  });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger,
    ...(options.now ? { now: options.now } : {}),
  });
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = server.url;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...headers },
      body: JSON.stringify(body),
    });
  return {
    server,
    origin,
    post,
    lines,
    accounts: assembled.accounts,
    storage: assembled.storage,
  };
}

function cookieOf(res: Response): string {
  const set = res.headers.get("set-cookie") ?? "";
  return set.split(";")[0] ?? "";
}

/** Opens /ws/client with `headers`, says hello, authenticates with `auth`. */
async function wsAuth(
  url: string,
  auth: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws/client`, {
    headers,
  } as unknown as string[]);
  const inbox: { id?: number; result?: unknown; error?: { code: number } }[] =
    [];
  let closed: number | undefined;
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => {
    closed = e.code;
  };
  await new Promise((r) => (ws.onopen = r));
  const reply = async (id: number) => {
    for (let i = 0; i < 200; i++) {
      const m = inbox.find((x) => x.id === id);
      if (m) return m;
      await Bun.sleep(10);
    }
    throw new Error("no reply");
  };
  ws.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "client.hello",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "t", version: "0" },
      },
    }),
  );
  await reply(1);
  ws.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "client.auth",
      params: auth,
    }),
  );
  const authed = await reply(2);
  let nextId = 3;
  const call = async (method: string, params: unknown) => {
    const id = nextId++;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return reply(id);
  };
  return { ws, authed, call, closed: () => closed };
}

test("R11: once claimed, the bootstrap token no longer signs a client in; a session does", async () => {
  const h = await hub();
  const before = await wsAuth(h.server.url, {
    method: "token",
    token: TEST_TOKEN,
  });
  expect(before.authed.result).toBeDefined();
  before.ws.close();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = cookieOf(claim);
  const after = await wsAuth(h.server.url, {
    method: "token",
    token: TEST_TOKEN,
  });
  expect(after.authed.error).toBeDefined();
  const viaCookie = await wsAuth(
    h.server.url,
    { method: "session" },
    { cookie },
  );
  expect(viaCookie.authed.result).toBeDefined();
  viaCookie.ws.close();
  const noCookie = await wsAuth(h.server.url, { method: "session" });
  expect(noCookie.authed.error).toBeDefined();
});

test("T1.02: a wrong password and an unknown name answer alike, and guessing locks the name", async () => {
  const h = await hub();
  await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const wrong = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: "nope nope nope",
  });
  const unknown = await h.post("/api/auth/login", {
    loginName: "nobody",
    password: "nope nope nope",
  });
  expect(wrong.status).toBe(401);
  expect(unknown.status).toBe(401);
  expect(await wrong.json()).toEqual(await unknown.json());
  for (let i = 0; i < 5; i++) {
    await h.post("/api/auth/login", {
      loginName: "sarel",
      password: `guess ${i} guess`,
    });
  }
  const right = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(right.status).toBe(429);
});

test("T1.02: with TOTP on, the password alone isn't enough, and a code works once", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = cookieOf(claim);
  const begin = await h.post("/api/auth/totp/begin", {}, { cookie });
  const { secret } = (await begin.json()) as { secret: string };
  const seed = base32Decode(secret) ?? new Uint8Array();
  const step = Math.floor(Date.now() / 30_000);
  const enable = await h.post(
    "/api/auth/totp/enable",
    { code: totpAt(seed, step) },
    { cookie },
  );
  expect(enable.status).toBe(200);
  const noCode = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(((await noCode.json()) as { error: string }).error).toBe(
    "totp_required",
  );
  const next = totpAt(seed, step + 1);
  const ok = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
    totp: next,
  });
  expect(ok.status).toBe(200);
  const replay = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
    totp: next,
  });
  expect(replay.status).toBe(401);
});

test("INV-17: signing out closes the session's live connection at once, and the cookie is dead", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = cookieOf(claim);
  const live = await wsAuth(h.server.url, { method: "session" }, { cookie });
  expect(live.authed.result).toBeDefined();
  const started = Date.now();
  await h.post("/api/auth/logout", {}, { cookie });
  while (live.closed() === undefined && Date.now() - started < 5000)
    await Bun.sleep(10);
  expect(live.closed()).toBe(4001);
  const again = await wsAuth(h.server.url, { method: "session" }, { cookie });
  expect(again.authed.error).toBeDefined();
});

test("a password change signs out every session; no session token or password reaches the log", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = cookieOf(claim);
  const second = cookieOf(
    await h.post("/api/auth/login", { loginName: "sarel", password: PASSWORD }),
  );
  const change = await h.post(
    "/api/auth/password",
    { current: PASSWORD, next: "an even longer new passphrase" },
    { cookie },
  );
  expect(change.status).toBe(200);
  for (const c of [cookie, second]) {
    const r = await wsAuth(h.server.url, { method: "session" }, { cookie: c });
    expect(r.authed.error).toBeDefined();
  }
  const log = h.lines.join("\n");
  for (const secret of [
    cookie.split("=")[1] ?? "x",
    second.split("=")[1] ?? "x",
    PASSWORD,
  ]) {
    expect(log).not.toContain(secret);
  }
});

test("DF-24: each session changes only its own validated avatar and fresh sessions and member lists keep it", async () => {
  const h = await hub();
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = cookieOf(claim);
  const owner = await wsAuth(h.server.url, { method: "session" }, { cookie });
  cleanups.push(() => owner.ws.close());
  const original = (owner.authed.result as { user: User }).user;
  const invite = h.accounts.createInvite(original.id);
  if (!invite.ok) throw new Error("invite failed");
  const joined = await h.accounts.acceptInvite({
    token: invite.token,
    loginName: "anna",
    password: PASSWORD,
    ip: "127.0.0.1",
    userAgent: null,
  });
  if (!joined.ok) throw new Error("join failed");
  const member = await wsAuth(h.server.url, {
    method: "session",
    token: joined.token,
  });
  cleanups.push(() => member.ws.close());
  const avatar = "preset:px1-1u7k87w75";
  expect(
    (await member.call("user.setAvatar", { avatar })).result,
  ).toMatchObject({ user: { id: joined.userId, avatar } });
  expect(
    (await owner.call("user.setAvatar", { avatar: "preset:boss" })).result,
  ).toMatchObject({ user: { id: original.id, avatar: "preset:boss" } });
  for (const caller of [owner, member]) {
    const userId = caller === owner ? joined.userId : original.id;
    expect(
      (await caller.call("user.setAvatar", { avatar: "preset:coder", userId }))
        .error?.code,
    ).toBe(ErrorCode.InvalidParams);
  }
  for (const bad of [
    "https://example.com/avatar.png",
    "data:image/svg+xml,<svg/>",
    "preset:",
    `preset:${"x".repeat(33)}`,
    "preset:hi\n",
    "preset:☃",
    null,
  ]) {
    // Each invalid request has a fresh socket: the Hub closes repeat schema violators.
    const invalid = await wsAuth(h.server.url, {
      method: "session",
      token: joined.token,
    });
    cleanups.push(() => invalid.ws.close());
    expect(
      (await invalid.call("user.setAvatar", { avatar: bad })).error?.code,
    ).toBe(ErrorCode.InvalidParams);
  }
  const client = new HubClient({
    url: `${h.server.url.replace(/^http/, "ws")}/ws/client`,
    sessionToken: joined.token,
    cache: false,
  });
  cleanups.push(() => client.close());
  await client.connect();
  await client.setAvatar(avatar);
  expect(client.user?.avatar).toBe(avatar);
  const reloaded = await wsAuth(h.server.url, {
    method: "session",
    token: joined.token,
  });
  cleanups.push(() => reloaded.ws.close());
  expect(reloaded.authed.result).toMatchObject({
    user: { id: joined.userId, avatar },
  });
  const state = await fetch(`${h.origin}/api/auth/state`, {
    headers: { cookie },
  });
  expect(await state.json()).toMatchObject({ avatar: "preset:boss" });
  const members = await fetch(`${h.origin}/api/auth/members`, {
    headers: { cookie },
  });
  expect(await members.json()).toMatchObject({
    members: expect.arrayContaining([
      expect.objectContaining({ userId: joined.userId, avatar }),
      expect.objectContaining({ userId: original.id, avatar: "preset:boss" }),
    ]),
  });
});

test("Bearer auth on /api/auth/state, /api/auth/reauth, and /api/auth/logout obeys CSRF and fails closed", async () => {
  const clock = { t: Date.now() };
  const h = await hub({ now: () => clock.t });
  const claim = await h.post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const ownerCookie = cookieOf(claim);
  const ownerToken = h.accounts.startSession(BOOTSTRAP_USER_ID, "app");
  const ownerLogin = await h.post("/api/auth/login", {
    loginName: "sarel",
    password: PASSWORD,
  });
  expect(ownerLogin.status).toBe(200);

  // Create a member account with its own Bearer session to verify cross-user isolation.
  const invite = h.accounts.createInvite(BOOTSTRAP_USER_ID);
  if (!invite.ok) throw new Error("invite failed");
  const joined = await h.accounts.acceptInvite({
    token: invite.token,
    loginName: "anna",
    password: "anna password secret",
    ip: "127.0.0.1",
    userAgent: "app",
  });
  if (!joined.ok) throw new Error("join failed");
  const memberToken = joined.token;

  // Unauthenticated GET /api/auth/state (neither Bearer nor cookie) preserves 200 signedIn: false.
  const anonState = await fetch(`${h.origin}/api/auth/state`);
  expect(anonState.status).toBe(200);
  expect(await anonState.json()).toEqual({ claimed: true, signedIn: false });

  // Valid Bearer GET /api/auth/state returns each token's own identity without cookie or Origin.
  const ownerStateRes = await fetch(`${h.origin}/api/auth/state`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(ownerStateRes.status).toBe(200);
  expect(await ownerStateRes.json()).toMatchObject({
    claimed: true,
    signedIn: true,
    loginName: "sarel",
    role: "owner",
    recent: true,
  });

  const memberStateRes = await fetch(`${h.origin}/api/auth/state`, {
    headers: { authorization: `Bearer ${memberToken}` },
  });
  expect(memberStateRes.status).toBe(200);
  expect(await memberStateRes.json()).toMatchObject({
    claimed: true,
    signedIn: true,
    loginName: "anna",
    role: "member",
  });

  // Invalid or empty Bearer alongside a valid cookie must fail closed (401), never falling back.
  for (const badAuth of ["Bearer bad-token", "Bearer", "Bearer   "]) {
    expect(
      (
        await fetch(`${h.origin}/api/auth/state`, {
          headers: { authorization: badAuth, cookie: ownerCookie },
        })
      ).status,
    ).toBe(401);
  }

  // Advance clock past REAUTH_MS so recent becomes false, then reauth via Bearer without Origin or cookie.
  clock.t += REAUTH_MS + 1_000;
  const staleState = await fetch(`${h.origin}/api/auth/state`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(((await staleState.json()) as { recent: boolean }).recent).toBe(false);

  // Member Bearer token cannot reauth using owner's password.
  const crossReauth = await fetch(`${h.origin}/api/auth/reauth`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${memberToken}`,
    },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(crossReauth.status).toBe(401);

  // Wrong password on owner Bearer fails with 401.
  const badPwReauth = await fetch(`${h.origin}/api/auth/reauth`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ password: "wrong password here" }),
  });
  expect(badPwReauth.status).toBe(401);

  // Invalid/empty Bearer + valid cookie + valid Origin on reauth fails closed with 401.
  for (const badAuth of ["Bearer bad-token", "Bearer", "Bearer   "]) {
    expect(
      (
        await fetch(`${h.origin}/api/auth/reauth`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: badAuth,
            cookie: ownerCookie,
            origin: h.origin,
          },
          body: JSON.stringify({ password: PASSWORD }),
        })
      ).status,
    ).toBe(401);
  }

  // Valid Bearer reauth succeeds without Origin or cookie and marks session recent again.
  const okReauth = await fetch(`${h.origin}/api/auth/reauth`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(okReauth.status).toBe(200);
  expect(await okReauth.json()).toEqual({ ok: true });

  const refreshedState = await fetch(`${h.origin}/api/auth/state`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(((await refreshedState.json()) as { recent: boolean }).recent).toBe(
    true,
  );

  // Cookie-authenticated reauth and logout without Origin or with foreign Origin still fail 403.
  for (const path of ["/api/auth/reauth", "/api/auth/logout"]) {
    for (const headers of [
      { cookie: ownerCookie },
      { cookie: ownerCookie, origin: "https://evil.example" },
    ]) {
      const r = await fetch(`${h.origin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect([path, r.status]).toEqual([path, 403]);
      expect(((await r.json()) as { error: string }).error).toBe("origin");
    }
  }

  // All other state-changing /api/auth/* and /api/setup/* routes STILL enforce Origin even when valid Bearer is sent.
  const nonBearerAuthPosts = [
    "/api/setup/admin",
    "/api/auth/login",
    "/api/auth/logout-everywhere",
    "/api/auth/invites",
    "/api/auth/invites/revoke",
    "/api/auth/invite/accept",
    "/api/auth/members/disable",
    "/api/auth/reauth/passkey",
    "/api/auth/totp/begin",
    "/api/auth/totp/enable",
    "/api/auth/passkey/register/options",
    "/api/auth/passkey/register/verify",
    "/api/auth/passkey/login/options",
    "/api/auth/passkey/login/verify",
    "/api/auth/passkey/remove",
    "/api/auth/password",
  ];
  for (const path of nonBearerAuthPosts) {
    for (const extra of [
      {} as Record<string, string>,
      { origin: "https://evil.example" },
    ]) {
      const r = await fetch(`${h.origin}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
          cookie: ownerCookie,
          ...extra,
        },
        body: "{}",
      });
      expect([path, r.status]).toEqual([path, 403]);
      expect(((await r.json()) as { error: string }).error).toBe("origin");
    }
  }

  // Invalid/empty Bearer + valid cookie on logout fails closed with 401 and leaves cookie session alive.
  for (const badAuth of ["Bearer bad-token", "Bearer", "Bearer   "]) {
    expect(
      (
        await fetch(`${h.origin}/api/auth/logout`, {
          method: "POST",
          headers: {
            authorization: badAuth,
            cookie: ownerCookie,
            origin: h.origin,
          },
        })
      ).status,
    ).toBe(401);
  }
  expect(
    (
      (await (
        await fetch(`${h.origin}/api/auth/state`, {
          headers: { cookie: ownerCookie },
        })
      ).json()) as { signedIn: boolean }
    ).signedIn,
  ).toBe(true);

  // Open a live WebSocket for ownerToken, then revoke via Bearer POST /api/auth/logout without Origin or cookie.
  const bearerSocket = await wsAuth(h.server.url, {
    method: "session",
    token: ownerToken,
  });
  cleanups.push(() => bearerSocket.ws.close());
  expect(bearerSocket.authed.result).toBeDefined();

  const logoutRes = await fetch(`${h.origin}/api/auth/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(logoutRes.status).toBe(200);
  expect(await logoutRes.json()).toEqual({ ok: true });

  const started = Date.now();
  while (bearerSocket.closed() === undefined && Date.now() - started < 5000)
    await Bun.sleep(10);
  expect(bearerSocket.closed()).toBe(4001);

  // Subsequent Bearer requests using the revoked token fail with 401 across all Bearer routes.
  const botId = h.storage.bots.list(BOOTSTRAP_USER_ID)[0]?.id ?? "bot_missing";
  for (const [method, path] of [
    ["GET", "/api/auth/state"],
    ["POST", "/api/auth/reauth"],
    ["POST", "/api/auth/logout"],
    ["GET", `/api/attachments/${newId("attachment")}`],
    ["POST", "/api/uploads?name=a.txt"],
    ["GET", `/api/chat/voice/${botId}`],
    ["GET", `/api/widget/chat?botId=${botId}`],
  ] as const) {
    const r = await fetch(`${h.origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    expect([path, r.status]).toEqual([path, 401]);
  }

  // The separate cookie session was NOT revoked by logging out the Bearer token.
  const cookieStillAlive = await fetch(`${h.origin}/api/auth/state`, {
    headers: { cookie: ownerCookie },
  });
  expect(
    ((await cookieStillAlive.json()) as { signedIn: boolean }).signedIn,
  ).toBe(true);
});
