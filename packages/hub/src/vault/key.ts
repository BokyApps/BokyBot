import { timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { decodeVaultKey, ENV, type VaultKeyConfig } from "../config.ts";
import { VaultError } from "./errors.ts";

/** A master key is 32 bytes: an AES-256 key's worth, before derivation. */
export const KEY_BYTES = 32;
/** The generated key file, inside the data directory. */
export const VAULT_KEY_FILENAME = "vault.key";

const KEY_FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** A base64 key is 44 bytes; anything much bigger is not a key file and isn't read. */
const MAX_SECRET_FILE_BYTES = 1024;
// Flags that don't exist on a platform (Windows) are 0, so they simply don't apply there.
/** Refuse to follow a symlink at the key file's path. */
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** A FIFO or device planted at a key path must not block startup on `open`. */
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

export type VaultKeySource = "docker_secret" | "env" | "key_file" | "generated";

export interface MasterKey {
  /** The raw key. The caller derives what it needs and then zeroes this buffer. */
  bytes: Buffer;
  source: VaultKeySource;
  /** The file it came from, for every source but `env`. */
  path?: string;
  /** The exact text the key was read as (before and after trimming), for redaction. */
  texts: string[];
}

export interface LoadKeyOptions {
  config: VaultKeyConfig;
  dataDir: string;
  /**
   * False once the vault holds secrets: a missing key is then an error, because a new key
   * would silently orphan every secret already stored.
   */
  allowGenerate: boolean;
  randomBytes: (n: number) => Uint8Array;
  platform: NodeJS.Platform;
  /** The Hub's effective uid, which must own the data dir and key file. Unset on Windows. */
  euid: number | undefined;
}

/**
 * Finds the master key: the Docker secret file, then `BOKY_VAULT_KEY`, then the key file in
 * the data directory, generating that file only when `allowGenerate` says nothing depends on
 * an older key. Throws `VaultError` ("key" or "locked"), never naming the key.
 */
export function loadMasterKey(opts: LoadKeyOptions): MasterKey {
  const posix = opts.platform !== "win32";
  const secret = readSecretFile(opts.config, opts.platform);
  const envText = opts.config.envSecret;

  if (envText !== undefined) {
    const env = decodeKey(envText, ENV.vaultKey);
    if (!secret) return { bytes: env, source: "env", texts: [envText] };
    // Two keys configured on purpose: if they disagree, one of them is a mistake (or a
    // plant), and picking either silently could seal new secrets under the wrong one.
    const same = timingSafeEqual(env, secret.bytes);
    env.fill(0);
    if (!same) {
      secret.bytes.fill(0);
      throw new VaultError(
        "key",
        `${ENV.vaultKey} and the vault key secret ${secret.path} hold different keys. ` +
          "Refusing to guess which is right: remove the one that is wrong.",
      );
    }
    secret.texts.push(envText);
    return secret;
  }
  if (secret) return secret;

  const path = join(opts.dataDir, VAULT_KEY_FILENAME);
  mkdirSync(opts.dataDir, { recursive: true, mode: DIR_MODE });
  if (posix) checkDataDir(opts.dataDir, opts.euid);
  const existing = readKeyFile(path, posix, opts.euid);
  if (existing) {
    return { bytes: existing, source: "key_file", path, texts: [] };
  }

  if (!opts.allowGenerate) {
    throw new VaultError(
      "locked",
      `the vault holds encrypted secrets but no master key was found (looked for ` +
        `${opts.config.secretFile}, ${ENV.vaultKey} and ${path}). Refusing to generate a new ` +
        "key: it could not open them, and they would be orphaned. Restore the original key.",
    );
  }
  return generateKeyFile(
    path,
    opts.dataDir,
    opts.randomBytes,
    posix,
    opts.euid,
  );
}

/** Decodes a canonical base64 key, or throws naming `where` (never the text). */
function decodeKey(text: string, where: string): Buffer {
  const bytes = decodeVaultKey(text);
  if (!bytes) {
    throw new VaultError(
      "key",
      `${where} must hold a 32-byte key, base64-encoded (openssl rand -base64 32)`,
    );
  }
  return bytes;
}

const errno = (err: unknown): string =>
  (err as NodeJS.ErrnoException).code ?? "unknown error";

/**
 * Reads the Docker secret through one descriptor: what is checked is what is read. No
 * permission check, on purpose. Swarm mounts secrets root-owned and 0444; Compose bind-mounts
 * the host file with its own owner and mode, which the operator controls on the host.
 */
function readSecretFile(
  config: VaultKeyConfig,
  platform: NodeJS.Platform,
  envName: string = ENV.vaultKeyFile,
): MasterKey | null {
  const path = config.secretFile;
  if (platform === "win32" && !config.secretFileRequired) return null;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NONBLOCK);
  } catch (err) {
    const code = errno(err);
    if ((code === "ENOENT" || code === "ENOTDIR") && !config.secretFileRequired)
      return null;
    throw new VaultError(
      "key",
      code === "ENOENT"
        ? `${envName} names ${path}, which does not exist`
        : `can't read the vault key secret ${path} (${code})`,
    );
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new VaultError(
        "key",
        `the vault key secret ${path} is not a regular file`,
      );
    }
    if (st.size > MAX_SECRET_FILE_BYTES) {
      throw new VaultError(
        "key",
        `the vault key secret ${path} is ${st.size} bytes: too big to be a key`,
      );
    }
    const buf = readUpTo(fd, MAX_SECRET_FILE_BYTES + 1);
    try {
      if (buf.length > MAX_SECRET_FILE_BYTES) {
        throw new VaultError(
          "key",
          `the vault key secret ${path} grew while it was read: too big to be a key`,
        );
      }
      text = buf.toString("utf8");
    } finally {
      buf.fill(0);
    }
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError(
      "key",
      `can't read the vault key secret ${path} (${errno(err)})`,
    );
  } finally {
    closeSync(fd);
  }
  const trimmed = text.trim();
  return {
    bytes: decodeKey(trimmed, `the vault key secret ${path}`),
    source: "docker_secret",
    path,
    texts: [text, trimmed],
  };
}

/**
 * The old master key from the file `BOKY_VAULT_KEY_PREVIOUS_FILE` names, as base64 text
 * for rotation (SEC-23 review). Read with the same checks as the current key's file.
 */
export function readPreviousKeyFile(
  path: string,
  platform: NodeJS.Platform,
): string {
  const key = readSecretFile(
    { secretFile: path, secretFileRequired: true, envSecret: undefined },
    platform,
    ENV.vaultKeyPreviousFile,
  ) as MasterKey;
  key.bytes.fill(0);
  return key.texts.at(-1) ?? "";
}

/** Reads at most `limit` bytes from `fd`. */
function readUpTo(fd: number, limit: number): Buffer {
  const buf = Buffer.alloc(limit);
  let read = 0;
  while (read < limit) {
    const n = readSync(fd, buf, read, limit - read, null);
    if (n === 0) break;
    read += n;
  }
  const out = Buffer.from(buf.subarray(0, read));
  buf.fill(0);
  return out;
}

/** The stat fields the ownership checks look at (a subset of `fs.Stats`). */
export interface OwnedStat {
  uid: number;
  mode: number;
  size: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(4, "0");

/**
 * The data directory may hold the key only if nobody but the Hub can change what's in it:
 * owned by the Hub's uid and writable by no one else. Otherwise another user could swap
 * `vault.key` for one they know, and every secret stored after that is theirs.
 */
export function assertPrivateDir(
  st: OwnedStat,
  dir: string,
  euid: number | undefined,
): void {
  if (!st.isDirectory()) {
    throw new VaultError("key", `the data directory ${dir} is not a directory`);
  }
  if (euid !== undefined && st.uid !== euid) {
    throw new VaultError(
      "key",
      `the data directory ${dir} is owned by uid ${st.uid}, not by the Hub (uid ${euid}). ` +
        "Refusing to trust or create a vault key in it: chown it to the Hub's user.",
    );
  }
  if ((st.mode & 0o022) !== 0) {
    throw new VaultError(
      "key",
      `the data directory ${dir} has mode ${octal(st.mode)}, so other users can write to it ` +
        `and replace the vault key. Refusing to start: run \`chmod 700 ${dir}\`.`,
    );
  }
}

/**
 * The key file must be ours and private: a regular file, owned by the Hub's uid, readable
 * by no one else, exactly 32 bytes. Refused, never repaired: each failure means something
 * happened to the key that an operator needs to know about.
 */
export function assertPrivateKeyFile(
  st: OwnedStat,
  path: string,
  posix: boolean,
  euid: number | undefined,
): void {
  if (!st.isFile()) {
    throw new VaultError(
      "key",
      `the vault key file ${path} is not a regular file`,
    );
  }
  if (posix && euid !== undefined && st.uid !== euid) {
    throw new VaultError(
      "key",
      `the vault key file ${path} is owned by uid ${st.uid}, not by the Hub (uid ${euid}). ` +
        "Refusing to trust it: whoever owns it chose or can read the key.",
    );
  }
  if (posix && (st.mode & 0o077) !== 0) {
    throw new VaultError(
      "key",
      `the vault key file ${path} has mode ${octal(st.mode)}, so other users can read it. ` +
        `Refusing to start: run \`chmod 600 ${path}\`, and treat the key as exposed if ` +
        "anyone else could have read it.",
    );
  }
  if (st.size !== KEY_BYTES) {
    throw new VaultError(
      "key",
      `the vault key file ${path} is ${st.size} bytes, but a vault key is exactly ` +
        `${KEY_BYTES}. Refusing to start rather than guess: restore the original file.`,
    );
  }
}

/** Checks the data directory through a descriptor, so a path swap can't fool the stat. */
function checkDataDir(dir: string, euid: number | undefined): void {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | O_DIRECTORY | O_NONBLOCK);
  } catch (err) {
    throw new VaultError(
      "key",
      `can't open the data directory ${dir} (${errno(err)})`,
    );
  }
  try {
    assertPrivateDir(fstatSync(fd), dir, euid);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the data-dir key file, or returns null if there is none. Opened once, without
 * following a symlink and without blocking on a FIFO, and checked through the open
 * descriptor, so what is checked is what is read.
 */
function readKeyFile(
  path: string,
  posix: boolean,
  euid: number | undefined,
): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = errno(err);
    if (code === "ENOENT") return null;
    throw new VaultError(
      "key",
      code === "ELOOP"
        ? `the vault key file ${path} is a symlink; refusing to follow it`
        : `can't open the vault key file ${path} (${code})`,
    );
  }
  try {
    assertPrivateKeyFile(fstatSync(fd), path, posix, euid);
    // One byte of headroom, so a file that grew after the fstat is caught too.
    const key = readUpTo(fd, KEY_BYTES + 1);
    if (key.length !== KEY_BYTES) {
      key.fill(0);
      throw new VaultError(
        "key",
        `the vault key file ${path} changed size while it was read`,
      );
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a new random key to `path`, atomically and at 0600 from the first byte: written
 * and fsynced under a temporary name, then hard-linked into place. A link, unlike a rename,
 * never replaces an existing file, so two Hubs starting together can't each keep a different
 * key: the loser reads the winner's. The caller has already checked the directory.
 */
function generateKeyFile(
  path: string,
  dataDir: string,
  randomBytes: (n: number) => Uint8Array,
  posix: boolean,
  euid: number | undefined,
): MasterKey {
  const key = Buffer.from(randomBytes(KEY_BYTES));
  if (key.length !== KEY_BYTES) {
    throw new VaultError("key", "the random source returned a short key");
  }
  const suffix = Buffer.from(randomBytes(6)).toString("hex");
  const tmp = join(dataDir, `.${VAULT_KEY_FILENAME}.${suffix}.tmp`);
  try {
    const fd = openSync(tmp, "wx", KEY_FILE_MODE);
    try {
      let written = 0;
      while (written < key.length) {
        written += writeSync(fd, key, written, key.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, path);
    } catch (err) {
      if (errno(err) !== "EEXIST") throw err;
      key.fill(0);
      const winner = readKeyFile(path, posix, euid);
      if (!winner) throw err;
      return { bytes: winner, source: "key_file", path, texts: [] };
    }
  } catch (err) {
    key.fill(0);
    if (err instanceof VaultError) throw err;
    throw new VaultError(
      "key",
      `can't create the vault key file ${path} (${errno(err)})`,
    );
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone, or never created.
    }
  }
  if (posix) syncDir(dataDir);
  return { bytes: key, source: "generated", path, texts: [] };
}

/** Makes the new directory entry durable. Best effort. */
function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not every filesystem allows it; the key file itself is already synced.
  }
}

/**
 * True when `path` really lies inside `dir`, symlinks resolved: a key there is in every
 * backup of the data directory (threat model G5). A separate mount that merely shares a
 * device with it (a Compose bind-mounted secret on a single-disk host) is not.
 */
export function insideDir(path: string, dir: string): boolean {
  try {
    const rel = relative(realpathSync(dir), realpathSync(path));
    return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
  } catch {
    return false;
  }
}
