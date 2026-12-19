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

export const DATA_DIR_ENV = "BOKY_DATA_DIR";
export const DB_FILENAME = "bokybot.db";
export const IN_MEMORY = ":memory:";
export const DB_BUSY_TIMEOUT_MS = 15_000;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const POSIX_MODES = process.platform !== "win32";

export interface OpenDbOptions {
  dir?: string;
  migrate?: boolean;
  migrations?: readonly Migration[];
}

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

function createPrivateFile(path: string): void {
  try {
    closeSync(openSync(path, "wx", FILE_MODE));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

function configure(db: Database, inMemory: boolean): void {
  // Set busy_timeout before WAL switch since changing journal_mode acquires a lock.
  db.exec("PRAGMA busy_timeout = 15000");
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
  db.exec(
    "PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON",
  );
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
  dir?: string;
  migrations?: readonly Migration[];
}

function isReadonlyWalOpenError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /readonly|unable to open database|cannot open|SQLITE_READONLY|SQLITE_CANTOPEN/i.test(
    msg,
  );
}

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
      db.exec("PRAGMA busy_timeout = 15000; PRAGMA query_only = ON");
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
