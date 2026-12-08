/**
 * RF-12: the Hub's device-side wiring, extracted verbatim from `assemble.ts`: the Hub's own
 * signing key, the Hub-as-node (DF-16), the live node service and router (RD-01's browser
 * helps included), the desktop broker (RD-02) and pairing (RA-02).
 */

import { join } from "node:path";
import { type HubFeature, toolCallSigningInput } from "@bokybot/protocol";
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
  createTerminalSessions,
  type TerminalSessions,
} from "../nodes/terminal-sessions.ts";
import { createPairing, loadHubKey } from "../pairing/index.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireNodesDeps extends WireContext {
  boot: WireStorage;
  /** New-device policy (H-13): the approvals service wires before this. */
  approvals: Approvals;
  /**
   * RA-02: `accounts` is made after this; the pairing call only happens once a node is
   * connected, so the closure reads it through this late binding.
   */
  accounts: () => Accounts;
  /**
   * Test hook (RD-05's fix round, PR #524): the router's ordinary call deadline. A
   * hand-over call carries its own longer deadline, so a test can shrink this one to
   * prove the hand-off outlives it.
   */
  toolTimeoutMs?: number;
}

export interface WireNodes {
  hubKey: Awaited<ReturnType<typeof loadHubKey>>;
  hubNode: ReturnType<typeof createHubNode>;
  nodes: NodeService;
  /** RD-01: the owner taking over a bot's browser page; built after the node service. */
  browserHelp: ReturnType<typeof createBrowserHelp>;
  /** RD-05: the owner taking a bot's desktop box over for a moment, from the chat. */
  desktopHelp: ReturnType<typeof createDesktopHelp>;
  desktop: DesktopService;
  pairing: ReturnType<typeof createPairing>;
  /** OB-92: the terminal sessions runs opened, so a card's password goes only to one of them. */
  terminalSessions: TerminalSessions;
}

export async function wireNodes(deps: WireNodesDeps): Promise<WireNodes> {
  const { config, logger, now, approvals } = deps;
  const { storage, vault, stream, facts, mcpPins } = deps.boot;
  const hubKey = await loadHubKey({
    db: storage.db,
    vault,
    ownerId: BOOTSTRAP_USER_ID,
    now,
  });
  // DF-16: the Hub's own host as the owner's device. `start` runs from main.ts, once the
  // port is bound; tests that don't call it get no child process.
  const hubNode = createHubNode({
    devices: storage.devices,
    hubKey,
    ownerId: BOOTSTRAP_USER_ID,
    home: join(config.dataDir, HUB_NODE_HOME),
    dataDir: config.dataDir,
    bindHost: config.host,
    command: () => hubNodeCommand(import.meta.url),
    // The node knows no "silent": its quietest is "error".
    logLevel: config.logLevel === "silent" ? "error" : config.logLevel,
    newDevicePolicy: approvals.policyForNewDevice,
    events: stream,
    logger,
    now,
  });
  // RD-01: a node that goes away ends its helps rather than waiting for their timers. The
  // services are built just below, after the routes that need them.
  let browserHelp: ReturnType<typeof createBrowserHelp> | undefined;
  // RD-05: same rule for a desktop hand-off; built beside the browser's.
  let desktopHelp: ReturnType<typeof createDesktopHelp> | undefined;
  const nodes = createNodeService({
    devices: storage.devices,
    events: stream,
    logger,
    onDisconnect: (deviceId) => {
      browserHelp?.deviceGone(deviceId);
      desktopHelp?.deviceGone(deviceId);
    },
    // Only bootstrap-token nodes (before the claim) are enrolled on sight; a paired device
    // exists from its approval on.
    autoEnroll: true,
    signToolCall: (call, sessionId) =>
      hubKey.sign(toolCallSigningInput(call, sessionId)),
    onDeviceInfo: (userId, deviceId, info) => {
      facts.recordDeviceReport(userId, deviceId, info);
    },
    newDevicePolicy: approvals.policyForNewDevice,
    mcpPins,
    attachments: deps.boot.attachments,
    // Test hook (PR #524 round 1): an ordinary call's deadline, for the hand-off
    // regression that must see a live one outlive it.
    ...(deps.toolTimeoutMs !== undefined
      ? { defaultTimeoutMs: deps.toolTimeoutMs }
      : {}),
  });
  // RD-01: the owner taking over a bot's browser page (a CAPTCHA, a 2FA code, a login).
  // Its timers are in memory and end with the run or the ten-minute window.
  browserHelp = createBrowserHelp({
    storage,
    stream,
    router: nodes.router,
    registry: nodes.registry,
    logger,
    now,
  });
  // RD-05: the owner taking a bot's desktop box over for a moment, from the chat. The same
  // shape as the browser's above: brokered in memory, ends with the run, the call or the
  // ten-minute window, and the card's Open desktop goes through the box's own cookie flow.
  desktopHelp = createDesktopHelp({
    storage,
    stream,
    router: nodes.router,
    registry: nodes.registry,
    logger,
    now,
  });
  // RD-02: one desktop broker for the Hub: the Devices methods, the `/desktop/…` routes
  // and the viewer sockets. It is built here because it needs both the device repo and
  // the live-node registry.
  const desktop = createDesktop({
    devices: storage.devices,
    registry: nodes.registry,
    stream,
    logger,
    secureCookies: config.tlsTerminatedUpstream,
    // RD-03: a box's Selkies allowlist must name the page a browser opens the Hub on
    // (through Traefik, a tunnel or a private overlay), not the loopback address the Hub's
    // own node dials. The operator's declared page origin is that page.
    publicOrigin: () => hubPageOrigin(config, config.port),
  });
  const pairing = createPairing({
    devices: storage.devices,
    hubKey,
    hubName: "BokyBot Hub",
    pageOrigin: () =>
      hubPageOrigin(config, config.port) ?? `http://localhost:${config.port}`,
    events: stream,
    disconnect: (deviceId) => nodes.registry.disconnect(deviceId, "revoked"),
    onDelete: (device, ts) => {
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
    // RA-02: `accounts` is made after this; the call only happens once a node is connected.
    verifyLogin: (input) => deps.accounts().verifyLogin(input),
    logger,
    now,
  });
  // OB-92: the loop records each terminal a run opens; the secure card types into one.
  const terminalSessions = createTerminalSessions({ now });
  return {
    hubKey,
    hubNode,
    nodes,
    browserHelp,
    desktopHelp,
    desktop,
    pairing,
    terminalSessions,
  };
}

/**
 * DF-65: a new device can't join while devices are off, so the assembled Hub's `pairing`
 * is the raw service with its joining methods wrapped in the feature check (the handler a
 * connected peer goes through refuses them the same way).
 */
export function pairingWithFeatureGate(
  pairing: ReturnType<typeof createPairing>,
  hubKeyId: string,
  feature: (name: HubFeature) => boolean,
) {
  return {
    ...pairing,
    hubKeyId,
    register: async (...args: Parameters<typeof pairing.register>) => {
      assertFeature(feature, "devices");
      return pairing.register(...args);
    },
    poll: async (...args: Parameters<typeof pairing.poll>) => {
      assertFeature(feature, "devices");
      return pairing.poll(...args);
    },
    enrollKey: async (...args: Parameters<typeof pairing.enrollKey>) => {
      assertFeature(feature, "devices");
      return pairing.enrollKey(...args);
    },
    enroll: async (...args: Parameters<typeof pairing.enroll>) => {
      assertFeature(feature, "devices");
      return pairing.enroll(...args);
    },
  };
}
