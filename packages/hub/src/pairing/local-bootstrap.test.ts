import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enrollLocalHub,
  JoinError,
  LOCAL_BOOTSTRAP_HEADER,
  LOCAL_BOOTSTRAP_PATH,
  loadIdentity,
  Node,
  saveIdentity,
} from "@bokybot/node";
import {
  deviceLocalBootstrapSigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  newNonce,
  sign,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { Hono } from "hono";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { loadConfig } from "../config.ts";
import type { HubEnv } from "../http.ts";
import { createLogger } from "../log.ts";
import { startHub } from "../server.ts";
import {
  localNodeBootstrapRoutes,
  MAX_LOCAL_BOOTSTRAP_FAILURES,
  parseLocalBootstrapEnv,
} from "./local-bootstrap.ts";

const BOOT_ID = "boot-id-local-desktop-test-0001";
const SECRET =
  "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startTestHub(opts: {
  dataDir: string;
  withBootstrap?: boolean;
  secret?: string;
  bootId?: string;
  logLines?: string[];
}) {
  const cfg = loadConfig({
    BOKY_HOST: "127.0.0.1",
    BOKY_PORT: "0",
    BOKY_DATA_DIR: opts.dataDir,
    BOKY_HUB_NODE: "off",
    BOKY_LOG_LEVEL: "info",
    BOKY_TOKEN: "test-bootstrap-token-for-local-hub-suite",
  });
  const logger = createLogger({
    level: "info",
    sink: (line) => {
      opts.logLines?.push(line);
    },
  });
  const assembled = await assembleHub(cfg, {
    logger,
    ...(opts.withBootstrap === false
      ? {}
      : {
          localNodeBootstrap: {
            secret: opts.secret ?? SECRET,
            bootId: opts.bootId ?? BOOT_ID,
          },
        }),
  });
  const server = await startHub(assembled.config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
    desktop: assembled.desktopSockets,
    onListening: assembled.setBoundPort,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
  });
  return { assembled, server, origin: `http://127.0.0.1:${server.port}` };
}

async function makeSignedPayload(bootId = BOOT_ID, name = "My Local Desktop") {
  const keys = await generateSigningKeyPair(true);
  const publicKey = await exportPublicKey(keys.publicKey);
  const nodeNonce = newNonce();
  const sig = await sign(
    keys.privateKey,
    deviceLocalBootstrapSigningInput({ bootId, nodeNonce, publicKey, name }),
  );
  return { publicKey, name, nodeNonce, sig, info: fixtures.pcInfo };
}

async function claimOwner(origin: string): Promise<void> {
  const resp = await fetch(`${origin}/api/setup/admin`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
    },
    body: JSON.stringify({
      username: "owner",
      password: "correct-horse-battery-staple-123!",
    }),
  });
  expect(resp.status).toBe(201);
}

describe("parseLocalBootstrapEnv", () => {
  test("requires both BOKY_DESKTOP_BOOT_ID and a high-entropy BOKY_LOCAL_NODE_BOOTSTRAP_SECRET", () => {
    expect(parseLocalBootstrapEnv({})).toBeUndefined();
    expect(
      parseLocalBootstrapEnv({ BOKY_DESKTOP_BOOT_ID: BOOT_ID }),
    ).toBeUndefined();
    expect(
      parseLocalBootstrapEnv({ BOKY_LOCAL_NODE_BOOTSTRAP_SECRET: SECRET }),
    ).toBeUndefined();
    expect(
      parseLocalBootstrapEnv({
        BOKY_DESKTOP_BOOT_ID: BOOT_ID,
        BOKY_LOCAL_NODE_BOOTSTRAP_SECRET: "too-short",
      }),
    ).toBeUndefined();
    expect(
      parseLocalBootstrapEnv({
        BOKY_DESKTOP_BOOT_ID: BOOT_ID,
        BOKY_LOCAL_NODE_BOOTSTRAP_SECRET: `${SECRET} has space`,
      }),
    ).toBeUndefined();
    expect(
      parseLocalBootstrapEnv({
        BOKY_DESKTOP_BOOT_ID: BOOT_ID,
        BOKY_LOCAL_NODE_BOOTSTRAP_SECRET: SECRET,
      }),
    ).toEqual({ bootId: BOOT_ID, secret: SECRET });
  });
});

describe("Local Hub silent node bootstrap enrollment", () => {
  test("route is not mounted (404) when Hub is not in Desktop Local Hub bootstrap mode", async () => {
    const dataDir = makeTempDir("boky-local-boot-off-");
    const { origin } = await startTestHub({ dataDir, withBootstrap: false });
    const payload = await makeSignedPayload();
    const resp = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_BOOTSTRAP_HEADER]: SECRET,
      },
      body: JSON.stringify(payload),
    });
    expect(resp.status).toBe(404);
  });

  test("rejects proxied requests, browser Origin/Sec-Fetch-Site, wrong secret, and locks out after repeated failures", async () => {
    const dataDir = makeTempDir("boky-local-boot-sec-");
    const logLines: string[] = [];
    const { origin } = await startTestHub({ dataDir, logLines });
    await claimOwner(origin);
    const payload = await makeSignedPayload();

    // Reverse proxy headers are always refused even over loopback.
    for (const proxyHeader of [
      { "x-forwarded-for": "203.0.113.10" },
      { forwarded: "for=203.0.113.10" },
      { "x-real-ip": "203.0.113.10" },
    ]) {
      const r = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [LOCAL_BOOTSTRAP_HEADER]: SECRET,
          ...proxyHeader,
        },
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(403);
    }

    // Browser Origin / Sec-Fetch-Site headers are refused.
    for (const browserHeader of [
      { origin },
      { origin: "https://evil.example" },
      { "sec-fetch-site": "same-origin" },
    ]) {
      const r = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [LOCAL_BOOTSTRAP_HEADER]: SECRET,
          ...browserHeader,
        },
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(403);
    }

    // Wrong signature (bound to wrong bootId) is refused without consuming the secret.
    const wrongBoot = await makeSignedPayload("wrong-boot-id-9999");
    const badSig = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_BOOTSTRAP_HEADER]: SECRET,
      },
      body: JSON.stringify(wrongBoot),
    });
    expect(badSig.status).toBe(401);

    // Repeated bad secrets trigger permanent lockout for this boot.
    for (let i = 0; i < MAX_LOCAL_BOOTSTRAP_FAILURES; i++) {
      const r = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [LOCAL_BOOTSTRAP_HEADER]: "f".repeat(64),
        },
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(403);
    }
    // Even the real secret is now rejected.
    const afterLockout = await fetch(`${origin}${LOCAL_BOOTSTRAP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [LOCAL_BOOTSTRAP_HEADER]: SECRET,
      },
      body: JSON.stringify(payload),
    });
    expect(afterLockout.status).toBe(403);
    expect(logLines.join("\n")).not.toContain(SECRET);
  });

  test("waits for owner claim, honors devices feature flag, silently enrolls once with default approval policy, connects online, and reconnects across Hub restart", async () => {
    const dataDir = makeTempDir("boky-local-boot-e2e-data-");
    const nodeHome = makeTempDir("boky-local-boot-e2e-node-");
    const logLines: string[] = [];

    const first = await startTestHub({ dataDir, logLines });

    // 1. Before owner claim: fails with `unclaimed` and does NOT consume the one-time secret.
    await expect(
      enrollLocalHub({
        hub: first.origin,
        name: "Local Workstation",
        deviceInfo: () => fixtures.pcInfo,
        secret: SECRET,
        bootId: BOOT_ID,
      }),
    ).rejects.toMatchObject({ code: "unclaimed" });

    // 2. Claim owner account.
    await claimOwner(first.origin);

    // 3. When `devices` feature is disabled, fails with `devices_disabled` without consuming secret.
    first.assembled.storage.hubSettings.set("devices", false);
    await expect(
      enrollLocalHub({
        hub: first.origin,
        name: "Local Workstation",
        deviceInfo: () => fixtures.pcInfo,
        secret: SECRET,
        bootId: BOOT_ID,
      }),
    ).rejects.toMatchObject({ code: "devices_disabled" });
    first.assembled.storage.hubSettings.set("devices", true);

    // 4. Silent enrollment succeeds once and creates device under owner with normal default policy.
    const identity = await enrollLocalHub({
      hub: first.origin,
      name: "Local Workstation",
      deviceInfo: () => fixtures.pcInfo,
      secret: SECRET,
      bootId: BOOT_ID,
    });
    await saveIdentity(nodeHome, identity);

    const saved = await loadIdentity(nodeHome);
    if (!saved) throw new Error("expected saved identity");
    expect(saved.userId).toBe(BOOTSTRAP_USER_ID);
    const storedDevice = first.assembled.storage.devices.get(
      BOOTSTRAP_USER_ID,
      identity.certificate.deviceId,
    );
    expect(storedDevice).not.toBeNull();
    expect(storedDevice?.name).toBe("Local Workstation");
    expect(storedDevice?.policy).toEqual(
      first.assembled.approvals.policyForNewDevice(BOOTSTRAP_USER_ID),
    );

    // 5. Reusing the one-time bootstrap secret fails with `consumed`.
    await expect(
      enrollLocalHub({
        hub: first.origin,
        name: "Second Device",
        deviceInfo: () => fixtures.pcInfo,
        secret: SECRET,
        bootId: BOOT_ID,
      }),
    ).rejects.toBeInstanceOf(JoinError);
    await expect(
      enrollLocalHub({
        hub: first.origin,
        name: "Second Device",
        deviceInfo: () => fixtures.pcInfo,
        secret: SECRET,
        bootId: BOOT_ID,
      }),
    ).rejects.toMatchObject({ code: "consumed" });

    // 6. Bundled node connects cleanly using its saved identity and comes online.
    const node1 = new Node({
      hubUrl: first.origin,
      device: saved,
      reconnect: { initialDelayMs: 50, maxDelayMs: 200, jitter: 0 },
    });
    cleanups.push(() => node1.stop());
    node1.start();
    for (let i = 0; i < 100; i++) {
      if (
        first.assembled.nodes.registry.isOnline(identity.certificate.deviceId)
      )
        break;
      await Bun.sleep(20);
    }
    expect(
      first.assembled.nodes.registry.isOnline(identity.certificate.deviceId),
    ).toBe(true);
    await node1.stop();

    // 7. Restart Local Hub on a new port (keeping DB & device.json, syncing loopback port as hub_manager does): reconnects silently with zero re-enrollment.
    await first.server.stop();
    await first.assembled.close();
    const second = await startTestHub({
      dataDir,
      bootId: "boot-id-local-desktop-test-0002",
      secret: "9".repeat(64),
      logLines,
    });
    const node2 = new Node({
      hubUrl: second.origin,
      device: { ...saved, hub: second.origin },
      reconnect: { initialDelayMs: 50, maxDelayMs: 200, jitter: 0 },
    });
    cleanups.push(() => node2.stop());
    node2.start();
    for (let i = 0; i < 100; i++) {
      if (
        second.assembled.nodes.registry.isOnline(identity.certificate.deviceId)
      )
        break;
      await Bun.sleep(20);
    }
    expect(
      second.assembled.nodes.registry.isOnline(identity.certificate.deviceId),
    ).toBe(true);
    await node2.stop();

    // Zero secret leaks into Hub logs (and confirm logs were actually captured).
    const allLogs = logLines.join("\n");
    expect(allLogs).toContain("local desktop node enrolled");
    expect(allLogs).not.toContain(SECRET);
    expect(allLogs).not.toContain("9".repeat(64));
  });

  test("rejects non-loopback peer IPs and non-loopback Host headers even with the valid secret", async () => {
    const keys = await generateSigningKeyPair();
    const hubPublic = await exportPublicKey(keys.publicKey);
    const makeApp = (peer: string) => {
      const app = new Hono<HubEnv>();
      localNodeBootstrapRoutes({
        bootstrap: { secret: SECRET, bootId: BOOT_ID },
        ownerId: BOOTSTRAP_USER_ID,
        hubKey: { publicKey: hubPublic, keyId: `sha256:${"ab".repeat(32)}` },
        hubName: "BokyBot Hub",
        claimed: () => true,
        feature: () => true,
        issueDevice: async () => {
          throw new Error("must never issue for rejected request");
        },
        peerAddress: () => peer,
      })(app);
      return app;
    };

    const payload = JSON.stringify(await makeSignedPayload());

    const remotePeerResp = await makeApp("198.51.100.42").request(
      `http://127.0.0.1:18080${LOCAL_BOOTSTRAP_PATH}`,
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:18080",
          "content-type": "application/json",
          [LOCAL_BOOTSTRAP_HEADER]: SECRET,
        },
        body: payload,
      },
    );
    expect(remotePeerResp.status).toBe(403);

    const remoteHostResp = await makeApp("127.0.0.1").request(
      `http://boky.example.com${LOCAL_BOOTSTRAP_PATH}`,
      {
        method: "POST",
        headers: {
          host: "boky.example.com",
          "content-type": "application/json",
          [LOCAL_BOOTSTRAP_HEADER]: SECRET,
        },
        body: payload,
      },
    );
    expect(remoteHostResp.status).toBe(403);
  });
});
