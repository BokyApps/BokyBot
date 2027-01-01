import {
  type ClientToHub,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  type NodeToHub,
  newId,
  RpcError,
  type TakeoverEndReason,
  type TakeoverOutcome,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { NodeRegistry } from "../nodes/registry.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";

export const NODE_WATCH_TIMEOUT_MS = 5_000;
const NODE_FINISH_TIMEOUT_MS = 5_000;
const MAX_REGISTERED_CALLS = 4_096;

export type HelpStatus =
  | "waiting"
  | "watching"
  | "done"
  | "cancelled"
  | "expired";
export interface BaseHelpCall {
  callId: ToolCallId;
  userId: UserId;
  runId: string;
  conversationId: string;
  botId: string;
  deviceId: DeviceId;
  unattended?: boolean | undefined;
  sandbox?: boolean | undefined;
}
export interface BaseHelp {
  id: string;
  userId: UserId;
  deviceId?: DeviceId | undefined;
  status: HelpStatus;
  expiresAt: number;
}
export interface BrokerSession<
  TCall extends BaseHelpCall,
  THelp extends BaseHelp,
> {
  help: THelp;
  call: TCall;
  viewer: ClientConnection | undefined;
  lastSeq: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: boolean;
}
export interface BrokerContext<
  TCall extends BaseHelpCall,
  THelp extends BaseHelp,
> {
  sessions: Map<string, BrokerSession<TCall, THelp>>;
  live: (deviceId: DeviceId) => ReturnType<NodeRegistry["get"]>;
  publish: (help: THelp) => void;
  end: (
    s: BrokerSession<TCall, THelp>,
    st: HelpStatus,
    r: TakeoverEndReason,
    tell: boolean,
  ) => void;
  forViewer: (c: ClientConnection, id: string) => BrokerSession<TCall, THelp>;
}

export const statusForOutcome = (o: TakeoverOutcome) =>
  o === "done" ? "done" : o === "cancel" ? "cancelled" : "expired";

export function createHelpBroker<
  TCall extends BaseHelpCall,
  THelp extends BaseHelp,
  TOpenParams extends { callId: ToolCallId },
>(config: {
  prefix: "takeover" | "desktophelp";
  idKind: "browserHelp" | "desktopHelp";
  eventType: "browser.help" | "desktop.help";
  defaultTtlMs: number;
  endedMessage: string;
  storage: Pick<Storage, "bots">;
  stream: Pick<EventStream, "publish">;
  router: Pick<ToolRouter, "isPendingCall">;
  registry: Pick<NodeRegistry, "get">;
  logger: Logger;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  validateOpen?: (call: TCall, params: TOpenParams) => void;
  buildHelp: (
    id: THelp["id"],
    call: TCall,
    params: TOpenParams,
    at: number,
    expiresAt: number,
  ) => THelp;
  onEnd?: (s: BrokerSession<TCall, THelp>, r: TakeoverEndReason) => void;
  requireViewerOnFinish?: boolean;
  extraNodeMethods?: (
    ctx: BrokerContext<TCall, THelp>,
  ) => PeerHandler<typeof NodeToHub, NodeConnection>["methods"];
  extraClientMethods?: (
    ctx: BrokerContext<TCall, THelp>,
  ) => PeerHandler<typeof ClientToHub, ClientConnection>["methods"];
  onClientClose?: (
    conn: ClientConnection,
    ctx: BrokerContext<TCall, THelp>,
  ) => void;
}) {
  const now = config.now ?? Date.now;
  const ttlMs = config.ttlMs ?? config.defaultTtlMs;
  const registered = new Map<ToolCallId, TCall>();
  const sessions = new Map<string, BrokerSession<TCall, THelp>>();
  const byCall = new Map<ToolCallId, string>();
  const live = (id: DeviceId) => config.registry.get(id);

  const publish = (help: THelp) => {
    try {
      config.stream.publish(help.userId, {
        type: config.eventType,
        data: { help },
      } as never);
    } catch (e) {
      config.logger.debug(`could not publish ${config.eventType}`, {
        helpId: help.id,
        error: e instanceof Error ? e.name : typeof e,
      });
    }
  };

  const end = (
    s: BrokerSession<TCall, THelp>,
    status: HelpStatus,
    reason: TakeoverEndReason,
    tellNode: boolean,
  ) => {
    if (s.ended) return;
    s.ended = true;
    if (s.timer !== undefined) clearTimeout(s.timer);
    s.help = { ...s.help, status };
    sessions.delete(s.help.id);
    byCall.delete(s.call.callId);
    publish(s.help);
    config.onEnd?.(s, reason);
    if (tellNode) {
      live(s.call.deviceId)
        ?.conn.request(
          `${config.prefix}.finish` as "takeover.finish",
          {
            callId: s.call.callId,
            helpId: s.help.id as never,
            outcome:
              status === "done"
                ? "done"
                : status === "cancelled"
                  ? "cancel"
                  : "expired",
          },
          { timeoutMs: NODE_FINISH_TIMEOUT_MS },
        )
        .catch(() => {});
    }
  };

  const forViewer = (conn: ClientConnection, helpId: string) => {
    const s = sessions.get(helpId);
    if (!s || s.help.userId !== conn.identity.userId) {
      throw new RpcError(ErrorCode.NotFound, "not found");
    }
    if (s.ended || now() > s.help.expiresAt) {
      end(s, "expired", "expired", true);
      throw new RpcError(ErrorCode.Conflict, config.endedMessage);
    }
    return s;
  };

  const ctx: BrokerContext<TCall, THelp> = {
    sessions,
    live,
    publish,
    end,
    forViewer,
  };

  const nodeMethods = {
    [`${config.prefix}.open`]: (conn: NodeConnection, params: TOpenParams) => {
      const deviceId = conn.identity.deviceId;
      const node = live(deviceId);
      if (!node || node.conn !== conn) {
        throw new RpcError(ErrorCode.Forbidden, "not this device's connection");
      }
      const call = registered.get(params.callId);
      if (!call || call.deviceId !== deviceId) {
        throw new RpcError(ErrorCode.NotFound, "not found");
      }
      if (!config.router.isPendingCall(deviceId, params.callId)) {
        throw new RpcError(ErrorCode.Conflict, "the call is not running");
      }
      if (call.unattended) {
        throw new RpcError(ErrorCode.Forbidden, "a routine has nobody to ask");
      }
      const bot = config.storage.bots.getVisible(
        call.userId,
        call.botId as never,
      );
      if (!bot || (call.sandbox !== true && bot.userId !== call.userId)) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "only the bot's owner can be asked",
        );
      }
      config.validateOpen?.(call, params);
      const existing = byCall.get(call.callId);
      if (existing !== undefined) {
        const s = sessions.get(existing);
        if (!s || s.ended)
          throw new RpcError(ErrorCode.Conflict, "already asked");
        return { helpId: s.help.id, expiresAt: s.help.expiresAt };
      }
      const at = now();
      const id = newId(config.idKind) as THelp["id"];
      const help = config.buildHelp(id, call, params, at, at + ttlMs);
      const s: BrokerSession<TCall, THelp> = {
        help,
        call,
        viewer: undefined,
        lastSeq: -1,
        timer: undefined,
        ended: false,
      };
      sessions.set(help.id, s);
      byCall.set(call.callId, help.id);
      s.timer = setTimeout(
        () => end(s, "expired", "expired", true),
        Math.max(0, help.expiresAt - now()),
      );
      s.timer.unref?.();
      publish(help);
      config.logger.info(`opened ${config.eventType}`, {
        helpId: help.id,
        deviceId,
        botId: call.botId,
      });
      return { helpId: help.id, expiresAt: help.expiresAt };
    },
    [`${config.prefix}.closed`]: (
      conn: NodeConnection,
      params: { callId: ToolCallId; helpId: string; outcome: TakeoverOutcome },
    ) => {
      const s = sessions.get(params.helpId);
      if (
        s &&
        s.help.deviceId === conn.identity.deviceId &&
        s.call.callId === params.callId
      ) {
        const status = statusForOutcome(params.outcome);
        end(s, status, status, false);
      }
      return { ok: true as const };
    },
    ...config.extraNodeMethods?.(ctx),
  } as unknown as PeerHandler<typeof NodeToHub, NodeConnection>["methods"];

  const clientMethods = {
    [`${config.prefix}.finish`]: async (
      conn: ClientConnection,
      params: { helpId: string; outcome: "done" | "cancel" },
    ) => {
      const s = forViewer(conn, params.helpId);
      if (config.requireViewerOnFinish && s.viewer !== conn) {
        throw new RpcError(
          ErrorCode.Conflict,
          "this page is not being watched",
        );
      }
      const outcome = params.outcome === "done" ? "done" : "cancel";
      const node = live(s.call.deviceId);
      if (node) {
        await node.conn
          .request(
            `${config.prefix}.finish` as "takeover.finish",
            { callId: s.call.callId, helpId: s.help.id as never, outcome },
            { timeoutMs: NODE_FINISH_TIMEOUT_MS },
          )
          .catch(() =>
            config.logger.debug(`node did not take ${config.prefix}.finish`, {
              helpId: s.help.id,
            }),
          );
      }
      const status = statusForOutcome(outcome);
      end(s, status, status, false);
      return { ok: true as const };
    },
    ...config.extraClientMethods?.(ctx),
  } as unknown as PeerHandler<typeof ClientToHub, ClientConnection>["methods"];

  const dropDevice = (deviceId: DeviceId) => {
    for (const s of [...sessions.values()]) {
      if (s.help.deviceId === deviceId) end(s, "expired", "device_gone", false);
    }
  };

  return {
    handler: {
      node: {
        onClose: (c) => dropDevice(c.identity.deviceId),
        ...(nodeMethods ? { methods: nodeMethods } : {}),
      } satisfies PeerHandler<typeof NodeToHub, NodeConnection>,
      client: {
        ...(config.onClientClose
          ? { onClose: (c) => config.onClientClose?.(c, ctx) }
          : {}),
        ...(clientMethods ? { methods: clientMethods } : {}),
      } satisfies PeerHandler<typeof ClientToHub, ClientConnection>,
    },
    registerCall(call: TCall) {
      registered.set(call.callId, call);
      while (registered.size > MAX_REGISTERED_CALLS) {
        const oldest = registered.keys().next().value;
        if (oldest === undefined) break;
        registered.delete(oldest);
      }
    },
    endCall(callId: ToolCallId) {
      registered.delete(callId);
      const id = byCall.get(callId);
      const s = id === undefined ? undefined : sessions.get(id);
      if (s) end(s, "cancelled", "run_ended", false);
    },
    deviceGone: dropDevice,
    get: (id: THelp["id"]): THelp | undefined => sessions.get(id)?.help,
    listForConversation(
      userId: UserId,
      conversationId: ConversationId,
    ): THelp[] {
      const out: THelp[] = [];
      for (const s of sessions.values()) {
        if (
          !s.ended &&
          s.help.userId === userId &&
          s.call.conversationId === conversationId &&
          (s.help.status === "waiting" || s.help.status === "watching")
        ) {
          out.push(s.help);
        }
      }
      return out;
    },
    close() {
      for (const s of [...sessions.values()]) {
        if (s.timer !== undefined) clearTimeout(s.timer);
        s.ended = true;
      }
      sessions.clear();
      byCall.clear();
      registered.clear();
    },
  };
}
