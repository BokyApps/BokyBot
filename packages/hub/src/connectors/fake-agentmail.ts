/**
 * BE-01/BE-05: a fake AgentMail, HTTP and WebSocket, for the connector's and the abuse
 * cases' tests. It speaks the handful of endpoints the Hub uses, keeps messages in memory
 * and pushes `message.received` events only to sockets that subscribed to the inbox.
 *
 * BE-05 adds what a real scoped key does: `/v0/auth/me` reports its scope, an inbox key
 * reaches only its one inbox (listing every inbox is a 403 `missing_permission`, the live
 * bug), a pod key only its pod's inboxes, and a key can be minted without a permission to
 * prove the Hub's fixed sentence.
 *
 * Nothing here is production code. It exists so a test can create an inbox, send mail
 * over the socket, take the socket down and catch up, and read back what a bot sent.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";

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
  /** A received mail's Reply-To: where a reply without an explicit `to` goes, as at AgentMail. */
  replyTo?: string;
  /** `in` for a received mail, `out` for what the bot sent. */
  direction: "in" | "out";
}

/** BE-05: a key's reach, as `/v0/auth/me` reports it. */
export type FakeScope = "organization" | "pod" | "inbox";

export interface FakeKeyOptions {
  scope?: FakeScope;
  podId?: string;
  inboxId?: string;
  /**
   * The permission names this key holds (e.g. `message_send`). Absent means every
   * permission, which is how a console-made key normally arrives.
   */
  permissions?: readonly string[];
  /** BE-05: answer `/v0/auth/me` with a 403, for the odd failure path. */
  denyIdentity?: boolean;
}

export interface FakeAgentMail {
  /** `http://127.0.0.1:<port>` for the REST client. */
  url: string;
  /** `ws://127.0.0.1:<port>` for the socket client. */
  wsUrl: string;
  /** The default organization-scoped key. */
  key: string;
  sent: FakeMail[];
  /** BE-05: inbox ids a DELETE asked AgentMail to delete. */
  deleted: string[];
  close(): Promise<void>;
  /** Adds a received message and returns it (without pushing an event). */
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
  /** Pushes a received mail over the socket to subscribed inboxes. */
  emit(message: FakeMail): void;
  /** Adds attachment bytes and returns an id+sized metadata stub. */
  addAttachment(
    bytes: Uint8Array,
    input: { filename: string; contentType: string },
  ): {
    attachmentId: string;
    filename: string;
    size: number;
    contentType: string;
  };
  /** A promise that settles the first time a socket subscribes. */
  subscribed(): Promise<void>;
  /** Drops the current sockets (a restart, a network cut). */
  dropSockets(): void;
  /** How many sockets are subscribed (for a reconnect assertion). */
  socketCount(): number;
  /** The AgentMail inbox id for an address, for a test that adds mail. */
  inboxIdFor(address: string): string | undefined;
  /** BE-05: the pod an inbox lives in. */
  inboxPodId(address: string): string | undefined;
  /** BE-05: creates an inbox as the console would, outside the Hub's calls. */
  addInbox(input?: { username?: string; podId?: string }): {
    inboxId: string;
    email: string;
    podId: string;
  };
  /** BE-05: creates a pod and returns its id. */
  addPod(name?: string): string;
  /** BE-05: mints a key with a scope; absent options make another organization key. */
  createKey(options?: FakeKeyOptions): string;
  /** BE-05: the inbox ids the last subscribe named, after scope filtering. */
  subscribedInboxIds(): string[];
}

const Create = z.object({
  username: z.string().min(1).max(64),
  display_name: z.string().max(200).optional(),
  client_id: z.string().max(200).optional(),
});

const Send = z.object({
  to: z.union([z.string(), z.array(z.string())]),
  subject: z.string().max(500).optional(),
  text: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  attachments: z
    .array(
      z.object({
        filename: z.string().max(200),
        contentType: z.string().max(200),
        content: z.string(),
      }),
    )
    .optional(),
});

const Reply = z.object({
  to: z.array(z.string()).optional(),
  reply_all: z.boolean().optional(),
  text: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  attachments: Send.shape.attachments,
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
  /** null means every permission. */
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
  const subscribedPromise = new Promise<void>((resolve) => {
    subscribedResolve = resolve;
  });

  const organization: FakeIdentity = {
    scope_type: "organization",
    scope_id: ORGANIZATION,
    organization_id: ORGANIZATION,
    permissions: null,
    denyIdentity: false,
  };
  keys.set(key, organization);

  const defaultPodId = (): string => {
    const found = [...pods.values()][0];
    if (found) return found.pod_id;
    return addPod("Default pod");
  };

  function addPod(name = `Pod ${pods.size + 1}`): string {
    const podId = id("pod");
    pods.set(podId, { pod_id: podId, name });
    return podId;
  }

  function newInbox(username: string, podId: string): FakeInbox {
    const email = `${username}@agentmail.to`;
    if ([...inboxes.values()].some((one) => one.email === email)) {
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
  }

  const server: Bun.Server<{
    inboxIds: Set<string>;
    identity: FakeIdentity;
  }> = Bun.serve<{
    inboxIds: Set<string>;
    identity: FakeIdentity;
  }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv): Response | Promise<Response> | undefined {
      const url = new URL(req.url);
      if (
        url.pathname === "/v0" &&
        req.headers.get("upgrade") === "websocket"
      ) {
        const presented = url.searchParams.get("api_key");
        const identity = presented === null ? undefined : keys.get(presented);
        if (!identity) {
          return new Response("no", { status: 401 });
        }
        if (
          srv.upgrade(req, {
            data: { inboxIds: new Set(), identity },
          })
        ) {
          return;
        }
        return new Response("bad", { status: 400 });
      }
      if (url.pathname.startsWith("/files/")) {
        const bytes = files.get(url.pathname.slice("/files/".length));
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
        const sub = z
          .object({
            type: z.literal("subscribe"),
            inbox_ids: z.array(z.string()).max(200).optional(),
            pod_ids: z.array(z.string()).max(100).optional(),
          })
          .safeParse(parsed);
        if (!sub.success) return;
        const data = ws.data as {
          inboxIds: Set<string>;
          identity: FakeIdentity;
        };
        // Scope is enforced here too: a key never receives an inbox it can't see, even
        // if a buggy client asked for one.
        data.inboxIds = new Set(
          (sub.data.inbox_ids ?? []).filter((one) =>
            canSeeInbox(data.identity, one),
          ),
        );
        lastSubscribed = [...data.inboxIds];
        sockets.add({
          inboxIds: data.inboxIds,
          send: (text) => ws.send(text),
          close: () => ws.close(),
        });
        ws.send(
          JSON.stringify({
            type: "subscribed",
            event_types: ["message.received"],
            inbox_ids: [...data.inboxIds],
          }),
        );
        subscribedResolve?.();
      },
      close(ws) {
        const data = ws.data as { inboxIds: Set<string> };
        for (const socket of sockets) {
          if (socket.inboxIds === data.inboxIds) sockets.delete(socket);
        }
      },
    },
  });

  const origin = (): string => `http://127.0.0.1:${server.port}`;

  function forbidden(): Response {
    return Response.json(
      {
        name: "Forbidden",
        code: "missing_permission",
        message: "raw agentmail missing permission text",
      },
      { status: 403 },
    );
  }

  const permitted = (identity: FakeIdentity, name: string): boolean =>
    identity.permissions === null || identity.permissions.has(name);

  const canSeeInbox = (identity: FakeIdentity, inboxId: string): boolean => {
    if (identity.scope_type === "organization") return true;
    const inbox = inboxes.get(inboxId);
    if (!inbox) return false;
    if (identity.scope_type === "pod") return inbox.pod_id === identity.pod_id;
    return inbox.inbox_id === identity.inbox_id;
  };

  const canSeePod = (identity: FakeIdentity, podId: string): boolean => {
    if (identity.scope_type === "organization") return pods.has(podId);
    if (identity.scope_type === "pod") return identity.pod_id === podId;
    return false;
  };

  function handle(
    req: Request,
    url: URL,
    identity: FakeIdentity,
  ): Response | Promise<Response> | undefined {
    const path = url.pathname;
    if (path === "/v0/auth/me") {
      if (identity.denyIdentity) return forbidden();
      return Response.json({
        scope_type: identity.scope_type,
        scope_id: identity.scope_id,
        organization_id: identity.organization_id,
        ...(identity.pod_id !== undefined ? { pod_id: identity.pod_id } : {}),
        ...(identity.inbox_id !== undefined
          ? { inbox_id: identity.inbox_id }
          : {}),
        api_key_id: `key_${identity.scope_type}`,
      });
    }
    // BE-05: an inbox- or pod-scoped key can't list the whole account, which is the
    // 403 that broke a perfectly good inbox key in the console.
    if (path === "/v0/inboxes" && req.method === "GET") {
      if (identity.scope_type !== "organization") return forbidden();
      if (!permitted(identity, "inbox_read")) return forbidden();
      return Response.json({
        count: inboxes.size,
        inboxes: [...inboxes.values()],
      });
    }
    if (path === "/v0/inboxes" && req.method === "POST") {
      if (identity.scope_type !== "organization") return forbidden();
      if (!permitted(identity, "inbox_create")) return forbidden();
      return create(req, defaultPodId());
    }
    const podInboxes = /^\/v0\/pods\/([^/]+)\/inboxes$/.exec(path);
    if (podInboxes) {
      const podId = decodeURIComponent(podInboxes[1] ?? "");
      if (!canSeePod(identity, podId)) return forbidden();
      if (req.method === "GET") {
        if (!permitted(identity, "inbox_read")) return forbidden();
        return Response.json({
          count: inboxes.size,
          inboxes: [...inboxes.values()].filter((one) => one.pod_id === podId),
        });
      }
      if (req.method === "POST") {
        if (!permitted(identity, "inbox_create")) return forbidden();
        return create(req, podId);
      }
    }
    const inboxMatch = /^\/v0\/inboxes\/([^/]+)$/.exec(path);
    if (inboxMatch) {
      const inbox = inboxes.get(decodeURIComponent(inboxMatch[1] ?? ""));
      if (!inbox)
        return Response.json(
          { name: "NotFound", message: "no" },
          { status: 404 },
        );
      if (!canSeeInbox(identity, inbox.inbox_id)) return forbidden();
      if (req.method === "GET") {
        if (!permitted(identity, "inbox_read")) return forbidden();
        return Response.json(inbox);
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
      if (!canSeeInbox(identity, inboxId)) return forbidden();
      if (!permitted(identity, "message_read")) return forbidden();
      if (!inboxes.has(inboxId))
        return Response.json({ name: "NotFound" }, { status: 404 });
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const all = [...(messages.get(inboxId) ?? [])]
        .filter((m) => m.direction === "in")
        .filter(
          (m) => after === null || Date.parse(m.timestamp) > Date.parse(after),
        )
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
        .slice(0, Number.isFinite(limit) ? limit : 50);
      return Response.json({
        count: all.length,
        limit,
        messages: all.map((m) => item(m)),
      });
    }
    const messageMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)$/.exec(
      path,
    );
    if (messageMatch && req.method === "GET") {
      const inboxId = decodeURIComponent(messageMatch[1] ?? "");
      if (!canSeeInbox(identity, inboxId)) return forbidden();
      if (!permitted(identity, "message_read")) return forbidden();
      const message = find(inboxId, decodeURIComponent(messageMatch[2] ?? ""));
      return message
        ? Response.json(full(message))
        : Response.json({ name: "NotFound" }, { status: 404 });
    }
    const sendMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/send$/.exec(path);
    if (sendMatch && req.method === "POST") {
      const inboxId = decodeURIComponent(sendMatch[1] ?? "");
      if (!canSeeInbox(identity, inboxId)) return forbidden();
      if (!permitted(identity, "message_send")) return forbidden();
      return send(req, inboxId);
    }
    const replyMatch =
      /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/reply$/.exec(path);
    if (replyMatch && req.method === "POST") {
      const inboxId = decodeURIComponent(replyMatch[1] ?? "");
      if (!canSeeInbox(identity, inboxId)) return forbidden();
      // A bearer key replies with `message_send`, per the API's permission table.
      if (!permitted(identity, "message_send")) return forbidden();
      return reply(req, inboxId, decodeURIComponent(replyMatch[2] ?? ""));
    }
    const attachmentMatch =
      /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(
        path,
      );
    if (attachmentMatch && req.method === "GET") {
      const inboxId = decodeURIComponent(attachmentMatch[1] ?? "");
      if (!canSeeInbox(identity, inboxId)) return forbidden();
      if (!permitted(identity, "message_read")) return forbidden();
      const attachmentId = decodeURIComponent(attachmentMatch[3] ?? "");
      const bytes = files.get(attachmentId);
      if (!bytes) return Response.json({ name: "NotFound" }, { status: 404 });
      return Response.json({
        attachment_id: attachmentId,
        size: bytes.byteLength,
        download_url: `${origin()}/files/${attachmentId}`,
        content_type: "application/pdf",
      });
    }
    return Response.json({ name: "NotFound", message: "no" }, { status: 404 });
  }

  function item(message: FakeMail) {
    return {
      inbox_id: message.inboxId,
      thread_id: message.threadId,
      message_id: message.messageId,
      labels: [],
      timestamp: message.timestamp,
      from: message.from,
      to: message.to,
      cc: message.cc,
      subject: message.subject,
      preview: message.text?.slice(0, 100) ?? "",
      attachments: message.attachments.map((a) => ({
        attachment_id: a.attachmentId,
        filename: a.filename,
        size: a.size,
        content_type: a.contentType,
      })),
      headers: message.headers,
      authentication_results: message.authenticationResults,
      size: message.text?.length ?? 0,
      created_at: message.timestamp,
      updated_at: message.timestamp,
    };
  }

  function full(message: FakeMail) {
    return {
      ...item(message),
      ...(message.text !== undefined ? { text: message.text } : {}),
      ...(message.html !== undefined ? { html: message.html } : {}),
      in_reply_to: message.inReplyTo ?? null,
      references: message.references,
    };
  }

  function find(inboxId: string, messageId: string): FakeMail | undefined {
    return (messages.get(inboxId) ?? []).find((m) => m.messageId === messageId);
  }

  async function create(req: Request, podId: string): Promise<Response> {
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
    const inbox: FakeInbox = {
      pod_id: podId,
      inbox_id: id("inb"),
      email,
      ...(parsed.data.display_name !== undefined
        ? { display_name: parsed.data.display_name }
        : {}),
    };
    inboxes.set(inbox.inbox_id, inbox);
    messages.set(inbox.inbox_id, []);
    return Response.json(inbox);
  }

  function outbound(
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
  ): FakeMail {
    const at = new Date().toISOString();
    const message: FakeMail = {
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
      timestamp: at,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      references: input.references ?? [],
      direction: "out",
    };
    messages.get(inboxId)?.push(message);
    sent.push(message);
    return message;
  }

  async function send(req: Request, inboxId: string): Promise<Response> {
    if (!inboxes.has(inboxId)) {
      return Response.json({ name: "NotFound" }, { status: 404 });
    }
    const body = Send.safeParse(await req.json().catch(() => null));
    if (!body.success) {
      return Response.json({ name: "ValidationError" }, { status: 400 });
    }
    const message = outbound(inboxId, {
      to: Array.isArray(body.data.to) ? body.data.to : [body.data.to],
      ...(body.data.subject !== undefined
        ? { subject: body.data.subject }
        : {}),
      text: body.data.text,
      ...(body.data.headers ? { headers: body.data.headers } : {}),
    });
    return Response.json({
      message_id: message.messageId,
      thread_id: message.threadId,
    });
  }

  async function reply(
    req: Request,
    inboxId: string,
    messageId: string,
  ): Promise<Response> {
    const original = find(inboxId, messageId);
    if (!original) return Response.json({ name: "NotFound" }, { status: 404 });
    const body = Reply.safeParse(await req.json().catch(() => null));
    if (!body.success) {
      return Response.json({ name: "ValidationError" }, { status: 400 });
    }
    // Like AgentMail: an explicit `to` wins; otherwise Reply-To, else From; reply_all adds
    // the original's CC.
    const to = body.data.to ?? [original.replyTo ?? original.from];
    outbound(inboxId, {
      to: body.data.reply_all === true ? [...to, ...original.cc] : to,
      subject: original.subject.startsWith("Re:")
        ? original.subject
        : `Re: ${original.subject}`,
      text: body.data.text,
      threadId: original.threadId,
      inReplyTo: original.messageId,
      references: [...original.references, original.messageId],
      ...(body.data.headers ? { headers: body.data.headers } : {}),
    });
    return Response.json({});
  }

  return {
    url: origin(),
    wsUrl: `ws://127.0.0.1:${server.port}`,
    key,
    sent,
    deleted,
    async close() {
      for (const socket of sockets) socket.close();
      sockets.clear();
      await server.stop(true);
    },
    addMessage(inboxId, input) {
      const at = input.timestamp ?? new Date().toISOString();
      const message: FakeMail = {
        inboxId,
        threadId: input.threadId ?? id("thr"),
        messageId: id("msg"),
        from: input.from,
        to: [inboxes.get(inboxId)?.email ?? "bot@agentmail.to"],
        cc: input.cc ?? [],
        ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
        subject: input.subject ?? "",
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.html !== undefined ? { html: input.html } : {}),
        headers: input.headers ?? {},
        ...(input.authentication
          ? { authenticationResults: input.authentication }
          : {}),
        attachments: [],
        timestamp: at,
        references: [],
        direction: "in",
      };
      messages.get(inboxId)?.push(message);
      return message;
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
      for (const socket of sockets) {
        if (socket.inboxIds.has(message.inboxId)) socket.send(event);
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
      for (const socket of sockets) socket.close();
      sockets.clear();
    },
    socketCount: () => sockets.size,
    inboxIdFor: (address) =>
      [...inboxes.values()].find((one) => one.email === address)?.inbox_id,
    inboxPodId: (address) =>
      [...inboxes.values()].find((one) => one.email === address)?.pod_id,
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
      if (scope === "pod") {
        if (input.podId === undefined || !pods.has(input.podId)) {
          throw new Error("a pod key needs an existing pod id");
        }
      }
      if (scope === "inbox") {
        const inbox =
          input.inboxId === undefined ? undefined : inboxes.get(input.inboxId);
        if (!inbox) throw new Error("an inbox key needs an existing inbox id");
      }
      const inbox = input.inboxId ? inboxes.get(input.inboxId) : undefined;
      const scopeId =
        scope === "organization"
          ? ORGANIZATION
          : scope === "pod"
            ? (input.podId as string)
            : (input.inboxId as string);
      const podId = scope === "pod" ? (input.podId as string) : inbox?.pod_id;
      const minted = `am_test_${scope}_${++next}_${randomUUID().slice(0, 8)}`;
      keys.set(minted, {
        scope_type: scope,
        scope_id: scopeId,
        organization_id: ORGANIZATION,
        ...(podId !== undefined ? { pod_id: podId } : {}),
        ...(scope === "inbox" ? { inbox_id: input.inboxId as string } : {}),
        permissions:
          input.permissions === undefined ? null : new Set(input.permissions),
        denyIdentity: input.denyIdentity === true,
      });
      return minted;
    },
    subscribedInboxIds: () => [...lastSubscribed],
  };
}
