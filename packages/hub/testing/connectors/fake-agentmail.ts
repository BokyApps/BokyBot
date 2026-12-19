/**
 * In-memory fake AgentMail (HTTP + WebSocket) supporting org/pod/inbox scopes for tests.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { compactObj } from "../../src/connectors/shared.ts";

export interface FakeMail {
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
  authenticationResults?: {
    spf?: string;
    dkim?: string;
    dmarc?: string;
    spf_domain?: string;
    dkim_domain?: string;
    dmarc_domain?: string;
  };
  attachments: {
    attachmentId: string;
    filename: string;
    size: number;
    contentType: string;
  }[];
  timestamp: string;
  inReplyTo?: string;
  references: string[];
  replyTo?: string;
  direction: "in" | "out";
}
export type FakeScope = "organization" | "pod" | "inbox";
export interface FakeKeyOptions {
  scope?: FakeScope;
  podId?: string;
  inboxId?: string;
  permissions?: readonly string[];
  denyIdentity?: boolean;
}
export interface FakeAgentMail {
  url: string;
  wsUrl: string;
  key: string;
  sent: FakeMail[];
  deleted: string[];
  close(): Promise<void>;
  addMessage(
    inboxId: string,
    input: {
      from: string;
      subject?: string;
      text?: string;
      html?: string;
      threadId?: string;
      authentication?: FakeMail["authenticationResults"];
      headers?: Record<string, string>;
      timestamp?: string;
      replyTo?: string;
      cc?: string[];
    },
  ): FakeMail;
  emit(message: FakeMail): void;
  addAttachment(
    bytes: Uint8Array,
    input: { filename: string; contentType: string },
  ): {
    attachmentId: string;
    filename: string;
    size: number;
    contentType: string;
  };
  subscribed(): Promise<void>;
  dropSockets(): void;
  socketCount(): number;
  inboxIdFor(address: string): string | undefined;
  inboxPodId(address: string): string | undefined;
  addInbox(input?: { username?: string; podId?: string }): {
    inboxId: string;
    email: string;
    podId: string;
  };
  addPod(name?: string): string;
  createKey(options?: FakeKeyOptions): string;
  subscribedInboxIds(): string[];
}

const Create = z.object({
  username: z.string().min(1).max(64),
  display_name: z.string().max(200).optional(),
  client_id: z.string().max(200).optional(),
});
const Attachments = z
  .array(
    z.object({
      filename: z.string().max(200),
      contentType: z.string().max(200),
      content: z.string(),
    }),
  )
  .optional();
const Send = z.object({
  to: z.union([z.string(), z.array(z.string())]),
  subject: z.string().max(500).optional(),
  text: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  attachments: Attachments,
});
const Reply = z.object({
  to: z.array(z.string()).optional(),
  reply_all: z.boolean().optional(),
  text: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  attachments: Attachments,
});
const SubSchema = z.object({
  type: z.literal("subscribe"),
  inbox_ids: z.array(z.string()).max(200).optional(),
  pod_ids: z.array(z.string()).max(100).optional(),
});

interface FakeInbox {
  pod_id: string;
  inbox_id: string;
  email: string;
  display_name?: string;
}
interface FakeIdentity {
  scope_type: FakeScope;
  scope_id: string;
  organization_id: string;
  pod_id?: string;
  inbox_id?: string;
  permissions: ReadonlySet<string> | null;
  denyIdentity: boolean;
}

const ORGANIZATION = "org_fake0000000000000000";
let next = 0;
const id = (prefix: string) => `${prefix}_${++next}`;

export function createFakeAgentMail(
  options: { key?: string } = {},
): FakeAgentMail {
  const key = options.key ?? "am_test_0123456789abcdef";
  const pods = new Map<string, { pod_id: string; name: string }>();
  const inboxes = new Map<string, FakeInbox>();
  const messages = new Map<string, FakeMail[]>();
  const files = new Map<string, Uint8Array>();
  const keys = new Map<string, FakeIdentity>();
  const sockets = new Set<{
    inboxIds: Set<string>;
    send(data: string): void;
    close(): void;
  }>();
  const sent: FakeMail[] = [];
  const deleted: string[] = [];
  let subscribedResolve: (() => void) | undefined;
  let lastSubscribed: string[] = [];
  const subscribedPromise = new Promise<void>((r) => {
    subscribedResolve = r;
  });

  keys.set(key, {
    scope_type: "organization",
    scope_id: ORGANIZATION,
    organization_id: ORGANIZATION,
    permissions: null,
    denyIdentity: false,
  });

  const addPod = (name = `Pod ${pods.size + 1}`) => {
    const podId = id("pod");
    pods.set(podId, { pod_id: podId, name });
    return podId;
  };
  const defaultPodId = () =>
    [...pods.values()][0]?.pod_id ?? addPod("Default pod");

  const forbidden = () =>
    Response.json(
      {
        name: "Forbidden",
        code: "missing_permission",
        message: "raw agentmail missing permission text",
      },
      { status: 403 },
    );
  const notFound = () =>
    Response.json({ name: "NotFound", message: "no" }, { status: 404 });
  const permitted = (identity: FakeIdentity, name: string) =>
    identity.permissions === null || identity.permissions.has(name);
  const canSeeInbox = (identity: FakeIdentity, inboxId: string) => {
    if (identity.scope_type === "organization") return true;
    const inbox = inboxes.get(inboxId);
    if (!inbox) return false;
    return identity.scope_type === "pod"
      ? inbox.pod_id === identity.pod_id
      : inbox.inbox_id === identity.inbox_id;
  };
  const canSeePod = (identity: FakeIdentity, podId: string) =>
    identity.scope_type === "organization"
      ? pods.has(podId)
      : identity.scope_type === "pod" && identity.pod_id === podId;

  const newInbox = (username: string, podId: string): FakeInbox => {
    const email = `${username}@agentmail.to`;
    if ([...inboxes.values()].some((o) => o.email === email)) {
      throw new Error(`fake AgentMail already has ${email}`);
    }
    const inbox: FakeInbox = {
      pod_id: podId,
      inbox_id: id("inb"),
      email,
      display_name: username,
    };
    inboxes.set(inbox.inbox_id, inbox);
    messages.set(inbox.inbox_id, []);
    return inbox;
  };

  const server = Bun.serve<{ inboxIds: Set<string>; identity: FakeIdentity }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (
        url.pathname === "/v0" &&
        req.headers.get("upgrade") === "websocket"
      ) {
        const presented = url.searchParams.get("api_key");
        const identity = presented === null ? undefined : keys.get(presented);
        if (!identity) return new Response("no", { status: 401 });
        return srv.upgrade(req, { data: { inboxIds: new Set(), identity } })
          ? undefined
          : new Response("bad", { status: 400 });
      }
      if (url.pathname.startsWith("/files/")) {
        const bytes = files.get(url.pathname.slice(7));
        return bytes
          ? new Response(Buffer.from(bytes), {
              headers: { "content-type": "application/octet-stream" },
            })
          : new Response("no", { status: 404 });
      }
      const presented = req.headers.get("authorization");
      const identity =
        presented === null ? undefined : keys.get(presented.slice(7));
      if (!identity) {
        return Response.json(
          { name: "Unauthorized", message: "no" },
          { status: 401 },
        );
      }
      return handle(req, url, identity);
    },
    websocket: {
      open() {},
      message(ws, raw) {
        if (typeof raw !== "string") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        const sub = SubSchema.safeParse(parsed);
        if (!sub.success) return;
        ws.data.inboxIds = new Set(
          (sub.data.inbox_ids ?? []).filter((o) =>
            canSeeInbox(ws.data.identity, o),
          ),
        );
        lastSubscribed = [...ws.data.inboxIds];
        sockets.add({
          inboxIds: ws.data.inboxIds,
          send: (text) => ws.send(text),
          close: () => ws.close(),
        });
        ws.send(
          JSON.stringify({
            type: "subscribed",
            event_types: ["message.received"],
            inbox_ids: lastSubscribed,
          }),
        );
        subscribedResolve?.();
      },
      close(ws) {
        for (const s of sockets) {
          if (s.inboxIds === ws.data.inboxIds) sockets.delete(s);
        }
      },
    },
  });

  const origin = () => `http://127.0.0.1:${server.port}`;
  const find = (inboxId: string, messageId: string) =>
    (messages.get(inboxId) ?? []).find((m) => m.messageId === messageId);
  const item = (m: FakeMail) => ({
    inbox_id: m.inboxId,
    thread_id: m.threadId,
    message_id: m.messageId,
    labels: [],
    timestamp: m.timestamp,
    from: m.from,
    to: m.to,
    cc: m.cc,
    subject: m.subject,
    preview: m.text?.slice(0, 100) ?? "",
    attachments: m.attachments.map((a) => ({
      attachment_id: a.attachmentId,
      filename: a.filename,
      size: a.size,
      content_type: a.contentType,
    })),
    headers: m.headers,
    authentication_results: m.authenticationResults,
    size: m.text?.length ?? 0,
    created_at: m.timestamp,
    updated_at: m.timestamp,
  });
  const outbound = (
    inboxId: string,
    input: {
      to: string[];
      subject?: string;
      text: string;
      headers?: Record<string, string>;
      threadId?: string;
      inReplyTo?: string;
      references?: string[];
    },
  ): FakeMail => {
    const msg: FakeMail = compactObj({
      inboxId,
      threadId: input.threadId ?? id("thr"),
      messageId: id("msg"),
      from: inboxes.get(inboxId)?.email ?? "bot@agentmail.to",
      to: input.to,
      cc: [],
      subject: input.subject ?? "",
      text: input.text,
      headers: input.headers ?? {},
      attachments: [],
      timestamp: new Date().toISOString(),
      inReplyTo: input.inReplyTo,
      references: input.references ?? [],
      direction: "out" as const,
    });
    messages.get(inboxId)?.push(msg);
    sent.push(msg);
    return msg;
  };

  async function create(req: Request, podId: string) {
    const parsed = Create.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { name: "ValidationError", errors: [] },
        { status: 400 },
      );
    }
    const email = `${parsed.data.username}@agentmail.to`;
    if ([...inboxes.values()].some((i) => i.email === email)) {
      return Response.json(
        { name: "ValidationError", message: "username taken" },
        { status: 400 },
      );
    }
    const inbox: FakeInbox = compactObj({
      pod_id: podId,
      inbox_id: id("inb"),
      email,
      display_name: parsed.data.display_name,
    });
    inboxes.set(inbox.inbox_id, inbox);
    messages.set(inbox.inbox_id, []);
    return Response.json(inbox);
  }

  function handle(
    req: Request,
    url: URL,
    identity: FakeIdentity,
  ): Response | Promise<Response> {
    const path = url.pathname;
    if (path === "/v0/auth/me") {
      return identity.denyIdentity
        ? forbidden()
        : Response.json(
            compactObj({
              scope_type: identity.scope_type,
              scope_id: identity.scope_id,
              organization_id: identity.organization_id,
              pod_id: identity.pod_id,
              inbox_id: identity.inbox_id,
              api_key_id: `key_${identity.scope_type}`,
            }),
          );
    }
    if (path === "/v0/inboxes") {
      if (identity.scope_type !== "organization") return forbidden();
      if (req.method === "GET") {
        return permitted(identity, "inbox_read")
          ? Response.json({
              count: inboxes.size,
              inboxes: [...inboxes.values()],
            })
          : forbidden();
      }
      if (req.method === "POST") {
        return permitted(identity, "inbox_create")
          ? create(req, defaultPodId())
          : forbidden();
      }
    }
    const podInboxes = /^\/v0\/pods\/([^/]+)\/inboxes$/.exec(path);
    if (podInboxes) {
      const podId = decodeURIComponent(podInboxes[1] ?? "");
      if (!canSeePod(identity, podId)) return forbidden();
      if (req.method === "GET") {
        return permitted(identity, "inbox_read")
          ? Response.json({
              count: inboxes.size,
              inboxes: [...inboxes.values()].filter((o) => o.pod_id === podId),
            })
          : forbidden();
      }
      if (req.method === "POST") {
        return permitted(identity, "inbox_create")
          ? create(req, podId)
          : forbidden();
      }
    }
    const inboxMatch = /^\/v0\/inboxes\/([^/]+)$/.exec(path);
    if (inboxMatch) {
      const inbox = inboxes.get(decodeURIComponent(inboxMatch[1] ?? ""));
      if (!inbox) return notFound();
      if (!canSeeInbox(identity, inbox.inbox_id)) return forbidden();
      if (req.method === "GET") {
        return permitted(identity, "inbox_read")
          ? Response.json(inbox)
          : forbidden();
      }
      if (req.method === "DELETE") {
        if (!permitted(identity, "inbox_delete")) return forbidden();
        deleted.push(inbox.inbox_id);
        inboxes.delete(inbox.inbox_id);
        return Response.json({}, { status: 202 });
      }
    }
    const listMatch = /^\/v0\/inboxes\/([^/]+)\/messages$/.exec(path);
    if (listMatch && req.method === "GET") {
      const inboxId = decodeURIComponent(listMatch[1] ?? "");
      if (
        !canSeeInbox(identity, inboxId) ||
        !permitted(identity, "message_read")
      ) {
        return forbidden();
      }
      if (!inboxes.has(inboxId)) return notFound();
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const all = (messages.get(inboxId) ?? [])
        .filter(
          (m) =>
            m.direction === "in" &&
            (after === null || Date.parse(m.timestamp) > Date.parse(after)),
        )
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
        .slice(0, Number.isFinite(limit) ? limit : 50);
      return Response.json({
        count: all.length,
        limit,
        messages: all.map(item),
      });
    }
    const msgMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)$/.exec(path);
    if (msgMatch && req.method === "GET") {
      const inboxId = decodeURIComponent(msgMatch[1] ?? "");
      if (
        !canSeeInbox(identity, inboxId) ||
        !permitted(identity, "message_read")
      ) {
        return forbidden();
      }
      const m = find(inboxId, decodeURIComponent(msgMatch[2] ?? ""));
      return m
        ? Response.json(
            compactObj({
              ...item(m),
              text: m.text,
              html: m.html,
              in_reply_to: m.inReplyTo ?? null,
              references: m.references,
            }),
          )
        : notFound();
    }
    const sendMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/send$/.exec(path);
    if (sendMatch && req.method === "POST") {
      const inboxId = decodeURIComponent(sendMatch[1] ?? "");
      if (
        !canSeeInbox(identity, inboxId) ||
        !permitted(identity, "message_send")
      ) {
        return forbidden();
      }
      if (!inboxes.has(inboxId)) return notFound();
      return req
        .json()
        .catch(() => null)
        .then((raw) => {
          const body = Send.safeParse(raw);
          if (!body.success) {
            return Response.json({ name: "ValidationError" }, { status: 400 });
          }
          const m = outbound(
            inboxId,
            compactObj({
              to: Array.isArray(body.data.to) ? body.data.to : [body.data.to],
              subject: body.data.subject,
              text: body.data.text,
              headers: body.data.headers,
            }),
          );
          return Response.json({
            message_id: m.messageId,
            thread_id: m.threadId,
          });
        });
    }
    const replyMatch =
      /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/reply$/.exec(path);
    if (replyMatch && req.method === "POST") {
      const inboxId = decodeURIComponent(replyMatch[1] ?? "");
      if (
        !canSeeInbox(identity, inboxId) ||
        !permitted(identity, "message_send")
      ) {
        return forbidden();
      }
      const original = find(inboxId, decodeURIComponent(replyMatch[2] ?? ""));
      if (!original) return notFound();
      return req
        .json()
        .catch(() => null)
        .then((raw) => {
          const body = Reply.safeParse(raw);
          if (!body.success) {
            return Response.json({ name: "ValidationError" }, { status: 400 });
          }
          const to = body.data.to ?? [original.replyTo ?? original.from];
          outbound(
            inboxId,
            compactObj({
              to: body.data.reply_all ? [...to, ...original.cc] : to,
              subject: original.subject.startsWith("Re:")
                ? original.subject
                : `Re: ${original.subject}`,
              text: body.data.text,
              threadId: original.threadId,
              inReplyTo: original.messageId,
              references: [...original.references, original.messageId],
              headers: body.data.headers,
            }),
          );
          return Response.json({});
        });
    }
    const attMatch =
      /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(
        path,
      );
    if (attMatch && req.method === "GET") {
      const inboxId = decodeURIComponent(attMatch[1] ?? "");
      if (
        !canSeeInbox(identity, inboxId) ||
        !permitted(identity, "message_read")
      ) {
        return forbidden();
      }
      const attId = decodeURIComponent(attMatch[3] ?? "");
      const bytes = files.get(attId);
      return bytes
        ? Response.json({
            attachment_id: attId,
            size: bytes.byteLength,
            download_url: `${origin()}/files/${attId}`,
            content_type: "application/pdf",
          })
        : notFound();
    }
    return notFound();
  }

  return {
    url: origin(),
    wsUrl: `ws://127.0.0.1:${server.port}`,
    key,
    sent,
    deleted,
    async close() {
      for (const s of sockets) s.close();
      sockets.clear();
      await server.stop(true);
    },
    addMessage(inboxId, input) {
      const msg: FakeMail = compactObj({
        inboxId,
        threadId: input.threadId ?? id("thr"),
        messageId: id("msg"),
        from: input.from,
        to: [inboxes.get(inboxId)?.email ?? "bot@agentmail.to"],
        cc: input.cc ?? [],
        replyTo: input.replyTo,
        subject: input.subject ?? "",
        text: input.text,
        html: input.html,
        headers: input.headers ?? {},
        authenticationResults: input.authentication,
        attachments: [],
        timestamp: input.timestamp ?? new Date().toISOString(),
        references: [],
        direction: "in" as const,
      });
      messages.get(inboxId)?.push(msg);
      return msg;
    },
    emit(message) {
      const event = JSON.stringify({
        type: "event",
        event_type: "message.received",
        event_id: `evt_${randomUUID()}`,
        message: { inbox_id: message.inboxId, message_id: message.messageId },
        thread: {
          inbox_id: message.inboxId,
          thread_id: message.threadId,
          subject: message.subject,
        },
      });
      for (const s of sockets) {
        if (s.inboxIds.has(message.inboxId)) s.send(event);
      }
    },
    addAttachment(bytes, input) {
      const attachmentId = id("att");
      files.set(attachmentId, bytes);
      return {
        attachmentId,
        filename: input.filename,
        size: bytes.byteLength,
        contentType: input.contentType,
      };
    },
    subscribed: () => subscribedPromise,
    dropSockets() {
      for (const s of sockets) s.close();
      sockets.clear();
    },
    socketCount: () => sockets.size,
    inboxIdFor: (address) =>
      [...inboxes.values()].find((o) => o.email === address)?.inbox_id,
    inboxPodId: (address) =>
      [...inboxes.values()].find((o) => o.email === address)?.pod_id,
    addInbox(input = {}) {
      const inbox = newInbox(
        input.username ?? `console-${inboxes.size + 1}`,
        input.podId ?? defaultPodId(),
      );
      return {
        inboxId: inbox.inbox_id,
        email: inbox.email,
        podId: inbox.pod_id,
      };
    },
    addPod,
    createKey(input = {}) {
      const scope = input.scope ?? "organization";
      if (scope === "pod" && (!input.podId || !pods.has(input.podId))) {
        throw new Error("a pod key needs an existing pod id");
      }
      const inbox = input.inboxId ? inboxes.get(input.inboxId) : undefined;
      if (scope === "inbox" && !inbox) {
        throw new Error("an inbox key needs an existing inbox id");
      }
      const minted = `am_test_${scope}_${++next}_${randomUUID().slice(0, 8)}`;
      keys.set(
        minted,
        compactObj({
          scope_type: scope,
          scope_id:
            scope === "organization"
              ? ORGANIZATION
              : scope === "pod"
                ? (input.podId as string)
                : (input.inboxId as string),
          organization_id: ORGANIZATION,
          pod_id: scope === "pod" ? input.podId : inbox?.pod_id,
          inbox_id: scope === "inbox" ? input.inboxId : undefined,
          permissions:
            input.permissions === undefined ? null : new Set(input.permissions),
          denyIdentity: input.denyIdentity === true,
        }),
      );
      return minted;
    },
    subscribedInboxIds: () => [...lastSubscribed],
  };
}
