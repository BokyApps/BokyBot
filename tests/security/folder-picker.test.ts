import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  type ClientConnection,
  createLogger,
  folderHandler,
  requireRecentAuth,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import { Node } from "@bokybot/node";
import {
  ClientToHub,
  ErrorCode,
  exportPublicKey,
  folderSigningInput,
  generateSigningKeyPair,
  newId,
  newNonce,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  policy?: ConstructorParameters<typeof Node>[0]["policy"],
  configuredRoots = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "df22-rpc-"));
  const home = join(dir, "home");
  await mkdir(home);
  await mkdir(join(home, "projects"));
  await writeFile(join(home, "private-file.txt"), "must never be listed");
  await symlink(dir, join(home, "escape"));
  const logger = createLogger({ level: "silent", sink: () => {} });
  const now = () => 1_790_000_000_000;
  const config = testConfig({ dataDir: join(dir, "hub") });
  const assembled = await assembleHub(config, { logger, now });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  const hub = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
    await rm(dir, { recursive: true, force: true });
  });
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const deviceId = newId("device");
  assembled.storage.devices.create(BOOTSTRAP_USER_ID, {
    id: deviceId,
    name: "Hub (this server)",
    kind: "desktop",
    status: "offline",
    publicKey,
    certSerial: "0".repeat(32),
    createdAt: now(),
  });
  const node = new Node({
    hubUrl: hub.url,
    now,
    device: {
      hub: hub.url,
      hubPublicKey: assembled.hubKey.publicKey,
      hubKeyId: assembled.hubKey.keyId,
      publicKey,
      privateKey: keys.privateKey,
      deviceId,
      userId: BOOTSTRAP_USER_ID,
      deviceName: "Hub (this server)",
      certificate: {} as never,
    },
    deviceInfo: () => ({ ...fixtures.vmInfo, homeDir: home }),
    folderPaths: {
      home,
      platform: process.platform,
      pid: process.pid,
      protectedPaths: [join(dir, "hub")],
    },
    ...(policy ? { policy } : {}),
    logger,
  });
  if (configuredRoots) {
    assembled.storage.folderRoots.set([home]);
    Object.assign(
      assembled.handler.client?.methods ?? {},
      requireRecentAuth(
        folderHandler({
          devices: assembled.storage.devices,
          nodes: assembled.nodes.registry,
          sign: (input) => assembled.hubKey.sign(input),
          now,
          hub: {
            storage: assembled.storage,
            dataDir: join(dir, "hub"),
            deviceId: () => deviceId,
            home,
            user: "fixture-hub-user",
          },
        }),
        { claimed: () => false, recent: () => true },
      ).client?.methods,
    );
  }
  cleanups.push(() => node.stop());
  node.start();
  await node.whenReady(3000);
  const peer = await RawPeer.open(
    `${hub.url.replace(/^http/, "ws")}/ws/client`,
  );
  cleanups.push(async () => {
    peer.close();
  });
  await peer.clientHello();
  expect((await peer.auth("client", TEST_TOKEN)).kind).toBe("result");
  const live = assembled.nodes.registry.get(deviceId);
  if (!live?.conn.sessionId) throw new Error("node is not online");
  const signed = async (
    path = "~",
    overrides: object = {},
    sessionId = live.conn.sessionId as string,
  ) => {
    const params = {
      deviceId,
      path,
      showHidden: false,
      nonce: newNonce(),
      expiresAt: now() + 30_000,
      ...overrides,
    };
    return {
      ...params,
      sig: await assembled.hubKey.sign(
        folderSigningInput("fs.listDirs", params, sessionId),
      ),
    };
  };
  return { peer, home, dir, deviceId, assembled, live, signed, now };
}

test("Hub roots are owner-only, require an active session and audit each added or removed canonical path", async () => {
  const h = await setup(undefined, true);
  expect(await h.peer.call(ClientToHub, "folder.roots.get", {})).toMatchObject({
    kind: "result",
    result: { roots: [h.home], user: "fixture-hub-user" },
  });
  const projects = join(h.dir, "projects");
  await mkdir(projects);
  const alias = join(h.dir, "alias");
  await symlink(projects, alias);
  const methods = h.assembled.handler.client?.methods;
  const member = newId("user");
  h.assembled.storage.users.create({
    id: member,
    displayName: "Member",
    role: "member",
    createdAt: h.now(),
  });
  const memberConn = { identity: { userId: member } } as ClientConnection;
  await expect(
    Promise.resolve().then(() =>
      methods?.["folder.roots.get"]?.(memberConn, {}),
    ),
  ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  await expect(
    Promise.resolve().then(() =>
      methods?.["folder.roots.set"]?.(memberConn, { roots: [projects] }),
    ),
  ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  expect(
    await h.peer.call(ClientToHub, "folder.roots.set", {
      roots: [h.home, alias],
    }),
  ).toMatchObject({ kind: "result", result: { roots: [h.home, projects] } });
  expect(
    await h.peer.call(ClientToHub, "folder.roots.set", { roots: [projects] }),
  ).toMatchObject({ kind: "result", result: { roots: [projects] } });
  expect(
    h.assembled.storage.audit
      .list(BOOTSTRAP_USER_ID, { kind: "folder.root" })
      .map((r) => r.detail),
  ).toEqual([
    { action: "removed", path: h.home },
    { action: "added", path: projects },
  ]);
  // A dead (expired or revoked) session is refused, and nothing changes.
  const dead = requireRecentAuth(
    {
      client: {
        methods: {
          "folder.roots.set": methods?.["folder.roots.set"] as NonNullable<
            NonNullable<typeof methods>["folder.roots.set"]
          >,
        },
      },
    },
    { claimed: () => true, recent: () => false, trusted: () => false },
  );
  const owner = {
    identity: { userId: BOOTSTRAP_USER_ID, session: "dead" },
  } as ClientConnection;
  await expect(
    Promise.resolve().then(() =>
      dead.client?.methods?.["folder.roots.set"]?.(owner, { roots: [h.home] }),
    ),
  ).rejects.toMatchObject({ code: ErrorCode.ReauthRequired });
  expect(h.assembled.storage.folderRoots.get()).toEqual([projects]);
});

test("Hub roots reject unknown choices, every denied prefix and symlink escapes without changing storage or creating folders", async () => {
  const h = await setup(undefined, true);
  const projects = join(h.dir, "projects");
  await mkdir(join(projects, "demo"), { recursive: true });
  await symlink(h.home, join(projects, "escape"));
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", {
      deviceId: h.deviceId,
      root: projects,
    }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
  for (const root of [
    "/",
    "/etc",
    "/root",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    join(h.dir, "hub"),
    h.dir,
    join(h.home, ".ssh"),
  ]) {
    expect(
      await h.peer.call(ClientToHub, "folder.roots.set", { roots: [root] }),
    ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
    expect(h.assembled.storage.folderRoots.get()).toEqual([h.home]);
  }
  expect(
    await h.peer.call(ClientToHub, "folder.roots.set", {
      roots: [h.home, projects],
    }),
  ).toMatchObject({ kind: "result" });
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", {
      deviceId: h.deviceId,
      root: projects,
    }),
  ).toMatchObject({
    kind: "result",
    result: {
      path: projects,
      root: projects,
      parent: null,
      entries: [{ name: "demo", path: join(projects, "demo") }],
    },
  });
  for (const path of [
    h.home,
    join(projects, "escape"),
    `${projects}/../projects`,
  ]) {
    expect(
      await h.peer.call(ClientToHub, "fs.listDirs", {
        deviceId: h.deviceId,
        path,
        root: projects,
      }),
    ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
    expect(
      await h.peer.call(ClientToHub, "fs.mkdir", {
        deviceId: h.deviceId,
        parent: path,
        name: "New",
        root: projects,
      }),
    ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
  }
  await rm(projects, { recursive: true });
  await symlink("/etc", projects);
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", {
      deviceId: h.deviceId,
      root: projects,
    }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "unreadable roots can be added with a warning and return permission errors naming the Hub user",
  async () => {
    const h = await setup(undefined, true);
    const locked = join(h.dir, "locked");
    const child = join(h.home, "locked-child");
    await mkdir(locked);
    await mkdir(child);
    await chmod(locked, 0);
    await chmod(child, 0);
    try {
      expect(
        await h.peer.call(ClientToHub, "folder.roots.set", {
          roots: [h.home, locked],
        }),
      ).toMatchObject({ kind: "result", result: { unreadable: [locked] } });
      expect(
        await h.peer.call(ClientToHub, "fs.listDirs", {
          deviceId: h.deviceId,
          root: locked,
        }),
      ).toMatchObject({
        kind: "error",
        error: {
          code: ErrorCode.PermissionDenied,
          data: { rootInfo: { user: "fixture-hub-user" } },
        },
      });
      expect(
        await h.peer.call(ClientToHub, "fs.listDirs", {
          deviceId: h.deviceId,
          root: h.home,
          path: child,
        }),
      ).toMatchObject({
        kind: "error",
        error: {
          code: ErrorCode.PermissionDenied,
          data: { rootInfo: { user: "fixture-hub-user" } },
        },
      });
      expect(
        await h.peer.call(ClientToHub, "fs.mkdir", {
          deviceId: h.deviceId,
          root: h.home,
          parent: child,
          name: "New",
        }),
      ).toMatchObject({
        kind: "error",
        error: { code: ErrorCode.PermissionDenied },
      });
    } finally {
      await chmod(locked, 0o700);
      await chmod(child, 0o700);
    }
    expect(
      await h.peer.call(ClientToHub, "fs.listDirs", {
        deviceId: h.deviceId,
        root: locked,
      }),
    ).toMatchObject({ kind: "result", result: { path: locked, entries: [] } });
  },
);

test("the owner's folder RPC browses and creates on the real node without returning file names", async () => {
  const h = await setup();
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", { deviceId: h.deviceId }),
  ).toMatchObject({
    kind: "result",
    result: {
      path: h.home,
      parent: null,
      entries: [{ name: "projects", path: join(h.home, "projects") }],
      truncated: false,
    },
  });
  expect(
    await h.peer.call(ClientToHub, "fs.mkdir", {
      deviceId: h.deviceId,
      parent: join(h.home, "projects"),
      name: "New folder",
    }),
  ).toMatchObject({
    kind: "result",
    result: { path: join(h.home, "projects", "New folder") },
  });
  expect(
    (await stat(join(h.home, "projects", "New folder"))).isDirectory(),
  ).toBe(true);
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", {
      deviceId: h.deviceId,
      path: "escape",
    }),
  ).toMatchObject({
    kind: "error",
    error: { code: ErrorCode.Forbidden, message: "not allowed" },
  });
  for (const name of ["../escape", "bad\nname"]) {
    expect(
      await h.peer.callRaw("fs.mkdir", {
        deviceId: h.deviceId,
        parent: "~",
        name,
      }),
    ).toMatchObject({
      kind: "error",
      error: { code: ErrorCode.InvalidParams },
    });
  }
});

test("a shared device's non-owner cannot browse or create, and a deny policy also stops its owner", async () => {
  const h = await setup();
  const member = newId("user");
  h.assembled.storage.users.create({
    id: member,
    displayName: "Member",
    role: "member",
    createdAt: h.now(),
  });
  h.assembled.storage.devices.update(BOOTSTRAP_USER_ID, h.deviceId, {
    sharedWith: [member],
  });
  const methods = h.assembled.handler.client?.methods;
  const conn = { identity: { userId: member } } as Parameters<
    NonNullable<NonNullable<typeof methods>["fs.listDirs"]>
  >[0];
  await expect(
    methods?.["fs.listDirs"]?.(conn, {
      deviceId: h.deviceId,
      path: "~",
      showHidden: false,
    }),
  ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  await expect(
    methods?.["fs.mkdir"]?.(conn, {
      deviceId: h.deviceId,
      parent: "~",
      name: "forbidden",
    }),
  ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  const device = h.assembled.storage.devices.get(BOOTSTRAP_USER_ID, h.deviceId);
  if (!device) throw new Error("missing device");
  h.assembled.storage.devices.update(BOOTSTRAP_USER_ID, h.deviceId, {
    policy: { ...device.policy, read: "deny", write: "deny" },
  });
  expect(
    await h.peer.call(ClientToHub, "fs.listDirs", { deviceId: h.deviceId }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
  expect(
    await h.peer.call(ClientToHub, "fs.mkdir", {
      deviceId: h.deviceId,
      parent: "~",
      name: "forbidden",
    }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
  await expect(stat(join(h.home, "forbidden"))).rejects.toThrow();
});

test("the node refuses forged, modified, expired, replayed, cross-device and cross-session folder requests", async () => {
  const h = await setup();
  const valid = await h.signed();
  await expect(
    h.live.conn.request("fs.listDirs", valid),
  ).resolves.toMatchObject({ path: h.home });
  const requests = [
    valid,
    { ...(await h.signed()), path: "projects" },
    { ...(await h.signed()), root: h.home },
    { ...(await h.signed()), sig: "A".repeat(86) },
    await h.signed("~", { expiresAt: h.now() - 1 }),
    await h.signed("~", { deviceId: newId("device") }),
    await h.signed("~", {}, "other-session"),
  ];
  for (const params of requests)
    await expect(
      h.live.conn.request("fs.listDirs", params),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
});

test("folder requests cannot bypass a node's local policy floor or sandbox ceiling", async () => {
  const h = await setup({
    elevation: false,
    denyTools: [],
    maxRisk: "read",
    maxSandboxMode: "host",
  });
  expect(
    await h.peer.call(ClientToHub, "fs.mkdir", {
      deviceId: h.deviceId,
      parent: "~",
      name: "forbidden",
    }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
  await expect(stat(join(h.home, "forbidden"))).rejects.toThrow();
  const confined = await setup({
    elevation: false,
    denyTools: [],
    maxRisk: "destructive",
    maxSandboxMode: "sandboxed",
  });
  expect(
    await confined.peer.call(ClientToHub, "fs.listDirs", {
      deviceId: confined.deviceId,
    }),
  ).toMatchObject({ kind: "error", error: { code: ErrorCode.Forbidden } });
});
