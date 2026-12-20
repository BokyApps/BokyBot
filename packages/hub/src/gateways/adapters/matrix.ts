/**
 * Matrix Client-Server v3 outbound-only adapter (`/sync` long-polling + REST).
 * Zero extra npm dependencies; enforces SSRF / DNS-pinned egress respecting
 * `allowPrivateHost` opt-in.
 */
import {
  type GatewayAdapter,
  type GatewayApprovalCardUpdate,
  type GatewayInboundAttachment,
  type GatewayInboundEvent,
  type GatewayOutboundApprovalPrompt,
  type GatewayOutboundMessage,
  type GatewayRuntimeContext,
  type GatewaySessionHandle,
  MAX_GATEWAY_ATTACHMENT_BYTES,
} from "./contract.ts";
import {
  backoffDelayMs,
  chunkText,
  linkAbortSignals,
  normalizeHttpBaseUrl,
  performPinnedRequest,
  readResponseBytesBounded,
  readResponseTextBounded,
  redactErrorMessage,
  sleepAbortable,
  toBodyBytes,
} from "./http.ts";

const MATRIX_MAX_TEXT = 12_000;
const MATRIX_MAX_SYNC_BYTES = 10 * 1024 * 1024;
const MATRIX_MAX_CONTROL_BYTES = 256 * 1024;
const MAX_TRACKED_BOT_EVENTS = 500;

interface MatrixSyncEvent {
  event_id?: string;
  sender?: string;
  type?: string;
  origin_server_ts?: number;
  content?: {
    msgtype?: string;
    body?: string;
    url?: string;
    info?: { mimetype?: string; size?: number };
    "m.mentions"?: { user_ids?: string[] };
    "m.relates_to"?: {
      rel_type?: string;
      event_id?: string;
      "m.in_reply_to"?: { event_id?: string };
    };
  };
}

interface MatrixSyncResponse {
  next_batch?: string;
  account_data?: {
    events?: Array<{
      type?: string;
      content?: Record<string, string[]>;
    }>;
  };
  rooms?: {
    join?: Record<
      string,
      {
        summary?: { "m.joined_member_count"?: number };
        timeline?: { events?: MatrixSyncEvent[] };
      }
    >;
  };
}

function getMatrixAccessToken(
  credentials: GatewayRuntimeContext["credentials"],
): string {
  if (credentials?.platform !== "matrix") {
    throw new Error("Matrix access token is missing");
  }
  const token = credentials.accessToken.trim();
  if (!token) throw new Error("Matrix access token is empty");
  return token;
}

function parseMxcUri(
  mxc: string,
): { serverName: string; mediaId: string } | null {
  if (!mxc.startsWith("mxc://")) return null;
  const rest = mxc.slice("mxc://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const serverName = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1);
  if (!serverName || !mediaId || mediaId.includes("..")) return null;
  return { serverName, mediaId };
}

export function createMatrixAdapter(): GatewayAdapter {
  return {
    platform: "matrix",

    async testConnection({
      config,
      credentials,
      allowPrivateHost,
      pinnedFetch,
      lookup,
      signal,
    }) {
      if (config.platform !== "matrix") {
        throw new Error("Invalid config platform for Matrix adapter");
      }
      const baseUrl = normalizeHttpBaseUrl(config.homeserverUrl);
      const token = getMatrixAccessToken(credentials);
      const req = await performPinnedRequest({
        url: `${baseUrl}/_matrix/client/v3/account/whoami`,
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        allowPrivateHost,
        pinnedFetch,
        lookup,
        signal,
        timeoutMs: 15_000,
      });
      try {
        if (!req.response.ok) {
          await req.response.body?.cancel().catch(() => {});
          throw new Error(`Matrix whoami failed (HTTP ${req.response.status})`);
        }
        const text = await readResponseTextBounded(
          req.response,
          MATRIX_MAX_CONTROL_BYTES,
          req.signal,
        );
        const data = JSON.parse(text) as { user_id?: string };
        return { accountLabel: data.user_id ?? config.userId ?? "matrix-bot" };
      } finally {
        req.dispose();
      }
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "matrix") {
        throw new Error("Invalid config platform for Matrix adapter");
      }
      const baseUrl = normalizeHttpBaseUrl(ctx.config.homeserverUrl);
      const token = getMatrixAccessToken(ctx.credentials);
      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);

      ctx.onStatus({ status: "connecting" });
      let botUserId = ctx.config.userId ?? "";
      const whoReq = await performPinnedRequest({
        url: `${baseUrl}/_matrix/client/v3/account/whoami`,
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        allowPrivateHost: ctx.allowPrivateHost,
        pinnedFetch: ctx.pinnedFetch,
        lookup: ctx.lookup,
        signal: linked.signal,
        timeoutMs: 15_000,
      });
      try {
        if (!whoReq.response.ok) {
          await whoReq.response.body?.cancel().catch(() => {});
          throw new Error(`Matrix whoami failed (${whoReq.response.status})`);
        }
        const whoText = await readResponseTextBounded(
          whoReq.response,
          MATRIX_MAX_CONTROL_BYTES,
          whoReq.signal,
        );
        const who = JSON.parse(whoText) as { user_id?: string };
        botUserId = who.user_id ?? ctx.config.userId ?? "";
      } finally {
        whoReq.dispose();
      }
      ctx.onStatus({
        status: "connected",
        accountLabel: botUserId || "matrix-bot",
        error: null,
      });

      let since = ctx.cursor ?? undefined;
      let txnSeq = 0;
      const directRooms = new Set<string>();
      const sentEventIds = new Set<string>();
      const trackEventId = (id: string | undefined) => {
        if (!id) return;
        sentEventIds.add(id);
        if (sentEventIds.size > MAX_TRACKED_BOT_EVENTS) {
          const oldest = sentEventIds.values().next().value;
          if (oldest) sentEventIds.delete(oldest);
        }
      };

      const sendRoomEvent = async (
        roomId: string,
        content: Record<string, unknown>,
        signal: AbortSignal,
      ): Promise<string | undefined> => {
        const txnId = `boky_${ctx.now()}_${++txnSeq}`;
        const url = `${baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
        const req = await performPinnedRequest({
          url,
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(content),
          allowPrivateHost: ctx.allowPrivateHost,
          pinnedFetch: ctx.pinnedFetch,
          lookup: ctx.lookup,
          signal,
          timeoutMs: 20_000,
        });
        try {
          if (!req.response.ok) {
            const body = await readResponseTextBounded(
              req.response,
              4_096,
              req.signal,
            ).catch(() => "");
            throw new Error(
              `Matrix send failed (${req.response.status}): ${redactErrorMessage(body, [token])}`,
            );
          }
          const raw = await readResponseTextBounded(
            req.response,
            MATRIX_MAX_CONTROL_BYTES,
            req.signal,
          );
          const data = JSON.parse(raw) as { event_id?: string };
          trackEventId(data.event_id);
          return data.event_id;
        } finally {
          req.dispose();
        }
      };

      const makeMediaDownloader =
        (mxc: string) => async (dlSignal: AbortSignal) => {
          const parsed = parseMxcUri(mxc);
          if (!parsed) throw new Error("Invalid mxc:// media URI");
          const url = `${baseUrl}/_matrix/client/v1/media/download/${encodeURIComponent(parsed.serverName)}/${encodeURIComponent(parsed.mediaId)}`;
          const req = await performPinnedRequest({
            url,
            method: "GET",
            headers: { authorization: `Bearer ${token}` },
            allowPrivateHost: ctx.allowPrivateHost,
            pinnedFetch: ctx.pinnedFetch,
            lookup: ctx.lookup,
            signal: dlSignal,
            timeoutMs: 30_000,
          });
          try {
            if (req.response.status >= 300 && req.response.status < 400) {
              await req.response.body?.cancel().catch(() => {});
              throw new Error(
                `Refusing redirect (${req.response.status}) on Matrix media`,
              );
            }
            if (!req.response.ok) {
              await req.response.body?.cancel().catch(() => {});
              throw new Error(
                `Matrix media download failed (${req.response.status})`,
              );
            }
            return await readResponseBytesBounded(
              req.response,
              MAX_GATEWAY_ATTACHMENT_BYTES,
              req.signal,
            );
          } finally {
            req.dispose();
          }
        };

      const syncLoop = (async () => {
        let attempt = 0;
        while (!linked.signal.aborted) {
          try {
            const isInitial = since === undefined;
            const filter = isInitial
              ? JSON.stringify({ room: { timeline: { limit: 1 } } })
              : undefined;
            const params = new URLSearchParams({
              timeout: isInitial ? "0" : "30000",
            });
            if (since) params.set("since", since);
            if (filter) params.set("filter", filter);

            let sync: MatrixSyncResponse;
            const syncReq = await performPinnedRequest({
              url: `${baseUrl}/_matrix/client/v3/sync?${params.toString()}`,
              method: "GET",
              headers: { authorization: `Bearer ${token}` },
              allowPrivateHost: ctx.allowPrivateHost,
              pinnedFetch: ctx.pinnedFetch,
              lookup: ctx.lookup,
              signal: linked.signal,
              timeoutMs: isInitial ? 15_000 : 45_000,
            });
            try {
              if (
                syncReq.response.status === 401 ||
                syncReq.response.status === 403
              ) {
                await syncReq.response.body?.cancel().catch(() => {});
                ctx.onStatus({
                  status: "error",
                  accountLabel: botUserId || "matrix-bot",
                  error: `Matrix auth failed (${syncReq.response.status})`,
                });
                break;
              }
              if (!syncReq.response.ok) {
                await syncReq.response.body?.cancel().catch(() => {});
                throw new Error(
                  `Matrix sync failed (${syncReq.response.status})`,
                );
              }
              const syncText = await readResponseTextBounded(
                syncReq.response,
                MATRIX_MAX_SYNC_BYTES,
                syncReq.signal,
              );
              sync = JSON.parse(syncText) as MatrixSyncResponse;
            } finally {
              syncReq.dispose();
            }
            if (attempt > 0) {
              attempt = 0;
              ctx.onStatus({
                status: "connected",
                accountLabel: botUserId || "matrix-bot",
                error: null,
              });
            }

            // Track m.direct rooms so DMs are classified accurately.
            for (const ad of sync.account_data?.events ?? []) {
              if (ad.type === "m.direct" && ad.content) {
                directRooms.clear();
                for (const list of Object.values(ad.content)) {
                  if (Array.isArray(list)) {
                    for (const roomId of list) directRooms.add(roomId);
                  }
                }
              }
            }

            // Skip emitting historical timeline events on the very first sync.
            if (!isInitial) {
              for (const [roomId, roomData] of Object.entries(
                sync.rooms?.join ?? {},
              )) {
                const memberCount = roomData.summary?.["m.joined_member_count"];
                const chatKind =
                  directRooms.has(roomId) || memberCount === 2 ? "dm" : "group";

                for (const ev of roomData.timeline?.events ?? []) {
                  if (ev.type !== "m.room.message" || !ev.event_id) continue;
                  if (!ev.sender || ev.sender === botUserId) continue;
                  const content = ev.content;
                  if (!content) continue;
                  const text = (content.body ?? "").trim();

                  const relates = content["m.relates_to"];
                  const threadRoot =
                    relates?.rel_type === "m.thread"
                      ? (relates.event_id ?? "")
                      : "";
                  const replyToId = relates?.["m.in_reply_to"]?.event_id;

                  const attachments: GatewayInboundAttachment[] = [];
                  if (
                    content.url?.startsWith("mxc://") &&
                    (content.msgtype === "m.image" ||
                      content.msgtype === "m.file" ||
                      content.msgtype === "m.audio" ||
                      content.msgtype === "m.video")
                  ) {
                    attachments.push({
                      name: content.body || "attachment",
                      declaredMimeType: content.info?.mimetype,
                      isVoiceNote: content.msgtype === "m.audio",
                      sizeHint: content.info?.size,
                      download: makeMediaDownloader(content.url),
                    });
                  }
                  if (!text && attachments.length === 0) continue;

                  const mentionedBot =
                    botUserId !== "" &&
                    (content["m.mentions"]?.user_ids?.includes(botUserId) ===
                      true ||
                      text.includes(botUserId));
                  const repliedToBot =
                    replyToId !== undefined && sentEventIds.has(replyToId);

                  const event: GatewayInboundEvent = {
                    kind: "message",
                    externalEventId: `mx_ev:${ev.event_id}`,
                    externalMessageId: ev.event_id,
                    externalChatId: roomId,
                    externalThreadId: threadRoot,
                    chatKind,
                    senderId: ev.sender,
                    senderLabel: ev.sender,
                    text,
                    mentionedBot,
                    repliedToBot,
                    replyToExternalMessageId: replyToId,
                    attachments:
                      attachments.length > 0 ? attachments : undefined,
                    timestampMs: ev.origin_server_ts ?? ctx.now(),
                  };
                  await ctx.onInbound(event);
                }
              }
            }

            if (sync.next_batch) {
              since = sync.next_batch;
              ctx.onSaveCursor(since);
            }
          } catch (err) {
            if (linked.signal.aborted) break;
            ctx.onStatus({
              status: "reconnecting",
              accountLabel: botUserId || "matrix-bot",
              error: redactErrorMessage(err, [token]),
            });
            await sleepAbortable(backoffDelayMs(attempt++), linked.signal);
          }
        }
      })();

      return {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          let lastId: string | undefined;
          const relatesTo = msg.externalThreadId
            ? {
                rel_type: "m.thread",
                event_id: msg.externalThreadId,
                is_falling_back: true,
                ...(msg.replyToExternalMessageId
                  ? {
                      "m.in_reply_to": {
                        event_id: msg.replyToExternalMessageId,
                      },
                    }
                  : {}),
              }
            : msg.replyToExternalMessageId
              ? { "m.in_reply_to": { event_id: msg.replyToExternalMessageId } }
              : undefined;

          if (msg.text.trim().length > 0) {
            const chunks = chunkText(msg.text, MATRIX_MAX_TEXT);
            for (const chunk of chunks) {
              lastId = await sendRoomEvent(
                msg.externalChatId,
                {
                  msgtype: "m.text",
                  body: chunk,
                  ...(relatesTo ? { "m.relates_to": relatesTo } : {}),
                },
                signal,
              );
            }
          }

          for (const att of msg.attachments ?? []) {
            const upUrl = `${baseUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(att.name)}`;
            const upReq = await performPinnedRequest({
              url: upUrl,
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": att.mediaType || "application/octet-stream",
              },
              body: toBodyBytes(att.bytes),
              allowPrivateHost: ctx.allowPrivateHost,
              pinnedFetch: ctx.pinnedFetch,
              lookup: ctx.lookup,
              signal,
              timeoutMs: 60_000,
            });
            let up: { content_uri?: string };
            try {
              if (!upReq.response.ok) {
                await upReq.response.body?.cancel().catch(() => {});
                throw new Error(
                  `Matrix media upload failed (${upReq.response.status})`,
                );
              }
              const upText = await readResponseTextBounded(
                upReq.response,
                MATRIX_MAX_CONTROL_BYTES,
                upReq.signal,
              );
              up = JSON.parse(upText) as { content_uri?: string };
            } finally {
              upReq.dispose();
            }
            if (!up.content_uri) {
              throw new Error("Matrix media upload did not return content_uri");
            }
            const msgtype = att.mediaType.startsWith("image/")
              ? "m.image"
              : att.mediaType.startsWith("audio/")
                ? "m.audio"
                : att.mediaType.startsWith("video/")
                  ? "m.video"
                  : "m.file";
            lastId = await sendRoomEvent(
              msg.externalChatId,
              {
                msgtype,
                body: att.name,
                url: up.content_uri,
                info: {
                  mimetype: att.mediaType,
                  size: att.bytes.byteLength,
                },
                ...(relatesTo ? { "m.relates_to": relatesTo } : {}),
              },
              signal,
            );
          }
          return lastId ? { externalMessageId: lastId } : {};
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          const id = await sendRoomEvent(
            prompt.externalChatId,
            {
              msgtype: "m.text",
              body: prompt.text.slice(0, MATRIX_MAX_TEXT),
              ...(prompt.externalThreadId
                ? {
                    "m.relates_to": {
                      rel_type: "m.thread",
                      event_id: prompt.externalThreadId,
                      is_falling_back: true,
                    },
                  }
                : {}),
            },
            signal,
          );
          return id ? { externalMessageId: id } : {};
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          await sendRoomEvent(
            update.externalChatId,
            {
              msgtype: "m.notice",
              body: update.text.slice(0, MATRIX_MAX_TEXT),
              ...(update.externalThreadId
                ? {
                    "m.relates_to": {
                      rel_type: "m.thread",
                      event_id: update.externalThreadId,
                      is_falling_back: true,
                    },
                  }
                : {}),
            },
            signal,
          );
        },

        async close() {
          stopController.abort();
          linked.dispose();
          await syncLoop.catch(() => {});
        },
      };
    },
  };
}
