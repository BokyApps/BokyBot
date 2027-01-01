import {
  DESKTOP_REQUEST_BODY_MAX,
  DesktopBoxId,
  DeviceId,
  ErrorCode,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { z } from "zod";
import { readSessionCookie } from "../accounts/cookie.ts";
import type { WsData } from "../connection.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import { type DesktopService, newDesktopTunnelId } from "./service.ts";

const sessionBody = z.object({
  deviceId: DeviceId.optional(),
  boxId: DesktopBoxId,
});

const SAFE_RESPONSE_HEADERS = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-range",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "vary",
]);

export interface DesktopRoutesOptions {
  desktop: DesktopService;
  sessionUser(token: string): UserId | null;
  origins: () => string[];
  logger: Logger;
}

const NO_STORE = { "cache-control": "no-store" };
const unauthorized = () =>
  new Response("unauthorised", { status: 401, headers: NO_STORE });
const notFound = () =>
  new Response("not found", { status: 404, headers: NO_STORE });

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
      if (origin === undefined) return c.text("origin required", 403);
      if (!options.origins().includes(origin)) {
        logger.warn("rejected a desktop cookie request from another origin");
        return c.text("origin not allowed", 403);
      }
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
          ...NO_STORE,
          "set-cookie": desktop.cookieLine(minted.cookie, parsed.data.boxId),
        });
      } catch (err) {
        if (
          err instanceof RpcError &&
          err.code === ErrorCode.Conflict &&
          (err.message === "device_offline" ||
            err.message === "desktop_stopped")
        ) {
          return c.json({ error: err.message }, 409, NO_STORE);
        }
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
        const carried = (c.req.header("cookie") ?? "")
          .split(";")
          .map((part) => part.split("=")[0]?.trim())
          .filter((name): name is string => Boolean(name));
        logger.warn("a desktop request had no valid cookie", {
          boxId,
          method: c.req.method,
          upgrade: c.req.header("upgrade")?.toLowerCase() === "websocket",
          carried,
        });
        return unauthorized();
      }
      const path = tunnelPath(c.req.url, boxId);
      if (path === null) return notFound();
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
        const ok = c.env.server.upgrade(c.req.raw, {
          data: {
            role: "desktop",
            remoteAddress: "unknown",
            desktop: {
              tunnelId: newDesktopTunnelId(),
              boxId: boxId as DesktopBoxId,
              deviceId: grant.deviceId,
              userId: grant.userId,
              path,
            },
          } satisfies WsData,
        });
        return ok
          ? new Response(null, { headers: setCookie })
          : c.text("websocket upgrade failed", 400);
      }

      let body: Uint8Array | undefined;
      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        const declared = Number(c.req.header("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > DESKTOP_REQUEST_BODY_MAX) {
          return c.text("payload too large", 413);
        }
        const buffer = await c.req.arrayBuffer();
        if (buffer.byteLength > DESKTOP_REQUEST_BODY_MAX) {
          return c.text("payload too large", 413);
        }
        if (buffer.byteLength > 0) body = new Uint8Array(buffer);
      }

      try {
        const result = await desktop.http(
          { ...grant, renew: null },
          {
            method: c.req.method,
            path,
            headers: [...c.req.raw.headers],
            ...(body ? { body } : {}),
          },
          c.req.raw.signal,
        );
        const out = new Headers();
        const boxPrefix = `/desktop/${encodeURIComponent(boxId)}/`;
        for (const [name, value] of result.headers) {
          const lower = name.toLowerCase();
          if (lower === "location") {
            if (value.startsWith(boxPrefix) && !/[\r\n]/.test(value)) {
              out.set(lower, value);
            }
            continue;
          }
          if (SAFE_RESPONSE_HEADERS.has(lower)) out.append(lower, value);
        }
        if (result.status >= 500) {
          logger.warn("a desktop box answered with an error", {
            boxId,
            status: result.status,
          });
        }
        out.set("content-length", String(result.body.byteLength));
        out.set("cache-control", "no-store");
        for (const [name, value] of Object.entries(setCookie))
          out.set(name, value);
        const copy = new ArrayBuffer(result.body.byteLength);
        new Uint8Array(copy).set(result.body);
        return new Response(new Blob([copy]), {
          status: result.status,
          headers: out,
        });
      } catch (error) {
        logger.warn("a desktop request failed", {
          boxId,
          error: error instanceof Error ? error.name : typeof error,
          code: (error as { code?: unknown }).code,
        });
        return new Response("the desktop did not answer", {
          status: 502,
          headers: NO_STORE,
        });
      }
    };

    app.all("/desktop/:boxId/*", serve);
  };
}
