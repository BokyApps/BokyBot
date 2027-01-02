/**
 * Auth wiring (H-10): `/api/auth/*` routes, connection authenticator, and session liveness.
 */
import { ErrorCode, RpcError, type User, type UserId } from "@bokybot/protocol";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Context } from "hono";
import type { Authenticator, ClientIdentity, Identity } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import { clientAddress } from "../net/client-address.ts";
import { type AppCodes, appPasskeyBinding } from "./app.ts";
import {
  clearedSessionCookie,
  readSessionCookie,
  sessionCookie,
} from "./cookie.ts";
import { type Passkeys, type RelyingParty, relyingParty } from "./passkeys.ts";
import type { Accounts } from "./service.ts";
import { SESSION_TTL_MS } from "./service.ts";
import {
  authenticateSession,
  hasBearerAuthorization,
  readSessionCredential,
  type SessionAuthResult,
} from "./session-auth.ts";

export * from "./app.ts";
export * from "./cookie.ts";
export * from "./passkeys.ts";
export * from "./passphrase.ts";
export * from "./service.ts";
export * from "./session-auth.ts";
export * from "./step-up.ts";
export * from "./totp.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const PASSWORD_CHANGE_REQUIRED_BODY = {
  error: "password_change_required",
  message: "You must change your temporary password before continuing.",
} as const;

const BEARER_AUTH_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/auth/logout",
  "/api/auth/reauth",
  "/api/auth/logout-everywhere",
  "/api/auth/invites",
  "/api/auth/invites/revoke",
  "/api/auth/members",
  "/api/auth/members/disable",
  "/api/auth/members/reset-password",
  "/api/auth/members/delete",
  "/api/auth/totp/begin",
  "/api/auth/totp/enable",
  "/api/auth/passkey/remove",
  "/api/auth/password",
  "/api/auth/passkey/skip",
]);

function isAllowedWhilePasswordChangeRequired(
  method: string,
  path: string,
): boolean {
  if (
    method === "GET" &&
    (path === "/api/auth/state" || path === "/api/setup/state")
  ) {
    return true;
  }
  if (
    method === "POST" &&
    (path === "/api/auth/password" ||
      path === "/api/auth/logout" ||
      path === "/api/auth/logout-everywhere" ||
      path === "/api/auth/login" ||
      path === "/api/auth/passkey/login/options" ||
      path === "/api/auth/passkey/login/verify" ||
      path === "/api/auth/invite/accept")
  ) {
    return true;
  }
  return false;
}

function isProtectedHubPath(path: string): boolean {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/desktop" ||
    path.startsWith("/desktop/") ||
    path === "/oauth" ||
    path.startsWith("/oauth/")
  );
}

/**
 * Middleware enforcing `must_change_password = 1` across every protected HTTP route.
 * While a signed-in user must change their temporary password, ONLY auth-state inspection,
 * changing their password, and signing out are permitted; every other API, connector OAuth,
 * and desktop route is blocked with `403 password_change_required`.
 */
export function requirePasswordChanged(accounts: Accounts) {
  return (app: HubApp) => {
    app.use("*", async (c, next) => {
      const path = c.req.path;
      if (
        !isProtectedHubPath(path) ||
        isAllowedWhilePasswordChangeRequired(c.req.method, path)
      ) {
        return next();
      }
      const cred = readSessionCredential(
        c.req.header("authorization"),
        c.req.header("cookie"),
      );
      if (cred.token && accounts.pendingPasswordChangeUser(cred.token)) {
        return c.json(PASSWORD_CHANGE_REQUIRED_BODY, 403, NO_STORE);
      }
      return next();
    });
  };
}
const HOST_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const NO_RP =
  "passkeys need the Hub's host name (or localhost), not an IP address";

export async function readJsonBody(
  c: Context<HubEnv>,
): Promise<Record<string, unknown> | null> {
  if (!c.req.header("content-type")?.startsWith("application/json"))
    return null;
  try {
    const v: unknown = await c.req.json();
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function hubBaseUrl(
  requestUrl: string,
  host: string | null | undefined,
  forwardedProto: string | null | undefined,
  hops: number,
): string {
  const h = (host ?? "").trim();
  if (h.length === 0 || h.length > 255 || !HOST_RE.test(h)) return "";
  let proto = "";
  if (hops > 0 && forwardedProto) {
    const chain = forwardedProto
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    const p = chain[Math.max(0, chain.length - hops)];
    if (p === "http" || p === "https") proto = p;
  }
  if (!proto) {
    try {
      const p = new URL(requestUrl).protocol.replace(/:$/, "");
      if (p === "http" || p === "https") proto = p;
    } catch {
      /* ignore */
    }
  }
  if (!proto) return "";
  try {
    const u = new URL(`${proto}://${h}`);
    return u.origin === "null" ? "" : u.origin;
  } catch {
    return "";
  }
}

export function accountsAuthenticator(
  accounts: Accounts,
  users: { get(id: UserId): User | null },
  token: Authenticator,
  deviceSig?: Authenticator,
): Authenticator {
  return {
    async authenticate(role, credential, ctx): Promise<Identity | null> {
      if (ctx.method === "device-sig")
        return deviceSig ? deviceSig.authenticate(role, credential, ctx) : null;
      if (ctx.method === "session") {
        if (role !== "client") return null;
        if (accounts.pendingPasswordChangeUser(credential)) {
          throw new RpcError(ErrorCode.Forbidden, "password change required", {
            code: "password_change_required",
          });
        }
        const userId = accounts.sessionUser(credential);
        const user = userId ? users.get(userId) : null;
        if (!userId || !user || user.disabled) return null;
        return {
          role,
          userId,
          user,
          session: accounts.digestOf(credential),
        } satisfies ClientIdentity;
      }
      if (accounts.claimed()) return null;
      const identity = await token.authenticate(role, credential, ctx);
      return identity?.role === "node"
        ? { ...identity, bootstrap: true }
        : identity;
    },
  };
}

const TOKEN_CLIENTS = "token";

export function sessionConnections() {
  const live = new Map<string, Set<ClientConnection>>();
  const open = new WeakSet<ClientConnection>();
  const keyOf = (conn: ClientConnection) =>
    (conn.identity as ClientIdentity).session ?? TOKEN_CLIENTS;
  const handler: ConnectionHandler = {
    client: {
      onOpen(conn) {
        open.add(conn);
        const k = keyOf(conn);
        const set = live.get(k) ?? new Set();
        set.add(conn);
        live.set(k, set);
      },
      onClose(conn) {
        open.delete(conn);
        const k = keyOf(conn);
        live.get(k)?.delete(conn);
        if (live.get(k)?.size === 0) live.delete(k);
      },
    },
  };
  const close = (key: string) => {
    for (const conn of [...(live.get(key) ?? [])])
      conn.close(4001, "signed out");
    live.delete(key);
  };
  return {
    handler,
    revoke: (digests: readonly string[]) => {
      for (const d of digests) close(d);
    },
    revokeTokenClients: () => close(TOKEN_CLIENTS),
    has: (conn: ClientConnection) => open.has(conn),
    digests: () => [...live.keys()].filter((k) => k !== TOKEN_CLIENTS),
  };
}

export function isSessionActivity(method: string, params: unknown): boolean {
  if (method === "client.subscribe") return false;
  if (method === "usage.subscriptions" || method === "usage.apiBrains")
    return (params as { refresh?: unknown } | null)?.refresh === true;
  return true;
}

export function requireActiveSession(
  handler: ConnectionHandler,
  deps: {
    sessions: Pick<ReturnType<typeof sessionConnections>, "has">;
    checkSession: (digest: string, opts?: { touch?: boolean }) => boolean;
  },
): ConnectionHandler {
  const methods = handler.client?.methods;
  if (!methods) return handler;
  const gated: Record<string, unknown> = { ...methods };
  for (const [name, inner] of Object.entries(methods)) {
    if (typeof inner !== "function") continue;
    gated[name] = (conn: ClientConnection, params: unknown) => {
      const s = (conn.identity as ClientIdentity).session;
      if (
        s !== undefined &&
        deps.sessions.has(conn) &&
        !deps.checkSession(s, { touch: isSessionActivity(name, params) })
      ) {
        conn.close(4001, "signed out");
        throw new RpcError(ErrorCode.Unauthenticated, "session expired");
      }
      return (inner as (c: ClientConnection, p: unknown) => unknown)(
        conn,
        params,
      );
    };
  }
  return {
    ...handler,
    client: {
      ...handler.client,
      methods: gated as NonNullable<typeof methods>,
    },
  };
}

export interface AccountRoutesOptions {
  accounts: Accounts;
  appCodes: AppCodes;
  now: () => number;
  passkeys: Passkeys;
  logger: Logger;
  secureCookies: boolean;
  trustedProxyHops?: number;
}

export function accountRoutes(options: AccountRoutesOptions) {
  const { accounts, passkeys, secureCookies } = options;
  const hops = options.trustedProxyHops ?? 0;

  const sameOrigin = (c: Context<HubEnv>): boolean => {
    const origin = c.req.header("origin");
    const host = c.req.header("host");
    if (!origin || !host) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  };
  const str = (v: unknown, max = 1024) =>
    typeof v === "string" && v.length <= max ? v : "";
  const ua = (c: Context<HubEnv>) => c.req.header("user-agent") ?? null;
  const signedIn = (
    c: Context<HubEnv>,
    token: string,
    status: 200 | 201 = 200,
    extra: Record<string, unknown> = {},
  ) =>
    c.json({ ok: true, ...extra }, status, {
      ...NO_STORE,
      "set-cookie": sessionCookie(token, SESSION_TTL_MS / 1000, secureCookies),
    });
  const refuse = (
    c: Context<HubEnv>,
    status: 400 | 401 | 403 | 404 | 409 | 429,
    error: string,
    message?: string,
  ) => c.json({ error, ...(message ? { message } : {}) }, status, NO_STORE);
  const signedOut = (c: Context<HubEnv>, bearer: boolean) =>
    bearer
      ? c.json({ ok: true }, 200, NO_STORE)
      : c.json({ ok: true }, 200, {
          ...NO_STORE,
          "set-cookie": clearedSessionCookie(secureCookies),
        });

  const bearerRouteAuth = new WeakMap<Request, SessionAuthResult>();
  const resolveBearerRouteAuth = (c: Context<HubEnv>): SessionAuthResult => {
    const cached = bearerRouteAuth.get(c.req.raw);
    if (cached !== undefined) return cached;
    const auth = authenticateSession(
      c.req.header("authorization"),
      c.req.header("cookie"),
      (token) => (token ? accounts.sessionUser(token) : null),
    );
    bearerRouteAuth.set(c.req.raw, auth);
    return auth;
  };

  const resolveAllowingPasswordChange = (
    c: Context<HubEnv>,
  ): SessionAuthResult =>
    authenticateSession(
      c.req.header("authorization"),
      c.req.header("cookie"),
      (token) =>
        token
          ? (accounts.sessionUserAllowingPasswordChange(token)?.userId ?? null)
          : null,
    );

  type SessionInfo = { token: string; userId: UserId; bearer: boolean };
  const sessionOf = (
    c: Context<HubEnv>,
    allowPendingPasswordChange = false,
  ): SessionInfo | null => {
    if (hasBearerAuthorization(c.req.header("authorization"))) {
      const auth = allowPendingPasswordChange
        ? resolveAllowingPasswordChange(c)
        : resolveBearerRouteAuth(c);
      return auth.ok && auth.source === "bearer"
        ? { token: auth.token, userId: auth.userId, bearer: true }
        : null;
    }
    const { sessionCookie: token } = readSessionCookie(c.req.header("cookie"));
    const userId = token
      ? allowPendingPasswordChange
        ? (accounts.sessionUserAllowingPasswordChange(token)?.userId ?? null)
        : accounts.sessionUser(token)
      : null;
    return token && userId ? { token, userId, bearer: false } : null;
  };

  const withSession =
    (
      fn: (c: Context<HubEnv>, s: SessionInfo) => Response | Promise<Response>,
    ) =>
    (c: Context<HubEnv>) => {
      const s = sessionOf(c, false);
      return s ? fn(c, s) : refuse(c, 401, "signed_out");
    };

  const withSessionAllowingPasswordChange =
    (
      fn: (c: Context<HubEnv>, s: SessionInfo) => Response | Promise<Response>,
    ) =>
    (c: Context<HubEnv>) => {
      const s = sessionOf(c, true);
      return s ? fn(c, s) : refuse(c, 401, "signed_out");
    };

  const withOwner = (
    fn: (c: Context<HubEnv>, s: SessionInfo) => Response | Promise<Response>,
  ) =>
    withSession((c, s) =>
      accounts.roleOf(s.userId) === "owner"
        ? fn(c, s)
        : refuse(c, 403, "owner_only", "only the Hub's owner can do this"),
    );

  const withRp =
    (
      fn: (
        c: Context<HubEnv>,
        rp: RelyingParty,
      ) => Response | Promise<Response>,
    ) =>
    (c: Context<HubEnv>) => {
      const rp = relyingParty(c.req.header("origin") ?? "");
      return rp ? fn(c, rp) : refuse(c, 400, "no_passkeys", NO_RP);
    };

  const ipOf = (c: Context<HubEnv>): string =>
    clientAddress(
      c.env.server.requestIP(c.req.raw)?.address ?? "unknown",
      c.req.header("x-forwarded-for"),
      hops,
    );
  const credentialOf = <T>(v: unknown): T | null =>
    v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string"
      ? (v as T)
      : null;

  return (app: HubApp) => {
    for (const path of ["/api/auth/*", "/api/setup/*"]) {
      app.use(path, async (c, next) => {
        if (c.req.path === "/api/auth/app/exchange") return next();
        if (c.req.method !== "GET") {
          if (
            c.req.method === "POST" &&
            BEARER_AUTH_POST_PATHS.has(c.req.path) &&
            hasBearerAuthorization(c.req.header("authorization"))
          ) {
            const allowPending = isAllowedWhilePasswordChangeRequired(
              c.req.method,
              c.req.path,
            );
            const auth = allowPending
              ? resolveAllowingPasswordChange(c)
              : resolveBearerRouteAuth(c);
            if (!auth.ok) {
              const cred = readSessionCredential(
                c.req.header("authorization"),
                undefined,
              );
              if (
                !allowPending &&
                cred.token &&
                accounts.pendingPasswordChangeUser(cred.token)
              ) {
                return c.json(PASSWORD_CHANGE_REQUIRED_BODY, 403, NO_STORE);
              }
              return refuse(c, 401, "signed_out");
            }
            return next();
          }
          if (!sameOrigin(c)) {
            return refuse(
              c,
              403,
              "origin",
              "requests must come from this Hub's own page",
            );
          }
        }
        if (!isAllowedWhilePasswordChangeRequired(c.req.method, c.req.path)) {
          const cred = readSessionCredential(
            c.req.header("authorization"),
            c.req.header("cookie"),
          );
          if (cred.token && accounts.pendingPasswordChangeUser(cred.token)) {
            return c.json(PASSWORD_CHANGE_REQUIRED_BODY, 403, NO_STORE);
          }
        }
        return next();
      });
    }

    app.get("/api/auth/state", (c) => {
      const auth = resolveAllowingPasswordChange(c);
      if (auth.source === "bearer" && !auth.ok)
        return refuse(c, 401, "signed_out");
      const s = auth.ok ? { token: auth.token, userId: auth.userId } : null;
      const profile = s ? accounts.profile(s.userId) : null;
      return c.json(
        {
          claimed: accounts.claimed(),
          signedIn: s !== null,
          ...(s && profile
            ? {
                loginName: profile.loginName,
                displayName: profile.displayName,
                ...(profile.avatar ? { avatar: profile.avatar } : {}),
                totp: profile.totp,
                mustChangePassword: profile.mustChangePassword,
                role: accounts.roleOf(s.userId) ?? "member",
                recent: true,
              }
            : {}),
        },
        200,
        NO_STORE,
      );
    });

    app.get("/api/setup/state", (c) =>
      c.json({ state: accounts.claimed() ? "claimed" : "open" }, 200, NO_STORE),
    );

    app.post("/api/setup/admin", async (c) => {
      if (accounts.claimed())
        return refuse(c, 409, "claimed", "this Hub has an owner");
      const b = await readJsonBody(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const r = await accounts.setupAdmin({
        loginName: str(b.username, 64),
        password: str(b.password),
        ip: ipOf(c),
        userAgent: ua(c),
      });
      if (!r.ok) {
        const status =
          r.code === "claimed" || r.code === "taken"
            ? 409
            : r.code === "rate_limited"
              ? 429
              : 400;
        return refuse(c, status, r.code, r.message);
      }
      return signedIn(c, r.token, 201);
    });

    app.post("/api/auth/login", async (c) => {
      const b = await readJsonBody(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const totp = str(b.totp, 16);
      const r = await accounts.login({
        loginName: str(b.loginName, 64),
        password: str(b.password),
        totp: totp || undefined,
        ip: ipOf(c),
        userAgent: ua(c),
      });
      return r.ok
        ? signedIn(c, r.token, 200, {
            mustChangePassword: r.mustChangePassword,
          })
        : refuse(c, r.code === "rate_limited" ? 429 : 401, r.code);
    });

    app.post("/api/auth/logout", (c) => {
      const auth = resolveAllowingPasswordChange(c);
      if (auth.source === "bearer") {
        if (!auth.ok) return refuse(c, 401, "signed_out");
        accounts.endSession(auth.token);
        return c.json({ ok: true }, 200, NO_STORE);
      }
      if (auth.ok) accounts.endSession(auth.token);
      return signedOut(c, false);
    });

    app.post(
      "/api/auth/logout-everywhere",
      withSessionAllowingPasswordChange((c, s) => {
        accounts.endAllSessions(s.userId);
        return signedOut(c, s.bearer);
      }),
    );

    app.post(
      "/api/auth/invites",
      withOwner((c, s) => {
        const r = accounts.createInvite(s.userId);
        if (!r.ok) return refuse(c, 409, "limit", r.message);
        const origin = sameOrigin(c)
          ? (c.req.header("origin") ?? "")
          : hubBaseUrl(
              c.req.url,
              c.req.header("host"),
              c.req.header("x-forwarded-proto"),
              hops,
            );
        return c.json(
          {
            inviteId: r.inviteId,
            link: `${origin}/invite#token=${r.token}`,
            expiresAt: r.expiresAt,
          },
          201,
          NO_STORE,
        );
      }),
    );

    app.get(
      "/api/auth/invites",
      withOwner((c, s) =>
        c.json({ invites: accounts.listInvites(s.userId) }, 200, NO_STORE),
      ),
    );

    app.post(
      "/api/auth/invites/revoke",
      withOwner(async (c, s) => {
        const b = await readJsonBody(c);
        return b && accounts.revokeInvite(s.userId, str(b.inviteId, 64))
          ? c.json({ ok: true }, 200, NO_STORE)
          : refuse(c, 404, "unknown");
      }),
    );

    app.post("/api/auth/invite/accept", async (c) => {
      const b = await readJsonBody(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const r = await accounts.acceptInvite({
        token: str(b.token, 128),
        loginName: str(b.loginName, 64),
        password: str(b.password),
        ip: ipOf(c),
        userAgent: ua(c),
      });
      if (!r.ok) {
        const status =
          r.code === "rate_limited"
            ? 429
            : r.code === "bad_invite"
              ? 403
              : r.code === "taken"
                ? 409
                : 400;
        return refuse(c, status, r.code, r.message);
      }
      return signedIn(c, r.token, 201);
    });

    app.get(
      "/api/auth/members",
      withOwner((c) =>
        c.json({ members: accounts.listMembers() }, 200, NO_STORE),
      ),
    );

    app.post(
      "/api/auth/members",
      withOwner(async (c) => {
        const b = await readJsonBody(c);
        if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
        const r = await accounts.createMember({
          loginName: str(b.loginName, 64),
          displayName:
            typeof b.displayName === "string"
              ? str(b.displayName, 128)
              : undefined,
        });
        if (!r.ok) {
          const status =
            r.code === "taken" ? 409 : r.code === "rate_limited" ? 429 : 400;
          return refuse(c, status, r.code, r.message);
        }
        return c.json(
          {
            member: r.member,
            temporaryPassphrase: r.temporaryPassphrase,
          },
          201,
          NO_STORE,
        );
      }),
    );

    app.post(
      "/api/auth/members/disable",
      withOwner(async (c) => {
        const b = await readJsonBody(c);
        const ok =
          b && typeof b.disabled === "boolean"
            ? accounts.setDisabled(str(b.userId, 64) as UserId, b.disabled)
            : false;
        return ok
          ? c.json({ ok: true }, 200, NO_STORE)
          : refuse(c, 400, "invalid", "no such member, or nothing to change");
      }),
    );

    app.post(
      "/api/auth/members/reset-password",
      withOwner(async (c) => {
        const b = await readJsonBody(c);
        if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
        const r = await accounts.resetMemberPassword(
          str(b.userId, 64) as UserId,
          { clearTotp: b.clearTotp === true },
        );
        if (!r.ok) {
          const status =
            r.code === "unknown" ? 404 : r.code === "rate_limited" ? 429 : 400;
          return refuse(c, status, r.code, r.message);
        }
        return c.json(
          { temporaryPassphrase: r.temporaryPassphrase },
          200,
          NO_STORE,
        );
      }),
    );

    app.post(
      "/api/auth/members/delete",
      withOwner(async (c) => {
        const b = await readJsonBody(c);
        if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
        const r = accounts.deleteMember(str(b.userId, 64) as UserId);
        if (!r.ok) {
          const status = r.code === "unknown" ? 404 : 400;
          return refuse(c, status, r.code, r.message);
        }
        return c.json({ ok: true }, 200, NO_STORE);
      }),
    );

    app.post("/api/auth/reauth", async (c) => {
      const auth = resolveBearerRouteAuth(c);
      if (!auth.ok) return refuse(c, 401, "signed_out");
      const b = await readJsonBody(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const totp = str(b.totp, 16);
      const r = await accounts.reauth({
        token: auth.token,
        password: str(b.password),
        totp: totp || undefined,
        ip: ipOf(c),
      });
      return r.ok
        ? c.json({ ok: true }, 200, NO_STORE)
        : refuse(c, r.code === "rate_limited" ? 429 : 401, r.code);
    });

    app.post(
      "/api/auth/reauth/passkey",
      withSession((c, s) =>
        withRp(async (c2, rp) => {
          const b = await readJsonBody(c2);
          const response = credentialOf<AuthenticationResponseJSON>(
            b?.response,
          );
          const userId =
            b && response
              ? await passkeys.loginVerify(str(b.ceremony, 64), response, rp)
              : null;
          if (userId !== s.userId) return refuse(c2, 401, "invalid");
          accounts.markRecent(accounts.digestOf(s.token));
          return c2.json({ ok: true }, 200, NO_STORE);
        })(c),
      ),
    );

    app.post(
      "/api/auth/totp/begin",
      withSession((c, s) => {
        const r = accounts.beginTotp(s.userId);
        return r ? c.json(r, 200, NO_STORE) : refuse(c, 400, "invalid");
      }),
    );

    app.post(
      "/api/auth/totp/enable",
      withSession(async (c, s) => {
        const b = await readJsonBody(c);
        return b && accounts.enableTotp(s.userId, str(b.code, 16))
          ? c.json({ ok: true }, 200, NO_STORE)
          : refuse(c, 400, "invalid", "that code doesn't match");
      }),
    );

    app.post(
      "/api/auth/passkey/register/options",
      withSession((c, s) =>
        withRp(async (c2, rp) => {
          const r = await passkeys.registerOptions(s.userId, rp);
          return r
            ? c2.json(r, 200, NO_STORE)
            : refuse(c2, 409, "limit", "too many passkeys");
        })(c),
      ),
    );

    app.post(
      "/api/auth/passkey/register/verify",
      withSession((c, s) =>
        withRp(async (c2, rp) => {
          const b = await readJsonBody(c2);
          const response = credentialOf<RegistrationResponseJSON>(b?.response);
          const ok =
            b && response
              ? await passkeys.registerVerify(
                  s.userId,
                  str(b.ceremony, 64),
                  response,
                  rp,
                  str(b.label, 64) || null,
                )
              : false;
          return ok
            ? c2.json({ ok: true }, 201, NO_STORE)
            : refuse(c2, 400, "invalid", "the passkey wasn't accepted");
        })(c),
      ),
    );

    app.post(
      "/api/auth/passkey/login/options",
      withRp(async (c, rp) => {
        if (!accounts.attemptAllowed(ipOf(c)))
          return refuse(c, 429, "rate_limited");
        return c.json(await passkeys.loginOptions(rp), 200, NO_STORE);
      }),
    );

    app.post(
      "/api/auth/passkey/login/verify",
      withRp(async (c, rp) => {
        const b = await readJsonBody(c);
        const app = appPasskeyBinding(b?.app);
        if (b && "app" in b && !app) return refuse(c, 400, "invalid");
        const response = credentialOf<AuthenticationResponseJSON>(b?.response);
        const userId =
          b && response
            ? await passkeys.loginVerify(str(b.ceremony, 64), response, rp)
            : null;
        if (!userId || accounts.roleOf(userId) === null)
          return refuse(c, 401, "invalid");
        if (accounts.mustChangePassword(userId)) {
          return refuse(
            c,
            403,
            "password_change_required",
            "Sign in with your temporary password to set a new password first.",
          );
        }
        if (app) {
          const code = options.appCodes.issue({
            ...app,
            userId,
            authAt: options.now(),
            reauth: true,
          });
          return c.json({ code, state: app.state }, 200, NO_STORE);
        }
        return signedIn(c, accounts.startSession(userId, ua(c)));
      }),
    );

    app.get(
      "/api/auth/passkey/setup",
      withSession((c, s) =>
        c.json(
          {
            passkeys: passkeys.list(s.userId).length,
            skipped: accounts.passkeySetupSkipped(s.userId),
          },
          200,
          NO_STORE,
        ),
      ),
    );

    app.post(
      "/api/auth/passkey/skip",
      withSession((c, s) => {
        accounts.skipPasskeySetup(s.userId);
        return c.json({ ok: true }, 200, NO_STORE);
      }),
    );

    app.get(
      "/api/auth/passkeys",
      withSession((c, s) =>
        c.json({ passkeys: passkeys.list(s.userId) }, 200, NO_STORE),
      ),
    );

    app.post(
      "/api/auth/passkey/remove",
      withSession(async (c, s) => {
        const b = await readJsonBody(c);
        return b && passkeys.remove(s.userId, str(b.id, 1024))
          ? c.json({ ok: true }, 200, NO_STORE)
          : refuse(c, 404, "unknown");
      }),
    );

    app.post(
      "/api/auth/password",
      withSessionAllowingPasswordChange(async (c, s) => {
        const b = await readJsonBody(c);
        if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
        const r = await accounts.changePassword(
          s.userId,
          str(b.current),
          str(b.next),
          ipOf(c),
          ua(c),
        );
        if (!r.ok) {
          const status =
            r.code === "rate_limited" ? 429 : r.code === "conflict" ? 409 : 400;
          return refuse(c, status, r.code, r.message);
        }
        if (r.sessionRotated && r.token) {
          if (s.bearer) {
            return c.json(
              { ok: true, token: r.token, sessionRotated: true },
              200,
              NO_STORE,
            );
          }
          return signedIn(c, r.token, 200, { sessionRotated: true });
        }
        return signedOut(c, s.bearer);
      }),
    );
  };
}
