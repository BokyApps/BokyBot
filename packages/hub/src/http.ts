import { type Context, Hono } from "hono";
import type { ConnectionRole } from "./auth.ts";
import type { WsData } from "./connection.ts";
import type { Logger } from "./log.ts";
import type { UiServer } from "./static.ts";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy":
    "camera=(), geolocation=(), microphone=(self), payment=(), display-capture=()",
};

/** Relaxed CSP scoped strictly to `/desktop/…` so Selkies can load inline/wasm/worker assets. */
export const DESKTOP_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
};

const SECURITY_HEADER_ENTRIES = Object.entries(SECURITY_HEADERS);
const DESKTOP_HEADER_ENTRIES = Object.entries(DESKTOP_SECURITY_HEADERS);

export type HubEnv = {
  Bindings: { server: Bun.Server<WsData>; peerAddress?: string | undefined };
};
export type HubApp = Hono<HubEnv>;

export interface AccessPolicy {
  origins: ReadonlySet<string>;
  hosts: ReadonlySet<string> | null;
}

export interface AppOptions {
  logger: Logger;
  ui: UiServer;
  mobile?: UiServer | undefined;
  policy(): AccessPolicy;
  upgrade(
    role: ConnectionRole,
    req: Request,
    server: Bun.Server<WsData>,
  ): boolean;
  routes?: (app: HubApp) => void;
}

export function hostnameOf(header: string): string | null {
  if (!/^[A-Za-z0-9.\-_[\]:]+$/.test(header)) return null;
  try {
    return new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Percent-encoded pathname without query or fragment, avoiding `new URL()`. */
export function rawPathOf(url: string): string {
  const scheme = url.indexOf("://");
  const start = url.indexOf("/", scheme >= 0 ? scheme + 3 : 0);
  if (start < 0) return "/";
  let end = url.length;
  const q = url.indexOf("?", start);
  const h = url.indexOf("#", start);
  if (q >= 0 && q < end) end = q;
  if (h >= 0 && h < end) end = h;
  return url.slice(start, end);
}

const appPath = (path: string) => path.slice("/app".length) || "/";
const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

export function createApp(options: AppOptions): HubApp {
  const { logger, ui } = options;
  const app = new Hono<HubEnv>();

  app.use("*", async (c, next) => {
    const started = performance.now();
    const path = rawPathOf(c.req.url);
    await next();
    const headers = c.res.headers;
    const stricter =
      (headers.get("content-type")?.startsWith("image/svg+xml") ?? false) ||
      (headers.get("content-disposition")?.startsWith("attachment") ?? false);
    const preserveSandbox =
      stricter &&
      (headers.get("content-security-policy")?.startsWith("sandbox") ?? false);
    for (const [name, value] of SECURITY_HEADER_ENTRIES) {
      if (preserveSandbox && name === "content-security-policy") continue;
      headers.set(name, value);
    }
    if (path.startsWith("/desktop/")) {
      for (const [name, value] of DESKTOP_HEADER_ENTRIES) {
        if (preserveSandbox && name === "content-security-policy") continue;
        headers.set(name, value);
      }
    }
    logger.debug("http", {
      method: c.req.method,
      path: path.slice(0, 200),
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

  app.get("/healthz", (c) => {
    const headers: Record<string, string> = { "cache-control": "no-store" };
    const bootId = process.env.BOKY_DESKTOP_BOOT_ID;
    if (bootId) headers["x-boky-boot-id"] = bootId;
    return c.json({ status: "ok" }, 200, headers);
  });

  const socketRoute = (role: ConnectionRole) => (c: Context<HubEnv>) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.text("expected a WebSocket upgrade", 426, {
        upgrade: "websocket",
      });
    }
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
    return new Response(null);
  };
  app.get("/ws/client", socketRoute("client"));
  app.get("/ws/node", socketRoute("node"));

  options.routes?.(app);

  if (options.mobile) {
    const mobile = options.mobile;
    app.get("/app", (c) => c.redirect("/app/", 302));
    app.get("/app/*", (c) => mobile.serve(appPath(rawPathOf(c.req.url))));
  }

  app.all("/api", notFound);
  app.all("/api/*", notFound);
  app.all("/ws", notFound);
  app.all("/ws/*", notFound);

  app.get("*", (c) => ui.serve(rawPathOf(c.req.url)));
  app.all("*", (c) =>
    c.text("method not allowed", 405, { allow: "GET, HEAD" }),
  );

  return app;
}
