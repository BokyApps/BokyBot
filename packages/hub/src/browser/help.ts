import {
  BROWSER_HELP_TTL_MS,
  type BrowserHelp,
  type BrowserHelpCall,
  type BrowserHelpId,
  type ClientToHub,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  type NodeToHub,
  RpcError,
  type TakeoverFrame,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import {
  type BrokerContext,
  type BrokerSession,
  createHelpBroker,
  NODE_WATCH_TIMEOUT_MS,
} from "../desktop/takeover-broker.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { NodeRegistry } from "../nodes/registry.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";

const NODE_INPUT_TIMEOUT_MS = 3_000;

export interface BrowserHelpOptions {
  storage: Pick<Storage, "bots" | "runs">;
  stream: Pick<EventStream, "publish">;
  router: Pick<ToolRouter, "isPendingCall">;
  registry: Pick<NodeRegistry, "get">;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
}

export interface BrowserHelpService {
  readonly handler: {
    node: PeerHandler<typeof NodeToHub, NodeConnection>;
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  registerCall(call: BrowserHelpCall): void;
  endCall(callId: ToolCallId): void;
  deviceGone(deviceId: DeviceId): void;
  get(helpId: BrowserHelpId): BrowserHelp | undefined;
  listForConversation(
    userId: UserId,
    conversationId: ConversationId,
  ): BrowserHelp[];
  close(): void;
}

export function createBrowserHelp(
  options: BrowserHelpOptions,
): BrowserHelpService {
  const unwatch = (
    ctx: BrokerContext<BrowserHelpCall, BrowserHelp>,
    session: BrokerSession<BrowserHelpCall, BrowserHelp>,
  ): void => {
    session.viewer = undefined;
    if (session.help.status === "watching") {
      session.help = { ...session.help, status: "waiting" };
      ctx.publish(session.help);
    }
    const node = ctx.live(session.help.deviceId);
    if (!node || session.ended) return;
    void node.conn
      .request(
        "takeover.unwatch",
        { callId: session.call.callId, helpId: session.help.id },
        { timeoutMs: NODE_WATCH_TIMEOUT_MS },
      )
      .catch(() => {});
  };

  return createHelpBroker<
    BrowserHelpCall,
    BrowserHelp,
    { callId: ToolCallId; host: string; reason: string }
  >({
    prefix: "takeover",
    idKind: "browserHelp",
    eventType: "browser.help",
    defaultTtlMs: BROWSER_HELP_TTL_MS,
    endedMessage: "this handover has ended",
    storage: options.storage,
    stream: options.stream,
    router: options.router,
    registry: options.registry,
    logger: options.logger,
    now: options.now,
    ttlMs: options.ttlMs,
    requireViewerOnFinish: true,
    buildHelp: (id, call, params, createdAt, expiresAt) => ({
      id,
      userId: call.userId,
      runId: call.runId,
      conversationId: call.conversationId,
      botId: call.botId,
      deviceId: call.deviceId,
      host: params.host,
      reason: params.reason,
      status: "waiting",
      createdAt,
      expiresAt,
    }),
    onEnd: (session, reason) => {
      const viewer = session.viewer;
      session.viewer = undefined;
      viewer?.notify("takeover.ended", { helpId: session.help.id, reason });
    },
    onClientClose: (conn, ctx) => {
      for (const session of [...ctx.sessions.values()]) {
        if (session.viewer === conn) unwatch(ctx, session);
      }
    },
    extraNodeMethods: (ctx) => ({
      "takeover.frame": (conn, params) => {
        const session = ctx.sessions.get(params.helpId);
        if (
          !session ||
          session.ended ||
          session.help.deviceId !== conn.identity.deviceId ||
          session.call.callId !== params.callId ||
          session.help.status !== "watching" ||
          session.viewer === undefined ||
          params.seq <= session.lastSeq
        ) {
          return;
        }
        session.lastSeq = params.seq;
        const frame: TakeoverFrame = {
          helpId: params.helpId,
          seq: params.seq,
          data: params.data,
          width: params.width,
          height: params.height,
        };
        if (!session.viewer.notify("takeover.frame", frame)) {
          unwatch(ctx, session);
        }
      },
    }),
    extraClientMethods: (ctx) => ({
      "takeover.start": async (conn, params) => {
        const session = ctx.forViewer(conn, params.helpId);
        const node = ctx.live(session.help.deviceId);
        if (!node) {
          throw new RpcError(ErrorCode.Conflict, "the device is offline");
        }
        if (session.viewer && session.viewer !== conn) {
          session.viewer.notify("takeover.ended", {
            helpId: session.help.id,
            reason: "replaced",
          });
        }
        session.viewer = conn;
        session.help = { ...session.help, status: "watching" };
        ctx.publish(session.help);
        try {
          await node.conn.request(
            "takeover.watch",
            {
              callId: session.call.callId,
              helpId: session.help.id,
              viewport: params.viewport,
            },
            { timeoutMs: NODE_WATCH_TIMEOUT_MS },
          );
        } catch {
          if (session.viewer === conn) session.viewer = undefined;
          session.help = { ...session.help, status: "waiting" };
          ctx.publish(session.help);
          throw new RpcError(
            ErrorCode.Conflict,
            "the page could not be shown right now",
          );
        }
        return { help: session.help };
      },
      "takeover.input": async (conn, params) => {
        const session = ctx.forViewer(conn, params.helpId);
        if (session.viewer !== conn) {
          throw new RpcError(
            ErrorCode.Conflict,
            "this page is not being watched",
          );
        }
        const node = ctx.live(session.help.deviceId);
        if (!node) {
          throw new RpcError(ErrorCode.Conflict, "the device is offline");
        }
        try {
          await node.conn.request(
            "takeover.input",
            {
              callId: session.call.callId,
              helpId: session.help.id,
              event: params.event,
            },
            { timeoutMs: NODE_INPUT_TIMEOUT_MS },
          );
        } catch (error) {
          if (error instanceof RpcError && error.code === ErrorCode.NotFound) {
            ctx.end(session, "expired", "run_ended", false);
            throw new RpcError(ErrorCode.Conflict, "this handover has ended");
          }
          throw new RpcError(ErrorCode.Internal, "the page did not take that");
        }
        return { ok: true as const };
      },
      "takeover.leave": (conn, params) => {
        const session = ctx.forViewer(conn, params.helpId);
        if (session.viewer === conn) unwatch(ctx, session);
        return { ok: true as const };
      },
    }),
  });
}
