/**
 * BE-01: AgentMail's REST and WebSocket API.
 *
 * The API is plain HTTPS (`https://api.agentmail.to`, `Authorization: Bearer <key>`) and a
 * WebSocket (`wss://ws.agentmail.to/v0?api_key=…`). No SDK: a dependency would be paid for
 * by the Hub, the node binary and the UI (AGENTS §4), and these are a dozen ordinary calls.
 *
 * Everything here goes through the pinned egress fetch (`net/egress.ts`) for HTTP: HTTPS
 * only, the host is fixed, the socket connects to an address the policy checked, and a
 * redirect is refused rather than followed to another host. The WebSocket's own DNS lookup
 * cannot be pinned by Bun, so its host is checked against the fixed `ws.agentmail.to` (a
 * URL built here, never from mail or a model) and the key only ever rides in that URL.
 *
 * The key is a credential. It is never formatted into an error, a log line or a body, and a
 * failure is one of the fixed sentences below. Response text is capped and parsed; it is
 * never echoed back.
 */
import { z } from "zod";
import type { PinnedFetch } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";

export const AGENTMAIL_API_HOST = "api.agentmail.to";
export const AGENTMAIL_WS_HOST = "ws.agentmail.to";
const API_BASE = `https://${AGENTMAIL_API_HOST}`;
const WS_BASE = `wss://${AGENTMAIL_WS_HOST}`;
/** Most JSON bytes one answer may hold. A message's text and HTML are the large part. */
const MAX_BODY = 8 * 1024 * 1024;
/** Most bytes one attachment download may hold. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** The most messages one catch-up page asks for. */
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

/** An AgentMail failure as a fixed sentence. The detail is a kind, never a body. */
export class AgentMailApiError extends Error {
  constructor(
    readonly kind: AgentMailErrorKind,
    message?: string,
  ) {
    super(message ?? messages[kind]);
    this.name = "AgentMailApiError";
  }
}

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

/**
 * What the caller was trying to do. A 403 `missing_permission` says which ability the key
 * lacks in plain words; the ability comes from our call, never from AgentMail's text.
 */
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

/** BE-05: what an AgentMail key can reach, from `GET /v0/auth/me`. */
export type AgentMailScopeType = "organization" | "pod" | "inbox";

export interface AgentMailIdentity {
  scopeType: AgentMailScopeType;
  /** The most specific id: organization, pod or inbox id. */
  scopeId: string;
  organizationId: string;
  podId?: string;
  inboxId?: string;
}

export interface AgentMailInbox {
  inboxId: string;
  email: string;
  displayName?: string;
  /** BE-05: the pod it lives in, so a pod key's listener stays inside it. */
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

/** The verdicts AgentMail computed when the message arrived (SPF, DKIM, DMARC). */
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
  attachments?: {
    filename: string;
    contentType: string;
    content: string;
  }[];
}

export interface AgentMailSent {
  messageId: string;
  threadId: string;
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
    api_key_id: z.string().min(1).max(200).optional(),
  })
  .passthrough();

function inboxOf(value: z.infer<typeof Inbox>): AgentMailInbox {
  return {
    inboxId: value.inbox_id,
    email: value.email,
    ...(value.display_name !== undefined
      ? { displayName: value.display_name }
      : {}),
    ...(value.pod_id !== undefined ? { podId: value.pod_id } : {}),
  };
}

const AuthResults = z
  .object({
    spf: Verdict.optional(),
    dkim: Verdict.optional(),
    dmarc: Verdict.optional(),
    spf_domain: z.string().max(320).optional(),
    dkim_domain: z.string().max(320).optional(),
    dmarc_domain: z.string().max(320).optional(),
  })
  .passthrough();

const Attachment = z
  .object({
    attachment_id: z.string().min(1).max(300),
    filename: z.string().max(500).optional(),
    size: z.number().int().nonnegative(),
    content_type: z.string().max(200).optional(),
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
    authentication_results: AuthResults.nullish(),
    attachments: z.array(Attachment).max(100).optional(),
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

export interface AgentMailApiOptions {
  /** `https://api.agentmail.to` in production; a fake server's base in tests. */
  baseUrl?: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  /**
   * Tests only: accept a loopback fake's addresses. Production leaves this unset, so the
   * egress policy refuses private hosts.
   */
  allowPrivate?: boolean;
  /** Tests only: the raw fetch an attachment's signed CDN URL downloads with. */
  rawFetch?: typeof fetch;
}

export interface AgentMailApi {
  /** BE-05: `GET /v0/auth/me` proves the key and says what it can reach. */
  identity(key: string): Promise<AgentMailIdentity>;
  createInbox(
    key: string,
    input: {
      username: string;
      displayName?: string;
      clientId?: string;
      /** BE-05: a pod-scoped key creates inside its pod. */
      podId?: string;
    },
  ): Promise<AgentMailInbox>;
  getInbox(key: string, inboxId: string): Promise<AgentMailInbox>;
  /** BE-05: every inbox the key can see, for attaching one made in the console. */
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
    /** `to` is the one address the reply goes to: never Reply-To, CC or reply-all. */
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

/** Reads a response body up to the cap; a larger body is refused, not buffered whole. */
async function readCapped(
  response: Response,
  signal: AbortSignal,
  max = MAX_BODY,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) throw new AgentMailApiError("unreachable");
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new AgentMailApiError("invalid");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AgentMailApiError) throw error;
    throw new AgentMailApiError("unreachable");
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** The error body's stable `code`, capped and never its text. */
async function errorCodeOf(
  response: Response,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const text = new TextDecoder().decode(
      await readCapped(response, signal, 16 * 1024),
    );
    const parsed: unknown = JSON.parse(text);
    const code = (parsed as { code?: unknown }).code;
    return typeof code === "string" && code.length <= 64 ? code : undefined;
  } catch {
    return undefined;
  }
}

function statusError(
  status: number,
  ability: AgentMailAbility,
  code: string | undefined,
): AgentMailApiError {
  if (status === 401) return new AgentMailApiError("auth");
  if (status === 403) {
    // BE-05: an inbox- or pod-scoped key gets `missing_permission` for what its scope
    // doesn't cover, exactly as a key lacking a permission does. The sentence names the
    // ability our call needed, never AgentMail's message.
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
  // A 400 from create-inbox is AgentMail's "username unavailable"; we validate the name's
  // shape ourselves, so a 400 here is not a malformed request of ours.
  if (status === 400 && ability === "create")
    return new AgentMailApiError("taken");
  if (status >= 500) return new AgentMailApiError("server");
  return new AgentMailApiError("invalid");
}

function messageOf(value: unknown): AgentMailMessage {
  const parsed = Message.safeParse(value);
  if (!parsed.success) throw new AgentMailApiError("invalid");
  const m = parsed.data;
  const auth = m.authentication_results;
  return {
    inboxId: m.inbox_id,
    threadId: m.thread_id,
    messageId: m.message_id,
    from: m.from,
    to: m.to ?? [],
    cc: m.cc ?? [],
    subject: m.subject ?? "",
    ...(m.text !== undefined ? { text: m.text } : {}),
    ...(m.html !== undefined ? { html: m.html } : {}),
    headers: m.headers ?? {},
    ...(auth
      ? {
          authentication: {
            ...(auth.spf !== undefined ? { spf: auth.spf } : {}),
            ...(auth.dkim !== undefined ? { dkim: auth.dkim } : {}),
            ...(auth.dmarc !== undefined ? { dmarc: auth.dmarc } : {}),
            ...(auth.spf_domain !== undefined
              ? { spfDomain: auth.spf_domain }
              : {}),
            ...(auth.dkim_domain !== undefined
              ? { dkimDomain: auth.dkim_domain }
              : {}),
            ...(auth.dmarc_domain !== undefined
              ? { dmarcDomain: auth.dmarc_domain }
              : {}),
          },
        }
      : {}),
    attachments: (m.attachments ?? []).map((a) => ({
      attachmentId: a.attachment_id,
      size: a.size,
      ...(a.filename !== undefined ? { filename: a.filename } : {}),
      ...(a.content_type !== undefined ? { contentType: a.content_type } : {}),
    })),
    timestamp: m.timestamp,
    ...(m.in_reply_to ? { inReplyTo: m.in_reply_to } : {}),
    references: m.references ?? [],
  };
}

export function createAgentMailApi(
  options: AgentMailApiOptions = {},
): AgentMailApi {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const base = (options.baseUrl ?? API_BASE).replace(/\/+$/, "");
  const policy = options.allowPrivate
    ? { check: () => "ok" as const }
    : egressPolicy();

  function checkedBase(): URL {
    const target = new URL(`${base}/`);
    if (target.username !== "" || target.password !== "") {
      throw new AgentMailApiError("invalid");
    }
    if (target.protocol !== "https:" && !options.allowPrivate) {
      throw new AgentMailApiError("invalid");
    }
    if (target.hostname !== AGENTMAIL_API_HOST && !options.allowPrivate) {
      throw new AgentMailApiError("invalid");
    }
    return target;
  }

  async function call(
    key: string,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    ability: AgentMailAbility = "other",
  ): Promise<unknown> {
    if (!path.startsWith("/") || path.length > 2000) {
      throw new AgentMailApiError("invalid");
    }
    const root = checkedBase();
    const url = `${root.origin}${path}`;
    const target = new URL(url);
    let addresses: string[] | null;
    try {
      addresses = await resolveHost(target.hostname, lookup);
    } catch {
      addresses = null;
    }
    if (addresses === null || policy.check(addresses) !== "ok") {
      throw new AgentMailApiError("unreachable");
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
            "content-type": "application/json",
            "user-agent": "BokyBot/0.1 (agentmail)",
            authorization: `Bearer ${key}`,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: "manual",
          signal: controller.signal,
        },
        addresses,
      );
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new AgentMailApiError("redirect");
      }
      if (!response.ok) {
        const code = await errorCodeOf(response, controller.signal);
        throw statusError(response.status, ability, code);
      }
      if (
        response.status === 202 ||
        response.status === 204 ||
        response.status === 205 ||
        response.status === 304
      ) {
        return null;
      }
      const text = new TextDecoder().decode(
        await readCapped(response, controller.signal),
      );
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new AgentMailApiError("invalid");
      }
    } catch (error) {
      if (error instanceof AgentMailApiError) throw error;
      throw new AgentMailApiError("unreachable");
    } finally {
      clearTimeout(timer);
    }
  }

  const api: AgentMailApi = {
    async identity(key) {
      const parsed = Identity.safeParse(
        await call(key, "GET", "/v0/auth/me", undefined, "auth"),
      );
      if (!parsed.success) throw new AgentMailApiError("invalid");
      const identity = parsed.data;
      // A scoped key must name its scope; without the id the Hub can't know what it may
      // touch, so it fails closed rather than treating it as an organization key.
      if (identity.scope_type === "pod" && identity.pod_id === undefined)
        throw new AgentMailApiError("invalid");
      if (identity.scope_type === "inbox" && identity.inbox_id === undefined)
        throw new AgentMailApiError("invalid");
      return {
        scopeType: identity.scope_type,
        scopeId: identity.scope_id,
        organizationId: identity.organization_id,
        ...(identity.pod_id !== undefined ? { podId: identity.pod_id } : {}),
        ...(identity.inbox_id !== undefined
          ? { inboxId: identity.inbox_id }
          : {}),
      };
    },

    async createInbox(key, input) {
      const path =
        input.podId !== undefined
          ? `/v0/pods/${encodeURIComponent(input.podId)}/inboxes`
          : "/v0/inboxes";
      const created = Inbox.safeParse(
        await call(
          key,
          "POST",
          path,
          {
            username: input.username,
            ...(input.displayName !== undefined
              ? { display_name: input.displayName }
              : {}),
            ...(input.clientId !== undefined
              ? { client_id: input.clientId }
              : {}),
          },
          "create",
        ),
      );
      if (!created.success) throw new AgentMailApiError("invalid");
      return inboxOf(created.data);
    },

    async getInbox(key, inboxId) {
      const inbox = Inbox.safeParse(
        await call(
          key,
          "GET",
          `/v0/inboxes/${encodeURIComponent(inboxId)}`,
          undefined,
          "read",
        ),
      );
      if (!inbox.success) throw new AgentMailApiError("invalid");
      return inboxOf(inbox.data);
    },

    async listInboxes(key, opts) {
      const out: AgentMailInbox[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({ limit: "100", ascending: "true" });
        if (pageToken !== undefined) query.set("page_token", pageToken);
        const path =
          opts?.podId !== undefined
            ? `/v0/pods/${encodeURIComponent(opts.podId)}/inboxes?${query.toString()}`
            : `/v0/inboxes?${query.toString()}`;
        const parsed = InboxPage.safeParse(
          await call(key, "GET", path, undefined, "read"),
        );
        if (!parsed.success) throw new AgentMailApiError("invalid");
        out.push(...parsed.data.inboxes.map(inboxOf));
        pageToken = parsed.data.next_page_token ?? undefined;
        if (pageToken === undefined || parsed.data.inboxes.length === 0) break;
      }
      return out;
    },

    async deleteInbox(key, inboxId) {
      try {
        await call(
          key,
          "DELETE",
          `/v0/inboxes/${encodeURIComponent(inboxId)}`,
          undefined,
          "delete",
        );
      } catch (error) {
        // A deletion AgentMail already finished (or an inbox it never had) is gone.
        if (error instanceof AgentMailApiError && error.kind === "not_found") {
          return;
        }
        throw error;
      }
    },

    async listMessages(key, inboxId, opts) {
      const query = new URLSearchParams({ ascending: "true" });
      query.set(
        "limit",
        String(
          Math.min(
            Math.max(opts.limit ?? MAX_MESSAGES_PAGE, 1),
            MAX_MESSAGES_PAGE,
          ),
        ),
      );
      if (opts.after !== undefined) query.set("after", opts.after);
      if (opts.pageToken !== undefined) query.set("page_token", opts.pageToken);
      const page = MessagePage.safeParse(
        await call(
          key,
          "GET",
          `/v0/inboxes/${encodeURIComponent(inboxId)}/messages?${query.toString()}`,
          undefined,
          "read",
        ),
      );
      if (!page.success) throw new AgentMailApiError("invalid");
      return {
        messages: page.data.messages.map(messageOf),
        ...(page.data.next_page_token
          ? { nextPageToken: page.data.next_page_token }
          : {}),
      };
    },

    async getMessage(key, inboxId, messageId) {
      const parsed = await call(
        key,
        "GET",
        `/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}`,
        undefined,
        "read",
      );
      return messageOf(parsed);
    },

    async send(key, inboxId, mail) {
      const sent = Sent.safeParse(
        await call(
          key,
          "POST",
          `/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`,
          {
            to: mail.to,
            ...(mail.subject !== undefined ? { subject: mail.subject } : {}),
            text: mail.text,
            ...(mail.headers ? { headers: mail.headers } : {}),
            ...(mail.attachments ? { attachments: mail.attachments } : {}),
          },
          "send",
        ),
      );
      if (!sent.success) throw new AgentMailApiError("invalid");
      return {
        messageId: sent.data.message_id,
        threadId: sent.data.thread_id,
      };
    },

    async reply(key, inboxId, messageId, mail) {
      const body = Empty.safeParse(
        await call(
          key,
          "POST",
          `/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}/reply`,
          {
            to: [mail.to],
            reply_all: false,
            text: mail.text,
            ...(mail.headers ? { headers: mail.headers } : {}),
            ...(mail.attachments ? { attachments: mail.attachments } : {}),
          },
          "reply",
        ),
      );
      if (!body.success) throw new AgentMailApiError("invalid");
    },

    async attachment(key, inboxId, messageId, attachmentId) {
      const parsed = AttachmentDownload.safeParse(
        await call(
          key,
          "GET",
          `/v0/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
          undefined,
          "read",
        ),
      );
      if (!parsed.success) throw new AgentMailApiError("invalid");
      return {
        attachmentId,
        size: parsed.data.size,
        downloadUrl: parsed.data.download_url,
        ...(parsed.data.filename !== undefined
          ? { filename: parsed.data.filename }
          : {}),
        ...(parsed.data.content_type !== undefined
          ? { contentType: parsed.data.content_type }
          : {}),
      };
    },

    async download(downloadUrl) {
      let target: URL;
      try {
        target = new URL(downloadUrl);
      } catch {
        throw new AgentMailApiError("invalid");
      }
      if (
        target.username !== "" ||
        target.password !== "" ||
        (target.protocol !== "https:" && !options.allowPrivate)
      ) {
        throw new AgentMailApiError("invalid");
      }
      // The signed URL comes from the API, but a private or metadata address is still
      // refused: an attachment is content, and it has no business reaching the Hub's LAN.
      let addresses: string[] | null;
      try {
        addresses = await resolveHost(target.hostname, lookup);
      } catch {
        addresses = null;
      }
      if (addresses === null || policy.check(addresses) !== "ok") {
        throw new AgentMailApiError("unreachable");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await (options.rawFetch ?? fetch)(target.href, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          throw new AgentMailApiError("redirect");
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw statusError(response.status, "other", undefined);
        }
        return await readCapped(
          response,
          controller.signal,
          MAX_ATTACHMENT_BYTES,
        );
      } catch (error) {
        if (error instanceof AgentMailApiError) throw error;
        throw new AgentMailApiError("unreachable");
      } finally {
        clearTimeout(timer);
      }
    },
  };
  return api;
}

/** The slice of a WebSocket this connector uses, so a test can inject one. */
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
  /** `wss://ws.agentmail.to` in production; a fake server's base in tests. */
  wsBase?: string;
  allowPrivate?: boolean;
}

/**
 * The subscribe URL for a key. It is built here from fixed parts, and the key is the only
 * variable; the caller never puts a URL in a log or an error.
 */
export function agentMailSocketUrl(
  key: string,
  options: AgentMailSocketOptions = {},
): string {
  const base = (options.wsBase ?? WS_BASE).replace(/\/+$/, "");
  const url = new URL(`${base}/v0`);
  if (url.username !== "" || url.password !== "") {
    throw new AgentMailApiError("invalid");
  }
  if (
    url.protocol !== "wss:" &&
    !(options.allowPrivate && url.protocol === "ws:")
  ) {
    throw new AgentMailApiError("invalid");
  }
  if (url.hostname !== AGENTMAIL_WS_HOST && !options.allowPrivate) {
    throw new AgentMailApiError("invalid");
  }
  url.searchParams.set("api_key", key);
  return url.toString();
}
