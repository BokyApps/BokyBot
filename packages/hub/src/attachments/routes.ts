/**
 * `GET /api/attachments/<id>` (U-23): the bytes of one image a tool produced, or a file a
 * bot sent (OB-31), for the client that owns it; and `POST /api/uploads` (OB-47): one file
 * a person attaches to a chat message.
 *
 * Clients authenticate with the `boky_session` cookie (H-10, so a browser page never handles
 * a token) or an `Authorization: Bearer <token>` header carrying the session token (native
 * app). An unknown id and another user's id answer alike (404), the media type is the one
 * the Hub validated on upload — never the file's extension — and `content-length` comes from
 * that same stored size, so a response can't be longer than what was stored.
 *
 * When cookie-authenticated, an upload is a same-origin POST: the browser's `Origin` must name
 * this Hub (or one of the configured origins), and a request without one is refused, because
 * a page on another site could otherwise make the browser post a file with the user's cookie.
 * When a `Bearer` header is present, cookie fallback is disabled and a valid Bearer token
 * satisfies authentication without `Origin` or cookies. The body is read with a hard cap and
 * cancelled past it, never buffered without bound; the `content-type` header is only the
 * browser's claim and never decides the stored type.
 */

import {
  type Attachment,
  AttachmentId,
  ErrorCode,
  LIMITS,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { authenticateSession } from "../accounts/session-auth.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import {
  type AttachmentStore,
  attachmentMediaType,
  sanitizeUploadName,
} from "./store.ts";

/** The id is 26 random characters: no reason to let a browser or proxy keep it for long. */
const CACHE = { "cache-control": "private, max-age=3600" };
/**
 * A refusal must never be cached: an image fetched while a session had lapsed would stay
 * broken for an hour after signing back in (U-23 review 11).
 */
const NO_STORE = { "cache-control": "no-store" };

/**
 * `attachment` with the name twice (RFC 6266): an ASCII fallback for old clients, and the
 * real name UTF-8 encoded. Quotes, backslashes and controls never reach the header.
 */
export function contentDisposition(name: string): string {
  let clean = "";
  for (const ch of name.slice(0, 200)) {
    const c = ch.codePointAt(0) ?? 0;
    clean += c < 0x20 || c === 0x7f || '"\\/'.includes(ch) ? "_" : ch;
  }
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

export interface AttachmentRoutesOptions {
  attachments: AttachmentStore;
  /** The signed-in user of a session token, or null if it isn't one. */
  sessionUser: (token: string | undefined) => UserId | null;
  logger: Logger;
  /**
   * OB-47: canonical origins a browser may post an upload from. The request's own `Host`
   * is always accepted too (that is the page the Hub serves); anything else is refused.
   */
  origins?: readonly string[];
  /** OB-47: the largest upload body, `BOKY_UPLOAD_MAX_BYTES`. Default 25 MiB. */
  maxBytes?: number;
}

/** The default upload cap: `BOKY_UPLOAD_MAX_BYTES`'s own default. */
export const DEFAULT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Whether `origin` is this Hub's page (same `Host`) or one the operator allowed. */
function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.origin === origin && (url.host === host || allowed.has(url.origin))
  );
}

/** The body, or null when it is over `limit`; cancels the stream instead of reading on. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number,
  imageLimit: number,
): Promise<Uint8Array | "too_large" | "invalid"> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let head = new Uint8Array(0);
  let image = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      // Once the first bytes say image, the smaller image cap applies at once, so a 20 MiB
      // screenshot is not read to its end only to be refused.
      if (!image && head.length < 64) {
        head = Buffer.concat([Buffer.from(head), value.subarray(0, 64)]);
        const type = attachmentMediaType(head);
        image = type?.startsWith("image/") === true;
      }
      if (size > limit || (image && size > imageLimit)) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      parts.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return "invalid";
  } finally {
    reader.releaseLock();
  }
  return size === 0 ? "invalid" : Buffer.concat(parts);
}

export function attachmentRoutes(options: AttachmentRoutesOptions) {
  const maxBytes = options.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  const allowed = new Set(options.origins ?? []);
  return (app: HubApp): void => {
    app.get("/api/attachments/:id", async (c: Context<HubEnv>) => {
      const parsed = AttachmentId.safeParse(c.req.param("id"));
      if (!parsed.success) {
        options.logger.debug("refused a malformed attachment id");
        return c.json({ error: "not_found" }, 404, NO_STORE);
      }
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const userId = auth.userId;

      const row = options.attachments.get(userId, parsed.data);
      if (!row) return c.json({ error: "not_found" }, 404, NO_STORE);

      const file = Bun.file(options.attachments.fileFor(parsed.data));
      if (!(await file.exists())) {
        options.logger.warn("an attachment's bytes are missing", {
          attachmentId: row.id,
        });
        return c.json({ error: "not_found" }, 404, NO_STORE);
      }
      // OB-31: a file (anything not shown inline) is always a download, and so is media
      // asked for with `?download=1`. With `attachment`, `nosniff` and a sandbox CSP, an
      // HTML or SVG file a bot sent is saved, never run as a page on the Hub's origin.
      const inline =
        /^(image|audio|video)\//.test(row.mediaType) &&
        c.req.query("download") === undefined;
      return new Response(file, {
        headers: {
          "content-type": row.mediaType,
          ...(inline
            ? {}
            : {
                "content-disposition": contentDisposition(
                  row.name ?? `file-${row.id}`,
                ),
                "content-security-policy":
                  "sandbox; default-src 'none'; frame-ancestors 'none'",
              }),
          "content-length": String(row.size),
          // The Hub's `SECURITY_HEADERS` set this on every response, but the route states it
          // itself so it stays safe mounted alone: a body labelled `image/png` is never sniffed
          // as HTML even if the magic-byte check ever regresses (U-23 review 12).
          "x-content-type-options": "nosniff",
          ...CACHE,
        },
      });
    });

    app.post("/api/uploads", async (c: Context<HubEnv>) => {
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) {
        options.logger.warn("an upload was refused without a session", {
          audit: "upload.denied",
          reason: "signed_out",
        });
        return c.json({ error: "signed_out" }, 401, NO_STORE);
      }
      const userId = auth.userId;
      // Fail closed on a missing Origin when cookie-authenticated: only the web page posts
      // with cookies, so a request that cannot prove where it came from gets nothing.
      if (auth.source !== "bearer") {
        let host = c.req.header("host");
        if (!host) {
          try {
            host = new URL(c.req.url).host;
          } catch {
            host = undefined;
          }
        }
        if (!originAllowed(c.req.header("origin"), host, allowed)) {
          options.logger.warn("an upload was refused from another origin", {
            audit: "upload.denied",
            reason: "origin",
          });
          return c.json({ error: "origin" }, 403, NO_STORE);
        }
      }
      // A declared length over the cap is refused before a byte is read; a body that lies
      // about it is caught past the cap by the reader.
      const declared = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) {
        options.logger.warn("an upload was refused as too large", {
          audit: "upload.denied",
          reason: "too_large",
        });
        return c.json({ error: "too_large" }, 413, NO_STORE);
      }
      if (!c.req.raw.body) return c.json({ error: "invalid" }, 400, NO_STORE);
      const bytes = await readCapped(
        c.req.raw.body,
        maxBytes,
        LIMITS.attachmentBytes,
      );
      if (bytes === "too_large") {
        options.logger.warn("an upload was refused as too large", {
          audit: "upload.denied",
          reason: "too_large",
        });
        return c.json({ error: "too_large" }, 413, NO_STORE);
      }
      if (bytes === "invalid")
        return c.json({ error: "invalid" }, 400, NO_STORE);
      let attachment: Attachment;
      try {
        attachment = await options.attachments.saveUpload(userId, {
          bytes,
          name: sanitizeUploadName(c.req.query("name")),
          maxBytes,
        });
      } catch (e) {
        // `saveUpload` names only the rule and never the bytes; size caps are 413, busy is 503, corrupt payloads are 400.
        if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
          options.logger.warn(
            "an upload was refused because image processing is busy",
            {
              audit: "upload.denied",
              reason: "busy",
            },
          );
          return c.json({ error: "busy" }, 503, {
            ...NO_STORE,
            "retry-after": "2",
          });
        }
        if (e instanceof RpcError && e.code === ErrorCode.InvalidParams) {
          const tooLarge = e.message.includes("too large");
          if (tooLarge) {
            options.logger.warn("an upload was refused as too large", {
              audit: "upload.denied",
              reason: "too_large",
            });
            return c.json({ error: "too_large" }, 413, NO_STORE);
          }
          options.logger.warn("an upload was refused as invalid", {
            audit: "upload.denied",
            reason: "invalid",
            detail: e.message,
            size: bytes.byteLength,
          });
          return c.json({ error: "invalid" }, 400, NO_STORE);
        }
        throw e;
      }
      return c.json(attachment, 200, NO_STORE);
    });
  };
}
