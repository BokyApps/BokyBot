import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { MigrationError } from "./errors.ts";
import { MIGRATIONS, type Migration } from "./migrations.ts";

export interface MigrationResult {
  applied: number[];
  version: number;
}

export interface MigrationPreflightResult {
  currentVersion: number;
  targetVersion: number;
  pending: ReadonlyArray<{ version: number; name: string }>;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

const checksumCache = new WeakMap<object, { sql: string; hex: string }>();

/** sha256 of the migration's SQL text. Any edit, even whitespace, changes it. */
export function checksum(migration: Pick<Migration, "sql">): string {
  const cached = checksumCache.get(migration);
  if (cached && cached.sql === migration.sql) return cached.hex;
  const hex = createHash("sha256").update(migration.sql, "utf8").digest("hex");
  checksumCache.set(migration, { sql: migration.sql, hex });
  return hex;
}

function validateList(migrations: readonly Migration[]): void {
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i] as Migration;
    if (m.version !== i + 1 || !Number.isInteger(m.version)) {
      throw new MigrationError(
        `migrations must be numbered 1..N in order: entry ${i + 1} has version ${m.version}`,
      );
    }
    if (m.name.trim() === "" || m.sql.trim() === "") {
      throw new MigrationError(`migration ${m.version} needs a name and SQL`);
    }
  }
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

  for (let i = 0; i < history.length; i++) {
    const row = history[i] as AppliedRow;
    if (row.version !== i + 1) {
      throw new MigrationError(
        `migration history has a gap: expected version ${i + 1}, found ${row.version}`,
      );
    }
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
  }
}

function hasMigrationsTable(db: Database): boolean {
  return (
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
      )
      .get() !== null
  );
}

export function verifyMigrations(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
): MigrationPreflightResult {
  validateList(migrations);
  if (!hasMigrationsTable(db)) {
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

export function migrate(
  db: Database,
  migrations: readonly Migration[] = MIGRATIONS,
  now: () => number = Date.now,
): MigrationResult {
  validateList(migrations);
  const latest = migrations.length;

  let history: AppliedRow[] = [];
  if (hasMigrationsTable(db)) {
    history = db
      .query<AppliedRow, []>(
        "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
      )
      .all();
    checkHistory(history, migrations);
    if (history.length === latest) return { applied: [], version: latest };
  } else {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY CHECK (version > 0),
      name       TEXT NOT NULL,
      checksum   TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT`);
  }

  const checkDone = db.query<{ version: number }, [number]>(
    "SELECT version FROM schema_migrations WHERE version = ?",
  );
  const insertMig = db.query(
    "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
  );
  const applied: number[] = [];
  const apply = db.transaction((m: Migration): boolean => {
    if (checkDone.get(m.version)) return false;
    db.exec(m.sql);
    insertMig.run(m.version, m.name, checksum(m), now());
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

export function schemaVersion(db: Database): number {
  if (!hasMigrationsTable(db)) return 0;
  const row = db
    .query<{ v: number | null }, []>(
      "SELECT MAX(version) AS v FROM schema_migrations",
    )
    .get();
  return row?.v ?? 0;
}
