import {
  type ClientToHub,
  type ConversationId,
  DESKTOP_HELP_TTL_MS,
  type DesktopBoxId,
  type DesktopHelp,
  type DesktopHelpCall,
  type DesktopHelpId,
  type DeviceId,
  ErrorCode,
  isSandboxDesktopBoxId,
  type NodeToHub,
  RpcError,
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
import { createHelpBroker } from "./takeover-broker.ts";

export interface DesktopHelpOptions {
  storage: Pick<Storage, "bots" | "devices">;
  stream: Pick<EventStream, "publish">;
  router: Pick<ToolRouter, "isPendingCall">;
  registry: Pick<NodeRegistry, "get">;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
}

export interface RegisteredDesktopHelpCall extends DesktopHelpCall {
  expectedBoxId?: DesktopBoxId | undefined;
}

export interface DesktopHelpService {
  readonly handler: {
    node: PeerHandler<typeof NodeToHub, NodeConnection>;
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  registerCall(call: RegisteredDesktopHelpCall): void;
  endCall(callId: ToolCallId): void;
  deviceGone(deviceId: DeviceId): void;
  get(helpId: DesktopHelpId): DesktopHelp | undefined;
  listForConversation(
    userId: UserId,
    conversationId: ConversationId,
  ): DesktopHelp[];
  close(): void;
}

export function createDesktopHelp(
  options: DesktopHelpOptions,
): DesktopHelpService {
  return createHelpBroker<
    RegisteredDesktopHelpCall,
    DesktopHelp,
    { callId: ToolCallId; boxId: DesktopBoxId; reason: string }
  >({
    prefix: "desktophelp",
    idKind: "desktopHelp",
    eventType: "desktop.help",
    defaultTtlMs: DESKTOP_HELP_TTL_MS,
    endedMessage: "this hand-off has ended",
    storage: options.storage,
    stream: options.stream,
    router: options.router,
    registry: options.registry,
    logger: options.logger,
    now: options.now,
    ttlMs: options.ttlMs,
    validateOpen: (call, params) => {
      if (call.sandbox === true) {
        if (
          !isSandboxDesktopBoxId(params.boxId) ||
          (call.expectedBoxId !== undefined &&
            params.boxId !== call.expectedBoxId)
        ) {
          throw new RpcError(
            ErrorCode.Forbidden,
            "sandbox hand-off box does not match this bot's sandbox",
          );
        }
        return;
      }
      const device = options.storage.devices.get(call.userId, call.deviceId);
      if (!device || device.revokedAt !== undefined) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "only the device's owner can be asked",
        );
      }
    },
    buildHelp: (id, call, params, createdAt, expiresAt) => ({
      id,
      userId: call.userId,
      runId: call.runId,
      conversationId: call.conversationId,
      botId: call.botId,
      ...(call.sandbox === true
        ? { sandbox: true }
        : { deviceId: call.deviceId }),
      boxId: params.boxId,
      reason: params.reason,
      status: "waiting",
      createdAt,
      expiresAt,
    }),
  });
}
