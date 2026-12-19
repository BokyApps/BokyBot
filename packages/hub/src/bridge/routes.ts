/** External Bot Bridge HTTP API under `/api/bridge/v1` (Bearer token auth, SSE replay bounded). */
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import { mcpHandler } from "./mcp.ts";
import {
  type AuthedApp,
  BRIDGE_MAX_TEXT_CHARS,
  BridgeError,
  type BridgeRunView,
  type BridgeService,
  clampTimeout,
  type OutboxItemView,
  type SentMessage,
} from "./service.ts";

export const BRIDGE_PREFIX = "/api/bridge/v1";
export const BRIDGE_BODY_BYTES = BRIDGE_MAX_TEXT_CHARS * 4 + 16 * 1024;
export const BRIDGE_HEARTBEAT_MS = 25_000;
export const BRIDGE_REPLAY_PAGE = 200;
export const BRIDGE_REPLAY_MAX = 1_000;

const NO_STORE = { "cache-control": "no-store" };
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
};
const SSE_MAX_BACKPRESSURE_BYTES = -65_536;
const STREAM_SCRUB_LOOKAHEAD = 128;
const encoder = new TextEncoder();
const REVOKED_PAYLOAD = {
  ok: false,
  error: { code: "revoked", message: "this app's access changed" },
};

export interface BridgeRoutesOptions {
  bridge: BridgeService;
  logger: Logger;
  heartbeatMs?: number;
}

const failure = (c: Context<HubEnv>, e: BridgeError) =>
  c.json(
    { ok: false, error: { code: e.code, message: e.message }, ...e.extra },
    e.status,
    NO_STORE,
  );
const intParam = (raw: string | undefined, fallback: number) => {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};
const boolParam = (raw: string | undefined, fallback: boolean) =>
  raw ? raw === "true" || raw === "1" : fallback;
const sseFrame = (event: string, data: unknown, id?: number) =>
  encoder.encode(
    `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
const closeCtrl = (
  ctrl: ReadableStreamDefaultController<Uint8Array> | undefined,
) => {
  try {
    ctrl?.close();
  } catch {
    // Already cancelled or closed.
  }
};
const clampSurrogateBoundary = (text: string, idx: number) => {
  if (idx <= 0 || idx >= text.length) return idx;
  const prev = text.charCodeAt(idx - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? idx - 1 : idx;
};

async function jsonBody(c: Context<HubEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new BridgeError(400, "invalid", "the body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BridgeError(400, "invalid", "the body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

export function streamRun(
  bridge: Pick<BridgeService, "watchRun"> &
    Partial<Pick<BridgeService, "scrub">>,
  sent: SentMessage,
  timeoutMs: number,
  heartbeatMs: number,
  current: () => BridgeRunView | null,
  signals: { revoked: AbortSignal; request?: AbortSignal } = {
    revoked: new AbortController().signal,
  },
): Response {
  let closed = false;
  let sentText = "";
  const scrub = (s: string) => (bridge.scrub ? bridge.scrub(s) : s);
  const cleanups: (() => void)[] = [];
  const close = () => {
    if (closed) return;
    closed = true;
    for (const fn of cleanups.splice(0)) fn();
  };
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const push = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          ctrl.enqueue(chunk);
        } catch {
          close();
        }
      };
      const end = (event?: string, payload?: unknown) => {
        if (closed) return;
        if (event !== undefined) push(sseFrame(event, payload));
        close();
        closeCtrl(ctrl);
      };
      const growTo = (rawText: string, isFinal = false) => {
        const scrubbed = scrub(rawText);
        if (!scrubbed.startsWith(sentText)) return;
        const targetLen = isFinal
          ? scrubbed.length
          : clampSurrogateBoundary(
              scrubbed,
              Math.max(
                sentText.length,
                scrubbed.length - STREAM_SCRUB_LOOKAHEAD,
              ),
            );
        if (targetLen > sentText.length) {
          const next = scrubbed.slice(0, targetLen);
          push(sseFrame("delta", { text: next.slice(sentText.length) }));
          sentText = next;
        }
      };
      const finish = (rawView: BridgeRunView) => {
        if (closed) return;
        const view: BridgeRunView = {
          ...rawView,
          reply: rawView.reply !== null ? scrub(rawView.reply) : null,
          ...(rawView.error !== undefined
            ? { error: scrub(rawView.error) }
            : {}),
        };
        if (view.reply !== null) growTo(view.reply, true);
        end(view.status === "failed" ? "error" : "done", view);
      };
      try {
        push(
          sseFrame("start", {
            conversationId: sent.conversationId,
            runId: sent.runId,
            messageId: sent.messageId,
          }),
        );
        cleanups.push(
          bridge.watchRun(sent.runId, (m) => growTo(m.text, false)),
        );
        const beat = setInterval(() => {
          if (closed) return;
          if ((ctrl.desiredSize ?? 0) < SSE_MAX_BACKPRESSURE_BYTES) end();
          else push(encoder.encode(": keep-alive\n\n"));
        }, heartbeatMs);
        cleanups.push(() => clearInterval(beat));
        const timer = setTimeout(() => {
          finish(
            current() ?? {
              ok: true,
              status: "running",
              conversationId: sent.conversationId,
              runId: sent.runId,
              messageId: sent.messageId,
              replyMessageId: null,
              reply: null,
            },
          );
        }, timeoutMs);
        cleanups.push(() => clearTimeout(timer));
        const onRevoked = () => end("error", REVOKED_PAYLOAD);
        const onGone = () => close();
        signals.revoked.addEventListener("abort", onRevoked, { once: true });
        cleanups.push(() =>
          signals.revoked.removeEventListener("abort", onRevoked),
        );
        if (signals.request) {
          const req = signals.request;
          req.addEventListener("abort", onGone, { once: true });
          cleanups.push(() => req.removeEventListener("abort", onGone));
        }
        if (signals.revoked.aborted) onRevoked();
        else if (signals.request?.aborted) onGone();
        void sent.done.then(finish, () =>
          finish({
            ok: true,
            status: "failed",
            conversationId: sent.conversationId,
            runId: sent.runId,
            messageId: sent.messageId,
            replyMessageId: null,
            reply: null,
            error: "the run did not finish",
          }),
        );
      } catch {
        end();
      }
    },
    cancel: close,
  });
  return new Response(body, { status: 200, headers: SSE_HEADERS });
}

export function bridgeRoutes(
  options: BridgeRoutesOptions,
): (app: HubApp) => void {
  const { bridge, logger } = options;
  const heartbeatMs = options.heartbeatMs ?? BRIDGE_HEARTBEAT_MS;
  const limit = bodyLimit({
    maxSize: BRIDGE_BODY_BYTES,
    onError: (c) =>
      c.json(
        { ok: false, error: { code: "too_large", message: "body too large" } },
        413,
        NO_STORE,
      ),
  });

  const asApp =
    (
      fn: (c: Context<HubEnv>, app: AuthedApp) => Promise<Response> | Response,
    ) =>
    async (c: Context<HubEnv>): Promise<Response> => {
      const auth = bridge.authenticate(c.req.header("authorization"));
      if (!auth.ok) {
        const res = failure(c, auth.error);
        if (auth.error.status === 401) {
          res.headers.set("www-authenticate", 'Bearer realm="bokybot-bridge"');
        }
        return res;
      }
      try {
        return await fn(c, auth.app);
      } catch (e) {
        if (e instanceof BridgeError) return failure(c, e);
        logger.error("a bridge request failed", { err: e });
        return c.json(
          { ok: false, error: { code: "internal", message: "internal error" } },
          500,
          NO_STORE,
        );
      }
    };

  const botOr404 = (app: AuthedApp, ref: string | undefined) => {
    const bot = ref === undefined ? null : bridge.resolveBot(app, ref);
    if (!bot) throw new BridgeError(404, "bot_not_found", "no such bot");
    return bot;
  };

  return (hub: HubApp) => {
    hub.get(
      `${BRIDGE_PREFIX}/bots`,
      asApp((c, app) =>
        c.json({ ok: true, bots: bridge.listBots(app) }, 200, NO_STORE),
      ),
    );

    hub.post(
      `${BRIDGE_PREFIX}/bots/:bot/messages`,
      limit,
      asApp(async (c, app) => {
        const bot = botOr404(app, c.req.param("bot"));
        const body = await jsonBody(c);
        if (body.wait !== undefined && typeof body.wait !== "boolean") {
          throw new BridgeError(400, "invalid", "wait must be a boolean");
        }
        if (body.stream !== undefined && typeof body.stream !== "boolean") {
          throw new BridgeError(400, "invalid", "stream must be a boolean");
        }
        const timeoutMs = clampTimeout(body.timeoutMs);
        const sent = await bridge.sendMessage(app, bot, {
          text: body.text,
          metadata: body.metadata,
        });
        if (body.stream === true) {
          return streamRun(
            bridge,
            sent,
            timeoutMs,
            heartbeatMs,
            () => {
              try {
                return bridge.getRun(app, sent.runId);
              } catch {
                return null;
              }
            },
            {
              revoked: bridge.revocationSignal(app),
              request: c.req.raw.signal,
            },
          );
        }
        if (body.wait === false) {
          return c.json(
            {
              ok: true,
              status: "queued",
              conversationId: sent.conversationId,
              runId: sent.runId,
            },
            202,
            NO_STORE,
          );
        }
        const view = await bridge.waitFor(app, sent, timeoutMs);
        return c.json(
          {
            ok: true,
            status: view.status,
            conversationId: view.conversationId,
            runId: view.runId,
            messageId: view.replyMessageId ?? sent.messageId,
            reply: view.reply,
            ...(view.error !== undefined ? { error: view.error } : {}),
          },
          200,
          NO_STORE,
        );
      }),
    );

    hub.get(
      `${BRIDGE_PREFIX}/bots/:bot/messages`,
      asApp((c, app) => {
        const bot = botOr404(app, c.req.param("bot"));
        const n = Math.min(
          200,
          Math.max(1, intParam(c.req.query("limit"), 30)),
        );
        return c.json(
          {
            ok: true,
            bot: { id: bot.id, name: bot.name },
            ...bridge.readMessages(app, bot, n),
          },
          200,
          NO_STORE,
        );
      }),
    );

    hub.get(
      `${BRIDGE_PREFIX}/runs/:runId`,
      asApp((c, app) => {
        const view = bridge.getRun(app, c.req.param("runId") ?? "");
        if (!view) throw new BridgeError(404, "run_not_found", "no such run");
        return c.json(view, 200, NO_STORE);
      }),
    );

    hub.get(
      `${BRIDGE_PREFIX}/inbox`,
      asApp((c, app) => {
        const since = intParam(c.req.query("since"), 0);
        const items = bridge.inbox(app, {
          since,
          limit: Math.min(500, Math.max(1, intParam(c.req.query("limit"), 50))),
          unackedOnly: boolParam(c.req.query("unackedOnly"), true),
        });
        return c.json(
          { ok: true, items, nextSince: items.at(-1)?.seq ?? since },
          200,
          NO_STORE,
        );
      }),
    );

    hub.post(
      `${BRIDGE_PREFIX}/inbox/ack`,
      limit,
      asApp(async (c, app) => {
        const body = await jsonBody(c);
        return c.json(
          {
            ok: true,
            acked: bridge.ack(app, { upToSeq: body.upToSeq, ids: body.ids }),
          },
          200,
          NO_STORE,
        );
      }),
    );

    hub.get(
      `${BRIDGE_PREFIX}/events`,
      asApp((c, app) => {
        const lastEventId = c.req.header("last-event-id");
        const since = intParam(
          lastEventId ? lastEventId : c.req.query("since"),
          -1,
        );
        let beat: ReturnType<typeof setInterval> | undefined;
        let closed = false;
        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
        let last = since;
        let replaying = true;
        let overflowed = false;
        const queued: OutboxItemView[] = [];
        const push = (chunk: Uint8Array) => {
          if (closed || !ctrl) return;
          try {
            ctrl.enqueue(chunk);
          } catch {
            close();
          }
        };
        const send = (item: OutboxItemView) =>
          push(sseFrame("message", item, item.seq));
        const close = () => {
          if (closed) return;
          closed = true;
          c.req.raw.signal.removeEventListener("abort", close);
          unsubscribe();
          if (beat !== undefined) {
            clearInterval(beat);
            beat = undefined;
          }
        };
        const unsubscribe = bridge.subscribe(app, {
          push(item) {
            if (replaying) {
              // Bound replay queue allocation; client resumes cleanly via Last-Event-ID.
              if (queued.length < BRIDGE_REPLAY_PAGE) queued.push(item);
              else overflowed = true;
            } else if (item.seq > last) {
              last = item.seq;
              send(item);
            }
          },
          close() {
            close();
            closeCtrl(ctrl);
          },
        });
        c.req.raw.signal.addEventListener("abort", close, { once: true });
        if (c.req.raw.signal.aborted) close();

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            try {
              ctrl = controller;
              if (closed) return closeCtrl(controller);
              push(encoder.encode("retry: 3000\n\n"));
              let more = false;
              if (since >= 0) {
                for (let sent = 0; ; ) {
                  const remaining = BRIDGE_REPLAY_MAX - sent;
                  if (remaining <= 0) {
                    more = true;
                    break;
                  }
                  const pageSize = Math.min(BRIDGE_REPLAY_PAGE, remaining);
                  const page = bridge.inbox(app, {
                    since: Math.max(0, last),
                    limit: pageSize,
                    unackedOnly: true,
                  });
                  for (const item of page) {
                    if (item.seq > last) {
                      last = item.seq;
                      send(item);
                      sent++;
                    }
                  }
                  if (page.length < pageSize) break;
                }
              } else {
                last = bridge.latestSeq(app);
              }
              if (more || overflowed) {
                push(sseFrame("ready", { since: last, more: true }));
                close();
                return closeCtrl(controller);
              }
              replaying = false;
              for (const item of queued.splice(0)) {
                if (item.seq > last) {
                  last = item.seq;
                  send(item);
                }
              }
              push(sseFrame("ready", { since: last }));
              if (closed) return;
              beat = setInterval(() => {
                if (closed) return;
                if (
                  (controller.desiredSize ?? 0) < SSE_MAX_BACKPRESSURE_BYTES
                ) {
                  close();
                  return closeCtrl(controller);
                }
                try {
                  bridge.recheck(app);
                } catch {
                  push(sseFrame("error", REVOKED_PAYLOAD));
                  close();
                  return closeCtrl(controller);
                }
                push(encoder.encode(": keep-alive\n\n"));
              }, heartbeatMs);
            } catch (err) {
              close();
              closeCtrl(controller);
              throw err;
            }
          },
          cancel: close,
        });
        return new Response(body, { status: 200, headers: SSE_HEADERS });
      }),
    );

    hub.post(
      `${BRIDGE_PREFIX}/mcp`,
      limit,
      asApp((c, app) => mcpHandler(bridge, c, app)),
    );
    hub.get(`${BRIDGE_PREFIX}/mcp`, (c) =>
      c.json(
        {
          ok: false,
          error: {
            code: "method_not_allowed",
            message: "POST JSON-RPC 2.0 requests to this endpoint",
          },
        },
        405,
        { ...NO_STORE, allow: "POST" },
      ),
    );
    hub.delete(`${BRIDGE_PREFIX}/mcp`, (c) =>
      c.body(null, 405, { ...NO_STORE, allow: "POST" }),
    );
  };
}
