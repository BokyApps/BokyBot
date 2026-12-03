/**
 * DF-16: the Hub's own host as a built-in device, against the real assembled Hub and the
 * real `bokybot-node` CLI as its child. The device is the owner's alone (INV-04), runs
 * under the same approval policy as any device a user pairs (H-13), and its tools can't
 * reach the Hub's data dir: its own key, the database and the vault key (INV-25, INV-08).
 *
 * DF-19: a Hub bound to one non-loopback address (a Tailscale IP) gives its node a
 * 127.0.0.1 listener that takes the Hub's own device by its signature and nothing else.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import { loadIdentity } from "@bokybot/node";
import {
  type DeviceId,
  deviceRegisterSigningInput,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  NodeToHub,
  newId,
  newNonce,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  sign,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";

// The node is a real process: bun's start-up plus its first connection.
setDefaultTimeout(30_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** `tailscale`: the live setup, the Hub's node on its own 127.0.0.1 listener (DF-19). */
async function hubWithItsNode(options: { tailscale?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "df16-hub-"));
  const work = mkdtempSync(join(tmpdir(), "df16-folder-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const config = testConfig({ dataDir: dir });
  // A test can't bind homelab's Tailscale IP, so only the node sees it as the bind host:
  // the listener serves on loopback beside a Hub that does.
  const assembled = await assembleHub(
    options.tailscale ? { ...config, host: "100.64.0.10" } : config,
    { logger },
  );
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
    ...(options.tailscale
      ? { ownDevice: () => assembled.hubNode.deviceId() }
      : {}),
  });
  cleanups.push(async () => {
    assembled.hubNode.stop();
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });
  const port = Number(new URL(server.url).port);
  const deviceId = (await assembled.hubNode.start(
    port,
    server.nodePort,
  )) as DeviceId;
  expect(deviceId).toBeTruthy();
  for (
    let i = 0;
    i < 250 && !assembled.nodes.registry.isOnline(deviceId);
    i++
  ) {
    await Bun.sleep(40);
  }
  expect(assembled.nodes.registry.isOnline(deviceId)).toBe(true);
  return { assembled, server, dir, work, port, deviceId };
}

const waitOnline = async (
  h: Awaited<ReturnType<typeof hubWithItsNode>>,
  online: boolean,
) => {
  for (
    let i = 0;
    i < 250 && h.assembled.nodes.registry.isOnline(h.deviceId) !== online;
    i++
  ) {
    await Bun.sleep(40);
  }
  expect(h.assembled.nodes.registry.isOnline(h.deviceId)).toBe(online);
};

/** `node.hello` then a `device-sig` auth over that connection's nonce. */
async function signIn(
  url: string,
  device: { deviceId: string; hubKeyId: string; privateKey: CryptoKey },
) {
  const peer = await RawPeer.open(url);
  cleanups.push(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo);
  const nodeNonce = newNonce();
  const sig = await sign(
    device.privateKey,
    nodeAuthSigningInput({
      hubNonce: RawPeer.nonceOf(hello),
      nodeNonce,
      hubKeyId: device.hubKeyId,
      deviceId: device.deviceId,
      protocolVersion: PROTOCOL_VERSION,
    }),
  );
  return peer.callRaw("node.auth", {
    method: "device-sig",
    deviceId: device.deviceId,
    nodeNonce,
    sig,
  });
}

test("DF-19: on a Tailscale bind the Hub's own device comes online through its 127.0.0.1 listener, and two restarts keep one row", async () => {
  const h = await hubWithItsNode({ tailscale: true });
  expect(h.server.nodePort).toBeNumber();
  expect(h.server.nodePort).not.toBe(h.port);
  expect((await loadIdentity(join(h.dir, "hub-node")))?.hub).toBe(
    `http://127.0.0.1:${h.server.nodePort}`,
  );
  for (let restart = 0; restart < 2; restart++) {
    h.assembled.hubNode.stop();
    await waitOnline(h, false);
    expect(await h.assembled.hubNode.start(h.port, h.server.nodePort)).toBe(
      h.deviceId,
    );
    await waitOnline(h, true);
  }
  const hubRows = h.assembled.storage.devices
    .list(BOOTSTRAP_USER_ID)
    .filter((d) => d.name === "Hub (this server)");
  expect(hubRows.map((d) => d.id)).toEqual([h.deviceId]);
  expect(
    h.assembled.storage.devices.get(BOOTSTRAP_USER_ID, h.deviceId)?.status,
  ).toBe("online");
});

test("DF-19: the node listener refuses everything but the Hub's own node: pages, clients, browsers, tokens, joins and other devices", async () => {
  const h = await hubWithItsNode({ tailscale: true });
  // DF-65: another device signs in on the main listener below, so devices are on here.
  enableAllFeatures(h.assembled.storage);
  const base = `127.0.0.1:${h.server.nodePort}`;
  const nodeUrl = `ws://${base}/ws/node`;

  // No UI, no API, no health check, no client socket.
  for (const path of ["/", "/healthz", "/api/devices", "/ws/node"]) {
    expect((await fetch(`http://${base}${path}`)).status).toBe(404);
  }
  await expect(RawPeer.open(`ws://${base}/ws/client`)).rejects.toThrow(
    "upgrade refused",
  );
  // A page in a browser always sends an Origin; a node never does.
  await expect(
    RawPeer.open(nodeUrl, { origin: `http://${base}` }),
  ).rejects.toThrow("upgrade refused");

  // The bootstrap token is refused and the socket closed.
  const token = await RawPeer.open(nodeUrl);
  cleanups.push(() => token.close());
  await token.nodeHello(fixtures.pcInfo);
  const byToken = await token.auth("node", TEST_TOKEN);
  expect(byToken.kind === "error" && byToken.error.code).toBe(
    ErrorCode.Unauthenticated,
  );
  await token.closed();

  // No joining here: pairing exists only on the Hub's real port.
  const joiner = await RawPeer.open(nodeUrl);
  cleanups.push(() => joiner.close());
  const joinHello = await joiner.nodeHello(fixtures.pcInfo);
  const joinKeys = await generateSigningKeyPair();
  const joinKey = await exportPublicKey(joinKeys.publicKey);
  const joinNonce = newNonce();
  const joined = await joiner.call(NodeToHub, "device.register", {
    publicKey: joinKey,
    nodeNonce: joinNonce,
    name: "intruder",
    sig: await sign(
      joinKeys.privateKey,
      deviceRegisterSigningInput({
        hubNonce: RawPeer.nonceOf(joinHello),
        nodeNonce: joinNonce,
        hubKeyId: h.assembled.pairing.hubKeyId,
        publicKey: joinKey,
        name: "intruder",
      }),
    ),
  });
  expect(joined.kind === "error" && joined.error.code).toBe(
    ErrorCode.MethodNotFound,
  );

  // Another paired device of the owner's, with a valid signature: in on the real port,
  // refused here.
  const keys = await generateSigningKeyPair();
  const other = h.assembled.storage.devices.create(BOOTSTRAP_USER_ID, {
    id: newId("device") as DeviceId,
    name: "laptop",
    kind: "desktop",
    status: "offline",
    createdAt: Date.now(),
    publicKey: await exportPublicKey(keys.publicKey),
    certSerial: "0".repeat(32),
  });
  const otherDevice = {
    deviceId: other.id,
    hubKeyId: h.assembled.pairing.hubKeyId,
    privateKey: keys.privateKey,
  };
  const elsewhere = await signIn(
    `${h.server.url.replace(/^http/, "ws")}/ws/node`,
    otherDevice,
  );
  expect(elsewhere.kind).toBe("result");
  const here = await signIn(nodeUrl, otherDevice);
  expect(here.kind === "error" && here.error.code).toBe(
    ErrorCode.Unauthenticated,
  );

  // The Hub's own key signs in.
  const identity = await loadIdentity(join(h.dir, "hub-node"));
  if (!identity) throw new Error("no identity");
  h.assembled.hubNode.stop();
  await waitOnline(h, false);
  const own = await signIn(nodeUrl, identity);
  expect(own.kind).toBe("result");
});

test("DF-19: without its own-node listener, a Hub on one non-loopback address starts no node and the warning names the fix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "df19-hub-"));
  const lines: string[] = [];
  const logger = createLogger({
    level: "warn",
    sink: (line) => lines.push(line),
  });
  const assembled = await assembleHub(
    testConfig({ dataDir: dir, host: "100.64.0.10" }),
    { logger },
  );
  cleanups.push(async () => {
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  expect(await assembled.hubNode.start(8080)).toBeNull();
  expect(assembled.storage.devices.list(BOOTSTRAP_USER_ID)).toHaveLength(0);
  const warning = lines.join("\n");
  expect(warning).toContain("127.0.0.1");
  expect(warning).not.toContain("0.0.0.0");
});

test("the Hub's own device comes online as the owner's 'Hub (this server)', and its files tools work in a Hub folder", async () => {
  const h = await hubWithItsNode();
  const listed = h.assembled.storage.devices.listAccessible(BOOTSTRAP_USER_ID);
  const mine = listed.find((d) => d.id === h.deviceId);
  expect(mine?.name).toBe("Hub (this server)");
  expect(mine?.status).toBe("online");
  // H-72: with no BOKY_PROJECT_HOST_DEVICE, it is the default project host.
  expect(h.assembled.hubNode.deviceId()).toBe(h.deviceId);

  const call = (
    tool: string,
    args: Record<string, unknown>,
    risk: "read" | "write",
  ) =>
    h.assembled.nodes.router.call({
      userId: BOOTSTRAP_USER_ID,
      deviceId: h.deviceId,
      allowedDevices: "all",
      tool,
      args,
      risk,
    });
  const wrote = await call(
    "files_write",
    { path: join(h.work, "hello.txt"), content: "from the Hub\n" },
    "write",
  );
  expect(wrote.status).toBe("ok");
  expect(readFileSync(join(h.work, "hello.txt"), "utf8")).toBe(
    "from the Hub\n",
  );
  const listedFiles = await call("files_list", { path: h.work }, "read");
  expect(listedFiles.status).toBe("ok");
  expect(JSON.stringify(listedFiles)).toContain("hello.txt");
});

test("a restart reuses the one device row", async () => {
  const h = await hubWithItsNode();
  h.assembled.hubNode.stop();
  for (
    let i = 0;
    i < 250 && h.assembled.nodes.registry.isOnline(h.deviceId);
    i++
  ) {
    await Bun.sleep(40);
  }
  expect(h.assembled.nodes.registry.isOnline(h.deviceId)).toBe(false);
  const again = await h.assembled.hubNode.start(h.port);
  expect(again).toBe(h.deviceId);
  // The restarted node signs in with the same saved key and is the same device, online.
  for (
    let i = 0;
    i < 250 && !h.assembled.nodes.registry.isOnline(h.deviceId);
    i++
  ) {
    await Bun.sleep(40);
  }
  expect(h.assembled.nodes.registry.isOnline(h.deviceId)).toBe(true);
  const hubRows = h.assembled.storage.devices
    .list(BOOTSTRAP_USER_ID)
    .filter((d) => d.name === "Hub (this server)");
  expect(hubRows).toHaveLength(1);
});

test("a member can neither see the Hub's device nor run a tool on it", async () => {
  const h = await hubWithItsNode();
  const member = newId("user");
  h.assembled.storage.users.create({
    id: member,
    displayName: "Kid",
    role: "member",
    createdAt: Date.now(),
  });
  expect(
    h.assembled.storage.devices.listAccessible(member).map((d) => d.id),
  ).not.toContain(h.deviceId);
  expect(
    h.assembled.storage.devices.getAccessible(member, h.deviceId),
  ).toBeNull();
  const marker = join(h.work, "member.txt");
  const attempt = h.assembled.nodes.router
    .call({
      userId: member,
      deviceId: h.deviceId,
      allowedDevices: "all",
      tool: "files_write",
      args: { path: marker, content: "x" },
      risk: "write",
    })
    .then(
      (r) => r.status,
      (e: Error) => e.name,
    );
  expect(await attempt).not.toBe("ok");
  expect(() => readFileSync(marker)).toThrow();
});

test("it gets the approval policy any newly paired device gets, and the owner's change to it holds", async () => {
  const h = await hubWithItsNode();
  const device = h.assembled.storage.devices.get(BOOTSTRAP_USER_ID, h.deviceId);
  const fresh = h.assembled.approvals.policyForNewDevice(BOOTSTRAP_USER_ID);
  expect(device?.policy).toEqual(fresh);
  // The owner tightens it like any device's, and a restart doesn't reset it.
  h.assembled.storage.devices.update(BOOTSTRAP_USER_ID, h.deviceId, {
    policy: { ...fresh, exec: "deny", destructive: "deny" },
  });
  h.assembled.hubNode.stop();
  expect(await h.assembled.hubNode.start(h.port)).toBe(h.deviceId);
  const after = h.assembled.storage.devices.get(BOOTSTRAP_USER_ID, h.deviceId);
  expect(after?.policy.exec).toBe("deny");
  expect(after?.policy.destructive).toBe("deny");
});

test("INV-25: its tools can't read the Hub's data dir, its own key or a vault key there", async () => {
  const h = await hubWithItsNode();
  writeFileSync(join(h.dir, "vault.key"), "vault-key-canary\n", {
    mode: 0o600,
  });
  for (const path of [
    join(h.dir, "vault.key"),
    join(h.dir, "hub-node", "device.json"),
  ]) {
    const r = await h.assembled.nodes.router.call({
      userId: BOOTSTRAP_USER_ID,
      deviceId: h.deviceId,
      allowedDevices: "all",
      tool: "files_read",
      args: { path },
      risk: "read",
    });
    expect(r.status).not.toBe("ok");
    expect(JSON.stringify(r)).not.toContain("vault-key-canary");
    expect(JSON.stringify(r)).not.toContain("privateKey");
  }
});
