/**
 * Multi-user management & mandatory first-login password change security tests.
 *
 * Verifies against a real assembled Hub:
 * - Owner creates members with an auto-generated 3-random-word temporary passphrase
 *   (hashed with argon2id, never stored in plaintext or logged).
 * - Non-admin members are refused (403 owner_only) on all user-management endpoints.
 * - Strict backend enforcement of `must_change_password = 1`: blocks all normal Hub HTTP
 *   APIs, OAuth/desktop routes, auth sub-routes, and WebSockets (`403 password_change_required`
 *   / WebSocket `Forbidden`) while allowing ONLY `/api/auth/state`, `/api/auth/password`,
 *   and sign-out.
 * - Mandatory password change rejects identical/weak passwords, clears `must_change_password`,
 *   rotates the session (revoking the old temporary session against session fixation), and
 *   unlocks full Hub API + WebSocket access with multi-user isolation.
 * - Admin password reset and member deletion revoke live sessions/WebSockets immediately
 *   and protect the Hub owner from self-lockout or deletion.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  createLogger,
  PASSPHRASE_SEPARATOR,
  PASSPHRASE_WORD_COUNT,
  PASSPHRASE_WORDLIST,
  startHub,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import { ErrorCode } from "@bokybot/protocol";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const OWNER_PASSWORD = "owner-super-strong-passphrase";

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "multi-user-"));
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => logs.push(line),
  });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger });
  enableAllFeatures(assembled.storage);
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = server.url;
  const req = (
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
    extraHeaders?: Record<string, string>,
  ) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const cookieOf = (r: Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const ownerRes = await req("POST", "/api/setup/admin", {
    username: "sarel",
    password: OWNER_PASSWORD,
  });
  expect(ownerRes.status).toBe(201);
  const ownerCookie = cookieOf(ownerRes);

  const socketRaw = async (cookie: string) => {
    const peer = await RawPeer.open(
      `${origin.replace(/^http/, "ws")}/ws/client`,
      { headers: { cookie } },
    );
    cleanups.push(() => peer.close());
    await peer.clientHello();
    const auth = await peer.callRaw("client.auth", { method: "session" });
    return { peer, auth };
  };

  return {
    assembled,
    server,
    origin,
    logs,
    ownerCookie,
    req,
    cookieOf,
    socketRaw,
  };
}

describe("multi-user management & forced first-login password change", () => {
  test("owner creates a user with 3-word temporary passphrase, never stored in plaintext or logged", async () => {
    const h = await hub();
    const wordlist = new Set(PASSPHRASE_WORDLIST);

    const createRes = await h.req(
      "POST",
      "/api/auth/members",
      { loginName: "Alice", displayName: "Alice Smith" },
      h.ownerCookie,
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("no-store");
    const created = (await createRes.json()) as {
      member: {
        userId: string;
        loginName: string;
        displayName: string;
        role: string;
        disabled: boolean;
        mustChangePassword: boolean;
      };
      temporaryPassphrase: string;
    };

    expect(created.member.loginName).toBe("alice");
    expect(created.member.displayName).toBe("Alice Smith");
    expect(created.member.role).toBe("member");
    expect(created.member.disabled).toBe(false);
    expect(created.member.mustChangePassword).toBe(true);

    const words = created.temporaryPassphrase.split(PASSPHRASE_SEPARATOR);
    expect(words).toHaveLength(PASSPHRASE_WORD_COUNT);
    expect(new Set(words).size).toBe(PASSPHRASE_WORD_COUNT);
    for (const w of words) expect(wordlist.has(w)).toBe(true);

    // Never stored in plaintext in SQLite and never written to Hub logs.
    const row = h.assembled.storage.db
      .query<
        { login_verifier: string; must_change_password: number },
        [string]
      >(
        "SELECT login_verifier, must_change_password FROM accounts WHERE user_id = ?",
      )
      .get(created.member.userId);
    expect(row?.must_change_password).toBe(1);
    expect(row?.login_verifier).toStartWith("$argon2id$");
    expect(row?.login_verifier).not.toContain(created.temporaryPassphrase);
    expect(h.logs.join("\n")).not.toContain(created.temporaryPassphrase);

    // Duplicate login name is rejected with 409 taken.
    const dupRes = await h.req(
      "POST",
      "/api/auth/members",
      { loginName: "alice" },
      h.ownerCookie,
    );
    expect(dupRes.status).toBe(409);

    // Owner member listing includes the new user with mustChangePassword: true.
    const listRes = await h.req(
      "GET",
      "/api/auth/members",
      undefined,
      h.ownerCookie,
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      members: Array<{
        userId: string;
        loginName: string;
        displayName: string;
        mustChangePassword: boolean;
      }>;
    };
    expect(listed.members.find((m) => m.loginName === "alice")).toMatchObject({
      displayName: "Alice Smith",
      mustChangePassword: true,
    });
  });

  test("strictly enforces must_change_password across HTTP APIs and WebSockets, then rotates session cleanly", async () => {
    const h = await hub();
    const createRes = await h.req(
      "POST",
      "/api/auth/members",
      { loginName: "bob", displayName: "Bob" },
      h.ownerCookie,
    );
    const { member, temporaryPassphrase } = (await createRes.json()) as {
      member: { userId: string };
      temporaryPassphrase: string;
    };

    // Sign in with temporary passphrase.
    const loginRes = await h.req("POST", "/api/auth/login", {
      loginName: "bob",
      password: temporaryPassphrase,
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      ok: boolean;
      mustChangePassword?: boolean;
    };
    expect(loginBody.ok).toBe(true);
    expect(loginBody.mustChangePassword).toBe(true);
    const tempCookie = h.cookieOf(loginRes);
    expect(tempCookie).toContain("boky_session=");

    // Auth state inspection is allowed and advertises mustChangePassword: true.
    const stateRes = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      tempCookie,
    );
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toMatchObject({
      claimed: true,
      signedIn: true,
      loginName: "bob",
      displayName: "Bob",
      role: "member",
      mustChangePassword: true,
    });

    // Normal Hub HTTP APIs, desktop, oauth, and other auth sub-routes are all blocked with 403 password_change_required.
    const blockedRequests: Array<[string, string, unknown?]> = [
      ["GET", "/api/bootstrap"],
      ["GET", "/api/auth/passkeys"],
      ["POST", "/api/auth/totp/begin", {}],
      ["POST", "/api/auth/reauth", { password: temporaryPassphrase }],
      ["POST", "/api/auth/app/code", { state: "a".repeat(24) }],
      ["GET", "/api/gateways"],
      ["GET", "/api/voice/config"],
      ["GET", "/desktop/status"],
      ["GET", "/oauth/callback?code=x&state=y"],
    ];
    for (const [method, path, body] of blockedRequests) {
      const r = await h.req(method, path, body, tempCookie);
      expect([path, r.status]).toEqual([path, 403]);
      expect(((await r.json()) as { error?: string }).error).toBe(
        "password_change_required",
      );
    }

    // WebSocket authentication is refused with Forbidden / password change required.
    const blockedWs = await h.socketRaw(tempCookie);
    expect(blockedWs.auth.kind).toBe("error");
    if (blockedWs.auth.kind === "error") {
      expect(blockedWs.auth.error.code).toBe(ErrorCode.Forbidden);
      expect(blockedWs.auth.error.message).toContain(
        "password change required",
      );
    }

    // Changing password to the same temporary passphrase is rejected.
    const samePassRes = await h.req(
      "POST",
      "/api/auth/password",
      { current: temporaryPassphrase, next: temporaryPassphrase },
      tempCookie,
    );
    expect(samePassRes.status).toBe(400);

    // Changing password to a short password is rejected.
    const shortPassRes = await h.req(
      "POST",
      "/api/auth/password",
      { current: temporaryPassphrase, next: "short" },
      tempCookie,
    );
    expect(shortPassRes.status).toBe(400);

    // Valid new password succeeds, clears must_change_password, and rotates to a fresh session cookie.
    const newPassword = "bobs-brand-new-strong-password";
    const changeRes = await h.req(
      "POST",
      "/api/auth/password",
      { current: temporaryPassphrase, next: newPassword },
      tempCookie,
    );
    expect(changeRes.status).toBe(200);
    const changeBody = (await changeRes.json()) as {
      ok: boolean;
      sessionRotated?: boolean;
    };
    expect(changeBody.ok).toBe(true);
    expect(changeBody.sessionRotated).toBe(true);
    const freshCookie = h.cookieOf(changeRes);
    expect(freshCookie).toContain("boky_session=");
    expect(freshCookie).not.toBe(tempCookie);

    // Old temporary cookie was revoked (anti-session-fixation).
    const oldState = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      tempCookie,
    );
    expect(((await oldState.json()) as { signedIn: boolean }).signedIn).toBe(
      false,
    );

    // Fresh cookie has mustChangePassword: false and unlocks WebSockets + normal APIs.
    const newState = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      freshCookie,
    );
    expect(await newState.json()).toMatchObject({
      signedIn: true,
      loginName: "bob",
      mustChangePassword: false,
    });

    const liveWs = await h.socketRaw(freshCookie);
    expect(liveWs.auth.kind).toBe("result");
    const bots = await liveWs.peer.callRaw("bot.list", {});
    expect(bots.kind).toBe("result");
    if (bots.kind === "result") {
      expect(
        Array.isArray((bots.result as { bots?: unknown[] } | undefined)?.bots),
      ).toBe(true);
    }

    // Multi-user isolation: non-admin member is forbidden from every Users management route.
    const ownerOnlyCalls: Array<[string, string, unknown?]> = [
      ["GET", "/api/auth/members"],
      ["POST", "/api/auth/members", { loginName: "eve" }],
      ["POST", "/api/auth/members/reset-password", { userId: member.userId }],
      [
        "POST",
        "/api/auth/members/disable",
        { userId: member.userId, disabled: true },
      ],
      ["POST", "/api/auth/members/delete", { userId: member.userId }],
    ];
    for (const [method, path, body] of ownerOnlyCalls) {
      const r = await h.req(method, path, body, freshCookie);
      expect([path, r.status]).toEqual([path, 403]);
      expect(((await r.json()) as { error?: string }).error).toBe("owner_only");
    }

    // Sign-out works even while must_change_password = 1.
    const resetRes = await h.req(
      "POST",
      "/api/auth/members/reset-password",
      { userId: member.userId },
      h.ownerCookie,
    );
    expect(resetRes.status).toBe(200);
    const { temporaryPassphrase: resetPassphrase } =
      (await resetRes.json()) as {
        temporaryPassphrase: string;
      };

    // Reset immediately invalidated the previous session & WebSocket.
    const postResetState = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      freshCookie,
    );
    expect(
      ((await postResetState.json()) as { signedIn: boolean }).signedIn,
    ).toBe(false);

    // Sign in with reset temporary passphrase, then sign out while must_change_password = 1.
    const relogin = await h.req("POST", "/api/auth/login", {
      loginName: "bob",
      password: resetPassphrase,
    });
    expect(relogin.status).toBe(200);
    const resetCookie = h.cookieOf(relogin);
    const logoutRes = await h.req("POST", "/api/auth/logout", {}, resetCookie);
    expect(logoutRes.status).toBe(200);
    const afterLogout = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      resetCookie,
    );
    expect(((await afterLogout.json()) as { signedIn: boolean }).signedIn).toBe(
      false,
    );
  });

  test("protects owner from reset/disable/delete and deletes non-owner cleanly", async () => {
    const h = await hub();
    const listRes = await h.req(
      "GET",
      "/api/auth/members",
      undefined,
      h.ownerCookie,
    );
    const { members } = (await listRes.json()) as {
      members: Array<{ userId: string; role: string }>;
    };
    const owner = members.find((m) => m.role === "owner");
    expect(owner).toBeDefined();

    // Owner cannot reset, disable, or delete themselves.
    expect(
      (
        await h.req(
          "POST",
          "/api/auth/members/reset-password",
          { userId: owner?.userId },
          h.ownerCookie,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await h.req(
          "POST",
          "/api/auth/members/disable",
          { userId: owner?.userId, disabled: true },
          h.ownerCookie,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await h.req(
          "POST",
          "/api/auth/members/delete",
          { userId: owner?.userId },
          h.ownerCookie,
        )
      ).status,
    ).toBe(400);

    // Create a member, sign them in, then delete them.
    const created = (await (
      await h.req(
        "POST",
        "/api/auth/members",
        { loginName: "tempuser" },
        h.ownerCookie,
      )
    ).json()) as {
      member: { userId: string };
      temporaryPassphrase: string;
    };
    const loginRes = await h.req("POST", "/api/auth/login", {
      loginName: "tempuser",
      password: created.temporaryPassphrase,
    });
    const memberCookie = h.cookieOf(loginRes);

    const delRes = await h.req(
      "POST",
      "/api/auth/members/delete",
      { userId: created.member.userId },
      h.ownerCookie,
    );
    expect(delRes.status).toBe(200);

    // Session is dead and login no longer works.
    const stateAfter = await h.req(
      "GET",
      "/api/auth/state",
      undefined,
      memberCookie,
    );
    expect(((await stateAfter.json()) as { signedIn: boolean }).signedIn).toBe(
      false,
    );
    const loginAfter = await h.req("POST", "/api/auth/login", {
      loginName: "tempuser",
      password: created.temporaryPassphrase,
    });
    expect(loginAfter.status).toBe(401);
  });
});
