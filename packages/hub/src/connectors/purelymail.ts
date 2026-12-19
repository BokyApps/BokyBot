/**
 * Purelymail Bot Email service (SMTP + configurable POP3/IMAP).
 *
 * Security & durability invariants:
 * - TLS-only (`995` POP3, `993` IMAP, `465`/`587` SMTP in production; plaintext ports
 *   always refused), `rejectUnauthorized: true`, DNS-pinning via `pinnedMailAddress`.
 * - Inbound verification fails closed via `parseAuthoritativeAuthResults` +
 *   `authenticatedPurelymailSender`.
 * - POP3 `DELE` / IMAP `messageDelete` / `\Seen` occur ONLY after durable SQLite persistence
 *   + wake delivery (or `Conflict` fallback); unmatched mail on shared/catch-all mailboxes
 *   is NEVER deleted or marked `\Seen`.
 */
import { randomUUID } from "node:crypto";
import {
  AttachmentMediaType,
  type Bot,
  type BotEmailInboundProtocol,
  type BotEmailPurelymailConnectParams,
  type BotEmailPurelymailSyncResult,
  type BotEmailPurelymailTestParams,
  type BotEmailPurelymailUpdateParams,
  type BotEmailView,
  type BotId,
  type ClientToHub,
  type ConversationId,
  ErrorCode,
  newId,
  RpcError,
  type SecretHandle,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import type { ImapFlow } from "imapflow";
import type { createTransport } from "nodemailer";
import type PostalMime from "postal-mime";
import type { EmailRunContext } from "../agent/loop.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { scrubValues } from "../secrets/redact.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import {
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import {
  DEFAULT_DAILY_SEND_CAP,
  parseMailbox,
  type WakeRun,
} from "./agentmail.ts";
import {
  authenticatedPurelymailSender,
  extractRawHeaders,
  extractRecipientAddresses,
  normalizeRfcMessageId,
  parseAuthoritativeAuthResults,
  parseRfcMessageIds,
  type RawHeader,
} from "./email-auth.ts";
import {
  createPop3Client,
  DEFAULT_MAX_POP3_MESSAGE_BYTES,
  type Pop3ClientFactory,
  Pop3Error,
  verifyPop3,
} from "./pop3.ts";
import {
  createPurelymailAdminApi,
  PURELYMAIL_API_HOST,
  type PurelymailAdminApi,
  PurelymailApiError,
} from "./purelymail-api.ts";
import {
  addressDomain,
  buildMessageEmailView,
  cleanOneLine,
  compactObj,
  createTopicConversation,
  emailBodyText,
  FORBIDDEN_PLAINTEXT_PORTS,
  formatMailPrompt,
  hasCtrl,
  isAuthLikeError,
  isIpLiteral,
  isTlsLikeError,
  loadOutboundAttachments,
  mimeContentBytes,
  mimeContentSize,
  resolveVaultSecret,
  rpcError,
  runWithSecret,
  storeMessageWithoutRun,
  subjectOrDefault,
  topicTitleFor,
} from "./shared.ts";
import { EmailTransportError, pinnedMailAddress } from "./transport.ts";

export const PURELYMAIL_SMTP_HOST = "smtp.purelymail.com";
export const PURELYMAIL_POP3_HOST = "pop3.purelymail.com";
export const PURELYMAIL_IMAP_HOST = "imap.purelymail.com";
export const PURELYMAIL_SMTP_PORT = 465;
export const PURELYMAIL_POP3_PORT = 995;
export const PURELYMAIL_IMAP_PORT = 993;
export const DEFAULT_POLL_INTERVAL_SEC = 60;

const MAX_INBOUND_ATTACHMENTS = 5;
const MAX_INBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_MAIL_TEXT = 20_000;
const MAX_MESSAGES_PER_POLL = 50;
const RE_REPLY_PREFIX = /^re:\s*/i;

interface PurelymailInboxRow {
  bot_id: string;
  user_id: string;
  address: string;
  display_name: string;
  username: string;
  vault_ref: string;
  protocol: BotEmailInboundProtocol;
  delete_after_fetch: number;
  imap_folder: string;
  poll_interval_sec: number;
  smtp_host: string;
  smtp_port: number;
  inbound_host: string;
  inbound_port: number;
  status: "connected" | "error";
  last_error: string | null;
  last_checked_at: number | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
}
interface PurelymailThreadRow {
  bot_id: string;
  thread_id: string;
  user_id: string;
  conversation_id: string;
  owner_started: number;
  subject: string;
  created_at: number;
  updated_at: number;
}
interface PurelymailMessageRow {
  bot_id: string;
  message_id: string;
  rfc_message_id: string | null;
  thread_id: string;
  user_id: string;
  direction: "inbound" | "outbound";
  from_address: string;
  from_display: string | null;
  to_addresses: string;
  subject: string;
  body_text: string;
  in_reply_to: string | null;
  references_header: string | null;
  received_at: number;
  verified: number;
}

export interface PurelymailImapConfig {
  host: string;
  port: number;
  folder: string;
  username: string;
  password: string;
}
export interface PurelymailImapSession {
  verify(): Promise<{ messageCount: number }>;
  listUids(
    deleteAfterFetch: boolean,
  ): Promise<{ uidValidity: string; uids: number[] }>;
  fetchRaw(uid: number, maxBytes: number): Promise<Buffer>;
  markSeen(uid: number): Promise<void>;
  deleteMessage(uid: number): Promise<void>;
  close(): Promise<void>;
}
export type PurelymailImapFactory = (
  config: PurelymailImapConfig,
) => PurelymailImapSession;
export interface PurelymailSmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
}
export interface PurelymailSmtpAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
}
export interface PurelymailSmtpMail {
  fromAddress: string;
  fromDisplayName?: string;
  to: string;
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  headers?: Record<string, string>;
  attachments?: PurelymailSmtpAttachment[];
}
export type PurelymailSmtpErrorKind =
  | "auth"
  | "tls"
  | "invalid"
  | "unreachable";
export class PurelymailSmtpError extends Error {
  constructor(
    readonly kind: PurelymailSmtpErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PurelymailSmtpError";
  }
}
export interface PurelymailSmtpTransport {
  verify(): Promise<void>;
  send(mail: PurelymailSmtpMail): Promise<void>;
}
export type PurelymailSmtpFactory = (
  config: PurelymailSmtpConfig,
) => PurelymailSmtpTransport;
export interface PurelymailOptions {
  storage: Pick<Storage, "db" | "bots" | "conversations" | "messages">;
  stream: Pick<EventStream, "commit">;
  items: Pick<
    VaultItems,
    "add" | "removeOwned" | "resolveForOwner" | "resolveForBot"
  >;
  attachments?: Pick<AttachmentStore, "save" | "read">;
  logger: Logger;
  now?: () => number;
  send?: WakeRun;
  dailyCap?: number;
  maxMailText?: number;
  maxRawMessageBytes?: number;
  lookup?: Lookup;
  fetch?: PinnedFetch;
  adminApi?: PurelymailAdminApi;
  allowPrivate?: boolean;
  allowTestPorts?: boolean;
  rejectUnauthorized?: boolean;
  pop3Factory?: Pop3ClientFactory;
  imapFactory?: PurelymailImapFactory;
  smtpFactory?: PurelymailSmtpFactory;
}
export interface Purelymail {
  start(): void;
  close(): void;
  inboxes(userId: UserId): BotEmailView[];
  inboxFor(userId: UserId, botId: BotId): BotEmailView | null;
  hasInbox(userId: UserId, botId: BotId): boolean;
  hasAddress(userId: UserId, address: string): boolean;
  firstInboxForUser(userId: UserId): { botId: BotId; address: string } | null;
  recipientForReply(
    userId: UserId,
    botId: BotId,
    messageId: string,
  ): { address: string; subject?: string } | null;
  sendVerificationCode(
    userId: UserId,
    toAddress: string,
    code: string,
  ): Promise<void>;
  sendEmailTool(
    ctx: HubToolContext,
    args: Record<string, unknown>,
  ): Promise<HubToolResult>;
  testConnection(
    userId: UserId,
    params: BotEmailPurelymailTestParams,
  ): Promise<{ ok: true; messageCount?: number }>;
  connectInbox(
    userId: UserId,
    params: BotEmailPurelymailConnectParams,
  ): Promise<BotEmailView>;
  updateInbox(
    userId: UserId,
    params: BotEmailPurelymailUpdateParams,
  ): Promise<BotEmailView>;
  removeInbox(userId: UserId, botId: BotId): Promise<boolean>;
  syncInbox(
    userId: UserId,
    botId: BotId,
  ): Promise<BotEmailPurelymailSyncResult>;
  handler: { client: PeerHandler<typeof ClientToHub, ClientConnection> };
}

const safeErrorSentence = (error: unknown): string => {
  if (
    error instanceof PurelymailApiError ||
    error instanceof Pop3Error ||
    error instanceof PurelymailSmtpError ||
    error instanceof EmailTransportError
  ) {
    return error.message;
  }
  if (isAuthLikeError(error))
    return "Purelymail refused the app password. Check your username and app password.";
  if (isTlsLikeError(error))
    return "Could not verify the Purelymail server's TLS certificate.";
  return "Purelymail couldn't be reached. Check the connection and server settings.";
};

const viewOfInbox = (row: PurelymailInboxRow): BotEmailView =>
  compactObj({
    botId: row.bot_id as BotId,
    provider: "purelymail" as const,
    address: row.address,
    status: row.status,
    lastError: row.last_error ?? undefined,
    lastSeenAt: row.last_seen_at ?? undefined,
    protocol: row.protocol,
    deleteAfterFetch: row.delete_after_fetch === 1,
    imapFolder: row.protocol === "imap" ? row.imap_folder : undefined,
    pollIntervalSec: row.poll_interval_sec,
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    inboundHost: row.inbound_host,
    inboundPort: row.inbound_port,
    username: row.username,
    lastCheckedAt: row.last_checked_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const headerOf = (headers: readonly RawHeader[], name: string) =>
  headers.find((h) => h.name === name)?.value;
const isAutoSubmitted = (headers: readonly RawHeader[]) => {
  const v = headerOf(headers, "auto-submitted")?.trim().toLowerCase();
  return v !== undefined && v !== "no";
};
const replySubjectOf = (originalSubject: string) => {
  const c = cleanOneLine(originalSubject, 300);
  return !c || c === "(no subject)"
    ? "Re: (no subject)"
    : RE_REPLY_PREFIX.test(c)
      ? c
      : `Re: ${c}`.slice(0, 300);
};

async function resolveMailHost(
  host: string,
  lookup: Lookup,
  allowPrivate: boolean,
): Promise<string> {
  if (!allowPrivate) return pinnedMailAddress(host, lookup);
  if (isIpLiteral(host)) return host;
  const first = (await resolveHost(host, lookup).catch(() => null))?.[0];
  if (!first)
    throw new EmailTransportError(
      "unreachable",
      "The mail server could not be reached. Check the connection or the server settings.",
    );
  return first;
}

function createRealImapFactory(opts: {
  lookup: Lookup;
  allowPrivate: boolean;
  rejectUnauthorized: boolean;
}): PurelymailImapFactory {
  return (config) => {
    let client: ImapFlow | null = null;
    const ensureConnected = async () => {
      if (!client) {
        const ip = await resolveMailHost(
          config.host,
          opts.lookup,
          opts.allowPrivate,
        );
        const { ImapFlow: ImapFlowCtor } = await import("imapflow");
        const next = new ImapFlowCtor({
          host: ip,
          port: config.port,
          secure: true,
          auth: { user: config.username, pass: config.password },
          tls: {
            rejectUnauthorized: opts.rejectUnauthorized,
            minVersion: "TLSv1.2",
            ...(!isIpLiteral(config.host) ? { servername: config.host } : {}),
          },
          logger: false,
          disableAutoIdle: true,
          connectionTimeout: 12_000,
          greetingTimeout: 12_000,
          socketTimeout: 30_000,
        });
        try {
          await next.connect();
        } catch (error) {
          await next.logout().catch(() => {});
          throw new EmailTransportError(
            isAuthLikeError(error)
              ? "auth"
              : isTlsLikeError(error)
                ? "tls"
                : "unreachable",
            safeErrorSentence(error),
          );
        }
        client = next;
      }
      try {
        const box = await client.mailboxOpen(config.folder);
        return {
          imap: client,
          exists: box.exists ?? 0,
          uidValidity: String(box.uidValidity ?? 0),
        };
      } catch (error) {
        throw new EmailTransportError(
          isAuthLikeError(error) ? "auth" : "unreachable",
          safeErrorSentence(error),
        );
      }
    };
    return {
      verify: async () => ({ messageCount: (await ensureConnected()).exists }),
      listUids: async (deleteAfterFetch) => {
        const { imap, uidValidity } = await ensureConnected();
        const found = await imap.search(
          deleteAfterFetch ? { all: true } : { seen: false },
          { uid: true },
        );
        return {
          uidValidity,
          uids: Array.isArray(found) ? [...found].sort((a, b) => a - b) : [],
        };
      },
      fetchRaw: async (uid, maxBytes) => {
        const { imap } = await ensureConnected();
        const msg = await imap.fetchOne(
          String(uid),
          { uid: true, size: true, source: { maxLength: maxBytes } },
          { uid: true },
        );
        if (msg === false || !msg.source)
          throw new EmailTransportError("not_found", "no message by that id");
        if ((msg.size ?? 0) > maxBytes) throw new Error("too_large");
        return Buffer.from(msg.source);
      },
      markSeen: async (uid) =>
        void (await (
          await ensureConnected()
        ).imap.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true })),
      deleteMessage: async (uid) =>
        void (await (
          await ensureConnected()
        ).imap.messageDelete(String(uid), { uid: true })),
      close: async () => {
        const current = client;
        client = null;
        if (current) await current.logout().catch(() => {});
      },
    };
  };
}

function createRealSmtpFactory(opts: {
  lookup: Lookup;
  allowPrivate: boolean;
  rejectUnauthorized: boolean;
}): PurelymailSmtpFactory {
  const classify = (error: unknown) =>
    error instanceof PurelymailSmtpError
      ? error
      : isAuthLikeError(error)
        ? new PurelymailSmtpError(
            "auth",
            "Purelymail refused the SMTP login. Check your username and app password.",
          )
        : isTlsLikeError(error)
          ? new PurelymailSmtpError(
              "tls",
              "Could not verify the SMTP server's TLS certificate.",
            )
          : new PurelymailSmtpError(
              "unreachable",
              "Could not reach the Purelymail SMTP server.",
            );
  return (config) => {
    const withTransport = async (
      fn: (t: ReturnType<typeof createTransport>) => Promise<void>,
    ) => {
      const ip = await resolveMailHost(
        config.host,
        opts.lookup,
        opts.allowPrivate,
      ).catch((err) => {
        throw new PurelymailSmtpError("unreachable", safeErrorSentence(err));
      });
      const { createTransport: makeTransport } = await import("nodemailer");
      const transporter = makeTransport({
        host: ip,
        port: config.port,
        secure: config.port !== 587,
        requireTLS: config.port === 587,
        auth: { user: config.username, pass: config.password },
        tls: {
          rejectUnauthorized: opts.rejectUnauthorized,
          minVersion: "TLSv1.2",
          ...(!isIpLiteral(config.host) ? { servername: config.host } : {}),
        },
        connectionTimeout: 12_000,
        greetingTimeout: 12_000,
        socketTimeout: 25_000,
      });
      try {
        await fn(transporter);
      } catch (error) {
        throw classify(error);
      } finally {
        transporter.close();
      }
    };
    return {
      verify: () => withTransport(async (t) => void (await t.verify())),
      send: async (mail) => {
        const checked: (string | undefined)[] = [
          mail.fromAddress,
          mail.fromDisplayName,
          mail.to,
          mail.subject,
          mail.messageId,
          mail.inReplyTo,
          mail.references,
          ...(mail.headers ? Object.entries(mail.headers).flat() : []),
          ...(mail.attachments ? mail.attachments.map((a) => a.filename) : []),
        ];
        if (checked.some((v) => v !== undefined && hasCtrl(v))) {
          throw new PurelymailSmtpError(
            "invalid",
            "Email headers and filenames cannot contain line breaks.",
          );
        }
        await withTransport(async (t) => {
          await t.sendMail(
            compactObj({
              from: mail.fromDisplayName
                ? { name: mail.fromDisplayName, address: mail.fromAddress }
                : mail.fromAddress,
              to: mail.to,
              subject: mail.subject,
              text: mail.text,
              messageId: mail.messageId,
              inReplyTo: mail.inReplyTo,
              references: mail.references,
              headers: mail.headers,
              attachments: mail.attachments?.length
                ? mail.attachments.map((a) => ({
                    filename: a.filename,
                    contentType: a.contentType,
                    content: Buffer.from(a.content),
                  }))
                : undefined,
            }),
          );
        });
      },
    };
  };
}

interface NormalizedMailConfig {
  address: string;
  username: string;
  protocol: BotEmailInboundProtocol;
  deleteAfterFetch: boolean;
  imapFolder: string;
  pollIntervalSec: number;
  smtpHost: string;
  smtpPort: number;
  inboundHost: string;
  inboundPort: number;
}
interface GroupSpec {
  userId: string;
  protocol: BotEmailInboundProtocol;
  inboundHost: string;
  inboundPort: number;
  username: string;
  imapFolder: string;
}

const groupSpecOf = (row: PurelymailInboxRow): GroupSpec => ({
  userId: row.user_id,
  protocol: row.protocol,
  inboundHost: row.inbound_host.toLowerCase(),
  inboundPort: row.inbound_port,
  username: row.username.toLowerCase(),
  imapFolder: row.protocol === "imap" ? row.imap_folder : "",
});
const groupKeyOfSpec = (s: GroupSpec) =>
  [
    s.userId,
    s.protocol,
    s.inboundHost,
    String(s.inboundPort),
    s.username,
    s.imapFolder,
  ].join("\0");

export function createPurelymail(options: PurelymailOptions): Purelymail {
  const { storage, stream, items, logger } = options;
  const db = storage.db;
  const now = options.now ?? Date.now;
  const cap = options.dailyCap ?? DEFAULT_DAILY_SEND_CAP;
  const maxText = options.maxMailText ?? MAX_MAIL_TEXT;
  const maxRawBytes =
    options.maxRawMessageBytes ?? DEFAULT_MAX_POP3_MESSAGE_BYTES;
  const lookup = options.lookup ?? defaultLookup;
  const allowPrivate = options.allowPrivate === true;
  const allowTestPorts = options.allowTestPorts === true;
  const rejectUnauthorized = options.rejectUnauthorized ?? true;
  const wake = options.send;

  const pop3Factory: Pop3ClientFactory =
    options.pop3Factory ??
    ((cfg) =>
      createPop3Client({
        ...cfg,
        lookup,
        allowPrivate,
        allowTestPorts,
        rejectUnauthorized,
        maxMessageBytes: maxRawBytes,
      }));
  const imapFactory =
    options.imapFactory ??
    createRealImapFactory({ lookup, allowPrivate, rejectUnauthorized });
  const smtpFactory =
    options.smtpFactory ??
    createRealSmtpFactory({ lookup, allowPrivate, rejectUnauthorized });
  const adminApi =
    options.adminApi ??
    createPurelymailAdminApi(
      compactObj({ fetch: options.fetch, lookup, allowPrivate }),
    );

  const qListInboxes = db.query<PurelymailInboxRow, [string]>(
    "SELECT * FROM purelymail_inboxes WHERE user_id = ? ORDER BY created_at ASC",
  );
  const qAllInboxes = db.query<PurelymailInboxRow, []>(
    "SELECT * FROM purelymail_inboxes ORDER BY created_at ASC",
  );
  const qGroupInboxes = db.query<
    PurelymailInboxRow,
    [string, string, string, number, string, string]
  >(
    "SELECT * FROM purelymail_inboxes WHERE user_id = ? AND protocol = ? AND lower(inbound_host) = ? AND inbound_port = ? AND lower(username) = ? AND (protocol != 'imap' OR imap_folder = ?) ORDER BY created_at ASC",
  );
  const qInboxByBot = db.query<PurelymailInboxRow, [string, string]>(
    "SELECT * FROM purelymail_inboxes WHERE user_id = ? AND bot_id = ?",
  );
  const qFirstInbox = db.query<PurelymailInboxRow, [string]>(
    "SELECT * FROM purelymail_inboxes WHERE user_id = ? ORDER BY created_at ASC LIMIT 1",
  );
  const qHasAgentMail = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM agentmail_inboxes WHERE user_id = ? AND bot_id = ?",
  );
  const qVerifiedOwner = db.query<{ id: string }, [string, string]>(
    "SELECT id FROM agentmail_owner_addresses WHERE user_id = ? AND address = ? AND verified_at IS NOT NULL",
  );
  const qSeen = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM purelymail_seen WHERE bot_id = ? AND seen_key = ?",
  );
  const qMarkSeen = db.query(
    "INSERT INTO purelymail_seen (bot_id, seen_key, user_id, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (bot_id, seen_key) DO NOTHING",
  );
  const qSentToday = db.query<{ sent: number }, [string, string]>(
    "SELECT sent FROM agentmail_sends WHERE bot_id = ? AND day = ?",
  );
  const qIncSend = db.query(
    "INSERT INTO agentmail_sends (bot_id, user_id, day, sent) VALUES (?, ?, ?, 1) ON CONFLICT (bot_id, day) DO UPDATE SET sent = sent + 1",
  );
  const qDecSend = db.query(
    "UPDATE agentmail_sends SET sent = MAX(sent - 1, 0) WHERE bot_id = ? AND day = ?",
  );
  const qThread = db.query<PurelymailThreadRow, [string, string]>(
    "SELECT * FROM purelymail_threads WHERE bot_id = ? AND thread_id = ?",
  );
  const qThreadByRfc = db.query<{ thread_id: string }, [string, string]>(
    "SELECT thread_id FROM purelymail_messages WHERE bot_id = ? AND rfc_message_id = ? LIMIT 1",
  );
  const qMsgById = db.query<PurelymailMessageRow, [string, string]>(
    "SELECT * FROM purelymail_messages WHERE bot_id = ? AND message_id = ?",
  );
  const qMsgByRfc = db.query<PurelymailMessageRow, [string, string]>(
    "SELECT * FROM purelymail_messages WHERE bot_id = ? AND rfc_message_id = ? LIMIT 1",
  );
  const qTouchThread = db.query(
    "UPDATE purelymail_threads SET updated_at = ? WHERE bot_id = ? AND thread_id = ?",
  );
  const qTouchThreadOwner = db.query(
    "UPDATE purelymail_threads SET owner_started = 1, updated_at = ? WHERE bot_id = ? AND thread_id = ?",
  );
  const qInsertThread = db.query(
    "INSERT INTO purelymail_threads (bot_id, thread_id, user_id, conversation_id, owner_started, subject, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );

  const inboxByBot = (u: UserId, b: BotId) => qInboxByBot.get(u, b) ?? null;
  const isSeen = (botId: string, key: string) => qSeen.get(botId, key) !== null;
  const markSeen = (row: PurelymailInboxRow, key: string, at: number) =>
    void qMarkSeen.run(row.bot_id, key, row.user_id, at);
  const reserveSend = (row: PurelymailInboxRow, at: number) => {
    const day = new Date(at).toISOString().slice(0, 10);
    if ((qSentToday.get(row.bot_id, day)?.sent ?? 0) >= cap) return null;
    qIncSend.run(row.bot_id, row.user_id, day);
    return day;
  };
  const refundSend = (row: PurelymailInboxRow, day: string, err?: unknown) => {
    if (
      err !== undefined &&
      !(
        err instanceof PurelymailSmtpError &&
        (err.kind === "auth" || err.kind === "invalid")
      )
    )
      return;
    qDecSend.run(row.bot_id, day);
  };
  const requireOwnBot = (userId: UserId, botId: BotId): Bot => {
    const bot = storage.bots.getVisible(userId, botId);
    if (!bot || bot.userId !== userId) throw rpcError("no such bot");
    return bot;
  };
  const passwordFor = (
    userId: UserId,
    row: PurelymailInboxRow,
    tool: string,
    bot?: { id: BotId; userId: UserId },
  ) =>
    resolveVaultSecret(
      items,
      bot ? { userId, bot } : { userId },
      row.vault_ref,
      "api_key",
      tool,
      bot
        ? "the saved Purelymail app password can't be used by this bot"
        : "the saved Purelymail app password is missing; reconnect Purelymail",
    );

  const normalizeConfig = (input: {
    address: string;
    username?: string | undefined;
    protocol?: BotEmailInboundProtocol | undefined;
    deleteAfterFetch?: boolean | undefined;
    imapFolder?: string | undefined;
    pollIntervalSec?: number | undefined;
    smtpHost?: string | undefined;
    smtpPort?: number | undefined;
    inboundHost?: string | undefined;
    inboundPort?: number | undefined;
  }): NormalizedMailConfig => {
    const parsedAddress = hasCtrl(input.address)
      ? null
      : parseMailbox(input.address);
    if (!parsedAddress)
      throw rpcError("That doesn't look like a valid email address.");
    const protocol: BotEmailInboundProtocol = input.protocol ?? "pop3";
    const username = (input.username ?? parsedAddress.address).trim();
    if (!username || hasCtrl(username) || username.length > 320)
      throw rpcError("Invalid login username.");
    const imapFolder = (input.imapFolder ?? "INBOX").trim();
    if (!imapFolder || hasCtrl(imapFolder) || imapFolder.length > 128)
      throw rpcError("Invalid IMAP folder name.");
    const smtpHost = (input.smtpHost ?? PURELYMAIL_SMTP_HOST)
      .trim()
      .toLowerCase();
    const smtpPort = input.smtpPort ?? PURELYMAIL_SMTP_PORT;
    const inboundHost = (
      input.inboundHost ??
      (protocol === "imap" ? PURELYMAIL_IMAP_HOST : PURELYMAIL_POP3_HOST)
    )
      .trim()
      .toLowerCase();
    const inboundPort =
      input.inboundPort ??
      (protocol === "imap" ? PURELYMAIL_IMAP_PORT : PURELYMAIL_POP3_PORT);
    if (!smtpHost || !inboundHost || hasCtrl(smtpHost) || hasCtrl(inboundHost))
      throw rpcError("Invalid mail server host.");
    if (
      FORBIDDEN_PLAINTEXT_PORTS.has(smtpPort) ||
      smtpPort < 1 ||
      smtpPort > 65_535 ||
      (!allowTestPorts && smtpPort !== 465 && smtpPort !== 587)
    ) {
      throw rpcError("SMTP requires TLS on port 465 or 587.");
    }
    if (
      FORBIDDEN_PLAINTEXT_PORTS.has(inboundPort) ||
      inboundPort < 1 ||
      inboundPort > 65_535 ||
      (!allowTestPorts && inboundPort !== (protocol === "imap" ? 993 : 995))
    ) {
      throw rpcError(
        protocol === "imap"
          ? "IMAP requires encrypted TLS on port 993."
          : "POP3 requires encrypted TLS on port 995.",
      );
    }
    const pollIntervalSec = input.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC;
    if (
      !Number.isInteger(pollIntervalSec) ||
      pollIntervalSec < 30 ||
      pollIntervalSec > 3600
    ) {
      throw rpcError("Poll interval must be between 30 and 3600 seconds.");
    }
    return {
      address: parsedAddress.address,
      username,
      protocol,
      deleteAfterFetch: input.deleteAfterFetch ?? protocol === "pop3",
      imapFolder,
      pollIntervalSec,
      smtpHost,
      smtpPort,
      inboundHost,
      inboundPort,
    };
  };

  const verifyBothTransports = async (
    cfg: NormalizedMailConfig,
    password: string,
  ): Promise<{ messageCount?: number }> => {
    if (!password || hasCtrl(password))
      throw rpcError("App password cannot be empty or contain line breaks.");
    try {
      return await runWithSecret(logger, password, async () => {
        let messageCount: number;
        if (cfg.protocol === "pop3") {
          messageCount = (
            await verifyPop3(
              {
                host: cfg.inboundHost,
                port: cfg.inboundPort,
                username: cfg.username,
                password,
                lookup,
                allowPrivate,
                allowTestPorts,
                rejectUnauthorized,
                maxMessageBytes: maxRawBytes,
              },
              pop3Factory,
            )
          ).count;
        } else {
          const imap = imapFactory({
            host: cfg.inboundHost,
            port: cfg.inboundPort,
            folder: cfg.imapFolder,
            username: cfg.username,
            password,
          });
          try {
            messageCount = (await imap.verify()).messageCount;
          } finally {
            await imap.close();
          }
        }
        await smtpFactory({
          host: cfg.smtpHost,
          port: cfg.smtpPort,
          username: cfg.username,
          password,
        }).verify();
        return { messageCount };
      });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw rpcError(scrubValues(logger, safeErrorSentence(error), password));
    }
  };

  const saveThread = (
    userId: UserId,
    inbox: PurelymailInboxRow,
    threadId: string,
    ownerStarted: boolean,
    subject: string,
    title: string,
  ): ConversationId => {
    const existing = qThread.get(inbox.bot_id, threadId);
    const at = now();
    if (existing) {
      (ownerStarted && existing.owner_started === 0
        ? qTouchThreadOwner
        : qTouchThread
      ).run(at, inbox.bot_id, threadId);
      return existing.conversation_id as ConversationId;
    }
    const conv = createTopicConversation(
      { storage, stream },
      userId,
      inbox.bot_id,
      title,
      at,
    );
    qInsertThread.run(
      inbox.bot_id,
      threadId,
      userId,
      conv.id,
      ownerStarted ? 1 : 0,
      subject.slice(0, 300),
      at,
      at,
    );
    return conv.id;
  };

  const saveInboundAttachments = async (
    userId: UserId,
    listed: Awaited<ReturnType<typeof PostalMime.parse>>["attachments"],
  ) => {
    const store = options.attachments;
    const names: string[] = [];
    const saved: NonNullable<HubToolResult["attachments"]> = [];
    let total = 0;
    for (const att of listed.slice(0, MAX_INBOUND_ATTACHMENTS)) {
      const name = cleanOneLine(att.filename ?? "attachment", 120);
      names.push(name);
      if (!store) continue;
      const size = mimeContentSize(att.content, att.encoding);
      if (
        size <= 0 ||
        size > MAX_INBOUND_ATTACHMENT_BYTES ||
        total + size > MAX_INBOUND_ATTACHMENT_BYTES
      )
        continue;
      try {
        const bytes = mimeContentBytes(att.content, att.encoding);
        if (
          bytes.byteLength === 0 ||
          bytes.byteLength > MAX_INBOUND_ATTACHMENT_BYTES ||
          total + bytes.byteLength > MAX_INBOUND_ATTACHMENT_BYTES
        )
          continue;
        total += bytes.byteLength;
        const parsedMedia = AttachmentMediaType.safeParse(att.mimeType);
        saved.push(
          await store.save(userId, newId("toolCall"), {
            bytes,
            mediaType: parsedMedia.success
              ? parsedMedia.data
              : "application/octet-stream",
            name,
          }),
        );
      } catch {
        // Keep ingesting the email even if one attachment fails.
      }
    }
    return { attachments: saved.length > 0 ? saved : undefined, names };
  };

  const ingestMessage = async (
    inbox: PurelymailInboxRow,
    rawHeaders: readonly RawHeader[],
    parsed: Awaited<ReturnType<typeof PostalMime.parse>>,
    transportSeenKey: string,
  ): Promise<"ingested" | "ignored" | "failed"> => {
    const userId = inbox.user_id as UserId;
    if (isSeen(inbox.bot_id, transportSeenKey)) return "ignored";
    const rawFrom = parsed.from?.address
      ? parsed.from.name
        ? `${parsed.from.name} <${parsed.from.address}>`
        : parsed.from.address
      : (headerOf(rawHeaders, "from") ?? "");
    const parsedFrom = parseMailbox(rawFrom);
    const rfcMsgId = normalizeRfcMessageId(
      parsed.messageId ?? headerOf(rawHeaders, "message-id"),
    );
    const msgIdSeenKey = rfcMsgId ? `msgid:${rfcMsgId}` : null;
    if (
      !parsedFrom ||
      parsedFrom.address === inbox.address.toLowerCase() ||
      isAutoSubmitted(rawHeaders)
    ) {
      const at = now();
      markSeen(inbox, transportSeenKey, at);
      if (msgIdSeenKey) markSeen(inbox, msgIdSeenKey, at);
      return "ignored";
    }
    if (msgIdSeenKey && isSeen(inbox.bot_id, msgIdSeenKey)) {
      markSeen(inbox, transportSeenKey, now());
      return "ignored";
    }
    if (!wake) {
      logger.warn(
        "a Purelymail message arrived before the agent loop was ready",
      );
      return "failed";
    }
    const authParsed = parseAuthoritativeAuthResults(
      rawHeaders,
      inbox.inbound_host,
      parsedFrom.address,
    );
    const verified =
      qVerifiedOwner.get(userId, parsedFrom.address) !== null &&
      authenticatedPurelymailSender(authParsed, parsedFrom.address);
    const { attachments, names } = await saveInboundAttachments(
      userId,
      parsed.attachments,
    );
    const subject = subjectOrDefault(parsed.subject);
    const body = stripInvisible(emailBodyText(parsed)).trim().slice(0, maxText);
    const messageId = rfcMsgId ?? `pm_${newId("message")}`;
    const inReplyTo = normalizeRfcMessageId(
      parsed.inReplyTo ?? headerOf(rawHeaders, "in-reply-to"),
    );
    const referencesStr =
      parsed.references ?? headerOf(rawHeaders, "references") ?? undefined;
    let threadId = rfcMsgId ?? `pm_${newId("message")}`;
    const seenCandidates = new Set<string>();
    for (const id of [
      normalizeRfcMessageId(inReplyTo ?? undefined),
      ...parseRfcMessageIds(referencesStr).reverse(),
    ]) {
      if (!id || seenCandidates.has(id)) continue;
      seenCandidates.add(id);
      const found = qThreadByRfc.get(inbox.bot_id, id);
      if (found) {
        threadId = found.thread_id;
        break;
      }
    }
    const promptText = formatMailPrompt({
      from: parsedFrom,
      to: (parsed.to ?? [])
        .map((a) =>
          cleanOneLine(
            a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? ""),
            320,
          ),
        )
        .filter(Boolean)
        .join(", "),
      subject,
      date: cleanOneLine(parsed.date ?? new Date(now()).toISOString(), 100),
      messageId,
      body,
      verified,
      names,
    });
    const emailView = buildMessageEmailView(
      parsedFrom,
      subject,
      verified,
      authParsed.auth,
    );
    const conversationId = saveThread(
      userId,
      inbox,
      threadId,
      verified,
      subject,
      topicTitleFor(subject),
    );
    const taintSources: TrustSource[] = [
      ...(!verified ? (["email"] as const) : []),
      ...((attachments?.length ?? 0) > 0 ? (["file"] as const) : []),
    ];
    const context: EmailRunContext = compactObj({
      inboxId: inbox.bot_id,
      messageId,
      from: parsedFrom.address,
      verified,
      tainted: taintSources.length > 0,
      taintSources,
      emailView,
      attachments:
        attachments && attachments.length > 0 ? attachments : undefined,
    });
    const at = now();
    const receivedAt =
      parsed.date !== undefined ? Date.parse(parsed.date) || at : at;
    db.query(
      "INSERT INTO purelymail_messages (bot_id, message_id, rfc_message_id, thread_id, user_id, direction, from_address, from_display, to_addresses, subject, body_text, in_reply_to, references_header, received_at, verified) VALUES (?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bot_id, message_id) DO NOTHING",
    ).run(
      inbox.bot_id,
      messageId,
      rfcMsgId,
      threadId,
      userId,
      parsedFrom.address,
      parsedFrom.display ?? null,
      (parsed.to ?? [])
        .map((a) => a.address)
        .filter((a): a is string => !!a)
        .join(", ")
        .slice(0, 1000),
      subject.slice(0, 300),
      body,
      inReplyTo,
      referencesStr?.slice(0, 2000) ?? null,
      receivedAt,
      verified ? 1 : 0,
    );
    try {
      await wake(
        userId,
        { conversationId: conversationId as never, text: promptText },
        { email: context },
      );
    } catch (error) {
      if (error instanceof RpcError && error.code === ErrorCode.Conflict) {
        storeMessageWithoutRun(
          { storage, stream, now },
          userId,
          conversationId,
          promptText,
          emailView,
          attachments,
        );
      } else {
        logger.warn("a Purelymail message could not wake its bot", {
          botId: inbox.bot_id,
          error: error instanceof Error ? error.name : "unknown",
        });
        return "failed";
      }
    }
    const doneAt = now();
    markSeen(inbox, transportSeenKey, doneAt);
    if (msgIdSeenKey) markSeen(inbox, msgIdSeenKey, doneAt);
    db.query(
      "UPDATE purelymail_inboxes SET last_seen_at = ?, updated_at = ? WHERE bot_id = ? AND user_id = ?",
    ).run(
      Math.max(inbox.last_seen_at ?? 0, receivedAt),
      doneAt,
      inbox.bot_id,
      userId,
    );
    return "ingested";
  };

  const rowsForSpec = (s: GroupSpec) =>
    qGroupInboxes.all(
      s.userId,
      s.protocol,
      s.inboundHost,
      s.inboundPort,
      s.username,
      s.imapFolder,
    );
  const groupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const groupInFlight = new Map<
    string,
    Promise<{ fetched: number; ingested: number; deleted: number }>
  >();
  let stopped = false;

  const setGroupStatus = (
    rows: readonly PurelymailInboxRow[],
    error: string | null,
    at: number,
  ) => {
    const stmt = db.query(
      "UPDATE purelymail_inboxes SET status = ?, last_error = ?, last_checked_at = ?, updated_at = ? WHERE bot_id = ? AND user_id = ?",
    );
    const status = error === null ? "connected" : "error";
    const errText = error === null ? null : error.slice(0, 300);
    for (const r of rows)
      stmt.run(status, errText, at, at, r.bot_id, r.user_id);
  };

  const pollGroupInner = async (spec: GroupSpec) => {
    const allRows = rowsForSpec(spec);
    const primary = allRows[0];
    if (!primary) return { fetched: 0, ingested: 0, deleted: 0 };
    const userId = primary.user_id as UserId;
    let password: string | undefined;
    for (const candidate of allRows) {
      const resolved = passwordFor(userId, candidate, "purelymail");
      if (!("error" in resolved)) {
        password = resolved.value;
        break;
      }
    }
    if (password === undefined) {
      setGroupStatus(
        allRows,
        "the saved Purelymail app password is missing; reconnect Purelymail",
        now(),
      );
      return { fetched: 0, ingested: 0, deleted: 0 };
    }
    const isSharedMailbox =
      allRows.length > 1 ||
      primary.username.toLowerCase() !== primary.address.toLowerCase();
    let fetched = 0;
    let ingested = 0;
    let deleted = 0;

    const handleEntries = async <T>(
      pending: readonly { item: T; seenKey: string }[],
      fetchRaw: (item: T) => Promise<Buffer>,
      isTooLarge: (err: unknown) => boolean,
      breakOnTooLarge: boolean,
      onDelete: (item: T) => Promise<void>,
      onMarkSeen?: (item: T) => Promise<void>,
    ) => {
      for (const { item, seenKey } of pending) {
        let raw: Buffer;
        try {
          raw = await fetchRaw(item);
        } catch (error) {
          if (isTooLarge(error)) {
            logger.warn(
              `Purelymail skipped an oversized ${primary.protocol.toUpperCase()} message`,
              { host: primary.inbound_host },
            );
            if (!isSharedMailbox && primary.delete_after_fetch === 0)
              markSeen(primary, seenKey, now());
            if (breakOnTooLarge) break;
            continue;
          }
          throw error;
        }
        fetched += 1;
        const rawHeaders = extractRawHeaders(raw);
        const { default: PostalMimeParser } = await import("postal-mime");
        const parsed = await PostalMimeParser.parse(raw);
        const targets = isSharedMailbox
          ? (() => {
              const recipients = extractRecipientAddresses(
                rawHeaders,
                parsed.to,
                parsed.cc,
              );
              return allRows.filter((r) =>
                recipients.includes(r.address.toLowerCase()),
              );
            })()
          : [primary];
        if (targets.length === 0) {
          const at = now();
          for (const r of allRows) markSeen(r, seenKey, at);
          continue;
        }
        let allSafe = true;
        for (const target of targets) {
          const res = await ingestMessage(target, rawHeaders, parsed, seenKey);
          if (res === "ingested") ingested += 1;
          else if (res === "failed") allSafe = false;
        }
        if (isSharedMailbox) {
          const targetSet = new Set(targets);
          const at = now();
          for (const other of allRows)
            if (!targetSet.has(other)) markSeen(other, seenKey, at);
        }
        if (!allSafe) continue;
        if (targets.every((t) => t.delete_after_fetch === 1)) {
          await onDelete(item);
          deleted += 1;
        } else if (
          onMarkSeen &&
          targets.every((t) => t.delete_after_fetch === 0)
        ) {
          await onMarkSeen(item);
        }
      }
    };

    try {
      await runWithSecret(logger, password, async () => {
        if (primary.protocol === "pop3") {
          const pop3 = pop3Factory({
            host: primary.inbound_host,
            port: primary.inbound_port,
            username: primary.username,
            password,
            lookup,
            allowPrivate,
            allowTestPorts,
            rejectUnauthorized,
            maxMessageBytes: maxRawBytes,
          });
          let connected = false;
          let fatal = false;
          try {
            await pop3.connect();
            connected = true;
            const pending = (await pop3.uidl())
              .map((e) => ({ item: e, seenKey: `pop3:${e.uidl}` }))
              .filter(({ seenKey }) =>
                allRows.some((r) => !isSeen(r.bot_id, seenKey)),
              )
              .slice(0, MAX_MESSAGES_PER_POLL);
            await handleEntries(
              pending,
              (e) => pop3.retr(e.num),
              (err) => {
                if (err instanceof Pop3Error && err.kind === "too_large") {
                  connected = false;
                  return true;
                }
                return false;
              },
              true,
              (e) => pop3.dele(e.num),
            );
          } catch (error) {
            fatal = true;
            throw error;
          } finally {
            if (connected && !fatal) await pop3.quit();
            else pop3.close();
          }
        } else {
          const imap = imapFactory({
            host: primary.inbound_host,
            port: primary.inbound_port,
            folder: primary.imap_folder,
            username: primary.username,
            password,
          });
          try {
            const { uidValidity, uids } = await imap.listUids(
              allRows.some((r) => r.delete_after_fetch === 1),
            );
            const pending = uids
              .map((uid) => ({
                item: uid,
                seenKey: `imap:${uidValidity}:${uid}`,
              }))
              .filter(({ seenKey }) =>
                allRows.some((r) => !isSeen(r.bot_id, seenKey)),
              )
              .slice(0, MAX_MESSAGES_PER_POLL);
            await handleEntries(
              pending,
              (uid) => imap.fetchRaw(uid, maxRawBytes),
              (err) => err instanceof Error && err.message === "too_large",
              false,
              (uid) => imap.deleteMessage(uid),
              (uid) => imap.markSeen(uid),
            );
          } finally {
            await imap.close();
          }
        }
      });
      setGroupStatus(allRows, null, now());
      return { fetched, ingested, deleted };
    } catch (error) {
      setGroupStatus(
        allRows,
        scrubValues(logger, safeErrorSentence(error), password),
        now(),
      );
      logger.warn("Purelymail poll failed", {
        host: primary.inbound_host,
        protocol: primary.protocol,
        error: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  };

  const runGroupPoll = async (spec: GroupSpec) => {
    const key = groupKeyOfSpec(spec);
    const active = groupInFlight.get(key);
    if (active) await active.catch(() => {});
    const promise = pollGroupInner(spec);
    groupInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (groupInFlight.get(key) === promise) groupInFlight.delete(key);
    }
  };

  const scheduleAllGroups = () => {
    for (const timer of groupTimers.values()) clearTimeout(timer);
    groupTimers.clear();
    if (stopped) return;
    const byGroup = new Map<string, { spec: GroupSpec; intervalMs: number }>();
    for (const row of qAllInboxes.all()) {
      const spec = groupSpecOf(row);
      const key = groupKeyOfSpec(spec);
      const ms = row.poll_interval_sec * 1000;
      const existing = byGroup.get(key);
      if (!existing) byGroup.set(key, { spec, intervalMs: ms });
      else if (ms < existing.intervalMs) existing.intervalMs = ms;
    }
    const scheduleOne = (key: string, spec: GroupSpec, intervalMs: number) => {
      if (stopped) return;
      groupTimers.set(
        key,
        setTimeout(() => {
          groupTimers.delete(key);
          if (stopped) return;
          void runGroupPoll(spec)
            .catch(() => {})
            .finally(() => {
              if (stopped) return;
              const fresh = rowsForSpec(spec);
              if (fresh.length > 0)
                scheduleOne(
                  key,
                  spec,
                  Math.min(...fresh.map((r) => r.poll_interval_sec)) * 1000,
                );
            });
        }, intervalMs),
      );
    };
    for (const [key, { spec, intervalMs }] of byGroup)
      scheduleOne(key, spec, intervalMs);
  };

  interface MintedAppPassword {
    appPassword: string;
    scrub: (msg: string) => string;
    rollback: () => Promise<void>;
    release: () => void;
  }
  const mintAppPassword = async (
    userId: UserId,
    bot: Bot,
    cfg: NormalizedMailConfig,
    vaultId: SecretHandle,
    tool: string,
  ): Promise<MintedAppPassword> => {
    const expectedInbound =
      cfg.protocol === "imap" ? PURELYMAIL_IMAP_HOST : PURELYMAIL_POP3_HOST;
    if (
      cfg.smtpHost !== PURELYMAIL_SMTP_HOST ||
      cfg.inboundHost !== expectedInbound
    ) {
      throw rpcError(
        "Automatic app password generation only works with Purelymail's standard mail servers.",
      );
    }
    const peek = items.resolveForOwner(userId, vaultId, {
      type: "api_key",
      tool,
      record: false,
    });
    if ("error" in peek)
      throw rpcError(
        "The selected Secret Vault item cannot be used. Choose an active Purelymail API key.",
      );
    if (
      !(peek.item.hosts ?? []).some(
        (h) => h.toLowerCase() === PURELYMAIL_API_HOST,
      )
    ) {
      throw rpcError(
        "The selected Secret Vault key is not bound to purelymail.com.",
      );
    }
    const resolved = items.resolveForOwner(userId, vaultId, {
      type: "api_key",
      tool,
      record: true,
    });
    if ("error" in resolved)
      throw rpcError(
        "The selected Secret Vault item cannot be used. Choose an active Purelymail API key.",
      );
    const apiKey = resolved.values.key;
    const releaseAdmin = logger.addSecret(apiKey);
    let appPassword: string;
    try {
      appPassword = (
        await adminApi.createAppPassword(apiKey, {
          userHandle: cfg.username,
          name: cleanOneLine(`BokyBot: ${bot.name}`, 64) || "BokyBot",
        })
      ).appPassword;
    } catch (error) {
      releaseAdmin();
      if (error instanceof RpcError) throw error;
      throw rpcError(scrubValues(logger, safeErrorSentence(error), apiKey));
    }
    const releasePw = logger.addSecret(appPassword);
    return {
      appPassword,
      scrub: (msg) =>
        scrubValues(logger, scrubValues(logger, msg, appPassword), apiKey),
      rollback: () =>
        adminApi
          .deleteAppPassword(apiKey, { userName: cfg.username, appPassword })
          .catch(() => {}),
      release: () => {
        releasePw();
        releaseAdmin();
      },
    };
  };

  const commitInbox = async (
    userId: UserId,
    bot: Bot,
    cfg: NormalizedMailConfig,
    existing: PurelymailInboxRow | null,
    password: string | undefined,
    apiKeyVaultItemId: SecretHandle | undefined,
    displayName: string,
    tool: string,
  ): Promise<BotEmailView> => {
    const minted =
      apiKeyVaultItemId !== undefined
        ? await mintAppPassword(userId, bot, cfg, apiKeyVaultItemId, tool)
        : undefined;
    let activePassword: string;
    if (minted) activePassword = minted.appPassword;
    else if (password !== undefined) activePassword = password;
    else if (existing) {
      const secret = passwordFor(userId, existing, tool);
      if ("error" in secret) throw rpcError(secret.error);
      activePassword = secret.value;
    } else {
      throw rpcError("the inbox password is missing", ErrorCode.InvalidParams);
    }
    try {
      try {
        await verifyBothTransports(cfg, activePassword);
      } catch (error) {
        await minted?.rollback();
        if (error instanceof RpcError)
          throw new RpcError(
            error.code,
            minted ? minted.scrub(error.message) : error.message,
          );
        const msg = safeErrorSentence(error);
        throw rpcError(
          minted ? minted.scrub(msg) : scrubValues(logger, msg, activePassword),
        );
      }
      const newHosts = [...new Set([cfg.inboundHost, cfg.smtpHost])].sort();
      const oldHosts = existing
        ? [...new Set([existing.inbound_host, existing.smtp_host])].sort()
        : [];
      const needsNewSecret =
        !existing ||
        password !== undefined ||
        apiKeyVaultItemId !== undefined ||
        cfg.address !== existing.address ||
        oldHosts.length !== newHosts.length ||
        oldHosts.some((h, i) => h !== newHosts[i]);
      let vaultRef = existing?.vault_ref ?? "";
      if (needsNewSecret) {
        try {
          vaultRef = items.add(userId, {
            type: "api_key",
            fields: {
              name: `Purelymail: ${cfg.address}`.slice(0, 128),
              service: "purelymail",
              hosts: newHosts,
              bots: [bot.id],
            },
            values: { type: "api_key", key: activePassword },
            source: "settings",
          }).id;
        } catch {
          await minted?.rollback();
          throw rpcError(
            existing
              ? "That Purelymail update could not be saved."
              : "That Purelymail inbox could not be saved.",
          );
        }
      }
      const at = now();
      try {
        if (existing) {
          db.query(
            "UPDATE purelymail_inboxes SET address = ?, display_name = ?, username = ?, vault_ref = ?, protocol = ?, delete_after_fetch = ?, imap_folder = ?, poll_interval_sec = ?, smtp_host = ?, smtp_port = ?, inbound_host = ?, inbound_port = ?, status = 'connected', last_error = NULL, updated_at = ? WHERE bot_id = ? AND user_id = ?",
          ).run(
            cfg.address,
            displayName,
            cfg.username,
            vaultRef,
            cfg.protocol,
            cfg.deleteAfterFetch ? 1 : 0,
            cfg.imapFolder,
            cfg.pollIntervalSec,
            cfg.smtpHost,
            cfg.smtpPort,
            cfg.inboundHost,
            cfg.inboundPort,
            at,
            bot.id,
            userId,
          );
        } else {
          db.query(
            "INSERT INTO purelymail_inboxes (bot_id, user_id, address, display_name, username, vault_ref, protocol, delete_after_fetch, imap_folder, poll_interval_sec, smtp_host, smtp_port, inbound_host, inbound_port, status, last_error, last_checked_at, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', NULL, NULL, NULL, ?, ?)",
          ).run(
            bot.id,
            userId,
            cfg.address,
            displayName,
            cfg.username,
            vaultRef,
            cfg.protocol,
            cfg.deleteAfterFetch ? 1 : 0,
            cfg.imapFolder,
            cfg.pollIntervalSec,
            cfg.smtpHost,
            cfg.smtpPort,
            cfg.inboundHost,
            cfg.inboundPort,
            at,
            at,
          );
        }
      } catch {
        if (!existing || vaultRef !== existing.vault_ref)
          items.removeOwned(userId, vaultRef);
        await minted?.rollback();
        throw rpcError(
          existing
            ? "That Purelymail update could not be saved."
            : "That Purelymail inbox could not be saved.",
        );
      }
      if (existing && vaultRef !== existing.vault_ref)
        items.removeOwned(userId, existing.vault_ref);
      scheduleAllGroups();
      const saved = inboxByBot(userId, bot.id);
      if (!saved) throw rpcError("This bot doesn't have a Purelymail address.");
      return viewOfInbox(saved);
    } finally {
      minted?.release();
    }
  };

  const testConnection = async (
    userId: UserId,
    params: BotEmailPurelymailTestParams,
  ) => {
    let password = params.password;
    let existing: PurelymailInboxRow | null = null;
    if (password === undefined) {
      if (!params.botId) throw rpcError("Enter your Purelymail app password.");
      requireOwnBot(userId, params.botId);
      existing = inboxByBot(userId, params.botId);
      if (!existing) throw rpcError("Enter your Purelymail app password.");
      const resolved = passwordFor(
        userId,
        existing,
        "botEmail.purelymail.test",
      );
      if ("error" in resolved) throw rpcError(resolved.error);
      password = resolved.value;
    }
    const cfg = normalizeConfig({
      address: params.address || existing?.address || "",
      username: params.username ?? existing?.username,
      protocol: params.protocol ?? existing?.protocol,
      imapFolder: params.imapFolder ?? existing?.imap_folder,
      smtpHost: params.smtpHost ?? existing?.smtp_host,
      smtpPort: params.smtpPort ?? existing?.smtp_port,
      inboundHost: params.inboundHost ?? existing?.inbound_host,
      inboundPort: params.inboundPort ?? existing?.inbound_port,
    });
    return {
      ok: true as const,
      ...(await verifyBothTransports(cfg, password)),
    };
  };

  const connectInbox = async (
    userId: UserId,
    params: BotEmailPurelymailConnectParams,
  ) => {
    const bot = requireOwnBot(userId, params.botId);
    if (qHasAgentMail.get(userId, params.botId))
      throw rpcError(
        "This bot already has an AgentMail address. Remove it first.",
      );
    if (inboxByBot(userId, params.botId))
      throw rpcError("This bot already has a Purelymail address.");
    if (
      (params.password !== undefined) ===
      (params.apiKeyVaultItemId !== undefined)
    ) {
      throw rpcError(
        params.password !== undefined
          ? "Provide either an app password or a Secret Vault API key, not both."
          : "Provide an app password or select a Purelymail API key from the Secret Vault.",
      );
    }
    const cfg = normalizeConfig(params);
    if (
      db
        .query<{ bot_id: string }, [string, string]>(
          "SELECT bot_id FROM purelymail_inboxes WHERE user_id = ? AND address = ?",
        )
        .get(userId, cfg.address)
    ) {
      throw rpcError(
        "Another bot already uses this email address. Remove it there first.",
      );
    }
    return commitInbox(
      userId,
      bot,
      cfg,
      null,
      params.password,
      params.apiKeyVaultItemId,
      cleanOneLine(params.displayName ?? bot.name, 200) || bot.name,
      "botEmail.purelymail.connect",
    );
  };

  const updateInbox = async (
    userId: UserId,
    params: BotEmailPurelymailUpdateParams,
  ) => {
    const bot = requireOwnBot(userId, params.botId);
    const existing = inboxByBot(userId, params.botId);
    if (!existing)
      throw rpcError("This bot doesn't have a Purelymail address.");
    if (
      params.password !== undefined &&
      params.apiKeyVaultItemId !== undefined
    ) {
      throw rpcError(
        "Provide either an app password or a Secret Vault API key, not both.",
      );
    }
    const nextAddress = params.address ?? existing.address;
    const nextProtocol = params.protocol ?? existing.protocol;
    const switchToImap =
      nextProtocol === "imap" &&
      existing.protocol === "pop3" &&
      existing.inbound_host === PURELYMAIL_POP3_HOST;
    const switchToPop3 =
      nextProtocol === "pop3" &&
      existing.protocol === "imap" &&
      existing.inbound_host === PURELYMAIL_IMAP_HOST;
    const cfg = normalizeConfig({
      address: nextAddress,
      username:
        params.username === null
          ? nextAddress
          : (params.username ??
            (existing.username === existing.address
              ? nextAddress
              : existing.username)),
      protocol: nextProtocol,
      deleteAfterFetch:
        params.deleteAfterFetch ?? existing.delete_after_fetch === 1,
      imapFolder: params.imapFolder ?? existing.imap_folder,
      pollIntervalSec: params.pollIntervalSec ?? existing.poll_interval_sec,
      smtpHost: params.smtpHost ?? existing.smtp_host,
      smtpPort: params.smtpPort ?? existing.smtp_port,
      inboundHost:
        params.inboundHost ??
        (switchToImap
          ? PURELYMAIL_IMAP_HOST
          : switchToPop3
            ? PURELYMAIL_POP3_HOST
            : existing.inbound_host),
      inboundPort:
        params.inboundPort ??
        (switchToImap
          ? PURELYMAIL_IMAP_PORT
          : switchToPop3
            ? PURELYMAIL_POP3_PORT
            : nextProtocol === existing.protocol
              ? existing.inbound_port
              : nextProtocol === "imap"
                ? PURELYMAIL_IMAP_PORT
                : PURELYMAIL_POP3_PORT),
    });
    if (
      cfg.address !== existing.address &&
      db
        .query<{ bot_id: string }, [string, string, string]>(
          "SELECT bot_id FROM purelymail_inboxes WHERE user_id = ? AND address = ? AND bot_id != ?",
        )
        .get(userId, cfg.address, params.botId)
    ) {
      throw rpcError("Another bot already uses this email address.");
    }
    const displayName =
      params.displayName !== undefined
        ? cleanOneLine(params.displayName, 200) || existing.display_name
        : existing.display_name;
    return commitInbox(
      userId,
      bot,
      cfg,
      existing,
      params.password,
      params.apiKeyVaultItemId,
      displayName,
      "botEmail.purelymail.update",
    );
  };

  const removeInbox = async (userId: UserId, botId: BotId) => {
    const existing = inboxByBot(userId, botId);
    if (!existing) return false;
    const active = groupInFlight.get(groupKeyOfSpec(groupSpecOf(existing)));
    db.query(
      "DELETE FROM purelymail_inboxes WHERE user_id = ? AND bot_id = ?",
    ).run(userId, botId);
    items.removeOwned(userId, existing.vault_ref);
    scheduleAllGroups();
    if (active) await active.catch(() => {});
    return true;
  };

  const syncInbox = async (userId: UserId, botId: BotId) => {
    requireOwnBot(userId, botId);
    const existing = inboxByBot(userId, botId);
    if (!existing)
      throw rpcError("This bot doesn't have a Purelymail address.");
    let summary: { fetched: number; ingested: number; deleted: number };
    try {
      summary = await runGroupPoll(groupSpecOf(existing));
    } catch (error) {
      throw rpcError(safeErrorSentence(error));
    }
    const updated = inboxByBot(userId, botId);
    if (!updated) throw rpcError("This bot doesn't have a Purelymail address.");
    return { inbox: viewOfInbox(updated), ...summary };
  };

  const sendVerificationCode = async (
    userId: UserId,
    toAddress: string,
    code: string,
  ) => {
    const inbox = qFirstInbox.get(userId);
    if (!inbox) throw rpcError("Give a bot an address first.");
    const found = passwordFor(userId, inbox, "agentmail.address.add");
    if ("error" in found) throw rpcError(found.error);
    const reserved = reserveSend(inbox, now());
    if (reserved === null)
      throw rpcError(
        `That bot has reached today's ${cap}-email limit; try again tomorrow.`,
      );
    try {
      await runWithSecret(logger, found.value, () =>
        smtpFactory({
          host: inbox.smtp_host,
          port: inbox.smtp_port,
          username: inbox.username,
          password: found.value,
        }).send({
          fromAddress: inbox.address,
          fromDisplayName: inbox.display_name,
          to: toAddress,
          subject: "Your BokyBot verification code",
          text: `Your BokyBot verification code is ${code}. It expires in 15 minutes.\n\nIf you didn't ask for this, ignore this email.`,
          messageId: `<${randomUUID()}@${addressDomain(inbox.address) || "purelymail.com"}>`,
          headers: { "Auto-Submitted": "auto-generated" },
        }),
      );
    } catch (error) {
      refundSend(inbox, reserved, error);
      throw rpcError(
        scrubValues(logger, safeErrorSentence(error), found.value),
      );
    }
  };

  const lookupReplyTarget = (
    userId: UserId,
    botId: BotId,
    messageId: string,
  ) => {
    if (!inboxByBot(userId, botId)) return null;
    const direct = qMsgById.get(botId, messageId);
    if (direct) return direct;
    const norm = normalizeRfcMessageId(messageId);
    return norm ? (qMsgByRfc.get(botId, norm) ?? null) : null;
  };

  const sendEmailTool = async (
    ctx: HubToolContext,
    args: Record<string, unknown>,
  ): Promise<HubToolResult> => {
    const bot = { id: ctx.bot.id as BotId, userId: ctx.bot.userId };
    const row = inboxByBot(ctx.userId, bot.id);
    if (!row)
      return toolError(
        "no_connector",
        "email: this bot doesn't have an email address yet; give it one in its settings",
      );
    const found = passwordFor(ctx.userId, row, "send_email", bot);
    if ("error" in found)
      return toolError("no_connector", `email: ${found.error}`);
    const replyId =
      typeof args.reply_to_message_id === "string"
        ? args.reply_to_message_id
        : undefined;
    let to: string;
    let subject: string;
    let original: PurelymailMessageRow | null = null;
    if (replyId !== undefined) {
      original = lookupReplyTarget(ctx.userId, bot.id, replyId);
      if (!original)
        return toolError(
          "not_found",
          "email: no message in this bot's inbox by that id",
        );
      to = original.from_address;
      subject = replySubjectOf(original.subject);
    } else {
      const rawTo = String(args.to ?? "");
      const rawSubject = String(args.subject ?? "");
      if (hasCtrl(rawTo) || hasCtrl(rawSubject))
        return toolError(
          "invalid_input",
          "email: address and subject cannot contain line breaks",
        );
      const parsed = parseMailbox(rawTo);
      if (!parsed)
        return toolError("invalid_input", "email: check the address");
      to = parsed.address;
      subject = cleanOneLine(rawSubject, 500) || "(no subject)";
    }
    if (to === row.address.toLowerCase())
      return toolError(
        "invalid_input",
        "email: a bot can't mail its own address",
      );
    if (hasCtrl(to) || hasCtrl(subject))
      return toolError(
        "invalid_input",
        "email: address and subject cannot contain line breaks",
      );
    const reserved = reserveSend(row, now());
    if (reserved === null)
      return toolError(
        "rate_limited",
        `email: this bot has sent its ${cap} emails for today; try again tomorrow`,
      );
    const loaded = await loadOutboundAttachments(
      options.attachments,
      ctx.userId,
      Array.isArray(args.attachment_ids)
        ? args.attachment_ids.filter(
            (id): id is string => typeof id === "string",
          )
        : undefined,
      MAX_OUTBOUND_ATTACHMENT_BYTES,
      true,
    );
    if ("error" in loaded) {
      refundSend(row, reserved);
      return toolError("invalid_input", `email: ${loaded.error}`);
    }
    const outboundRfcMsgId = `<${randomUUID()}@${addressDomain(row.address) || "purelymail.com"}>`;
    const inReplyTo =
      original?.rfc_message_id ?? normalizeRfcMessageId(replyId) ?? undefined;
    const refIds = original
      ? [
          ...parseRfcMessageIds(original.references_header ?? undefined),
          ...(original.rfc_message_id ? [original.rfc_message_id] : []),
        ].slice(-20)
      : [];
    const references = refIds.length > 0 ? refIds.join(" ") : inReplyTo;
    const text = String(args.body);
    try {
      await runWithSecret(logger, found.value, () =>
        smtpFactory({
          host: row.smtp_host,
          port: row.smtp_port,
          username: row.username,
          password: found.value,
        }).send(
          compactObj({
            fromAddress: row.address,
            fromDisplayName: row.display_name,
            to,
            subject,
            text,
            messageId: outboundRfcMsgId,
            inReplyTo: replyId !== undefined ? inReplyTo : undefined,
            references: replyId !== undefined ? references : undefined,
            headers: {
              "Auto-Submitted":
                replyId !== undefined ? "auto-replied" : "auto-generated",
            },
            attachments:
              loaded.files.length > 0
                ? loaded.files.map((f) => ({
                    filename: f.filename,
                    contentType: f.contentType,
                    content: f.bytes,
                  }))
                : undefined,
          }),
        ),
      );
    } catch (error) {
      refundSend(row, reserved, error);
      const kind =
        error instanceof PurelymailSmtpError ? error.kind : "unreachable";
      return toolError(
        kind === "auth"
          ? "auth_failed"
          : kind === "invalid"
            ? "invalid_input"
            : "unreachable",
        `email: ${scrubValues(logger, safeErrorSentence(error), found.value)}`,
      );
    }
    db.query(
      "INSERT INTO purelymail_messages (bot_id, message_id, rfc_message_id, thread_id, user_id, direction, from_address, from_display, to_addresses, subject, body_text, in_reply_to, references_header, received_at, verified) VALUES (?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT (bot_id, message_id) DO NOTHING",
    ).run(
      row.bot_id,
      outboundRfcMsgId,
      outboundRfcMsgId,
      original?.thread_id ?? outboundRfcMsgId,
      ctx.userId,
      row.address,
      row.display_name,
      to,
      subject.slice(0, 300),
      text.slice(0, maxText),
      replyId !== undefined ? (inReplyTo ?? null) : null,
      replyId !== undefined ? (references ?? null) : null,
      now(),
    );
    return {
      status: "ok",
      output:
        replyId !== undefined ? `Replied to ${to}.` : `Sent an email to ${to}.`,
      truncated: false,
    };
  };

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "botEmail.purelymail.test": (conn, p) =>
      testConnection(conn.identity.userId, p),
    "botEmail.purelymail.connect": async (conn, p) => ({
      inbox: await connectInbox(conn.identity.userId, p),
    }),
    "botEmail.purelymail.update": async (conn, p) => ({
      inbox: await updateInbox(conn.identity.userId, p),
    }),
    "botEmail.purelymail.remove": async (conn, p) => ({
      removed: await removeInbox(conn.identity.userId, p.botId),
    }),
    "botEmail.purelymail.sync": (conn, p) =>
      syncInbox(conn.identity.userId, p.botId),
  };

  return {
    start() {
      stopped = false;
      scheduleAllGroups();
    },
    close() {
      stopped = true;
      for (const t of groupTimers.values()) clearTimeout(t);
      groupTimers.clear();
    },
    inboxes: (userId) => qListInboxes.all(userId).map(viewOfInbox),
    inboxFor: (userId, botId) => {
      const r = inboxByBot(userId, botId);
      return r ? viewOfInbox(r) : null;
    },
    hasInbox: (userId, botId) => inboxByBot(userId, botId) !== null,
    hasAddress: (userId, addr) =>
      qListInboxes
        .all(userId)
        .some((i) => i.address.toLowerCase() === addr.toLowerCase()),
    firstInboxForUser: (userId) => {
      const r = qFirstInbox.get(userId);
      return r ? { botId: r.bot_id as BotId, address: r.address } : null;
    },
    recipientForReply: (userId, botId, msgId) => {
      const f = lookupReplyTarget(userId, botId, msgId);
      return f ? { address: f.from_address, subject: f.subject } : null;
    },
    sendVerificationCode,
    sendEmailTool,
    testConnection,
    connectInbox,
    updateInbox,
    removeInbox,
    syncInbox,
    handler: { client: { methods } } as {
      client: PeerHandler<typeof ClientToHub, ClientConnection>;
    },
  };
}
