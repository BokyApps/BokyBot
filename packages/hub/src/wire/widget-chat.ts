/**
 * AA-09 (widget chat): the Android home-screen widget's tiny chat API.
 *
 * `GET /api/widget/chat?botId=…` is what a chat-sized widget draws: the bot's name, the
 * user's main conversation with it, whether a run is still going, and the last few
 * messages. `POST /api/widget/chat` sends one message and returns at once, so the widget
 * polls the GET until `running` clears — the same shape the WebSocket's `chat.send` has,
 * because the POST **is** that path: it calls the agent loop's `send`, the one function
 * the socket's `chat.send` handler calls, so tainting, approvals, the audit log, the event
 * broadcasts and the push notifications are exactly the same.
 *
 * Clients authenticate with the `boky_session` cookie (H-10, the same credential the
 * browser and `/api/auth/*` use) or an `Authorization: Bearer <token>` header carrying the
 * session token (native Android widget). When cookie-authenticated, a POST must also name
 * this Hub in `Origin` and carry the `X-Boky-Widget` header, since a cross-site page can set
 * neither. When a `Bearer` header is present, cookie fallback is disabled and a valid Bearer
 * token satisfies authentication without `Origin`, cookies, or `X-Boky-Widget`. Identity
 * comes from the session (INV-03), never a parameter; a bot the user cannot see answers 404,
 * the same as an unknown id, so the endpoint is never an oracle for another user's bots.
 */

import {
  type Bot,
  BotId,
  ClientMessageId,
  type ConversationId,
  ErrorCode,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { bodyLimit } from "hono/body-limit";
import { authenticateSession } from "../accounts/session-auth.ts";
import type { AgentLoop } from "../agent/runs/types.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { HubApp } from "../http.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";

/** A refusal is never cached: the session may lapse between two polls. */
const NO_STORE = { "cache-control": "no-store" };

/** What the widget may say at once; the bot's full answer arrives over the poll. */
export const WIDGET_MAX_TEXT_CHARS = 8_000;

/** A JSON body larger than this is refused before it is parsed. */
const WIDGET_BODY_BYTES = WIDGET_MAX_TEXT_CHARS * 4 + 2_048;

/** The transcript a widget draws: the newest non-empty lines, oldest first. */
const WIDGET_MESSAGE_COUNT = 12;

/** One drawn line is truncated to this; the widget is a preview, not the chat. */
const WIDGET_TEXT_CHARS = 2_000;

/** `listByConversation` reads this many, so the newest 12 non-empty survive filtering. */
const WIDGET_READ_COUNT = 64;

/** A run in one of these states is still going, so the widget keeps polling. */
const ACTIVE_RUN_STATUSES = ["queued", "running", "awaiting_approval"] as const;

export interface WidgetChatRoutesOptions {
  /** The signed-in user of a session token, or null if it isn't one. */
  sessionUser: (token: string | undefined) => UserId | null;
  storage: Pick<Storage, "bots" | "conversations" | "messages" | "runs">;
  /**
   * The agent loop's own send — the same function the WebSocket's `chat.send` handler
   * calls, so a widget message and a browser message run identically.
   */
  agent: Pick<AgentLoop, "send">;
  /**
   * Canonical origins a widget POST may come from: this Hub's own page origin plus
   * `BOKY_ALLOWED_ORIGINS`. The request's `Host` is accepted as itself, as for uploads.
   */
  origins: () => string[];
  logger: Logger;
}

/** One message line the widget draws, already truncated and cleaned. */
interface WidgetMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

/** The parsed POST body; `clientMessageId` is validated after the shape check. */
interface WidgetSendBody {
  botId: string;
  text: string;
  clientMessageId?: unknown;
}

/** Whether `origin` names this Hub's page (same `Host`) or an origin the operator allowed. */
function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return (
    url.origin === origin && (url.host === host || allowed.has(url.origin))
  );
}

/** The JSON body of a POST, or null when it is not the shape the route takes. */
function readBody(raw: unknown): WidgetSendBody | null {
  if (typeof raw !== "object" || raw === null) return null;
  const botId = (raw as Record<string, unknown>).botId;
  const text = (raw as Record<string, unknown>).text;
  if (typeof botId !== "string" || typeof text !== "string") return null;
  return {
    botId,
    text,
    clientMessageId: (raw as Record<string, unknown>).clientMessageId,
  };
}

export function widgetChatRoutes(options: WidgetChatRoutesOptions) {
  const { storage, agent, logger } = options;
  return (app: HubApp): void => {
    /** The bot, checked against the caller's own view; unknown and invisible answer alike. */
    const botOf = (userId: UserId, raw: string): Bot | null => {
      const id = BotId.safeParse(raw);
      return id.success ? storage.bots.getVisible(userId, id.data) : null;
    };

    /** The newest non-empty lines of one conversation, oldest first, truncated to draw. */
    const transcript = (
      userId: UserId,
      conversationId: ConversationId,
    ): WidgetMessage[] => {
      const rows = storage.messages.listByConversation(userId, conversationId, {
        limit: WIDGET_READ_COUNT,
      });
      const lines: WidgetMessage[] = [];
      // Newest first: walk the read back-to-front, then hand them over oldest first.
      for (
        let i = rows.length - 1;
        i >= 0 && lines.length < WIDGET_MESSAGE_COUNT;
        i--
      ) {
        const row = rows[i];
        if (row === undefined) continue;
        if (row.role !== "user" && row.role !== "assistant") continue;
        const text = row.text.trim();
        if (text === "") continue;
        lines.push({
          id: row.id,
          role: row.role,
          text: text.slice(0, WIDGET_TEXT_CHARS),
          createdAt: new Date(row.createdAt).toISOString(),
        });
      }
      return lines.reverse();
    };

    app.get("/api/widget/chat", (c) => {
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const userId = auth.userId;
      const bot = botOf(userId, c.req.query("botId") ?? "");
      if (!bot) return c.json({ error: "not_found" }, 404, NO_STORE);
      // The main chat is the widget's conversation: a topic is a side chat the web UI
      // owns, and the widget never names a conversation id (it could not prove one).
      const conversation = storage.conversations.main(userId, bot.id);
      const running =
        conversation !== null &&
        storage.runs.list(userId, {
          conversationId: conversation.id,
          statuses: ACTIVE_RUN_STATUSES,
          limit: 1,
        }).length > 0;
      return c.json(
        {
          bot: { id: bot.id, name: bot.name },
          conversationId: conversation?.id ?? null,
          running,
          messages:
            conversation === null ? [] : transcript(userId, conversation.id),
        },
        200,
        NO_STORE,
      );
    });

    app.post(
      "/api/widget/chat",
      bodyLimit({
        maxSize: WIDGET_BODY_BYTES,
        onError: (c) => c.json({ error: "too_large" }, 413, NO_STORE),
      }),
      async (c) => {
        const auth = authenticateSession(
          c.req.header("authorization"),
          c.req.header("cookie"),
          options.sessionUser,
        );
        if (!auth.ok) return c.json({ error: "signed_out" }, 401, NO_STORE);
        const userId = auth.userId;
        if (auth.source !== "bearer") {
          // Cookie-authenticated POST's two CSRF proofs: an Origin this Hub answers to, and
          // a header no cross-site page can set. Either missing, and there is no send.
          let host = c.req.header("host");
          if (!host) {
            try {
              host = new URL(c.req.url).host;
            } catch {
              host = undefined;
            }
          }
          const allowed = new Set(options.origins());
          if (
            !originAllowed(c.req.header("origin"), host, allowed) ||
            c.req.header("x-boky-widget") !== "1"
          ) {
            logger.warn("a widget send was refused on CSRF grounds", {
              audit: "widget.denied",
              reason: "origin",
            });
            return c.json({ error: "forbidden" }, 403, NO_STORE);
          }
        }
        let body: WidgetSendBody | null = null;
        try {
          body = readBody(await c.req.json());
        } catch {
          body = null;
        }
        if (body === null) {
          logger.warn("a widget send was refused as malformed", {
            audit: "widget.denied",
            reason: "invalid",
          });
          return c.json({ error: "invalid" }, 400, NO_STORE);
        }
        // Untrusted text is cleaned before it is stored or goes near a prompt (INV-10),
        // and the widget's own bound is tighter than the protocol's message cap.
        const text = cleanUntrusted(body.text).trim();
        if (text === "" || text.length > WIDGET_MAX_TEXT_CHARS) {
          logger.warn("a widget send was refused as invalid text", {
            audit: "widget.denied",
            reason: "invalid",
          });
          return c.json({ error: "invalid" }, 400, NO_STORE);
        }
        const bot = botOf(userId, body.botId);
        if (!bot) {
          logger.warn("a widget send named a bot the user cannot see", {
            audit: "widget.denied",
            reason: "not_found",
          });
          return c.json({ error: "not_found" }, 404, NO_STORE);
        }
        // A client message id makes an optimistic send idempotent on a retry: the loop's
        // resend dedupe (SEC-G1 G1-T7) returns the first send's answer.
        const raw = body.clientMessageId;
        const clientMessageId =
          typeof raw === "string" && ClientMessageId.safeParse(raw).success
            ? raw
            : undefined;
        try {
          const sent = await agent.send(userId, {
            botId: bot.id,
            text,
            ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          });
          return c.json(
            {
              conversationId: sent.conversationId,
              messageId: sent.messageId,
              runId: sent.runId,
            },
            200,
            NO_STORE,
          );
        } catch (e) {
          // The loop refuses by RpcError; anything else is the Hub's own failure.
          if (e instanceof RpcError) {
            if (e.code === ErrorCode.NotFound)
              return c.json({ error: "not_found" }, 404, NO_STORE);
            if (e.code === ErrorCode.RateLimited)
              return c.json({ error: "busy" }, 429, NO_STORE);
            if (e.code === ErrorCode.InvalidParams)
              return c.json({ error: "invalid" }, 400, NO_STORE);
          }
          logger.error("a widget send failed", { err: e });
          return c.json({ error: "internal_error" }, 500, NO_STORE);
        }
      },
    );
  };
}
