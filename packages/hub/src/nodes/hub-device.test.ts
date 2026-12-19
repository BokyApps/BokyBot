import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IDENTITY_FILE, loadIdentity } from "@bokybot/node";
import {
  type DeviceId,
  deviceCertificateSigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  KeyFingerprint,
  keyFingerprint,
  sign,
  verify,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { createLogger } from "../log.ts";
import {
  createHubNode,
  ensureHubDevice,
  HUB_DEVICE_NAME,
  hostRefusal,
  hubNodeCommand,
  hubNodeUrl,
  isContainerizedHub,
} from "./hub-device.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "sarel", "owner");
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const hubKey = {
    publicKey,
    keyId: KeyFingerprint.parse(await keyFingerprint(publicKey)),
    sign: (input: Uint8Array) => sign(keys.privateKey, input),
  };
  const home = mkdtempSync(join(tmpdir(), "df16-"));
  dirs.push(home);
  const base = {
    devices: storage.devices,
    hubKey,
    ownerId: owner.user.id,
    home: join(home, "hub-node"),
    hubUrl: "http://127.0.0.1:8080",
  };
  return { storage, owner, base, hubKey };
}

test("the Hub registers its own device once, owned by the owner, with a certificate it signed and a 0600 key file", async () => {
  const { storage, owner, base, hubKey } = await setup();
  const id = await ensureHubDevice(base);
  expect(id).not.toBeNull();
  const row = storage.devices.get(owner.user.id, id as DeviceId);
  expect(row?.name).toBe(HUB_DEVICE_NAME);
  expect(row?.kind).toBe("server");
  expect(row?.sharedWith).toEqual([]);

  const identity = await loadIdentity(base.home);
  expect(identity?.deviceId).toBe(id as DeviceId);
  expect(identity?.publicKey).toBe(row?.publicKey as string);
  expect(identity?.hub).toBe(base.hubUrl);
  const { sig, ...unsigned } = identity?.certificate ?? ({} as never);
  expect(
    await verify(
      hubKey.publicKey,
      deviceCertificateSigningInput(unsigned),
      sig,
    ),
  ).toBe(true);
  expect(statSync(join(base.home, IDENTITY_FILE)).mode & 0o777).toBe(0o600);
  expect(statSync(base.home).mode & 0o777).toBe(0o700);
});

test("restarts reuse the one device row, also when the port moved", async () => {
  const { storage, owner, base } = await setup();
  const first = await ensureHubDevice(base);
  const again = await ensureHubDevice(base);
  const moved = await ensureHubDevice({
    ...base,
    hubUrl: "http://127.0.0.1:9090",
  });
  expect(again).toBe(first);
  expect(moved).toBe(first);
  const hubRows = storage.devices
    .list(owner.user.id)
    .filter((d) => d.name === HUB_DEVICE_NAME);
  expect(hubRows).toHaveLength(1);
  expect((await loadIdentity(base.home))?.hub).toBe("http://127.0.0.1:9090");
  expect(statSync(join(base.home, IDENTITY_FILE)).mode & 0o777).toBe(0o600);
});

test("a Hub device the owner revoked stays revoked: no new row, no node", async () => {
  const { storage, owner, base } = await setup();
  const id = (await ensureHubDevice(base)) as DeviceId;
  storage.devices.update(owner.user.id, id, { revokedAt: Date.now() });
  expect(await ensureHubDevice(base)).toBeNull();
  expect(storage.devices.list(owner.user.id)).toHaveLength(2);

  let spawned = 0;
  const node = createHubNode({
    ...base,
    dataDir: "/data",
    bindHost: "127.0.0.1",
    command: () => ["bokybot-node"],
    host: () => ({ uid: 1000, groups: [1000], groupFile: "" }),
    spawn: () => {
      spawned++;
      return { exited: new Promise(() => {}), kill() {} };
    },
  });
  expect(await node.start(8080)).toBeNull();
  expect(spawned).toBe(0);
  expect(node.deviceId()).toBeUndefined();
});

test("a damaged identity file or one from another Hub key is replaced, not trusted", async () => {
  const { base } = await setup();
  const first = await ensureHubDevice(base);
  const other = await generateSigningKeyPair();
  const otherKey = await exportPublicKey(other.publicKey);
  const rekeyed = await ensureHubDevice({
    ...base,
    hubKey: {
      publicKey: otherKey,
      keyId: KeyFingerprint.parse(await keyFingerprint(otherKey)),
      sign: (input) => sign(other.privateKey, input),
    },
  });
  expect(rekeyed).not.toBe(first);
  expect((await loadIdentity(base.home))?.deviceId).toBe(rekeyed as DeviceId);
});

test("the node is started with its home and the Hub's data dir to deny, and none of the Hub's secrets", async () => {
  const { base } = await setup();
  const saved = process.env.BOKY_VAULT_KEY;
  process.env.BOKY_VAULT_KEY = "vault-key-canary";
  let env: Record<string, string> = {};
  let cmd: string[] = [];
  try {
    const node = createHubNode({
      ...base,
      dataDir: "/srv/boky",
      bindHost: "0.0.0.0",
      command: () => ["bokybot-node"],
      host: () => ({ uid: 1000, groups: [1000], groupFile: "" }),
      spawn: (c, e) => {
        cmd = c;
        env = e;
        return { exited: new Promise(() => {}), kill() {} };
      },
    });
    const id = await node.start(8080);
    expect(node.deviceId()).toBe(id as DeviceId);
  } finally {
    if (saved === undefined) delete process.env.BOKY_VAULT_KEY;
    else process.env.BOKY_VAULT_KEY = saved;
  }
  expect(cmd).toEqual(["bokybot-node"]);
  expect(env.BOKY_NODE_HOME).toBe(base.home);
  expect(env.BOKY_HUB_DATA_DIR).toBe("/srv/boky");
  expect(JSON.stringify(env)).not.toContain("vault-key-canary");
  expect(env.BOKY_NODE_TOKEN).toBeUndefined();
  // The bind host was a wildcard, so the node dials loopback.
  expect((await loadIdentity(base.home))?.hub).toBe("http://127.0.0.1:8080");
});

test("a crashed node is restarted; one the Hub refused is not", async () => {
  const { base } = await setup();
  const exits: ((code: number) => void)[] = [];
  const node = createHubNode({
    ...base,
    dataDir: "/data",
    bindHost: "127.0.0.1",
    command: () => ["bokybot-node"],
    host: () => ({ uid: 1000, groups: [], groupFile: "" }),
    restartMs: 1,
    spawn: () => ({
      exited: new Promise<number>((resolve) => exits.push(resolve)),
      kill() {},
    }),
  });
  await node.start(8080);
  exits[0]?.(137);
  await Bun.sleep(20);
  expect(exits).toHaveLength(2);
  exits[1]?.(1);
  await Bun.sleep(20);
  expect(exits).toHaveLength(2);
  node.stop();
});

test("INV-25: the Hub refuses to run its node as root or in the docker group", async () => {
  const groupFile = "root:x:0:\ndocker:x:998:sarel\nsarel:x:1000:\n";
  expect(hostRefusal({ uid: 0, groups: [0], groupFile })).toBe(
    "the Hub runs as root",
  );
  expect(hostRefusal({ uid: 1000, groups: [1000, 998], groupFile })).toBe(
    "the Hub's user is in the docker group",
  );
  expect(hostRefusal({ uid: 1000, groups: [1000], groupFile })).toBeNull();

  const { storage, owner, base } = await setup();
  let spawned = 0;
  const node = createHubNode({
    ...base,
    dataDir: "/data",
    bindHost: "127.0.0.1",
    command: () => ["bokybot-node"],
    host: () => ({ uid: 1000, groups: [998], groupFile }),
    spawn: () => {
      spawned++;
      return { exited: new Promise(() => {}), kill() {} };
    },
  });
  expect(await node.start(8080)).toBeNull();
  expect(spawned).toBe(0);
  // Refused before anything was registered.
  expect(storage.devices.list(owner.user.id)).toHaveLength(1);
});

test("the node dials loopback only: a Hub bound to one non-loopback address needs its node listener (DF-19)", () => {
  expect(hubNodeUrl("127.0.0.1", 8080)).toBe("http://127.0.0.1:8080");
  expect(hubNodeUrl("localhost", 8080)).toBe("http://127.0.0.1:8080");
  expect(hubNodeUrl("0.0.0.0", 8080)).toBe("http://127.0.0.1:8080");
  expect(hubNodeUrl("::", 8080)).toBe("http://[::1]:8080");
  expect(hubNodeUrl("::1", 8080)).toBe("http://[::1]:8080");
  expect(hubNodeUrl("203.0.113.7", 8080)).toBeNull();
  // A Tailscale or private bind host: never plain ws:// to it (N-01), so the node dials
  // the Hub's 127.0.0.1 node listener, or nothing.
  for (const host of ["100.64.0.10", "192.168.1.20", "fd7a:115c:a1e0::1"]) {
    expect(hubNodeUrl(host, 8080)).toBeNull();
    expect(hubNodeUrl(host, 8080, 41234)).toBe("http://127.0.0.1:41234");
  }
});

test("DF-19: on a Tailscale bind the node is started against the node listener; without one it isn't started and the warning names the fix", async () => {
  const { base } = await setup();
  const warnings: string[] = [];
  const logger = createLogger({
    level: "warn",
    sink: (line) => warnings.push(line),
  });
  let spawned = 0;
  const node = createHubNode({
    ...base,
    dataDir: "/data",
    bindHost: "100.64.0.10",
    command: () => ["bokybot-node"],
    host: () => ({ uid: 1000, groups: [1000], groupFile: "" }),
    logger,
    spawn: () => {
      spawned++;
      return { exited: new Promise(() => {}), kill() {} };
    },
  });
  expect(await node.start(8080)).toBeNull();
  expect(spawned).toBe(0);
  expect(warnings.join("\n")).toContain("bind BOKY_HOST to 127.0.0.1");
  expect(warnings.join("\n")).not.toContain("0.0.0.0");

  expect(await node.start(8080, 41234)).not.toBeNull();
  expect(spawned).toBe(1);
  expect((await loadIdentity(base.home))?.hub).toBe("http://127.0.0.1:41234");
  node.stop();
});

test("hubNodeCommand resolves bundled boky-node.js when bundled and @bokybot/node/cli from source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "df16-cmd-"));
  dirs.push(dir);
  const bundled = join(dir, "boky-node.js");
  await Bun.write(bundled, "// bundled node\n");

  expect(
    hubNodeCommand(pathToFileURL(join(dir, "hub.js")).href, "/usr/bin/bun"),
  ).toEqual(["/usr/bin/bun", "run", bundled]);

  const missingDir = mkdtempSync(join(tmpdir(), "df16-missing-"));
  dirs.push(missingDir);
  expect(
    hubNodeCommand(
      pathToFileURL(join(missingDir, "hub.js")).href,
      "/usr/bin/bun",
    ),
  ).toBeNull();

  const fromSource = hubNodeCommand(import.meta.url, "/usr/bin/bun");
  expect(fromSource).not.toBeNull();
  expect(fromSource?.[0]).toBe("/usr/bin/bun");
  expect(fromSource?.[1]).toBe("run");
  expect(fromSource?.[2]).toContain("cli.ts");
});

test("isContainerizedHub detects container markers and tmpfs home mounts", () => {
  expect(
    isContainerizedHub({
      exists: (p) => p === "/run/.containerenv",
      readMounts: () => "",
      home: "/home/bun",
    }),
  ).toBe(true);
  expect(
    isContainerizedHub({
      exists: () => false,
      readMounts: () => "tmpfs /home/bun tmpfs rw,nosuid 0 0\n",
      home: "/home/bun",
    }),
  ).toBe(true);
  expect(
    isContainerizedHub({
      exists: () => false,
      readMounts: () => "/dev/vda1 / ext4 rw 0 0\n",
      home: "/home/sarel",
    }),
  ).toBe(false);
});

test("containerized createHubNode does not register or spawn a Hub device and cleans up legacy Hub (this server) rows", async () => {
  const { storage, owner, base } = await setup();
  const dataDir = mkdtempSync(join(tmpdir(), "df16-container-data-"));
  dirs.push(dataDir);

  // Seed a legacy Hub device identity + DB row alongside a real paired desktop node.
  const legacyId = (await ensureHubDevice(base)) as DeviceId;
  expect(storage.devices.get(owner.user.id, legacyId)?.name).toBe(
    HUB_DEVICE_NAME,
  );
  const existingCount = storage.devices.list(owner.user.id).length;
  expect(existingCount).toBe(2);

  let spawned = 0;
  const published: { userId: string; event: unknown }[] = [];
  const node = createHubNode({
    ...base,
    events: {
      publish(userId, event) {
        published.push({ userId, event });
      },
    },
    now: () => 123_456,
    dataDir,
    bindHost: "0.0.0.0",
    command: () => ["bun", "run", "/app/boky-node.js"],
    host: () => ({ uid: 1000, groups: [1000], groupFile: "" }),
    containerized: () => true,
    spawn: () => {
      spawned++;
      return { exited: new Promise(() => {}), kill() {} };
    },
  });

  expect(await node.start(8080)).toBeNull();
  expect(node.deviceId()).toBeUndefined();
  expect(spawned).toBe(0);
  expect(storage.devices.get(owner.user.id, legacyId)).toBeNull();
  expect(storage.devices.list(owner.user.id)).toEqual([owner.device]);
  expect(published).toEqual([
    {
      userId: owner.user.id,
      event: {
        ts: 123_456,
        type: "device.deleted",
        data: { deviceId: legacyId },
      },
    },
  ]);
  expect(await loadIdentity(base.home)).toBeNull();
});

test("native createHubNode provisions ~/bokybot-projects without setting BOKY_HUB_WORKSPACE_HOME", async () => {
  const { base } = await setup();
  const nativeHome = mkdtempSync(join(tmpdir(), "df16-native-home-"));
  dirs.push(nativeHome);
  let env: Record<string, string> = {};
  const node = createHubNode({
    ...base,
    dataDir: join(nativeHome, ".bokybot"),
    bindHost: "127.0.0.1",
    command: () => ["bun", "run", "cli.ts"],
    host: () => ({ uid: 1000, groups: [1000], groupFile: "" }),
    containerized: () => false,
    userHome: () => nativeHome,
    spawn: (_c, e) => {
      env = e;
      return { exited: new Promise(() => {}), kill() {} };
    },
  });
  mkdirSync(join(nativeHome, ".bokybot"), { recursive: true });
  expect(await node.start(8080)).not.toBeNull();
  expect(statSync(join(nativeHome, "bokybot-projects")).isDirectory()).toBe(
    true,
  );
  expect(env.BOKY_HUB_WORKSPACE_HOME).toBeUndefined();
  node.stop();
});
