/**
 * CN-04a: TLS-only IMAP/SMTP mailbox transport (`imapflow`, `nodemailer`, `postal-mime`).
 * DNS-pinned via `pinnedMailAddress`, credentials never leak into errors, HTML converted to markdown.
 */
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { ImapFlow } from "imapflow";
import type { Transporter } from "nodemailer";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import { stripInvisible } from "../tools/types.ts";
import type { EmailSettings } from "./settings.ts";
import {
  emailBodyText,
  isAuthLikeError,
  mimeContentBytes,
  mimeContentSize,
  RE_CRLF,
  RE_DIGITS_12,
  RE_WHITESPACE_G,
  resolveChecked,
} from "./shared.ts";

export { emailBodyText };

export const MAX_MESSAGE_BYTES = 1024 * 1024;
const SNIPPET_BYTES = 8192;
export const MAX_SEARCH_RESULTS = 25;
const RE_WRAP_76 = /.{1,76}/g;

export type EmailTransportErrorKind =
  | "auth"
  | "unreachable"
  | "tls"
  | "not_found"
  | "invalid"
  | "failed";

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
  id: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
}

export interface EmailAttachmentInfo {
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

const UNREACHABLE_MSG =
  "The mail server could not be reached. Check the connection or the server settings.";

function failure(error: unknown): EmailTransportError {
  if (error instanceof EmailTransportError) return error;
  if (isAuthLikeError(error)) {
    return new EmailTransportError(
      "auth",
      "The mail server refused the app password. Check that it is an app password, not your normal password.",
    );
  }
  return new EmailTransportError("unreachable", UNREACHABLE_MSG);
}

function addressText(
  address:
    | { name?: string | undefined; address?: string | undefined }
    | undefined,
): string {
  if (!address) return "";
  const name = stripInvisible(address.name ?? "").trim();
  const email = address.address ?? "";
  return name && email ? `${name} <${email}>` : email || name;
}

function snippetOf(text: string): string {
  const oneLine = stripInvisible(text).replace(RE_WHITESPACE_G, " ").trim();
  return oneLine.length > 180 ? `${oneLine.slice(0, 180)}…` : oneLine;
}

function buildRawMail(settings: EmailSettings, mail: MailToSend): string {
  if (RE_CRLF.test(mail.to) || RE_CRLF.test(mail.subject)) {
    throw new EmailTransportError(
      "invalid",
      "a subject or address can't contain a line break",
    );
  }
  const wrapped =
    Buffer.from(mail.text, "utf8")
      .toString("base64")
      .match(RE_WRAP_76)
      ?.join("\r\n") ?? "";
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

/** Resolves `host` and pins the connection to its first public IP to prevent DNS rebinding. */
export async function pinnedMailAddress(
  host: string,
  lookup: Lookup = defaultLookup,
): Promise<string> {
  const resolved = await resolveChecked(host, lookup);
  const first = resolved.status === "ok" ? resolved.addresses[0] : undefined;
  if (!first) throw new EmailTransportError("unreachable", UNREACHABLE_MSG);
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
    const { ImapFlow: ImapFlowCtor } = await import("imapflow");
    const next = new ImapFlowCtor({
      host: address,
      port: settings.imap.port,
      secure: true,
      auth: { user: settings.username, pass: password },
      tls: {
        rejectUnauthorized: true,
        ...(isIP(settings.imap.host) === 0
          ? { servername: settings.imap.host }
          : {}),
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
      throw failure(error);
    }
    client = next;
    return next;
  };

  const smtpTransport = async (): Promise<Transporter> => {
    if (smtp) return smtp;
    const address = await pinnedMailAddress(settings.smtp.host, lookup);
    const { createTransport } = await import("nodemailer");
    smtp = createTransport({
      host: address,
      port: settings.smtp.port,
      secure: settings.smtp.security === "ssl",
      requireTLS: settings.smtp.security === "starttls",
      auth: { user: settings.username, pass: password },
      tls: {
        rejectUnauthorized: true,
        ...(isIP(settings.smtp.host) === 0
          ? { servername: settings.smtp.host }
          : {}),
      },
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
      return imap;
    } catch (error) {
      throw failure(error);
    }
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
    return (
      (
        list.find((b) => b.specialUse === specialUse) ??
        list.find((b) => b.name.toLowerCase() === fallbackName.toLowerCase())
      )?.path ?? null
    );
  };

  const uid = (id: string): string => {
    if (!RE_DIGITS_12.test(id)) {
      throw new EmailTransportError("invalid", "that isn't a message id");
    }
    return id;
  };

  const fetchParsed = async (id: string, withMeta: boolean) => {
    const imap = await openInbox();
    let message: Awaited<ReturnType<ImapFlow["fetchOne"]>>;
    try {
      message = await imap.fetchOne(
        uid(id),
        withMeta
          ? {
              uid: true,
              envelope: true,
              flags: true,
              size: true,
              source: { maxLength: MAX_MESSAGE_BYTES },
            }
          : { uid: true, source: { maxLength: MAX_MESSAGE_BYTES } },
        { uid: true },
      );
    } catch (error) {
      throw failure(error);
    }
    if (message === false || !message.source) {
      throw new EmailTransportError("not_found", "no message by that id");
    }
    try {
      const { default: PostalMimeParser } = await import("postal-mime");
      return {
        parsed: await PostalMimeParser.parse(message.source),
        size: message.size ?? 0,
      };
    } catch {
      throw new EmailTransportError(
        "failed",
        withMeta
          ? "that message couldn't be read (it may not be an email)"
          : "that message couldn't be read",
      );
    }
  };

  return {
    async verify() {
      await openInbox();
      try {
        await (await smtpTransport()).verify();
      } catch (error) {
        throw failure(error);
      }
    },

    async search(query, limit) {
      const text = stripInvisible(query).replace(RE_WHITESPACE_G, " ").trim();
      if (!text) {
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
              const { default: PostalMimeParser } = await import("postal-mime");
              snippet = snippetOf(
                emailBodyText(await PostalMimeParser.parse(message.source)),
              );
            } catch {
              // Truncated multipart source may be unparseable; keep summary.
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
      const { parsed, size } = await fetchParsed(id, true);
      const cc = (parsed.cc ?? []).map(addressText).join(", ");
      return {
        id,
        from: addressText(parsed.from) || "(unknown sender)",
        to: (parsed.to ?? []).map(addressText).join(", "),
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
        attachments: parsed.attachments.map((part, index) => ({
          index: index + 1,
          name: stripInvisible(part.filename ?? `attachment ${index + 1}`),
          mediaType: part.mimeType || "application/octet-stream",
          size: mimeContentSize(part.content, part.encoding),
        })),
        truncated: size > MAX_MESSAGE_BYTES,
      };
    },

    async attachment(id, index) {
      const { parsed } = await fetchParsed(id, false);
      const part = parsed.attachments[index - 1];
      if (!part) {
        throw new EmailTransportError(
          "not_found",
          "no attachment by that number",
        );
      }
      return {
        bytes: mimeContentBytes(part.content, part.encoding),
        mediaType: part.mimeType || "application/octet-stream",
        name: part.filename ?? `attachment-${index}`,
      };
    },

    async send(mail) {
      if (RE_CRLF.test(mail.to) || RE_CRLF.test(mail.subject)) {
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
        if (!(await (await connection()).append(drafts, raw, ["\\Draft"]))) {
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
      if (current) await current.logout().catch(() => {});
      const transport = smtp;
      smtp = null;
      transport?.close();
    },
  };
}

export const imapTransportFactory: EmailTransportFactory = (settings, pass) =>
  createImapTransport(settings, pass);
