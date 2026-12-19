/**
 * BE-01/BE-02: bot email through AgentMail and the shared `send_email` tool.
 *
 * Security invariants:
 * - Received mail is owner instruction ONLY when From matches a verified owner address AND
 *   DMARC passes with aligned SPF/DKIM; otherwise run is tainted (`email`).
 * - `Auto-Submitted` (other than `no`) and self-addressed mail never wake the bot.
 * - Replies go strictly to the approved `from` address (never Reply-To/CC/reply-all).
 * - Daily send cap is reserved synchronously before any await and refunded only on definite refusal.
 */
import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import {
  type Bot,
  type BotEmailView,
  type BotId,
  type ClientToHub,
  type ConversationId,
  defineTool,
  ErrorCode,
  newId,
  type OwnerEmailAddressView,
  RpcError,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { EmailRunContext, RunOrigin, SendParams } from "../agent/loop.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import {
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import {
  type AgentMailApi,
  AgentMailApiError,
  type AgentMailAttachment,
  type AgentMailAuthResults,
  type AgentMailIdentity,
  type AgentMailInbox,
  type AgentMailMessage,
  type AgentMailScopeType,
  type AgentMailSocket,
  type AgentMailSocketFactory,
  agentMailSocketUrl,
  createAgentMailApi,
  defaultSocketFactory,
} from "./agentmail-api.ts";
import type { Purelymail } from "./purelymail.ts";
import {
  addressDomain,
  buildMessageEmailView,
  cleanOneLine,
  compactObj,
  createTopicConversation,
  emailBodyText,
  formatMailPrompt,
  loadOutboundAttachments,
  makeIdempotentRelease,
  resolveVaultSecret,
  rpcError,
  runWithSecret,
  sameOrganisation,
  storeMessageWithoutRun,
  subjectOrDefault,
  topicTitleFor,
} from "./shared.ts";

export const DEFAULT_DAILY_SEND_CAP = 50;
const MAX_INBOUND_ATTACHMENTS = 5;
const MAX_INBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_MAIL_TEXT = 20_000;
const MAX_CATCH_UP_PAGES = 10;
const CODE_TTL_MS = 15 * 60_000;
const CODE_ATTEMPTS = 5;

const ALLOWED_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "video/webm",
  "video/mp4",
  "application/pdf",
  "application/zip",
]);
const REFUSED_KINDS = new Set([
  "auth",
  "permission",
  "quota",
  "taken",
  "not_found",
  "conflict",
  "redirect",
]);
const RE_MAILBOX = /^(.*?)<([^<>]+)>$/;
const RE_DOMAIN = /^[A-Za-z0-9.-]{1,253}$/;
const RE_LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;
const RE_INBOX_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const wsEventSchema = z.object({
  type: z.literal("event"),
  event_type: z.string(),
  message: z
    .object({
      inbox_id: z.string().min(1).max(200),
      message_id: z.string().min(1).max(300),
    })
    .passthrough(),
});

interface AccountRow {
  user_id: string;
  vault_ref: string;
  scope: AgentMailScopeType;
  scope_id: string | null;
  scope_address: string | null;
  status: "connected" | "error";
  last_error: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}
interface InboxRow {
  bot_id: string;
  user_id: string;
  inbox_id: string;
  address: string;
  display_name: string;
  pod_id: string | null;
  created_here: number;
  status: "connected" | "error";
  last_error: string | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
}
interface ThreadRow {
  inbox_id: string;
  thread_id: string;
  user_id: string;
  bot_id: string;
  conversation_id: string;
  owner_started: number;
  created_at: number;
  updated_at: number;
}
interface MailRow {
  inbox_id: string;
  message_id: string;
  thread_id: string;
  user_id: string;
  from_address: string;
  from_display: string | null;
  subject: string;
  received_at: number;
  verified: number;
}
interface AddressRow {
  id: string;
  user_id: string;
  address: string;
  code_hash: string | null;
  code_salt: string | null;
  code_expires_at: number | null;
  attempts: number;
  verified_at: number | null;
  created_at: number;
}

export interface AgentMailServiceEmail {
  inbox: InboxRow;
  key: string;
  email: string;
}
export type WakeRun = (
  userId: UserId,
  params: SendParams,
  origin: RunOrigin,
) => Promise<{ conversationId: string; messageId: string; runId: string }>;
export interface AgentMailOptions {
  storage: Pick<Storage, "db" | "bots" | "conversations" | "messages">;
  stream: Pick<EventStream, "commit">;
  items: Pick<
    VaultItems,
    "add" | "removeOwned" | "resolveForOwner" | "resolveForBot"
  >;
  attachments?: Pick<AttachmentStore, "save" | "read">;
  logger: Logger;
  now?: () => number;
  api?: AgentMailApi;
  sockets?: AgentMailSocketFactory;
  apiBase?: string;
  wsBase?: string;
  allowPrivate?: boolean;
  rawFetch?: typeof fetch;
  send?: WakeRun;
  code?: () => string;
  backoff?: { baseMs?: number; maxMs?: number; random?: () => number };
  dailyCap?: number;
  maxMailText?: number;
  purelymail?: Purelymail;
}
export interface AgentMail {
  start(): void;
  close(): void;
  status(userId: UserId): AgentMailStatusViewish;
  connect(userId: UserId, apiKey: string): Promise<AgentMailStatusViewish>;
  disconnect(userId: UserId): Promise<boolean>;
  createInbox(
    userId: UserId,
    botId: BotId,
    name?: string,
  ): Promise<BotEmailView>;
  attachInbox(
    userId: UserId,
    botId: BotId,
    address?: string,
  ): Promise<BotEmailView>;
  availableInboxes(userId: UserId): Promise<string[]>;
  removeInbox(userId: UserId, botId: BotId): Promise<boolean>;
  inboxFor(userId: UserId, botId: BotId): BotEmailView | null;
  readonly tools: HubTool[];
  handler: { client: PeerHandler<typeof ClientToHub, ClientConnection> };
}
export type AgentMailStatusViewish = {
  connected: boolean;
  status?: "connected" | "error";
  lastError?: string;
  keyScope?: { type: AgentMailScopeType; address?: string };
  inboxes: BotEmailView[];
  addresses: OwnerEmailAddressView[];
  updatedAt?: number;
};

const apiFailure = (error: unknown) =>
  error instanceof AgentMailApiError
    ? error.message
    : "AgentMail couldn't be reached";

export function parseMailbox(
  value: string,
): { address: string; display?: string } | null {
  const text = value.trim();
  const m = RE_MAILBOX.exec(text);
  const raw = m ? (m[2] ?? "").trim() : text;
  const at = raw.lastIndexOf("@");
  if (at <= 0 || at === raw.length - 1) return null;
  const domain = raw.slice(at + 1).trim();
  const local = raw.slice(0, at).trim();
  if (
    !RE_DOMAIN.test(domain) ||
    !domain.includes(".") ||
    !RE_LOCAL.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  )
    return null;
  const display = m?.[1]?.trim();
  return compactObj({
    address: `${local}@${domain}`.toLowerCase(),
    display: display ? stripInvisible(display).slice(0, 200) : undefined,
  });
}

export function authenticatedSender(
  auth: AgentMailAuthResults | undefined,
  fromAddress: string,
): boolean {
  if (auth?.dmarc !== "pass") return false;
  const domain = addressDomain(fromAddress);
  if (!domain) return false;
  if (
    auth.dmarcDomain !== undefined &&
    auth.dmarcDomain.toLowerCase() !== domain
  ) {
    return false;
  }
  if (auth.spf === "pass")
    return !auth.spfDomain || sameOrganisation(auth.spfDomain, domain);
  if (auth.dkim === "pass")
    return !!auth.dkimDomain && sameOrganisation(auth.dkimDomain, domain);
  return false;
}

export function autoSubmitted(message: AgentMailMessage): boolean {
  for (const [key, value] of Object.entries(message.headers)) {
    if (key.toLowerCase() === "auto-submitted")
      return value.trim().toLowerCase() !== "no";
  }
  return false;
}

const hashCode = (salt: string, code: string) =>
  createHash("sha256").update(`${salt}:${code}`).digest("hex");
const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};
const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/^[^a-z0-9]+/, "") || "bot";

const viewOfInbox = (row: InboxRow): BotEmailView =>
  compactObj({
    botId: row.bot_id as BotId,
    provider: "agentmail" as const,
    address: row.address,
    status: row.status,
    lastError: row.last_error ?? undefined,
    lastSeenAt: row.last_seen_at ?? undefined,
    attached: row.created_here === 0 ? true : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const viewOfAddress = (row: AddressRow): OwnerEmailAddressView =>
  compactObj({
    id: row.id as OwnerEmailAddressView["id"],
    address: row.address,
    verified: row.verified_at !== null,
    createdAt: row.created_at,
    verifiedAt: row.verified_at ?? undefined,
  });

export function createAgentMail(options: AgentMailOptions): AgentMail {
  const { storage, stream, items, logger } = options;
  const db = storage.db;
  const now = options.now ?? Date.now;
  const maxText = options.maxMailText ?? MAX_MAIL_TEXT;
  const cap = options.dailyCap ?? DEFAULT_DAILY_SEND_CAP;
  const api =
    options.api ??
    createAgentMailApi(
      compactObj({
        baseUrl: options.apiBase,
        allowPrivate: options.allowPrivate ? true : undefined,
        rawFetch: options.rawFetch,
      }),
    );
  const sockets = options.sockets ?? defaultSocketFactory;
  const codeFor =
    options.code ?? (() => String(randomInt(0, 1_000_000)).padStart(6, "0"));
  const baseMs = options.backoff?.baseMs ?? 1_000;
  const maxMs = options.backoff?.maxMs ?? 60_000;
  const random = options.backoff?.random ?? Math.random;
  const wake = options.send;

  const qAccount = db.query<AccountRow, [string]>(
    "SELECT * FROM agentmail_accounts WHERE user_id = ?",
  );
  const qAllAccounts = db.query<AccountRow, []>(
    "SELECT * FROM agentmail_accounts",
  );
  const qInboxes = db.query<InboxRow, [string]>(
    "SELECT * FROM agentmail_inboxes WHERE user_id = ? ORDER BY created_at ASC",
  );
  const qInboxByBot = db.query<InboxRow, [string, string]>(
    "SELECT * FROM agentmail_inboxes WHERE user_id = ? AND bot_id = ?",
  );
  const qInboxById = db.query<InboxRow, [string]>(
    "SELECT * FROM agentmail_inboxes WHERE inbox_id = ?",
  );
  const qThread = db.query<ThreadRow, [string, string]>(
    "SELECT * FROM agentmail_threads WHERE inbox_id = ? AND thread_id = ?",
  );
  const qMail = db.query<MailRow, [string, string]>(
    "SELECT * FROM agentmail_messages WHERE inbox_id = ? AND message_id = ?",
  );
  const qAddresses = db.query<AddressRow, [string]>(
    "SELECT * FROM agentmail_owner_addresses WHERE user_id = ? ORDER BY created_at ASC",
  );
  const qAddressById = db.query<AddressRow, [string, string]>(
    "SELECT * FROM agentmail_owner_addresses WHERE user_id = ? AND id = ?",
  );
  const qVerifiedAddr = db.query<AddressRow, [string, string]>(
    "SELECT * FROM agentmail_owner_addresses WHERE user_id = ? AND address = ? AND verified_at IS NOT NULL",
  );
  const qSeen = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM agentmail_seen WHERE inbox_id = ? AND message_id = ?",
  );
  const qMarkSeen = db.query(
    "INSERT INTO agentmail_seen (inbox_id, message_id, user_id, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (inbox_id, message_id) DO NOTHING",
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
  const qInsertMessage = db.query(
    "INSERT INTO agentmail_messages (inbox_id, message_id, thread_id, user_id, from_address, from_display, subject, received_at, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (inbox_id, message_id) DO NOTHING",
  );
  const qUpdateInboxSeen = db.query(
    "UPDATE agentmail_inboxes SET last_seen_at = ?, updated_at = ? WHERE bot_id = ? AND user_id = ?",
  );
  const qUpdateInboxError = db.query(
    "UPDATE agentmail_inboxes SET status = 'error', last_error = ?, updated_at = ? WHERE bot_id = ? AND user_id = ?",
  );
  const qUpdateAccountError = db.query(
    "UPDATE agentmail_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE user_id = ?",
  );

  const account = (u: UserId) => qAccount.get(u) ?? null;
  const inboxes = (u: UserId) => qInboxes.all(u);
  const inboxByBot = (u: UserId, b: BotId) => qInboxByBot.get(u, b) ?? null;
  const reserveSend = (row: InboxRow, at: number): string | null => {
    const day = new Date(at).toISOString().slice(0, 10);
    if ((qSentToday.get(row.bot_id, day)?.sent ?? 0) >= cap) return null;
    qIncSend.run(row.bot_id, row.user_id, day);
    return day;
  };
  const refundSend = (row: InboxRow, day: string, error?: unknown) => {
    if (
      error !== undefined &&
      !(error instanceof AgentMailApiError && REFUSED_KINDS.has(error.kind))
    )
      return;
    qDecSend.run(row.bot_id, day);
  };
  const keyFor = (
    userId: UserId,
    row: AccountRow,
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
        ? "the saved AgentMail key can't be used by this bot"
        : "the saved AgentMail key is missing; connect AgentMail again",
    );
  const withOwnerKey = async <T>(
    userId: UserId,
    row: AccountRow,
    run: (key: string) => Promise<T>,
  ) => {
    const found = keyFor(userId, row, "agentmail");
    if ("error" in found) throw rpcError(found.error);
    return runWithSecret(logger, found.value, () => run(found.value));
  };
  const visibleInboxes = (row: AccountRow) => {
    const all = inboxes(row.user_id as UserId);
    if (row.scope === "organization") return all;
    return row.scope === "pod"
      ? all.filter((o) => o.pod_id !== null && o.pod_id === row.scope_id)
      : all.filter((o) => o.inbox_id === row.scope_id);
  };
  const requireOwnBot = (userId: UserId, botId: BotId): Bot => {
    const bot = storage.bots.getVisible(userId, botId);
    if (!bot || bot.userId !== userId) throw rpcError("no such bot");
    return bot;
  };
  const listScopedInboxes = (key: string, row: AccountRow) =>
    row.scope === "inbox"
      ? row.scope_id === null
        ? Promise.resolve([])
        : api.getInbox(key, row.scope_id).then((one) => [one])
      : api.listInboxes(
          key,
          compactObj({
            podId:
              row.scope === "pod" ? (row.scope_id ?? undefined) : undefined,
          }),
        );

  const status = (userId: UserId): AgentMailStatusViewish => {
    const row = account(userId);
    const mergedInboxes = [
      ...inboxes(userId).map(viewOfInbox),
      ...(options.purelymail?.inboxes(userId) ?? []),
    ]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, 100);
    return compactObj({
      connected: row !== null,
      status: row?.status,
      lastError: row?.last_error || undefined,
      keyScope: row
        ? compactObj({
            type: row.scope,
            address:
              row.scope === "inbox"
                ? (row.scope_address ?? undefined)
                : undefined,
          })
        : undefined,
      inboxes: mergedInboxes,
      addresses: qAddresses.all(userId).slice(0, 50).map(viewOfAddress),
      updatedAt: row?.updated_at,
    });
  };

  const connect = async (
    userId: UserId,
    apiKey: string,
  ): Promise<AgentMailStatusViewish> => {
    const key = apiKey.trim();
    if (key.length < 8)
      throw rpcError("That doesn't look like an AgentMail key.");
    let identity: AgentMailIdentity;
    let scopeAddress: string | null = null;
    try {
      ({ identity, scopeAddress } = await runWithSecret(
        logger,
        key,
        async () => {
          const id = await api.identity(key);
          const addr =
            id.scopeType === "inbox" && id.inboxId !== undefined
              ? (await api.getInbox(key, id.inboxId)).email.slice(0, 320)
              : null;
          try {
            const listed =
              id.scopeType === "inbox"
                ? []
                : await api.listInboxes(
                    key,
                    compactObj({
                      podId: id.scopeType === "pod" ? id.podId : undefined,
                    }),
                  );
            const backfill = db.query(
              "UPDATE agentmail_inboxes SET pod_id = ? WHERE inbox_id = ? AND pod_id IS NULL",
            );
            for (const one of listed)
              if (one.podId !== undefined) backfill.run(one.podId, one.inboxId);
          } catch {
            // Send-only keys can't list inboxes.
          }
          return { identity: id, scopeAddress: addr };
        },
      ));
    } catch (error) {
      if (error instanceof AgentMailApiError && error.kind === "auth") {
        throw rpcError(
          "AgentMail refused the key. Make a new one at console.agentmail.to and paste it here.",
        );
      }
      throw rpcError(apiFailure(error));
    }
    const previous = account(userId);
    const item = items.add(userId, {
      type: "api_key",
      fields: { name: "AgentMail", service: "agentmail", bots: "all" },
      values: { type: "api_key", key },
      source: "settings",
    });
    const at = now();
    if (previous) {
      db.query(
        "UPDATE agentmail_accounts SET vault_ref = ?, scope = ?, scope_id = ?, scope_address = ?, status = 'connected', last_error = NULL, updated_at = ? WHERE user_id = ?",
      ).run(
        item.id,
        identity.scopeType,
        identity.scopeId,
        scopeAddress,
        at,
        userId,
      );
      items.removeOwned(userId, previous.vault_ref);
    } else {
      db.query(
        "INSERT INTO agentmail_accounts (user_id, vault_ref, scope, scope_id, scope_address, status, last_error, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, 'connected', NULL, ?, ?, NULL)",
      ).run(
        userId,
        item.id,
        identity.scopeType,
        identity.scopeId,
        scopeAddress,
        at,
        at,
      );
    }
    reconcile(userId);
    return status(userId);
  };

  const disconnect = async (userId: UserId): Promise<boolean> => {
    const row = account(userId);
    if (!row) return false;
    closeListener(userId);
    for (const table of [
      "agentmail_accounts",
      "agentmail_threads",
      "agentmail_seen",
      "agentmail_messages",
      "agentmail_inboxes",
    ]) {
      db.query(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
    }
    items.removeOwned(userId, row.vault_ref);
    return true;
  };

  const saveInboxRow = (
    userId: UserId,
    bot: Bot,
    created: AgentMailInbox,
    podId: string | null,
    createdHere: boolean,
  ): BotEmailView => {
    const at = now();
    db.query(
      "INSERT INTO agentmail_inboxes (bot_id, user_id, inbox_id, address, display_name, pod_id, created_here, status, last_error, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'connected', NULL, ?, ?, ?)",
    ).run(
      bot.id,
      userId,
      created.inboxId,
      created.email.slice(0, 320),
      bot.name.slice(0, 200),
      podId,
      createdHere ? 1 : 0,
      at,
      at,
      at,
    );
    reconcile(userId);
    const inserted = inboxByBot(userId, bot.id);
    if (!inserted) throw rpcError("the address couldn't be saved");
    return viewOfInbox(inserted);
  };

  const forgetInbox = (userId: UserId, botId: BotId) => {
    db.query(
      "DELETE FROM agentmail_inboxes WHERE user_id = ? AND bot_id = ?",
    ).run(userId, botId);
    db.query(
      "DELETE FROM agentmail_threads WHERE user_id = ? AND bot_id = ?",
    ).run(userId, botId);
  };

  const prepareInboxOp = (userId: UserId, botId: BotId) => {
    const bot = requireOwnBot(userId, botId);
    if (options.purelymail?.hasInbox(userId, botId)) {
      throw rpcError(
        "This bot already has a Purelymail address. Remove it first.",
      );
    }
    const existing = inboxByBot(userId, botId);
    if (existing) return { done: viewOfInbox(existing) };
    const row = account(userId);
    if (!row) throw rpcError("Connect AgentMail first.");
    return { bot, row };
  };

  const createInbox = async (
    userId: UserId,
    botId: BotId,
    requested?: string,
  ): Promise<BotEmailView> => {
    const prep = prepareInboxOp(userId, botId);
    if ("done" in prep) return prep.done;
    if (prep.row.scope === "inbox") return attachInbox(userId, botId);
    const name = (requested ?? slugify(prep.bot.name)).trim().toLowerCase();
    if (!RE_INBOX_NAME.test(name)) {
      throw rpcError(
        "Use a name of letters, digits, dots, dashes or underscores, starting with a letter or digit.",
      );
    }
    try {
      return await withOwnerKey(userId, prep.row, async (key) => {
        const created = await api.createInbox(
          key,
          compactObj({
            username: name,
            displayName: prep.bot.name.slice(0, 200),
            clientId: prep.bot.id,
            podId:
              prep.row.scope === "pod"
                ? (prep.row.scope_id ?? undefined)
                : undefined,
          }),
        );
        return saveInboxRow(
          userId,
          prep.bot,
          created,
          created.podId ??
            (prep.row.scope === "pod" ? prep.row.scope_id : null),
          true,
        );
      });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      if (error instanceof AgentMailApiError && error.kind === "taken") {
        const suffix = Math.floor(random() * 0xffff)
          .toString(16)
          .padStart(4, "0");
        throw rpcError(
          `That address is taken. Try ${name.slice(0, 27)}-${suffix} or another name.`,
        );
      }
      throw rpcError(apiFailure(error));
    }
  };

  const attachInbox = async (
    userId: UserId,
    botId: BotId,
    address?: string,
  ): Promise<BotEmailView> => {
    const prep = prepareInboxOp(userId, botId);
    if ("done" in prep) return prep.done;
    try {
      return await withOwnerKey(userId, prep.row, async (key) => {
        let remote: AgentMailInbox;
        if (prep.row.scope === "inbox") {
          if (prep.row.scope_id === null) {
            throw rpcError(
              "This key doesn't name an inbox. Make a new one in AgentMail's console.",
            );
          }
          remote = await api.getInbox(key, prep.row.scope_id);
        } else {
          const wanted = (address ?? "").trim().toLowerCase();
          if (!wanted)
            throw rpcError("Pick one of the addresses AgentMail already has.");
          const match = (await listScopedInboxes(key, prep.row)).find(
            (o) => o.email.toLowerCase() === wanted,
          );
          if (!match)
            throw rpcError(
              "AgentMail doesn't have an inbox with that address.",
            );
          remote = match;
        }
        const other = qInboxById.get(remote.inboxId);
        if (other) {
          if (other.user_id === userId && other.bot_id === botId)
            return viewOfInbox(other);
          throw rpcError(
            "This address already belongs to another bot. Remove it there first.",
          );
        }
        return saveInboxRow(
          userId,
          prep.bot,
          remote,
          remote.podId ?? (prep.row.scope === "pod" ? prep.row.scope_id : null),
          false,
        );
      });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw rpcError(apiFailure(error));
    }
  };

  const availableInboxes = async (userId: UserId): Promise<string[]> => {
    const row = account(userId);
    if (!row) throw rpcError("Connect AgentMail first.");
    try {
      return await withOwnerKey(userId, row, async (key) => {
        const listed = await listScopedInboxes(key, row);
        const taken = new Set(inboxes(userId).map((o) => o.inbox_id));
        const seen = new Set<string>();
        const out: string[] = [];
        for (const one of listed) {
          const addr = one.email.toLowerCase();
          if (taken.has(one.inboxId) || seen.has(addr)) continue;
          seen.add(addr);
          out.push(one.email.slice(0, 320));
          if (out.length === 100) break;
        }
        return out;
      });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw rpcError(apiFailure(error));
    }
  };

  const removeInbox = async (
    userId: UserId,
    botId: BotId,
  ): Promise<boolean> => {
    const row = inboxByBot(userId, botId);
    if (!row) return false;
    const accountRow = account(userId);
    const deletable =
      accountRow !== null &&
      row.created_here === 1 &&
      (accountRow.scope === "organization" ||
        (accountRow.scope === "pod" &&
          row.pod_id !== null &&
          row.pod_id === accountRow.scope_id));
    if (accountRow && deletable) {
      try {
        await withOwnerKey(userId, accountRow, (key) =>
          api.deleteInbox(key, row.inbox_id),
        );
      } catch (error) {
        if (error instanceof RpcError) throw error;
        if (error instanceof AgentMailApiError && error.kind === "conflict") {
          throw rpcError(
            "AgentMail couldn't delete this address because the inbox still has its own API key. Remove that key in AgentMail's console, then try again.",
          );
        }
        throw rpcError(apiFailure(error));
      }
    }
    forgetInbox(userId, botId);
    if (accountRow) reconcile(userId);
    return true;
  };

  const addAddress = async (
    userId: UserId,
    input: string,
  ): Promise<OwnerEmailAddressView> => {
    const parsed = parseMailbox(input);
    if (!parsed) throw rpcError("That doesn't look like an email address.");
    const address = parsed.address;
    if (
      inboxes(userId).some((i) => i.address.toLowerCase() === address) ||
      options.purelymail?.hasAddress(userId, address)
    ) {
      throw rpcError("That's one of your bot's addresses, not yours.");
    }
    const existing = qAddresses.all(userId).find((a) => a.address === address);
    if (existing?.verified_at != null) return viewOfAddress(existing);
    const accountRow = account(userId);
    const inbox = accountRow ? (visibleInboxes(accountRow)[0] ?? null) : null;
    const pmInbox = options.purelymail?.firstInboxForUser(userId) ?? null;
    if ((!inbox || !accountRow) && !pmInbox)
      throw rpcError("Give a bot an address first.");
    const at = now();
    const code = codeFor();
    const salt = randomBytes(16).toString("hex");
    const row: AddressRow = {
      id: existing?.id ?? newId("emailAddress"),
      user_id: userId,
      address,
      code_hash: hashCode(salt, code),
      code_salt: salt,
      code_expires_at: at + CODE_TTL_MS,
      attempts: 0,
      verified_at: null,
      created_at: existing?.created_at ?? at,
    };
    if (inbox && accountRow) {
      const key = keyFor(userId, accountRow, "agentmail");
      if ("error" in key) throw rpcError(key.error);
      const reserved = reserveSend(inbox, at);
      if (reserved === null)
        throw rpcError(
          `That bot has reached today's ${cap}-email limit; try again tomorrow.`,
        );
      try {
        await runWithSecret(logger, key.value, () =>
          api.send(key.value, inbox.inbox_id, {
            to: address,
            subject: "Your BokyBot verification code",
            text: `Your BokyBot verification code is ${code}. It expires in 15 minutes.\n\nIf you didn't ask for this, ignore this email.`,
            headers: { "Auto-Submitted": "auto-generated" },
          }),
        );
      } catch (error) {
        refundSend(inbox, reserved, error);
        throw rpcError(apiFailure(error));
      }
    } else if (options.purelymail && pmInbox) {
      await options.purelymail.sendVerificationCode(userId, address, code);
    }
    if (existing) {
      db.query(
        "UPDATE agentmail_owner_addresses SET code_hash = ?, code_salt = ?, code_expires_at = ?, attempts = 0 WHERE user_id = ? AND id = ?",
      ).run(row.code_hash, row.code_salt, row.code_expires_at, userId, row.id);
    } else {
      db.query(
        "INSERT INTO agentmail_owner_addresses (id, user_id, address, code_hash, code_salt, code_expires_at, attempts, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
      ).run(
        row.id,
        userId,
        row.address,
        row.code_hash,
        row.code_salt,
        row.code_expires_at,
        0,
        row.created_at,
      );
    }
    return viewOfAddress(row);
  };

  const verifyAddress = (
    userId: UserId,
    id: string,
    code: string,
  ): OwnerEmailAddressView => {
    const row = qAddressById.get(userId, id);
    if (!row) throw rpcError("no such address");
    if (row.verified_at !== null) return viewOfAddress(row);
    if (!row.code_hash || !row.code_salt || row.code_expires_at === null)
      throw rpcError("Ask for a new code.");
    if (row.attempts >= CODE_ATTEMPTS)
      throw rpcError("Too many tries. Ask for a new code.");
    const at = now();
    if (at >= row.code_expires_at)
      throw rpcError("That code expired. Ask for a new code.");
    if (!safeEqual(hashCode(row.code_salt, code), row.code_hash)) {
      db.query(
        "UPDATE agentmail_owner_addresses SET attempts = attempts + 1 WHERE user_id = ? AND id = ?",
      ).run(userId, id);
      throw rpcError("That code didn't match. Check the email and try again.");
    }
    db.query(
      "UPDATE agentmail_owner_addresses SET verified_at = ?, code_hash = NULL, code_salt = NULL, code_expires_at = NULL, attempts = 0 WHERE user_id = ? AND id = ?",
    ).run(at, userId, id);
    const updated = qAddressById.get(userId, id);
    if (!updated) throw rpcError("no such address");
    return viewOfAddress(updated);
  };

  const saveThread = (
    userId: UserId,
    inbox: InboxRow,
    threadId: string,
    ownerStarted: boolean,
    title: string,
  ): ConversationId => {
    const existing = qThread.get(inbox.inbox_id, threadId);
    const at = now();
    if (existing) {
      db.query(
        ownerStarted && existing.owner_started === 0
          ? "UPDATE agentmail_threads SET owner_started = 1, updated_at = ? WHERE inbox_id = ? AND thread_id = ?"
          : "UPDATE agentmail_threads SET updated_at = ? WHERE inbox_id = ? AND thread_id = ?",
      ).run(at, inbox.inbox_id, threadId);
      return existing.conversation_id as ConversationId;
    }
    const conversation = createTopicConversation(
      { storage, stream },
      userId,
      inbox.bot_id,
      title,
      at,
    );
    db.query(
      "INSERT INTO agentmail_threads (inbox_id, thread_id, user_id, bot_id, conversation_id, owner_started, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      inbox.inbox_id,
      threadId,
      userId,
      inbox.bot_id,
      conversation.id,
      ownerStarted ? 1 : 0,
      at,
      at,
    );
    return conversation.id;
  };

  const downloadAttachments = async (
    userId: UserId,
    key: string,
    inboxId: string,
    messageId: string,
    listed: AgentMailAttachment[],
  ) => {
    const store = options.attachments;
    if (!store)
      return {
        attachments: undefined as HubToolResult["attachments"],
        names: [] as string[],
      };
    const saved: NonNullable<HubToolResult["attachments"]> = [];
    const names: string[] = [];
    let total = 0;
    for (const att of listed.slice(0, MAX_INBOUND_ATTACHMENTS)) {
      const name = cleanOneLine(attachmentName(att), 120);
      names.push(name);
      if (
        att.size <= 0 ||
        att.size > MAX_INBOUND_ATTACHMENT_BYTES ||
        total + att.size > MAX_INBOUND_ATTACHMENT_BYTES
      )
        continue;
      try {
        const info = await api.attachment(
          key,
          inboxId,
          messageId,
          att.attachmentId,
        );
        const bytes = await api.download(info.downloadUrl);
        if (
          bytes.byteLength === 0 ||
          bytes.byteLength > MAX_INBOUND_ATTACHMENT_BYTES
        )
          continue;
        total += bytes.byteLength;
        const mediaType = (
          att.contentType !== undefined &&
          ALLOWED_MEDIA_TYPES.has(att.contentType)
            ? att.contentType
            : "application/octet-stream"
        ) as NonNullable<HubToolResult["attachments"]>[number]["mediaType"];
        saved.push(
          await store.save(userId, newId("toolCall"), {
            bytes,
            mediaType,
            name,
          }),
        );
      } catch {
        // Keep the email if one attachment fails.
      }
    }
    return { attachments: saved.length > 0 ? saved : undefined, names };
  };
  const attachmentName = (att: AgentMailAttachment) =>
    att.filename ?? "attachment";

  const inFlight = new Set<string>();
  const receive = async (
    userId: UserId,
    inbox: InboxRow,
    message: AgentMailMessage,
  ): Promise<void> => {
    const parsed = parseMailbox(message.from);
    if (
      !parsed ||
      parsed.address === inbox.address.toLowerCase() ||
      autoSubmitted(message)
    )
      return;
    const claim = `${inbox.inbox_id}\0${message.messageId}`;
    if (
      inFlight.has(claim) ||
      qSeen.get(inbox.inbox_id, message.messageId) !== null
    )
      return;
    inFlight.add(claim);
    try {
      if (!wake) {
        logger.warn(
          "an AgentMail message arrived before the agent loop was ready",
        );
        return;
      }
      const verified =
        qVerifiedAddr.get(userId, parsed.address) !== null &&
        authenticatedSender(message.authentication, parsed.address);
      const accountRow = account(userId);
      if (!accountRow) return;
      const found = keyFor(userId, accountRow, "agentmail", {
        id: inbox.bot_id as BotId,
        userId,
      });
      if ("error" in found) return;
      const { attachments, names } = await runWithSecret(
        logger,
        found.value,
        () =>
          downloadAttachments(
            userId,
            found.value,
            inbox.inbox_id,
            message.messageId,
            message.attachments,
          ),
      );
      const subject = subjectOrDefault(message.subject);
      const text = formatMailPrompt({
        from: parsed,
        to: (message.to ?? []).map((o) => cleanOneLine(o, 320)).join(", "),
        subject,
        date: cleanOneLine(message.timestamp, 100),
        messageId: message.messageId,
        body: stripInvisible(emailBodyText(message)).trim().slice(0, maxText),
        verified,
        names,
      });
      const email = buildMessageEmailView(
        parsed,
        subject,
        verified,
        message.authentication,
      );
      const conversationId = saveThread(
        userId,
        inbox,
        message.threadId,
        verified,
        topicTitleFor(subject),
      );
      const taintSources: TrustSource[] = [
        ...(!verified ? (["email"] as const) : []),
        ...((attachments?.length ?? 0) > 0 ? (["file"] as const) : []),
      ];
      const context: EmailRunContext = compactObj({
        inboxId: inbox.inbox_id,
        messageId: message.messageId,
        from: parsed.address,
        verified,
        tainted: taintSources.length > 0,
        taintSources,
        emailView: email,
        attachments:
          attachments && attachments.length > 0 ? attachments : undefined,
      });
      qInsertMessage.run(
        inbox.inbox_id,
        message.messageId,
        message.threadId,
        userId,
        parsed.address,
        parsed.display ?? null,
        subject.slice(0, 300),
        now(),
        verified ? 1 : 0,
      );
      try {
        await wake(
          userId,
          { conversationId: conversationId as never, text },
          { email: context },
        );
      } catch (error) {
        if (error instanceof RpcError && error.code === ErrorCode.Conflict) {
          storeMessageWithoutRun(
            { storage, stream, now },
            userId,
            conversationId,
            text,
            email,
            attachments,
          );
        } else {
          logger.warn("an AgentMail message could not wake its bot", {
            inboxId: inbox.inbox_id,
            error: error instanceof Error ? error.name : "unknown",
          });
          return;
        }
      }
      const doneAt = now();
      qMarkSeen.run(inbox.inbox_id, message.messageId, inbox.user_id, doneAt);
      qUpdateInboxSeen.run(
        Math.max(
          inbox.last_seen_at ?? 0,
          Date.parse(message.timestamp) || doneAt,
        ),
        doneAt,
        inbox.bot_id,
        userId,
      );
    } finally {
      inFlight.delete(claim);
    }
  };

  const catchUp = async (userId: UserId, inbox: InboxRow): Promise<void> => {
    const accountRow = account(userId);
    if (!accountRow) return;
    const found = keyFor(userId, accountRow, "agentmail");
    if ("error" in found) return;
    try {
      await runWithSecret(logger, found.value, async () => {
        let pageToken: string | undefined;
        let last = inbox.last_seen_at;
        for (let page = 0; page < MAX_CATCH_UP_PAGES; page += 1) {
          const listed = await api.listMessages(
            found.value,
            inbox.inbox_id,
            compactObj({
              after:
                inbox.last_seen_at !== null
                  ? new Date(inbox.last_seen_at - 1).toISOString()
                  : undefined,
              pageToken,
            }),
          );
          for (const item of listed.messages) {
            if (qSeen.get(inbox.inbox_id, item.messageId) !== null) continue;
            const full =
              item.text !== undefined || item.html !== undefined
                ? item
                : await api.getMessage(
                    found.value,
                    inbox.inbox_id,
                    item.messageId,
                  );
            await receive(userId, inbox, full);
            last = Math.max(last ?? 0, Date.parse(full.timestamp) || 0);
          }
          pageToken = listed.nextPageToken;
          if (!pageToken || listed.messages.length === 0) break;
        }
        if (last !== null && last !== inbox.last_seen_at) {
          qUpdateInboxSeen.run(last, now(), inbox.bot_id, userId);
        }
      });
    } catch (error) {
      qUpdateInboxError.run(
        apiFailure(error).slice(0, 300),
        now(),
        inbox.bot_id,
        inbox.user_id,
      );
      logger.warn("an AgentMail catch-up failed", {
        inboxId: inbox.inbox_id,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  };

  interface Listener {
    socket: AgentMailSocket;
    closed: boolean;
    attempts: number;
    release: () => void;
    timer?: ReturnType<typeof setTimeout> | undefined;
  }
  const listeners = new Map<UserId, Listener>();
  let stopped = false;

  const closeListener = (userId: UserId): void => {
    const listener = listeners.get(userId);
    listeners.delete(userId);
    if (!listener) return;
    listener.closed = true;
    if (listener.timer) {
      clearTimeout(listener.timer);
      listener.timer = undefined;
    }
    try {
      listener.socket.close();
    } catch {
      // Already closed.
    }
    listener.release();
  };

  const listen = (userId: UserId): void => {
    if (stopped) return;
    const accountRow = account(userId);
    if (!accountRow) return;
    const rows = visibleInboxes(accountRow);
    if (rows.length === 0) return;
    const found = keyFor(userId, accountRow, "agentmail");
    if ("error" in found) {
      qUpdateAccountError.run(found.error, now(), userId);
      return;
    }
    let url: string;
    try {
      url = agentMailSocketUrl(
        found.value,
        compactObj({
          wsBase: options.wsBase,
          allowPrivate: options.allowPrivate ? true : undefined,
        }),
      );
    } catch {
      return;
    }
    const release = makeIdempotentRelease(logger.addSecret(found.value));
    let socket: AgentMailSocket;
    try {
      socket = sockets(url);
    } catch {
      release();
      return;
    }
    const listener: Listener = { socket, closed: false, attempts: 0, release };
    listeners.set(userId, listener);

    socket.addEventListener("open", () => {
      listener.attempts = 0;
      try {
        socket.send(
          JSON.stringify({
            type: "subscribe",
            event_types: ["message.received"],
            inbox_ids: rows.map((r) => r.inbox_id),
          }),
        );
      } catch {
        // Close handler triggers reconnect.
      }
      for (const row of rows) void catchUp(userId, row);
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      const matched = wsEventSchema.safeParse(parsed);
      if (!matched.success || matched.data.event_type !== "message.received")
        return;
      const row = qInboxById.get(matched.data.message.inbox_id);
      if (!row || row.user_id !== userId) return;
      void runWithSecret(logger, found.value, async () => {
        try {
          await receive(
            userId,
            row,
            await api.getMessage(
              found.value,
              row.inbox_id,
              matched.data.message.message_id,
            ),
          );
        } catch (error) {
          logger.warn("an AgentMail event could not be read", {
            inboxId: row.inbox_id,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      });
    });
    socket.addEventListener("close", () => {
      release();
      if (listener.closed || stopped || listener.timer) return;
      const delay = Math.min(
        maxMs,
        baseMs * 2 ** Math.min(listener.attempts++, 10),
      );
      listener.timer = setTimeout(
        () => {
          listener.timer = undefined;
          if (!stopped && !listener.closed) listen(userId);
        },
        delay + Math.floor(random() * delay * 0.2),
      );
    });
    socket.addEventListener("error", () => {
      logger.warn("an AgentMail WebSocket errored", { userId });
    });
  };

  function reconcile(userId: UserId): void {
    closeListener(userId);
    if (!stopped && account(userId) && inboxes(userId).length > 0)
      listen(userId);
  }

  const recipientForReply = (
    userId: UserId,
    botId: BotId,
    messageId: string,
  ) => {
    const row = inboxByBot(userId, botId);
    const found = row ? qMail.get(row.inbox_id, messageId) : null;
    return found
      ? { address: found.from_address, subject: found.subject }
      : null;
  };

  const sendEmail = async (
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
    const accountRow = account(ctx.userId);
    if (!accountRow)
      return toolError(
        "no_connector",
        "email: connect AgentMail in this bot's settings",
      );
    const found = keyFor(ctx.userId, accountRow, "send_email", bot);
    if ("error" in found)
      return toolError("no_connector", `email: ${found.error}`);
    const replyId =
      typeof args.reply_to_message_id === "string"
        ? args.reply_to_message_id
        : undefined;
    let to: string;
    let subject: string;
    if (replyId !== undefined) {
      const recipient = recipientForReply(ctx.userId, bot.id, replyId);
      if (!recipient)
        return toolError(
          "not_found",
          "email: no message in this bot's inbox by that id",
        );
      to = recipient.address;
      subject = recipient.subject;
    } else {
      const parsed = parseMailbox(String(args.to));
      if (!parsed)
        return toolError("invalid_input", "email: check the address");
      to = parsed.address;
      subject = cleanOneLine(String(args.subject), 500);
    }
    if (to === row.address.toLowerCase())
      return toolError(
        "invalid_input",
        "email: a bot can't mail its own address",
      );
    const reserved = reserveSend(row, now());
    if (reserved === null) {
      return toolError(
        "rate_limited",
        `email: this bot has sent its ${cap} emails for today; AgentMail's free plan allows 100 a day, so try again tomorrow`,
      );
    }
    const loaded = await loadOutboundAttachments(
      options.attachments,
      ctx.userId,
      Array.isArray(args.attachment_ids)
        ? args.attachment_ids.filter(
            (id): id is string => typeof id === "string",
          )
        : undefined,
      MAX_OUTBOUND_ATTACHMENT_BYTES,
    );
    if ("error" in loaded) {
      refundSend(row, reserved);
      return toolError("invalid_input", `email: ${loaded.error}`);
    }
    const attachments =
      loaded.files.length > 0
        ? loaded.files.map((f) => ({
            filename: f.filename,
            contentType: f.contentType,
            content: Buffer.from(f.bytes).toString("base64"),
          }))
        : undefined;
    try {
      await runWithSecret(logger, found.value, async () => {
        if (replyId !== undefined) {
          // Reply strictly to the approved From address, never Reply-To/CC/reply-all.
          await api.reply(
            found.value,
            row.inbox_id,
            replyId,
            compactObj({
              to,
              text: String(args.body),
              headers: { "Auto-Submitted": "auto-replied" },
              attachments,
            }),
          );
        } else {
          await api.send(
            found.value,
            row.inbox_id,
            compactObj({
              to,
              subject: subject || "(no subject)",
              text: String(args.body),
              headers: { "Auto-Submitted": "auto-generated" },
              attachments,
            }),
          );
        }
        const at = now();
        db.query(
          "UPDATE agentmail_accounts SET last_used_at = ?, updated_at = ? WHERE user_id = ?",
        ).run(at, at, ctx.userId);
      });
    } catch (error) {
      refundSend(row, reserved, error);
      const kind =
        error instanceof AgentMailApiError ? error.kind : "unreachable";
      return toolError(
        kind === "auth" || kind === "permission"
          ? "auth_failed"
          : kind === "quota"
            ? "rate_limited"
            : kind === "not_found"
              ? "not_found"
              : "unreachable",
        `email: ${apiFailure(error)}`,
      );
    }
    return {
      status: "ok",
      output:
        replyId !== undefined ? `Replied to ${to}.` : `Sent an email to ${to}.`,
      truncated: false,
    };
  };

  const tool: HubTool = {
    def: defineTool({
      name: "send_email",
      description:
        "Send a plain-text email from this bot's own address. Passing reply_to_message_id replies in that mail's thread. Mail to the owner's own verified address sends directly; anything else asks the owner first. Attachments are ids of files already in this chat (at most 5).",
      params: z.object({
        to: z.string().trim().min(3).max(320),
        subject: z.string().trim().min(1).max(500),
        body: z.string().min(1).max(MAX_MAIL_TEXT),
        reply_to_message_id: z.string().trim().min(1).max(300).optional(),
        attachment_ids: z.array(z.string().min(1).max(200)).max(5).optional(),
      }),
      targetable: false,
      risk: "write",
      egress: true,
    }),
    source: "email",
    offeredTo: (userId, bot) =>
      bot !== undefined &&
      bot.userId === userId &&
      (inboxByBot(userId, bot.id as BotId) !== null ||
        (options.purelymail?.hasInbox(userId, bot.id as BotId) ?? false)),
    riskFor: (args, ctx) => {
      const replyId =
        typeof args.reply_to_message_id === "string"
          ? args.reply_to_message_id
          : undefined;
      const addr =
        replyId !== undefined
          ? (
              recipientForReply(ctx.userId, ctx.bot.id as BotId, replyId) ??
              options.purelymail?.recipientForReply(
                ctx.userId,
                ctx.bot.id as BotId,
                replyId,
              )
            )?.address
          : typeof args.to === "string"
            ? parseMailbox(args.to)?.address
            : undefined;
      return addr !== undefined && qVerifiedAddr.get(ctx.userId, addr) !== null
        ? "read"
        : "write";
    },
    summarize: (args) =>
      typeof args.reply_to_message_id === "string"
        ? `Reply by email (message ${String(args.reply_to_message_id)})`
        : `Send an email to ${cleanOneLine(String(args.to), 320)}: ${cleanOneLine(String(args.subject), 200)}`,
    run: (args, ctx) =>
      options.purelymail?.hasInbox(ctx.userId, ctx.bot.id as BotId)
        ? options.purelymail.sendEmailTool(ctx, args)
        : sendEmail(ctx, args),
  };

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "agentmail.status": (conn) => ({ status: status(conn.identity.userId) }),
    "agentmail.connect": async (conn, p) => ({
      status: await connect(conn.identity.userId, p.apiKey),
    }),
    "agentmail.disconnect": async (conn) => ({
      removed: await disconnect(conn.identity.userId),
    }),
    "agentmail.inbox.create": async (conn, p) => ({
      inbox: await createInbox(conn.identity.userId, p.botId, p.name),
    }),
    "agentmail.inbox.remove": async (conn, p) => ({
      removed: await removeInbox(conn.identity.userId, p.botId),
    }),
    "agentmail.inbox.get": (conn, p) => {
      const row = inboxByBot(conn.identity.userId, p.botId);
      return {
        inbox: row
          ? viewOfInbox(row)
          : (options.purelymail?.inboxFor(conn.identity.userId, p.botId) ??
            null),
      };
    },
    "agentmail.inbox.attach": async (conn, p) => ({
      inbox: await attachInbox(conn.identity.userId, p.botId, p.address),
    }),
    "agentmail.inbox.available": async (conn) => ({
      addresses: await availableInboxes(conn.identity.userId),
    }),
    "agentmail.address.add": async (conn, p) => ({
      address: await addAddress(conn.identity.userId, p.address),
    }),
    "agentmail.address.verify": (conn, p) => ({
      address: verifyAddress(conn.identity.userId, p.id, p.code),
    }),
    "agentmail.address.remove": (conn, p) => ({
      removed:
        db
          .query(
            "DELETE FROM agentmail_owner_addresses WHERE user_id = ? AND id = ?",
          )
          .run(conn.identity.userId, p.id).changes > 0,
    }),
  };

  return {
    start() {
      stopped = false;
      for (const row of qAllAccounts.all()) reconcile(row.user_id as UserId);
    },
    close() {
      stopped = true;
      for (const userId of [...listeners.keys()]) closeListener(userId);
    },
    status,
    connect,
    disconnect,
    createInbox,
    attachInbox,
    availableInboxes,
    removeInbox,
    inboxFor: (userId, botId) => {
      const row = inboxByBot(userId, botId);
      return row
        ? viewOfInbox(row)
        : (options.purelymail?.inboxFor(userId, botId) ?? null);
    },
    tools: [tool],
    handler: { client: { methods } } as {
      client: PeerHandler<typeof ClientToHub, ClientConnection>;
    },
  };
}
