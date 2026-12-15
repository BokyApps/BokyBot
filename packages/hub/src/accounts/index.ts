/**
 * H-10 wiring: the `/api/auth/*` routes, the authenticator that turns a session into a
 * connection identity, and the handler that closes a revoked session's live connections.
 *
 * Every state-changing route takes JSON only and only from a page on this Hub (its `Origin`
 * must name the `Host` it was sent to): with the `SameSite=Strict` cookie, that is the CSRF
 * defence (T1.04). Responses are never cached.
 *
 * The signed-in Settings management routes (`BEARER_AUTH_POST_PATHS`, and the signed-in GETs)
 * also take `Authorization: Bearer <session token>` from native clients, which send no
 * `Origin`. A browser never attaches that header on its own, so it needs no CSRF check; and a
 * request that carries one is authenticated by it alone — an invalid token is refused with 401
 * and never falls back to a cookie sent beside it.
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
import { type Passkeys, relyingParty } from "./passkeys.ts";
import type { Accounts } from "./service.ts";
import { SESSION_TTL_MS } from "./service.ts";
import {
  authenticateSession,
  hasBearerAuthorization,
  type SessionAuthResult,
} from "./session-auth.ts";

export * from "./app.ts";
export * from "./cookie.ts";
export * from "./passkeys.ts";
export * from "./service.ts";
export * from "./session-auth.ts";
export * from "./step-up.ts";
export * from "./totp.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
/**
 * Signed-in POST routes a native client may call with a Bearer session token and no `Origin`.
 * Sign-in, setup, invite acceptance and the WebAuthn ceremonies are not here: the first three
 * have no session to present, and a passkey ceremony needs the page's `Origin` as its RP ID.
 */
const BEARER_AUTH_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/auth/logout",
  "/api/auth/reauth",
  "/api/auth/logout-everywhere",
  "/api/auth/invites",
  "/api/auth/invites/revoke",
  "/api/auth/members/disable",
  "/api/auth/totp/begin",
  "/api/auth/totp/enable",
  "/api/auth/passkey/remove",
  "/api/auth/password",
  "/api/auth/passkey/skip",
]);

/** A `Host` header value we are willing to echo into a link: a name or address, and a port. */
const HOST_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * The scheme and host a link to this Hub should use when the request named no `Origin` (a
 * native client). Behind `hops` trusted proxies the scheme is the one our outermost proxy wrote
 * in `X-Forwarded-Proto`; otherwise it is the scheme Bun saw. An unusable `Host` gives "".
 */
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
      // Falls through to "".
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

/**
 * Sessions for clients, device signatures for nodes (H-12), and the bootstrap token for
 * either only while the Hub has no owner (R11): once someone has claimed it, the shared
 * token signs nobody in, user or device. A node then has to join by signing in.
 */
export function accountsAuthenticator(
  accounts: Accounts,
  users: { get(id: UserId): User | null },
  token: Authenticator,
  deviceSig?: Authenticator,
): Authenticator {
  return {
    async authenticate(role, credential, ctx): Promise<Identity | null> {
      if (ctx.method === "device-sig") {
        return deviceSig ? deviceSig.authenticate(role, credential, ctx) : null;
      }
      if (ctx.method === "session") {
        if (role !== "client") return null;
        const userId = accounts.sessionUser(credential);
        const user = userId ? users.get(userId) : null;
        if (!userId || !user || user.disabled) return null;
        const identity: ClientIdentity = {
          role,
          userId,
          user,
          session: accounts.digestOf(credential),
        };
        return identity;
      }
      if (accounts.claimed()) return null;
      const identity = await token.authenticate(role, credential, ctx);
      return identity?.role === "node"
        ? { ...identity, bootstrap: true }
        : identity;
    },
  };
}

/** Where client connections signed in with the bootstrap token (no session) are kept. */
const TOKEN_CLIENTS = "token";

/**
 * Closes the live connections of revoked sessions (INV-17), and, once the Hub is claimed,
 * the ones signed in with the bootstrap token before it (R11, review F1).
 */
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
    for (const conn of [...(live.get(key) ?? [])]) {
      conn.close(4001, "signed out");
    }
    live.delete(key);
  };
  return {
    handler,
    revoke(digests: readonly string[]) {
      for (const d of digests) close(d);
    },
    revokeTokenClients() {
      close(TOKEN_CLIENTS);
    },
    /** Whether `conn` is a live WebSocket connection tracked by this registry. */
    has: (conn: ClientConnection) => open.has(conn),
    /** Session digests that currently have at least one open WebSocket connection. */
    digests: () => [...live.keys()].filter((k) => k !== TOKEN_CLIENTS),
  };
}

/**
 * OB-94: one activity rule across HTTP and WebSocket.
 * - Authenticated HTTP requests (`sessionUser`) refresh `last_seen_at` (throttled to 60s).
 * - WebSocket heartbeats / `ping` frames are handled before `dispatch()` in `connection.ts`
 *   and NEVER count as activity.
 * - Automatic non-user WebSocket calls (`client.subscribe` on connect/reconnect, and the
 *   5-minute background `usage.subscriptions` poll without `refresh: true`) do NOT refresh
 *   `last_seen_at`, though they still verify session liveness and close expired sockets.
 * - Every other client WebSocket RPC is user-originated and refreshes `last_seen_at`.
 */
export function isSessionActivity(method: string, params: unknown): boolean {
  if (method === "client.subscribe") return false;
  if (method === "usage.subscriptions") {
    return (params as { refresh?: unknown } | null)?.refresh === true;
  }
  return true;
}

/**
 * OB-94: wraps client methods so every call on a live session-authenticated WebSocket
 * re-checks session liveness (3-day idle timeout and 30-day absolute cap) before running
 * the handler. If the session has expired or was deleted, its live sockets are closed with
 * 4001 and the call is refused. User-originated calls (`isSessionActivity`) also refresh
 * `last_seen_at` so an active WebSocket-only browser stays signed in up to the 30-day cap.
 */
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
      if (s !== undefined && deps.sessions.has(conn)) {
        const alive = deps.checkSession(s, {
          touch: isSessionActivity(name, params),
        });
        if (!alive) {
          conn.close(4001, "signed out");
          throw new RpcError(ErrorCode.Unauthenticated, "session expired");
        }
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
  /** Add `Secure` to the cookie: the Hub is reached over TLS. */
  secureCookies: boolean;
  /**
   * How many reverse proxies stand in front of the Hub (`BOKY_TRUSTED_PROXY_HOPS`). The
   * client address for throttling is then that many entries from the right of
   * `X-Forwarded-For`; with 0 the header is ignored, since anyone can send it.
   */
  trustedProxyHops?: number;
}

/** `/api/auth/*`. Mount with `startHub(config, { routes })`. */
export function accountRoutes(options: AccountRoutesOptions) {
  const { accounts, passkeys, secureCookies } = options;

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
  const body = async (
    c: Context<HubEnv>,
  ): Promise<Record<string, unknown> | null> => {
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
  };
  const str = (v: unknown, max = 1024) =>
    typeof v === "string" && v.length <= max ? v : "";
  const ua = (c: Context<HubEnv>) => c.req.header("user-agent") ?? null;
  const signedIn = (
    c: Context<HubEnv>,
    token: string,
    status: 200 | 201 = 200,
  ) =>
    c.json({ ok: true }, status, {
      ...NO_STORE,
      "set-cookie": sessionCookie(token, SESSION_TTL_MS / 1000, secureCookies),
    });
  const refuse = (
    c: Context<HubEnv>,
    status: 400 | 401 | 403 | 404 | 409 | 429,
    error: string,
    message?: string,
  ) => c.json({ error, ...(message ? { message } : {}) }, status, NO_STORE);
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
  /**
   * The signed-in user of a request. With any `Authorization: Bearer` header it is that token's
   * session or nobody (never the cookie's); otherwise it is the session cookie's. `bearer` says
   * which, so a route answers a native client without touching its (absent) cookie.
   */
  const sessionOf = (
    c: Context<HubEnv>,
  ): { token: string; userId: UserId; bearer: boolean } | null => {
    if (hasBearerAuthorization(c.req.header("authorization"))) {
      const auth = resolveBearerRouteAuth(c);
      return auth.ok && auth.source === "bearer"
        ? { token: auth.token, userId: auth.userId, bearer: true }
        : null;
    }
    const { sessionCookie: token } = readSessionCookie(c.req.header("cookie"));
    const userId = token ? accounts.sessionUser(token) : null;
    return token && userId ? { token, userId, bearer: false } : null;
  };
  /** A signed-out answer: cleared cookie for a browser, nothing to clear for a Bearer client. */
  const signedOut = (c: Context<HubEnv>, bearer: boolean) =>
    bearer
      ? c.json({ ok: true }, 200, NO_STORE)
      : c.json({ ok: true }, 200, {
          ...NO_STORE,
          "set-cookie": clearedSessionCookie(secureCookies),
        });
  /**
   * Adding a sign-in method or changing one needs a recent proof (step-up, T1.02): a stolen
   * or left-open session alone can't plant its own passkey or TOTP seed.
   */
  const recentOnly = (c: Context<HubEnv>) => {
    const s = sessionOf(c);
    if (!s) return { refused: refuse(c, 401, "signed_out") } as const;
    if (!accounts.recentAuth(accounts.digestOf(s.token))) {
      return {
        refused: refuse(
          c,
          403,
          "reauth_required",
          "confirm it's you: sign in again first",
        ),
      } as const;
    }
    return { session: s } as const;
  };
  const hops = options.trustedProxyHops ?? 0;
  /** Owner-only routes (H-11): a member's session gets 403, whatever it sends. */
  const ownerOf = (c: Context<HubEnv>, recent: boolean) => {
    const g = recent
      ? recentOnly(c)
      : (() => {
          const s = sessionOf(c);
          return s
            ? ({ session: s } as const)
            : ({ refused: refuse(c, 401, "signed_out") } as const);
        })();
    if (g.refused) return g;
    if (accounts.roleOf(g.session.userId) !== "owner") {
      return {
        refused: refuse(
          c,
          403,
          "owner_only",
          "only the Hub's owner can do this",
        ),
      } as const;
    }
    return g;
  };
  const ipOf = (c: Context<HubEnv>): string =>
    clientAddress(
      c.env.server.requestIP(c.req.raw)?.address ?? "unknown",
      c.req.header("x-forwarded-for"),
      hops,
    );
  /** The passkey RP of a request; the middleware has already matched Origin to Host. */
  const rpOf = (c: Context<HubEnv>) =>
    relyingParty(c.req.header("origin") ?? "");
  const NO_RP =
    "passkeys need the Hub's host name (or localhost), not an IP address";
  /** A WebAuthn response as the browser sent it; the library checks the rest. */
  const credentialOf = <T>(v: unknown): T | null =>
    v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string"
      ? (v as T)
      : null;

  return (app: HubApp) => {
    for (const path of ["/api/auth/*", "/api/setup/*"]) {
      app.use(path, async (c, next) => {
        // The app's exchange is called by a native app, which sends no `Origin`: what
        // authenticates it is the one-time code in its body, not a cookie (U-21).
        if (c.req.path === "/api/auth/app/exchange") return next();
        if (c.req.method !== "GET") {
          if (
            c.req.method === "POST" &&
            BEARER_AUTH_POST_PATHS.has(c.req.path) &&
            hasBearerAuthorization(c.req.header("authorization"))
          ) {
            const auth = resolveBearerRouteAuth(c);
            if (!auth.ok) return refuse(c, 401, "signed_out");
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
        return next();
      });
    }

    app.get("/api/auth/state", (c) => {
      const auth = resolveBearerRouteAuth(c);
      if (auth.source === "bearer" && !auth.ok) {
        return refuse(c, 401, "signed_out");
      }
      const s = auth.ok ? { token: auth.token, userId: auth.userId } : null;
      const profile = s ? accounts.profile(s.userId) : null;
      return c.json(
        {
          claimed: accounts.claimed(),
          signedIn: s !== null,
          ...(s && profile
            ? {
                loginName: profile.loginName,
                ...(profile.avatar ? { avatar: profile.avatar } : {}),
                totp: profile.totp,
                role: accounts.roleOf(s.userId) ?? "member",
                recent: accounts.recentAuth(accounts.digestOf(s.token)),
              }
            : {}),
        },
        200,
        NO_STORE,
      );
    });

    // ── First-run setup (W-01) ────────────────────────────────────────────────────
    // No claim code: the first visitor to an unclaimed Hub becomes its admin, so a new Hub
    // is kept private until set up. Once claimed, setup answers `claimed` and creates nothing.

    app.get("/api/setup/state", (c) =>
      c.json({ state: accounts.claimed() ? "claimed" : "open" }, 200, NO_STORE),
    );

    app.post("/api/setup/admin", async (c) => {
      if (accounts.claimed()) {
        return refuse(c, 409, "claimed", "this Hub has an owner");
      }
      const b = await body(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const r = await accounts.setupAdmin({
        loginName: str(b.username, 64),
        password: str(b.password),
        ip: ipOf(c),
        userAgent: ua(c),
      });
      if (!r.ok) {
        return refuse(
          c,
          r.code === "claimed" || r.code === "taken"
            ? 409
            : r.code === "rate_limited"
              ? 429
              : 400,
          r.code,
          r.message,
        );
      }
      return signedIn(c, r.token, 201);
    });

    app.post("/api/auth/login", async (c) => {
      const b = await body(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const totp = str(b.totp, 16);
      const r = await accounts.login({
        loginName: str(b.loginName, 64),
        password: str(b.password),
        totp: totp || undefined,
        ip: ipOf(c),
        userAgent: ua(c),
      });
      if (!r.ok) {
        // One answer for a wrong name and a wrong password: which one isn't said.
        return refuse(c, r.code === "rate_limited" ? 429 : 401, r.code);
      }
      return signedIn(c, r.token);
    });

    app.post("/api/auth/logout", (c) => {
      const auth = resolveBearerRouteAuth(c);
      if (auth.source === "bearer") {
        if (!auth.ok) return refuse(c, 401, "signed_out");
        accounts.endSession(auth.token);
        return c.json({ ok: true }, 200, NO_STORE);
      }
      if (auth.ok) accounts.endSession(auth.token);
      return c.json({ ok: true }, 200, {
        ...NO_STORE,
        "set-cookie": clearedSessionCookie(secureCookies),
      });
    });

    app.post("/api/auth/logout-everywhere", (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      accounts.endAllSessions(s.userId);
      return signedOut(c, s.bearer);
    });

    // ── Invites and members (H-11) ────────────────────────────────────────────────

    app.post("/api/auth/invites", (c) => {
      const g = ownerOf(c, true);
      if (g.refused) return g.refused;
      const r = accounts.createInvite(g.session.userId);
      if (!r.ok) return refuse(c, 409, "limit", r.message);
      // The token rides in the fragment, which never reaches a server log (PR-28).
      // A browser's `Origin` was matched to `Host` by the middleware; a native Bearer client
      // sends none (or one nobody checked), so the link is built from the request itself.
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
    });

    app.get("/api/auth/invites", (c) => {
      const g = ownerOf(c, false);
      if (g.refused) return g.refused;
      return c.json(
        { invites: accounts.listInvites(g.session.userId) },
        200,
        NO_STORE,
      );
    });

    app.post("/api/auth/invites/revoke", async (c) => {
      const g = ownerOf(c, false);
      if (g.refused) return g.refused;
      const b = await body(c);
      const ok = b
        ? accounts.revokeInvite(g.session.userId, str(b.inviteId, 64))
        : false;
      return ok
        ? c.json({ ok: true }, 200, NO_STORE)
        : refuse(c, 404, "unknown");
    });

    app.post("/api/auth/invite/accept", async (c) => {
      const b = await body(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const r = await accounts.acceptInvite({
        token: str(b.token, 128),
        loginName: str(b.loginName, 64),
        password: str(b.password),
        ip: ipOf(c),
        userAgent: ua(c),
      });
      if (!r.ok) {
        return refuse(
          c,
          r.code === "rate_limited"
            ? 429
            : r.code === "bad_invite"
              ? 403
              : r.code === "taken"
                ? 409
                : 400,
          r.code,
          r.message,
        );
      }
      return signedIn(c, r.token, 201);
    });

    app.get("/api/auth/members", (c) => {
      const g = ownerOf(c, false);
      if (g.refused) return g.refused;
      return c.json({ members: accounts.listMembers() }, 200, NO_STORE);
    });

    app.post("/api/auth/members/disable", async (c) => {
      const g = ownerOf(c, true);
      if (g.refused) return g.refused;
      const b = await body(c);
      const ok =
        b && typeof b.disabled === "boolean"
          ? accounts.setDisabled(str(b.userId, 64) as UserId, b.disabled)
          : false;
      return ok
        ? c.json({ ok: true }, 200, NO_STORE)
        : refuse(c, 400, "invalid", "no such member, or nothing to change");
    });

    app.post("/api/auth/reauth", async (c) => {
      const auth = resolveBearerRouteAuth(c);
      if (!auth.ok) return refuse(c, 401, "signed_out");
      const b = await body(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const totp = str(b.totp, 16);
      const r = await accounts.reauth({
        token: auth.token,
        password: str(b.password),
        totp: totp || undefined,
        ip: ipOf(c),
      });
      if (!r.ok)
        return refuse(c, r.code === "rate_limited" ? 429 : 401, r.code);
      return c.json({ ok: true }, 200, NO_STORE);
    });

    app.post("/api/auth/reauth/passkey", async (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      const rp = rpOf(c);
      if (!rp) return refuse(c, 400, "no_passkeys", NO_RP);
      const b = await body(c);
      const response = credentialOf<AuthenticationResponseJSON>(b?.response);
      const userId =
        b && response
          ? await passkeys.loginVerify(str(b.ceremony, 64), response, rp)
          : null;
      // Someone else's passkey proves nothing about this session.
      if (userId !== s.userId) return refuse(c, 401, "invalid");
      accounts.markRecent(accounts.digestOf(s.token));
      return c.json({ ok: true }, 200, NO_STORE);
    });

    app.post("/api/auth/totp/begin", (c) => {
      const g = recentOnly(c);
      if (g.refused) return g.refused;
      const s = g.session;
      const r = accounts.beginTotp(s.userId);
      return r ? c.json(r, 200, NO_STORE) : refuse(c, 400, "invalid");
    });

    app.post("/api/auth/totp/enable", async (c) => {
      const g = recentOnly(c);
      if (g.refused) return g.refused;
      const s = g.session;
      const b = await body(c);
      const ok = b ? accounts.enableTotp(s.userId, str(b.code, 16)) : false;
      return ok
        ? c.json({ ok: true }, 200, NO_STORE)
        : refuse(c, 400, "invalid", "that code doesn't match");
    });

    app.post("/api/auth/passkey/register/options", async (c) => {
      const g = recentOnly(c);
      if (g.refused) return g.refused;
      const s = g.session;
      const rp = rpOf(c);
      if (!rp) return refuse(c, 400, "no_passkeys", NO_RP);
      const r = await passkeys.registerOptions(s.userId, rp);
      return r
        ? c.json(r, 200, NO_STORE)
        : refuse(c, 409, "limit", "too many passkeys");
    });

    app.post("/api/auth/passkey/register/verify", async (c) => {
      const g = recentOnly(c);
      if (g.refused) return g.refused;
      const s = g.session;
      const rp = rpOf(c);
      if (!rp) return refuse(c, 400, "no_passkeys", NO_RP);
      const b = await body(c);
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
        ? c.json({ ok: true }, 201, NO_STORE)
        : refuse(c, 400, "invalid", "the passkey wasn't accepted");
    });

    app.post("/api/auth/passkey/login/options", async (c) => {
      const rp = rpOf(c);
      if (!rp) return refuse(c, 400, "no_passkeys", NO_RP);
      // Unauthenticated: shares the sign-in budget, so a flood can't push out others'
      // ceremonies (review F6).
      if (!accounts.attemptAllowed(ipOf(c)))
        return refuse(c, 429, "rate_limited");
      return c.json(await passkeys.loginOptions(rp), 200, NO_STORE);
    });

    app.post("/api/auth/passkey/login/verify", async (c) => {
      const rp = rpOf(c);
      if (!rp) return refuse(c, 400, "no_passkeys", NO_RP);
      const b = await body(c);
      const app = appPasskeyBinding(b?.app);
      if (b && "app" in b && !app) return refuse(c, 400, "invalid");
      const response = credentialOf<AuthenticationResponseJSON>(b?.response);
      const userId =
        b && response
          ? await passkeys.loginVerify(str(b.ceremony, 64), response, rp)
          : null;
      // A disabled member's passkey signs nobody in (H-11).
      if (!userId || accounts.roleOf(userId) === null) {
        return refuse(c, 401, "invalid");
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
    });

    // W-05 / INV-04: the skip belongs to the authenticated user, never a body-supplied id.
    app.get("/api/auth/passkey/setup", (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      return c.json(
        {
          passkeys: passkeys.list(s.userId).length,
          skipped: accounts.passkeySetupSkipped(s.userId),
        },
        200,
        NO_STORE,
      );
    });

    app.post("/api/auth/passkey/skip", (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      accounts.skipPasskeySetup(s.userId);
      return c.json({ ok: true }, 200, NO_STORE);
    });

    app.get("/api/auth/passkeys", (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      return c.json({ passkeys: passkeys.list(s.userId) }, 200, NO_STORE);
    });

    app.post("/api/auth/passkey/remove", async (c) => {
      const g = recentOnly(c);
      if (g.refused) return g.refused;
      const s = g.session;
      const b = await body(c);
      const ok = b ? passkeys.remove(s.userId, str(b.id, 1024)) : false;
      return ok
        ? c.json({ ok: true }, 200, NO_STORE)
        : refuse(c, 404, "unknown");
    });

    app.post("/api/auth/password", async (c) => {
      const s = sessionOf(c);
      if (!s) return refuse(c, 401, "signed_out");
      const b = await body(c);
      if (!b) return refuse(c, 400, "invalid", "expected a JSON object");
      const r = await accounts.changePassword(
        s.userId,
        str(b.current),
        str(b.next),
        ipOf(c),
      );
      if (!r.ok) {
        return refuse(
          c,
          r.code === "rate_limited" ? 429 : 400,
          r.code,
          r.message,
        );
      }
      // Every session of the account, this one included, has just been ended.
      return signedOut(c, s.bearer);
    });
  };
}
