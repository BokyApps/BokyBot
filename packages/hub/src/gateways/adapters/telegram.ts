/**
 * Telegram Bot API outbound-only adapter (long-polling `getUpdates`).
 * Zero extra npm dependencies; uses native `fetch` + bounded CDN downloads.
 */
import {
  formatApprovalCallback,
  type GatewayAdapter,
  type GatewayApprovalCardUpdate,
  type GatewayInboundAttachment,
  type GatewayInboundEvent,
  type GatewayOutboundApprovalPrompt,
  type GatewayOutboundMessage,
  type GatewayRuntimeContext,
  type GatewaySessionHandle,
  MAX_GATEWAY_ATTACHMENT_BYTES,
  MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE,
  parseApprovalCallback,
} from "./contract.ts";
import {
  backoffDelayMs,
  chunkText,
  downloadAllowlistedMedia,
  linkAbortSignals,
  parseRetryAfterMs,
  redactErrorMessage,
  sleepAbortable,
  TELEGRAM_MEDIA_HOSTS,
  toBodyBytes,
} from "./http.ts";

const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
const TELEGRAM_MAX_TEXT = 4_000;
const TELEGRAM_MAX_CALLBACK_BYTES = 64;

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
}

interface TgEntity {
  type: string;
  offset: number;
  length: number;
}

interface TgPhotoSize {
  file_id: string;
  file_size?: number;
  width?: number;
  height?: number;
}

interface TgDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TgAudio {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TgVoice {
  file_id: string;
  mime_type?: string;
  file_size?: number;
}

interface TgVideo {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  quote?: {
    text?: string;
  };
  reply_to_message?: {
    message_id: number;
    from?: TgUser;
    sender_chat?: TgChat;
    text?: string;
    caption?: string;
  };
  photo?: TgPhotoSize[];
  document?: TgDocument;
  audio?: TgAudio;
  voice?: TgVoice;
  video?: TgVideo;
}

interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

interface TgFile {
  file_id: string;
  file_path?: string;
  file_size?: number;
}

class TelegramApiError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(
    message: string,
    status: number,
    retryAfterMs?: number | undefined,
  ) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function formatBotLabel(me: TgUser): string {
  const name = me.first_name?.trim() || "Bot";
  return me.username ? `@${me.username} (${name})` : `${name} (${me.id})`;
}

function formatSenderLabel(user: TgUser): string {
  if (user.username) return `@${user.username}`;
  return user.first_name?.trim() || String(user.id);
}

function extractMentionedBot(
  msg: TgMessage,
  botUsername: string | undefined,
): boolean {
  if (!botUsername) return false;
  const target = `@${botUsername.toLowerCase()}`;
  const text = msg.text ?? msg.caption ?? "";
  const entities = msg.entities ?? msg.caption_entities ?? [];
  for (const entity of entities) {
    if (entity.type === "mention") {
      const slice = text
        .slice(entity.offset, entity.offset + entity.length)
        .toLowerCase();
      if (slice === target) return true;
    }
    if (entity.type === "bot_command") {
      const slice = text
        .slice(entity.offset, entity.offset + entity.length)
        .toLowerCase();
      if (slice.endsWith(target)) return true;
    }
  }
  return false;
}

function assertSafeTelegramFilePath(filePath: string): string {
  const normalized = filePath.replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.includes("..") ||
    normalized.includes("\\") ||
    /[\r\n]/.test(normalized)
  ) {
    throw new Error("Telegram returned an invalid file path");
  }
  return normalized;
}

function compactCallbackData(
  approvalId: string,
  callbackMac: string,
  decision: "approve" | "deny",
): string {
  const full = formatApprovalCallback(approvalId, callbackMac, decision);
  if (Buffer.byteLength(full, "utf8") <= TELEGRAM_MAX_CALLBACK_BYTES) {
    return full;
  }
  const short = `${formatApprovalCallback(approvalId, callbackMac)}:${decision === "approve" ? "a" : "d"}`;
  if (Buffer.byteLength(short, "utf8") <= TELEGRAM_MAX_CALLBACK_BYTES) {
    return short;
  }
  throw new Error("Telegram callback_data exceeds 64-byte limit");
}

function parseTelegramCallbackData(raw: string): {
  approvalId: string;
  callbackMac: string;
  decision: "approve" | "deny";
} | null {
  const parsed = parseApprovalCallback(raw);
  if (parsed?.decision) {
    return {
      approvalId: parsed.approvalId,
      callbackMac: parsed.callbackMac,
      decision: parsed.decision,
    };
  }
  if (!raw.startsWith("boky_apr:")) return null;
  const parts = raw.slice("boky_apr:".length).split(":");
  if (parts.length !== 3) return null;
  const [approvalId, callbackMac, flag] = parts;
  if (!approvalId || !callbackMac) return null;
  if (flag === "a") return { approvalId, callbackMac, decision: "approve" };
  if (flag === "d") return { approvalId, callbackMac, decision: "deny" };
  return null;
}

function getTelegramToken(
  credentials: GatewayRuntimeContext["credentials"],
): string {
  if (credentials?.platform !== "telegram") {
    throw new Error("Telegram bot token is missing");
  }
  const token = credentials.botToken.trim();
  if (!token) throw new Error("Telegram bot token is empty");
  return token;
}

async function tgCall<T>(options: {
  fetch: typeof globalThis.fetch;
  token: string;
  method: string;
  body?: unknown;
  formData?: FormData;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  const url = `${TELEGRAM_API_ORIGIN}/bot${options.token}/${options.method}`;
  const linked = linkAbortSignals(
    [options.signal],
    options.timeoutMs ?? 20_000,
  );
  try {
    const init: RequestInit = options.formData
      ? {
          method: "POST",
          body: options.formData,
          redirect: "manual",
          signal: linked.signal,
        }
      : {
          method: options.body === undefined ? "GET" : "POST",
          headers:
            options.body === undefined
              ? {}
              : { "content-type": "application/json" },
          ...(options.body === undefined
            ? {}
            : { body: JSON.stringify(options.body) }),
          redirect: "manual",
          signal: linked.signal,
        };
    const res = await options.fetch(url, init);
    const retryAfterHeader = parseRetryAfterMs(
      res.headers.get("retry-after"),
      Date.now(),
    );
    let data: TgResponse<T>;
    try {
      data = (await res.json()) as TgResponse<T>;
    } catch {
      throw new TelegramApiError(
        `Telegram API ${options.method} returned HTTP ${res.status}`,
        res.status,
        retryAfterHeader,
      );
    }
    if (!res.ok || !data.ok || data.result === undefined) {
      const code = data.error_code ?? res.status;
      const bodyRetry =
        data.parameters?.retry_after !== undefined
          ? data.parameters.retry_after * 1000
          : undefined;
      const safeDesc = redactErrorMessage(
        data.description ?? `HTTP ${res.status}`,
        [options.token],
      );
      throw new TelegramApiError(
        `Telegram ${options.method} failed (${code}): ${safeDesc}`,
        code,
        bodyRetry ?? retryAfterHeader,
      );
    }
    return data.result;
  } catch (err) {
    if (err instanceof TelegramApiError) throw err;
    throw new TelegramApiError(
      `Telegram ${options.method} error: ${redactErrorMessage(err, [options.token])}`,
      0,
    );
  } finally {
    linked.dispose();
  }
}

export function createTelegramAdapter(): GatewayAdapter {
  return {
    platform: "telegram",

    async testConnection({ config, credentials, fetch: customFetch, signal }) {
      if (config.platform !== "telegram") {
        throw new Error("Invalid config platform for Telegram adapter");
      }
      const token = getTelegramToken(credentials);
      const fetchFn = customFetch ?? globalThis.fetch;
      const me = await tgCall<TgUser>({
        fetch: fetchFn,
        token,
        method: "getMe",
        signal,
        timeoutMs: 15_000,
      });
      return { accountLabel: formatBotLabel(me) };
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "telegram") {
        throw new Error("Invalid config platform for Telegram adapter");
      }
      const token = getTelegramToken(ctx.credentials);
      const fetchFn = ctx.fetch ?? globalThis.fetch;
      const pollTimeoutSec = Math.min(
        50,
        Math.max(5, Math.floor(ctx.config.pollTimeoutSec ?? 30)),
      );
      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);

      ctx.onStatus({ status: "connecting" });
      const me = await tgCall<TgUser>({
        fetch: fetchFn,
        token,
        method: "getMe",
        signal: linked.signal,
        timeoutMs: 15_000,
      });
      const botId = me.id;
      const botUsername = me.username;
      const accountLabel = formatBotLabel(me);
      ctx.onStatus({ status: "connected", accountLabel, error: null });

      let offset: number | undefined;
      if (ctx.cursor && /^\d+$/.test(ctx.cursor)) {
        offset = Number(ctx.cursor);
      } else if (ctx.config.dropPendingOnStart) {
        try {
          const pending = await tgCall<TgUpdate[]>({
            fetch: fetchFn,
            token,
            method: "getUpdates",
            body: { offset: -1, limit: 1, timeout: 0 },
            signal: linked.signal,
            timeoutMs: 10_000,
          });
          const last = pending.at(-1);
          if (last) {
            offset = last.update_id + 1;
            ctx.onSaveCursor(String(offset));
          }
        } catch (err) {
          ctx.logger.warn("telegram dropPendingOnStart failed", {
            gatewayId: ctx.gatewayId,
            error: redactErrorMessage(err, [token]),
          });
        }
      }

      const makeDownloader =
        (fileId: string) => async (dlSignal: AbortSignal) => {
          const file = await tgCall<TgFile>({
            fetch: fetchFn,
            token,
            method: "getFile",
            body: { file_id: fileId },
            signal: dlSignal,
            timeoutMs: 15_000,
          });
          if (!file.file_path) {
            throw new Error("Telegram getFile did not return a file_path");
          }
          const safePath = assertSafeTelegramFilePath(file.file_path);
          const fileUrl = `${TELEGRAM_API_ORIGIN}/file/bot${token}/${safePath}`;
          try {
            return await downloadAllowlistedMedia({
              url: fileUrl,
              exactHosts: TELEGRAM_MEDIA_HOSTS,
              maxBytes: MAX_GATEWAY_ATTACHMENT_BYTES,
              fetch: fetchFn,
              signal: dlSignal,
              label: "telegram media",
            });
          } catch (err) {
            throw new Error(redactErrorMessage(err, [token]));
          }
        };

      const buildAttachments = (msg: TgMessage): GatewayInboundAttachment[] => {
        const items: GatewayInboundAttachment[] = [];
        const largestPhoto = msg.photo?.reduce<TgPhotoSize | undefined>(
          (best, cur) =>
            !best || (cur.file_size ?? 0) >= (best.file_size ?? 0) ? cur : best,
          undefined,
        );
        if (largestPhoto) {
          items.push({
            name: "photo.jpg",
            declaredMimeType: "image/jpeg",
            sizeHint: largestPhoto.file_size,
            download: makeDownloader(largestPhoto.file_id),
          });
        }
        if (msg.document) {
          items.push({
            name: msg.document.file_name ?? "document",
            declaredMimeType: msg.document.mime_type,
            sizeHint: msg.document.file_size,
            download: makeDownloader(msg.document.file_id),
          });
        }
        if (msg.voice) {
          items.push({
            name: "voice.ogg",
            declaredMimeType: msg.voice.mime_type ?? "audio/ogg",
            isVoiceNote: true,
            sizeHint: msg.voice.file_size,
            download: makeDownloader(msg.voice.file_id),
          });
        }
        if (msg.audio) {
          items.push({
            name: msg.audio.file_name ?? "audio",
            declaredMimeType: msg.audio.mime_type ?? "audio/mpeg",
            sizeHint: msg.audio.file_size,
            download: makeDownloader(msg.audio.file_id),
          });
        }
        if (msg.video) {
          items.push({
            name: msg.video.file_name ?? "video.mp4",
            declaredMimeType: msg.video.mime_type ?? "video/mp4",
            sizeHint: msg.video.file_size,
            download: makeDownloader(msg.video.file_id),
          });
        }
        return items.slice(0, MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE);
      };

      const handleUpdate = async (update: TgUpdate): Promise<void> => {
        if (update.callback_query) {
          const cq = update.callback_query;
          const parsed = cq.data ? parseTelegramCallbackData(cq.data) : null;
          const answerCallback = async (toastText: string) => {
            try {
              await tgCall<boolean>({
                fetch: fetchFn,
                token,
                method: "answerCallbackQuery",
                body: {
                  callback_query_id: cq.id,
                  text: toastText.slice(0, 200),
                },
                signal: linked.signal,
                timeoutMs: 10_000,
              });
            } catch (err) {
              ctx.logger.warn("telegram answerCallbackQuery failed", {
                gatewayId: ctx.gatewayId,
                error: redactErrorMessage(err, [token]),
              });
            }
          };
          if (!parsed || !cq.message) {
            await answerCallback("Action no longer available.");
            return;
          }
          const event: GatewayInboundEvent = {
            kind: "approval_action",
            externalEventId: `tg_cb:${cq.id}`,
            externalChatId: String(cq.message.chat.id),
            externalThreadId:
              cq.message.message_thread_id !== undefined
                ? String(cq.message.message_thread_id)
                : "",
            senderId: String(cq.from.id),
            senderLabel: formatSenderLabel(cq.from),
            decision: parsed.decision,
            approvalId: parsed.approvalId,
            callbackMac: parsed.callbackMac,
            ack: answerCallback,
          };
          await ctx.onInbound(event);
          return;
        }

        const msg = update.message;
        if (!msg?.from || msg.from.id === botId || msg.from.is_bot) return;
        const text = (msg.text ?? msg.caption ?? "").trim();
        const attachments = buildAttachments(msg);
        if (!text && attachments.length === 0) return;

        const chatKind = msg.chat.type === "private" ? "dm" : "group";
        const replyMsg = msg.reply_to_message;
        const replyText =
          chatKind === "group" && replyMsg
            ? (
                msg.quote?.text ??
                replyMsg.text ??
                replyMsg.caption ??
                ""
              ).trim()
            : "";
        const replyIsBot = replyMsg?.from?.id === botId;
        const replySenderId =
          replyMsg &&
          !replyMsg.sender_chat &&
          replyMsg.from &&
          !replyMsg.from.is_bot
            ? String(replyMsg.from.id)
            : undefined;
        const replySenderLabel = replyMsg?.from
          ? formatSenderLabel(replyMsg.from)
          : replyMsg?.sender_chat
            ? (replyMsg.sender_chat.title ??
              replyMsg.sender_chat.username ??
              String(replyMsg.sender_chat.id))
            : undefined;
        const contextMessages =
          replyText.length > 0
            ? [
                {
                  ...(replySenderId ? { senderId: replySenderId } : {}),
                  ...(replySenderLabel
                    ? { senderLabel: replySenderLabel }
                    : {}),
                  ...(replyIsBot ? { isBot: true } : {}),
                  text: replyText,
                },
              ]
            : undefined;
        const event: GatewayInboundEvent = {
          kind: "message",
          externalEventId: `tg_upd:${update.update_id}`,
          externalMessageId: String(msg.message_id),
          externalChatId: String(msg.chat.id),
          externalThreadId:
            msg.message_thread_id !== undefined
              ? String(msg.message_thread_id)
              : "",
          chatKind,
          chatTitle: msg.chat.title ?? msg.chat.username ?? msg.chat.first_name,
          senderId: String(msg.from.id),
          senderLabel: formatSenderLabel(msg.from),
          text,
          mentionedBot: extractMentionedBot(msg, botUsername),
          repliedToBot: replyIsBot,
          replyToExternalMessageId: replyMsg
            ? String(replyMsg.message_id)
            : undefined,
          ...(contextMessages ? { contextMessages } : {}),
          attachments: attachments.length > 0 ? attachments : undefined,
          timestampMs: msg.date * 1000,
        };
        await ctx.onInbound(event);
      };

      const pollLoop = (async () => {
        let attempt = 0;
        while (!linked.signal.aborted) {
          try {
            const updates = await tgCall<TgUpdate[]>({
              fetch: fetchFn,
              token,
              method: "getUpdates",
              body: {
                ...(offset !== undefined ? { offset } : {}),
                timeout: pollTimeoutSec,
                allowed_updates: ["message", "callback_query"],
              },
              signal: linked.signal,
              timeoutMs: (pollTimeoutSec + 15) * 1000,
            });
            if (attempt > 0) {
              attempt = 0;
              ctx.onStatus({ status: "connected", accountLabel, error: null });
            }
            for (const update of updates) {
              if (linked.signal.aborted) break;
              try {
                await handleUpdate(update);
              } catch (err) {
                ctx.logger.warn("telegram update handler error", {
                  gatewayId: ctx.gatewayId,
                  updateId: update.update_id,
                  error: redactErrorMessage(err, [token]),
                });
              }
              offset = update.update_id + 1;
              ctx.onSaveCursor(String(offset));
            }
          } catch (err) {
            if (linked.signal.aborted) break;
            if (
              err instanceof TelegramApiError &&
              (err.status === 401 || err.status === 404)
            ) {
              ctx.onStatus({
                status: "error",
                accountLabel,
                error: redactErrorMessage(err, [token]),
              });
              break;
            }
            const delayMs =
              err instanceof TelegramApiError && err.retryAfterMs !== undefined
                ? err.retryAfterMs
                : backoffDelayMs(attempt++);
            ctx.onStatus({
              status: "reconnecting",
              accountLabel,
              error: redactErrorMessage(err, [token]),
            });
            await sleepAbortable(delayMs, linked.signal);
          }
        }
      })();

      const parseThreadId = (threadId: string): number | undefined =>
        /^\d+$/.test(threadId) ? Number(threadId) : undefined;

      const handle: GatewaySessionHandle = {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          const threadId = parseThreadId(msg.externalThreadId);
          const replyId =
            msg.replyToExternalMessageId &&
            /^\d+$/.test(msg.replyToExternalMessageId)
              ? Number(msg.replyToExternalMessageId)
              : undefined;
          let lastMessageId: string | undefined;

          if (msg.text.trim().length > 0) {
            const chunks = chunkText(msg.text, TELEGRAM_MAX_TEXT);
            for (let i = 0; i < chunks.length; i++) {
              const sent = await tgCall<TgMessage>({
                fetch: fetchFn,
                token,
                method: "sendMessage",
                body: {
                  chat_id: msg.externalChatId,
                  text: chunks[i],
                  ...(threadId !== undefined
                    ? { message_thread_id: threadId }
                    : {}),
                  ...(i === 0 && replyId !== undefined
                    ? {
                        reply_parameters: {
                          message_id: replyId,
                          allow_sending_without_reply: true,
                        },
                      }
                    : {}),
                },
                signal,
              });
              lastMessageId = String(sent.message_id);
            }
          }

          for (const att of msg.attachments ?? []) {
            const fd = new FormData();
            fd.set("chat_id", msg.externalChatId);
            if (threadId !== undefined) {
              fd.set("message_thread_id", String(threadId));
            }
            const blob = new Blob([toBodyBytes(att.bytes)], {
              type: att.mediaType || "application/octet-stream",
            });
            let method = "sendDocument";
            let field = "document";
            if (att.mediaType.startsWith("image/")) {
              method = "sendPhoto";
              field = "photo";
            } else if (att.mediaType === "audio/ogg") {
              method = "sendVoice";
              field = "voice";
            } else if (att.mediaType.startsWith("audio/")) {
              method = "sendAudio";
              field = "audio";
            }
            fd.set(field, blob, att.name);
            const sent = await tgCall<TgMessage>({
              fetch: fetchFn,
              token,
              method,
              formData: fd,
              signal,
              timeoutMs: 60_000,
            });
            lastMessageId = String(sent.message_id);
          }

          return lastMessageId ? { externalMessageId: lastMessageId } : {};
        },

        async sendTyping(chatId, threadId, signal) {
          const parsedThread = parseThreadId(threadId);
          await tgCall<boolean>({
            fetch: fetchFn,
            token,
            method: "sendChatAction",
            body: {
              chat_id: chatId,
              action: "typing",
              ...(parsedThread !== undefined
                ? { message_thread_id: parsedThread }
                : {}),
            },
            signal,
            timeoutMs: 10_000,
          });
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          const threadId = parseThreadId(prompt.externalThreadId);
          const sent = await tgCall<TgMessage>({
            fetch: fetchFn,
            token,
            method: "sendMessage",
            body: {
              chat_id: prompt.externalChatId,
              text: prompt.text.slice(0, TELEGRAM_MAX_TEXT),
              ...(threadId !== undefined
                ? { message_thread_id: threadId }
                : {}),
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "Approve",
                      callback_data: compactCallbackData(
                        prompt.approvalId,
                        prompt.callbackMac,
                        "approve",
                      ),
                    },
                    {
                      text: "Deny",
                      callback_data: compactCallbackData(
                        prompt.approvalId,
                        prompt.callbackMac,
                        "deny",
                      ),
                    },
                  ],
                ],
              },
            },
            signal,
          });
          return { externalMessageId: String(sent.message_id) };
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          const messageId = Number(update.externalMessageId);
          if (!Number.isFinite(messageId)) return;
          try {
            await tgCall<TgMessage | boolean>({
              fetch: fetchFn,
              token,
              method: "editMessageText",
              body: {
                chat_id: update.externalChatId,
                message_id: messageId,
                text: update.text.slice(0, TELEGRAM_MAX_TEXT),
                reply_markup: { inline_keyboard: [] },
              },
              signal,
            });
          } catch {
            await tgCall<TgMessage | boolean>({
              fetch: fetchFn,
              token,
              method: "editMessageReplyMarkup",
              body: {
                chat_id: update.externalChatId,
                message_id: messageId,
                reply_markup: { inline_keyboard: [] },
              },
              signal,
            });
          }
        },

        async close() {
          stopController.abort();
          linked.dispose();
          await pollLoop.catch(() => {});
        },
      };

      return handle;
    },
  };
}
