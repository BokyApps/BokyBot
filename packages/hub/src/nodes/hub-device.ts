import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
export const HUB_NODE_HOME = "hub-node";

let nodeModPromise: Promise<typeof import("@bokybot/node")> | undefined;
const loadNodeModule = () => (nodeModPromise ??= import("@bokybot/node"));

export function hubNodeCommand(
  metaUrl: string = import.meta.url,
  execPath: string = process.execPath,
): string[] | null {
  const bundled = fileURLToPath(new URL("./boky-node.js", metaUrl));
  if (!metaUrl.endsWith(".ts") && existsSync(bundled))
    return [execPath, "run", bundled];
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
    return mounts
      .split("\n")
      .some(
        (line) => line.split(" ")[1] === home && line.split(" ")[2] === "tmpfs",
      );
  } catch {
    return false;
  }
}

export interface HubDeviceOptions {
  devices: DevicesRepo;
  hubKey: Pick<HubKey, "keyId" | "publicKey" | "sign">;
  ownerId: UserId;
  home: string;
  hubUrl: string;
  newDevicePolicy?: (userId: UserId) => DevicePolicy;
  events?: DeviceEventSink;
  logger?: Logger;
  now?: () => number;
}

async function rewriteHub(
  home: string,
  hubUrl: string,
  identityFile: string,
): Promise<void> {
  const path = join(home, identityFile);
  const stored = JSON.parse(await readFile(path, "utf8")) as { hub: string };
  stored.hub = hubUrl;
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(stored, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temp, path);
}

export async function ensureHubDevice(
  o: HubDeviceOptions,
): Promise<DeviceId | null> {
  const log = o.logger ?? silentLogger;
  const { IDENTITY_FILE, loadIdentity, saveIdentity } = await loadNodeModule();
  const existing = await loadIdentity(o.home).catch(() => null);
  if (
    existing &&
    existing.hubKeyId === o.hubKey.keyId &&
    existing.userId === o.ownerId
  ) {
    const row = o.devices.get(o.ownerId, existing.deviceId);
    if (row && row.publicKey === existing.publicKey) {
      if (row.revokedAt !== undefined) return null;
      if (existing.hub !== o.hubUrl)
        await rewriteHub(o.home, o.hubUrl, IDENTITY_FILE);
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

export function hubNodeUrl(
  bindHost: string,
  port: number,
  nodePort?: number,
): string | null {
  if (nodePort !== undefined) return `http://127.0.0.1:${nodePort}`;
  const host = bindHost.replace(/^\[|\]$/g, "");
  if (!host || host === "0.0.0.0" || host === "localhost")
    return `http://127.0.0.1:${port}`;
  if (host === "::" || host === "::1") return `http://[::1]:${port}`;
  return /^127\./.test(host) ? `http://${host}:${port}` : null;
}

export function hostRefusal(proc: {
  uid: number | undefined;
  groups: readonly number[];
  groupFile: string;
}): string | null {
  if (proc.uid === 0) return "the Hub runs as root";
  const docker = proc.groupFile
    .split("\n")
    .map((l) => l.split(":"))
    .find((f) => f[0] === "docker")?.[2];
  return docker !== undefined && proc.groups.includes(Number(docker))
    ? "the Hub's user is in the docker group"
    : null;
}

export interface HubNodeOptions extends Omit<HubDeviceOptions, "hubUrl"> {
  dataDir: string;
  bindHost: string;
  command: () => string[] | null;
  spawn?: (
    cmd: string[],
    env: Record<string, string>,
  ) => { exited: Promise<number>; kill(): void };
  host?: () => Parameters<typeof hostRefusal>[0];
  containerized?: () => boolean;
  userHome?: () => string;
  restartMs?: number;
  logLevel?: "debug" | "info" | "warn" | "error";
}

async function readDefaultHost() {
  const groupFile = await readFile("/etc/group", "utf8").catch(() => "");
  return {
    uid: process.getuid?.(),
    groups: process.getgroups?.() ?? [],
    groupFile,
  };
}

const defaultSpawn = (cmd: string[], env: Record<string, string>) =>
  Bun.spawn(cmd, { env, stdio: ["ignore", "inherit", "inherit"] });

async function cleanupLegacyContainerHubDevice(
  options: Pick<
    HubNodeOptions,
    "devices" | "ownerId" | "home" | "events" | "logger" | "now"
  >,
): Promise<void> {
  const log = options.logger ?? silentLogger;
  const del = (deviceId: DeviceId) => {
    if (!options.devices.delete(options.ownerId, deviceId)) return;
    options.events?.publish(options.ownerId, {
      ts: (options.now ?? Date.now)(),
      type: "device.deleted",
      data: { deviceId },
    });
    log.info("removed legacy containerized Hub device", { deviceId });
  };
  const { IDENTITY_FILE, loadIdentity } = await loadNodeModule();
  const existing = await loadIdentity(options.home).catch(() => null);
  if (existing && existing.userId === options.ownerId) {
    const row = options.devices.get(options.ownerId, existing.deviceId);
    if (
      row &&
      (row.publicKey === existing.publicKey ||
        (row.name === HUB_DEVICE_NAME && row.kind === "server"))
    )
      del(row.id);
  }
  for (const d of options.devices.list(options.ownerId)) {
    if (d.name === HUB_DEVICE_NAME && d.kind === "server") del(d.id);
  }
  const identityPath = join(options.home, IDENTITY_FILE);
  if (
    existing !== null ||
    (await access(identityPath).then(
      () => true,
      () => false,
    ))
  ) {
    await rm(identityPath, { force: true }).catch(() => {});
  }
}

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
      if (code === 1 || code === 2)
        return void log.warn("the Hub's own node stopped", { code });
      setTimeout(() => run(cmd, env), options.restartMs ?? 5_000);
    });
  };

  return {
    deviceId: () => deviceId,
    async start(port: number, nodePort?: number): Promise<DeviceId | null> {
      if ((options.containerized ?? isContainerizedHub)()) {
        await cleanupLegacyContainerHubDevice(options);
        log.info(
          "the Hub runs in a container, so it does not register itself as a device; pair a host bokybot-node instead",
        );
        return null;
      }
      const refusal = hostRefusal(
        options.host ? options.host() : await readDefaultHost(),
      );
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
        if (home)
          await mkdir(join(home, "bokybot-projects"), {
            recursive: true,
            mode: 0o700,
          });
      } catch {}
      run(cmd, {
        ...hubChildEnv(process.env),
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
