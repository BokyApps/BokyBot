import type { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomBytes as cryptoRandomBytes,
  hkdfSync,
  type KeyObject,
} from "node:crypto";
import type { UserId } from "@bokybot/protocol";
import { decodeVaultKey, ENV, type VaultKeyConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { VaultError } from "./errors.ts";
import {
  insideDir,
  loadMasterKey,
  type MasterKey,
  readPreviousKeyFile,
  type VaultKeySource,
} from "./key.ts";

/**
 * The ciphertext format this build writes and reads: AES-256-GCM under an HKDF-derived key,
 * a random 96-bit nonce per secret, the tag appended, and the AAD below. A new cipher, key
 * derivation or AAD layout is a new number, never a change to this one.
 */
export const VAULT_FORMAT_VERSION = 1;
/** Largest plaintext the vault stores (UTF-8 bytes). OAuth tokens are the big ones. */
export const MAX_PLAINTEXT_BYTES = 64 * 1024;

const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KIND = /^[a-z][a-z0-9_.-]{0,63}$/;
const REF_PREFIX = "vlt_";
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, as protocol ids
const REF = /^vlt_[0-9a-hjkmnp-tv-z]{26}$/;
/** A lone UTF-16 surrogate: UTF-8 can't carry it, so it would not round-trip. */
const LONE_SURROGATE = /\p{Cs}/u;
const DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * A pointer to one secret: `vlt_` and 26 base32 characters (130 random bits). It is what
 * `Provider.secretRef` holds. A ref is not a credential: it opens nothing without the user it
 * belongs to.
 */
export type SecretRef = string;

export function isSecretRef(value: unknown): value is SecretRef {
  return typeof value === "string" && REF.test(value);
}

/**
 * The vault (H-15). Every call is scoped by the user: another user's ref behaves exactly
 * like one that doesn't exist (PR-29).
 *
 * For a Hub-wide provider (`scope: "hub"`) the secret belongs to the provider's owner, so the
 * consumer passes `provider.userId` here, and only after `providers.getUsable` has said the
 * requesting user may use it. Never pass a user id that came from a request.
 */
export interface Vault {
  /** The fingerprint of the loaded master key (not the key). Safe to log. */
  readonly keyId: string;
  /** Where the master key came from. */
  readonly keySource: VaultKeySource;
  /**
   * Encrypts and stores `plaintext` for `userId`, and returns its ref. `kind` is a short
   * lowercase label (`provider_api_key`, `oauth_token`) bound into the ciphertext.
   */
  put(userId: UserId, kind: string, plaintext: string): SecretRef;
  /**
   * Re-seals the secret at `ref` with `plaintext`, as `put` would store it: a fresh nonce,
   * the same id, user and kind in the AAD, so nothing else can be read as this secret.
   * False if this user has no such secret. SV-02 changes a vault item's values without
   * changing its handle (the handle is the item's id).
   */
  replace(
    userId: UserId,
    ref: string,
    kind: string,
    plaintext: string,
  ): boolean;
  /**
   * The plaintext, or null if this user has no such secret. Throws `VaultError("decrypt")`
   * if the row exists but doesn't authenticate; it never returns a partial or wrong value.
   * Use the result at once and drop it: a JS string can't be wiped.
   */
  get(userId: UserId, ref: string): string | null;
  /** True if this user has the secret. Doesn't decrypt it. */
  has(userId: UserId, ref: string): boolean;
  /** Deletes the secret; false if this user had none by that ref. */
  delete(userId: UserId, ref: string): boolean;
}

export interface OpenVaultOptions {
  /** An open, migrated Hub database (`openStorage().db`). */
  db: Database;
  /** The data directory: where the generated key file lives (`HubConfig.dataDir`). */
  dataDir: string;
  /** `HubConfig.vault`. */
  key: VaultKeyConfig;
  /**
   * Gets the key registered for redaction, and the source and backup warnings. Required:
   * a wiring that forgot it would silently lose key redaction. Pass `silentLogger` to opt
   * out explicitly (tests).
   */
  logger: Logger;
  now?: () => number;
  /** Nonces, refs and a generated key come from here. Default `crypto.randomBytes`. */
  randomBytes?: (n: number) => Uint8Array;
  /** Default `process.platform`. Decides which file protections apply. */
  platform?: NodeJS.Platform;
  /** The uid that must own the data dir and key file. Default `process.geteuid()`. */
  euid?: number;
}

interface Row {
  kind: string;
  version: number;
  key_id: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/**
 * Loads the master key and opens the vault, or refuses to: a key that doesn't match the
 * stored rows, rows with no key, or rows in a format this build doesn't know all throw
 * `VaultError("locked")`, and the Hub must not start. A key is generated only while the
 * vault is empty.
 */
export function openVault(opts: OpenVaultOptions): Vault {
  const { db, logger } = opts;
  // The type says so too; this catches an untyped caller before a key is ever loaded.
  if (typeof logger?.addSecret !== "function") {
    throw new VaultError(
      "invalid_input",
      "openVault needs a logger, so the master key can be registered for redaction",
    );
  }
  const now = opts.now ?? Date.now;
  const random = opts.randomBytes ?? ((n: number) => cryptoRandomBytes(n));
  const platform = opts.platform ?? process.platform;
  const euid = opts.euid ?? process.geteuid?.();

  const groups = countGroups(db);
  const total = groups.reduce((sum, g) => sum + g.n, 0);

  const master = loadMasterKey({
    config: opts.key,
    dataDir: opts.dataDir,
    allowGenerate: total === 0,
    randomBytes: random,
    platform,
    euid,
  });
  const { keyId, sealKey } = derive(master, logger);

  const unknown = groups.filter((g) => g.version !== VAULT_FORMAT_VERSION);
  if (unknown.length > 0) {
    throw new VaultError(
      "locked",
      `${count(unknown)} stored secrets use a ciphertext format this build doesn't know ` +
        `(version ${unknown.map((g) => g.version).join(", ")}). Upgrade the Hub.`,
    );
  }
  const previousFile = opts.key.previousSecretFile;
  const rotated = rotate(
    db,
    opts.key.previousSecret ??
      (previousFile ? readPreviousKeyFile(previousFile, platform) : undefined),
    { keyId, sealKey },
    {
      logger,
      random,
    },
  );
  const foreign = (rotated > 0 ? countGroups(db) : groups).filter(
    (g) => g.key_id !== keyId,
  );
  if (foreign.length > 0) {
    const ids = [...new Set(foreign.map((g) => g.key_id))].slice(0, 3);
    throw new VaultError(
      "locked",
      `${count(foreign)} of ${total} stored secrets were sealed under a different master key ` +
        `(key id ${ids.join(", ")}) than the one loaded from ${describe(master)} ` +
        `(key id ${keyId}). Refusing to start: this key can't open them. Supply the original key, ` +
        `or, to rotate to this one, the original in ${ENV.vaultKeyPrevious}.`,
    );
  }
  if (rotated > 0) {
    logger.warn(
      `vault: re-sealed ${rotated} stored secrets under the current master key (key id ` +
        `${keyId}). Remove ${ENV.vaultKeyPrevious} and destroy the old key, including any ` +
        "backup that holds it (threat model G5).",
    );
  }

  logger.info("vault: master key loaded", {
    source: master.source,
    keyId,
    ...(master.path ? { path: master.path } : {}),
  });
  if (master.source === "generated") {
    logger.warn(
      "vault: no master key was configured, so a new one was generated. Copy it somewhere " +
        "safe that is not the data volume: without it, every secret in the vault is lost.",
      { path: master.path },
    );
  }
  if (platform === "win32") {
    logger.warn(
      "vault: ON WINDOWS THE KEY FILE IS NOT PROTECTED. Its symlink and permission checks " +
        "rely on O_NOFOLLOW and POSIX mode bits, which Windows doesn't have. Run the Hub on " +
        "Windows for development only.",
    );
  }
  // A key file in the data dir is always in its backups. A secret file only is when it
  // really lies inside it: sharing a disk with it (a Compose bind mount) is not the same.
  const inBackups =
    master.source === "key_file" ||
    master.source === "generated" ||
    (master.path !== undefined && insideDir(master.path, opts.dataDir));
  if (inBackups) {
    logger.warn(
      "vault: THE MASTER KEY IS IN THE DATA DIRECTORY, ON THE SAME VOLUME AS THE DATABASE. " +
        "A backup of the data " +
        "directory holds both the encrypted secrets and the key that opens them (threat " +
        `model G5). Provide the key as a Docker secret (${ENV.vaultKeyFile}) or in ` +
        `${ENV.vaultKey} instead, and keep this file out of backups.`,
      { path: master.path, dataDir: opts.dataDir },
    );
  }

  const newRef = (): SecretRef => {
    const bytes = random(26);
    let body = "";
    for (const b of bytes) body += ALPHABET[b & 31];
    if (body.length !== 26) {
      throw new VaultError("invalid_input", "the random source is short");
    }
    return `${REF_PREFIX}${body}`;
  };

  // SEC-23: every value the vault seals or opens is registered for redaction, so it is
  // scrubbed from logs, the trace, the model's context and the chat whoever printed it.
  // The trade-off the H-15 notes left open: the logger then holds those plaintexts for the
  // life of the process. A household vault holds dozens, and any caller of `get` already
  // holds them, so the leak this closes outweighs the copy it keeps. Deleting releases it.
  const known = new Map<string, { value: string; release: () => void }>();
  const remember = (ref: string, value: string) => {
    const held = known.get(ref);
    if (held?.value === value) return;
    const releases = redactable(value).map((v) => logger.addSecret(v));
    held?.release();
    known.set(ref, {
      value,
      release: () => {
        for (const r of releases) r();
      },
    });
  };

  /** Validated plaintext bytes of one secret; the caller must wipe what it gets back. */
  const plaintextBytes = (kind: string, plaintext: string): Buffer => {
    if (typeof kind !== "string" || !KIND.test(kind)) {
      throw new VaultError(
        "invalid_input",
        "kind must be 1-64 lowercase letters, digits, '_', '.' or '-', starting with a letter",
      );
    }
    if (typeof plaintext !== "string" || plaintext.length === 0) {
      throw new VaultError(
        "invalid_input",
        "plaintext must be a non-empty string",
      );
    }
    if (LONE_SURROGATE.test(plaintext)) {
      throw new VaultError("invalid_input", "plaintext is not valid Unicode");
    }
    const plain = Buffer.from(plaintext, "utf8");
    if (plain.length > MAX_PLAINTEXT_BYTES) {
      plain.fill(0);
      throw new VaultError(
        "invalid_input",
        `plaintext is over ${MAX_PLAINTEXT_BYTES} bytes`,
      );
    }
    return plain;
  };

  const vault: Vault = {
    keyId,
    keySource: master.source,

    put(userId, kind, plaintext) {
      const plain = plaintextBytes(kind, plaintext);
      try {
        const id = newRef();
        const nonce = Buffer.from(random(NONCE_BYTES));
        if (nonce.length !== NONCE_BYTES) {
          throw new VaultError("invalid_input", "the random source is short");
        }
        const sealed = seal(sealKey, keyId, id, userId, kind, nonce, plain);
        db.query(
          `INSERT INTO vault_entries (id, user_id, kind, version, key_id, nonce, ciphertext, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          userId,
          kind,
          VAULT_FORMAT_VERSION,
          keyId,
          nonce,
          sealed,
          now(),
        );
        remember(id, plaintext);
        return id;
      } finally {
        plain.fill(0);
      }
    },

    replace(userId, ref, kind, plaintext) {
      if (!isSecretRef(ref)) return false;
      const plain = plaintextBytes(kind, plaintext);
      try {
        const nonce = Buffer.from(random(NONCE_BYTES));
        if (nonce.length !== NONCE_BYTES) {
          throw new VaultError("invalid_input", "the random source is short");
        }
        const sealed = seal(sealKey, keyId, ref, userId, kind, nonce, plain);
        // `kind` is part of the AAD, so it is matched, never changed: a caller can't
        // re-kind another feature's secret (and with it, what may open it).
        const changed =
          db
            .query(
              `UPDATE vault_entries SET version = ?, key_id = ?, nonce = ?, ciphertext = ?
               WHERE id = ? AND user_id = ? AND kind = ?`,
            )
            .run(VAULT_FORMAT_VERSION, keyId, nonce, sealed, ref, userId, kind)
            .changes > 0;
        if (changed) remember(ref, plaintext);
        return changed;
      } finally {
        plain.fill(0);
      }
    },

    get(userId, ref) {
      if (!isSecretRef(ref)) return null;
      const row = db
        .query<Row, [string, string]>(
          `SELECT kind, version, key_id, nonce, ciphertext FROM vault_entries
           WHERE id = ? AND user_id = ?`,
        )
        .get(ref, userId);
      if (!row) return null;
      const plaintext = open(sealKey, keyId, ref, userId, row);
      remember(ref, plaintext);
      return plaintext;
    },

    has(userId, ref) {
      if (!isSecretRef(ref)) return false;
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM vault_entries WHERE id = ? AND user_id = ?",
          )
          .get(ref, userId) !== null
      );
    },

    delete(userId, ref) {
      if (!isSecretRef(ref)) return false;
      const gone =
        db
          .query("DELETE FROM vault_entries WHERE id = ? AND user_id = ?")
          .run(ref, userId).changes > 0;
      if (gone) {
        known.get(ref)?.release();
        known.delete(ref);
      }
      return gone;
    },
  };
  return Object.freeze(vault);
}

/**
 * Derives the sealing key and the key id from the master key, registers the master key with
 * the logger in every encoding it might be printed in, then wipes it. Separate HKDF labels
 * keep the published key id unrelated to the key that encrypts.
 */
function derive(
  master: MasterKey,
  logger: Logger,
): { keyId: string; sealKey: KeyObject } {
  try {
    for (const encoding of ["base64", "base64url", "hex"] as const) {
      // Unpadded, so it also matches the padded spelling.
      logger.addSecret(master.bytes.toString(encoding).replace(/=+$/, ""));
    }
    // And the exact text it was configured as. Canonical keys are already covered by the
    // encodings above; this is the backstop if a source ever accepts another spelling.
    for (const text of master.texts) logger.addSecret(text);
    const seal = Buffer.from(
      hkdfSync(
        "sha256",
        master.bytes,
        Buffer.alloc(0),
        "bokybot vault v1 aes-256-gcm",
        32,
      ),
    );
    // createSecretKey copies the bytes into a KeyObject, which never prints its material.
    const sealKey = createSecretKey(seal);
    seal.fill(0);
    const keyId = Buffer.from(
      hkdfSync(
        "sha256",
        master.bytes,
        Buffer.alloc(0),
        "bokybot vault v1 key id",
        8,
      ),
    ).toString("hex");
    return { keyId, sealKey };
  } finally {
    master.bytes.fill(0);
  }
}

/**
 * Additional authenticated data: everything that says which secret this is. A ciphertext
 * copied onto another row, another user, another kind, another key id or another format
 * fails authentication instead of decrypting there. JSON, so no two tuples encode alike.
 */
function aad(
  version: number,
  keyId: string,
  id: string,
  userId: string,
  kind: string,
): Buffer {
  return Buffer.from(
    JSON.stringify(["bokybot.vault", version, keyId, id, userId, kind]),
    "utf8",
  );
}

/**
 * Decrypts one row, or throws. GCM's `update()` hands back plaintext before `final()` has
 * checked the tag, so nothing leaves this function until the tag has verified, and the
 * unverified bytes are wiped on the way out.
 */
function open(
  sealKey: KeyObject,
  keyId: string,
  ref: string,
  userId: string,
  row: Row,
): string {
  const plain = openBytes(sealKey, keyId, ref, userId, row);
  try {
    return DECODER.decode(plain);
  } catch {
    throw new VaultError(
      "decrypt",
      `secret ${ref} could not be decrypted: the stored row was altered, or sealed under ` +
        "another key. Nothing was returned.",
    );
  } finally {
    plain.fill(0);
  }
}

/** Seals `plain` for one row: ciphertext with the tag appended, under the row's AAD. */
function seal(
  sealKey: KeyObject,
  keyId: string,
  id: string,
  userId: string,
  kind: string,
  nonce: Buffer,
  plain: Buffer,
): Buffer {
  const cipher = createCipheriv(CIPHER, sealKey, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad(VAULT_FORMAT_VERSION, keyId, id, userId, kind));
  return Buffer.concat([
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/**
 * The verified plaintext bytes of one row; the caller zeroes them. Throws `VaultError`
 * ("decrypt") on any mismatch.
 */
function openBytes(
  sealKey: KeyObject,
  keyId: string,
  ref: string,
  userId: string,
  row: Row,
): Buffer {
  const fail = () =>
    new VaultError(
      "decrypt",
      `secret ${ref} could not be decrypted: the stored row was altered, or sealed under ` +
        "another key. Nothing was returned.",
    );
  if (row.version !== VAULT_FORMAT_VERSION) {
    throw new VaultError(
      "decrypt",
      `secret ${ref} uses ciphertext format ${row.version}, which this build doesn't know`,
    );
  }
  const nonce = Buffer.from(row.nonce);
  const sealed = Buffer.from(row.ciphertext);
  if (
    row.key_id !== keyId ||
    nonce.length !== NONCE_BYTES ||
    sealed.length < TAG_BYTES
  ) {
    throw fail();
  }
  const body = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  let head: Buffer | undefined;
  let tail: Buffer | undefined;
  let plain: Buffer | undefined;
  try {
    const decipher = createDecipheriv(CIPHER, sealKey, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad(row.version, keyId, ref, userId, row.kind));
    decipher.setAuthTag(tag);
    head = decipher.update(body);
    tail = decipher.final();
    plain = Buffer.concat([head, tail]);
    return plain;
  } catch {
    plain?.fill(0);
    throw fail();
  } finally {
    head?.fill(0);
    tail?.fill(0);
  }
}

function countGroups(
  db: Database,
): { key_id: string; version: number; n: number }[] {
  return db
    .query<{ key_id: string; version: number; n: number }, []>(
      "SELECT key_id, version, COUNT(*) AS n FROM vault_entries GROUP BY key_id, version",
    )
    .all();
}

/**
 * Key rotation (SEC-23): re-seals every row sealed under the previous master key with the
 * current one, fresh nonce and the current key id in the AAD, in one transaction. If any
 * row fails to open, nothing is changed and the Hub refuses to start: half a rotation
 * would leave secrets that only the key being retired can open. Returns how many rows
 * moved. A previous key that nothing is sealed under only earns a warning.
 */
function rotate(
  db: Database,
  previousText: string | undefined,
  current: { keyId: string; sealKey: KeyObject },
  deps: { logger: Logger; random: (n: number) => Uint8Array },
): number {
  if (previousText === undefined) return 0;
  const bytes = decodeVaultKey(previousText);
  if (!bytes) {
    throw new VaultError(
      "key",
      `${ENV.vaultKeyPrevious} must hold a 32-byte key, base64-encoded`,
    );
  }
  const previous = derive(
    { bytes, source: "env", texts: [previousText] },
    deps.logger,
  );
  const rows = db
    .query<Row & { id: string; user_id: string }, [string]>(
      `SELECT id, user_id, kind, version, key_id, nonce, ciphertext FROM vault_entries
       WHERE key_id = ?`,
    )
    .all(previous.keyId);
  if (previous.keyId === current.keyId || rows.length === 0) {
    deps.logger.warn(
      `vault: ${ENV.vaultKeyPrevious} is set, but no stored secret is sealed under it ` +
        `(key id ${previous.keyId}). Remove it.`,
    );
    return 0;
  }
  const update = db.query(
    "UPDATE vault_entries SET key_id = ?, nonce = ?, ciphertext = ? WHERE id = ? AND key_id = ?",
  );
  db.transaction(() => {
    for (const row of rows) {
      let plain: Buffer;
      try {
        plain = openBytes(
          previous.sealKey,
          previous.keyId,
          row.id,
          row.user_id,
          row,
        );
      } catch {
        throw new VaultError(
          "locked",
          `secret ${row.id} is marked as sealed under ${ENV.vaultKeyPrevious} (key id ` +
            `${previous.keyId}) but does not open with it. Nothing was re-sealed; the vault ` +
            "is unchanged.",
        );
      }
      try {
        const nonce = Buffer.from(deps.random(NONCE_BYTES));
        if (nonce.length !== NONCE_BYTES) {
          throw new VaultError("invalid_input", "the random source is short");
        }
        const sealed = seal(
          current.sealKey,
          current.keyId,
          row.id,
          row.user_id,
          row.kind,
          nonce,
          plain,
        );
        update.run(current.keyId, nonce, sealed, row.id, previous.keyId);
      } finally {
        plain.fill(0);
      }
    }
  })();
  return rows.length;
}

function describe(master: MasterKey): string {
  switch (master.source) {
    case "docker_secret":
      return `the Docker secret ${master.path}`;
    case "env":
      return ENV.vaultKey;
    case "key_file":
      return `the key file ${master.path}`;
    case "generated":
      return `a newly generated key file ${master.path}`;
  }
}

const count = (groups: readonly { n: number }[]): number =>
  groups.reduce((sum, g) => sum + g.n, 0);

/** H-16's floor for a value worth scrubbing: shorter, or with spaces, it is
 *  ordinary text, and each registration also scrubs its encoded spellings. */
const MIN_REDACTABLE = 16;
const MAX_REDACTABLE_PARTS = 16;
const isRedactable = (v: string) => v.length >= MIN_REDACTABLE && !/\s/.test(v);

/**
 * The parts of a sealed value to register for scrubbing (SEC-23 review). A JSON
 * object (an OAuth bundle) never appears whole in output, but its tokens can,
 * so its string fields are registered one by one; anything else is registered
 * whole, if it clears the floor.
 */
function redactable(value: string): string[] {
  if (value.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object") {
        return Object.values(parsed)
          .filter((v): v is string => typeof v === "string")
          .filter(isRedactable)
          .slice(0, MAX_REDACTABLE_PARTS);
      }
    } catch {
      // Not JSON after all: treat it as an opaque value.
    }
  }
  return isRedactable(value) ? [value] : [];
}
