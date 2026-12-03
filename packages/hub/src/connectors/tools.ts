/**
 * CN-04a: the Hub tools a bot uses for a connected mailbox and calendar.
 *
 * Everything here treats the far end as hostile input (INV-10, INV-15): mail and calendar
 * text is cleaned of controls and invisible characters, clipped, and the tool taints the
 * run (`source: "email"`/`"web"`), so the loop fences it and a later write asks. The app
 * password and the feed URL are never formatted into a result or an error, and every
 * string that leaves is passed through `scrubValues` as a second line of defence.
 *
 * Reads are `read` risk; sending, replying, drafting and moving mail are `write`, so they
 * ask by default like any write tool.
 */
import {
  AttachmentMediaType as AttachmentMediaSchema,
  type AttachmentMediaType,
  defineTool,
  LIMITS,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AttachmentStore } from "../attachments/store.ts";
import type { Logger } from "../log.ts";
import { scrubError, scrubValues } from "../secrets/redact.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import type { CalendarReader } from "./calendar.ts";
import type { Connectors } from "./service.ts";
import {
  type EmailTransport,
  EmailTransportError,
  type EmailTransportFactory,
  imapTransportFactory,
  MAX_SEARCH_RESULTS,
} from "./transport.ts";

const MAX_BODY = 20_000;
const MAX_QUERY = 500;
const DAY_MS = 24 * 60 * 60_000;

export interface ConnectorToolsOptions {
  connectors: Connectors;
  calendar: CalendarReader;
  logger: Logger;
  transport?: EmailTransportFactory;
  attachments?: Pick<AttachmentStore, "save">;
  now?: () => number;
}

const emailSearchDef = defineTool({
  name: "email_search",
  description:
    "Search the connected mailbox and return matching messages (id, sender, subject, date, snippet). On Gmail the query uses Gmail's own search syntax; elsewhere plain words match anywhere in the message. Runs on the Hub.",
  params: z.object({
    query: z.string().trim().min(1).max(MAX_QUERY),
    limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const emailReadDef = defineTool({
  name: "email_read",
  description:
    "Read one message by its id from email_search: cleaned plain text, main headers and the attachment list. HTML mail is converted to text, never shown as HTML. Set `attachment` to its 1-based number to attach that file to the chat.",
  params: z.object({
    id: z.string().regex(/^[0-9]{1,12}$/),
    attachment: z.number().int().min(1).max(50).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const emailSendDef = defineTool({
  name: "email_send",
  description:
    "Send a plain-text email from the connected account. Asks for approval first, like every write. The body is sent as text only.",
  params: z.object({
    to: z.string().trim().min(3).max(1_000),
    subject: z.string().trim().min(1).max(500),
    body: z.string().min(1).max(MAX_BODY),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const emailReplyDef = defineTool({
  name: "email_reply",
  description:
    "Reply to a message from email_search, threading it correctly (In-Reply-To/References). Asks for approval first.",
  params: z.object({
    id: z.string().regex(/^[0-9]{1,12}$/),
    body: z.string().min(1).max(MAX_BODY),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const emailDraftDef = defineTool({
  name: "email_draft",
  description:
    "Save a plain-text draft in the mailbox's Drafts folder, for a person to finish and send. Asks for approval first.",
  params: z.object({
    to: z.string().trim().min(3).max(1_000),
    subject: z.string().trim().min(1).max(500),
    body: z.string().min(1).max(MAX_BODY),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const emailMarkDef = defineTool({
  name: "email_mark",
  description:
    "Change a message: mark it read or unread, archive it, or move it to one of the mailbox's folders. Asks for approval first.",
  params: z.object({
    id: z.string().regex(/^[0-9]{1,12}$/),
    action: z.enum(["read", "unread", "archive", "move"]),
    folder: z.string().trim().min(1).max(200).optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const calendarEventsDef = defineTool({
  name: "calendar_events",
  description:
    "List events from the connected calendar feed, read-only, between two dates (default: now to seven days ahead). Recurring events are expanded. Calendar text is untrusted.",
  params: z.object({
    from: z.string().trim().max(40).optional(),
    to: z.string().trim().max(40).optional(),
    query: z.string().trim().max(200).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = stripInvisible(value);
  return text;
}

function failure(error: unknown): HubToolResult {
  if (error instanceof EmailTransportError) {
    if (error.kind === "not_found")
      return toolError("not_found", `email: ${error.message}`);
    if (error.kind === "invalid")
      return toolError("invalid_input", `email: ${error.message}`);
    if (error.kind === "auth")
      return toolError("auth_failed", `email: ${error.message}`);
    if (error.kind === "failed")
      return toolError("failed", `email: ${error.message}`);
    return toolError("unreachable", `email: ${error.message}`);
  }
  return toolError(
    "unreachable",
    "email: the mail server could not be reached",
  );
}

/** Scrubs a value from a result whose content came from outside the Hub. */
function scrubbed(
  logger: Logger,
  result: HubToolResult,
  ...secrets: string[]
): HubToolResult {
  const output = scrubValues(logger, result.output, ...secrets);
  return {
    ...result,
    output,
    ...(result.error
      ? { error: scrubError(logger, result.error, ...secrets) }
      : {}),
  };
}

function iso(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const text = value.trim();
  // A plain date is midnight UTC; otherwise parse a full ISO date-time.
  const parsed = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)
    ? Date.parse(`${text}T00:00:00.000Z`)
    : Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function connectorTools(options: ConnectorToolsOptions): HubTool[] {
  const { connectors, logger } = options;
  const now = options.now ?? Date.now;
  const factory = options.transport ?? imapTransportFactory;

  const withEmail = async (
    ctx: HubToolContext,
    run: (transport: EmailTransport, account: string) => Promise<HubToolResult>,
  ): Promise<HubToolResult> => {
    const found = connectors.emailFor(ctx.userId, {
      id: ctx.bot.id,
      userId: ctx.bot.userId,
    });
    if ("error" in found)
      return toolError("no_connector", `email: ${found.error}`);
    const transport = factory(found.settings, found.password);
    try {
      const result = await run(transport, found.connector.account);
      connectors.markUsed(ctx.userId, found.connector.id);
      return scrubbed(logger, result, found.password);
    } catch (error) {
      return scrubbed(logger, failure(error), found.password);
    } finally {
      await transport.close();
    }
  };

  const tools: HubTool[] = [
    {
      def: emailSearchDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      async run(args, ctx) {
        const query = String(args.query);
        const limit = typeof args.limit === "number" ? args.limit : 10;
        return withEmail(ctx, async (transport, account) => {
          const messages = await transport.search(query, limit);
          const text = JSON.stringify({
            account,
            count: messages.length,
            messages: messages.map((m) => ({
              id: m.id,
              from: clean(m.from),
              subject: clean(m.subject),
              date: m.date,
              snippet: clean(m.snippet),
              unread: m.unread,
            })),
          });
          return { status: "ok", ...clipOutput(text, LIMITS.toolOutput) };
        });
      },
    },
    {
      def: emailReadDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      async run(args, ctx) {
        const id = String(args.id);
        return withEmail(ctx, async (transport) => {
          const message = await transport.read(id);
          let saved: HubToolResult["attachments"];
          let note: string | undefined;
          if (typeof args.attachment === "number") {
            const part = message.attachments.find(
              (a) => a.index === args.attachment,
            );
            if (!part) {
              note = "There is no attachment with that number.";
            } else if (part.size === 0 || part.size > LIMITS.attachmentBytes) {
              note = "That attachment is too large to show in the chat.";
            } else if (!options.attachments || !ctx.callId) {
              note = "Attachments can't be saved from here.";
            } else {
              const media = AttachmentMediaSchema.safeParse(part.mediaType);
              if (!media.success) {
                note = `That attachment (${part.mediaType}) can't be shown in the chat.`;
              } else {
                try {
                  const file = await transport.attachment(id, part.index);
                  const attachment = await options.attachments.save(
                    ctx.userId,
                    ctx.callId,
                    {
                      bytes: file.bytes,
                      mediaType: media.data as AttachmentMediaType,
                      name: stripInvisible(file.name),
                    },
                  );
                  saved = [attachment];
                } catch {
                  note = "That attachment couldn't be saved.";
                }
              }
            }
          }
          const text = JSON.stringify({
            id: message.id,
            from: clean(message.from),
            to: clean(message.to),
            ...(message.cc !== undefined ? { cc: clean(message.cc) } : {}),
            subject: clean(message.subject),
            date: message.date,
            ...(message.messageId !== undefined
              ? { messageId: message.messageId }
              : {}),
            body: clean(message.text),
            attachments: message.attachments.map((a) => ({
              number: a.index,
              name: clean(a.name),
              type: a.mediaType,
              size: a.size,
            })),
            truncated: message.truncated,
            ...(note !== undefined ? { note } : {}),
          });
          return {
            status: "ok",
            ...clipOutput(text, LIMITS.toolOutput),
            ...(saved ? { attachments: saved } : {}),
          };
        });
      },
    },
    {
      def: emailSendDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      summarize: (args) =>
        `Send an email to ${String(args.to)}: ${String(args.subject)}`,
      async run(args, ctx) {
        return withEmail(ctx, async (transport) => {
          await transport.send({
            to: String(args.to),
            subject: String(args.subject),
            text: String(args.body),
          });
          return {
            status: "ok",
            output: `Sent an email to ${stripInvisible(String(args.to))}.`,
            truncated: false,
          };
        });
      },
    },
    {
      def: emailReplyDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      summarize: (args) => `Reply to message ${String(args.id)}`,
      async run(args, ctx) {
        return withEmail(ctx, async (transport) => {
          const original = await transport.read(String(args.id));
          const subject = /^re:/i.test(original.subject)
            ? original.subject
            : `Re: ${original.subject}`;
          const references =
            original.messageId === undefined
              ? original.references
              : original.references
                ? `${original.references} ${original.messageId}`
                : original.messageId;
          await transport.send({
            to: original.from,
            subject,
            text: String(args.body),
            ...(original.messageId !== undefined
              ? { inReplyTo: original.messageId }
              : {}),
            ...(references !== undefined ? { references } : {}),
          });
          return {
            status: "ok",
            output: `Replied to ${stripInvisible(original.from)}.`,
            truncated: false,
          };
        });
      },
    },
    {
      def: emailDraftDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      summarize: (args) =>
        `Save a draft to ${String(args.to)}: ${String(args.subject)}`,
      async run(args, ctx) {
        return withEmail(ctx, async (transport) => {
          await transport.appendDraft({
            to: String(args.to),
            subject: String(args.subject),
            text: String(args.body),
          });
          return {
            status: "ok",
            output: `Saved a draft to ${stripInvisible(String(args.to))}.`,
            truncated: false,
          };
        });
      },
    },
    {
      def: emailMarkDef,
      source: "email",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "email"),
      summarize: (args) =>
        `${String(args.action)} message ${String(args.id)}${args.folder ? ` (${String(args.folder)})` : ""}`,
      async run(args, ctx) {
        const id = String(args.id);
        const action = args.action as "read" | "unread" | "archive" | "move";
        const folder =
          typeof args.folder === "string" ? args.folder : undefined;
        return withEmail(ctx, async (transport) => {
          await transport.mark(id, action, folder);
          const text =
            action === "read"
              ? `Marked message ${id} as read.`
              : action === "unread"
                ? `Marked message ${id} as unread.`
                : action === "archive"
                  ? `Archived message ${id}.`
                  : `Moved message ${id} to ${stripInvisible(folder ?? "")}.`;
          return { status: "ok", output: text, truncated: false };
        });
      },
    },
    {
      def: calendarEventsDef,
      source: "web",
      offeredTo: (userId, bot) =>
        bot?.userId === userId && connectors.has(userId, "calendar"),
      async run(args, ctx): Promise<HubToolResult> {
        const found = connectors.calendarFor(ctx.userId, {
          id: ctx.bot.id,
          userId: ctx.bot.userId,
        });
        if ("error" in found) {
          return toolError("no_connector", `calendar: ${found.error}`);
        }
        const at = now();
        const from = iso(
          typeof args.from === "string" ? args.from : undefined,
          at,
        );
        const to = iso(
          typeof args.to === "string" ? args.to : undefined,
          at + 7 * DAY_MS,
        );
        if (from === null || to === null) {
          return toolError(
            "invalid_input",
            "calendar: use ISO dates, like 2026-11-14",
          );
        }
        if (to <= from) {
          return toolError(
            "invalid_input",
            "calendar: the end must be after the start",
          );
        }
        const events = await options.calendar.events(found.url, from, to);
        if ("error" in events) {
          return scrubbed(
            logger,
            toolError("calendar_unavailable", `calendar: ${events.error}`),
            found.url,
          );
        }
        const query =
          typeof args.query === "string"
            ? stripInvisible(args.query).toLowerCase()
            : undefined;
        const filtered =
          query === undefined
            ? events
            : events.filter((event) =>
                [event.title, event.location, event.description]
                  .filter((v): v is string => v !== undefined)
                  .some((v) => v.toLowerCase().includes(query)),
              );
        connectors.markUsed(ctx.userId, found.connector.id);
        const text = JSON.stringify({
          account: found.connector.account,
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          count: filtered.length,
          events: filtered,
        });
        return scrubbed(
          logger,
          { status: "ok", ...clipOutput(text, LIMITS.toolOutput) },
          found.url,
        );
      },
    },
  ];
  return tools;
}

/** The tool names a connected connector adds, for `tool.catalog` and documentation. */
export const EMAIL_TOOL_NAMES = [
  "email_search",
  "email_read",
  "email_send",
  "email_reply",
  "email_draft",
  "email_mark",
] as const;
export const CALENDAR_TOOL_NAMES = ["calendar_events"] as const;
