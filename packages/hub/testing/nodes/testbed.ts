/**
 * A real Hub with the node service plugged in, three users and their devices, for the H-06
 * tests. Test-only: nothing in production imports it.
 *
 *   alice  owns  PC (shared with bob), LAPTOP, OLD (revoked)
 *   bob    owns  BOB_PC
 *   carol  owns  nothing and sees nothing
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceId,
  type DeviceInfo,
  type Event,
  UserId,
} from "@bokybot/protocol";
import { FakeNode, type FakeNodeOptions } from "@bokybot/protocol/testing";
import {
  type AttachmentStore,
  createAttachmentStore,
} from "../../src/attachments/store.ts";
import type { NodeIdentity } from "../../src/auth.ts";
import type { Logger } from "../../src/log.ts";
import {
  createNodeService,
  type NodeService,
  type NodeServiceOptions,
} from "../../src/nodes/index.ts";
import type { HubServer } from "../../src/server.ts";
import type { NewEvent } from "../../src/storage/events.ts";
import type { Storage } from "../../src/storage/index.ts";
import {
  captureLogs,
  memoryStorage,
  startTestHub,
  staticAuthenticator,
} from "../testing.ts";

export const ALICE = UserId.parse("usr_alice000000");
export const BOB = UserId.parse("usr_bob00000000");
export const CAROL = UserId.parse("usr_carol000000");

export const PC = DeviceId.parse("dev_alicepc0000");
export const LAPTOP = DeviceId.parse("dev_alicelaptop0");
export const OLD = DeviceId.parse("dev_aliceold000");
export const BOB_PC = DeviceId.parse("dev_bobpc000000");
/** A well-formed id nobody has. */
export const NOWHERE = DeviceId.parse("dev_nowhere0000");

export const TOKENS = {
  pc: "tok-alice-pc",
  laptop: "tok-alice-laptop",
  old: "tok-alice-old",
  bobPc: "tok-bob-pc",
} as const;

const node = (
  userId: UserId,
  deviceId: DeviceId,
  deviceName: string,
): NodeIdentity => ({ role: "node", userId, deviceId, deviceName });

export const IDENTITIES = {
  [TOKENS.pc]: node(ALICE, PC, "alice-pc"),
  [TOKENS.laptop]: node(ALICE, LAPTOP, "alice-laptop"),
  [TOKENS.old]: node(ALICE, OLD, "alice-old"),
  [TOKENS.bobPc]: node(BOB, BOB_PC, "bob-pc"),
};

export const PC_INFO: DeviceInfo = {
  os: "linux",
  osVersion: "Ubuntu 24.04",
  arch: "x64",
  hostname: "alice-pc",
  username: "alice",
  homeDir: "/home/alice",
  shells: ["bash"],
  tools: [],
  nodeVersion: "0.0.0",
};

export interface Published {
  userId: UserId;
  event: NewEvent;
}

export interface Testbed {
  hub: HubServer;
  storage: Storage;
  service: NodeService;
  /** U-23: the Hub's attachment store, for tests that stage or inspect images. */
  attachments: AttachmentStore;
  /** Every device event, in order, with who it was published to. */
  events: Published[];
  logs: string[];
  logger: Logger;
  nodeUrl: string;
  /** A fake node authenticated with `token`; disconnected by `stop()`. */
  connect(
    token: string,
    options?: Omit<FakeNodeOptions, "url" | "token">,
  ): Promise<FakeNode>;
  /** Events of a type published to one user. */
  eventsFor(userId: UserId, type?: Event["type"]): NewEvent[];
  stop(): Promise<void>;
}

export async function startTestbed(
  options: Partial<NodeServiceOptions> = {},
): Promise<Testbed> {
  const storage = memoryStorage(() => Date.now());
  const t0 = Date.now();
  for (const [id, displayName] of [
    [ALICE, "Alice"],
    [BOB, "Bob"],
    [CAROL, "Carol"],
  ] as const) {
    storage.users.create({ id, displayName, role: "member", createdAt: t0 });
  }
  storage.devices.create(ALICE, {
    id: PC,
    name: "Alice PC",
    kind: "desktop",
    status: "offline",
    sharedWith: [BOB],
    createdAt: t0,
  });
  storage.devices.create(ALICE, {
    id: LAPTOP,
    name: "Alice Laptop",
    kind: "desktop",
    status: "offline",
    createdAt: t0 + 1,
  });
  storage.devices.create(ALICE, {
    id: OLD,
    name: "Old box",
    kind: "server",
    status: "offline",
    createdAt: t0 + 2,
    revokedAt: t0 + 3,
  });
  storage.devices.create(BOB, {
    id: BOB_PC,
    name: "Bob PC",
    kind: "desktop",
    status: "offline",
    createdAt: t0 + 4,
  });

  const events: Published[] = [];
  const { lines: logs, logger } = captureLogs();
  const attachmentDir = mkdtempSync(join(tmpdir(), "boky-att-bed-"));
  const attachments = createAttachmentStore({
    dir: attachmentDir,
    attachments: storage.attachments,
    logger,
  });
  const service = createNodeService({
    devices: storage.devices,
    events: { publish: (userId, event) => events.push({ userId, event }) },
    logger,
    attachments,
    ...options,
  });
  const hub = await startTestHub(
    {},
    {
      authenticator: staticAuthenticator(IDENTITIES),
      handler: service.handler,
      logger,
    },
  );
  const nodeUrl = `ws://127.0.0.1:${hub.port}/ws/node`;
  const nodes: FakeNode[] = [];

  return {
    hub,
    storage,
    service,
    attachments,
    events,
    logs,
    logger,
    nodeUrl,
    async connect(token, opts = {}) {
      const n = await FakeNode.connect({
        device: PC_INFO,
        ...opts,
        url: nodeUrl,
        token,
      });
      nodes.push(n);
      return n;
    },
    eventsFor: (userId, type) =>
      events
        .filter((e) => e.userId === userId)
        .map((e) => e.event)
        .filter((e) => type === undefined || e.type === type),
    async stop() {
      service.close();
      await Promise.all(nodes.map((n) => n.disconnect()));
      await hub.stop();
      storage.close();
      rmSync(attachmentDir, { recursive: true, force: true });
    },
  };
}

/** Polls `check` until it is true (bounded), for state that settles over the wire. */
export async function eventually(
  check: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
