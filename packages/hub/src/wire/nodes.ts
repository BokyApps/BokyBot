/** RF-12: Hub signing key, Hub-as-node, node service, browser/desktop help, desktop broker, pairing. */
import { join } from "node:path";
import {
  type HubFeature,
  toolCallSigningInput,
  type UserId,
} from "@bokybot/protocol";
import type { Accounts } from "../accounts/index.ts";
import type { Approvals } from "../approvals/service.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { createBrowserHelp } from "../browser/index.ts";
import { hubPageOrigin } from "../config.ts";
import { createDesktopHelp } from "../desktop/help.ts";
import { createDesktop, type DesktopService } from "../desktop/index.ts";
import { assertFeature } from "../features.ts";
import {
  createHubNode,
  HUB_NODE_HOME,
  hubNodeCommand,
} from "../nodes/hub-device.ts";
import { createNodeService, type NodeService } from "../nodes/index.ts";
import {
  createScreenPreview,
  type ScreenPreviewService,
} from "../nodes/screen-preview.ts";
import {
  createTerminalSessions,
  type TerminalSessions,
} from "../nodes/terminal-sessions.ts";
import { createPairing, loadHubKey } from "../pairing/index.ts";
import {
  type ResolvedSandboxHost,
  resolveSandboxHost,
  type SandboxHostDeps,
} from "../sandbox/host.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireNodesDeps extends WireContext {
  boot: WireStorage;
  approvals: Approvals;
  accounts: () => Accounts;
  toolTimeoutMs?: number;
  /** Returns the live bound port (handles ephemeral `BOKY_PORT=0`). */
  livePort?: () => number;
}

export interface WireNodes {
  hubKey: Awaited<ReturnType<typeof loadHubKey>>;
  hubNode: ReturnType<typeof createHubNode>;
  nodes: NodeService;
  browserHelp: ReturnType<typeof createBrowserHelp>;
  desktopHelp: ReturnType<typeof createDesktopHelp>;
  screenPreview: ScreenPreviewService;
  desktop: DesktopService;
  pairing: ReturnType<typeof createPairing>;
  terminalSessions: TerminalSessions;
  sandboxHostDeps: SandboxHostDeps;
  resolveSandboxHost: (callerUserId?: UserId) => ResolvedSandboxHost;
  publicOrigin: () => string | undefined;
}

export async function wireNodes(deps: WireNodesDeps): Promise<WireNodes> {
  const { config, logger, now, approvals } = deps;
  const { storage, vault, stream, facts, mcpPins } = deps.boot;
  const livePort = deps.livePort ?? (() => config.port);
  const hubKey = await loadHubKey({
    db: storage.db,
    vault,
    ownerId: BOOTSTRAP_USER_ID,
    now,
  });
  const hubNode = createHubNode({
    devices: storage.devices,
    hubKey,
    ownerId: BOOTSTRAP_USER_ID,
    home: join(config.dataDir, HUB_NODE_HOME),
    dataDir: config.dataDir,
    bindHost: config.host,
    command: () => hubNodeCommand(import.meta.url),
    logLevel: config.logLevel === "silent" ? "error" : config.logLevel,
    newDevicePolicy: approvals.policyForNewDevice,
    events: stream,
    logger,
    now,
  });
  let browserHelp: ReturnType<typeof createBrowserHelp> | undefined;
  let desktopHelp: ReturnType<typeof createDesktopHelp> | undefined;
  let screenPreview: ScreenPreviewService | undefined;
  const nodes = createNodeService({
    devices: storage.devices,
    events: stream,
    logger,
    onDisconnect: (deviceId) => {
      browserHelp?.deviceGone(deviceId);
      desktopHelp?.deviceGone(deviceId);
      screenPreview?.deviceGone(deviceId);
    },
    autoEnroll: true,
    signToolCall: (call, sessionId) =>
      hubKey.sign(toolCallSigningInput(call, sessionId)),
    onDeviceInfo: (userId, deviceId, info) => {
      facts.recordDeviceReport(userId, deviceId, info);
    },
    newDevicePolicy: approvals.policyForNewDevice,
    mcpPins,
    attachments: deps.boot.attachments,
    ...(deps.toolTimeoutMs !== undefined
      ? { defaultTimeoutMs: deps.toolTimeoutMs }
      : {}),
  });
  browserHelp = createBrowserHelp({
    storage,
    stream,
    router: nodes.router,
    registry: nodes.registry,
    logger,
    now,
  });
  desktopHelp = createDesktopHelp({
    storage,
    stream,
    router: nodes.router,
    registry: nodes.registry,
    logger,
    now,
  });
  screenPreview = createScreenPreview({
    storage,
    registry: nodes.registry,
    hasActiveScreenSession: (userId, deviceId, conversationId) =>
      approvals.hasActiveScreenSession(userId, deviceId, conversationId),
    logger,
    now,
  });
  approvals.onScreenSessionEnded((grant) => {
    screenPreview?.endScreenSession(
      grant.userId,
      grant.deviceId,
      grant.conversationId,
    );
  });
  const publicOrigin = () => hubPageOrigin(config, livePort());
  const sandboxHostDeps: SandboxHostDeps = {
    ownerId: BOOTSTRAP_USER_ID,
    devices: storage.devices,
    registry: nodes.registry,
    hubDeviceId: hubNode.deviceId,
    envDeviceId:
      process.env.BOKY_SANDBOX_HOST_DEVICE !== undefined
        ? config.sandboxHostDevice
        : undefined,
    settings: storage.hubConfigSettings,
  };
  const resolveSandboxHostFn = (callerUserId?: UserId) =>
    resolveSandboxHost(sandboxHostDeps, callerUserId);

  const desktop = createDesktop({
    devices: storage.devices,
    bots: storage.bots,
    resolveSandboxHostDevice: () => {
      const host = resolveSandboxHostFn();
      return host.ok ? host.deviceId : null;
    },
    registry: nodes.registry,
    stream,
    logger,
    secureCookies: config.tlsTerminatedUpstream,
    publicOrigin,
  });
  const pairing = createPairing({
    devices: storage.devices,
    hubKey,
    hubName: "BokyBot Hub",
    pageOrigin: () =>
      hubPageOrigin(config, livePort()) ?? `http://localhost:${livePort()}`,
    events: stream,
    disconnect: (deviceId) => nodes.registry.disconnect(deviceId, "revoked"),
    onRevoke: (device) => {
      storage.permissionGrants.deleteForDevice(device.id);
    },
    onDelete: (device, ts) => {
      storage.permissionGrants.deleteForDevice(device.id);
      desktop.forgetDevice(device.id);
      if (device.id === hubNode.deviceId()) hubNode.stop();
      for (const bot of storage.bots.removeDevice(device.id)) {
        if (bot.archivedAt === undefined) {
          stream.publish(bot.userId, {
            ts,
            type: "bot.changed",
            data: { bot },
          });
        }
      }
    },
    newDevicePolicy: approvals.policyForNewDevice,
    verifyLogin: (input) => deps.accounts().verifyLogin(input),
    logger,
    now,
  });
  const terminalSessions = createTerminalSessions({ now });
  return {
    hubKey,
    hubNode,
    nodes,
    browserHelp,
    desktopHelp,
    screenPreview,
    desktop,
    pairing,
    terminalSessions,
    sandboxHostDeps,
    resolveSandboxHost: resolveSandboxHostFn,
    publicOrigin,
  };
}

/** DF-65: blocks new device joining while devices are turned off. */
export function pairingWithFeatureGate(
  pairing: ReturnType<typeof createPairing>,
  hubKeyId: string,
  feature: (name: HubFeature) => boolean,
) {
  const gated =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      assertFeature(feature, "devices");
      return fn(...args);
    };
  return {
    ...pairing,
    hubKeyId,
    register: gated(pairing.register),
    poll: gated(pairing.poll),
    enrollKey: gated(pairing.enrollKey),
    enroll: gated(pairing.enroll),
  };
}
