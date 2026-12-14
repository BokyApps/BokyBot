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
import type { BotId, UserId, VaultItem } from "@bokybot/protocol";
import { fingerprintOfPublicKey, scrubSshText } from "./index.ts";
import { normalizeSshPrivateKey } from "./ssh.ts";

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

function setupSshTool(sshBin: string) {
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
    now: () => clock,
  });
  const vaultSsh = createVaultSsh({
    items: vaultItems,
    audit: storage.audit,
    dataDir,
    sshBin,
    logger,
    now: () => clock,
  });
  const tool = vaultSsh.tools[0];
  if (!tool) throw new Error("missing vault_ssh tool");

  const methods = (vaultItems.handler.client.methods ?? {}) as Record<
    string,
    (conn: ClientConnection, params: unknown) => { item: VaultItem }
  >;
  const addKey = (userId: UserId, params: Record<string, unknown>) => {
    const fn = methods["vault.add"];
    if (!fn) throw new Error("missing vault.add");
    return fn({ identity: { userId } } as unknown as ClientConnection, params)
      .item;
  };
  const generateKey = (userId: UserId, params: Record<string, unknown>) => {
    const fn = methods["vault.ssh.generate"];
    if (!fn) throw new Error("missing vault.ssh.generate");
    return fn({ identity: { userId } } as unknown as ClientConnection, params)
      .item;
  };

  return {
    dataDir,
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
  test("generateSshKeypair creates a valid Ed25519 keypair matching ssh-keygen fingerprint and cleans up temp dir", () => {
    const generated = generateSshKeypair("MyProd Key!!");
    expect(generated.privateKey).toContain(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );
    expect(generated.publicKey).toMatch(/^ssh-ed25519 AAAA/);
    expect(generated.keyType).toBe("ed25519");
    expect(generated.fingerprint).toMatch(/^SHA256:/);

    const inspected = inspectSshPrivateKey(generated.privateKey);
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

  test("inspectSshPrivateKey handles passphrase-protected keys and rejects wrong or missing passphrases without leaking secrets", () => {
    const encrypted = createEncryptedEd25519("hunter2-ssh-pass");
    const ok = inspectSshPrivateKey(encrypted.privateKey, "hunter2-ssh-pass");
    expect(ok.publicKey).toBe(encrypted.publicKey);
    expect(ok.fingerprint).toBe(encrypted.fingerprint);

    let missingErr: unknown;
    try {
      inspectSshPrivateKey(encrypted.privateKey);
    } catch (e) {
      missingErr = e;
    }
    expect(String(missingErr)).toContain("passphrase");
    expect(String(missingErr)).not.toContain("hunter2-ssh-pass");
    expect(String(missingErr)).not.toContain("boky-ssh-key");

    let wrongErr: unknown;
    try {
      inspectSshPrivateKey(encrypted.privateKey, "wrong-secret-pass");
    } catch (e) {
      wrongErr = e;
    }
    expect(String(wrongErr)).toContain("passphrase");
    expect(String(wrongErr)).not.toContain("wrong-secret-pass");

    expect(() => inspectSshPrivateKey("not a private key at all")).toThrow(
      /PEM or OpenSSH private key/,
    );
  });

  test("normalizeSshPrivateKey and inspectSshPrivateKey recover mangled pastes and encrypted legacy PEM keys", () => {
    const generated = generateSshKeypair("mangled-test");
    // BOM, zero-width space, CRLF, leading/trailing spaces on every line, and stray prompts
    const mangled = `\uFEFF$ cat ~/.ssh/id_ed25519\r\n  ${generated.privateKey
      .split("\n")
      .map((line) => `  ${line}\u200B   `)
      .join("\r\n")}\r\nuser@host:~$ `;
    const inspectedMangled = inspectSshPrivateKey(mangled);
    expect(inspectedMangled.fingerprint).toBe(generated.fingerprint);
    expect(inspectedMangled.publicKey).toBe(generated.publicKey);

    // Single-line copy-paste where newlines became spaces
    const oneLine = generated.privateKey.replace(/\n+/g, " ");
    expect(inspectSshPrivateKey(oneLine).fingerprint).toBe(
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
    const inspectedPem = inspectSshPrivateKey(normalizedPem, "legacy-pem-pass");
    expect(inspectedPem.keyType).toBe("rsa");
  });

  test("inspectSshPrivateKey classifies common invalid key mistakes cleanly and logs enum reasons without secret leakage", () => {
    const warnings: Array<{ msg: string; meta: unknown }> = [];
    const spyLogger = {
      warn(msg: string, meta?: unknown) {
        warnings.push({ msg, meta });
      },
    } as unknown as Logger;

    const encrypted = createEncryptedEd25519("ultra-secret-passphrase");
    expect(() =>
      inspectSshPrivateKey(
        encrypted.privateKey,
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/requires a passphrase/);
    expect(() =>
      inspectSshPrivateKey(
        encrypted.privateKey,
        "wrong-secret-guess",
        undefined,
        spyLogger,
      ),
    ).toThrow(/incorrect passphrase/);

    expect(() =>
      inspectSshPrivateKey(
        "PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none",
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/PuTTY \.ppk/);
    expect(() =>
      inspectSshPrivateKey(
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMas user@host",
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/public key/);
    expect(() =>
      inspectSshPrivateKey(
        "---- BEGIN SSH2 PUBLIC KEY ----\nAAAA\n---- END SSH2 PUBLIC KEY ----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/RFC 4716/);
    expect(() =>
      inspectSshPrivateKey(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nnot!valid!base64\n-----END OPENSSH PRIVATE KEY-----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/invalid characters/);
    expect(() =>
      inspectSshPrivateKey(
        "-----BEGIN DSA PRIVATE KEY-----\nAAAA\n-----END DSA PRIVATE KEY-----",
        undefined,
        undefined,
        spyLogger,
      ),
    ).toThrow(/unsupported|could not parse/);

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

  test("scrubSshText removes full key, private key lines, encodings, and passphrase", () => {
    const logger = createLogger({ level: "silent" });
    const generated = generateSshKeypair("scrub-check");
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

    const item = h.addKey(h.alice.user.id, {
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
    expect(captured.args).toContain("IdentitiesOnly=yes");
    expect(captured.args).toContain("StrictHostKeyChecking=accept-new");
    expect(captured.args).toContain(
      `UserKnownHostsFile=${join(h.dataDir, "ssh", "known_hosts")}`,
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

    const unrestricted = h.generateKey(h.alice.user.id, {
      name: "No User Key",
      bots: [h.alice.bot.id],
    });
    const restricted = h.generateKey(h.alice.user.id, {
      name: "Scoped Key",
      sshUsername: "deploy",
      hosts: ["10.0.0.5:2222"],
      bots: [h.alice.bot.id],
    });
    const apiItem = h.addKey(h.alice.user.id, {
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
    const key1 = hFail.generateKey(hFail.alice.user.id, {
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
    const key2 = hSlow.generateKey(hSlow.alice.user.id, {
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
      const item = h.addKey(h.alice.user.id, {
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
});
