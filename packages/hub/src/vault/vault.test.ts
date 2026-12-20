import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { UserId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { VaultKeyConfig } from "../config.ts";
import { silentLogger } from "../log.ts";
import type { Storage } from "../storage/repos.ts";
import {
  isSecretRef,
  MAX_PLAINTEXT_BYTES,
  type OpenVaultOptions,
  openVault,
  VAULT_FORMAT_VERSION,
  VAULT_KEY_FILENAME,
  VaultError,
} from "./index.ts";
import {
  assertPrivateDir,
  assertPrivateKeyFile,
  type OwnedStat,
} from "./key.ts";

const POSIX = process.platform !== "win32";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "boky-vault-"));
  dirs.push(dir);
  return dir;
}

/** A key config that finds nothing but the data-dir key file. */
function noKey(dir: string): VaultKeyConfig {
  return {
    secretFile: join(dir, "no-such-secret"),
    secretFileRequired: false,
    envSecret: undefined,
  };
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

interface Setup {
  storage: Storage;
  userId: UserId;
  dataDir: string;
}

function setup(): Setup {
  const storage = memoryStorage();
  const userId = seedTenant(storage, "alice", "owner").user.id;
  const dataDir = join(tempDir(), "data");
  return { storage, userId, dataDir };
}

function open(s: Setup, extra: Partial<OpenVaultOptions> = {}) {
  return openVault({
    db: s.storage.db,
    dataDir: s.dataDir,
    key: noKey(s.dataDir),
    ...extra,
    logger: extra.logger ?? silentLogger,
  });
}

function caught(fn: () => unknown): VaultError {
  try {
    fn();
  } catch (err) {
    if (err instanceof VaultError) return err;
    throw err;
  }
  throw new Error("expected a VaultError");
}

describe("vault: storing and reading secrets", () => {
  test("put returns a ref that get, has and delete honour, for the same user", () => {
    const s = setup();
    const vault = open(s);
    const ref = vault.put(s.userId, "provider_api_key", "sk-live-abc123");
    expect(isSecretRef(ref)).toBe(true);
    expect(ref).toMatch(/^vlt_[0-9a-z]{26}$/);
    expect(vault.has(s.userId, ref)).toBe(true);
    expect(vault.get(s.userId, ref)).toBe("sk-live-abc123");
    expect(vault.delete(s.userId, ref)).toBe(true);
    expect(vault.get(s.userId, ref)).toBeNull();
    expect(vault.has(s.userId, ref)).toBe(false);
    expect(vault.delete(s.userId, ref)).toBe(false);
  });

  test("non-ASCII and maximum-size plaintexts round-trip exactly", () => {
    const s = setup();
    const vault = open(s);
    const unicode = "clé-🔑-キー-\u0000-end";
    expect(vault.get(s.userId, vault.put(s.userId, "x", unicode))).toBe(
      unicode,
    );
    const big = "a".repeat(MAX_PLAINTEXT_BYTES);
    expect(vault.get(s.userId, vault.put(s.userId, "x", big))).toBe(big);
  });

  test("bad input is refused with a message that never echoes the plaintext", () => {
    const s = setup();
    const vault = open(s);
    const tooBig = `sk-${"b".repeat(MAX_PLAINTEXT_BYTES)}`;
    for (const [kind, plaintext] of [
      ["x", ""],
      ["x", tooBig],
      ["x", "sk-lone-\uD800-surrogate"],
      ["Bad Kind", "sk-kind-check"],
      ["", "sk-kind-check"],
      ["k".repeat(65), "sk-kind-check"],
    ] as const) {
      const err = caught(() => vault.put(s.userId, kind, plaintext));
      expect(err.code).toBe("invalid_input");
      if (plaintext) expect(err.message).not.toContain(plaintext.slice(0, 12));
    }
    expect(
      s.storage.db.query("SELECT COUNT(*) AS n FROM vault_entries").get(),
    ).toEqual({ n: 0 });
  });

  test("a malformed ref is simply not found", () => {
    const s = setup();
    const vault = open(s);
    for (const ref of [
      "",
      "vault:alice",
      "vlt_short",
      `vlt_${"I".repeat(26)}`,
    ]) {
      expect(vault.get(s.userId, ref)).toBeNull();
      expect(vault.has(s.userId, ref)).toBe(false);
      expect(vault.delete(s.userId, ref)).toBe(false);
      expect(vault.replace(s.userId, ref, "x", "sk-replace")).toBe(false);
    }
  });

  test("replace re-seals under the same ref, another user's or another kind is refused", () => {
    const s = setup();
    const other = seedTenant(s.storage, "bob").user.id;
    const vault = open(s);
    const ref = vault.put(s.userId, "vault_item", "first-value-0123456789");
    const nonceBefore = (
      s.storage.db
        .query<{ nonce: Uint8Array }, [string]>(
          "SELECT nonce FROM vault_entries WHERE id = ?",
        )
        .get(ref) as { nonce: Uint8Array }
    ).nonce;
    expect(
      vault.replace(s.userId, ref, "vault_item", "second-value-0123456789"),
    ).toBe(true);
    expect(vault.get(s.userId, ref)).toBe("second-value-0123456789");
    const nonceAfter = (
      s.storage.db
        .query<{ nonce: Uint8Array }, [string]>(
          "SELECT nonce FROM vault_entries WHERE id = ?",
        )
        .get(ref) as { nonce: Uint8Array }
    ).nonce;
    expect(Buffer.from(nonceAfter).equals(Buffer.from(nonceBefore))).toBe(
      false,
    );
    // Another user, another kind, and an over-long value are all refused, unchanged.
    expect(vault.replace(other, ref, "vault_item", "attacker-value")).toBe(
      false,
    );
    expect(vault.replace(s.userId, ref, "quarantine", "attacker-value")).toBe(
      false,
    );
    const err = caught(() =>
      vault.replace(
        s.userId,
        ref,
        "vault_item",
        "x".repeat(MAX_PLAINTEXT_BYTES + 1),
      ),
    );
    expect(err.code).toBe("invalid_input");
    expect(vault.get(s.userId, ref)).toBe("second-value-0123456789");
  });

  test("the database holds ciphertext only, and the same plaintext never encrypts alike", () => {
    const s = setup();
    const vault = open(s);
    const canary = "sk-CANARY-plaintext-0123456789";
    const a = vault.put(s.userId, "provider_api_key", canary);
    const b = vault.put(s.userId, "provider_api_key", canary);
    const dump = Buffer.from(s.storage.db.serialize());
    expect(dump.includes(canary)).toBe(false);
    const rows = s.storage.db
      .query<
        {
          id: string;
          version: number;
          nonce: Uint8Array;
          ciphertext: Uint8Array;
        },
        []
      >("SELECT id, version, nonce, ciphertext FROM vault_entries ORDER BY id")
      .all();
    expect(rows.map((r) => r.id).sort()).toEqual([a, b].sort());
    for (const r of rows) {
      expect(r.version).toBe(VAULT_FORMAT_VERSION);
      expect(r.nonce.length).toBe(12);
      // Ciphertext is the plaintext's length plus a 16-byte tag.
      expect(r.ciphertext.length).toBe(canary.length + 16);
    }
    const [r0, r1] = rows;
    expect(
      Buffer.from(r0?.nonce ?? []).equals(Buffer.from(r1?.nonce ?? [])),
    ).toBe(false);
    expect(
      Buffer.from(r0?.ciphertext ?? []).equals(
        Buffer.from(r1?.ciphertext ?? []),
      ),
    ).toBe(false);
  });

  test("time and randomness are injected", () => {
    const s = setup();
    let calls = 0;
    const vault = open(s, {
      key: { ...noKey(s.dataDir), envSecret: b64(randomBytes(32)) },
      now: () => 42,
      randomBytes: (n) => {
        calls++;
        return new Uint8Array(n).fill(1);
      },
    });
    const ref = vault.put(s.userId, "x", "sk-deterministic");
    expect(ref).toBe(`vlt_${"1".repeat(26)}`);
    expect(
      s.storage.db
        .query("SELECT created_at, hex(nonce) AS nonce FROM vault_entries")
        .get(),
    ).toEqual({ created_at: 42, nonce: "01".repeat(12) });
    expect(calls).toBe(2);
  });

  test("the vault object exposes no key material", () => {
    const s = setup();
    const key = randomBytes(32);
    const vault = open(s, {
      key: { ...noKey(s.dataDir), envSecret: b64(key) },
    });
    expect(Object.keys(vault).sort()).toEqual(
      ["delete", "get", "has", "keyId", "keySource", "put", "replace"].sort(),
    );
    expect(vault.keyId).toMatch(/^[0-9a-f]{16}$/);
    const text = JSON.stringify(vault) + String(vault.keyId);
    expect(text).not.toContain(key.toString("hex").slice(0, 16));
    expect(Object.isFrozen(vault)).toBe(true);
  });
});

describe("vault: where the master key comes from", () => {
  test("the Docker secret wins over the env key (when they agree), which wins over the key file", () => {
    const s = setup();
    const dir = tempDir();
    const key = randomBytes(32);
    const secretFile = join(dir, "boky_vault_key");
    writeFileSync(secretFile, `${b64(key)}\n`);

    // On Windows only a secret file named on purpose is read (key.ts, readSecretFile), so
    // name it there; on POSIX this stays the "default path happens to exist" case.
    const both = open(s, {
      key: { secretFile, secretFileRequired: !POSIX, envSecret: b64(key) },
    });
    expect(both.keySource).toBe("docker_secret");
    // Disagreeing ones are refused (tests/security/vault.test.ts).
    expect(
      caught(() =>
        open(s, {
          key: {
            secretFile,
            secretFileRequired: !POSIX,
            envSecret: b64(randomBytes(32)),
          },
        }),
      ).code,
    ).toBe("key");

    const s2 = setup();
    const envOnly = open(s2, {
      key: { ...noKey(dir), envSecret: b64(randomBytes(32)) },
    });
    expect(envOnly.keySource).toBe("env");
    expect(envOnly.keyId).not.toBe(both.keyId);
    // Neither source touches the data directory.
    expect(existsSync(join(s.dataDir, VAULT_KEY_FILENAME))).toBe(false);
    expect(existsSync(join(s2.dataDir, VAULT_KEY_FILENAME))).toBe(false);
  });

  test("the same key gives the same key id, whichever source it comes from", () => {
    const s = setup();
    const dir = tempDir();
    const key = randomBytes(32);
    const secretFile = join(dir, "secret");
    writeFileSync(secretFile, key.toString("base64url"));
    const fromFile = open(s, {
      key: { secretFile, secretFileRequired: true, envSecret: undefined },
    });
    const ref = fromFile.put(s.userId, "x", "sk-same-key");
    const fromEnv = open(s, {
      key: { ...noKey(dir), envSecret: key.toString("base64") },
    });
    expect(fromEnv.keyId).toBe(fromFile.keyId);
    expect(fromEnv.get(s.userId, ref)).toBe("sk-same-key");
  });

  test("a named secret file that is missing is an error, not a fall-through", () => {
    const s = setup();
    const err = caught(() =>
      open(s, {
        key: {
          secretFile: join(s.dataDir, "missing"),
          secretFileRequired: true,
          envSecret: b64(randomBytes(32)),
        },
      }),
    );
    expect(err.code).toBe("key");
    expect(err.message).toContain("BOKY_VAULT_KEY_FILE");
  });

  test("a secret file that doesn't hold a 32-byte base64 key is refused without echoing it", () => {
    const s = setup();
    const dir = tempDir();
    for (const content of [
      "not-a-key-but-a-password-123",
      b64(randomBytes(31)),
      b64(randomBytes(33)),
      randomBytes(32).toString("binary"),
    ]) {
      const secretFile = join(dir, "secret");
      writeFileSync(secretFile, content);
      const err = caught(() =>
        open(s, {
          // Named on Windows, where an unnamed default secret path is not read at all.
          key: { secretFile, secretFileRequired: !POSIX, envSecret: undefined },
        }),
      );
      expect(err.code).toBe("key");
      expect(err.message).not.toContain(content.slice(0, 10));
    }
    expect(existsSync(join(s.dataDir, VAULT_KEY_FILENAME))).toBe(false);
  });

  test("first run generates a 32-byte key file, 0600, atomically, and reuses it after", () => {
    const s = setup();
    const { lines, logger } = captureLogs();
    const first = open(s, { logger });
    expect(first.keySource).toBe("generated");
    const path = join(s.dataDir, VAULT_KEY_FILENAME);
    const st = statSync(path);
    expect(st.size).toBe(32);
    if (POSIX) expect(st.mode & 0o777).toBe(0o600);
    // No temporary file left behind.
    expect(readdirSync(s.dataDir)).toEqual([VAULT_KEY_FILENAME]);
    const ref = first.put(s.userId, "x", "sk-survives-restart");

    const second = open(s, { logger });
    expect(second.keySource).toBe("key_file");
    expect(second.keyId).toBe(first.keyId);
    expect(second.get(s.userId, ref)).toBe("sk-survives-restart");

    const log = lines.join("\n");
    expect(log).toContain('"source":"generated"');
    expect(log).toContain('"source":"key_file"');
    expect(log).toContain("not the data volume");
    expect(log).toContain("SAME VOLUME AS THE DATABASE");
  });

  test("two Hubs generating at once end up with one key: the loser adopts the winner's", () => {
    const s = setup();
    const path = join(s.dataDir, VAULT_KEY_FILENAME);
    const winner = randomBytes(32);
    // The temp-name draw is the last step before linking: plant a rival key file then.
    const vault = open(s, {
      randomBytes: (n) => {
        if (n === 6) writeFileSync(path, winner, { mode: 0o600 });
        return randomBytes(n);
      },
    });
    expect(vault.keySource).toBe("key_file");
    expect(readFileSync(path).equals(winner)).toBe(true);
    expect(readdirSync(s.dataDir)).toEqual([VAULT_KEY_FILENAME]);
    const again = open(s);
    expect(again.keyId).toBe(vault.keyId);
  });

  test("a key from the environment logs its source and no G5 warning", () => {
    const s = setup();
    const { lines, logger } = captureLogs();
    open(s, {
      logger,
      key: { ...noKey(s.dataDir), envSecret: b64(randomBytes(32)) },
    });
    const log = lines.join("\n");
    expect(log).toContain('"source":"env"');
    expect(log).not.toContain("SAME VOLUME");
  });

  test("a Docker secret on the database's volume gets the G5 warning too", () => {
    const s = setup();
    mkdirSync(s.dataDir, { recursive: true });
    const secretFile = join(s.dataDir, "key.b64");
    writeFileSync(secretFile, b64(randomBytes(32)));
    const { lines, logger } = captureLogs();
    open(s, {
      logger,
      key: { secretFile, secretFileRequired: true, envSecret: undefined },
    });
    expect(lines.join("\n")).toContain("SAME VOLUME AS THE DATABASE");
  });

  test("rows in a ciphertext format this build doesn't know stop the vault opening", () => {
    const s = setup();
    const key = { ...noKey(s.dataDir), envSecret: b64(randomBytes(32)) };
    const vault = open(s, { key });
    vault.put(s.userId, "x", "sk-from-the-future");
    s.storage.db.query("UPDATE vault_entries SET version = 2").run();
    const err = caught(() => open(s, { key }));
    expect(err.code).toBe("locked");
    expect(err.message).toContain("Upgrade the Hub");
  });

  test("the G5 warning is about backups, not disks: a secret outside the data dir gets none", () => {
    // A Compose bind-mounted secret and a named volume often share one disk; only a key
    // inside the data directory ends up in its backups.
    const s = setup();
    mkdirSync(s.dataDir, { recursive: true });
    // A sibling of the data dir, not another temp dir: a temp dir can land on a
    // different filesystem, and one disk is not what the warning is about.
    const secretFile = join(dirname(s.dataDir), "boky_vault_key");
    writeFileSync(secretFile, b64(randomBytes(32)));
    // Compare directories: on overlayfs a file can report a different st_dev than its dir.
    expect(statSync(dirname(secretFile)).dev).toBe(statSync(s.dataDir).dev);
    const { lines, logger } = captureLogs();
    open(s, {
      logger,
      key: { secretFile, secretFileRequired: true, envSecret: undefined },
    });
    const log = lines.join("\n");
    expect(log).toContain('"source":"docker_secret"');
    expect(log).not.toContain("SAME VOLUME");
  });

  test("on Windows, a loud warning says the key file's protections are not enforced", () => {
    const s = setup();
    const { lines, logger } = captureLogs();
    open(s, { logger, platform: "win32" });
    expect(lines.join("\n")).toContain("development only");
    // The POSIX half needs a real POSIX directory: on a Windows file system every directory
    // reads as 0666, so pretending to be Linux there trips the data-dir check instead.
    if (!POSIX) return;
    const { lines: posixLines, logger: posixLogger } = captureLogs();
    open(setup(), { logger: posixLogger, platform: "linux" });
    expect(posixLines.join("\n")).not.toContain("development only");
  });

  test("the exact configured text of the key is redacted, whitespace and all", () => {
    const s = setup();
    const secretFile = join(tempDir(), "boky_vault_key");
    const text = `  ${randomBytes(32).toString("base64url")}\n`;
    writeFileSync(secretFile, text);
    const { lines, logger } = captureLogs();
    open(s, {
      logger,
      key: { secretFile, secretFileRequired: true, envSecret: undefined },
    });
    logger.warn(`raw ${text} trimmed ${text.trim()} end`);
    expect(lines.join("\n")).not.toContain(text.trim());
  });

  test("a logger is required, so key redaction can't be forgotten in the wiring", () => {
    const s = setup();
    const err = caught(() =>
      openVault({
        db: s.storage.db,
        dataDir: s.dataDir,
        key: noKey(s.dataDir),
        ...({} as { logger: never }),
      }),
    );
    expect(err.code).toBe("invalid_input");
    expect(err.message).toContain("logger");
    // Nothing was loaded or generated before the refusal.
    expect(existsSync(s.dataDir)).toBe(false);
    // @ts-expect-error: the type requires `logger` too.
    const untyped: OpenVaultOptions = {
      db: s.storage.db,
      dataDir: "",
      key: noKey(""),
    };
    void untyped;
  });
});

describe("vault: ownership checks on the key file and data dir (POSIX)", () => {
  const stat = (
    over: Partial<OwnedStat> & { file?: boolean; dir?: boolean },
  ) => ({
    uid: 1000,
    mode: 0o600,
    size: 32,
    isFile: () => over.file ?? true,
    isDirectory: () => over.dir ?? false,
    ...over,
  });

  test("a key file owned by another uid is refused, even at 0600 and 32 bytes", () => {
    expect(() =>
      assertPrivateKeyFile(stat({}), "/d/vault.key", true, 1000),
    ).not.toThrow();
    const err = caught(() =>
      assertPrivateKeyFile(stat({ uid: 0 }), "/d/vault.key", true, 1000),
    );
    expect(err.code).toBe("key");
    expect(err.message).toContain("uid 0");
  });

  test("a data dir owned by another uid, or writable by group or others, is refused", () => {
    const dir = (uid: number, mode: number) =>
      stat({ uid, mode, file: false, dir: true });
    expect(() => assertPrivateDir(dir(1000, 0o700), "/d", 1000)).not.toThrow();
    expect(() => assertPrivateDir(dir(1000, 0o755), "/d", 1000)).not.toThrow();
    for (const bad of [dir(0, 0o700), dir(1000, 0o770), dir(1000, 0o702)]) {
      expect(caught(() => assertPrivateDir(bad, "/d", 1000)).code).toBe("key");
    }
    expect(caught(() => assertPrivateDir(stat({}), "/d", 1000)).code).toBe(
      "key",
    );
  });
});
