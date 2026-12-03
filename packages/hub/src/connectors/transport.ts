/**
 * CN-04a: the mailbox transport behind the email tools.
 *
 * `imapflow` speaks IMAP, `nodemailer` sends over SMTP and `postal-mime` turns a raw message
 * into text and attachments. Each was chosen because it is maintained, widely used and
 * small on dependencies: imapflow brings its own IMAP parser, nodemailer has no runtime
 * dependency, postal-mime is one package. They run under Bun as ordinary Node libraries.
 *
 * What this module guarantees to the rest of the Hub:
 * - TLS only, with certificate checks on: IMAP 993 is implicit TLS, SMTP 465 implicit TLS
 *   or 587 STARTTLS. There is no plaintext option (`settings.ts` has no representation for
 *   one), so a downgrade is impossible rather than merely discouraged.
 * - A password is used once per connection and never formatted into an error: every
 *   failure becomes one of four fixed sentences.
 * - A message is read up to a byte cap; a message too big for it says so in `truncated`.
 * - HTML never leaves as HTML: a body with only `text/html` is converted to markdown text.
 */

import { randomUUID } from "node:crypto";
import { ImapFlow } from "imapflow";
import { createTransport, type Transporter } from "nodemailer";
import PostalMime from "postal-mime";
import { egressPolicy } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { stripInvisible } from "../tools/types.ts";
import { htmlToMarkdown } from "../tools/web/html.ts";
import type { EmailSettings } from "./settings.ts";

/** Largest message the Hub reads whole; a bigger one is cut and marked `truncated`. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
/** Bytes of a message fetched for a search result's snippet. */
const SNIPPET_BYTES = 8192;
/** Most search results one call asks for. */
export const MAX_SEARCH_RESULTS = 25;

export type EmailTransportErrorKind =
  | "auth"
  | "unreachable"
  | "tls"
  | "not_found"
  | "invalid"
  | "failed";

/** A failure with a fixed sentence; the underlying error is never exposed or logged. */
export class EmailTransportError extends Error {
  constructor(
    readonly kind: EmailTransportErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "EmailTransportError";
  }
}

export interface EmailSummary {
  /** The IMAP UID in INBOX, as the number `email_read` takes. */
  id: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
}

export interface EmailAttachmentInfo {
  /** 1-based, as `email_read`'s `attachment` takes it. */
  index: number;
  name: string;
  mediaType: string;
  size: number;
}

export interface EmailMessage {
  id: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  text: string;
  attachments: EmailAttachmentInfo[];
  truncated: boolean;
}

export interface MailToSend {
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
}

export type MarkAction = "read" | "unread" | "archive" | "move";

export interface EmailTransport {
  /** Logs in to IMAP and SMTP, without sending. */
  verify(): Promise<void>;
  search(query: string, limit: number): Promise<EmailSummary[]>;
  read(id: string): Promise<EmailMessage>;
  attachment(
    id: string,
    index: number,
  ): Promise<{ bytes: Uint8Array; mediaType: string; name: string }>;
  send(mail: MailToSend): Promise<void>;
  appendDraft(mail: MailToSend): Promise<void>;
  mark(id: string, action: MarkAction, folder?: string): Promise<void>;
  close(): Promise<void>;
}

export type EmailTransportFactory = (
  settings: EmailSettings,
  password: string,
) => EmailTransport;

function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; authenticationFailed?: unknown };
  return (
    e.authenticationFailed === true ||
    e.code === "EAUTH" ||
    e.code === "EMISSINGCREDENTIALS"
  );
}

function failure(error: unknown): EmailTransportError {
  if (error instanceof EmailTransportError) return error;
  if (isAuthError(error)) {
    return new EmailTransportError(
      "auth",
      "The mail server refused the app password. Check that it is an app password, not your normal password.",
    );
  }
  return new EmailTransportError(
    "unreachable",
    "The mail server could not be reached. Check the connection or the server settings.",
  );
}

function headerSafe(value: string): boolean {
  return !/[\r\n]/.test(value);
}

function addressText(
  address:
    | { name?: string | undefined; address?: string | undefined }
    | undefined,
): string {
  if (!address) return "";
  const name = stripInvisible(address.name ?? "").trim();
  const email = address.address ?? "";
  if (name !== "" && email !== "") return `${name} <${email}>`;
  return email || name;
}

export function emailBodyText(message: {
  text?: string | undefined;
  html?: string | undefined;
}): string {
  if (message.text !== undefined && message.text.trim() !== "") {
    return message.text;
  }
  if (message.html !== undefined) {
    return htmlToMarkdown(message.html, "").markdown;
  }
  return "";
}

function snippetOf(text: string): string {
  const oneLine = stripInvisible(text).replace(/\s+/g, " ").trim();
  return oneLine.length > 180 ? `${oneLine.slice(0, 180)}…` : oneLine;
}

/** A raw MIME message for a draft. Headers are checked so a newline can't add one. */
function buildRawMail(settings: EmailSettings, mail: MailToSend): string {
  for (const value of [mail.to, mail.subject]) {
    if (!headerSafe(value)) {
      throw new EmailTransportError(
        "invalid",
        "a subject or address can't contain a line break",
      );
    }
  }
  const body = Buffer.from(mail.text, "utf8").toString("base64");
  const wrapped = body.match(/.{1,76}/g)?.join("\r\n") ?? "";
  const headers = [
    `From: ${settings.username}`,
    `To: ${mail.to}`,
    `Subject: ${mail.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@bokybot.local>`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    ...(mail.inReplyTo ? [`In-Reply-To: ${mail.inReplyTo}`] : []),
    ...(mail.references ? [`References: ${mail.references}`] : []),
  ];
  return `${headers.join("\r\n")}\r\n\r\n${wrapped}\r\n`;
}

async function contentBytes(
  content: ArrayBuffer | Uint8Array | string,
  encoding: "base64" | "utf8" | undefined,
): Promise<Uint8Array> {
  if (typeof content === "string") {
    return encoding === "base64"
      ? new Uint8Array(Buffer.from(content, "base64"))
      : new Uint8Array(Buffer.from(content, "utf8"));
  }
  return content instanceof Uint8Array
    ? new Uint8Array(content)
    : new Uint8Array(content);
}

function attachmentSize(
  content: ArrayBuffer | Uint8Array | string,
  encoding: "base64" | "utf8" | undefined,
): number {
  if (typeof content === "string") {
    return encoding === "base64"
      ? Math.floor((content.length * 3) / 4)
      : Buffer.byteLength(content, "utf8");
  }
  return content.byteLength;
}

/**
 * Sol's review of #494: resolve the mail host now, refuse it unless every address is
 * public, and connect to that exact address (TLS still checks the name). Connecting by
 * name would let the library resolve again, so a host that was public when checked could
 * answer with a private address at connect time (DNS rebinding).
 */
export async function pinnedMailAddress(
  host: string,
  lookup: Lookup = defaultLookup,
): Promise<string> {
  let addresses: string[] | null;
  try {
    addresses = await resolveHost(host, lookup);
  } catch {
    addresses = null;
  }
  const first = addresses?.[0];
  if (
    !addresses ||
    first === undefined ||
    egressPolicy().check(addresses) !== "ok"
  )
    throw new EmailTransportError(
      "unreachable",
      "The mail server could not be reached. Check the connection or the server settings.",
    );
  return first;
}

export function createImapTransport(
  settings: EmailSettings,
  password: string,
  lookup: Lookup = defaultLookup,
): EmailTransport {
  let client: ImapFlow | null = null;
  let smtp: Transporter | null = null;

  const connection = async (): Promise<ImapFlow> => {
    if (client) return client;
    const address = await pinnedMailAddress(settings.imap.host, lookup);
    const next = new ImapFlow({
      host: address,
      port: settings.imap.port,
      secure: true,
      auth: { user: settings.username, pass: password },
      tls: { rejectUnauthorized: true, servername: settings.imap.host },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 12_000,
      greetingTimeout: 12_000,
      socketTimeout: 30_000,
    });
    try {
      await next.connect();
    } catch (error) {
      try {
        await next.logout();
      } catch {
        // The connection never came up; there is nothing to close.
      }
      throw failure(error);
    }
    client = next;
    return next;
  };

  const smtpTransport = async (): Promise<Transporter> => {
    if (smtp) return smtp;
    const address = await pinnedMailAddress(settings.smtp.host, lookup);
    smtp = createTransport({
      host: address,
      port: settings.smtp.port,
      secure: settings.smtp.security === "ssl",
      requireTLS: settings.smtp.security === "starttls",
      auth: { user: settings.username, pass: password },
      tls: { rejectUnauthorized: true, servername: settings.smtp.host },
      connectionTimeout: 12_000,
      greetingTimeout: 12_000,
      socketTimeout: 25_000,
    });
    return smtp;
  };

  const openInbox = async (): Promise<ImapFlow> => {
    const imap = await connection();
    try {
      await imap.mailboxOpen("INBOX");
    } catch (error) {
      throw failure(error);
    }
    return imap;
  };

  const specialMailbox = async (
    specialUse: string,
    fallbackName: string,
  ): Promise<string | null> => {
    const imap = await connection();
    let list: Awaited<ReturnType<ImapFlow["list"]>>;
    try {
      list = await imap.list();
    } catch {
      return fallbackName;
    }
    const found =
      list.find((box) => box.specialUse === specialUse) ??
      list.find((box) => box.name.toLowerCase() === fallbackName.toLowerCase());
    return found?.path ?? null;
  };

  const uid = (id: string): string => {
    if (!/^[0-9]{1,12}$/.test(id)) {
      throw new EmailTransportError("invalid", "that isn't a message id");
    }
    return id;
  };

  return {
    async verify() {
      const imap = await connection();
      try {
        await imap.mailboxOpen("INBOX");
      } catch (error) {
        throw failure(error);
      }
      try {
        await (await smtpTransport()).verify();
      } catch (error) {
        throw failure(error);
      }
    },

    async search(query, limit) {
      const text = stripInvisible(query).replace(/\s+/g, " ").trim();
      if (text === "") {
        throw new EmailTransportError(
          "invalid",
          "give me something to search for",
        );
      }
      const imap = await openInbox();
      let found: number[] | false | undefined;
      try {
        found = await imap.search(settings.gmail ? { gmraw: text } : { text }, {
          uid: true,
        });
      } catch (error) {
        throw failure(error);
      }
      if (!found || found.length === 0) return [];
      const uids = found.slice(-Math.min(limit, MAX_SEARCH_RESULTS)).reverse();
      const out: EmailSummary[] = [];
      try {
        for await (const message of imap.fetch(
          uids,
          {
            uid: true,
            envelope: true,
            flags: true,
            source: { maxLength: SNIPPET_BYTES },
          },
          { uid: true },
        )) {
          let snippet = "";
          if (message.source) {
            try {
              const parsed = await PostalMime.parse(message.source);
              snippet = snippetOf(emailBodyText(parsed));
            } catch {
              // A truncated multipart source is not always parseable; the summary still is.
            }
          }
          out.push({
            id: String(message.uid),
            from:
              addressText(message.envelope?.from?.[0]) || "(unknown sender)",
            subject: stripInvisible(
              message.envelope?.subject ?? "(no subject)",
            ),
            date:
              message.envelope?.date instanceof Date
                ? message.envelope.date.toISOString()
                : String(message.envelope?.date ?? ""),
            snippet,
            unread: !(message.flags?.has("\\Seen") ?? false),
          });
        }
      } catch (error) {
        throw failure(error);
      }
      return out;
    },

    async read(id) {
      const imap = await openInbox();
      let message: Awaited<ReturnType<ImapFlow["fetchOne"]>>;
      try {
        message = await imap.fetchOne(
          uid(id),
          {
            uid: true,
            envelope: true,
            flags: true,
            size: true,
            source: { maxLength: MAX_MESSAGE_BYTES },
          },
          { uid: true },
        );
      } catch (error) {
        throw failure(error);
      }
      if (message === false || !message.source) {
        throw new EmailTransportError("not_found", "no message by that id");
      }
      let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
      try {
        parsed = await PostalMime.parse(message.source);
      } catch {
        throw new EmailTransportError(
          "failed",
          "that message couldn't be read (it may not be an email)",
        );
      }
      const attachments: EmailAttachmentInfo[] = parsed.attachments.map(
        (part, index) => ({
          index: index + 1,
          name: stripInvisible(part.filename ?? `attachment ${index + 1}`),
          mediaType: part.mimeType || "application/octet-stream",
          size: attachmentSize(part.content, part.encoding),
        }),
      );
      const to = (parsed.to ?? []).map(addressText).join(", ");
      const cc = (parsed.cc ?? []).map(addressText).join(", ");
      return {
        id,
        from: addressText(parsed.from) || "(unknown sender)",
        to,
        ...(cc !== "" ? { cc } : {}),
        subject: stripInvisible(parsed.subject ?? "(no subject)"),
        date: parsed.date ?? "",
        ...(parsed.messageId !== undefined
          ? { messageId: parsed.messageId }
          : {}),
        ...(parsed.inReplyTo !== undefined
          ? { inReplyTo: parsed.inReplyTo }
          : {}),
        ...(parsed.references !== undefined
          ? { references: parsed.references }
          : {}),
        text: emailBodyText(parsed),
        attachments,
        truncated: (message.size ?? 0) > MAX_MESSAGE_BYTES,
      };
    },

    async attachment(id, index) {
      const imap = await openInbox();
      let message: Awaited<ReturnType<ImapFlow["fetchOne"]>>;
      try {
        message = await imap.fetchOne(
          uid(id),
          { uid: true, source: { maxLength: MAX_MESSAGE_BYTES } },
          { uid: true },
        );
      } catch (error) {
        throw failure(error);
      }
      if (message === false || !message.source) {
        throw new EmailTransportError("not_found", "no message by that id");
      }
      let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
      try {
        parsed = await PostalMime.parse(message.source);
      } catch {
        throw new EmailTransportError(
          "failed",
          "that message couldn't be read",
        );
      }
      const part = parsed.attachments[index - 1];
      if (!part) {
        throw new EmailTransportError(
          "not_found",
          "no attachment by that number",
        );
      }
      return {
        bytes: await contentBytes(part.content, part.encoding),
        mediaType: part.mimeType || "application/octet-stream",
        name: part.filename ?? `attachment-${index}`,
      };
    },

    async send(mail) {
      if (!headerSafe(mail.to) || !headerSafe(mail.subject)) {
        throw new EmailTransportError(
          "invalid",
          "an address or subject can't contain a line break",
        );
      }
      try {
        await (await smtpTransport()).sendMail({
          from: settings.username,
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
          ...(mail.references ? { references: mail.references } : {}),
        });
      } catch (error) {
        throw failure(error);
      }
    },

    async appendDraft(mail) {
      const drafts = await specialMailbox("\\Drafts", "Drafts");
      if (!drafts) {
        throw new EmailTransportError(
          "failed",
          "this mailbox has no Drafts folder",
        );
      }
      const raw = buildRawMail(settings, mail);
      try {
        const imap = await connection();
        const appended = await imap.append(drafts, raw, ["\\Draft"]);
        if (!appended) {
          throw new EmailTransportError(
            "failed",
            "the draft couldn't be saved",
          );
        }
      } catch (error) {
        throw failure(error);
      }
    },

    async mark(id, action, folder) {
      const messageId = uid(id);
      if (action === "read" || action === "unread") {
        const imap = await openInbox();
        try {
          if (action === "read") {
            await imap.messageFlagsAdd(messageId, ["\\Seen"], { uid: true });
          } else {
            await imap.messageFlagsRemove(messageId, ["\\Seen"], { uid: true });
          }
        } catch (error) {
          throw failure(error);
        }
        return;
      }
      const target =
        action === "archive"
          ? await specialMailbox("\\Archive", "Archive")
          : (folder ?? "").trim();
      if (!target) {
        throw new EmailTransportError(
          "invalid",
          action === "archive"
            ? "this mailbox has no Archive folder"
            : "name the folder to move the message to",
        );
      }
      const imap = await openInbox();
      if (action === "move") {
        try {
          const list = await imap.list();
          if (!list.some((box) => box.path === target)) {
            throw new EmailTransportError(
              "not_found",
              "no folder by that name",
            );
          }
        } catch (error) {
          throw failure(error);
        }
      }
      try {
        await imap.messageMove(messageId, target, { uid: true });
      } catch (error) {
        throw failure(error);
      }
    },

    async close() {
      const current = client;
      client = null;
      if (current) {
        try {
          await current.logout();
        } catch {
          // The server may have dropped the connection already.
        }
      }
      const transport = smtp;
      smtp = null;
      transport?.close();
    },
  };
}

/** The default factory; tests replace it with a fake that never touches a socket. */
export const imapTransportFactory: EmailTransportFactory = (settings, pass) =>
  createImapTransport(settings, pass);
