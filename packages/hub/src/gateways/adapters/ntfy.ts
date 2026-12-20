/**
 * ntfy outbound-only adapter (NDJSON `/<topic>/json` stream + HTTP `POST` publish).
 * Zero extra npm dependencies; enforces SSRF / DNS-pinned egress respecting
 * `allowPrivateHost` opt-in. Approvals are notification-only because ntfy does not
 * authenticate publisher identities on subscribed topic events.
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
  openPinnedStream,
  performPinnedRequest,
  readResponseBytesBounded,
  readResponseTextBounded,
  redactErrorMessage,
  sleepAbortable,
  toBodyBytes,
} from "./http.ts";

const NTFY_MAX_TEXT = 4_000;
const NTFY_MAX_CONTROL_BYTES = 128 * 1024;
const NTFY_STREAM_IDLE_MS = 120_000;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_TRACKED_OUTBOUND_IDS = 500;

interface NtfyEvent {
  id?: string;
  time?: number;
  event?: string;
  topic?: string;
  title?: string;
  message?: string;
  user?: string;
  attachment?: {
    name?: string;
    type?: string;
    size?: number;
    url?: string;
  };
}

function getNtfyToken(
  credentials: GatewayRuntimeContext["credentials"],
): string | undefined {
  if (!credentials) return undefined;
  if (credentials.platform !== "ntfy") {
    throw new Error("Invalid credentials platform for ntfy adapter");
  }
  const token = credentials.accessToken?.trim();
  return token ? token : undefined;
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function assertValidTopic(topic: string, label: string): string {
  const trimmed = topic.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error(`Invalid ntfy ${label} topic`);
  }
  return trimmed;
}

export function createNtfyAdapter(): GatewayAdapter {
  return {
    platform: "ntfy",

    async testConnection({
      config,
      credentials,
      allowPrivateHost,
      pinnedFetch,
      lookup,
      signal,
    }) {
      if (config.platform !== "ntfy") {
        throw new Error("Invalid config platform for ntfy adapter");
      }
      const serverUrl = normalizeHttpBaseUrl(config.serverUrl);
      const inboundTopic = assertValidTopic(config.inboundTopic, "inbound");
      assertValidTopic(config.outboundTopic, "outbound");
      const token = getNtfyToken(credentials);

      const req = await performPinnedRequest({
        url: `${serverUrl}/${encodeURIComponent(inboundTopic)}/json?poll=1&since=latest`,
        method: "GET",
        headers: authHeaders(token),
        allowPrivateHost,
        pinnedFetch,
        lookup,
        signal,
        timeoutMs: 15_000,
      });
      try {
        await req.response.body?.cancel().catch(() => {});
        if (!req.response.ok) {
          throw new Error(`ntfy check failed with HTTP ${req.response.status}`);
        }
        return {
          accountLabel: `${new URL(serverUrl).host}/${inboundTopic}`,
        };
      } finally {
        req.dispose();
      }
    },

    async connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle> {
      if (ctx.config.platform !== "ntfy") {
        throw new Error("Invalid config platform for ntfy adapter");
      }
      const serverUrl = normalizeHttpBaseUrl(ctx.config.serverUrl);
      const inboundTopic = assertValidTopic(ctx.config.inboundTopic, "inbound");
      const outboundTopic = assertValidTopic(
        ctx.config.outboundTopic,
        "outbound",
      );
      const token = getNtfyToken(ctx.credentials);
      const secrets = token ? [token] : [];
      const serverOrigin = new URL(serverUrl).origin;
      const accountLabel = `${new URL(serverUrl).host}/${inboundTopic}`;

      const stopController = new AbortController();
      const linked = linkAbortSignals([ctx.signal, stopController.signal]);
      let cursor = ctx.cursor ?? undefined;
      const sentIds = new Set<string>();
      const trackSentId = (id: string | undefined) => {
        if (!id) return;
        sentIds.add(id);
        if (sentIds.size > MAX_TRACKED_OUTBOUND_IDS) {
          const oldest = sentIds.values().next().value;
          if (oldest) sentIds.delete(oldest);
        }
      };

      const processLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev: NtfyEvent;
        try {
          ev = JSON.parse(trimmed) as NtfyEvent;
        } catch {
          return;
        }
        if (ev.event === "open") {
          ctx.onStatus({ status: "connected", accountLabel, error: null });
          return;
        }
        if (ev.event !== "message" || !ev.id) return;
        cursor = ev.id;
        ctx.onSaveCursor(ev.id);

        if (sentIds.has(ev.id)) return;

        const text = (ev.message ?? "").trim();
        const senderId = ev.user?.trim() || "anonymous";

        const attachments: GatewayInboundAttachment[] = [];
        if (ev.attachment?.url) {
          const attUrl = ev.attachment.url;
          let sameOrigin = false;
          try {
            const parsedAtt = new URL(attUrl);
            sameOrigin =
              (parsedAtt.protocol === "https:" ||
                parsedAtt.protocol === "http:") &&
              parsedAtt.username === "" &&
              parsedAtt.password === "" &&
              parsedAtt.origin === serverOrigin;
          } catch {
            sameOrigin = false;
          }
          // Fail closed: only download attachments hosted on the configured ntfy server's
          // own origin. Never send bearer credentials or allowPrivateHost to foreign URLs.
          if (sameOrigin) {
            attachments.push({
              name: ev.attachment.name ?? "attachment",
              declaredMimeType: ev.attachment.type,
              sizeHint: ev.attachment.size,
              download: async (dlSignal) => {
                const dlReq = await performPinnedRequest({
                  url: attUrl,
                  method: "GET",
                  headers: authHeaders(token),
                  allowPrivateHost: ctx.allowPrivateHost,
                  pinnedFetch: ctx.pinnedFetch,
                  lookup: ctx.lookup,
                  signal: dlSignal,
                  timeoutMs: 30_000,
                });
                try {
                  if (
                    dlReq.response.status >= 300 &&
                    dlReq.response.status < 400
                  ) {
                    await dlReq.response.body?.cancel().catch(() => {});
                    throw new Error(
                      `Refusing redirect (${dlReq.response.status}) on ntfy attachment`,
                    );
                  }
                  if (!dlReq.response.ok) {
                    await dlReq.response.body?.cancel().catch(() => {});
                    throw new Error(
                      `ntfy attachment download failed (${dlReq.response.status})`,
                    );
                  }
                  return await readResponseBytesBounded(
                    dlReq.response,
                    MAX_GATEWAY_ATTACHMENT_BYTES,
                    dlReq.signal,
                  );
                } finally {
                  dlReq.dispose();
                }
              },
            });
          }
        }

        if (!text && attachments.length === 0) return;

        const event: GatewayInboundEvent = {
          kind: "message",
          externalEventId: `ntfy_msg:${ev.id}`,
          externalMessageId: ev.id,
          externalChatId: outboundTopic,
          externalThreadId: "",
          chatKind: "dm",
          chatTitle: inboundTopic,
          senderId,
          senderLabel: senderId,
          text,
          mentionedBot: true,
          repliedToBot: false,
          attachments: attachments.length > 0 ? attachments : undefined,
          timestampMs: ev.time ? ev.time * 1000 : ctx.now(),
        };
        await ctx.onInbound(event);
      };

      const streamLoop = (async () => {
        let attempt = 0;
        while (!linked.signal.aborted) {
          ctx.onStatus({
            status: attempt === 0 ? "connecting" : "reconnecting",
            accountLabel,
          });
          let streamDispose: (() => void) | undefined;
          const idleController = new AbortController();
          const streamLinked = linkAbortSignals([
            linked.signal,
            idleController.signal,
          ]);
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          const resetIdleTimer = () => {
            if (idleTimer !== undefined) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              idleController.abort(new Error("ntfy stream idle timeout"));
            }, NTFY_STREAM_IDLE_MS);
          };
          try {
            const params = new URLSearchParams({
              since: cursor ?? String(Math.floor(ctx.now() / 1000)),
            });
            resetIdleTimer();
            const opened = await openPinnedStream({
              url: `${serverUrl}/${encodeURIComponent(inboundTopic)}/json?${params.toString()}`,
              method: "GET",
              headers: authHeaders(token),
              allowPrivateHost: ctx.allowPrivateHost,
              pinnedFetch: ctx.pinnedFetch,
              lookup: ctx.lookup,
              signal: streamLinked.signal,
            });
            streamDispose = opened.dispose;
            const res = opened.response;
            if (res.status === 401 || res.status === 403) {
              await res.body?.cancel().catch(() => {});
              ctx.onStatus({
                status: "error",
                accountLabel,
                error: `ntfy authentication failed (${res.status})`,
              });
              break;
            }
            if (!res.ok || !res.body) {
              await res.body?.cancel().catch(() => {});
              throw new Error(`ntfy stream failed with HTTP ${res.status}`);
            }

            attempt = 0;
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
              while (!streamLinked.signal.aborted) {
                resetIdleTimer();
                const { done, value } = await reader.read();
                if (done) break;
                resetIdleTimer();
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > MAX_LINE_BYTES && !buffer.includes("\n")) {
                  buffer = "";
                  continue;
                }
                let idx = buffer.indexOf("\n");
                while (idx !== -1) {
                  const line = buffer.slice(0, idx);
                  buffer = buffer.slice(idx + 1);
                  await processLine(line);
                  idx = buffer.indexOf("\n");
                }
              }
              if (!streamLinked.signal.aborted && buffer.trim()) {
                await processLine(buffer);
              }
            } finally {
              await reader.cancel().catch(() => {});
              try {
                reader.releaseLock();
              } catch {
                // ignore
              }
            }
          } catch (err) {
            if (linked.signal.aborted) break;
            ctx.onStatus({
              status: "reconnecting",
              accountLabel,
              error: redactErrorMessage(err, secrets),
            });
          } finally {
            if (idleTimer !== undefined) clearTimeout(idleTimer);
            streamDispose?.();
            streamLinked.dispose();
          }
          if (linked.signal.aborted) break;
          await sleepAbortable(backoffDelayMs(attempt++), linked.signal);
        }
      })();

      const publishJson = async (
        payload: Record<string, unknown>,
        signal: AbortSignal,
      ): Promise<string | undefined> => {
        const req = await performPinnedRequest({
          url: serverUrl,
          method: "POST",
          headers: {
            ...authHeaders(token),
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          allowPrivateHost: ctx.allowPrivateHost,
          pinnedFetch: ctx.pinnedFetch,
          lookup: ctx.lookup,
          signal,
          timeoutMs: 20_000,
        });
        try {
          if (!req.response.ok) {
            const text = await readResponseTextBounded(
              req.response,
              4_096,
              req.signal,
            ).catch(() => "");
            throw new Error(
              `ntfy publish failed (${req.response.status}): ${redactErrorMessage(text, secrets)}`,
            );
          }
          const raw = await readResponseTextBounded(
            req.response,
            NTFY_MAX_CONTROL_BYTES,
            req.signal,
          ).catch(() => "");
          const body = raw ? (JSON.parse(raw) as { id?: string }) : {};
          trackSentId(body.id);
          return body.id;
        } finally {
          req.dispose();
        }
      };

      return {
        async sendMessage(msg: GatewayOutboundMessage, signal: AbortSignal) {
          let lastId: string | undefined;
          const targetTopic = msg.externalChatId || outboundTopic;
          if (msg.text.trim().length > 0) {
            const chunks = chunkText(msg.text, NTFY_MAX_TEXT);
            for (const chunk of chunks) {
              lastId = await publishJson(
                { topic: targetTopic, message: chunk },
                signal,
              );
            }
          }
          for (const att of msg.attachments ?? []) {
            const req = await performPinnedRequest({
              url: `${serverUrl}/${encodeURIComponent(targetTopic)}`,
              method: "POST",
              headers: {
                ...authHeaders(token),
                filename: att.name,
                "content-type": att.mediaType || "application/octet-stream",
              },
              body: toBodyBytes(att.bytes),
              allowPrivateHost: ctx.allowPrivateHost,
              pinnedFetch: ctx.pinnedFetch,
              lookup: ctx.lookup,
              signal,
              timeoutMs: 60_000,
            });
            try {
              if (!req.response.ok) {
                await req.response.body?.cancel().catch(() => {});
                throw new Error(
                  `ntfy attachment publish failed (${req.response.status})`,
                );
              }
              const raw = await readResponseTextBounded(
                req.response,
                NTFY_MAX_CONTROL_BYTES,
                req.signal,
              ).catch(() => "");
              const body = raw ? (JSON.parse(raw) as { id?: string }) : {};
              trackSentId(body.id);
              lastId = body.id ?? lastId;
            } finally {
              req.dispose();
            }
          }
          return lastId ? { externalMessageId: lastId } : {};
        },

        async sendApprovalPrompt(
          prompt: GatewayOutboundApprovalPrompt,
          signal: AbortSignal,
        ) {
          // ntfy cannot authenticate inbound publisher identities, so send a plain
          // notification with no clickable approve/deny Actions.
          const targetTopic = prompt.externalChatId || outboundTopic;
          const id = await publishJson(
            {
              topic: targetTopic,
              title: "Approval requested",
              message: prompt.text.slice(0, NTFY_MAX_TEXT),
            },
            signal,
          );
          return id ? { externalMessageId: id } : {};
        },

        async updateApprovalPrompt(
          update: GatewayApprovalCardUpdate,
          signal: AbortSignal,
        ) {
          await publishJson(
            {
              topic: update.externalChatId || outboundTopic,
              title: `Approval ${update.finalStatus}`,
              message: update.text.slice(0, NTFY_MAX_TEXT),
            },
            signal,
          );
        },

        async close() {
          stopController.abort();
          linked.dispose();
          await streamLoop.catch(() => {});
        },
      };
    },
  };
}
