/**
 * Bearer auth on the signed-in Settings management routes: a native client (no cookie, no
 * `Origin`) manages its account, 2FA, passkeys and the Hub's people with its session token,
 * while step-up, owner-only and the cookie CSRF guard all hold. A real assembled Hub over HTTP.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";
import { hubBaseUrl } from "./index.ts";
import { REAUTH_MS, SESSION_IDLE_MS } from "./service.ts";
import { base32Decode, totpAt } from "./totp.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const MEMBER_PASSWORD = "anna password secret";

async function hub() {
  const clock = { t: Date.now() };
  const dir = mkdtempSync(join(tmpdir(), "bearer-routes-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger,
    now: () => clock.t,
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
  const claim = await fetch(`${origin}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ username: "owner", password: PASSWORD }),
  });
  expect(claim.status).toBe(201);
  const ownerCookie =
    (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const accounts = assembled.accounts;
  const ownerToken = accounts.startSession(BOOTSTRAP_USER_ID, "native app");
  const invite = accounts.createInvite(BOOTSTRAP_USER_ID);
  if (!invite.ok) throw new Error("invite failed");
  const joined = await accounts.acceptInvite({
    token: invite.token,
    loginName: "anna",
    password: MEMBER_PASSWORD,
    ip: "127.0.0.1",
    userAgent: "native app",
  });
  if (!joined.ok) throw new Error("join failed");

  /** A native client's request: Bearer, JSON, no cookie, no Origin. */
  const native = (
    method: "GET" | "POST",
    path: string,
    token: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  /** The token's session as `/api/auth/state` sees it; a dead Bearer token answers 401. */
  const state = async (
    token: string,
  ): Promise<{ signedIn: boolean; recent?: boolean; totp?: boolean }> => {
    const r = await native("GET", "/api/auth/state", token);
    if (r.status === 401) return { signedIn: false };
    expect(r.status).toBe(200);
    return (await r.json()) as {
      signedIn: boolean;
      recent?: boolean;
      totp?: boolean;
    };
  };
  return {
    clock,
    origin,
    accounts,
    ownerCookie,
    ownerToken,
    memberToken: joined.token,
    memberId: joined.userId,
    native,
    state,
  };
}

const errorOf = async (r: Response) =>
  ((await r.json()) as { error?: string }).error;

describe("Bearer auth on /api/auth/* Settings routes", () => {
  test("the owner manages people and invites with a Bearer token and no Origin", async () => {
    const h = await hub();

    const members = await h.native("GET", "/api/auth/members", h.ownerToken);
    expect(members.status).toBe(200);
    expect(members.headers.get("cache-control")).toBe("no-store");
    const list = (await members.json()) as {
      members: { userId: string; loginName: string }[];
    };
    expect(list.members.map((m) => m.loginName).sort()).toEqual([
      "anna",
      "owner",
    ]);

    const created = await h.native("POST", "/api/auth/invites", h.ownerToken);
    expect(created.status).toBe(201);
    const inv = (await created.json()) as { inviteId: string; link: string };
    // No Origin: the link is still a full, clickable URL on this Hub.
    expect(inv.link.startsWith(`${h.origin}/invite#token=`)).toBe(true);
    expect(created.headers.get("set-cookie")).toBeNull();

    const invites = await h.native("GET", "/api/auth/invites", h.ownerToken);
    expect(invites.status).toBe(200);
    const listed = (await invites.json()) as {
      invites: { inviteId: string }[];
    };
    expect(listed.invites.some((i) => i.inviteId === inv.inviteId)).toBe(true);

    const revoked = await h.native(
      "POST",
      "/api/auth/invites/revoke",
      h.ownerToken,
      { inviteId: inv.inviteId },
    );
    expect(revoked.status).toBe(200);

    const disabled = await h.native(
      "POST",
      "/api/auth/members/disable",
      h.ownerToken,
      { userId: h.memberId, disabled: true },
    );
    expect(disabled.status).toBe(200);
    // Disabling the member ended their sessions.
    expect((await h.state(h.memberToken)).signedIn).toBe(false);
    expect(
      (
        await h.native("POST", "/api/auth/members/disable", h.ownerToken, {
          userId: h.memberId,
          disabled: false,
        })
      ).status,
    ).toBe(200);
  });

  test("2FA, passkeys, passkey skip and password change work over Bearer", async () => {
    const h = await hub();

    const begin = await h.native("POST", "/api/auth/totp/begin", h.ownerToken);
    expect(begin.status).toBe(200);
    const { secret } = (await begin.json()) as { secret: string };
    const seed = base32Decode(secret) ?? new Uint8Array();
    const enable = await h.native(
      "POST",
      "/api/auth/totp/enable",
      h.ownerToken,
      { code: totpAt(seed, Math.floor(h.clock.t / 30_000)) },
    );
    expect(enable.status).toBe(200);
    expect((await h.state(h.ownerToken)).totp).toBe(true);

    const passkeys = await h.native("GET", "/api/auth/passkeys", h.ownerToken);
    expect(passkeys.status).toBe(200);
    expect(await passkeys.json()).toEqual({ passkeys: [] });
    // Authorised, just nothing by that id: 404, not 401/403.
    const remove = await h.native(
      "POST",
      "/api/auth/passkey/remove",
      h.ownerToken,
      { id: "no-such-passkey" },
    );
    expect(remove.status).toBe(404);
    expect(await errorOf(remove)).toBe("unknown");

    expect(
      (await h.native("POST", "/api/auth/passkey/skip", h.ownerToken)).status,
    ).toBe(200);
    const setup = await h.native(
      "GET",
      "/api/auth/passkey/setup",
      h.ownerToken,
    );
    expect(await setup.json()).toEqual({ passkeys: 0, skipped: true });

    // A wrong current password is refused; the right one changes it and ends every session.
    const wrong = await h.native("POST", "/api/auth/password", h.ownerToken, {
      current: "not the password at all",
      next: "a brand new long passphrase",
    });
    expect(wrong.status).toBe(400);
    const changed = await h.native("POST", "/api/auth/password", h.ownerToken, {
      current: PASSWORD,
      next: "a brand new long passphrase",
    });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("set-cookie")).toBeNull();
    expect((await h.state(h.ownerToken)).signedIn).toBe(false);
  });

  test("sign out everywhere over Bearer ends every session and sets no cookie", async () => {
    const h = await hub();
    const res = await h.native(
      "POST",
      "/api/auth/logout-everywhere",
      h.ownerToken,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await h.state(h.ownerToken)).signedIn).toBe(false);
    const cookieState = await fetch(`${h.origin}/api/auth/state`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(((await cookieState.json()) as { signedIn: boolean }).signedIn).toBe(
      false,
    );
    // The member's sessions are someone else's: untouched.
    expect((await h.state(h.memberToken)).signedIn).toBe(true);
  });

  test("sign out everywhere over a cookie still clears the cookie", async () => {
    const h = await hub();
    const res = await fetch(`${h.origin}/api/auth/logout-everywhere`, {
      method: "POST",
      headers: { cookie: h.ownerCookie, origin: h.origin },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  test("an invalid Bearer token fails closed with 401, even beside a valid cookie", async () => {
    const h = await hub();
    const routes = [
      ["GET", "/api/auth/members"],
      ["GET", "/api/auth/invites"],
      ["GET", "/api/auth/passkeys"],
      ["GET", "/api/auth/passkey/setup"],
      ["POST", "/api/auth/logout-everywhere"],
      ["POST", "/api/auth/invites"],
      ["POST", "/api/auth/invites/revoke"],
      ["POST", "/api/auth/members/disable"],
      ["POST", "/api/auth/totp/begin"],
      ["POST", "/api/auth/totp/enable"],
      ["POST", "/api/auth/passkey/remove"],
      ["POST", "/api/auth/passkey/skip"],
      ["POST", "/api/auth/password"],
    ] as const;
    for (const bad of ["Bearer not-a-session", "Bearer", "Bearer   "]) {
      for (const [method, path] of routes) {
        for (const withOrigin of [false, true]) {
          const r = await fetch(`${h.origin}${path}`, {
            method,
            headers: {
              authorization: bad,
              cookie: h.ownerCookie,
              ...(withOrigin ? { origin: h.origin } : {}),
              ...(method === "POST"
                ? { "content-type": "application/json" }
                : {}),
            },
            ...(method === "POST" ? { body: "{}" } : {}),
          });
          expect([bad, path, withOrigin, r.status]).toEqual([
            bad,
            path,
            withOrigin,
            401,
          ]);
          expect(await errorOf(r)).toBe("signed_out");
        }
      }
    }
    // Nothing happened to the cookie's session.
    const cookieState = await fetch(`${h.origin}/api/auth/state`, {
      headers: { cookie: h.ownerCookie },
    });
    expect(((await cookieState.json()) as { signedIn: boolean }).signedIn).toBe(
      true,
    );
  });

  test("an active Bearer session is enough without a recent sign-in; reauth still works", async () => {
    const h = await hub();
    // Days after sign-in, still active (within the idle window): no recent-sign-in wall.
    h.clock.t += REAUTH_MS + 1_000;
    expect((await h.state(h.ownerToken)).recent).toBe(true);
    const formerlyRecentOnly = [
      ["/api/auth/totp/begin", {}],
      ["/api/auth/passkey/remove", { id: "x" }],
      ["/api/auth/invites", {}],
    ] as const;
    for (const [path, body] of formerlyRecentOnly) {
      const r = await h.native("POST", path, h.ownerToken, body);
      expect(r.status).not.toBe(401);
      expect(r.status).not.toBe(403);
    }
    // A wrong TOTP code is refused for what it is, not for a missing recent sign-in.
    const enable = await h.native(
      "POST",
      "/api/auth/totp/enable",
      h.ownerToken,
      {
        code: "000000",
      },
    );
    expect(enable.status).not.toBe(403);
    expect(await errorOf(enable)).not.toBe("reauth_required");

    // The explicit reauth routes stay available for older clients.
    const reauth = await h.native("POST", "/api/auth/reauth", h.ownerToken, {
      password: PASSWORD,
    });
    expect(reauth.status).toBe(200);
    expect((await h.state(h.ownerToken)).recent).toBe(true);

    const disable = await h.native(
      "POST",
      "/api/auth/members/disable",
      h.ownerToken,
      { userId: h.memberId, disabled: true },
    );
    expect(disable.status).toBe(200);
  });

  test("an idle-expired Bearer session is still signed out on formerly recent-only routes", async () => {
    const h = await hub();
    h.clock.t += SESSION_IDLE_MS + 1_000;
    for (const path of ["/api/auth/totp/begin", "/api/auth/invites"]) {
      const r = await h.native("POST", path, h.ownerToken, {});
      expect([path, r.status]).toEqual([path, 401]);
      expect(await errorOf(r)).toBe("signed_out");
    }
  });

  test("a member's Bearer token gets owner_only on people routes but manages its own account", async () => {
    const h = await hub();
    for (const [method, path, body] of [
      ["GET", "/api/auth/members", undefined],
      ["GET", "/api/auth/invites", undefined],
      ["POST", "/api/auth/invites", {}],
      ["POST", "/api/auth/invites/revoke", { inviteId: "inv_x" }],
      [
        "POST",
        "/api/auth/members/disable",
        { userId: BOOTSTRAP_USER_ID, disabled: true },
      ],
    ] as const) {
      const r = await h.native(method, path, h.memberToken, body);
      expect([path, r.status]).toEqual([path, 403]);
      expect(await errorOf(r)).toBe("owner_only");
    }
    expect((await h.state(h.ownerToken)).signedIn).toBe(true);
    expect(
      (await h.native("GET", "/api/auth/passkeys", h.memberToken)).status,
    ).toBe(200);
    expect(
      (await h.native("POST", "/api/auth/totp/begin", h.memberToken)).status,
    ).toBe(200);
  });

  test("a cookie-only POST without Origin is still refused as a CSRF attempt", async () => {
    const h = await hub();
    for (const path of [
      "/api/auth/logout-everywhere",
      "/api/auth/invites",
      "/api/auth/invites/revoke",
      "/api/auth/members/disable",
      "/api/auth/totp/begin",
      "/api/auth/totp/enable",
      "/api/auth/passkey/remove",
      "/api/auth/passkey/skip",
      "/api/auth/password",
    ]) {
      for (const headers of [
        { cookie: h.ownerCookie },
        { cookie: h.ownerCookie, origin: "https://evil.example" },
      ]) {
        const r = await fetch(`${h.origin}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: "{}",
        });
        expect([path, r.status]).toEqual([path, 403]);
        expect(await errorOf(r)).toBe("origin");
      }
    }
    expect(
      (
        (await (
          await fetch(`${h.origin}/api/auth/state`, {
            headers: { cookie: h.ownerCookie },
          })
        ).json()) as { signedIn: boolean }
      ).signedIn,
    ).toBe(true);
  });

  test("passkey ceremonies still need the page's Origin, even with a Bearer token", async () => {
    const h = await hub();
    for (const path of [
      "/api/auth/reauth/passkey",
      "/api/auth/passkey/register/options",
      "/api/auth/passkey/register/verify",
    ]) {
      const r = await h.native("POST", path, h.ownerToken);
      expect([path, r.status]).toEqual([path, 403]);
      expect(await errorOf(r)).toBe("origin");
    }
  });
});

describe("hubBaseUrl", () => {
  test("uses the request's scheme and a valid Host", () => {
    expect(
      hubBaseUrl("http://10.0.0.2:8080/x", "hub.example:8080", null, 0),
    ).toBe("http://hub.example:8080");
    expect(hubBaseUrl("https://h/x", "[::1]:443", null, 0)).toBe(
      "https://[::1]",
    );
  });

  test("trusts X-Forwarded-Proto only behind a trusted proxy, and only http/https", () => {
    expect(hubBaseUrl("http://h/x", "hub.example", "https", 0)).toBe(
      "http://hub.example",
    );
    expect(hubBaseUrl("http://h/x", "hub.example", "https", 1)).toBe(
      "https://hub.example",
    );
    expect(hubBaseUrl("http://h/x", "hub.example", "javascript", 1)).toBe(
      "http://hub.example",
    );
    expect(hubBaseUrl("http://h/x", "hub.example", "http, https", 1)).toBe(
      "https://hub.example",
    );
  });

  test("refuses a missing or malformed Host", () => {
    for (const host of [
      undefined,
      "",
      "evil.example/path",
      "a b",
      "evil.example@x",
      "x".repeat(300),
      "host:port",
    ]) {
      expect(hubBaseUrl("https://h/x", host, null, 0)).toBe("");
    }
  });
});
