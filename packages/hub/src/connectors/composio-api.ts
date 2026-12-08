/**
 * CN-09: Composio's REST API, v3.1 (`https://backend.composio.dev/api/v3.1`).
 *
 * Not their SDK: the calls this connector needs are plain HTTPS, and an SDK would be a
 * dependency paid for by the Hub, the node binary and the UI (AGENTS §4). Everything here
 * goes through the pinned egress fetch (`net/egress.ts`): HTTPS only, the host is fixed,
 * the socket connects to an address the policy checked, and a redirect is refused rather
 * than followed to another host.
 *
 * The API key is a credential. It is never formatted into an error, a log line or a
 * proxy's diagnostic; a failure is one of the fixed sentences below. Response bodies are
 * capped and parsed, and their text is never echoed.
 */
import { z } from "zod";
import type { PinnedFetch } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

export const COMPOSIO_HOST = "backend.composio.dev";
export const COMPOSIO_CONSUMER_HOST = "connect.composio.dev";
export const COMPOSIO_CONSUMER_MCP_URL = `https://${COMPOSIO_CONSUMER_HOST}/mcp`;
export const COMPOSIO_CONSUMER_AUTH_HEADER = "x-consumer-api-key";
const COMPOSIO_BASE = `https://${COMPOSIO_HOST}/api/v3.1`;

/** Consumer / Personal MCP keys from `dashboard.composio.dev` start with `ck_`. */
export function isComposioConsumerKey(key: string): boolean {
  return key.startsWith("ck_");
}
/** One page of toolkits, and the most a session's tool list may return. */
const MAX_TOOLKITS = 100;
const MAX_TOOLS = 500;
/** Tools per page: a smaller page keeps one oversized description from failing the list. */
const TOOLS_PAGE = 100;
const MAX_TOOL_PAGES = 10;
const MAX_BODY = 4 * 1024 * 1024;

export type ComposioErrorKind =
  | "auth"
  | "forbidden"
  | "quota"
  | "not_found"
  | "redirect"
  | "unreachable"
  | "server"
  | "invalid";

/** A Composio failure as a fixed sentence. The detail is a kind and structured code, never a body. */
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

/** One toolkit from the catalogue search. */
export interface ComposioToolkit {
  slug: string;
  name: string;
  description?: string;
}

/** One tool with the schema fragments a bot's tool needs. */
export interface ComposioTool {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
  /** Composio's `input_parameters`: a map of property name to a JSON-schema fragment. */
  input?: unknown;
}

/** One connected account as the status refresh reads it. */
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

const Slug = z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/);
const ToolSlug = z.string().regex(/^[A-Z0-9_]{1,160}$/);
const ErrorSlug = /^[A-Z][A-Za-z0-9_]{1,63}$/;
const MAX_ERROR_BODY = 4096;

const ToolkitItem = z.object({
  slug: Slug,
  name: z.string().min(1).max(200),
  meta: z
    .object({ description: z.string().max(50_000).nullish() })
    .passthrough()
    .nullish(),
});

const ToolkitPage = z.object({
  items: z.array(z.unknown()).max(MAX_TOOLKITS),
});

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

function parseOptionalRecord(
  val: unknown,
): Record<string, unknown> | undefined {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") && trimmed.length <= 20_000) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function parseOptionalString(val: unknown, max: number): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (trimmed === "") return undefined;
  return trimmed.slice(0, max);
}

function parseOptionalBool(val: unknown): boolean | undefined {
  return typeof val === "boolean" ? val : undefined;
}

function parseOptionalTimestamp(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return val > 0 && val < 10_000_000_000
      ? Math.trunc(val * 1000)
      : Math.trunc(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return undefined;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms >= 0) return Math.trunc(ms);
  }
  return undefined;
}

const AccountPage = z.object({
  items: z.array(z.unknown()).max(1000),
});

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
  /** One cheap authenticated call: a broken key is caught before anything is saved. */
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

/** Reads a response body up to the cap; a larger body is refused, not buffered whole. */
async function readCapped(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) throw new ComposioApiError("unreachable");
      total += value.byteLength;
      if (total > MAX_BODY) {
        await reader.cancel().catch(() => {});
        throw new ComposioApiError("invalid");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ComposioApiError) throw error;
    throw new ComposioApiError("unreachable");
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readErrorMeta(
  response: Response,
  signal: AbortSignal,
): Promise<{ errorCode?: number; errorSlug?: string }> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return {};
      }
      total += value.byteLength;
      if (total > MAX_ERROR_BODY) {
        await reader.cancel().catch(() => {});
        return {};
      }
      chunks.push(value);
    }
  } catch {
    return {};
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (typeof parsed !== "object" || parsed === null) return {};
    const err = (parsed as { error?: unknown }).error;
    if (typeof err !== "object" || err === null) return {};
    const record = err as { code?: unknown; slug?: unknown };
    const errorCode =
      typeof record.code === "number" &&
      Number.isInteger(record.code) &&
      record.code >= 1 &&
      record.code <= 999_999
        ? record.code
        : undefined;
    const errorSlug =
      typeof record.slug === "string" && ErrorSlug.test(record.slug)
        ? record.slug
        : undefined;
    return {
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorSlug !== undefined ? { errorSlug } : {}),
    };
  } catch {
    return {};
  }
}

function statusError(
  status: number,
  meta: { errorCode?: number; errorSlug?: string } = {},
): ComposioApiError {
  if (status === 401) {
    return new ComposioApiError("auth", status, meta.errorCode, meta.errorSlug);
  }
  if (status === 403) {
    return new ComposioApiError(
      "forbidden",
      status,
      meta.errorCode,
      meta.errorSlug,
    );
  }
  if (status === 402 || status === 429) {
    return new ComposioApiError(
      "quota",
      status,
      meta.errorCode,
      meta.errorSlug,
    );
  }
  if (status === 404) {
    return new ComposioApiError(
      "not_found",
      status,
      meta.errorCode,
      meta.errorSlug,
    );
  }
  if (status >= 500) {
    return new ComposioApiError(
      "server",
      status,
      meta.errorCode,
      meta.errorSlug,
    );
  }
  return new ComposioApiError(
    "invalid",
    status,
    meta.errorCode,
    meta.errorSlug,
  );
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
    if (!path.startsWith("/") || path.length > 2000) {
      throw new ComposioApiError("invalid");
    }
    const url = `${COMPOSIO_BASE}${path}`;
    const target = new URL(url);
    if (target.protocol !== "https:" || target.hostname !== COMPOSIO_HOST) {
      throw new ComposioApiError("invalid");
    }
    let addresses: string[] | null;
    try {
      addresses = await resolveHost(target.hostname, lookup);
    } catch {
      addresses = null;
    }
    if (addresses === null || egressPolicy().check(addresses) !== "ok") {
      throw new ComposioApiError("unreachable");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(
        url,
        {
          method,
          headers: {
            accept: "application/json",
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            "user-agent": "BokyBot/0.1 (composio)",
            "x-api-key": key,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: "manual",
          signal: controller.signal,
        },
        addresses,
      );
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new ComposioApiError("redirect", response.status);
      }
      if (!response.ok) {
        const meta = await readErrorMeta(response, controller.signal);
        throw statusError(response.status, meta);
      }
      if (
        response.status === 204 ||
        response.status === 205 ||
        response.status === 304
      ) {
        return null;
      }
      const text = await readCapped(response, controller.signal);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ComposioApiError("invalid");
      }
    } catch (error) {
      if (error instanceof ComposioApiError) throw error;
      throw new ComposioApiError("unreachable");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async verify(key) {
      // A toolkit page is the cheapest authenticated call that proves a project key.
      const page = ToolkitPage.safeParse(
        await call(key, "GET", "/toolkits?limit=1"),
      );
      if (!page.success) throw new ComposioApiError("invalid");
    },

    async createSession(key, userId) {
      // An empty allowlist keeps the fresh session to no app toolkits until the first link
      // is connected and `patchSession` enables exactly that list. Without it a new session
      // can reach every toolkit in Composio's catalogue (docs: `toolkits.enable`).
      const body = {
        user_id: userId,
        toolkits: { enable: [] },
        manage_connections: { enable: false },
        workbench: { enable: false },
        search: { enable: false },
        execute: { enable_multi_execute: false },
      };
      const parsed = SessionCreated.safeParse(
        await call(key, "POST", "/tool_router/session", body),
      );
      if (!parsed.success) throw new ComposioApiError("invalid");
      return parsed.data.session_id;
    },

    async patchSession(key, sessionId, toolkits) {
      const body = {
        toolkits: { enable: toolkits },
        manage_connections: { enable: false },
        workbench: { enable: false },
        search: { enable: false },
        execute: { enable_multi_execute: false },
        preload: { tools: "all" },
      };
      const parsed = SessionCreated.safeParse(
        await call(
          key,
          "PATCH",
          `/tool_router/session/${encodeURIComponent(sessionId)}`,
          body,
        ),
      );
      if (!parsed.success) throw new ComposioApiError("invalid");
    },

    async deleteSession(key, sessionId) {
      try {
        const body = await call(
          key,
          "DELETE",
          `/tool_router/session/${encodeURIComponent(sessionId)}`,
        );
        if (body === null) return;
        const parsed = ErrorPage.safeParse(body);
        if (!parsed.success) throw new ComposioApiError("invalid");
      } catch (error) {
        // A session Composio already forgot is gone; disconnect still succeeds.
        if (error instanceof ComposioApiError && error.kind === "not_found") {
          return;
        }
        throw error;
      }
    },

    async toolkits(key, query) {
      const search = query.trim();
      const path =
        search === ""
          ? `/toolkits?limit=${MAX_TOOLKITS}`
          : `/toolkits?limit=${MAX_TOOLKITS}&search=${encodeURIComponent(search)}`;
      const page = ToolkitPage.safeParse(await call(key, "GET", path));
      if (!page.success) throw new ComposioApiError("invalid");
      const out: ComposioToolkit[] = [];
      for (const item of page.data.items) {
        const parsed = ToolkitItem.safeParse(item);
        if (!parsed.success) continue;
        const description = parsed.data.meta?.description
          // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to strip them.
          ?.replace(/[\u0000-\u001f\u007f]/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        out.push({
          slug: parsed.data.slug,
          name: parsed.data.name,
          ...(description ? { description: description.slice(0, 300) } : {}),
        });
      }
      return out;
    },

    async link(key, sessionId, toolkit) {
      const parsed = LinkCreated.safeParse(
        await call(
          key,
          "POST",
          `/tool_router/session/${encodeURIComponent(sessionId)}/link`,
          { toolkit },
        ),
      );
      if (!parsed.success) throw new ComposioApiError("invalid");
      return {
        url: parsed.data.redirect_url,
        connectedAccountId: parsed.data.connected_account_id,
      };
    },

    async accounts(key, userId) {
      const page = AccountPage.safeParse(
        await call(
          key,
          "GET",
          `/connected_accounts?limit=100&account_type=ALL&user_ids=${encodeURIComponent(userId)}`,
        ),
      );
      if (!page.success) throw new ComposioApiError("invalid");
      const out: ComposioAccount[] = [];
      for (const item of page.data.items) {
        const parsed = AccountItem.safeParse(item);
        if (!parsed.success) continue;
        const raw = parsed.data as Record<string, unknown>;
        const alias =
          parseOptionalString(raw.alias, 100) ??
          parseOptionalString(raw.connection_alias, 100) ??
          parseOptionalString(raw.label, 100);
        const isDefault =
          parseOptionalBool(raw.is_default) ??
          parseOptionalBool(raw.isDefault) ??
          parseOptionalBool(raw.default);
        const userInfo =
          parseOptionalRecord(raw.user_info) ??
          parseOptionalRecord(raw.userInfo) ??
          parseOptionalRecord(raw.account_info) ??
          parseOptionalRecord(raw.accountInfo);
        const state = parseOptionalRecord(raw.state);
        const metadata = parseOptionalRecord(raw.metadata);
        const email =
          parseOptionalString(raw.email, 320) ??
          parseOptionalString(raw.email_address, 320) ??
          parseOptionalString(raw.mail, 320);
        const name =
          parseOptionalString(raw.display_name, 160) ??
          parseOptionalString(raw.full_name, 160) ??
          parseOptionalString(raw.username, 160) ??
          parseOptionalString(raw.login, 160) ??
          parseOptionalString(raw.handle, 160);
        const connectedAt =
          parseOptionalTimestamp(raw.connected_at) ??
          parseOptionalTimestamp(raw.connectedAt) ??
          parseOptionalTimestamp(raw.created_at) ??
          parseOptionalTimestamp(raw.createdAt);
        out.push({
          id: parsed.data.id,
          toolkit: parsed.data.toolkit.slug,
          status: parsed.data.status.toUpperCase(),
          ...(alias !== undefined ? { alias } : {}),
          ...(isDefault !== undefined ? { isDefault } : {}),
          ...(userInfo !== undefined ? { userInfo } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(connectedAt !== undefined ? { connectedAt } : {}),
        });
      }
      return out;
    },

    async tools(key, sessionId) {
      const out: ComposioTool[] = [];
      let cursor: string | undefined;
      for (let pageNo = 0; pageNo < MAX_TOOL_PAGES; pageNo += 1) {
        const query = new URLSearchParams({ limit: String(TOOLS_PAGE) });
        if (cursor !== undefined) query.set("cursor", cursor);
        const page = ToolPage.safeParse(
          await call(
            key,
            "GET",
            `/tool_router/session/${encodeURIComponent(sessionId)}/tools?${query.toString()}`,
          ),
        );
        if (!page.success) throw new ComposioApiError("invalid");
        for (const item of page.data.items) {
          const parsed = ToolItem.safeParse(item);
          if (!parsed.success) continue;
          if (parsed.data.is_deprecated === true) continue;
          out.push({
            slug: parsed.data.slug,
            name: parsed.data.name,
            // The model sees at most 1024 of it; storing 20k per tool would grow the
            // snapshot for nothing.
            description: (
              parsed.data.description ||
              parsed.data.human_description ||
              ""
            ).slice(0, 4000),
            toolkit: parsed.data.toolkit.slug,
            input: parsed.data.input_parameters,
          });
          if (out.length >= MAX_TOOLS) break;
        }
        const next = page.data.next_cursor;
        if (out.length >= MAX_TOOLS || next === null || next === undefined) {
          break;
        }
        cursor = next;
      }
      return out;
    },

    async execute(key, sessionId, slug, args) {
      const parsed = Executed.safeParse(
        await call(
          key,
          "POST",
          `/tool_router/session/${encodeURIComponent(sessionId)}/execute`,
          { tool_slug: slug, arguments: args },
        ),
      );
      if (!parsed.success) throw new ComposioApiError("invalid");
      return { resultType: parsed.data.result_type, data: parsed.data.data };
    },

    async deleteAccount(key, id) {
      try {
        const body = await call(
          key,
          "DELETE",
          `/connected_accounts/${encodeURIComponent(id)}`,
        );
        if (body === null) return;
        const parsed = ErrorPage.safeParse(body);
        if (!parsed.success) throw new ComposioApiError("invalid");
      } catch (error) {
        if (error instanceof ComposioApiError && error.kind === "not_found") {
          return;
        }
        throw error;
      }
    },
  };
}
