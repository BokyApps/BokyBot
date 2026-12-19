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

const CACHE = { "cache-control": "private, max-age=3600" };
const NO_STORE = { "cache-control": "no-store" };

export const DEFAULT_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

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
  sessionUser: (token: string | undefined) => UserId | null;
  logger: Logger;
  origins?: readonly string[];
  maxBytes?: number;
}

function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return (
      url.origin === origin && (url.host === host || allowed.has(url.origin))
    );
  } catch {
    return false;
  }
}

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
      if (!image && head.length < 64) {
        head = Buffer.concat([Buffer.from(head), value.subarray(0, 64)]);
        image = attachmentMediaType(head)?.startsWith("image/") === true;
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
    const deny = (
      c: Context<HubEnv>,
      status: 400 | 401 | 403 | 404 | 413 | 503,
      reason: string,
      extra?: Record<string, string>,
    ) => {
      options.logger.warn(`an upload was refused: ${reason}`, {
        audit: "upload.denied",
        reason,
        ...extra,
      });
      return c.json(
        { error: reason },
        status,
        status === 503 ? { ...NO_STORE, "retry-after": "2" } : NO_STORE,
      );
    };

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

      const row = options.attachments.get(auth.userId, parsed.data);
      if (!row) return c.json({ error: "not_found" }, 404, NO_STORE);

      const file = Bun.file(options.attachments.fileFor(parsed.data));
      if (!(await file.exists())) {
        options.logger.warn("an attachment's bytes are missing", {
          attachmentId: row.id,
        });
        return c.json({ error: "not_found" }, 404, NO_STORE);
      }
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
      if (!auth.ok) return deny(c, 401, "signed_out");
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
          return deny(c, 403, "origin");
        }
      }
      const declared = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) {
        return deny(c, 413, "too_large");
      }
      if (!c.req.raw.body) return c.json({ error: "invalid" }, 400, NO_STORE);
      const bytes = await readCapped(
        c.req.raw.body,
        maxBytes,
        LIMITS.attachmentBytes,
      );
      if (bytes === "too_large") return deny(c, 413, "too_large");
      if (bytes === "invalid")
        return c.json({ error: "invalid" }, 400, NO_STORE);

      let attachment: Attachment;
      try {
        attachment = await options.attachments.saveUpload(auth.userId, {
          bytes,
          name: sanitizeUploadName(c.req.query("name")),
          maxBytes,
        });
      } catch (e) {
        if (e instanceof RpcError && e.code === ErrorCode.RateLimited) {
          return deny(c, 503, "busy");
        }
        if (e instanceof RpcError && e.code === ErrorCode.InvalidParams) {
          if (e.message.includes("too large")) return deny(c, 413, "too_large");
          return deny(c, 400, "invalid", {
            detail: e.message,
            size: String(bytes.byteLength),
          });
        }
        throw e;
      }
      return c.json(attachment, 200, NO_STORE);
    });
  };
}
