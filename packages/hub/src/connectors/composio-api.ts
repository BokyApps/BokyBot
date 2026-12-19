/**
 * CN-09: Composio REST API v3.1 client (`https://backend.composio.dev/api/v3.1`).
 */
import { z } from "zod";
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import {
  compactObj,
  isRecord,
  parseOptionalRecord,
  parseOptionalString,
  parseOptionalTimestamp,
  parseOrThrow,
  pinnedJsonCall,
  RE_CTRL_RANGE_G,
  RE_WHITESPACE_G,
  readStreamText,
  resolveChecked,
} from "./shared.ts";

export const COMPOSIO_HOST = "backend.composio.dev";
export const COMPOSIO_CONSUMER_HOST = "connect.composio.dev";
export const COMPOSIO_CONSUMER_MCP_URL = `https://${COMPOSIO_CONSUMER_HOST}/mcp`;
export const COMPOSIO_CONSUMER_AUTH_HEADER = "x-consumer-api-key";
const COMPOSIO_BASE = `https://${COMPOSIO_HOST}/api/v3.1`;
export const isComposioConsumerKey = (key: string) => key.startsWith("ck_");

const MAX_TOOLKITS = 100;
const MAX_TOOLS = 500;
const TOOLS_PAGE = 100;
const MAX_TOOL_PAGES = 10;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_ERROR_BODY = 4096;

export type ComposioErrorKind =
  | "auth"
  | "forbidden"
  | "quota"
  | "not_found"
  | "redirect"
  | "unreachable"
  | "server"
  | "invalid";

const messages: Record<ComposioErrorKind, string> = {
  auth: "Composio refused the API key.",
  forbidden: "Composio refused access for this API key.",
  quota: "Composio is out of quota or rate-limited.",
  not_found: "Composio didn't find that item.",
  redirect:
    "Composio redirected the request; the Hub doesn't follow redirects.",
  unreachable: "Composio couldn't be reached.",
  server: "Composio had a server error.",
  invalid: "Composio rejected the request.",
};

export class ComposioApiError extends Error {
  constructor(
    readonly kind: ComposioErrorKind,
    readonly status?: number,
    readonly errorCode?: number,
    readonly errorSlug?: string,
  ) {
    super(messages[kind]);
    this.name = "ComposioApiError";
  }
}

export interface ComposioToolkit {
  slug: string;
  name: string;
  description?: string;
}
export interface ComposioTool {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
  input?: unknown;
}
export interface ComposioAccount {
  id: string;
  toolkit: string;
  status: string;
  alias?: string;
  isDefault?: boolean;
  userInfo?: Record<string, unknown>;
  state?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  email?: string;
  name?: string;
  connectedAt?: number;
}
export interface ComposioLink {
  url: string;
  connectedAccountId: string;
}
export interface ComposioExecuteResult {
  resultType: "completed" | "failed" | "blocked" | "input_required";
  data: unknown;
}
export interface ComposioApiOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
}
export interface ComposioApi {
  verify(key: string): Promise<void>;
  createSession(key: string, userId: string): Promise<string>;
  patchSession(
    key: string,
    sessionId: string,
    toolkits: string[],
  ): Promise<void>;
  deleteSession(key: string, sessionId: string): Promise<void>;
  toolkits(key: string, query: string): Promise<ComposioToolkit[]>;
  link(key: string, sessionId: string, toolkit: string): Promise<ComposioLink>;
  accounts(key: string, userId: string): Promise<ComposioAccount[]>;
  tools(key: string, sessionId: string): Promise<ComposioTool[]>;
  execute(
    key: string,
    sessionId: string,
    slug: string,
    args: Record<string, unknown>,
  ): Promise<ComposioExecuteResult>;
  deleteAccount(key: string, id: string): Promise<void>;
}

const Slug = z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/);
const ToolSlug = z.string().regex(/^[A-Z0-9_]{1,160}$/);
const ErrorSlug = /^[A-Z][A-Za-z0-9_]{1,63}$/;
const ToolkitItem = z.object({
  slug: Slug,
  name: z.string().min(1).max(200),
  meta: z
    .object({ description: z.string().max(50_000).nullish() })
    .passthrough()
    .nullish(),
});
const ToolkitPage = z.object({ items: z.array(z.unknown()).max(MAX_TOOLKITS) });
const ToolItem = z.object({
  slug: ToolSlug,
  name: z.string().min(1).max(300),
  description: z.string().max(100_000).nullish(),
  human_description: z.string().max(100_000).nullish(),
  toolkit: z.object({ slug: Slug }).passthrough(),
  input_parameters: z.unknown().optional(),
  is_deprecated: z.boolean().nullish(),
});
const ToolPage = z.object({
  items: z.array(z.unknown()).max(MAX_TOOLS),
  next_cursor: z.string().max(2000).nullish(),
});
const AccountItem = z
  .object({
    id: z.string().min(1).max(200),
    toolkit: z.object({ slug: Slug }).passthrough(),
    status: z.string().min(1).max(64),
  })
  .passthrough();
const AccountPage = z.object({ items: z.array(z.unknown()).max(1000) });
const SessionCreated = z.object({ session_id: z.string().min(1).max(200) });
const LinkCreated = z.object({
  redirect_url: z.string().min(1).max(2048),
  connected_account_id: z.string().min(1).max(200),
});
const Executed = z.object({
  result_type: z.enum(["completed", "failed", "blocked", "input_required"]),
  data: z.unknown().optional(),
});
const ErrorPage = z.object({}).passthrough();

const ERR_INVALID = () => new ComposioApiError("invalid");
const ERR_UNREACHABLE = () => new ComposioApiError("unreachable");
const STREAM_ERRORS = {
  timeout: ERR_UNREACHABLE,
  tooLarge: ERR_INVALID,
  unreachable: ERR_UNREACHABLE,
};
const optBool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

const firstFrom = <T>(
  raw: Record<string, unknown>,
  keys: readonly string[],
  fn: (v: unknown) => T | undefined,
): T | undefined => {
  for (const k of keys) {
    const out = fn(raw[k]);
    if (out !== undefined) return out;
  }
  return undefined;
};

async function readErrorMeta(response: Response, signal: AbortSignal) {
  try {
    const text = await readStreamText(
      response,
      MAX_ERROR_BODY,
      signal,
      STREAM_ERRORS,
    );
    const parsed = JSON.parse(text) as unknown;
    const err = isRecord(parsed) ? parsed.error : null;
    if (!isRecord(err)) return {};
    return compactObj({
      errorCode:
        typeof err.code === "number" &&
        Number.isInteger(err.code) &&
        err.code >= 1 &&
        err.code <= 999_999
          ? err.code
          : undefined,
      errorSlug:
        typeof err.slug === "string" && ErrorSlug.test(err.slug)
          ? err.slug
          : undefined,
    });
  } catch {
    return {};
  }
}

export function createComposioApi(
  options: ComposioApiOptions = {},
): ComposioApi {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function call(
    key: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (!path.startsWith("/") || path.length > 2000) throw ERR_INVALID();
    const url = `${COMPOSIO_BASE}${path}`;
    const target = new URL(url);
    if (target.protocol !== "https:" || target.hostname !== COMPOSIO_HOST) {
      throw ERR_INVALID();
    }
    const resolved = await resolveChecked(target.hostname, lookup);
    if (resolved.status !== "ok") throw ERR_UNREACHABLE();
    return pinnedJsonCall({
      url,
      method,
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        "user-agent": "BokyBot/0.1 (composio)",
        "x-api-key": key,
      },
      ...(body !== undefined ? { body } : {}),
      addresses: resolved.addresses,
      fetchFn,
      timeoutMs,
      maxBody: MAX_BODY,
      emptyStatuses: [204, 205, 304],
      streamErrors: STREAM_ERRORS,
      onRedirect: (s) => new ComposioApiError("redirect", s),
      onHttpError: async (res, sig) => {
        const meta = await readErrorMeta(res, sig);
        const s = res.status;
        const kind: ComposioErrorKind =
          s === 401
            ? "auth"
            : s === 403
              ? "forbidden"
              : s === 402 || s === 429
                ? "quota"
                : s === 404
                  ? "not_found"
                  : s >= 500
                    ? "server"
                    : "invalid";
        return new ComposioApiError(kind, s, meta.errorCode, meta.errorSlug);
      },
      onBadJson: ERR_INVALID,
      onUnreachable: ERR_UNREACHABLE,
      isOwnError: (e) => e instanceof ComposioApiError,
    });
  }

  const deleteIgnoringNotFound = async (key: string, path: string) => {
    try {
      const body = await call(key, "DELETE", path);
      if (body !== null) parseOrThrow(ErrorPage, body, ERR_INVALID);
    } catch (e) {
      if (e instanceof ComposioApiError && e.kind === "not_found") return;
      throw e;
    }
  };

  const sessionBody = (toolkits: string[], preloadAll = false) => ({
    toolkits: { enable: toolkits },
    manage_connections: { enable: false },
    workbench: { enable: false },
    search: { enable: false },
    execute: { enable_multi_execute: false },
    ...(preloadAll ? { preload: { tools: "all" } } : {}),
  });

  return {
    async verify(key) {
      parseOrThrow(
        ToolkitPage,
        await call(key, "GET", "/toolkits?limit=1"),
        ERR_INVALID,
      );
    },
    async createSession(key, userId) {
      return parseOrThrow(
        SessionCreated,
        await call(key, "POST", "/tool_router/session", {
          user_id: userId,
          ...sessionBody([]),
        }),
        ERR_INVALID,
      ).session_id;
    },
    async patchSession(key, sessionId, toolkits) {
      parseOrThrow(
        SessionCreated,
        await call(
          key,
          "PATCH",
          `/tool_router/session/${encodeURIComponent(sessionId)}`,
          sessionBody(toolkits, true),
        ),
        ERR_INVALID,
      );
    },
    deleteSession: (key, id) =>
      deleteIgnoringNotFound(
        key,
        `/tool_router/session/${encodeURIComponent(id)}`,
      ),
    async toolkits(key, query) {
      const s = query.trim();
      const path = `/toolkits?limit=${MAX_TOOLKITS}${s ? `&search=${encodeURIComponent(s)}` : ""}`;
      const page = parseOrThrow(
        ToolkitPage,
        await call(key, "GET", path),
        ERR_INVALID,
      );
      const out: ComposioToolkit[] = [];
      for (const item of page.items) {
        const p = ToolkitItem.safeParse(item);
        if (!p.success) continue;
        const desc = p.data.meta?.description
          ?.replace(RE_CTRL_RANGE_G, " ")
          .replace(RE_WHITESPACE_G, " ")
          .trim();
        out.push(
          compactObj({
            slug: p.data.slug,
            name: p.data.name,
            description: desc ? desc.slice(0, 300) : undefined,
          }),
        );
      }
      return out;
    },
    async link(key, sessionId, toolkit) {
      const p = parseOrThrow(
        LinkCreated,
        await call(
          key,
          "POST",
          `/tool_router/session/${encodeURIComponent(sessionId)}/link`,
          { toolkit },
        ),
        ERR_INVALID,
      );
      return {
        url: p.redirect_url,
        connectedAccountId: p.connected_account_id,
      };
    },
    async accounts(key, userId) {
      const page = parseOrThrow(
        AccountPage,
        await call(
          key,
          "GET",
          `/connected_accounts?limit=100&account_type=ALL&user_ids=${encodeURIComponent(userId)}`,
        ),
        ERR_INVALID,
      );
      const out: ComposioAccount[] = [];
      for (const item of page.items) {
        const p = AccountItem.safeParse(item);
        if (!p.success) continue;
        const raw = p.data as Record<string, unknown>;
        out.push(
          compactObj({
            id: p.data.id,
            toolkit: p.data.toolkit.slug,
            status: p.data.status.toUpperCase(),
            alias: firstFrom(raw, ["alias", "connection_alias", "label"], (v) =>
              parseOptionalString(v, 100),
            ),
            isDefault: firstFrom(
              raw,
              ["is_default", "isDefault", "default"],
              optBool,
            ),
            userInfo: firstFrom(
              raw,
              ["user_info", "userInfo", "account_info", "accountInfo"],
              parseOptionalRecord,
            ),
            state: parseOptionalRecord(raw.state),
            metadata: parseOptionalRecord(raw.metadata),
            email: firstFrom(raw, ["email", "email_address", "mail"], (v) =>
              parseOptionalString(v, 320),
            ),
            name: firstFrom(
              raw,
              ["display_name", "full_name", "username", "login", "handle"],
              (v) => parseOptionalString(v, 160),
            ),
            connectedAt: firstFrom(
              raw,
              ["connected_at", "connectedAt", "created_at", "createdAt"],
              parseOptionalTimestamp,
            ),
          }),
        );
      }
      return out;
    },
    async tools(key, sessionId) {
      const out: ComposioTool[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < MAX_TOOL_PAGES; i += 1) {
        const q = new URLSearchParams({ limit: String(TOOLS_PAGE) });
        if (cursor !== undefined) q.set("cursor", cursor);
        const page = parseOrThrow(
          ToolPage,
          await call(
            key,
            "GET",
            `/tool_router/session/${encodeURIComponent(sessionId)}/tools?${q}`,
          ),
          ERR_INVALID,
        );
        for (const item of page.items) {
          const p = ToolItem.safeParse(item);
          if (!p.success || p.data.is_deprecated === true) continue;
          out.push({
            slug: p.data.slug,
            name: p.data.name,
            description: (
              p.data.description ||
              p.data.human_description ||
              ""
            ).slice(0, 4000),
            toolkit: p.data.toolkit.slug,
            input: p.data.input_parameters,
          });
          if (out.length >= MAX_TOOLS) break;
        }
        if (out.length >= MAX_TOOLS || !page.next_cursor) break;
        cursor = page.next_cursor;
      }
      return out;
    },
    async execute(key, sessionId, slug, args) {
      const p = parseOrThrow(
        Executed,
        await call(
          key,
          "POST",
          `/tool_router/session/${encodeURIComponent(sessionId)}/execute`,
          { tool_slug: slug, arguments: args },
        ),
        ERR_INVALID,
      );
      return { resultType: p.result_type, data: p.data };
    },
    deleteAccount: (key, id) =>
      deleteIgnoringNotFound(
        key,
        `/connected_accounts/${encodeURIComponent(id)}`,
      ),
  };
}
