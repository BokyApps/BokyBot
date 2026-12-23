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

/**
 * One-time audited staging-order reconciliation window (v142..v145).
 *
 * Staging hubs applied `memory_overhaul` at v142 before merging
 * `error_recovery_and_backup_brain` (v143), `task_brain_override` (v144), and
 * `brain_subtask_guardrails` (v145), whereas `main` shipped those three at
 * v142..v144 and appended `memory_overhaul` at v145. The two halves modify
 * completely disjoint tables and columns, so both application orders produce
 * the exact same database schema.
 *
 * Only when EVERY row in v142..v145 matches both the exact staged names and
 * the exact SHA-256 SQL checksums of the canonical `main` migrations does
 * `verifyMigrations` accept the database as compatible and `migrate` atomically
 * renumber those four `schema_migrations` rows to canonical `main` order
 * (preserving `applied_at` and `checksum`, touching zero user data). Any other
 * mismatch, partial window, or checksum drift still throws `MigrationError`.
 */
const STAGED_REORDER_WINDOW = {
  startVersion: 142,
  stagedNames: [
    "memory_overhaul",
    "error_recovery_and_backup_brain",
    "task_brain_override",
    "brain_subtask_guardrails",
  ],
  canonicalNames: [
    "error_recovery_and_backup_brain",
    "task_brain_override",
    "brain_subtask_guardrails",
    "memory_overhaul",
  ],
  // Index in canonicalNames for each position in stagedNames:
  // staged[0] (142 memory_overhaul) -> canonical[3] (145)
  // staged[1] (143 error_recovery_and_backup_brain) -> canonical[0] (142)
  // staged[2] (144 task_brain_override) -> canonical[1] (143)
  // staged[3] (145 brain_subtask_guardrails) -> canonical[2] (144)
  stagedToCanonicalOffset: [3, 0, 1, 2],
} as const;

const TEMP_VERSION_OFFSET = 1_000_000;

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

function matchesStagedReorderWindow(
  history: readonly AppliedRow[],
  migrations: readonly Migration[],
): boolean {
  const startIdx = STAGED_REORDER_WINDOW.startVersion - 1;
  const count = STAGED_REORDER_WINDOW.stagedNames.length;
  if (
    history.length < startIdx + count ||
    migrations.length < startIdx + count
  ) {
    return false;
  }

  for (let j = 0; j < count; j++) {
    const canonical = migrations[startIdx + j] as Migration;
    if (canonical.name !== STAGED_REORDER_WINDOW.canonicalNames[j]) {
      return false;
    }
  }

  for (let j = 0; j < count; j++) {
    const row = history[startIdx + j] as AppliedRow;
    const expectedVersion = STAGED_REORDER_WINDOW.startVersion + j;
    if (
      row.version !== expectedVersion ||
      row.name !== STAGED_REORDER_WINDOW.stagedNames[j]
    ) {
      return false;
    }
    const canonicalOffset = STAGED_REORDER_WINDOW.stagedToCanonicalOffset[
      j
    ] as number;
    const canonical = migrations[startIdx + canonicalOffset] as Migration;
    if (row.checksum !== checksum(canonical)) {
      return false;
    }
  }

  return true;
}

function checkHistory(
  history: readonly AppliedRow[],
  migrations: readonly Migration[],
): boolean {
  const latest = migrations.length;
  const newest = history.at(-1)?.version ?? 0;
  if (newest > latest) {
    throw new MigrationError(
      `database schema is at version ${newest}, but this build only knows versions up to ${latest}. ` +
        "Upgrade the Hub: an older build must not run against a newer database.",
    );
  }

  const stagedReorder = matchesStagedReorderWindow(history, migrations);
  const windowStart = STAGED_REORDER_WINDOW.startVersion - 1;
  const windowEnd = windowStart + STAGED_REORDER_WINDOW.stagedNames.length;

  for (let i = 0; i < history.length; i++) {
    const row = history[i] as AppliedRow;
    if (row.version !== i + 1) {
      throw new MigrationError(
        `migration history has a gap: expected version ${i + 1}, found ${row.version}`,
      );
    }
    if (stagedReorder && i >= windowStart && i < windowEnd) {
      continue;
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
  return stagedReorder;
}

function canonicalizeStagedReorderWindow(
  db: Database,
  migrations: readonly Migration[],
): void {
  const startVersion = STAGED_REORDER_WINDOW.startVersion;
  const endVersion =
    startVersion + STAGED_REORDER_WINDOW.stagedNames.length - 1;

  const readWindow = db.query<AppliedRow, []>(
    "SELECT version, name, checksum FROM schema_migrations WHERE version BETWEEN 142 AND 145 ORDER BY version",
  );
  const shiftWindow = db.query(
    "UPDATE schema_migrations SET version = version + ? WHERE version BETWEEN ? AND ?",
  );
  const setCanonicalVersion = db.query(
    "UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?",
  );

  const reconcile = db.transaction(() => {
    const current = readWindow.all();
    // Re-verify inside the IMMEDIATE transaction so concurrent opens are idempotent.
    const startIdx = startVersion - 1;
    if (current.length !== STAGED_REORDER_WINDOW.stagedNames.length) return;
    for (let j = 0; j < STAGED_REORDER_WINDOW.stagedNames.length; j++) {
      const row = current[j] as AppliedRow;
      const canonicalOffset = STAGED_REORDER_WINDOW.stagedToCanonicalOffset[
        j
      ] as number;
      const canonical = migrations[startIdx + canonicalOffset] as Migration;
      if (
        row.version !== startVersion + j ||
        row.name !== STAGED_REORDER_WINDOW.stagedNames[j] ||
        row.checksum !== checksum(canonical)
      ) {
        return;
      }
    }

    const shifted = shiftWindow.run(
      TEMP_VERSION_OFFSET,
      startVersion,
      endVersion,
    );
    if (shifted.changes !== STAGED_REORDER_WINDOW.stagedNames.length) {
      throw new MigrationError(
        `failed to canonicalize staged migration window: expected ${STAGED_REORDER_WINDOW.stagedNames.length} rows, shifted ${shifted.changes}`,
      );
    }

    for (let j = 0; j < STAGED_REORDER_WINDOW.stagedNames.length; j++) {
      const stagedVersion = startVersion + j;
      const stagedName = STAGED_REORDER_WINDOW.stagedNames[j] as string;
      const canonicalVersion =
        startVersion +
        (STAGED_REORDER_WINDOW.stagedToCanonicalOffset[j] as number);
      const updated = setCanonicalVersion.run(
        canonicalVersion,
        stagedVersion + TEMP_VERSION_OFFSET,
        stagedName,
      );
      if (updated.changes !== 1) {
        throw new MigrationError(
          `failed to canonicalize staged migration ${stagedName} to version ${canonicalVersion}`,
        );
      }
    }
  });

  reconcile.immediate();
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
    const needsCanonicalize = checkHistory(history, migrations);
    if (needsCanonicalize) {
      canonicalizeStagedReorderWindow(db, migrations);
    }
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
