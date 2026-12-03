/**
 * Abuse cases for H-15, the vault. TASKS.md rule 6: a 🛡 task ships abuse cases in
 * `tests/security/`, not just happy paths. The vault's unit coverage lives with the code
 * (`packages/hub/src/vault/vault.test.ts`).
 *
 * The attacker here can read and write the database (a stolen backup, a compromised process
 * with file access, a member probing another member's refs) but not the master key. Every
 * test asks what they get back: the answer must be "nothing", loudly, never a wrong value, a
 * partial value, or a secret in a log line or an error message (INV-07).
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openVault,
  silentLogger,
  VAULT_KEY_FILENAME,
  type Vault,
  VaultError,
  type VaultKeyConfig,
} from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import type { UserId } from "@bokybot/protocol";

const POSIX = process.platform !== "win32";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "boky-vault-sec-"));
  dirs.push(dir);
  return dir;
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function keyConfig(dir: string, envKey?: Uint8Array): VaultKeyConfig {
  return {
    secretFile: join(dir, "no-such-secret"),
    secretFileRequired: false,
    envSecret: envKey ? b64(envKey) : undefined,
  };
}

/** Two users, one database, a vault opened with a key from the environment. */
function twoUsers(key: Uint8Array = randomBytes(32)) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner").user.id;
  const bob = seedTenant(storage, "bob").user.id;
  const dataDir = join(tempDir(), "data");
  const vault = openVault({
    db: storage.db,
    dataDir,
    key: keyConfig(dataDir, key),
    logger: silentLogger,
  });
  return { storage, db: storage.db, alice, bob, dataDir, vault, key };
}

type OpenOptions = Parameters<typeof openVault>[0];

/** `openVault` over the data-dir key file only, silent unless a logger is passed. */
function openDataDir(
  db: Database,
  dataDir: string,
  extra: Partial<OpenOptions> = {},
): Vault {
  return openVault({
    db,
    dataDir,
    key: keyConfig(dataDir),
    ...extra,
    logger: extra.logger ?? silentLogger,
  });
}

interface RawRow {
  id: string;
  user_id: string;
  kind: string;
  key_id: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

const row = (db: Database, id: string): RawRow =>
  db
    .query<RawRow, [string]>(
      "SELECT id, user_id, kind, key_id, nonce, ciphertext FROM vault_entries WHERE id = ?",
    )
    .get(id) as RawRow;

const setBlob = (
  db: Database,
  id: string,
  column: "nonce" | "ciphertext",
  value: Uint8Array,
) =>
  db
    .query(`UPDATE vault_entries SET ${column} = ? WHERE id = ?`)
    .run(value, id);

/** Runs `fn`, which must throw a VaultError; returns it. A returned value fails the test. */
function refused(fn: () => unknown, code: VaultError["code"]): VaultError {
  let result: unknown;
  try {
    result = fn();
  } catch (err) {
    expect(err).toBeInstanceOf(VaultError);
    expect((err as VaultError).code).toBe(code);
    return err as VaultError;
  }
  throw new Error(
    `expected a refusal, got a value of type ${typeof result} instead`,
  );
}

/** The bytes of a secret's ciphertext with one bit flipped at `at` (negative: from the end). */
function flipped(bytes: Uint8Array, at: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  const i = at < 0 ? copy.length + at : at;
  copy[i] = (copy[i] ?? 0) ^ 0x01;
  return copy;
}

describe("cross-user access (PR-29): another user's ref is indistinguishable from a missing one", () => {
  test("bob can't read, probe or delete alice's secret, and she still has it", () => {
    const { vault, alice, bob } = twoUsers();
    const secret = "sk-alice-provider-key-000111";
    const ref = vault.put(alice, "provider_api_key", secret);
    const never = vault.put(alice, "x", "sk-deleted-again");
    vault.delete(alice, never);

    for (const probe of [ref, never]) {
      expect(vault.get(bob, probe)).toBeNull();
      expect(vault.has(bob, probe)).toBe(false);
      expect(vault.delete(bob, probe)).toBe(false);
    }
    expect(vault.get(alice, ref)).toBe(secret);
  });

  test("a ref is not a credential: knowing it doesn't open it for a user id that doesn't exist", () => {
    const { vault, alice } = twoUsers();
    const ref = vault.put(alice, "x", "sk-ref-is-not-enough");
    expect(vault.get("usr_doesnotexist000" as UserId, ref)).toBeNull();
  });
});

describe("ciphertext moved between rows fails closed", () => {
  test("alice's sealed key copied over another of her rows doesn't decrypt there", () => {
    const { vault, db, alice } = twoUsers();
    const a = vault.put(alice, "provider_api_key", "sk-first-secret-AAAA");
    const b = vault.put(alice, "provider_api_key", "sk-second-secret-BBBB");
    const src = row(db, a);
    setBlob(db, b, "nonce", src.nonce);
    setBlob(db, b, "ciphertext", src.ciphertext);
    const err = refused(() => vault.get(alice, b), "decrypt");
    expect(err.message).not.toContain("sk-first");
    expect(err.message).not.toContain("sk-second");
    // The untouched row still opens.
    expect(vault.get(alice, a)).toBe("sk-first-secret-AAAA");
  });

  test("alice's sealed key copied into bob's row doesn't give bob her key", () => {
    const { vault, db, alice, bob } = twoUsers();
    const theirs = vault.put(alice, "provider_api_key", "sk-alice-only-0001");
    const mine = vault.put(bob, "provider_api_key", "sk-bob-own-0002");
    const src = row(db, theirs);
    setBlob(db, mine, "nonce", src.nonce);
    setBlob(db, mine, "ciphertext", src.ciphertext);
    refused(() => vault.get(bob, mine), "decrypt");
  });

  test("re-labelling a row's owner, kind or id doesn't open it under the new label", () => {
    const { vault, db, alice, bob } = twoUsers();
    const ref = vault.put(alice, "provider_api_key", "sk-relabel-target");

    db.query("UPDATE vault_entries SET user_id = ? WHERE id = ?").run(bob, ref);
    refused(() => vault.get(bob, ref), "decrypt");
    db.query("UPDATE vault_entries SET user_id = ? WHERE id = ?").run(
      alice,
      ref,
    );
    expect(vault.get(alice, ref)).toBe("sk-relabel-target");

    db.query("UPDATE vault_entries SET kind = 'oauth_token' WHERE id = ?").run(
      ref,
    );
    refused(() => vault.get(alice, ref), "decrypt");
    db.query(
      "UPDATE vault_entries SET kind = 'provider_api_key' WHERE id = ?",
    ).run(ref);

    const other = `vlt_${"0".repeat(26)}`;
    db.query("UPDATE vault_entries SET id = ? WHERE id = ?").run(other, ref);
    refused(() => vault.get(alice, other), "decrypt");
  });
});

describe("tampered rows fail closed, and never return a partial or wrong plaintext", () => {
  const secret = "sk-tamper-target-0123456789abcdef";
  const cases: [
    string,
    (r: RawRow) => [column: "nonce" | "ciphertext", Uint8Array],
  ][] = [
    ["a flipped nonce bit", (r) => ["nonce", flipped(r.nonce, 0)]],
    ["a short nonce", (r) => ["nonce", r.nonce.subarray(0, 11)]],
    ["a flipped tag bit", (r) => ["ciphertext", flipped(r.ciphertext, -1)]],
    [
      "a flipped ciphertext bit",
      (r) => ["ciphertext", flipped(r.ciphertext, 0)],
    ],
    ["a truncated tag", (r) => ["ciphertext", r.ciphertext.subarray(0, -1)]],
    [
      "the tag stripped off",
      (r) => ["ciphertext", r.ciphertext.subarray(0, -16)],
    ],
    ["an empty ciphertext", () => ["ciphertext", new Uint8Array(0)]],
    [
      "an appended byte",
      (r) => ["ciphertext", Uint8Array.from([...r.ciphertext, 0])],
    ],
  ];
  test.each(cases)("%s", (_name, tamper) => {
    const { vault, db, alice } = twoUsers();
    const ref = vault.put(alice, "provider_api_key", secret);
    const [column, value] = tamper(row(db, ref));
    setBlob(db, ref, column, value);
    const err = refused(() => vault.get(alice, ref), "decrypt");
    expect(err.message).toContain(ref);
    expect(err.message).not.toContain(secret.slice(0, 12));
    // `has` doesn't decrypt, so it still sees the row; only `get` must refuse.
    expect(vault.has(alice, ref)).toBe(true);
  });
});

describe("the wrong master key fails closed", () => {
  test("a Hub restarted with a different key refuses to start, naming key ids but no key", () => {
    const { db, alice, dataDir, vault, key } = twoUsers();
    vault.put(alice, "provider_api_key", "sk-sealed-under-key-one");
    const wrong = randomBytes(32);
    const err = refused(
      () =>
        openVault({
          db,
          dataDir,
          key: keyConfig(dataDir, wrong),
          logger: silentLogger,
        }),
      "locked",
    );
    expect(err.message).toContain(vault.keyId);
    expect(err.message).toContain("BOKY_VAULT_KEY");
    for (const k of [key, wrong]) {
      expect(err.message).not.toContain(b64(k).slice(0, 16));
      expect(err.message).not.toContain(
        Buffer.from(k).toString("hex").slice(0, 16),
      );
    }
  });

  test("even with the startup check bypassed, a row under another key doesn't decrypt", () => {
    const one = twoUsers();
    const ref = one.vault.put(one.alice, "provider_api_key", "sk-key-one-only");
    const sealed = row(one.db, ref);

    // A second vault with its own key, then a forged row claiming that key's id.
    const two = twoUsers();
    two.db
      .query(
        `INSERT INTO vault_entries (id, user_id, kind, version, key_id, nonce, ciphertext, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, 0)`,
      )
      .run(
        ref,
        two.alice,
        sealed.kind,
        two.vault.keyId,
        sealed.nonce,
        sealed.ciphertext,
      );
    refused(() => two.vault.get(two.alice, ref), "decrypt");
  });
});

describe("the data-dir key file", () => {
  function withKeyFile(contents: Uint8Array, mode: number) {
    const storage = memoryStorage();
    const dataDir = join(tempDir(), "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, VAULT_KEY_FILENAME);
    writeFileSync(path, contents, { mode });
    chmodSync(path, mode);
    const open = () => openDataDir(storage.db, dataDir);
    return { path, open, contents };
  }

  test.skipIf(!POSIX)(
    "a key file other users can read (0644) stops the Hub, and is left exactly as found",
    () => {
      const { path, open, contents } = withKeyFile(randomBytes(32), 0o644);
      const err = refused(open, "key");
      expect(err.message).toContain("0644");
      expect(err.message).toContain("chmod 600");
      expect(err.message).not.toContain(b64(contents).slice(0, 16));
      // Refused, not silently tightened: the operator has to know the key may be exposed.
      expect(statSync(path).mode & 0o777).toBe(0o644);
      expect(readFileSync(path).equals(Buffer.from(contents))).toBe(true);
    },
  );

  test.skipIf(!POSIX)("group-readable (0640) is refused too", () => {
    refused(withKeyFile(randomBytes(32), 0o640).open, "key");
  });

  test("a key file of the wrong size is refused rather than padded, cut or replaced", () => {
    for (const size of [0, 31, 33, 44]) {
      const { path, open } = withKeyFile(randomBytes(size), 0o600);
      const err = refused(open, "key");
      expect(err.message).toContain(`${size} bytes`);
      expect(readFileSync(path).length).toBe(size);
    }
  });

  test.skipIf(!POSIX)(
    "a symlink in place of the key file is not followed",
    () => {
      const storage = memoryStorage();
      const dataDir = join(tempDir(), "data");
      mkdirSync(dataDir, { recursive: true });
      const elsewhere = join(tempDir(), "planted.key");
      writeFileSync(elsewhere, randomBytes(32), { mode: 0o600 });
      symlinkSync(elsewhere, join(dataDir, VAULT_KEY_FILENAME));
      refused(() => openDataDir(storage.db, dataDir), "key");
    },
  );
});

describe("a missing key with secrets already stored", () => {
  test("refuses to start, and does not generate a new key that would orphan them", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const dataDir = join(tempDir(), "data");
    const open = () => openDataDir(storage.db, dataDir);

    const first = open();
    expect(first.keySource).toBe("generated");
    const ref = first.put(alice, "provider_api_key", "sk-will-be-orphaned?");
    const path = join(dataDir, VAULT_KEY_FILENAME);
    rmSync(path);

    const err = refused(open, "locked");
    expect(err.message).toContain("Refusing to generate a new key");
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(dataDir)).toEqual([]);
    // The ciphertext is untouched, ready for the original key to come back.
    expect(row(storage.db, ref)).toBeTruthy();
  });

  test("a key file restored from backup opens the vault again", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const dataDir = join(tempDir(), "data");
    const open = () => openDataDir(storage.db, dataDir);
    const ref = open().put(alice, "x", "sk-restored");
    const path = join(dataDir, VAULT_KEY_FILENAME);
    const backup = readFileSync(path);
    rmSync(path);
    refused(open, "locked");
    writeFileSync(path, backup, { mode: 0o600 });
    expect(open().get(alice, ref)).toBe("sk-restored");
  });
});

describe("secrets never reach the log or an error message (INV-07)", () => {
  test("a full lifecycle, failures included, logs no plaintext and no key in any encoding", () => {
    const { lines, logger } = captureLogs();
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const bob = seedTenant(storage, "bob").user.id;
    const dataDir = join(tempDir(), "data");
    const key = randomBytes(32);
    const canary = "sk-CANARY-vault-plaintext-7f3a9c";
    const errors: string[] = [];

    const vault: Vault = openVault({
      db: storage.db,
      dataDir,
      key: keyConfig(dataDir, key),
      logger,
    });
    const ref = vault.put(alice, "provider_api_key", canary);
    expect(vault.get(alice, ref)).toBe(canary);
    vault.get(bob, ref);

    setBlob(
      storage.db,
      ref,
      "ciphertext",
      flipped(row(storage.db, ref).ciphertext, 3),
    );
    for (const attempt of [
      () => vault.get(alice, ref),
      () =>
        openVault({
          db: storage.db,
          dataDir,
          key: keyConfig(dataDir, randomBytes(32)),
          logger,
        }),
      () => vault.put(alice, "BAD KIND", canary),
      () => vault.put(alice, "x", `${canary}${"z".repeat(70_000)}`),
    ]) {
      try {
        attempt();
      } catch (err) {
        errors.push(`${(err as Error).name}: ${(err as Error).message}`);
        logger.error("vault operation failed", { err, ref });
      }
    }
    expect(errors.length).toBe(4);

    // Whatever a careless caller logs later, the key is scrubbed: the vault registered it.
    logger.warn(`debug dump ${b64(key)} ${key.toString("hex")}`, {
      material: key.toString("base64url"),
    });

    const haystack = [...lines, ...errors].join("\n");
    expect(haystack).not.toContain(canary);
    expect(haystack).not.toContain(canary.slice(3, 20));
    for (const encoded of [
      b64(key).replace(/=+$/, ""),
      key.toString("base64url"),
      key.toString("hex"),
    ]) {
      expect(haystack).not.toContain(encoded);
    }
    // ...while the log still says what happened, by source and key id.
    expect(haystack).toContain('"source":"env"');
    expect(haystack).toContain(vault.keyId);
    expect(haystack).toContain("[redacted]");
  });

  test("a non-canonical spelling of the key in a Docker secret is refused, not decoded", () => {
    // Base64 decoders ignore a last character's unused bits and accept both alphabets, so
    // these all decode to `key`, but none is a spelling the logger knows to redact.
    const key = Buffer.from([
      0xfb,
      0xef,
      0xbe,
      0xff,
      0xff,
      0xff,
      ...randomBytes(26),
    ]);
    const canonical = b64(key); // "++++////...=", ending in a character with 2 unused bits
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = alphabet.indexOf(canonical.at(-2) ?? "A");
    // Flip the last character's lowest bit: an unused bit, so the bytes are unchanged.
    const loose = `${canonical.slice(0, -2)}${alphabet[last ^ 1]}=`;
    const mixed = canonical.replace("/", "_");
    expect(Buffer.from(loose, "base64").equals(key)).toBe(true);
    expect(Buffer.from(mixed, "base64").equals(key)).toBe(true);

    const storage = memoryStorage();
    const dataDir = join(tempDir(), "data");
    for (const spelling of [loose, mixed]) {
      const secretFile = join(tempDir(), "boky_vault_key");
      writeFileSync(secretFile, spelling);
      const err = refused(
        () =>
          openVault({
            db: storage.db,
            dataDir,
            key: { secretFile, secretFileRequired: true, envSecret: undefined },
            logger: silentLogger,
          }),
        "key",
      );
      expect(err.message).not.toContain(spelling.slice(0, 16));
    }
  });
});

describe("where a key may be planted", () => {
  test("on Windows, a key planted at the default secret path is ignored unless it was named", () => {
    // resolve("/run/secrets/...") is C:\run\secrets\... there: any local user can create it.
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner").user.id;
    const dataDir = join(tempDir(), "data");
    const planted = join(tempDir(), "boky_vault_key");
    writeFileSync(planted, b64(randomBytes(32)));
    const real = randomBytes(32);
    const open = (secretFileRequired: boolean) =>
      openVault({
        db: storage.db,
        dataDir,
        key: { secretFile: planted, secretFileRequired, envSecret: b64(real) },
        logger: silentLogger,
        platform: "win32",
      });

    const vault = open(false);
    expect(vault.keySource).toBe("env");
    const ref = vault.put(alice, "x", "sk-not-sealed-under-the-plant");
    // Named explicitly, the file IS read, and it disagrees with the env key: refused.
    const err = refused(() => open(true), "key");
    expect(err.message).toContain("hold different keys");
    expect(open(false).get(alice, ref)).toBe("sk-not-sealed-under-the-plant");
  });

  test("a Docker secret and BOKY_VAULT_KEY that disagree stop the Hub; agreeing ones are fine", () => {
    const storage = memoryStorage();
    const dataDir = join(tempDir(), "data");
    const secretFile = join(tempDir(), "boky_vault_key");
    const fileKey = randomBytes(32);
    writeFileSync(secretFile, `${b64(fileKey)}\n`);
    const open = (envKey: Uint8Array) =>
      openVault({
        db: storage.db,
        dataDir,
        // Named on Windows, which never reads an unnamed default secret path.
        key: { secretFile, secretFileRequired: !POSIX, envSecret: b64(envKey) },
        logger: silentLogger,
      });
    const other = randomBytes(32);
    const err = refused(() => open(other), "key");
    for (const k of [fileKey, other]) {
      expect(err.message).not.toContain(b64(k).slice(0, 16));
    }
    expect(open(fileKey).keySource).toBe("docker_secret");
  });

  test.skipIf(!POSIX)(
    "a data directory other users can write to is refused before a key is trusted or created",
    () => {
      for (const mode of [0o770, 0o707, 0o777]) {
        const storage = memoryStorage();
        const dataDir = join(tempDir(), "data");
        mkdirSync(dataDir);
        chmodSync(dataDir, mode);
        const err = refused(() => openDataDir(storage.db, dataDir), "key");
        expect(err.message).toContain("chmod 700");
        expect(readdirSync(dataDir)).toEqual([]);

        // ...and an existing, well-formed key file in it is not trusted either.
        chmodSync(dataDir, 0o700);
        const key = join(dataDir, VAULT_KEY_FILENAME);
        writeFileSync(key, randomBytes(32), { mode: 0o600 });
        chmodSync(dataDir, mode);
        refused(() => openDataDir(storage.db, dataDir), "key");
      }
    },
  );

  test.skipIf(!POSIX)(
    "a data directory owned by another uid is refused, with or without a key file in it",
    () => {
      const storage = memoryStorage();
      const dataDir = join(tempDir(), "data");
      const someoneElse = (process.geteuid?.() ?? 0) + 1;
      const err = refused(
        () => openDataDir(storage.db, dataDir, { euid: someoneElse }),
        "key",
      );
      expect(err.message).toContain(`uid ${someoneElse}`);
      expect(existsSync(join(dataDir, VAULT_KEY_FILENAME))).toBe(false);

      openDataDir(storage.db, dataDir); // generates one as the real owner
      refused(
        () => openDataDir(storage.db, dataDir, { euid: someoneElse }),
        "key",
      );
    },
  );

  const mkfifo = Bun.which("mkfifo");
  test.skipIf(!POSIX || !mkfifo)(
    "a FIFO planted as vault.key or as the secret can't hang startup",
    () => {
      // A blocking open() on a FIFO with no writer never returns, and no test timeout can
      // interrupt synchronous code, so the vault runs in a child process with a deadline.
      const dir = tempDir();
      const dataDir = join(dir, "data");
      mkdirSync(dataDir, { mode: 0o700 });
      const fifoKey = join(dataDir, VAULT_KEY_FILENAME);
      const fifoSecret = join(dir, "boky_vault_key");
      for (const path of [fifoKey, fifoSecret]) {
        expect(Bun.spawnSync([mkfifo as string, path]).exitCode).toBe(0);
      }
      const script = join(dir, "open.ts");
      writeFileSync(
        script,
        `import { openVault, silentLogger } from ${JSON.stringify(import.meta.resolve("@bokybot/hub"))};
import { memoryStorage } from ${JSON.stringify(import.meta.resolve("@bokybot/hub/testing"))};
const [dataDir, secretFile, required] = process.argv.slice(2);
try {
  openVault({ db: memoryStorage().db, dataDir, logger: silentLogger,
    key: { secretFile, secretFileRequired: required === "1", envSecret: undefined } });
  console.log("opened");
} catch (err) {
  console.log("refused:" + err.code);
}
`,
      );
      for (const [secretFile, required] of [
        [join(dir, "absent"), "0"], // reaches vault.key, the FIFO in the data dir
        [fifoSecret, "1"], // the secret file itself is the FIFO
      ] as const) {
        const run = Bun.spawnSync(
          [process.execPath, script, dataDir, secretFile, required],
          { timeout: 2_000 },
        );
        expect(run.stdout.toString().trim()).toBe("refused:key");
      }
    },
  );
});
