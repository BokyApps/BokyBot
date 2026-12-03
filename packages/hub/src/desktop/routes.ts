/**
 * RD-02: the `/desktop/…` routes — the one place a browser reaches a box.
 *
 *   POST /desktop/session            a signed-in owner asks for one box's cookie
 *   GET  /desktop/<boxId>            redirect to the trailing-slash path the cookie covers
 *   *    /desktop/<boxId>/*          the box, over an HTTP or WebSocket tunnel
 *
 * Each request is checked twice: the signed cookie proves this browser may open **this**
 * box, and the service proves the device is online before it opens a tunnel. A missing,
 * expired or foreign cookie is one `401` and says nothing about whether the box exists.
 */

import {
  DESKTOP_REQUEST_BODY_MAX,
  DesktopBoxId,
  type DesktopTunnelId,
  DeviceId,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { z } from "zod";
import { readSessionCookie } from "../accounts/cookie.ts";
import type { WsData } from "../connection.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import type { DesktopService } from "./service.ts";

/** The one body the cookie mint takes; the service checks the device and box again. */
const sessionBody = z.object({
  deviceId: DeviceId,
  boxId: DesktopBoxId,
});

export interface DesktopRoutesOptions {
  desktop: DesktopService;
  /** The session behind a cookie value, or null (same check every signed-in route makes). */
  sessionUser(token: string): UserId | null;
  /** Origins a browser request must come from (the Hub's own page, or an allowed one). */
  origins: () => string[];
  logger: Logger;
}

const unauthorized = (): Response =>
  new Response("unauthorised", {
    status: 401,
    headers: { "cache-control": "no-store" },
  });

const notFound = (): Response =>
  new Response("not found", {
    status: 404,
    headers: { "cache-control": "no-store" },
  });

/** The path the box should see: everything after `/desktop/<boxId>`, query included. */
export function tunnelPath(rawUrl: string, boxId: string): string | null {
  const url = new URL(rawUrl);
  const prefix = `/desktop/${boxId}`;
  if (!url.pathname.startsWith(prefix)) return null;
  const rest = url.pathname.slice(prefix.length);
  if (rest !== "" && !rest.startsWith("/")) return null;
  return `${rest === "" ? "/" : rest}${url.search}`;
}

export function desktopRoutes(
  options: DesktopRoutesOptions,
): (app: HubApp) => void {
  const { desktop, logger } = options;

  return (app) => {
    app.post("/desktop/session", async (c) => {
      const origin = c.req.header("origin");
      if (origin !== undefined && !options.origins().includes(origin)) {
        logger.warn("rejected a desktop cookie request from another origin");
        return c.text("origin not allowed", 403);
      }
      if (origin === undefined) return c.text("origin required", 403);
      const { sessionCookie } = readSessionCookie(c.req.header("cookie"));
      const user = sessionCookie ? options.sessionUser(sessionCookie) : null;
      if (!user) return unauthorized();
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "invalid" }, 400);
      }
      const parsed = sessionBody.safeParse(body);
      if (!parsed.success) return c.json({ error: "invalid" }, 400);
      try {
        const minted = await desktop.mint(
          user,
          parsed.data.deviceId,
          parsed.data.boxId,
        );
        return c.json({ path: minted.path }, 200, {
          "cache-control": "no-store",
          "set-cookie": desktop.cookieLine(minted.cookie, parsed.data.boxId),
        });
      } catch {
        // An unknown device, another user's device and a box that isn't there are one
        // answer: the route is not an oracle for what exists.
        return notFound();
      }
    });

    app.get("/desktop/:boxId", (c) => {
      const boxId = c.req.param("boxId");
      if (!/^dsb_[A-Za-z0-9]{6,64}$/.test(boxId)) return notFound();
      return c.redirect(`/desktop/${boxId}/`, 308);
    });

    const serve = async (c: Context<HubEnv>) => {
      const boxId = c.req.param("boxId") ?? "";
      if (!/^dsb_[A-Za-z0-9]{6,64}$/.test(boxId)) return notFound();
      const grant = desktop.verify(c.req.header("cookie"), boxId);
      if (!grant) {
        // RD-03: a viewer whose cookie didn't arrive sees one blank 401; say which request
        // it was, and which cookies it carried (names only, never a value).
        const names = (c.req.header("cookie") ?? "")
          .split(";")
          .map((part) => part.split("=")[0]?.trim())
          .filter((name) => name !== undefined && name !== "");
        logger.warn("a desktop request had no valid cookie", {
          boxId,
          method: c.req.method,
          upgrade: c.req.header("upgrade")?.toLowerCase() === "websocket",
          carried: names,
        });
        return unauthorized();
      }
      const path = tunnelPath(c.req.url, boxId);
      if (path === null) return notFound();
      // The cookie is renewed only when it is close to lapsing, so an open viewer keeps its
      // 15 minutes without a `Set-Cookie` on every asset.
      const renew = desktop.expiring(grant)
        ? await desktop
            .mint(grant.userId, grant.deviceId, boxId)
            .then((m) => desktop.cookieLine(m.cookie, boxId))
            .catch(() => undefined)
        : undefined;
      const setCookie = renew ? { "set-cookie": renew } : {};

      if (c.req.header("upgrade")?.toLowerCase() === "websocket") {
        const origin = c.req.header("origin");
        if (origin === undefined || !options.origins().includes(origin)) {
          logger.warn("rejected a desktop websocket from another origin");
          return c.text("origin not allowed", 403);
        }
        const tunnelId = `dtl_${randomBody()}` as DesktopTunnelId;
        const ok = c.env.server.upgrade(c.req.raw, {
          data: {
            role: "desktop",
            remoteAddress: "unknown",
            desktop: {
              tunnelId,
              boxId: boxId as DesktopBoxId,
              deviceId: grant.deviceId,
              userId: grant.userId,
              path,
            },
          } satisfies WsData,
        });
        if (!ok) return c.text("websocket upgrade failed", 400);
        // Bun owns the socket now; the server's `open` handler attaches it.
        return new Response(null, { headers: setCookie });
      }

      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        const declared = Number(c.req.header("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > DESKTOP_REQUEST_BODY_MAX) {
          return c.text("payload too large", 413);
        }
      }
      let body: Uint8Array | undefined;
      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        const buffer = await c.req.arrayBuffer();
        if (buffer.byteLength > DESKTOP_REQUEST_BODY_MAX) {
          return c.text("payload too large", 413);
        }
        if (buffer.byteLength > 0) body = new Uint8Array(buffer);
      }
      const headers: Array<[string, string]> = [];
      for (const [name, value] of c.req.raw.headers) {
        headers.push([name, value]);
      }
      try {
        const result = await desktop.http(
          { ...grant, renew: null },
          {
            method: c.req.method,
            path,
            headers,
            ...(body ? { body } : {}),
          },
          c.req.raw.signal,
        );
        const out = new Headers();
        for (const [name, value] of result.headers) out.append(name, value);
        if (result.status >= 500) {
          // RD-03: the box itself answered with an error (its own nginx, usually), which is
          // what a person sees as an error page rather than a desktop.
          logger.warn("a desktop box answered with an error", {
            boxId,
            status: result.status,
          });
        }
        // The body is buffered here, so its length is this Hub's to state (the box's own
        // content-length described a stream, and content-encoding stays true because the
        // node never decompressed).
        out.set("content-length", String(result.body.byteLength));
        out.set("cache-control", "no-store");
        for (const [name, value] of Object.entries(setCookie))
          out.set(name, value);
        // A Blob's bytes are copied into an ArrayBuffer the DOM types accept; the tunnel's
        // body is a plain view of a Buffer, whose backing store TypeScript widens to
        // ArrayBufferLike.
        const copy = new ArrayBuffer(result.body.byteLength);
        new Uint8Array(copy).set(result.body);
        return new Response(new Blob([copy]), {
          status: result.status,
          headers: out,
        });
      } catch (error) {
        // RD-03: a failed tunnel is what a person sees as a blank desktop, so it gets a
        // line in the journal (the box's or the node's own text stays out of it).
        logger.warn("a desktop request failed", {
          boxId,
          error: error instanceof Error ? error.name : typeof error,
          code: (error as { code?: unknown }).code,
        });
        return new Response("the desktop did not answer", {
          status: 502,
          headers: { "cache-control": "no-store" },
        });
      }
    };

    app.all("/desktop/:boxId/*", serve);
  };
}

/** 24 lowercase base32 characters, the tunnel id's body. */
function randomBody(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let out = "";
  for (const byte of bytes) out += alphabet[byte & 31] as string;
  return out;
}
