/** AA-09: home-screen widget chat API (`GET`/`POST /api/widget/chat`). */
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

const NO_STORE = { "cache-control": "no-store" };
export const WIDGET_MAX_TEXT_CHARS = 8_000;
const WIDGET_BODY_BYTES = WIDGET_MAX_TEXT_CHARS * 4 + 2_048;
const WIDGET_MESSAGE_COUNT = 12;
const WIDGET_TEXT_CHARS = 2_000;
const WIDGET_READ_COUNT = 64;
const ACTIVE_RUN_STATUSES = ["queued", "running", "awaiting_approval"] as const;

export interface WidgetChatRoutesOptions {
  sessionUser: (token: string | undefined) => UserId | null;
  storage: Pick<Storage, "bots" | "conversations" | "messages" | "runs">;
  agent: Pick<AgentLoop, "send">;
  origins: () => string[];
  logger: Logger;
}

interface WidgetMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

interface WidgetSendBody {
  botId: string;
  text: string;
  clientMessageId?: unknown;
}

function originAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return (
      url.origin === origin && (url.host === host || allowed.has(url.origin))
    );
  } catch {
    return false;
  }
}

function readBody(raw: unknown): WidgetSendBody | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.botId !== "string" || typeof r.text !== "string") return null;
  return { botId: r.botId, text: r.text, clientMessageId: r.clientMessageId };
}

export function widgetChatRoutes(options: WidgetChatRoutesOptions) {
  const { storage, agent, logger } = options;
  return (app: HubApp): void => {
    const botOf = (userId: UserId, raw: string): Bot | null => {
      const id = BotId.safeParse(raw);
      return id.success ? storage.bots.getVisible(userId, id.data) : null;
    };
    const transcript = (
      userId: UserId,
      conversationId: ConversationId,
    ): WidgetMessage[] => {
      const rows = storage.messages.listByConversation(userId, conversationId, {
        limit: WIDGET_READ_COUNT,
      });
      const lines: WidgetMessage[] = [];
      for (
        let i = rows.length - 1;
        i >= 0 && lines.length < WIDGET_MESSAGE_COUNT;
        i--
      ) {
        const row = rows[i];
        if (!row || (row.role !== "user" && row.role !== "assistant")) continue;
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
      const bot = botOf(auth.userId, c.req.query("botId") ?? "");
      if (!bot) return c.json({ error: "not_found" }, 404, NO_STORE);
      const conversation = storage.conversations.main(auth.userId, bot.id);
      const running =
        conversation !== null &&
        storage.runs.list(auth.userId, {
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
            conversation === null
              ? []
              : transcript(auth.userId, conversation.id),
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
        const refuse = (
          reason: string,
          status: 400 | 403 | 404,
          error: string,
        ) => {
          logger.warn("a widget send was refused", {
            audit: "widget.denied",
            reason,
          });
          return c.json({ error }, status, NO_STORE);
        };
        if (auth.source !== "bearer") {
          let host = c.req.header("host");
          if (!host) {
            try {
              host = new URL(c.req.url).host;
            } catch {
              host = undefined;
            }
          }
          if (
            !originAllowed(
              c.req.header("origin"),
              host,
              new Set(options.origins()),
            ) ||
            c.req.header("x-boky-widget") !== "1"
          ) {
            return refuse("origin", 403, "forbidden");
          }
        }
        let body: WidgetSendBody | null = null;
        try {
          body = readBody(await c.req.json());
        } catch {
          body = null;
        }
        if (body === null) return refuse("invalid", 400, "invalid");
        const text = cleanUntrusted(body.text).trim();
        if (text === "" || text.length > WIDGET_MAX_TEXT_CHARS) {
          return refuse("invalid", 400, "invalid");
        }
        const bot = botOf(auth.userId, body.botId);
        if (!bot) return refuse("not_found", 404, "not_found");
        const raw = body.clientMessageId;
        const clientMessageId =
          typeof raw === "string" && ClientMessageId.safeParse(raw).success
            ? raw
            : undefined;
        try {
          const sent = await agent.send(auth.userId, {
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
          if (e instanceof RpcError) {
            if (e.code === ErrorCode.NotFound) {
              return c.json({ error: "not_found" }, 404, NO_STORE);
            }
            if (e.code === ErrorCode.RateLimited) {
              return c.json({ error: "busy" }, 429, NO_STORE);
            }
            if (e.code === ErrorCode.InvalidParams) {
              return c.json({ error: "invalid" }, 400, NO_STORE);
            }
          }
          logger.error("a widget send failed", { err: e });
          return c.json({ error: "internal_error" }, 500, NO_STORE);
        }
      },
    );
  };
}
