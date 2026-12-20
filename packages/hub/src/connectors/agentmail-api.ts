/**
 * BE-01: AgentMail REST and WebSocket API client.
 */
import { z } from "zod";
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import {
  cancelBody,
  compactObj,
  parseOrThrow,
  pinnedJsonCall,
  pinnedSend,
  readStreamBytes,
  readStreamText,
  resolveChecked,
  withTimeout,
} from "./shared.ts";

export const AGENTMAIL_API_HOST = "api.agentmail.to";
export const AGENTMAIL_WS_HOST = "ws.agentmail.to";
const API_BASE = `https://${AGENTMAIL_API_HOST}`;
const WS_BASE = `wss://${AGENTMAIL_WS_HOST}`;
const MAX_BODY = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGES_PAGE = 50;

export type AgentMailErrorKind =
  | "auth"
  | "permission"
  | "quota"
  | "taken"
  | "not_found"
  | "conflict"
  | "redirect"
  | "unreachable"
  | "server"
  | "invalid";

const messages: Record<AgentMailErrorKind, string> = {
  auth: "AgentMail refused the API key.",
  permission:
    "This AgentMail key can't do that; give it the needed permission in AgentMail's console.",
  quota: "AgentMail is out of quota or rate-limited.",
  taken: "That address is already taken at AgentMail.",
  not_found: "AgentMail didn't find that item.",
  conflict: "AgentMail couldn't delete it while it still has its own API key.",
  redirect:
    "AgentMail redirected the request; the Hub doesn't follow redirects.",
  unreachable: "AgentMail couldn't be reached.",
  server: "AgentMail had a server error.",
  invalid: "AgentMail rejected the request.",
};

export class AgentMailApiError extends Error {
  constructor(
    readonly kind: AgentMailErrorKind,
    message?: string,
  ) {
    super(message ?? messages[kind]);
    this.name = "AgentMailApiError";
  }
}

export type AgentMailAbility =
  | "auth"
  | "read"
  | "create"
  | "send"
  | "reply"
  | "delete"
  | "other";

const permissionMessages: Record<AgentMailAbility, string> = {
  auth: "AgentMail wouldn't say what this key can do; make a new key in its console.",
  read: "This AgentMail key can't read that inbox; give it message read permission in AgentMail's console.",
  create:
    "This AgentMail key can't make addresses; give it inbox create permission in AgentMail's console.",
  send: "This AgentMail key can't send mail; give it send permission in AgentMail's console.",
  reply:
    "This AgentMail key can't reply to mail; give it send permission in AgentMail's console.",
  delete:
    "This AgentMail key can't delete addresses; give it inbox delete permission in AgentMail's console.",
  other:
    "This AgentMail key can't do that; check its permissions in AgentMail's console.",
};

export type AgentMailScopeType = "organization" | "pod" | "inbox";
export interface AgentMailIdentity {
  scopeType: AgentMailScopeType;
  scopeId: string;
  organizationId: string;
  podId?: string;
  inboxId?: string;
}
export interface AgentMailInbox {
  inboxId: string;
  email: string;
  displayName?: string;
  podId?: string;
}
export type AgentMailVerdict =
  | "pass"
  | "fail"
  | "none"
  | "neutral"
  | "softfail"
  | "temperror"
  | "permerror";
export interface AgentMailAuthResults {
  spf?: AgentMailVerdict;
  dkim?: AgentMailVerdict;
  dmarc?: AgentMailVerdict;
  spfDomain?: string;
  dkimDomain?: string;
  dmarcDomain?: string;
}
export interface AgentMailAttachment {
  attachmentId: string;
  filename?: string;
  size: number;
  contentType?: string;
}
export interface AgentMailMessage {
  inboxId: string;
  threadId: string;
  messageId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  authentication?: AgentMailAuthResults;
  attachments: AgentMailAttachment[];
  timestamp: string;
  inReplyTo?: string;
  references: string[];
}
export interface AgentMailSend {
  to: string;
  subject?: string;
  text: string;
  headers?: Record<string, string>;
  attachments?: { filename: string; contentType: string; content: string }[];
}
export interface AgentMailSent {
  messageId: string;
  threadId: string;
}
export interface AgentMailApiOptions {
  baseUrl?: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  allowPrivate?: boolean;
  rawFetch?: typeof fetch;
}
export interface AgentMailApi {
  identity(key: string): Promise<AgentMailIdentity>;
  createInbox(
    key: string,
    input: {
      username: string;
      displayName?: string;
      clientId?: string;
      podId?: string;
    },
  ): Promise<AgentMailInbox>;
  getInbox(key: string, inboxId: string): Promise<AgentMailInbox>;
  listInboxes(
    key: string,
    opts?: { podId?: string },
  ): Promise<AgentMailInbox[]>;
  deleteInbox(key: string, inboxId: string): Promise<void>;
  listMessages(
    key: string,
    inboxId: string,
    opts: { after?: string; pageToken?: string; limit?: number },
  ): Promise<{ messages: AgentMailMessage[]; nextPageToken?: string }>;
  getMessage(
    key: string,
    inboxId: string,
    messageId: string,
  ): Promise<AgentMailMessage>;
  send(
    key: string,
    inboxId: string,
    mail: AgentMailSend,
  ): Promise<AgentMailSent>;
  reply(
    key: string,
    inboxId: string,
    messageId: string,
    mail: Omit<AgentMailSend, "to" | "subject"> & { to: string },
  ): Promise<void>;
  attachment(
    key: string,
    inboxId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<AgentMailAttachment & { downloadUrl: string }>;
  download(downloadUrl: string): Promise<Uint8Array>;
}

const Verdict = z.enum([
  "pass",
  "fail",
  "none",
  "neutral",
  "softfail",
  "temperror",
  "permerror",
]);
const Inbox = z
  .object({
    inbox_id: z.string().min(1).max(200),
    email: z.string().min(3).max(320),
    display_name: z.string().max(320).optional(),
    pod_id: z.string().min(1).max(200).optional(),
  })
  .passthrough();
const InboxPage = z.object({
  inboxes: z.array(Inbox).max(200),
  next_page_token: z.string().max(2000).nullish(),
});
const Identity = z
  .object({
    scope_type: z.enum(["organization", "pod", "inbox"]),
    scope_id: z.string().min(1).max(200),
    organization_id: z.string().min(1).max(200),
    pod_id: z.string().min(1).max(200).optional(),
    inbox_id: z.string().min(1).max(200).optional(),
  })
  .passthrough();
const Message = z
  .object({
    inbox_id: z.string().min(1).max(200),
    thread_id: z.string().min(1).max(200),
    message_id: z.string().min(1).max(300),
    from: z.string().min(1).max(320),
    to: z.array(z.string().max(320)).max(200).optional(),
    cc: z.array(z.string().max(320)).max(200).optional(),
    subject: z.string().max(1000).optional(),
    text: z.string().optional(),
    html: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    authentication_results: z
      .object({
        spf: Verdict.optional(),
        dkim: Verdict.optional(),
        dmarc: Verdict.optional(),
        spf_domain: z.string().max(320).optional(),
        dkim_domain: z.string().max(320).optional(),
        dmarc_domain: z.string().max(320).optional(),
      })
      .passthrough()
      .nullish(),
    attachments: z
      .array(
        z
          .object({
            attachment_id: z.string().min(1).max(300),
            filename: z.string().max(500).optional(),
            size: z.number().int().nonnegative(),
            content_type: z.string().max(200).optional(),
          })
          .passthrough(),
      )
      .max(100)
      .optional(),
    timestamp: z.string().min(1).max(100),
    in_reply_to: z.string().max(1000).nullish(),
    references: z.array(z.string().max(1000)).max(500).optional(),
  })
  .passthrough();
const MessagePage = z.object({
  messages: z.array(Message).max(MAX_MESSAGES_PAGE),
  next_page_token: z.string().max(2000).nullish(),
});
const Sent = z.object({
  message_id: z.string().min(1).max(300),
  thread_id: z.string().min(1).max(200),
});
const AttachmentDownload = z.object({
  download_url: z.string().max(4000),
  filename: z.string().max(500).optional(),
  size: z.number().int().nonnegative(),
  content_type: z.string().max(200).optional(),
});
const Empty = z.object({}).passthrough();

const ERR_INVALID = () => new AgentMailApiError("invalid");
const ERR_UNREACHABLE = () => new AgentMailApiError("unreachable");
const STREAM_ERRORS = {
  timeout: ERR_UNREACHABLE,
  tooLarge: ERR_INVALID,
  unreachable: ERR_UNREACHABLE,
};

const inboxOf = (v: z.infer<typeof Inbox>): AgentMailInbox =>
  compactObj({
    inboxId: v.inbox_id,
    email: v.email,
    displayName: v.display_name,
    podId: v.pod_id,
  });

function messageOf(value: unknown): AgentMailMessage {
  const m = parseOrThrow(Message, value, ERR_INVALID);
  const a = m.authentication_results;
  return compactObj({
    inboxId: m.inbox_id,
    threadId: m.thread_id,
    messageId: m.message_id,
    from: m.from,
    to: m.to ?? [],
    cc: m.cc ?? [],
    subject: m.subject ?? "",
    text: m.text,
    html: m.html,
    headers: m.headers ?? {},
    authentication: a
      ? compactObj({
          spf: a.spf,
          dkim: a.dkim,
          dmarc: a.dmarc,
          spfDomain: a.spf_domain,
          dkimDomain: a.dkim_domain,
          dmarcDomain: a.dmarc_domain,
        })
      : undefined,
    attachments: (m.attachments ?? []).map((x) =>
      compactObj({
        attachmentId: x.attachment_id,
        size: x.size,
        filename: x.filename,
        contentType: x.content_type,
      }),
    ),
    timestamp: m.timestamp,
    inReplyTo: m.in_reply_to || undefined,
    references: m.references ?? [],
  });
}

function statusError(
  status: number,
  ability: AgentMailAbility,
  code: string | undefined,
): AgentMailApiError {
  if (status === 401) return new AgentMailApiError("auth");
  if (status === 403) {
    return new AgentMailApiError(
      "permission",
      code === "missing_permission"
        ? permissionMessages[ability]
        : "This AgentMail key was refused; check its permissions in AgentMail's console.",
    );
  }
  if (status === 402 || status === 429) return new AgentMailApiError("quota");
  if (status === 404) return new AgentMailApiError("not_found");
  if (status === 409) return new AgentMailApiError("conflict");
  if (status === 400 && ability === "create") {
    return new AgentMailApiError("taken");
  }
  return new AgentMailApiError(status >= 500 ? "server" : "invalid");
}

async function errorCodeOf(response: Response, signal: AbortSignal) {
  try {
    const text = await readStreamText(
      response,
      16 * 1024,
      signal,
      STREAM_ERRORS,
    );
    const code = (JSON.parse(text) as { code?: unknown }).code;
    return typeof code === "string" && code.length <= 64 ? code : undefined;
  } catch {
    return undefined;
  }
}

export function createAgentMailApi(
  options: AgentMailApiOptions = {},
): AgentMailApi {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const allowPrivate = options.allowPrivate === true;
  const base = (options.baseUrl ?? API_BASE).replace(/\/+$/, "");

  async function call(
    key: string,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    ability: AgentMailAbility = "other",
  ): Promise<unknown> {
    if (!path.startsWith("/") || path.length > 2000) throw ERR_INVALID();
    const root = new URL(`${base}/`);
    if (
      root.username ||
      root.password ||
      (!allowPrivate &&
        (root.protocol !== "https:" || root.hostname !== AGENTMAIL_API_HOST))
    ) {
      throw ERR_INVALID();
    }
    const url = `${root.origin}${path}`;
    const resolved = await resolveChecked(
      new URL(url).hostname,
      lookup,
      allowPrivate,
    );
    if (resolved.status !== "ok") throw ERR_UNREACHABLE();
    return pinnedJsonCall({
      url,
      method,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "BokyBot/0.1 (agentmail)",
        authorization: `Bearer ${key}`,
      },
      ...(body !== undefined ? { body } : {}),
      addresses: resolved.addresses,
      fetchFn,
      timeoutMs,
      maxBody: MAX_BODY,
      emptyStatuses: [202, 204, 205, 304],
      streamErrors: STREAM_ERRORS,
      onRedirect: () => new AgentMailApiError("redirect"),
      onHttpError: async (res, sig) =>
        statusError(res.status, ability, await errorCodeOf(res, sig)),
      onBadJson: ERR_INVALID,
      onUnreachable: ERR_UNREACHABLE,
      isOwnError: (e) => e instanceof AgentMailApiError,
    });
  }

  const inboxPath = (id: string) => `/v0/inboxes/${encodeURIComponent(id)}`;

  return {
    async identity(key) {
      const id = parseOrThrow(
        Identity,
        await call(key, "GET", "/v0/auth/me", undefined, "auth"),
        ERR_INVALID,
      );
      if (
        (id.scope_type === "pod" && !id.pod_id) ||
        (id.scope_type === "inbox" && !id.inbox_id)
      ) {
        throw ERR_INVALID();
      }
      return compactObj({
        scopeType: id.scope_type,
        scopeId: id.scope_id,
        organizationId: id.organization_id,
        podId: id.pod_id,
        inboxId: id.inbox_id,
      });
    },
    async createInbox(key, input) {
      const path = input.podId
        ? `/v0/pods/${encodeURIComponent(input.podId)}/inboxes`
        : "/v0/inboxes";
      return inboxOf(
        parseOrThrow(
          Inbox,
          await call(
            key,
            "POST",
            path,
            compactObj({
              username: input.username,
              display_name: input.displayName,
              client_id: input.clientId,
            }),
            "create",
          ),
          ERR_INVALID,
        ),
      );
    },
    async getInbox(key, inboxId) {
      return inboxOf(
        parseOrThrow(
          Inbox,
          await call(key, "GET", inboxPath(inboxId), undefined, "read"),
          ERR_INVALID,
        ),
      );
    },
    async listInboxes(key, opts) {
      const out: AgentMailInbox[] = [];
      let pageToken: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const q = new URLSearchParams({ limit: "100", ascending: "true" });
        if (pageToken !== undefined) q.set("page_token", pageToken);
        const path = opts?.podId
          ? `/v0/pods/${encodeURIComponent(opts.podId)}/inboxes?${q}`
          : `/v0/inboxes?${q}`;
        const parsed = parseOrThrow(
          InboxPage,
          await call(key, "GET", path, undefined, "read"),
          ERR_INVALID,
        );
        out.push(...parsed.inboxes.map(inboxOf));
        pageToken = parsed.next_page_token ?? undefined;
        if (!pageToken || parsed.inboxes.length === 0) break;
      }
      return out;
    },
    async deleteInbox(key, inboxId) {
      try {
        await call(key, "DELETE", inboxPath(inboxId), undefined, "delete");
      } catch (e) {
        if (e instanceof AgentMailApiError && e.kind === "not_found") return;
        throw e;
      }
    },
    async listMessages(key, inboxId, opts) {
      const q = new URLSearchParams({
        ascending: "true",
        limit: String(
          Math.min(
            Math.max(opts.limit ?? MAX_MESSAGES_PAGE, 1),
            MAX_MESSAGES_PAGE,
          ),
        ),
      });
      if (opts.after !== undefined) q.set("after", opts.after);
      if (opts.pageToken !== undefined) q.set("page_token", opts.pageToken);
      const page = parseOrThrow(
        MessagePage,
        await call(
          key,
          "GET",
          `${inboxPath(inboxId)}/messages?${q}`,
          undefined,
          "read",
        ),
        ERR_INVALID,
      );
      return compactObj({
        messages: page.messages.map(messageOf),
        nextPageToken: page.next_page_token || undefined,
      });
    },
    async getMessage(key, inboxId, messageId) {
      return messageOf(
        await call(
          key,
          "GET",
          `${inboxPath(inboxId)}/messages/${encodeURIComponent(messageId)}`,
          undefined,
          "read",
        ),
      );
    },
    async send(key, inboxId, mail) {
      const sent = parseOrThrow(
        Sent,
        await call(
          key,
          "POST",
          `${inboxPath(inboxId)}/messages/send`,
          compactObj({
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
            headers: mail.headers,
            attachments: mail.attachments,
          }),
          "send",
        ),
        ERR_INVALID,
      );
      return { messageId: sent.message_id, threadId: sent.thread_id };
    },
    async reply(key, inboxId, messageId, mail) {
      parseOrThrow(
        Empty,
        await call(
          key,
          "POST",
          `${inboxPath(inboxId)}/messages/${encodeURIComponent(messageId)}/reply`,
          compactObj({
            to: [mail.to],
            reply_all: false,
            text: mail.text,
            headers: mail.headers,
            attachments: mail.attachments,
          }),
          "reply",
        ),
        ERR_INVALID,
      );
    },
    async attachment(key, inboxId, messageId, attachmentId) {
      const p = parseOrThrow(
        AttachmentDownload,
        await call(
          key,
          "GET",
          `${inboxPath(inboxId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
          undefined,
          "read",
        ),
        ERR_INVALID,
      );
      return compactObj({
        attachmentId,
        size: p.size,
        downloadUrl: p.download_url,
        filename: p.filename,
        contentType: p.content_type,
      });
    },
    async download(downloadUrl) {
      let target: URL;
      try {
        target = new URL(downloadUrl);
      } catch {
        throw ERR_INVALID();
      }
      if (
        target.username ||
        target.password ||
        (!allowPrivate && target.protocol !== "https:")
      ) {
        throw ERR_INVALID();
      }
      const resolved = await resolveChecked(
        target.hostname,
        lookup,
        allowPrivate,
      );
      if (resolved.status !== "ok") throw ERR_UNREACHABLE();
      return withTimeout(timeoutMs, async (signal) => {
        try {
          // DNS-pin downloads by default to prevent rebinding TOCTOU on signed URLs.
          const res = options.rawFetch
            ? await options.rawFetch(target.href, {
                method: "GET",
                redirect: "manual",
                signal,
              })
            : await pinnedSend(
                target.href,
                { method: "GET", headers: {}, signal },
                resolved.addresses,
                fetchFn,
              );
          if (res.status >= 300 && res.status < 400) {
            cancelBody(res);
            throw new AgentMailApiError("redirect");
          }
          if (!res.ok) {
            cancelBody(res);
            throw statusError(res.status, "other", undefined);
          }
          return await readStreamBytes(
            res,
            MAX_ATTACHMENT_BYTES,
            signal,
            STREAM_ERRORS,
          );
        } catch (e) {
          if (e instanceof AgentMailApiError) throw e;
          throw ERR_UNREACHABLE();
        }
      });
    },
  };
}

export interface AgentMailSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ): void;
}
export type AgentMailSocketFactory = (url: string) => AgentMailSocket;
export const defaultSocketFactory: AgentMailSocketFactory = (url) =>
  new WebSocket(url) as unknown as AgentMailSocket;
export interface AgentMailSocketOptions {
  wsBase?: string;
  allowPrivate?: boolean;
}

export function agentMailSocketUrl(
  key: string,
  options: AgentMailSocketOptions = {},
): string {
  const url = new URL(`${(options.wsBase ?? WS_BASE).replace(/\/+$/, "")}/v0`);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "wss:" &&
      !(options.allowPrivate && url.protocol === "ws:")) ||
    (url.hostname !== AGENTMAIL_WS_HOST && !options.allowPrivate)
  ) {
    throw ERR_INVALID();
  }
  url.searchParams.set("api_key", key);
  return url.toString();
}
