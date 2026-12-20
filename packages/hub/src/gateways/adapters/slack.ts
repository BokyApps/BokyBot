/**
 * Slack Socket Mode (outbound WebSocket via `apps.connections.open`) + Web API adapter.
 * Supports DMs, channels/private groups, threads, v2 file upload, bearer-authed
 * private file downloads, and Block Kit Approve/Deny interactive actions.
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
  redactErrorMessage,
  SLACK_MEDIA_HOSTS,
  SLACK_MEDIA_SUFFIXES,
  sleepAbortable,
  toBodyBytes,
} from "./http.ts";

const SLACK_API_BASE = "https://slack.com/api";
const SLACK_MAX_TEXT = 3_800;
const SLACK_LIVENESS_TIMEOUT_MS = 60_000;
const SLACK_CLOSE_FALLBACK_MS = 5_000;
const MAX_TRACKED_BOT_TS = 500;

export type SlackWebSocketFactory = (url: string) => WebSocket;

export interface SlackAdapterOptions {
  createWebSocket?: SlackWebSocketFactory;
  livenessTimeoutMs?: number;
  closeFallbackMs?: number;
}

/** Neutralizes Slack special mass-mention tokens so model output cannot mass-ping a channel. */
function neutralizeSlackMentions(text: string): string {
  return text
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/gi, "[@$1]")
    .replace(
      /<!(subteam\^[^>|]+)(?:\|([^>]*))?>/gi,
      (_m, _id, label: string | undefined) => `[@${label || "group"}]`,
    );
}

interface SlackApiResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

interface SlackEvent {
  type: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  channel?: string;
  channel_type?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  parent_user_id?: string;
  files?: SlackFile[];
}

interface SlackEnvelope {
  envelope_id?: string;
  type: string;
  reason?: string;
  payload?: {
    event_id?: string;
    event?: SlackEvent;
    user?: { id: string; username?: string; name?: string };
    channel?: { id: string; name?: string };
    container?: {
      channel_id?: string;
      thread_ts?: string;
      message_ts?: string;
    };
    response_url?: string;
    actions?: Array<{
      action_id?: string;
      value?: string;
    }>;
  };
}

function getSlackTokens(credentials: GatewayRuntimeContext["credentials"]): {
  botToken: string;
  appToken: string;
} {
  if (credentials?.platform !== "slack") {
    throw new Error("Slack botToken and appToken are missing");
  }
  const botToken = credentials.botToken.trim();
  const appToken = credentials.appToken.trim();
  if (!botToken || !appToken) {
    throw new Error("Slack botToken and appToken must be non-empty");
  }
  return { botToken, appToken };
}

function assertSlackWssUrl(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== "wss:") {
    throw new Error("Slack Socket Mode URL must use wss://");
  }
  const host = u.hostname.toLowerCase();
  if (host !== "slack.com" && !host.endsWith(".slack.com")) {
    throw new Error(`Refusing unexpected Slack Socket Mode host "${host}"`);
  }
  return u.href;
}

async function slackApi<T extends SlackApiResponse>(options: {
  fetch: typeof globalThis.fetch;
  token: string;
  method: string;
  body?: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  const linked = linkAbortSignals(
    [options.signal],
    options.timeoutMs ?? 20_000,
  );
  try {
    const res = await options.fetch(`${SLACK_API_BASE}/${options.method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(options.body ?? {}),
      redirect: "manual",
      signal: linked.signal,
    });
    const data = (await res.json()) as T;
    if (!res.ok || !data.ok) {
      throw new Error(
        `Slack ${options.method} failed (${res.status}): ${redactErrorMessage(data.error ?? "unknown_error", [options.token])}`,
      );
    }
    return data;
  } finally {
    linked.dispose();
  }
}

export function createSlackAdapter(
  options: SlackAdapterOptions = {},
): GatewayAdapter {
  const defaultWsFactory: SlackWebSocketFactory = (url) => new WebSocket(url);

  return {
    platform: "slack",

    async testConnection({ config, credentials, fetch: customFetch, signal }) {
      if (config.platform !== "slack") {
        throw new Error("Invalid config platform for Slack adapter");
      }
      const { botToken, appToken } = getSlackTokens(credentials);
      const fetchFn = customFetch ?? globalThis.fetch;
      const auth = await slackApi<
        SlackApiResponse & { user?: string; team?: string; user_id?: string }
      >({
        fetch: fetchFn,
        token: botToken,
        method: "auth.test",
        signal,
        timeoutMs: 15_000,
      });
      await slackApi<SlackApiResponse & { url?: string }>({
        fetch: fetchFn,
        token: appToken,
        method: "apps.connections.open",
        signal,
        timeoutMs: 15_000,
      });
      const user = auth.user ?? auth.user_id ?? "bot";
      const team = auth.team ?? "workspace";
      return { accountLabel: `${user}@${team}` };
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "slack") {
        throw new Error("Invalid config platform for Slack adapter");
      }
      const { botToken, appToken } = getSlackTokens(ctx.credentials);
      const fetchFn = ctx.fetch ?? globalThis.fetch;
      const customWs = options.createWebSocket !== undefined;
      const wsFactory = options.createWebSocket ?? defaultWsFactory;
      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);

      ctx.onStatus({ status: "connecting" });
      const auth = await slackApi<
        SlackApiResponse & { user?: string; team?: string; user_id?: string }
      >({
        fetch: fetchFn,
        token: botToken,
        method: "auth.test",
        signal: linked.signal,
        timeoutMs: 15_000,
      });
      const botUserId = auth.user_id ?? "";
      const accountLabel = `${auth.user ?? botUserId}@${auth.team ?? "workspace"}`;

      const sentBotTs = new Set<string>();
      const seenMsgKeys = new Set<string>();
      const trackBotTs = (ts: string | undefined) => {
        if (!ts) return;
        sentBotTs.add(ts);
        if (sentBotTs.size > MAX_TRACKED_BOT_TS) {
          const oldest = sentBotTs.values().next().value;
          if (oldest) sentBotTs.delete(oldest);
        }
      };
      const markMsgSeen = (key: string): boolean => {
        if (seenMsgKeys.has(key)) return false;
        seenMsgKeys.add(key);
        if (seenMsgKeys.size > MAX_TRACKED_BOT_TS) {
          const oldest = seenMsgKeys.values().next().value;
          if (oldest) seenMsgKeys.delete(oldest);
        }
        return true;
      };

      const livenessTimeoutMs =
        options.livenessTimeoutMs ?? SLACK_LIVENESS_TIMEOUT_MS;
      const closeFallbackMs =
        options.closeFallbackMs ?? SLACK_CLOSE_FALLBACK_MS;
      let activeWs: WebSocket | null = null;
      let activeCloseWithFallback:
        | ((code: number, reason: string) => void)
        | null = null;
      let closed = false;
      let attempt = 0;

      const handleEvent = async (envelope: SlackEnvelope) => {
        if (envelope.type === "events_api") {
          const ev = envelope.payload?.event;
          if (!ev || (ev.type !== "message" && ev.type !== "app_mention")) {
            return;
          }
          if (ev.bot_id || ev.subtype === "bot_message") return;
          if (!ev.user || !ev.channel || ev.user === botUserId) return;
          if (ev.ts && !markMsgSeen(`${ev.channel}:${ev.ts}`)) return;

          const chatKind = ev.channel_type === "im" ? "dm" : "group";
          const rawText = (ev.text ?? "").trim();
          const mentionedBot =
            ev.type === "app_mention" ||
            (botUserId !== "" && rawText.includes(`<@${botUserId}>`));
          const repliedToBot =
            ev.thread_ts !== undefined &&
            (sentBotTs.has(ev.thread_ts) ||
              (botUserId !== "" && ev.parent_user_id === botUserId));

          const attachments: GatewayInboundAttachment[] = [];
          for (const file of (ev.files ?? []).slice(
            0,
            MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE,
          )) {
            const url = file.url_private_download ?? file.url_private;
            if (!url) continue;
            attachments.push({
              name: file.name ?? "file",
              declaredMimeType: file.mimetype,
              sizeHint: file.size,
              download: (dlSignal) =>
                downloadAllowlistedMedia({
                  url,
                  exactHosts: SLACK_MEDIA_HOSTS,
                  suffixHosts: SLACK_MEDIA_SUFFIXES,
                  maxBytes: MAX_GATEWAY_ATTACHMENT_BYTES,
                  headers: { authorization: `Bearer ${botToken}` },
                  fetch: fetchFn,
                  signal: dlSignal,
                  label: "slack media",
                }),
            });
          }

          if (!rawText && attachments.length === 0) return;

          const tsNum = ev.ts ? Number(ev.ts) * 1000 : ctx.now();
          const event: GatewayInboundEvent = {
            kind: "message",
            externalEventId: `slk_ev:${envelope.payload?.event_id ?? `${ev.channel}:${ev.ts}`}`,
            externalMessageId: ev.ts ?? "",
            externalChatId: ev.channel,
            externalThreadId:
              ev.thread_ts ?? (chatKind === "group" && ev.ts ? ev.ts : ""),
            chatKind,
            senderId: ev.user,
            text: rawText,
            mentionedBot,
            repliedToBot,
            replyToExternalMessageId: ev.thread_ts,
            attachments: attachments.length > 0 ? attachments : undefined,
            timestampMs: Number.isFinite(tsNum) ? Math.round(tsNum) : ctx.now(),
          };
          await ctx.onInbound(event);
          return;
        }

        if (envelope.type === "interactive") {
          const payload = envelope.payload;
          const action = payload?.actions?.[0];
          const user = payload?.user;
          const channelId =
            payload?.channel?.id ?? payload?.container?.channel_id;
          if (!action?.value || !user?.id || !channelId) return;

          const responseUrl = payload?.response_url;
          const ack = async (toastText: string) => {
            if (!responseUrl) return;
            try {
              const u = new URL(responseUrl);
              if (u.protocol !== "https:" || u.hostname !== "hooks.slack.com") {
                return;
              }
              await fetchFn(u.href, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  response_type: "ephemeral",
                  replace_original: false,
                  text: toastText.slice(0, 1_000),
                }),
                redirect: "manual",
                signal: linked.signal,
              });
            } catch (err) {
              ctx.logger.warn("slack response_url ack failed", {
                gatewayId: ctx.gatewayId,
                error: redactErrorMessage(err, [botToken, appToken]),
              });
            }
          };

          const parsed = parseApprovalCallback(action.value);
          if (!parsed) {
            await ack("Action no longer available.");
            return;
          }
          const decision =
            parsed.decision ??
            (action.action_id === "boky_approve"
              ? "approve"
              : action.action_id === "boky_deny"
                ? "deny"
                : null);
          if (!decision) {
            await ack("Unknown approval action.");
            return;
          }

          await ctx.onInbound({
            kind: "approval_action",
            externalEventId: `slk_int:${envelope.envelope_id ?? `${channelId}:${Date.now()}`}`,
            externalChatId: channelId,
            externalThreadId: payload?.container?.thread_ts ?? "",
            senderId: user.id,
            senderLabel: user.username ?? user.name ?? user.id,
            decision,
            approvalId: parsed.approvalId,
            callbackMac: parsed.callbackMac,
            ack,
          });
        }
      };

      const connectOnce = async (): Promise<"refresh" | "closed"> => {
        if (closed || linked.signal.aborted) return "closed";
        const opened = await slackApi<SlackApiResponse & { url?: string }>({
          fetch: fetchFn,
          token: appToken,
          method: "apps.connections.open",
          signal: linked.signal,
          timeoutMs: 15_000,
        });
        if (!opened.url) {
          throw new Error("Slack apps.connections.open did not return a url");
        }
        const wsUrl = customWs ? opened.url : assertSlackWssUrl(opened.url);

        return await new Promise<"refresh" | "closed">((resolve) => {
          let outcome: "refresh" | "closed" = "closed";
          let settled = false;
          let livenessTimer: ReturnType<typeof setTimeout> | null = null;
          let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

          const ws = wsFactory(wsUrl);
          activeWs = ws;

          const clearWsTimers = () => {
            if (livenessTimer !== null) {
              clearTimeout(livenessTimer);
              livenessTimer = null;
            }
            if (closeFallbackTimer !== null) {
              clearTimeout(closeFallbackTimer);
              closeFallbackTimer = null;
            }
          };

          const finish = () => {
            if (settled) return;
            settled = true;
            clearWsTimers();
            linked.signal.removeEventListener("abort", onAbort);
            ws.removeEventListener("open", onActivity);
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("close", onClose);
            ws.removeEventListener("error", onError);
            if (activeWs === ws) {
              activeWs = null;
              activeCloseWithFallback = null;
            }
            resolve(outcome);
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

          const resetLiveness = () => {
            if (settled || livenessTimeoutMs <= 0) return;
            if (livenessTimer !== null) clearTimeout(livenessTimer);
            livenessTimer = setTimeout(() => {
              livenessTimer = null;
              closeWithFallback(4000, "liveness timeout");
            }, livenessTimeoutMs);
          };

          const onActivity = () => {
            resetLiveness();
          };

          const onAbort = () => {
            closeWithFallback(1000, "adapter closed");
          };
          linked.signal.addEventListener("abort", onAbort, { once: true });

          const onMessage = (ev: MessageEvent) => {
            resetLiveness();
            if (closed) return;
            let envelope: SlackEnvelope;
            try {
              envelope = JSON.parse(String(ev.data)) as SlackEnvelope;
            } catch {
              return;
            }
            // Acknowledge immediately so Slack does not retry delivery.
            if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
            }
            if (envelope.type === "hello") {
              attempt = 0;
              ctx.onStatus({ status: "connected", accountLabel, error: null });
              return;
            }
            if (envelope.type === "disconnect") {
              outcome = "refresh";
              closeWithFallback(1000, "refresh requested");
              return;
            }
            void handleEvent(envelope).catch((err) => {
              ctx.logger.warn("slack envelope handler error", {
                gatewayId: ctx.gatewayId,
                type: envelope.type,
                error: redactErrorMessage(err, [botToken, appToken]),
              });
            });
          };

          const onClose = () => {
            finish();
          };

          const onError = () => {
            closeWithFallback(1000, "socket error");
          };

          ws.addEventListener("open", onActivity);
          ws.addEventListener("message", onMessage);
          ws.addEventListener("close", onClose);
          ws.addEventListener("error", onError);
          resetLiveness();
        });
      };

      const supervisor = (async () => {
        while (!closed && !linked.signal.aborted) {
          try {
            const result = await connectOnce();
            if (closed || linked.signal.aborted) break;
            if (result === "refresh") {
              ctx.onStatus({ status: "reconnecting", accountLabel });
              continue;
            }
          } catch (err) {
            if (closed || linked.signal.aborted) break;
            ctx.onStatus({
              status: "reconnecting",
              accountLabel,
              error: redactErrorMessage(err, [botToken, appToken]),
            });
          }
          ctx.onStatus({ status: "reconnecting", accountLabel });
          await sleepAbortable(backoffDelayMs(attempt++), linked.signal);
        }
      })();

      return {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          let lastTs: string | undefined;
          if (msg.text.trim().length > 0) {
            const chunks = chunkText(
              neutralizeSlackMentions(msg.text),
              SLACK_MAX_TEXT,
            );
            for (const chunk of chunks) {
              const sent = await slackApi<SlackApiResponse & { ts?: string }>({
                fetch: fetchFn,
                token: botToken,
                method: "chat.postMessage",
                body: {
                  channel: msg.externalChatId,
                  text: chunk,
                  ...(msg.externalThreadId
                    ? { thread_ts: msg.externalThreadId }
                    : {}),
                },
                signal,
              });
              lastTs = sent.ts;
              trackBotTs(sent.ts);
            }
          }

          for (const att of msg.attachments ?? []) {
            const uploadMeta = await slackApi<
              SlackApiResponse & { upload_url?: string; file_id?: string }
            >({
              fetch: fetchFn,
              token: botToken,
              method: "files.getUploadURLExternal",
              body: {
                filename: att.name,
                length: att.bytes.byteLength,
              },
              signal,
            });
            if (!uploadMeta.upload_url || !uploadMeta.file_id) {
              throw new Error(
                "Slack files.getUploadURLExternal missing upload_url or file_id",
              );
            }
            const u = new URL(uploadMeta.upload_url);
            if (
              u.protocol !== "https:" ||
              (!u.hostname.endsWith(".slack.com") &&
                u.hostname !== "files.slack.com")
            ) {
              throw new Error(
                `Refusing unexpected Slack upload host "${u.hostname}"`,
              );
            }
            const upRes = await fetchFn(u.href, {
              method: "POST",
              headers: {
                "content-type": att.mediaType || "application/octet-stream",
              },
              body: toBodyBytes(att.bytes),
              redirect: "manual",
              signal,
            });
            if (!upRes.ok) {
              throw new Error(
                `Slack file upload failed with HTTP ${upRes.status}`,
              );
            }
            await slackApi({
              fetch: fetchFn,
              token: botToken,
              method: "files.completeUploadExternal",
              body: {
                files: [{ id: uploadMeta.file_id, title: att.name }],
                channel_id: msg.externalChatId,
                ...(msg.externalThreadId
                  ? { thread_ts: msg.externalThreadId }
                  : {}),
              },
              signal,
            });
          }
          return lastTs ? { externalMessageId: lastTs } : {};
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          const text = neutralizeSlackMentions(prompt.text).slice(
            0,
            SLACK_MAX_TEXT,
          );
          const valueBase = formatApprovalCallback(
            prompt.approvalId,
            prompt.callbackMac,
          );
          const sent = await slackApi<SlackApiResponse & { ts?: string }>({
            fetch: fetchFn,
            token: botToken,
            method: "chat.postMessage",
            body: {
              channel: prompt.externalChatId,
              text,
              ...(prompt.externalThreadId
                ? { thread_ts: prompt.externalThreadId }
                : {}),
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "plain_text",
                    text: text.slice(0, 3_000),
                    emoji: false,
                  },
                },
                {
                  type: "actions",
                  elements: [
                    {
                      type: "button",
                      action_id: "boky_approve",
                      style: "primary",
                      text: { type: "plain_text", text: "Approve" },
                      value: `${valueBase}:approve`,
                    },
                    {
                      type: "button",
                      action_id: "boky_deny",
                      style: "danger",
                      text: { type: "plain_text", text: "Deny" },
                      value: `${valueBase}:deny`,
                    },
                  ],
                },
              ],
            },
            signal,
          });
          trackBotTs(sent.ts);
          return sent.ts ? { externalMessageId: sent.ts } : {};
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          const text = neutralizeSlackMentions(update.text).slice(
            0,
            SLACK_MAX_TEXT,
          );
          await slackApi({
            fetch: fetchFn,
            token: botToken,
            method: "chat.update",
            body: {
              channel: update.externalChatId,
              ts: update.externalMessageId,
              text,
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "plain_text",
                    text: text.slice(0, 3_000),
                    emoji: false,
                  },
                },
              ],
            },
            signal,
          });
        },

        async close() {
          closed = true;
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
