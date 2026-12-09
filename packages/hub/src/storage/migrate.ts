import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { MigrationError } from "./errors.ts";
import { MIGRATIONS, type Migration } from "./migrations.ts";

export interface MigrationResult {
  /** Versions applied by this call, in order. Empty on a re-run. */
  applied: number[];
  /** The schema version after the call. */
  version: number;
}

export interface MigrationPreflightResult {
  /** Highest migration currently recorded in the database (0 on a fresh DB). */
  currentVersion: number;
  /** Highest migration known to this build. */
  targetVersion: number;
  /** Migrations that would be applied on start, in order. */
  pending: ReadonlyArray<{ version: number; name: string }>;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

/** sha256 of the migration's SQL text. Any edit, even whitespace, changes it. */
export function checksum(migration: Pick<Migration, "sql">): string {
  return createHash("sha256").update(migration.sql, "utf8").digest("hex");
}

function validateList(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1 || !Number.isInteger(m.version)) {
      throw new MigrationError(
        `migrations must be numbered 1..N in order: entry ${i + 1} has version ${m.version}`,
      );
    }
    if (m.name.trim() === "" || m.sql.trim() === "") {
      throw new MigrationError(`migration ${m.version} needs a name and SQL`);
    }
  });
}

function checkHistory(
  history: readonly AppliedRow[],
  migrations: readonly Migration[],
): void {
  const latest = migrations.length;
  const newest = history.at(-1)?.version ?? 0;
  if (newest > latest) {
    throw new MigrationError(
      `database schema is at version ${newest}, but this build only knows versions up to ${latest}. ` +
        "Upgrade the Hub: an older build must not run against a newer database.",
    );
  }

  history.forEach((row, i) => {
    if (row.version !== i + 1) {
      throw new MigrationError(
        `migration history has a gap: expected version ${i + 1}, found ${row.version}`,
      );
    }
    // In range and contiguous, so the code has this migration.
    const known = migrations[i] as Migration;
    if (row.checksum !== checksum(known)) {
      if (row.name !== known.name) {
        throw new MigrationError(
          `migration ${row.version} collision: database applied "${row.name}", ` +
            `but this build has "${known.name}" (checksum mismatch). ` +
            "Integrate with the live schema branch and renumber the new migration.",
        );
      }
      throw new MigrationError(
        `migration ${row.version} (${known.name}) was changed after it was applied (checksum mismatch). ` +
          "Never edit a shipped migration; add a new one.",
      );
    }
  });
}

/**
 * Read-only pre-flight check against `db`: validates `migrations` and verifies that `db`'s
 * recorded `schema_migrations` history is strictly compatible with this build without
 * creating tables or modifying anything. Throws `MigrationError` on version downgrade,
 * history gap, branch collision, or checksum mismatch.
 */
export function verifyMigrations(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
): MigrationPreflightResult {
  validateList(migrations);
  const table = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!table) {
    return {
      currentVersion: 0,
      targetVersion: migrations.length,
      pending: migrations.map((m) => ({ version: m.version, name: m.name })),
    };
  }
  const history = db
    .query<AppliedRow, []>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    )
    .all();
  checkHistory(history, migrations);
  return {
    currentVersion: history.length,
    targetVersion: migrations.length,
    pending: migrations
      .slice(history.length)
      .map((m) => ({ version: m.version, name: m.name })),
  };
}

/**
 * Brings `db` up to the newest migration. Safe to call on every start.
 *
 *  - Applies the pending migrations in order, each in its own `BEGIN IMMEDIATE`
 *    transaction together with its `schema_migrations` row, so a failure leaves nothing
 *    half-done and two processes starting together can't both apply it.
 *  - Refuses a database whose recorded version is NEWER than this build knows: an older
 *    Hub must never run against a schema it doesn't understand.
 *  - Refuses a database where an already-applied migration's checksum differs from the
 *    code (it was edited after shipping), or whose history has a gap.
 *
 * All refusals are `MigrationError`s raised before anything is changed.
 */
export function migrate(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
  now: () => number = Date.now,
): MigrationResult {
  validateList(migrations);
  const latest = migrations.length;

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY CHECK (version > 0),
    name       TEXT NOT NULL,
    checksum   TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  ) STRICT`);

  const history = db
    .query<AppliedRow, []>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    )
    .all();

  checkHistory(history, migrations);

  const applied: number[] = [];
  const apply = db.transaction((m: Migration): boolean => {
    // Another process may have applied it between our read and our lock.
    const done = db
      .query<{ version: number }, [number]>(
        "SELECT version FROM schema_migrations WHERE version = ?",
      )
      .get(m.version);
    if (done) return false;
    db.exec(m.sql);
    db.query(
      "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
    ).run(m.version, m.name, checksum(m), now());
    return true;
  });

  for (const m of migrations.slice(history.length)) {
    try {
      if (apply.immediate(m)) applied.push(m.version);
    } catch (err) {
      throw new MigrationError(
        `migration ${m.version} (${m.name}) failed and was rolled back: ${(err as Error).message}`,
        { cause: err },
      );
    }
  }
  return { applied, version: latest };
}

/** The highest applied migration, or 0 for a database that has none. */
export function schemaVersion(db: Database): number {
  const table = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!table) return 0;
  const row = db
    .query<{ v: number | null }, []>(
      "SELECT MAX(version) AS v FROM schema_migrations",
    )
    .get();
  return row?.v ?? 0;
}
