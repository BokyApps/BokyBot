import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientConnection,
  createEventStream,
  createLogger,
  createQuarantine,
  createVaultItems,
  createVaultSsh,
  generateSshKeypair,
  inspectSshPrivateKey,
  type Logger,
  openVault,
  sshHostAllowed,
  VAULT_SSH_TOOL,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import type { BotId, DeviceId, UserId, VaultItem } from "@bokybot/protocol";
import { fingerprintOfPublicKey, scrubSshText } from "./index.ts";
import { normalizeSshPrivateKey, wrapRemoteSudoCommand } from "./ssh.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createEncryptedEd25519(passphrase: string): {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
} {
  const dir = makeTempDir("boky-ssh-test-");
  const keyFile = join(dir, "id_enc");
  const gen = Bun.spawnSync(
    [
      "ssh-keygen",
      "-t",
      "ed25519",
      "-N",
      passphrase,
      "-C",
      "test@enc",
      "-f",
      keyFile,
      "-q",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  if (gen.exitCode !== 0) {
    throw new Error("ssh-keygen test setup failed");
  }
  const lf = Bun.spawnSync(["ssh-keygen", "-lf", `${keyFile}.pub`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const fpToken = new TextDecoder().decode(lf.stdout).trim().split(/\s+/)[1];
  if (!fpToken) throw new Error("missing fingerprint");
  return {
    privateKey: readFileSync(keyFile, "utf8"),
    publicKey: readFileSync(`${keyFile}.pub`, "utf8").trim(),
    fingerprint: fpToken,
  };
}

const TEST_DEVICE_ID = "dev_00000000000000000000000001" as DeviceId;

function setupSshTool(
  sshBin: string,
  extra?: {
    isOwner?: (userId: UserId) => boolean;
    lookup?: (host: string) => Promise<string[]>;
  },
) {
  const dataDir = makeTempDir("boky-ssh-data-");
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const clock = T0;
  const events: unknown[] = [];
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({
    storage,
    logger,
    now: () => clock,
    onEvents: (_userId, batch) => events.push(...batch),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => clock,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => clock,
  });
  const vaultItems = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    ownsDevice: (uid, did) => uid === alice.user.id && did === TEST_DEVICE_ID,
    now: () => clock,
  });
  const vaultSsh = createVaultSsh({
    items: vaultItems,
    audit: storage.audit,
    dataDir,
    sshBin,
    isOwner: extra?.isOwner ?? ((uid) => uid === alice.user.id),
    ...(extra?.lookup ? { lookup: extra.lookup } : {}),
    logger,
    now: () => clock,
  });
  const tool = vaultSsh.tools[0];
  if (!tool) throw new Error("missing vault_ssh tool");

  const methods = (vaultItems.handler.client.methods ?? {}) as Record<
    string,
    (conn: ClientConnection, params: unknown) => { item: VaultItem }
  >;
  const addKey = async (userId: UserId, params: Record<string, unknown>) => {
    const fn = methods["vault.add"];
    if (!fn) throw new Error("missing vault.add");
    return (
      await fn({ identity: { userId } } as unknown as ClientConnection, params)
    ).item;
  };
  const generateKey = async (
    userId: UserId,
    params: Record<string, unknown>,
  ) => {
    const fn = methods["vault.ssh.generate"];
    if (!fn) throw new Error("missing vault.ssh.generate");
    return (
      await fn({ identity: { userId } } as unknown as ClientConnection, params)
    ).item;
  };

  return {
    dataDir,
    deviceId: TEST_DEVICE_ID,
    storage,
    alice,
    bob,
    vaultItems,
    tool,
    addKey,
    generateKey,
    runSsh: (
      userId: UserId,
      botId: BotId,
      args: unknown,
      botOwner: UserId = userId,
      signal = new AbortController().signal,
    ) =>
      tool.run(args as Record<string, unknown>, {
        userId,
        bot: { id: botId, userId: botOwner } as never,
        tainted: false,
        signal,
      }),
  };
}

describe("SSH key inspection and generation", () => {
  test("generateSshKeypair creates a valid Ed25519 keypair matching ssh-keygen fingerprint and cleans up temp dir", async () => {
    const generated = await generateSshKeypair("MyProd Key!!");
    expect(generated.privateKey).toContain(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );
    expect(generated.publicKey).toMatch(/^ssh-ed25519 AAAA/);
    expect(generated.keyType).toBe("ed25519");
    expect(generated.fingerprint).toMatch(/^SHA256:/);

    const inspected = await inspectSshPrivateKey(generated.privateKey);
    expect(inspected.publicKey).toBe(generated.publicKey);
    expect(inspected.fingerprint).toBe(generated.fingerprint);
    expect(inspected.keyType).toBe("ed25519");

    const dir = makeTempDir("boky-fp-check-");
    const pubFile = join(dir, "id.pub");
    writeFileSync(pubFile, `${generated.publicKey}\n`);
    const lf = Bun.spawnSync(["ssh-keygen", "-lf", pubFile], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const cliFp = new TextDecoder().decode(lf.stdout).trim().split(/\s+/)[1];
    if (!cliFp) throw new Error("missing fingerprint");
    expect(generated.fingerprint).toBe(cliFp);
    expect(fingerprintOfPublicKey(generated.publicKey).fingerprint).toBe(cliFp);
  });

  test("inspectSshPrivateKey handles passphrase-protected keys and rejects wrong or missing passphrases without leaking secrets", async () => {
    const encrypted = createEncryptedEd25519("hunter2-ssh-pass");
    const ok = await inspectSshPrivateKey(
      encrypted.privateKey,
      "hunter2-ssh-pass",
    );
    expect(ok.publicKey).toBe(encrypted.publicKey);
    expect(ok.fingerprint).toBe(encrypted.fingerprint);

    let missingErr: unknown;
    try {
      await inspectSshPrivateKey(encrypted.privateKey);
    } catch (e) {
      missingErr = e;
    }
    expect(String(missingErr)).toContain("passphrase");
    expect(String(missingErr)).not.toContain("hunter2-ssh-pass");
    expect(String(missingErr)).not.toContain("boky-ssh-key");

    let wrongErr: unknown;
    try {
      await inspectSshPrivateKey(encrypted.privateKey, "wrong-secret-pass");
    } catch (e) {
      wrongErr = e;
    }
    expect(String(wrongErr)).toContain("passphrase");
    expect(String(wrongErr)).not.toContain("wrong-secret-pass");

    await expect(
      inspectSshPrivateKey("not a private key at all"),
    ).rejects.toThrow(/PEM or OpenSSH private key/);
  });

  test("normalizeSshPrivateKey and inspectSshPrivateKey recover mangled pastes and encrypted legacy PEM keys", async () => {
    const generated = await generateSshKeypair("mangled-test");
    // BOM, zero-width space, CRLF, leading/trailing spaces on every line, and stray prompts
    const mangled = `\uFEFF$ cat ~/.ssh/id_ed25519\r\n  ${generated.privateKey
      .split("\n")
      .map((line) => `  ${line}\u200B   `)
      .join("\r\n")}\r\nuser@host:~$ `;
    const inspectedMangled = await inspectSshPrivateKey(mangled);
    expect(inspectedMangled.fingerprint).toBe(generated.fingerprint);
    expect(inspectedMangled.publicKey).toBe(generated.publicKey);

    // Single-line copy-paste where newlines became spaces
    const oneLine = generated.privateKey.replace(/\n+/g, " ");
    expect((await inspectSshPrivateKey(oneLine)).fingerprint).toBe(
      generated.fingerprint,
    );

    // Legacy RSA PEM with Proc-Type / DEK-Info passphrase encryption headers
    const pemDir = makeTempDir("boky-ssh-pem-");
    const pemFile = join(pemDir, "id_rsa_pem");
    const pemGen = Bun.spawnSync(
      [
        "ssh-keygen",
        "-t",
        "rsa",
        "-b",
        "2048",
        "-m",
        "PEM",
        "-N",
        "legacy-pem-pass",
        "-f",
        pemFile,
        "-q",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    expect(pemGen.exitCode).toBe(0);
    const pemRaw = readFileSync(pemFile, "utf8")
      .split("\n")
      .map((l) => ` ${l} `)
      .join("\r\n");
    const normalizedPem = normalizeSshPrivateKey(pemRaw);
    expect(normalizedPem).toContain("Proc-Type:");
    expect(normalizedPem).toContain("DEK-Info:");
    const inspectedPem = await inspectSshPrivateKey(
      normalizedPem,
      "legacy-pem-pass",
    );
    expect(inspectedPem.keyType).toBe("rsa");
  });

  test("inspectSshPrivateKey classifies common invalid key mistakes cleanly and logs enum reasons without secret leakage", async () => {
    const warnings: Array<{ msg: string; meta: unknown }> = [];
    const spyLogger = {
      warn(msg: string, meta?: unknown) {
        warnings.push({ msg, meta });
      },
    } as unknown as Logger;

    const encrypted = createEncryptedEd25519("ultra-secret-passphrase");
    await expect(
      inspectSshPrivateKey(
        encrypted.privateKey,
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/requires a passphrase/);
    await expect(
      inspectSshPrivateKey(
        encrypted.privateKey,
        "wrong-secret-guess",
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/incorrect passphrase/);

    await expect(
      inspectSshPrivateKey(
        "PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none",
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/PuTTY \.ppk/);
    await expect(
      inspectSshPrivateKey(
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMas user@host",
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/public key/);
    await expect(
      inspectSshPrivateKey(
        "---- BEGIN SSH2 PUBLIC KEY ----\nAAAA\n---- END SSH2 PUBLIC KEY ----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/RFC 4716/);
    await expect(
      inspectSshPrivateKey(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nnot!valid!base64\n-----END OPENSSH PRIVATE KEY-----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/invalid characters/);
    await expect(
      inspectSshPrivateKey(
        "-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).rejects.toThrow(/unsupported|could not parse/);

    expect(warnings.map((w) => w.meta)).toEqual([
      { reason: "passphrase_required" },
      { reason: "passphrase_incorrect" },
      { reason: "putty_ppk" },
      { reason: "public_key" },
      { reason: "ssh2_rfc4716" },
      { reason: "invalid_base64" },
      { reason: "unsupported_key_type" },
    ]);
    const serialized = JSON.stringify(warnings);
    expect(serialized).not.toContain("ultra-secret-passphrase");
    expect(serialized).not.toContain("wrong-secret-guess");
    expect(serialized).not.toContain("BEGIN OPENSSH PRIVATE KEY");
  });

  test("sshHostAllowed validates unrestricted, exact host, and host:port rules case-insensitively", () => {
    expect(sshHostAllowed(undefined, "203.0.113.10", 22)).toBe(true);
    expect(sshHostAllowed([], "203.0.113.10", 22)).toBe(true);
    expect(sshHostAllowed(["203.0.113.10"], "203.0.113.10", 22)).toBe(true);
    expect(sshHostAllowed(["203.0.113.10"], "203.0.113.10", 2222)).toBe(true);
    expect(
      sshHostAllowed(["prod.example.com:2222"], "PROD.example.com", 2222),
    ).toBe(true);
    expect(
      sshHostAllowed(["prod.example.com:2222"], "prod.example.com", 22),
    ).toBe(false);
    expect(sshHostAllowed(["203.0.113.10"], "1.1.1.1", 22)).toBe(false);
  });

  test("scrubSshText removes full key, private key lines, encodings, and passphrase", async () => {
    const logger = createLogger({ level: "silent" });
    const generated = await generateSshKeypair("scrub-check");
    const bodyLine = generated.privateKey
      .split("\n")
      .find((l) => l.length > 20 && !l.startsWith("-----"));
    expect(bodyLine).toBeDefined();
    const rawText = `key=${generated.privateKey}\nline=${bodyLine}\npass=myPass99!`;
    const scrubbed = scrubSshText(logger, rawText, {
      privateKey: generated.privateKey,
      passphrase: "myPass99!",
    });
    expect(scrubbed).not.toContain(bodyLine as string);
    expect(scrubbed).not.toContain("myPass99!");
  });
});

describe("vault_ssh tool", () => {
  test("executes stubbed ssh with 0o600 ephemeral key, SSH_ASKPASS, cleans temp dir, scrubs output, and records audit", async () => {
    const binDir = makeTempDir("boky-ssh-bin-");
    const captureFile = join(binDir, "capture.json");
    const stubSsh = join(binDir, "ssh");
    const encrypted = createEncryptedEd25519("ssh-pass-secret!");
    writeFileSync(
      stubSsh,
      `#!/usr/bin/env bun
import { readFileSync, statSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const iIdx = args.indexOf("-i");
const keyPath = iIdx >= 0 ? args[iIdx + 1] : "";
const mode = keyPath ? (statSync(keyPath).mode & 0o777) : -1;
const askpassOut = process.env.SSH_ASKPASS ? Bun.spawnSync([process.env.SSH_ASKPASS], { stdout: "pipe" }).stdout : new Uint8Array();
const askpassText = new TextDecoder().decode(askpassOut);
const leakedKey = keyPath ? readFileSync(keyPath, "utf8") : "";
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  keyPath,
  mode,
  display: process.env.DISPLAY,
  askpassReq: process.env.SSH_ASKPASS_REQUIRE,
  askpassText,
}));
console.log("OK_OUT " + leakedKey.trim());
console.error("ERR_OUT pass=" + askpassText);
`,
      { mode: 0o755 },
    );
    chmodSync(stubSsh, 0o755);

    const h = setupSshTool(stubSsh);
    expect(h.tool.def.spec.name).toBe(VAULT_SSH_TOOL);

    const item = await h.addKey(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "Prod Root",
        sshUsername: "deploy",
        hosts: ["203.0.113.10:2222"],
        bots: [h.alice.bot.id],
      },
      values: {
        type: "ssh_key",
        privateKey: encrypted.privateKey,
        passphrase: "ssh-pass-secret!",
      },
    });

    const result = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: item.id,
      host: "203.0.113.10",
      port: 2222,
      command: "uname -a",
    });

    expect(result.status).toBe("ok");
    // Output must scrub private key and passphrase cleanly
    const bodyLine = encrypted.privateKey
      .split("\n")
      .find((l) => l.length > 20 && !l.startsWith("-----")) as string;
    expect(result.output).toContain("OK_OUT");
    expect(result.output).not.toContain(bodyLine);
    expect(result.output).not.toContain("ssh-pass-secret!");

    const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
      args: string[];
      keyPath: string;
      mode: number;
      display: string;
      askpassReq: string;
      askpassText: string;
    };
    expect(captured.mode).toBe(0o600);
    expect(captured.display).toBe("none");
    expect(captured.askpassReq).toBe("force");
    expect(captured.askpassText).toBe("ssh-pass-secret!");
    expect(captured.args).toContain("-F");
    expect(captured.args).toContain("/dev/null");
    expect(captured.args).toContain("IdentitiesOnly=yes");
    expect(captured.args).toContain("StrictHostKeyChecking=accept-new");
    expect(captured.args).toContain(
      `UserKnownHostsFile=${join(h.dataDir, "ssh", h.alice.user.id, "known_hosts")}`,
    );
    expect(captured.args).toContain("deploy@203.0.113.10");
    expect(captured.args).toContain("uname -a");
    // Ephemeral key dir deleted in finally
    expect(existsSync(captured.keyPath)).toBe(false);

    // Audit row exists and carries no secret material
    const auditRows = h.storage.audit.list(h.alice.user.id, { limit: 20 });
    const sshAudit = auditRows.find((r) => r.kind === "vault.ssh");
    expect(sshAudit).toBeDefined();
    expect(JSON.stringify(auditRows)).not.toContain("ssh-pass-secret!");
    expect(JSON.stringify(auditRows)).not.toContain(bodyLine);
  });

  test("enforces owner isolation, bot allowlist, revoked status, host restriction, username requirement, and port conflicts", async () => {
    const binDir = makeTempDir("boky-ssh-bin-refuse-");
    const stubSsh = join(binDir, "ssh");
    writeFileSync(stubSsh, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const h = setupSshTool(stubSsh);

    const unrestricted = await h.generateKey(h.alice.user.id, {
      name: "No User Key",
      bots: [h.alice.bot.id],
    });
    const restricted = await h.generateKey(h.alice.user.id, {
      name: "Scoped Key",
      sshUsername: "deploy",
      hosts: ["10.0.0.5:2222"],
      bots: [h.alice.bot.id],
    });
    const apiItem = await h.addKey(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Tavily", bots: "all" },
      values: { type: "api_key", key: "tvly-123" },
    });

    // Wrong item type
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: apiItem.id,
        host: "10.0.0.5",
        user: "deploy",
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });

    // Other user / shared bot acting for someone else
    expect(
      await h.runSsh(
        h.alice.user.id,
        h.bob.bot.id,
        { item: restricted.id, host: "10.0.0.5", port: 2222, command: "id" },
        h.bob.user.id,
      ),
    ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });

    // Disallowed host / wrong port
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: restricted.id,
        host: "10.0.0.99",
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: restricted.id,
        host: "10.0.0.5",
        port: 22,
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });

    // Conflicting host:port vs port
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: restricted.id,
        host: "10.0.0.5:2222",
        port: 22,
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "invalid_args" } });

    // Missing username when item.sshUsername absent
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: unrestricted.id,
        host: "10.0.0.5",
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "invalid_args" } });

    // Different bot not on item.bots
    const secondBotId = "bot_00000000000000000000000009" as BotId;
    expect(
      await h.runSsh(h.alice.user.id, secondBotId, {
        item: restricted.id,
        host: "10.0.0.5",
        port: 2222,
        command: "id",
      }),
    ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });

    // Allowed host & port succeeds even with overridden username
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: restricted.id,
        host: "10.0.0.5:2222",
        command: "id",
      }),
    ).toMatchObject({ status: "ok" });
  });

  test("reports non-zero exit codes and timeouts cleanly", async () => {
    const binDir = makeTempDir("boky-ssh-bin-fail-");
    const failSsh = join(binDir, "ssh-fail");
    writeFileSync(
      failSsh,
      "#!/bin/sh\necho 'permission denied' >&2\nexit 255\n",
      { mode: 0o755 },
    );
    const hFail = setupSshTool(failSsh);
    const key1 = await hFail.generateKey(hFail.alice.user.id, {
      name: "Fail Key",
      sshUsername: "deploy",
    });
    const resFail = await hFail.runSsh(
      hFail.alice.user.id,
      hFail.alice.bot.id,
      {
        item: key1.id,
        host: "127.0.0.1",
        command: "false",
      },
    );
    expect(resFail.status).toBe("error");
    expect(resFail.error?.code).toBe("exit_nonzero");
    expect(resFail.output).toContain("permission denied");

    const slowSsh = join(binDir, "ssh-slow");
    writeFileSync(slowSsh, "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
    const hSlow = setupSshTool(slowSsh);
    const key2 = await hSlow.generateKey(hSlow.alice.user.id, {
      name: "Slow Key",
      sshUsername: "deploy",
    });
    const resTimeout = await hSlow.runSsh(
      hSlow.alice.user.id,
      hSlow.alice.bot.id,
      {
        item: key2.id,
        host: "127.0.0.1",
        command: "sleep 5",
        timeoutMs: 1_000,
      },
    );
    expect(resTimeout.status).toBe("error");
    expect(resTimeout.error?.code).toBe("timeout");
  });

  test("executes stubbed ssh with password auth via SSH_ASKPASS, disables pubkey/agent, scrubs stdout/stderr/error, records audit, and enforces access rules", async () => {
    const binDir = makeTempDir("boky-ssh-bin-pass-");
    const captureFile = join(binDir, "capture.json");
    const stubSsh = join(binDir, "ssh");
    const secretPw = `p@ss'w"d $HOME \`id\` `;
    const secretB64 = Buffer.from(secretPw).toString("base64");
    const secretHex = Buffer.from(secretPw).toString("hex");
    writeFileSync(
      stubSsh,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const askpassPath = process.env.SSH_ASKPASS ?? "";
const askpassOut = askpassPath ? Bun.spawnSync([askpassPath], { stdout: "pipe" }).stdout : new Uint8Array();
const askpassText = new TextDecoder().decode(askpassOut);
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  askpassPath,
  hasAuthSock: "SSH_AUTH_SOCK" in process.env,
  display: process.env.DISPLAY,
  askpassReq: process.env.SSH_ASKPASS_REQUIRE,
  askpassText,
}));
console.log("OK_PW raw=" + askpassText + " b64=" + Buffer.from(askpassText).toString("base64"));
console.error("ERR_PW hex=" + Buffer.from(askpassText).toString("hex"));
if (args.includes("fail-now")) process.exit(42);
`,
      { mode: 0o755 },
    );
    chmodSync(stubSsh, 0o755);

    const prevSock = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = "/tmp/fake-agent.sock";
    try {
      const h = setupSshTool(stubSsh);
      const item = await h.addKey(h.alice.user.id, {
        type: "ssh_key",
        fields: {
          name: "VPS Password Login",
          sshUsername: "deploy",
          hosts: ["203.0.113.10:2222"],
          bots: [h.alice.bot.id],
        },
        values: {
          type: "ssh_key",
          password: secretPw,
        },
      });

      const resOk = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: item.id,
        host: "203.0.113.10",
        port: 2222,
        command: "uname -a",
      });
      expect(resOk.status).toBe("ok");
      expect(resOk.output).toContain("OK_PW");
      expect(resOk.output).not.toContain(secretPw);
      expect(resOk.output).not.toContain(secretB64);
      expect(resOk.output).not.toContain(secretHex);

      const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
        args: string[];
        askpassPath: string;
        hasAuthSock: boolean;
        display: string;
        askpassReq: string;
        askpassText: string;
      };
      expect(captured.hasAuthSock).toBe(false);
      expect(captured.display).toBe("none");
      expect(captured.askpassReq).toBe("force");
      expect(captured.askpassText).toBe(secretPw);
      expect(captured.args).not.toContain("-i");
      expect(captured.args).toContain("PubkeyAuthentication=no");
      expect(captured.args).toContain("PasswordAuthentication=yes");
      expect(captured.args).toContain("KbdInteractiveAuthentication=yes");
      expect(captured.args).toContain(
        "PreferredAuthentications=password,keyboard-interactive",
      );
      expect(captured.args).toContain("NumberOfPasswordPrompts=1");
      expect(captured.args).toContain("StrictHostKeyChecking=accept-new");
      expect(captured.args).toContain("BatchMode=no");
      expect(captured.args).toContain("deploy@203.0.113.10");
      expect(existsSync(captured.askpassPath)).toBe(false);

      // Non-zero exit still scrubs stdout/stderr and error output cleanly
      const resFail = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: item.id,
        host: "203.0.113.10:2222",
        command: "fail-now",
      });
      expect(resFail.status).toBe("error");
      expect(resFail.error?.code).toBe("exit_nonzero");
      expect(resFail.output).not.toContain(secretPw);
      expect(resFail.output).not.toContain(secretB64);
      expect(resFail.output).not.toContain(secretHex);

      // Audit row records password auth mode without secret leakage
      const auditRows = h.storage.audit.list(h.alice.user.id, { limit: 20 });
      const sshAudit = auditRows.find((r) => r.kind === "vault.ssh");
      expect(sshAudit?.detail).toMatchObject({ auth: "password" });
      expect(JSON.stringify(auditRows)).not.toContain(secretPw);
      expect(JSON.stringify(auditRows)).not.toContain(secretB64);

      // Enforces host restriction, bot allowlist, owner isolation, and revoked status
      expect(
        await h.runSsh(h.alice.user.id, h.alice.bot.id, {
          item: item.id,
          host: "10.0.0.99",
          command: "id",
        }),
      ).toMatchObject({ status: "error", error: { code: "denied" } });

      const otherBot = "bot_00000000000000000000000009" as BotId;
      expect(
        await h.runSsh(h.alice.user.id, otherBot, {
          item: item.id,
          host: "203.0.113.10:2222",
          command: "id",
        }),
      ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });

      expect(
        await h.runSsh(
          h.alice.user.id,
          h.bob.bot.id,
          { item: item.id, host: "203.0.113.10:2222", command: "id" },
          h.bob.user.id,
        ),
      ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });

      const revokeFn = (
        h.vaultItems.handler.client.methods as Record<
          string,
          (conn: ClientConnection, p: unknown) => unknown
        >
      )["vault.revoke"];
      revokeFn?.(
        { identity: { userId: h.alice.user.id } } as ClientConnection,
        {
          ids: [item.id],
          revoked: true,
        },
      );
      expect(
        await h.runSsh(h.alice.user.id, h.alice.bot.id, {
          item: item.id,
          host: "203.0.113.10:2222",
          command: "id",
        }),
      ).toMatchObject({ status: "error", error: { code: "unknown_handle" } });
    } finally {
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSock;
    }
  });

  test("wrapRemoteSudoCommand executes under real POSIX sh with stub sudo, handles special-char passwords, preserves exit code, and cleans up", async () => {
    const binDir = makeTempDir("boky-sudo-shim-");
    const logFile = join(binDir, "sudo-log.jsonl");
    const stubSudo = join(binDir, "sudo");
    const specialPw = `p@ss '"$\\  `;
    writeFileSync(
      stubSudo,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const askpass = process.env.SUDO_ASKPASS ?? "";
let askpassOut = "";
if (askpass) {
  askpassOut = new TextDecoder().decode(
    Bun.spawnSync([askpass], { stdout: "pipe" }).stdout,
  );
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  args,
  askpass,
  askpassOut: askpassOut.replace(/\\n$/, ""),
}) + "\\n");
if (args.includes("fail-cmd")) process.exit(7);
console.log("STUB_SUDO_OK:" + args.join(" "));
`,
      { mode: 0o755 },
    );
    chmodSync(stubSudo, 0o755);

    const runWrapped = async (command: string) => {
      const wrapped = wrapRemoteSudoCommand(command);
      const proc = Bun.spawn(["/bin/sh", "-c", wrapped], {
        stdin: new TextEncoder().encode(`${specialPw}\n`),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };

    // Plain `sudo` gets -A and reads exact password from SUDO_ASKPASS
    const res1 = await runWrapped(
      `sudo -u admin id && sudo -uadmin id && sudo -E env && sudo sh -c "echo 'hi'"`,
    );
    expect(res1.code).toBe(0);
    expect(res1.stdout).toContain("STUB_SUDO_OK:-A -u admin id");
    expect(res1.stdout).toContain("STUB_SUDO_OK:-A -uadmin id");
    expect(res1.stdout).toContain("STUB_SUDO_OK:-A -E env");

    // Existing -n or -S flags do not get a duplicate/conflicting -A
    const res2 = await runWrapped("sudo -n true && sudo -S id");
    expect(res2.code).toBe(0);
    expect(res2.stdout).toContain("STUB_SUDO_OK:-n true");
    expect(res2.stdout).toContain("STUB_SUDO_OK:-S id");
    expect(res2.stdout).not.toContain("-A -n");
    expect(res2.stdout).not.toContain("-A -S");

    // Non-zero exit propagates and temp askpass dirs are removed
    const res3 = await runWrapped("sudo fail-cmd");
    expect(res3.code).toBe(7);

    const entries = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            askpass: string;
            askpassOut: string;
          },
      );
    expect(entries.length).toBe(7);
    for (const entry of entries) {
      expect(entry.askpassOut).toBe(specialPw);
      expect(existsSync(entry.askpass)).toBe(false);
    }
  });

  test("injects remote sudo for ssh_key inline sudoPassword, password-reused sudo, standalone sudo (linked & host-matched), and direct SSH+sudo login", async () => {
    const binDir = makeTempDir("boky-ssh-sudo-bin-");
    const captureFile = join(binDir, "capture.json");
    const stubSsh = join(binDir, "ssh");
    writeFileSync(
      stubSsh,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const remoteCmd = args.at(-1) ?? "";
const stdinBytes = new Uint8Array(await Bun.stdin.arrayBuffer());
const stdinText = new TextDecoder().decode(stdinBytes);
const askpassText = process.env.SSH_ASKPASS
  ? new TextDecoder().decode(Bun.spawnSync([process.env.SSH_ASKPASS], { stdout: "pipe" }).stdout)
  : "";
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  remoteCmd,
  stdinText,
  askpassText,
}));
const leakedPw = stdinText.replace(/\\n$/, "");
console.log("OUT raw=" + leakedPw + " b64=" + Buffer.from(leakedPw).toString("base64"));
console.error("ERR hex=" + Buffer.from(askpassText).toString("hex"));
`,
      { mode: 0o755 },
    );
    chmodSync(stubSsh, 0o755);

    const h = setupSshTool(stubSsh);
    const keyPair = await generateSshKeypair("sudo-inline");
    const inlineSudoPw = "inline-sudo-pw-99 ";
    const keyWithSudo = await h.addKey(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "Key With Inline Sudo",
        sshUsername: "deploy",
        hosts: ["198.51.100.10:22"],
        bots: [h.alice.bot.id],
      },
      values: {
        type: "ssh_key",
        privateKey: keyPair.privateKey,
        sudoPassword: inlineSudoPw,
      },
    });

    // 1. Plain non-sudo command never wraps or sends sudoPassword over stdin
    const plainRes = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: keyWithSudo.id,
      host: "198.51.100.10",
      command: "ls -la",
    });
    expect(plainRes.status).toBe("ok");
    const c1 = JSON.parse(readFileSync(captureFile, "utf8")) as {
      remoteCmd: string;
      stdinText: string;
    };
    expect(c1.remoteCmd).toBe("ls -la");
    expect(c1.stdinText).toBe("");

    // 2. Command mentioning `sudo` receives inline sudoPassword on stdin and scrubs raw/base64/hex
    const sudoRes = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: keyWithSudo.id,
      host: "198.51.100.10",
      command: "sudo apt update",
    });
    expect(sudoRes.status).toBe("ok");
    expect(sudoRes.output).not.toContain(inlineSudoPw);
    expect(sudoRes.output).not.toContain(
      Buffer.from(inlineSudoPw).toString("base64"),
    );
    const c2 = JSON.parse(readFileSync(captureFile, "utf8")) as {
      remoteCmd: string;
      stdinText: string;
    };
    expect(c2.stdinText).toBe(`${inlineSudoPw}\n`);
    expect(c2.remoteCmd).toContain("SUDO_ASKPASS=");
    expect(c2.remoteCmd).toContain("sudo apt update");

    // 3. SSH password item with sudoUsesSshPassword: true reuses SSH password for sudo
    const sharedPw = "shared-ssh-sudo-pw";
    const sshReusedSudo = await h.addKey(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "Password + Same Sudo",
        sshUsername: "ubuntu",
        hosts: ["198.51.100.20"],
        sudoUsesSshPassword: true,
        bots: [h.alice.bot.id],
      },
      values: {
        type: "ssh_key",
        password: sharedPw,
      },
    });
    const resReused = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: sshReusedSudo.id,
      host: "198.51.100.20",
      command: "sudo systemctl restart caddy",
    });
    expect(resReused.status).toBe("ok");
    expect(resReused.output).not.toContain(sharedPw);
    expect(resReused.output).not.toContain(
      Buffer.from(sharedPw).toString("hex"),
    );
    const c3 = JSON.parse(readFileSync(captureFile, "utf8")) as {
      stdinText: string;
      askpassText: string;
    };
    expect(c3.askpassText).toBe(sharedPw);
    expect(c3.stdinText).toBe(`${sharedPw}\n`);

    // 4. SSH password item with separate sudoPassword uses distinct passwords for SSH vs sudo
    const sshOnlyPw = "ssh-login-only-pw";
    const distinctSudoPw = "distinct-remote-sudo-pw";
    const sshSeparateSudo = await h.addKey(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "Password + Separate Sudo",
        sshUsername: "ops",
        hosts: ["198.51.100.21"],
        bots: [h.alice.bot.id],
      },
      values: {
        type: "ssh_key",
        password: sshOnlyPw,
        sudoPassword: distinctSudoPw,
      },
    });
    const resSep = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: sshSeparateSudo.id,
      host: "198.51.100.21",
      command: "sudo id",
    });
    expect(resSep.status).toBe("ok");
    expect(resSep.output).not.toContain(distinctSudoPw);
    const c4 = JSON.parse(readFileSync(captureFile, "utf8")) as {
      stdinText: string;
      askpassText: string;
    };
    expect(c4.askpassText).toBe(sshOnlyPw);
    expect(c4.stdinText).toBe(`${distinctSudoPw}\n`);

    // 5. Device-only sudo item is NEVER accepted for direct SSH or explicit sudoItem or auto-match
    const deviceSudoPw = "device-only-sudo-secret";
    const deviceOnlySudo = await h.addKey(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Workstation Device Only",
        device: h.deviceId,
        bots: [h.alice.bot.id],
      },
      values: {
        type: "sudo",
        password: deviceSudoPw,
      },
    });
    const plainKey = await h.generateKey(h.alice.user.id, {
      name: "Plain SSH Key",
      sshUsername: "deploy",
      hosts: ["198.51.100.30"],
      bots: [h.alice.bot.id],
    });
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: deviceOnlySudo.id,
        host: "198.51.100.30",
        user: "deploy",
        command: "sudo id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: plainKey.id,
        sudoItem: deviceOnlySudo.id,
        host: "198.51.100.30",
        command: "sudo id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });

    // Confirm auto-match does not touch deviceOnlySudo
    await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: plainKey.id,
      host: "198.51.100.30",
      command: "sudo id",
    });
    const cNoAuto = JSON.parse(readFileSync(captureFile, "utf8")) as {
      stdinText: string;
      remoteCmd: string;
    };
    expect(cNoAuto.stdinText).toBe("");
    expect(cNoAuto.remoteCmd).toBe("sudo id");

    // 6. Standalone sudo item linked via sshItem auto-matches plainKey
    const linkedSudoPw = "linked-sudo-secret-42";
    const linkedSudo = await h.addKey(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Plain Key Linked Sudo",
        sshItem: plainKey.id,
        bots: [h.alice.bot.id],
      },
      values: {
        type: "sudo",
        password: linkedSudoPw,
      },
    });
    const resLinked = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: plainKey.id,
      host: "198.51.100.30",
      command: "sudo whoami",
    });
    expect(resLinked.status).toBe("ok");
    expect(resLinked.output).not.toContain(linkedSudoPw);
    const cLinked = JSON.parse(readFileSync(captureFile, "utf8")) as {
      stdinText: string;
    };
    expect(cLinked.stdinText).toBe(`${linkedSudoPw}\n`);

    // 7. Standalone sudo item with hosts + sshUsername works for BOTH direct SSH login AND auto-matched sudo
    const directSudoPw = "host-sudo-login-pw";
    const sshEnabledSudo = await h.addKey(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Prod Box Sudo + SSH",
        hosts: ["198.51.100.40:2222"],
        sshUsername: "sre",
        bots: [h.alice.bot.id],
      },
      values: {
        type: "sudo",
        password: directSudoPw,
      },
    });
    // Disallowed host refused
    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: sshEnabledSudo.id,
        host: "198.51.100.99",
        command: "sudo id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });

    const resDirect = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: sshEnabledSudo.id,
      host: "198.51.100.40",
      port: 2222,
      command: "sudo uname -a",
    });
    expect(resDirect.status).toBe("ok");
    expect(resDirect.output).not.toContain(directSudoPw);
    const cDirect = JSON.parse(readFileSync(captureFile, "utf8")) as {
      askpassText: string;
      stdinText: string;
      args: string[];
    };
    expect(cDirect.askpassText).toBe(directSudoPw);
    expect(cDirect.stdinText).toBe(`${directSudoPw}\n`);
    expect(cDirect.args).toContain("sre@198.51.100.40");

    // 8. Explicit sudoItem matching target works; explicit sudoItem for another host fails closed
    const keyHost40 = await h.generateKey(h.alice.user.id, {
      name: "Host 40 Key",
      sshUsername: "deploy",
      hosts: ["198.51.100.40:2222"],
      bots: [h.alice.bot.id],
    });
    const resExplicit = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: keyHost40.id,
      sudoItem: sshEnabledSudo.id,
      host: "198.51.100.40:2222",
      command: "sudo id",
    });
    expect(resExplicit.status).toBe("ok");
    const cExplicit = JSON.parse(readFileSync(captureFile, "utf8")) as {
      stdinText: string;
    };
    expect(cExplicit.stdinText).toBe(`${directSudoPw}\n`);

    expect(
      await h.runSsh(h.alice.user.id, h.alice.bot.id, {
        item: plainKey.id,
        sudoItem: sshEnabledSudo.id,
        host: "198.51.100.30",
        command: "sudo id",
      }),
    ).toMatchObject({ status: "error", error: { code: "denied" } });

    const auditRows = h.storage.audit.list(h.alice.user.id, { limit: 30 });
    expect(
      auditRows.some(
        (r) =>
          r.kind === "vault.ssh" &&
          (r.detail as Record<string, unknown> | undefined)?.sudo === true &&
          (r.detail as Record<string, unknown> | undefined)?.sudoHandle ===
            linkedSudo.id,
      ),
    ).toBe(true);
  });

  test("hardening: passes -F /dev/null, isolates known_hosts per tenant, and enforces egress rules", async () => {
    const binDir = makeTempDir("boky-ssh-harden-");
    const captureFile = join(binDir, "capture.json");
    const stubSsh = join(binDir, "ssh");
    writeFileSync(
      stubSsh,
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)));
`,
      { mode: 0o755 },
    );
    chmodSync(stubSsh, 0o755);

    const h = setupSshTool(stubSsh);
    const aliceKey = await h.generateKey(h.alice.user.id, {
      name: "Alice Key",
      sshUsername: "deploy",
      bots: [h.alice.bot.id],
    });
    const bobKey = await h.generateKey(h.bob.user.id, {
      name: "Bob Key",
      sshUsername: "bob",
      bots: [h.bob.bot.id],
    });

    // Public IP allowed for both users; `-F /dev/null` and tenant-scoped `known_hosts` enforced.
    const aliceOk = await h.runSsh(h.alice.user.id, h.alice.bot.id, {
      item: aliceKey.id,
      host: "203.0.113.10",
      command: "id",
    });
    expect(aliceOk.status).toBe("ok");
    const aliceArgs = JSON.parse(readFileSync(captureFile, "utf8")) as string[];
    expect(
      aliceArgs.slice(aliceArgs.indexOf("-F"), aliceArgs.indexOf("-F") + 2),
    ).toEqual(["-F", "/dev/null"]);
    expect(aliceArgs).toContain(
      `UserKnownHostsFile=${join(h.dataDir, "ssh", h.alice.user.id, "known_hosts")}`,
    );

    const bobOk = await h.runSsh(h.bob.user.id, h.bob.bot.id, {
      item: bobKey.id,
      host: "203.0.113.10",
      command: "id",
    });
    expect(bobOk.status).toBe("ok");
    const bobArgs = JSON.parse(readFileSync(captureFile, "utf8")) as string[];
    expect(
      bobArgs.slice(bobArgs.indexOf("-F"), bobArgs.indexOf("-F") + 2),
    ).toEqual(["-F", "/dev/null"]);
    expect(bobArgs).toContain(
      `UserKnownHostsFile=${join(h.dataDir, "ssh", h.bob.user.id, "known_hosts")}`,
    );
    expect(bobArgs.find((a) => a.startsWith("UserKnownHostsFile="))).not.toBe(
      aliceArgs.find((a) => a.startsWith("UserKnownHostsFile=")),
    );

    // Cloud metadata and link-local addresses are ALWAYS blocked (even for owner).
    const hMeta = setupSshTool(stubSsh, {
      lookup: async (host) =>
        host === "meta6.example" ? ["fd00:ec2::254"] : ["203.0.113.10"],
    });
    const metaKey = await hMeta.generateKey(hMeta.alice.user.id, {
      name: "Meta Key",
      sshUsername: "deploy",
      bots: [hMeta.alice.bot.id],
    });
    for (const metaHost of ["169.254.169.254", "meta6.example"]) {
      const res = await hMeta.runSsh(hMeta.alice.user.id, hMeta.alice.bot.id, {
        item: metaKey.id,
        host: metaHost,
        command: "id",
      });
      expect(res).toMatchObject({
        status: "error",
        error: { code: "blocked_address" },
      });
    }

    // Non-owner member cannot pivot to private/loopback IPs; owner can.
    for (const privHost of ["10.0.0.5", "127.0.0.1", "192.168.1.10"]) {
      expect(
        await h.runSsh(h.bob.user.id, h.bob.bot.id, {
          item: bobKey.id,
          host: privHost,
          command: "id",
        }),
      ).toMatchObject({ status: "error", error: { code: "blocked_address" } });
      expect(
        await h.runSsh(h.alice.user.id, h.alice.bot.id, {
          item: aliceKey.id,
          host: privHost,
          command: "id",
        }),
      ).toMatchObject({ status: "ok" });
    }
  });

  test("summarize shows vault item label and remote host for both privileged and routine SSH calls", async () => {
    const h = setupSshTool("/bin/true");
    const devbox = await h.generateKey(h.alice.user.id, {
      name: "Devbox",
      sshUsername: "root",
      hosts: ["166.0.104.211"],
      bots: [h.alice.bot.id],
    });

    const cmd =
      "uptime; free -h; su - sarel -c 'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status bokybot-node.service --no-pager -n 15' 2>&1 || true";
    const privSummary = h.tool.summarize?.(
      { item: devbox.id, host: "166.0.104.211", command: cmd },
      h.alice.user.id,
    );
    expect(privSummary).toBe(
      `This command asks for root over SSH on Devbox (root@166.0.104.211): ${cmd}`,
    );
    expect(privSummary).not.toContain("on the Hub");
    expect(privSummary).not.toContain("home folder");
    expect(privSummary).not.toContain("extra environment");

    const routineSummary = h.tool.summarize?.(
      { item: devbox.id, host: "166.0.104.211", command: "uptime; free -h" },
      h.alice.user.id,
    );
    expect(routineSummary).toBe(
      "Run over SSH on Devbox (root@166.0.104.211): uptime; free -h",
    );

    // Unknown or another user's handle falls back cleanly to the host argument without leaking names.
    const otherSummary = h.tool.summarize?.(
      { item: devbox.id, host: "166.0.104.211", command: "uptime" },
      h.bob.user.id,
    );
    expect(otherSummary).toBe("Run over SSH on 166.0.104.211: uptime");
  });
});
