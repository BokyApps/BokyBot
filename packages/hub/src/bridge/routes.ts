/**
 * External Bot Bridge: the HTTP API an external app calls, under `/api/bridge/v1`.
 *
 *   GET  /bots                     the allow-listed bots
 *   POST /bots/:bot/messages       send a message (wait / async / SSE stream)
 *   GET  /bots/:bot/messages       the dedicated thread's recent messages
 *   GET  /runs/:runId              one of this app's runs
 *   GET  /inbox                    the outbox: replies and bot-initiated messages
 *   POST /inbox/ack                acknowledge outbox items
 *   GET  /events                   live outbox items over SSE (resumable)
 *   POST /mcp                      the same, as an MCP server (`mcp.ts`)
 *
 * The credential is the app's own bearer token (`Authorization: Bearer boky_ext_…`), never
 * a session cookie, so no browser page can ride on it and no CSRF check is needed. Every
 * response is `no-store`; a bot outside the allowlist is 404, the same as an unknown one.
 */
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
/** A JSON body larger than this is refused before it is parsed. */
export const BRIDGE_BODY_BYTES = BRIDGE_MAX_TEXT_CHARS * 4 + 16 * 1024;
/** A comment line on every SSE stream this often, so proxies keep it open. */
export const BRIDGE_HEARTBEAT_MS = 25_000;
/** `/events` replays unacknowledged items in pages this size... */
export const BRIDGE_REPLAY_PAGE = 200;
/**
 * ...and at most this many per connection. Past it the stream sends `ready` with
 * `more: true` and ends, so the client reconnects (`Last-Event-ID`) for the next batch.
 */
export const BRIDGE_REPLAY_MAX = 1_000;

const NO_STORE = { "cache-control": "no-store" };
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
};

export interface BridgeRoutesOptions {
  bridge: BridgeService;
  logger: Logger;
  /** Test hook: the heartbeat interval. */
  heartbeatMs?: number;
}

function failure(c: Context<HubEnv>, e: BridgeError): Response {
  return c.json(
    { ok: false, error: { code: e.code, message: e.message }, ...e.extra },
    e.status,
    NO_STORE,
  );
}

/** A non-negative integer query parameter, or the default. */
function intParam(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function boolParam(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  return raw === "true" || raw === "1";
}

const encoder = new TextEncoder();
function sseFrame(event: string, data: unknown, id?: number): Uint8Array {
  return encoder.encode(
    `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

/** Reads a JSON object body; a malformed or non-object body is a 400. */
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

/** Backpressure ceiling (64 KiB) before dropping a stalled SSE consumer. */
const SSE_MAX_BACKPRESSURE_BYTES = -65_536;
/** Holdback window so secrets split across chunk boundaries are scrubbed before emitting deltas. */
const STREAM_SCRUB_LOOKAHEAD = 128;

function clampSurrogateBoundary(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx;
  const prev = text.charCodeAt(idx - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? idx - 1 : idx;
}

/**
 * A run's answer as an SSE stream: `start`, then `delta`s as the answer grows, then `done`
 * (or `error` when the run failed). A stream that outlasts `timeoutMs` ends with `done` and
 * status `running`; the app reads the rest from `/runs/:runId` or its inbox.
 *
 * B4: the stream ends with `error` (`revoked`) the moment the app's access changes, and
 * every listener is detached when the client goes away (`requestSignal`).
 */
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
      try {
        const push = (chunk: Uint8Array) => {
          if (closed) return;
          try {
            ctrl.enqueue(chunk);
          } catch {
            close();
          }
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
            const nextPrefix = scrubbed.slice(0, targetLen);
            push(
              sseFrame("delta", { text: nextPrefix.slice(sentText.length) }),
            );
            sentText = nextPrefix;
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
          push(sseFrame(view.status === "failed" ? "error" : "done", view));
          close();
          try {
            ctrl.close();
          } catch {
            // Already cancelled by the client.
          }
        };
        push(
          sseFrame("start", {
            conversationId: sent.conversationId,
            runId: sent.runId,
            messageId: sent.messageId,
          }),
        );
        cleanups.push(
          bridge.watchRun(sent.runId, (message) => growTo(message.text, false)),
        );
        const beat = setInterval(() => {
          if (closed) return;
          if ((ctrl.desiredSize ?? 0) < SSE_MAX_BACKPRESSURE_BYTES) {
            close();
            try {
              ctrl.close();
            } catch {
              // Already closed.
            }
            return;
          }
          push(encoder.encode(": keep-alive\n\n"));
        }, heartbeatMs);
        cleanups.push(() => clearInterval(beat));
        const timer = setTimeout(() => {
          const view = current();
          finish(
            view ?? {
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
        const onRevoked = () => {
          if (closed) return;
          push(
            sseFrame("error", {
              ok: false,
              error: { code: "revoked", message: "this app's access changed" },
            }),
          );
          close();
          try {
            ctrl.close();
          } catch {
            // Already cancelled by the client.
          }
        };
        const onGone = () => close();
        signals.revoked.addEventListener("abort", onRevoked, { once: true });
        cleanups.push(() =>
          signals.revoked.removeEventListener("abort", onRevoked),
        );
        if (signals.request) {
          const request = signals.request;
          request.addEventListener("abort", onGone, { once: true });
          cleanups.push(() => request.removeEventListener("abort", onGone));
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
        close();
        try {
          ctrl.close();
        } catch {
          // Ignore.
        }
      }
    },
    cancel() {
      close();
    },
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

  /** Runs `fn` as the authenticated app, mapping refusals to their status. */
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
        const wait = body.wait !== false;
        const stream = body.stream === true;
        const timeoutMs = clampTimeout(body.timeoutMs);
        const sent = await bridge.sendMessage(app, bot, {
          text: body.text,
          metadata: body.metadata,
        });
        if (stream) {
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
        if (!wait) {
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
        const read = bridge.readMessages(app, bot, n);
        return c.json(
          {
            ok: true,
            bot: { id: bot.id, name: bot.name },
            conversationId: read.conversationId,
            messages: read.messages,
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
        const items = bridge.inbox(app, {
          since: intParam(c.req.query("since"), 0),
          limit: Math.min(500, Math.max(1, intParam(c.req.query("limit"), 50))),
          unackedOnly: boolParam(c.req.query("unackedOnly"), true),
        });
        return c.json(
          {
            ok: true,
            items,
            nextSince: items.at(-1)?.seq ?? intParam(c.req.query("since"), 0),
          },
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
        const acked = bridge.ack(app, { upToSeq: body.upToSeq, ids: body.ids });
        return c.json({ ok: true, acked }, 200, NO_STORE);
      }),
    );

    hub.get(
      `${BRIDGE_PREFIX}/events`,
      asApp((c, app) => {
        const lastEventId = c.req.header("last-event-id");
        const since = intParam(
          lastEventId !== undefined && lastEventId !== ""
            ? lastEventId
            : c.req.query("since"),
          -1,
        );
        let beat: ReturnType<typeof setInterval> | undefined;
        let closed = false;
        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
        let last = since;
        // Subscribe first (and before the response, so a refusal such as too many streams
        // is a plain error), then replay, so nothing committed in between is lost; anything
        // replayed is skipped when it also arrives live.
        const queued: OutboxItemView[] = [];
        let replaying = true;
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
        const unsubscribe = bridge.subscribe(app, {
          push(item) {
            if (replaying) queued.push(item);
            else if (item.seq > last) {
              last = item.seq;
              send(item);
            }
          },
          close() {
            close();
            try {
              ctrl?.close();
            } catch {
              // Already closed.
            }
          },
        });
        function close() {
          if (closed) return;
          closed = true;
          c.req.raw.signal.removeEventListener("abort", close);
          unsubscribe();
          if (beat !== undefined) {
            clearInterval(beat);
            beat = undefined;
          }
        }
        c.req.raw.signal.addEventListener("abort", close, { once: true });
        if (c.req.raw.signal.aborted) {
          close();
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            try {
              ctrl = controller;
              if (closed) {
                try {
                  controller.close();
                } catch {
                  // Ignore.
                }
                return;
              }
              push(encoder.encode("retry: 3000\n\n"));
              let more = false;
              if (since >= 0) {
                // Everything after `since` the app hasn't acknowledged, in pages, up to a
                // bound. Without `since` or `Last-Event-ID` the stream is live only.
                for (let sent = 0; ; ) {
                  if (sent >= BRIDGE_REPLAY_MAX) {
                    more = true;
                    break;
                  }
                  const page = bridge.inbox(app, {
                    since: last < 0 ? 0 : last,
                    limit: BRIDGE_REPLAY_PAGE,
                    unackedOnly: true,
                  });
                  for (const item of page) {
                    if (item.seq > last) {
                      last = item.seq;
                      send(item);
                      sent++;
                    }
                  }
                  if (page.length < BRIDGE_REPLAY_PAGE) break;
                }
              } else {
                last = bridge.latestSeq(app);
              }
              if (more) {
                // Live items would skip what is left, so this connection ends here instead.
                push(sseFrame("ready", { since: last, more: true }));
                close();
                try {
                  controller.close();
                } catch {
                  // Ignore.
                }
                return;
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
                  try {
                    controller.close();
                  } catch {
                    // Ignore.
                  }
                  return;
                }
                try {
                  bridge.recheck(app);
                } catch {
                  push(
                    sseFrame("error", {
                      ok: false,
                      error: {
                        code: "revoked",
                        message: "this app's access changed",
                      },
                    }),
                  );
                  close();
                  try {
                    controller.close();
                  } catch {
                    // Ignore.
                  }
                  return;
                }
                push(encoder.encode(": keep-alive\n\n"));
              }, heartbeatMs);
            } catch (err) {
              close();
              try {
                controller.close();
              } catch {
                // Ignore.
              }
              throw err;
            }
          },
          cancel() {
            close();
          },
        });
        return new Response(body, { status: 200, headers: SSE_HEADERS });
      }),
    );

    // MCP (Streamable HTTP): JSON-RPC over POST. No server-initiated stream is offered.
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
