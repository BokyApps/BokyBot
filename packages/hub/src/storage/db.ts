import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StorageError } from "./errors.ts";
import {
  type MigrationPreflightResult,
  migrate,
  verifyMigrations,
} from "./migrate.ts";
import { MIGRATIONS, type Migration } from "./migrations.ts";

/** The env var that names the Hub's data directory (D-02 mounts the volume there). */
export const DATA_DIR_ENV = "BOKY_DATA_DIR";
/** The database file inside the data directory. */
export const DB_FILENAME = "bokybot.db";
/** Pass as `dir` for a throwaway in-memory database (tests). */
export const IN_MEMORY = ":memory:";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const POSIX_MODES = process.platform !== "win32";

export interface OpenDbOptions {
  /** Data directory. Overrides `BOKY_DATA_DIR`. `":memory:"` opens an in-memory database. */
  dir?: string;
  /** Apply pending migrations after opening. Default true. */
  migrate?: boolean;
  /** Migration list to apply. Default: the Hub's own. Tests use this. */
  migrations?: readonly Migration[];
}

/** The directory `openDb` would use: the argument, else `BOKY_DATA_DIR`, else an error. */
export function resolveDataDir(dir?: string): string {
  const chosen = dir ?? process.env[DATA_DIR_ENV];
  if (chosen === undefined || chosen.trim() === "") {
    throw new StorageError(
      "config",
      `no data directory: set ${DATA_DIR_ENV} (or pass { dir })`,
    );
  }
  return chosen === IN_MEMORY ? IN_MEMORY : resolve(chosen);
}

/** Tightens `path` to at most `mode` (never loosens). Skipped where modes don't exist. */
function restrict(path: string, mode: number, what: string): void {
  if (!POSIX_MODES) return;
  if ((statSync(path).mode & 0o777 & ~mode) === 0) return;
  try {
    chmodSync(path, mode);
  } catch (err) {
    throw new StorageError(
      "config",
      `${what} ${path} is accessible to other users and can't be restricted to ${mode.toString(8)}: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/** Creates an empty file with the final mode, so there's no window where it's wider. */
function createPrivateFile(path: string): void {
  try {
    closeSync(openSync(path, "wx", FILE_MODE));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

export const DB_BUSY_TIMEOUT_MS = 15_000;

function configure(db: Database, inMemory: boolean): void {
  // Wait for a competing writer instead of failing at once. Set first: switching to WAL
  // needs a lock too.
  db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
  if (!inMemory) {
    const row = db
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL")
      .get();
    if (row?.journal_mode !== "wal") {
      throw new StorageError(
        "config",
        `SQLite refused WAL mode (got "${row?.journal_mode}"): the data directory must be on a local filesystem`,
      );
    }
  }
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  // Deleted content is overwritten, not just unlinked: "delete this conversation" should mean it.
  db.exec("PRAGMA secure_delete = ON");
  const fk = db
    .query<{ foreign_keys: number }, []>("PRAGMA foreign_keys")
    .get();
  if (fk?.foreign_keys !== 1) {
    throw new StorageError(
      "config",
      "this SQLite build can't enforce foreign keys",
    );
  }
}

/**
 * Opens the Hub database: creates the data dir (0700) and the db file (0600) if needed
 * (and tightens them if they exist and are wider), sets WAL, foreign keys, a busy timeout
 * and `synchronous = NORMAL`, then applies pending migrations.
 *
 * The directory comes from `opts.dir`, else `BOKY_DATA_DIR`; with neither it throws rather
 * than guess a location. Prefer `openStorage` unless you need the bare handle.
 */
export function openDb(opts: OpenDbOptions = {}): Database {
  const dir = resolveDataDir(opts.dir);
  const inMemory = dir === IN_MEMORY;

  let file: string = IN_MEMORY;
  if (!inMemory) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    restrict(dir, DIR_MODE, "data directory");
    file = join(dir, DB_FILENAME);
    createPrivateFile(file);
    restrict(file, FILE_MODE, "database file");
  }

  const db = new Database(file, { create: true, strict: true });
  try {
    configure(db, inMemory);
    if (!inMemory) {
      // SQLite creates these with the main file's mode; tighten leftovers from older runs.
      for (const side of ["-wal", "-shm"]) {
        try {
          restrict(file + side, FILE_MODE, "database file");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
    }
    if (opts.migrate ?? true) migrate(db, opts.migrations ?? MIGRATIONS);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export interface VerifyMigrationsInDirOptions {
  /** Data directory. Overrides `BOKY_DATA_DIR`. */
  dir?: string;
  /** Migration list to verify against. Default: the Hub's own. */
  migrations?: readonly Migration[];
}

function isReadonlyWalOpenError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /readonly|unable to open database|cannot open|SQLITE_READONLY|SQLITE_CANTOPEN/i.test(
    msg,
  );
}

/**
 * Strictly read-only pre-flight check against `<dir>/bokybot.db`.
 * Never creates the directory or database file, never modifies permissions or WAL state,
 * and falls back to an isolated temp copy if a stopped WAL database sits on a `:ro` mount
 * where SQLite cannot create `-shm`.
 */
export function verifyMigrationsInDir(
  opts: VerifyMigrationsInDirOptions = {},
): MigrationPreflightResult {
  const dir = resolveDataDir(opts.dir);
  const migrations = opts.migrations ?? MIGRATIONS;

  if (dir === IN_MEMORY || !existsSync(join(dir, DB_FILENAME))) {
    const empty = new Database(IN_MEMORY, { strict: true });
    try {
      return verifyMigrations(empty, migrations);
    } finally {
      empty.close();
    }
  }

  const file = join(dir, DB_FILENAME);
  const checkFile = (target: string): MigrationPreflightResult => {
    const db = new Database(target, { readonly: true, strict: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
      db.exec("PRAGMA query_only = ON");
      return verifyMigrations(db, migrations);
    } finally {
      db.close();
    }
  };

  try {
    return checkFile(file);
  } catch (err) {
    if (!isReadonlyWalOpenError(err)) throw err;
    const scratch = mkdtempSync(join(tmpdir(), "boky-preflight-"));
    try {
      const copied = join(scratch, DB_FILENAME);
      copyFileSync(file, copied);
      for (const side of ["-wal", "-shm"]) {
        if (existsSync(file + side)) {
          copyFileSync(file + side, copied + side);
        }
      }
      return checkFile(copied);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
