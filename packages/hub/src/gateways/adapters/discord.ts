/**
 * Discord Gateway v10 (outbound WebSocket) + REST v10 adapter.
 * Supports DMs, guild channels, threads, attachments, Button interactions,
 * jittered heartbeating, Resume, and bounded exponential reconnect.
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
  DISCORD_MEDIA_HOSTS,
  downloadAllowlistedMedia,
  linkAbortSignals,
  parseRetryAfterMs,
  redactErrorMessage,
  sleepAbortable,
  toBodyBytes,
} from "./http.ts";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_MAX_TEXT = 2_000;
const DISCORD_CLOSE_FALLBACK_MS = 5_000;
// GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768)
const DISCORD_INTENTS = 1 | 512 | 4096 | 32768;

export type WebSocketFactory = (url: string) => WebSocket;

export interface DiscordAdapterOptions {
  createWebSocket?: WebSocketFactory;
  closeFallbackMs?: number;
}

interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

interface DiscordAttachment {
  id: string;
  filename: string;
  content_type?: string;
  size?: number;
  url: string;
}

interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DiscordUser;
  content: string;
  timestamp: string;
  mentions?: DiscordUser[];
  referenced_message?: {
    id: string;
    author?: DiscordUser;
  } | null;
  attachments?: DiscordAttachment[];
  thread?: { id: string; name?: string };
}

interface DiscordInteraction {
  id: string;
  application_id?: string;
  token: string;
  type: number;
  channel_id?: string;
  guild_id?: string;
  member?: { user?: DiscordUser };
  user?: DiscordUser;
  data?: {
    component_type?: number;
    custom_id?: string;
  };
}

interface DiscordPayload {
  op: number;
  d: unknown;
  s: number | null;
  t: string | null;
}

function formatUserLabel(user: DiscordUser): string {
  return user.global_name?.trim() || user.username || user.id;
}

function getDiscordToken(
  credentials: GatewayRuntimeContext["credentials"],
): string {
  if (credentials?.platform !== "discord") {
    throw new Error("Discord bot token is missing");
  }
  const token = credentials.botToken.trim();
  if (!token) throw new Error("Discord bot token is empty");
  return token;
}

function appendGatewayParams(baseUrl: string): string {
  const u = new URL(baseUrl);
  if (u.protocol !== "wss:" && u.protocol !== "ws:") {
    throw new Error("Discord gateway URL must use ws(s)");
  }
  u.searchParams.set("v", "10");
  u.searchParams.set("encoding", "json");
  return u.href;
}

function assertDiscordGatewayHost(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== "wss:") {
    throw new Error("Discord gateway URL must use wss://");
  }
  const host = u.hostname.toLowerCase();
  if (host !== "gateway.discord.gg" && !host.endsWith(".discord.gg")) {
    throw new Error(`Refusing unexpected Discord gateway host "${host}"`);
  }
  return appendGatewayParams(raw);
}

async function discordRest<T>(options: {
  fetch: typeof globalThis.fetch;
  token: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  formData?: FormData;
  signal: AbortSignal;
  timeoutMs?: number;
  auth?: boolean;
}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.auth !== false) {
    headers.authorization = `Bot ${options.token}`;
  }
  if (options.body !== undefined && !options.formData) {
    headers["content-type"] = "application/json";
  }
  const linked = linkAbortSignals(
    [options.signal],
    options.timeoutMs ?? 20_000,
  );
  try {
    const res = await options.fetch(`${DISCORD_API_BASE}${options.path}`, {
      method: options.method,
      headers,
      ...(options.formData
        ? { body: options.formData }
        : options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      redirect: "manual",
      signal: linked.signal,
    });
    if (res.status === 204) return undefined as T;
    if (!res.ok) {
      const retryAfter = parseRetryAfterMs(
        res.headers.get("retry-after"),
        Date.now(),
      );
      const errText = await res.text().catch(() => "");
      const err = new Error(
        `Discord ${options.method} ${options.path} failed (${res.status}): ${redactErrorMessage(errText, [options.token])}`,
      ) as Error & { status?: number; retryAfterMs?: number };
      err.status = res.status;
      if (retryAfter !== undefined) err.retryAfterMs = retryAfter;
      throw err;
    }
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  } finally {
    linked.dispose();
  }
}

export function createDiscordAdapter(
  options: DiscordAdapterOptions = {},
): GatewayAdapter {
  const defaultWsFactory: WebSocketFactory = (url) => new WebSocket(url);

  return {
    platform: "discord",

    async testConnection({ config, credentials, fetch: customFetch, signal }) {
      if (config.platform !== "discord") {
        throw new Error("Invalid config platform for Discord adapter");
      }
      const token = getDiscordToken(credentials);
      const fetchFn = customFetch ?? globalThis.fetch;
      const me = await discordRest<DiscordUser>({
        fetch: fetchFn,
        token,
        method: "GET",
        path: "/users/@me",
        signal,
        timeoutMs: 15_000,
      });
      return { accountLabel: `${me.username} (${me.id})` };
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "discord") {
        throw new Error("Invalid config platform for Discord adapter");
      }
      const token = getDiscordToken(ctx.credentials);
      const fetchFn = ctx.fetch ?? globalThis.fetch;
      const customWs = options.createWebSocket !== undefined;
      const wsFactory = options.createWebSocket ?? defaultWsFactory;

      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);

      ctx.onStatus({ status: "connecting" });
      const gatewayInfo = await discordRest<{ url: string }>({
        fetch: fetchFn,
        token,
        method: "GET",
        path: "/gateway/bot",
        signal: linked.signal,
        timeoutMs: 15_000,
      });
      const baseGatewayUrl = customWs
        ? appendGatewayParams(gatewayInfo.url)
        : assertDiscordGatewayHost(gatewayInfo.url);

      const closeFallbackMs =
        options.closeFallbackMs ?? DISCORD_CLOSE_FALLBACK_MS;
      let botUserId: string | null = null;
      let applicationId: string | null = null;
      let accountLabel: string | null = null;
      let sessionId: string | null = null;
      let resumeUrl: string | null = null;
      let seq: number | null = null;
      let activeWs: WebSocket | null = null;
      let activeCloseWithFallback:
        | ((code: number, reason: string) => void)
        | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let firstHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
      let awaitingAck = false;
      let closed = false;
      let reconnectAttempt = 0;

      const clearTimers = () => {
        if (firstHeartbeatTimer !== null) {
          clearTimeout(firstHeartbeatTimer);
          firstHeartbeatTimer = null;
        }
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };

      const sendJson = (ws: WebSocket, payload: unknown) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      };

      const startHeartbeat = (
        ws: WebSocket,
        intervalMs: number,
        closeSocket: (code: number, reason: string) => void,
      ) => {
        clearTimers();
        awaitingAck = false;
        const sendBeat = () => {
          if (ws !== activeWs || closed) return;
          if (awaitingAck) {
            // Zombie connection — close with fallback timer to trigger reconnect/resume.
            clearTimers();
            closeSocket(4000, "heartbeat timeout");
            return;
          }
          awaitingAck = true;
          sendJson(ws, { op: 1, d: seq });
        };
        const jitter = Math.max(50, Math.round(intervalMs * Math.random()));
        firstHeartbeatTimer = setTimeout(() => {
          firstHeartbeatTimer = null;
          sendBeat();
          heartbeatTimer = setInterval(sendBeat, Math.max(100, intervalMs));
        }, jitter);
      };

      const handleDispatch = async (type: string, data: unknown) => {
        if (type === "READY") {
          const ready = data as {
            session_id?: string;
            resume_gateway_url?: string;
            user?: DiscordUser;
            application?: { id?: string };
          };
          sessionId = ready.session_id ?? null;
          resumeUrl = ready.resume_gateway_url ?? null;
          if (ready.user) {
            botUserId = ready.user.id;
            accountLabel = `${ready.user.username} (${ready.user.id})`;
          }
          applicationId = ready.application?.id ?? ready.user?.id ?? null;
          reconnectAttempt = 0;
          ctx.onStatus({ status: "connected", accountLabel, error: null });
          return;
        }

        if (type === "RESUMED") {
          reconnectAttempt = 0;
          ctx.onStatus({ status: "connected", accountLabel, error: null });
          return;
        }

        if (type === "MESSAGE_CREATE") {
          const msg = data as DiscordMessage;
          if (!msg.author || msg.author.bot || msg.author.id === botUserId) {
            return;
          }
          const isGroup = msg.guild_id !== undefined;
          const mentionedBot =
            botUserId !== null &&
            (msg.mentions?.some((u) => u.id === botUserId) === true ||
              msg.content.includes(`<@${botUserId}>`) ||
              msg.content.includes(`<@!${botUserId}>`));
          const repliedToBot =
            botUserId !== null &&
            msg.referenced_message?.author?.id === botUserId;

          const attachments: GatewayInboundAttachment[] = (
            msg.attachments ?? []
          )
            .slice(0, MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE)
            .map((att) => ({
              name: att.filename,
              declaredMimeType: att.content_type,
              isVoiceNote: att.content_type?.startsWith("audio/ogg") === true,
              sizeHint: att.size,
              download: (dlSignal) =>
                downloadAllowlistedMedia({
                  url: att.url,
                  exactHosts: DISCORD_MEDIA_HOSTS,
                  maxBytes: MAX_GATEWAY_ATTACHMENT_BYTES,
                  fetch: fetchFn,
                  signal: dlSignal,
                  label: "discord media",
                }),
            }));

          const text = msg.content.trim();
          if (!text && attachments.length === 0) return;

          const parsedTs = Date.parse(msg.timestamp);
          const event: GatewayInboundEvent = {
            kind: "message",
            externalEventId: `dc_msg:${msg.id}`,
            externalMessageId: msg.id,
            externalChatId: msg.channel_id,
            externalThreadId: msg.thread?.id ?? "",
            chatKind: isGroup ? "group" : "dm",
            senderId: msg.author.id,
            senderLabel: formatUserLabel(msg.author),
            text,
            mentionedBot,
            repliedToBot,
            replyToExternalMessageId: msg.referenced_message?.id,
            attachments: attachments.length > 0 ? attachments : undefined,
            timestampMs: Number.isFinite(parsedTs) ? parsedTs : ctx.now(),
          };
          await ctx.onInbound(event);
          return;
        }

        if (type === "INTERACTION_CREATE") {
          const interaction = data as DiscordInteraction;
          if (interaction.type !== 3 || !interaction.data?.custom_id) return;
          const user = interaction.member?.user ?? interaction.user;
          if (!user || !interaction.channel_id) return;

          // Immediately ACK within Discord's 3-second deadline (DEFERRED_UPDATE_MESSAGE),
          // then deliver the ephemeral toast via the interaction follow-up webhook.
          try {
            await discordRest({
              fetch: fetchFn,
              token,
              method: "POST",
              path: `/interactions/${interaction.id}/${interaction.token}/callback`,
              body: { type: 6 },
              auth: false,
              signal: linked.signal,
              timeoutMs: 10_000,
            });
          } catch (err) {
            ctx.logger.warn("discord interaction defer failed", {
              gatewayId: ctx.gatewayId,
              error: redactErrorMessage(err, [token]),
            });
          }

          const appId =
            interaction.application_id ?? applicationId ?? botUserId;
          const ack = async (toastText: string) => {
            if (!appId) return;
            try {
              await discordRest({
                fetch: fetchFn,
                token,
                method: "POST",
                path: `/webhooks/${encodeURIComponent(appId)}/${encodeURIComponent(interaction.token)}`,
                body: {
                  content: toastText.slice(0, 1_000),
                  flags: 64,
                  allowed_mentions: { parse: [] },
                },
                auth: false,
                signal: linked.signal,
                timeoutMs: 10_000,
              });
            } catch (err) {
              ctx.logger.warn("discord interaction followup failed", {
                gatewayId: ctx.gatewayId,
                error: redactErrorMessage(err, [token]),
              });
            }
          };

          const parsed = parseApprovalCallback(interaction.data.custom_id);
          if (!parsed?.decision) {
            await ack("Action no longer available.");
            return;
          }

          await ctx.onInbound({
            kind: "approval_action",
            externalEventId: `dc_int:${interaction.id}`,
            externalChatId: interaction.channel_id,
            externalThreadId: "",
            senderId: user.id,
            senderLabel: formatUserLabel(user),
            decision: parsed.decision,
            approvalId: parsed.approvalId,
            callbackMac: parsed.callbackMac,
            ack,
          });
        }
      };

      const connectOnce = (): Promise<void> =>
        new Promise<void>((resolve) => {
          if (closed || linked.signal.aborted) {
            resolve();
            return;
          }
          let settled = false;
          let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const targetUrl =
            sessionId && resumeUrl && seq !== null
              ? customWs
                ? appendGatewayParams(resumeUrl)
                : assertDiscordGatewayHost(resumeUrl)
              : baseGatewayUrl;

          const ws = wsFactory(targetUrl);
          activeWs = ws;

          const finish = () => {
            if (settled) return;
            settled = true;
            if (closeFallbackTimer !== null) {
              clearTimeout(closeFallbackTimer);
              closeFallbackTimer = null;
            }
            clearTimers();
            linked.signal.removeEventListener("abort", onAbort);
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("close", onClose);
            ws.removeEventListener("error", onError);
            if (activeWs === ws) {
              activeWs = null;
              activeCloseWithFallback = null;
            }
            resolve();
          };

          const closeWithFallback = (code: number, reason: string) => {
            if (settled) return;
            try {
              ws.close(code, reason);
            } catch {
              finish();
              return;
            }
            if (!settled && closeFallbackTimer === null) {
              closeFallbackTimer = setTimeout(() => {
                closeFallbackTimer = null;
                finish();
              }, closeFallbackMs);
            }
          };
          activeCloseWithFallback = closeWithFallback;

          const onAbort = () => {
            closeWithFallback(1000, "adapter closed");
          };
          linked.signal.addEventListener("abort", onAbort, { once: true });

          const onMessage = (ev: MessageEvent) => {
            if (closed) return;
            let payload: DiscordPayload;
            try {
              payload = JSON.parse(String(ev.data)) as DiscordPayload;
            } catch {
              return;
            }
            if (payload.s !== null && payload.s !== undefined) {
              seq = payload.s;
            }
            switch (payload.op) {
              case 10: {
                const hello = payload.d as { heartbeat_interval?: number };
                startHeartbeat(
                  ws,
                  hello.heartbeat_interval ?? 41_250,
                  closeWithFallback,
                );
                if (sessionId && seq !== null) {
                  sendJson(ws, {
                    op: 6,
                    d: { token, session_id: sessionId, seq },
                  });
                } else {
                  sendJson(ws, {
                    op: 2,
                    d: {
                      token,
                      intents: DISCORD_INTENTS,
                      properties: {
                        os: "linux",
                        browser: "bokybot",
                        device: "bokybot",
                      },
                    },
                  });
                }
                break;
              }
              case 11: {
                awaitingAck = false;
                break;
              }
              case 1: {
                sendJson(ws, { op: 1, d: seq });
                break;
              }
              case 7: {
                closeWithFallback(4001, "reconnect requested");
                break;
              }
              case 9: {
                const resumable = payload.d === true;
                if (!resumable) {
                  sessionId = null;
                  resumeUrl = null;
                  seq = null;
                }
                closeWithFallback(4002, "invalid session");
                break;
              }
              case 0: {
                if (payload.t) {
                  void handleDispatch(payload.t, payload.d).catch((err) => {
                    ctx.logger.warn("discord dispatch error", {
                      gatewayId: ctx.gatewayId,
                      event: payload.t,
                      error: redactErrorMessage(err, [token]),
                    });
                  });
                }
                break;
              }
              default:
                break;
            }
          };

          const onClose = (ev: CloseEvent) => {
            // Invalid seq (4007) or session timed out (4009) require a fresh Identify.
            if (ev.code === 4007 || ev.code === 4009) {
              sessionId = null;
              resumeUrl = null;
              seq = null;
            }
            // Non-recoverable close codes (4004 auth failed, 4010-4014 invalid config/intents)
            if (
              ev.code === 4004 ||
              ev.code === 4010 ||
              ev.code === 4011 ||
              ev.code === 4012 ||
              ev.code === 4013 ||
              ev.code === 4014
            ) {
              closed = true;
              ctx.onStatus({
                status: "error",
                accountLabel,
                error: `Discord gateway closed (${ev.code}): ${ev.reason || "authentication or intent error"}`,
              });
            }
            finish();
          };

          const onError = () => {
            closeWithFallback(4000, "socket error");
          };

          ws.addEventListener("message", onMessage);
          ws.addEventListener("close", onClose);
          ws.addEventListener("error", onError);
        });

      const supervisor = (async () => {
        while (!closed && !linked.signal.aborted) {
          await connectOnce();
          if (closed || linked.signal.aborted) break;
          ctx.onStatus({ status: "reconnecting", accountLabel });
          await sleepAbortable(
            backoffDelayMs(reconnectAttempt++),
            linked.signal,
          );
        }
      })();

      const resolveTargetChannel = (chatId: string, threadId: string) =>
        threadId || chatId;

      return {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          const channelId = resolveTargetChannel(
            msg.externalChatId,
            msg.externalThreadId,
          );
          const chunks =
            msg.text.trim().length > 0
              ? chunkText(msg.text, DISCORD_MAX_TEXT)
              : [""];
          let lastId: string | undefined;

          for (let i = 0; i < chunks.length; i++) {
            const isLast = i === chunks.length - 1;
            const atts = isLast ? (msg.attachments ?? []) : [];
            const payloadJson: Record<string, unknown> = {
              content: chunks[i],
              allowed_mentions: { parse: [] },
              ...(i === 0 && msg.replyToExternalMessageId
                ? {
                    message_reference: {
                      message_id: msg.replyToExternalMessageId,
                      fail_if_not_exists: false,
                    },
                  }
                : {}),
            };
            if (atts.length > 0) {
              const fd = new FormData();
              fd.set("payload_json", JSON.stringify(payloadJson));
              for (let j = 0; j < atts.length; j++) {
                const att = atts[j];
                if (!att) continue;
                fd.set(
                  `files[${j}]`,
                  new Blob([toBodyBytes(att.bytes)], {
                    type: att.mediaType || "application/octet-stream",
                  }),
                  att.name,
                );
              }
              const sent = await discordRest<{ id: string }>({
                fetch: fetchFn,
                token,
                method: "POST",
                path: `/channels/${encodeURIComponent(channelId)}/messages`,
                formData: fd,
                signal,
                timeoutMs: 60_000,
              });
              lastId = sent.id;
            } else {
              const sent = await discordRest<{ id: string }>({
                fetch: fetchFn,
                token,
                method: "POST",
                path: `/channels/${encodeURIComponent(channelId)}/messages`,
                body: payloadJson,
                signal,
              });
              lastId = sent.id;
            }
          }
          return lastId ? { externalMessageId: lastId } : {};
        },

        async sendTyping(chatId, threadId, signal) {
          const channelId = resolveTargetChannel(chatId, threadId);
          await discordRest({
            fetch: fetchFn,
            token,
            method: "POST",
            path: `/channels/${encodeURIComponent(channelId)}/typing`,
            signal,
            timeoutMs: 10_000,
          });
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          const channelId = resolveTargetChannel(
            prompt.externalChatId,
            prompt.externalThreadId,
          );
          const sent = await discordRest<{ id: string }>({
            fetch: fetchFn,
            token,
            method: "POST",
            path: `/channels/${encodeURIComponent(channelId)}/messages`,
            body: {
              content: prompt.text.slice(0, DISCORD_MAX_TEXT),
              allowed_mentions: { parse: [] },
              components: [
                {
                  type: 1, // Action Row
                  components: [
                    {
                      type: 2, // Button
                      style: 3, // Success (green)
                      label: "Approve",
                      custom_id: formatApprovalCallback(
                        prompt.approvalId,
                        prompt.callbackMac,
                        "approve",
                      ),
                    },
                    {
                      type: 2,
                      style: 4, // Danger (red)
                      label: "Deny",
                      custom_id: formatApprovalCallback(
                        prompt.approvalId,
                        prompt.callbackMac,
                        "deny",
                      ),
                    },
                  ],
                },
              ],
            },
            signal,
          });
          return { externalMessageId: sent.id };
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          const channelId = resolveTargetChannel(
            update.externalChatId,
            update.externalThreadId,
          );
          await discordRest({
            fetch: fetchFn,
            token,
            method: "PATCH",
            path: `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(update.externalMessageId)}`,
            body: {
              content: update.text.slice(0, DISCORD_MAX_TEXT),
              allowed_mentions: { parse: [] },
              components: [],
            },
            signal,
          });
        },

        async close() {
          closed = true;
          clearTimers();
          if (activeCloseWithFallback) {
            activeCloseWithFallback(1000, "adapter closed");
          } else if (activeWs) {
            try {
              activeWs.close(1000, "adapter closed");
            } catch {
              // ignore
            }
            activeWs = null;
          }
          stopController.abort();
          linked.dispose();
          await supervisor.catch(() => {});
        },
      };
    },
  };
}
