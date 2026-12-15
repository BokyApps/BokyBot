import { type Context, Hono } from "hono";
import type { ConnectionRole } from "./auth.ts";
import type { WsData } from "./connection.ts";
import type { Logger } from "./log.ts";
import type { UiServer } from "./static.ts";

/**
 * Headers on every HTTP response. The CSP (SEC-11) keeps the UI to its own origin: no inline
 * script, no inline style, no framing, no `<base>`, no form posts elsewhere. Message text is
 * rendered as text (INV-21), so this is the second line of defence if a renderer ever slips.
 * `connect-src 'self'` also admits the same-origin WebSocket. HSTS is the TLS terminator's job.
 * `img-src blob:` lets the chat box preview a pasted or picked image from the browser's own copy
 * (OB-48). A `blob:` URL resolves only for the origin that created it, and nothing but this
 * origin's own script runs here, so it admits no outside image source.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  // Everything the UI loads is same-origin, so it can isolate itself fully; a page elsewhere
  // can't embed the Hub's responses either.
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  // Powerful features off, except the microphone for voice input (H-32), and only here.
  // Keep strictly to standard cross-browser directives so browsers don't log unrecognized
  // Permissions-Policy feature warnings (like `bluetooth` / `serial` / `usb`) on first load.
  "permissions-policy":
    "camera=(), geolocation=(), microphone=(self), payment=(), display-capture=()",
};

/**
 * RD-02: the policy for `/desktop/…` only. A box serves its own single-page app from the
 * Hub's origin (Selkies needs inline scripts, a wasm script policy and workers), so the
 * UI's strict policy would stop it loading. `frame-ancestors 'self'` keeps the box to this
 * Hub's own tab; nothing else in SECURITY_HEADERS is relaxed.
 */
export const DESKTOP_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
};

export type HubEnv = { Bindings: { server: Bun.Server<WsData> } };
export type HubApp = Hono<HubEnv>;

/** Who may talk to the Hub, resolved once the port is known. */
export interface AccessPolicy {
  /** Canonical origins a browser may open a WebSocket from. */
  origins: ReadonlySet<string>;
  /**
   * Host names the Hub answers to, or null for any. Set when bound to loopback, so a page
   * on a hostile name that is re-pointed (DNS rebinding) at 127.0.0.1 can't use the Hub.
   */
  hosts: ReadonlySet<string> | null;
}

export interface AppOptions {
  logger: Logger;
  ui: UiServer;
  /**
   * U-21: the mobile app's web build, served at `/app/`. Same origin as the Hub, so the
   * browser build of the phone app can sign in with the Hub's session cookie.
   */
  mobile?: UiServer | undefined;
  policy(): AccessPolicy;
  /** Hands the socket to the WebSocket layer. False if the request isn't a valid upgrade. */
  upgrade(
    role: ConnectionRole,
    req: Request,
    server: Bun.Server<WsData>,
  ): boolean;
  /** Mounts more routes (the API, from H-10 on) ahead of the static fallback. */
  routes?: (app: HubApp) => void;
}

/** The host name in a `Host` header (`name`, `name:port`, `[::1]:port`), lowercase, or null. */
export function hostnameOf(header: string): string | null {
  if (!/^[A-Za-z0-9.\-_[\]:]+$/.test(header)) return null;
  try {
    return new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The path as the client sent it: still percent-encoded, no query string. */
function rawPath(c: Context): string {
  const url = c.req.url;
  const start = url.indexOf("/", url.indexOf("://") + 3);
  if (start < 0) return "/";
  const end = url.search(/[?#]/);
  return url.slice(start, end < 0 ? undefined : end);
}

/** The path inside the mobile app's own directory: `/app/main.js` is `/main.js`. */
function appPath(path: string): string {
  const rest = path.slice("/app".length);
  return rest === "" ? "/" : rest;
}

const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

export function createApp(options: AppOptions): HubApp {
  const { logger, ui } = options;
  const app = new Hono<HubEnv>();

  // Security headers go on everything, including errors and 404s.
  app.use("*", async (c, next) => {
    await next();
    // The one exception is static.ts's SVG policy, which is stricter (a sandbox). Nothing
    // else may replace a header here, so a route can't quietly loosen the CSP (SEC-11
    // review L-4).
    // OB-31: so is a download's (`attachments/routes.ts`): a sandbox, so a file a bot sent
    // never runs as a page here even if a browser ignores `attachment`.
    const stricter =
      (c.res.headers.get("content-type")?.startsWith("image/svg+xml") ??
        false) ||
      (c.res.headers.get("content-disposition")?.startsWith("attachment") ??
        false);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (
        stricter &&
        name === "content-security-policy" &&
        c.res.headers.get(name)?.startsWith("sandbox")
      )
        continue;
      c.res.headers.set(name, value);
    }
    // RD-02: a desktop box's own page needs a policy that lets its app load; it stays on
    // this origin and may only be framed by this Hub.
    if (rawPath(c).startsWith("/desktop/")) {
      for (const [name, value] of Object.entries(DESKTOP_SECURITY_HEADERS)) {
        c.res.headers.set(name, value);
      }
    }
  });

  app.use("*", async (c, next) => {
    const started = performance.now();
    await next();
    // The path only: query strings can carry credentials.
    logger.debug("http", {
      method: c.req.method,
      path: rawPath(c).slice(0, 200),
      status: c.res.status,
      ms: Math.round(performance.now() - started),
    });
  });

  // DNS-rebinding guard for loopback-bound hubs.
  app.use("*", async (c, next) => {
    const { hosts } = options.policy();
    if (!hosts) return next();
    const header = c.req.header("host");
    const name = header === undefined ? null : hostnameOf(header);
    if (name === null || !hosts.has(name)) {
      logger.warn("rejected host header", {
        host: header?.slice(0, 100) ?? null,
      });
      return c.text(
        "unknown host: add its origin to BOKY_ALLOWED_ORIGINS to use this hub through it",
        421,
        { "cache-control": "no-store" },
      );
    }
    return next();
  });

  app.onError((err, c) => {
    logger.error("request failed", { err });
    return c.json({ error: "internal_error" }, 500);
  });
  app.notFound(notFound);

  // Deliberately minimal: no version, no uptime, nothing an attacker can fingerprint.
  app.get("/healthz", (c) =>
    c.json({ status: "ok" }, 200, { "cache-control": "no-store" }),
  );

  const socketRoute = (role: ConnectionRole) => (c: Context<HubEnv>) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.text("expected a WebSocket upgrade", 426, {
        upgrade: "websocket",
      });
    }
    // Browsers always send Origin on a WebSocket handshake; non-browser peers (nodes,
    // scripts) send none. A present Origin must be on the list: this is what stops a
    // hostile page from opening a socket as the user (cross-site WebSocket hijacking).
    const origin = c.req.header("origin");
    if (origin !== undefined && !options.policy().origins.has(origin)) {
      logger.warn("rejected websocket origin", {
        path: `/ws/${role}`,
        origin: origin.slice(0, 200),
      });
      return c.text("origin not allowed", 403);
    }
    if (!options.upgrade(role, c.req.raw, c.env.server)) {
      return c.text("websocket upgrade failed", 400);
    }
    // Bun owns the socket now and ignores this response.
    return new Response(null);
  };
  app.get("/ws/client", socketRoute("client"));
  app.get("/ws/node", socketRoute("node"));

  options.routes?.(app);

  // U-21: the phone app's own web build, served under `/app/`. It is mounted after the
  // routes above, so the app's sign-in page (`/app/login`) wins over the static
  // fallback: a static route cannot answer for it, and the app could not sign in.
  if (options.mobile) {
    const mobile = options.mobile;
    app.get("/app", (c) => c.redirect("/app/", 302));
    app.get("/app/*", (c) => mobile.serve(appPath(rawPath(c))));
  }

  // Reserved: an unknown API or socket path is a 404, never the single-page app.
  app.all("/api", notFound);
  app.all("/api/*", notFound);
  app.all("/ws", notFound);
  app.all("/ws/*", notFound);

  app.get("*", (c) => ui.serve(rawPath(c)));
  app.all("*", (c) =>
    c.text("method not allowed", 405, { allow: "GET, HEAD" }),
  );

  return app;
}
