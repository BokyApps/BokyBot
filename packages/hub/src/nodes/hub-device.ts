/**
 * DF-16: the Hub's own host is a built-in device, "Hub (this server)".
 *
 * The Hub pairs a node of its own without a bootstrap token or a check code: it is the
 * issuer, so it makes the node's key, registers the device to the owner and signs its
 * certificate itself, then writes the node's identity (`device.json`, 0600 in a 0700
 * directory under the data dir) and starts `bokybot-node` as a child. From there the node
 * is like any other: device-sig auth (H-12), the owner's approval policy for a new device
 * (H-13), the node's own sandbox ceiling (SB-04) and the Hub data dir off limits to its tools.
 *
 * - **Owner only.** The device is the owner's; a member sees it only if the owner shares
 *   it, like any device (`devicesRepo` is owner-scoped, INV-04).
 * - **Idempotent.** The identity file names the device; a restart reuses that row. A row
 *   the owner revoked stays revoked: the node isn't started again (INV-17).
 * - **Never root or the docker group** (INV-25, T8.05): either one owns the box, so the
 *   Hub refuses to start its node there and says why.
 * - **No secret in the child.** It gets `hubChildEnv` (SEC-23) plus its home and the Hub's
 *   data dir to deny; nothing about its key is ever logged.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY_FILE, loadIdentity, saveIdentity } from "@bokybot/node";
import {
  type DeviceId,
  type DevicePolicy,
  deviceCertificateSigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { hubChildEnv } from "../child-env.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { HubKey } from "../pairing/hub-key.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { DeviceEventSink } from "./registry.ts";

export const HUB_DEVICE_NAME = "Hub (this server)";
/** Under the Hub's data dir, which the node's tools may not touch anyway. */
export const HUB_NODE_HOME = "hub-node";

/**
 * Resolves the command that runs `bokybot-node` beside the Hub: bundled containers ship
 * sibling `boky-node.js`, while source checkouts resolve `@bokybot/node/cli`.
 */
export function hubNodeCommand(
  metaUrl: string = import.meta.url,
  execPath: string = process.execPath,
): string[] | null {
  const bundled = fileURLToPath(new URL("./boky-node.js", metaUrl));
  if (!metaUrl.endsWith(".ts") && existsSync(bundled)) {
    return [execPath, "run", bundled];
  }
  try {
    return [
      execPath,
      "run",
      Bun.resolveSync("@bokybot/node/cli", dirname(fileURLToPath(metaUrl))),
    ];
  } catch {
    return existsSync(bundled) ? [execPath, "run", bundled] : null;
  }
}

/**
 * True when running inside a container where the image's home dir may be an ephemeral
 * `tmpfs` wiped on restarts, so the Hub node stores Device Folder workspaces in `<dataDir>/hub-home`.
 */
export function isContainerizedHub(opts?: {
  exists?: (p: string) => boolean;
  readMounts?: () => string;
  home?: string;
}): boolean {
  const exists = opts?.exists ?? existsSync;
  if (exists("/.dockerenv") || exists("/run/.containerenv")) return true;
  const home = opts?.home ?? homedir();
  try {
    const mounts = opts?.readMounts
      ? opts.readMounts()
      : readFileSync("/proc/mounts", "utf8");
    return mounts.split("\n").some((line) => {
      const fields = line.split(" ");
      return fields[1] === home && fields[2] === "tmpfs";
    });
  } catch {
    return false;
  }
}

export interface HubDeviceOptions {
  devices: DevicesRepo;
  hubKey: Pick<HubKey, "keyId" | "publicKey" | "sign">;
  ownerId: UserId;
  /** The node's home: its identity file lives here. */
  home: string;
  /** Where the node reaches this Hub: a loopback URL (`hubNodeUrl`). */
  hubUrl: string;
  /** The policy a new device starts with: its user's approval mode (H-13). */
  newDevicePolicy?: (userId: UserId) => DevicePolicy;
  events?: DeviceEventSink;
  logger?: Logger;
  now?: () => number;
}

/**
 * The Hub's own device, registered once and reused after. Null when the owner revoked it.
 * An identity file that is unreadable, from another Hub key or for a row that is gone is
 * replaced by a fresh one.
 */
export async function ensureHubDevice(
  o: HubDeviceOptions,
): Promise<DeviceId | null> {
  const log = o.logger ?? silentLogger;
  const existing = await loadIdentity(o.home).catch(() => null);
  if (
    existing &&
    existing.hubKeyId === o.hubKey.keyId &&
    existing.userId === o.ownerId
  ) {
    const row = o.devices.get(o.ownerId, existing.deviceId);
    if (row && row.publicKey === existing.publicKey) {
      if (row.revokedAt !== undefined) return null;
      // The port moved: same key, same row, new address.
      if (existing.hub !== o.hubUrl) rewriteHub(o.home, o.hubUrl);
      return row.id;
    }
  }

  const keys = await generateSigningKeyPair(true);
  const publicKey = await exportPublicKey(keys.publicKey);
  const issuedAt = (o.now ?? Date.now)();
  const unsigned = {
    v: 0 as const,
    serial: randomBytes(16).toString("hex"),
    deviceId: newId("device") as DeviceId,
    userId: o.ownerId,
    publicKey,
    hubKeyId: o.hubKey.keyId,
    issuedAt,
  };
  const sig = await o.hubKey.sign(deviceCertificateSigningInput(unsigned));
  const device = o.devices.create(o.ownerId, {
    id: unsigned.deviceId,
    name: HUB_DEVICE_NAME,
    kind: "server",
    status: "offline",
    createdAt: issuedAt,
    publicKey,
    certSerial: unsigned.serial,
    ...(o.newDevicePolicy ? { policy: o.newDevicePolicy(o.ownerId) } : {}),
  });
  await saveIdentity(o.home, {
    hub: o.hubUrl,
    hubPublicKey: o.hubKey.publicKey,
    hubKeyId: o.hubKey.keyId,
    publicKey,
    deviceName: device.name,
    certificate: { ...unsigned, sig },
    privateKey: keys.privateKey,
  });
  o.events?.publish(o.ownerId, {
    ts: issuedAt,
    type: "device.updated",
    data: { device },
  });
  log.info("the Hub's own device was registered", { deviceId: device.id });
  return device.id;
}

/** Points the saved identity at a new address, atomically and owner-only, as `saveIdentity` does. */
function rewriteHub(home: string, hubUrl: string): void {
  const path = join(home, IDENTITY_FILE);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { hub: string };
  stored.hub = hubUrl;
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(temp, path);
}

/**
 * The loopback address the Hub's node dials. `nodePort` is the Hub's own-node listener on
 * 127.0.0.1 (DF-19), for a Hub bound to one specific non-loopback address such as a
 * Tailscale IP: plain `ws://` is only for loopback (N-01), so without it there is no safe
 * way in and this is null.
 */
export function hubNodeUrl(
  bindHost: string,
  port: number,
  nodePort?: number,
): string | null {
  if (nodePort !== undefined) return `http://127.0.0.1:${nodePort}`;
  const host = bindHost.replace(/^\[|\]$/g, "");
  if (host === "" || host === "0.0.0.0" || host === "localhost") {
    return `http://127.0.0.1:${port}`;
  }
  if (host === "::") return `http://[::1]:${port}`;
  if (/^127\./.test(host)) return `http://${host}:${port}`;
  if (host === "::1") return `http://[::1]:${port}`;
  return null;
}

/** Why this process may not run the Hub's node, or null when it may (INV-25, T8.05). */
export function hostRefusal(proc: {
  uid: number | undefined;
  groups: readonly number[];
  /** `/etc/group`'s text, or "" where there is none. */
  groupFile: string;
}): string | null {
  if (proc.uid === 0) return "the Hub runs as root";
  const docker = proc.groupFile
    .split("\n")
    .map((line) => line.split(":"))
    .find((f) => f[0] === "docker")?.[2];
  if (docker !== undefined && proc.groups.includes(Number(docker))) {
    return "the Hub's user is in the docker group";
  }
  return null;
}

export interface HubNodeOptions extends Omit<HubDeviceOptions, "hubUrl"> {
  /** The Hub's data dir, denied to every tool on the node. */
  dataDir: string;
  /** The bind host and the port actually bound. */
  bindHost: string;
  /** The command that runs `bokybot-node`; null when this install has no node to run. */
  command: () => string[] | null;
  spawn?: (
    cmd: string[],
    env: Record<string, string>,
  ) => { exited: Promise<number>; kill(): void };
  /** Where the process stands (INV-25). Defaults to this process. */
  host?: () => Parameters<typeof hostRefusal>[0];
  /** Override container detection (defaults to inspecting container markers & `/proc/mounts`). */
  containerized?: () => boolean;
  /** Override native OS home directory lookup for `~/bokybot-projects` provisioning. */
  userHome?: () => string;
  /** Wait before restarting a node that crashed. Default 5 s. */
  restartMs?: number;
  /** The node's `BOKY_LOG_LEVEL`. Default: its own (info). */
  logLevel?: "debug" | "info" | "warn" | "error";
}

const defaultHost = () => {
  let groupFile = "";
  try {
    groupFile = readFileSync("/etc/group", "utf8");
  } catch {}
  return {
    uid: process.getuid?.(),
    groups: process.getgroups?.() ?? [],
    groupFile,
  };
};

const defaultSpawn = (cmd: string[], env: Record<string, string>) =>
  Bun.spawn(cmd, { env, stdio: ["ignore", "inherit", "inherit"] });

/**
 * Deletes any legacy `"Hub (this server)"` row and its `device.json` left over from older
 * releases before containerized Hubs stopped registering themselves as devices.
 */
async function cleanupLegacyContainerHubDevice(
  options: Pick<
    HubNodeOptions,
    "devices" | "ownerId" | "home" | "events" | "logger" | "now"
  >,
): Promise<void> {
  const log = options.logger ?? silentLogger;
  const deletedAt = () => (options.now ?? Date.now)();
  const publishDeleted = (deviceId: DeviceId) => {
    options.events?.publish(options.ownerId, {
      ts: deletedAt(),
      type: "device.deleted",
      data: { deviceId },
    });
  };
  const existing = await loadIdentity(options.home).catch(() => null);
  if (existing && existing.userId === options.ownerId) {
    const row = options.devices.get(options.ownerId, existing.deviceId);
    if (
      row &&
      (row.publicKey === existing.publicKey ||
        (row.name === HUB_DEVICE_NAME && row.kind === "server"))
    ) {
      if (options.devices.delete(options.ownerId, row.id)) {
        publishDeleted(row.id);
        log.info("removed legacy containerized Hub device", {
          deviceId: row.id,
        });
      }
    }
  }
  for (const d of options.devices.list(options.ownerId)) {
    if (d.name === HUB_DEVICE_NAME && d.kind === "server") {
      if (options.devices.delete(options.ownerId, d.id)) {
        publishDeleted(d.id);
        log.info("removed legacy containerized Hub device", {
          deviceId: d.id,
        });
      }
    }
  }
  const identityPath = join(options.home, IDENTITY_FILE);
  if (existing !== null || existsSync(identityPath)) {
    try {
      rmSync(identityPath, { force: true });
    } catch {
      // Best effort: DB row cleanup is what prevents the stale device from appearing.
    }
  }
}

/**
 * Registers the Hub's device and keeps its node running on native hosts. `deviceId()` is
 * the device once `start` has registered it, for the project host default (H-72).
 */
export function createHubNode(options: HubNodeOptions) {
  const log = options.logger ?? silentLogger;
  let deviceId: DeviceId | undefined;
  let child: { exited: Promise<number>; kill(): void } | undefined;
  let stopped = false;

  const run = (cmd: string[], env: Record<string, string>) => {
    if (stopped) return;
    const proc = (options.spawn ?? defaultSpawn)(cmd, env);
    child = proc;
    void proc.exited.then((code) => {
      if (stopped || child !== proc) return;
      // 1: the Hub refused the device; 2: it can't start. Retrying changes neither.
      if (code === 1 || code === 2) {
        log.warn("the Hub's own node stopped", { code });
        return;
      }
      setTimeout(() => run(cmd, env), options.restartMs ?? 5_000);
    });
  };

  return {
    deviceId: () => deviceId,
    /** `nodePort`: the Hub's own-node listener, when it has one (DF-19). */
    async start(port: number, nodePort?: number): Promise<DeviceId | null> {
      const inContainer = (options.containerized ?? isContainerizedHub)();
      if (inContainer) {
        await cleanupLegacyContainerHubDevice(options);
        log.info(
          "the Hub runs in a container, so it does not register itself as a device; pair a host bokybot-node instead",
        );
        return null;
      }
      const refusal = hostRefusal((options.host ?? defaultHost)());
      if (refusal) {
        log.warn(`the Hub's own device was not started: ${refusal} (INV-25)`);
        return null;
      }
      const hubUrl = hubNodeUrl(options.bindHost, port, nodePort);
      const cmd = options.command();
      if (!hubUrl || !cmd) {
        log.warn(
          hubUrl
            ? "the Hub's own device was not started: no node in this install"
            : "the Hub's own device was not started: the Hub listens on no loopback address and its 127.0.0.1 node listener did not start; see the error above, or bind BOKY_HOST to 127.0.0.1 behind your proxy",
        );
        return null;
      }
      let id: DeviceId | null;
      try {
        id = await ensureHubDevice({ ...options, hubUrl });
      } catch (err) {
        // The Hub serves without it rather than not at all.
        log.error("the Hub's own device could not be registered", { err });
        return null;
      }
      if (!id) {
        log.info("the Hub's own device is revoked, so its node stays off");
        return null;
      }
      deviceId = id;
      stopped = false;
      try {
        const home = (options.userHome ?? homedir)();
        if (home) {
          mkdirSync(join(home, "bokybot-projects"), {
            recursive: true,
            mode: 0o700,
          });
        }
      } catch {
        // Best effort.
      }
      run(cmd, {
        ...hubChildEnv(process.env),
        // A rootless engine for the sandbox (D-14), found the way the docker CLI finds it.
        ...pick(process.env, ["XDG_RUNTIME_DIR", "DOCKER_HOST"]),
        BOKY_NODE_HOME: options.home,
        BOKY_HUB_DATA_DIR: options.dataDir,
        ...(options.logLevel ? { BOKY_LOG_LEVEL: options.logLevel } : {}),
      });
      return id;
    },
    stop(): void {
      stopped = true;
      child?.kill();
    },
  };
}

const pick = (
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((n) => (env[n] === undefined ? [] : [[n, env[n]]])),
  );

export type HubNode = ReturnType<typeof createHubNode>;
