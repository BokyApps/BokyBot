import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import { saveIdentity } from "@bokybot/node";
import {
  deviceCertificateSigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  NODE_UPDATE_EXIT_CODE,
  newId,
  nodeBinaryNameFor,
} from "@bokybot/protocol";

// Compile two local versions, use a real joined connection and the production gzip route,
// and act as the service manager. Neither child has access to the user's node identity.
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "a signed push replaces a standalone node and verifies the new process after exit 75",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-binary-update-"));
    const home = join(dir, "identity");
    const bin = join(dir, "bokybot-node");
    const target = nodeBinaryNameFor("linux", process.arch);
    if (!target) throw new Error("no native target");
    const build = (version: string, commit: string) => {
      const built = Bun.spawnSync(
        [
          process.execPath,
          "build",
          "--compile",
          "--external",
          "playwright",
          "--external",
          "playwright-core",
          "--root",
          "packages/node/src/files",
          "--define",
          `__BOKY_NODE_VERSION__=${JSON.stringify(version)}`,
          "--define",
          `__BOKY_NODE_COMMIT__=${JSON.stringify(commit)}`,
          `--outfile=${bin}`,
          "packages/node/src/cli.ts",
          "packages/node/src/files/grep-worker.ts",
        ],
        { cwd: join(import.meta.dir, "../..") },
      );
      expect(built.exitCode).toBe(0);
    };
    const config = testConfig({
      dataDir: join(dir, "hub"),
      nodeDir: dir,
      hubNode: false,
    });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      version: "2.0",
      commit: "abcdef2",
    });
    enableAllFeatures(assembled.storage);
    const server = await startHub(assembled.config, {
      logger: silentLogger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      pairing: assembled.pairing,
      routes: assembled.routes,
    });
    const client = new HubClient({
      url: server.url.replace(/^http/, "ws"),
      token: TEST_TOKEN,
      cache: false,
      bootstrap: false,
    });
    const launch = () =>
      Bun.spawn([bin, "--home", home], {
        env: { HOME: dir, PATH: "/usr/bin:/bin", INVOCATION_ID: "test" },
        stdout: "ignore",
        stderr: "ignore",
      });
    let child: ReturnType<typeof launch> | undefined;
    try {
      build("2.0", "abcdef2");
      const bytes = readFileSync(bin);
      const sha = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(join(dir, `${target}.gz`), gzipSync(bytes, { level: 1 }));
      writeFileSync(join(dir, `${target}.sha256`), sha);
      build("1.0", "abcdef1");
      const keys = await generateSigningKeyPair(true);
      const publicKey = await exportPublicKey(keys.publicKey);
      const deviceId = newId("device");
      const userId = BOOTSTRAP_USER_ID;
      const { hubKey, storage } = assembled;
      const cert = {
        v: 0 as const,
        deviceId,
        userId,
        publicKey,
        hubKeyId: hubKey.keyId,
        serial: "1".repeat(32),
        issuedAt: Date.now(),
      };
      storage.devices.create(userId, {
        id: deviceId,
        name: "Update test",
        kind: "desktop",
        status: "offline",
        publicKey,
        certSerial: cert.serial,
        createdAt: Date.now(),
      });
      await saveIdentity(home, {
        hub: server.url,
        deviceName: "Update test",
        hubPublicKey: hubKey.publicKey,
        hubKeyId: hubKey.keyId,
        publicKey,
        privateKey: keys.privateKey,
        certificate: {
          ...cert,
          sig: await hubKey.sign(deviceCertificateSigningInput(cert)),
        },
      });
      await client.connect();
      const waitFor = async (condition: () => boolean) => {
        const end = Date.now() + 30000;
        while (!condition()) {
          if (Date.now() > end) throw new Error("node transition timed out");
          await Bun.sleep(25);
        }
      };
      child = launch();
      await waitFor(
        () =>
          assembled.nodes.registry.isOnline(deviceId) ||
          child?.exitCode != null,
      );
      const status = async () =>
        (await client.deviceUpdateStatus()).devices.find(
          (d) => d.deviceId === deviceId,
        );
      expect(await status()).toMatchObject({
        nodeVersion: "1.0",
        nodeCommit: "abcdef1",
        pushSupported: true,
        updateAvailable: true,
      });
      await client.deviceUpdatePush(deviceId);
      await waitFor(
        () =>
          child?.exitCode != null ||
          client.store.getState().deviceUpdates[deviceId]?.stage === "failed",
      );
      expect((await status())?.stage).toBe("restarting");
      expect(await child.exited).toBe(NODE_UPDATE_EXIT_CODE);
      expect(existsSync(`${bin}.bak`)).toBe(true);
      child = launch();
      await waitFor(
        () =>
          client.store.getState().deviceUpdates[deviceId]?.stage ===
            "updated" && !existsSync(`${bin}.bak`),
      );
      expect(await status()).toMatchObject({
        nodeVersion: "2.0",
        nodeCommit: "abcdef2",
        stage: "updated",
        updateAvailable: false,
      });
      expect(
        storage.devices.get(userId, deviceId)?.info?.nodeBinarySha256,
      ).toBe(sha);
    } finally {
      if (child && child.exitCode === null) {
        child.kill();
        await child.exited;
      }
      await client.close();
      await server.stop();
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120000,
);
