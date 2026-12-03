/**
 * Storage errors. Messages name entities, ids and field paths, never stored or submitted
 * values, so an error can't carry user content (or a secret that ended up in a field) into
 * a log or a client reply.
 */
export type StorageErrorCode =
  /** The data dir or the SQLite setup is unusable (missing env, bad permissions, no WAL). */
  | "config"
  /** The migration list or the database's migration history is inconsistent. */
  | "migration"
  /** A row read from the database failed the protocol schema: stored data is corrupt. */
  | "invalid_data"
  /** The caller passed data the protocol schema or the repository rules reject. */
  | "invalid_input"
  /** A write would break a rule the data layer enforces (sticky taint, append-only, ...). */
  | "invariant";

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

/** Raised by the migration runner. Always means "stop": never run on a doubtful database. */
export class MigrationError extends StorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("migration", message, options);
    this.name = "MigrationError";
  }
}

/**
 * True for a SQLite constraint failure (foreign key, unique, primary key, check, trigger
 * abort). Repositories let these propagate as the driver's own error; use this to tell them
 * from bugs.
 */
export function isConstraintError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return (
    err instanceof Error &&
    typeof code === "string" &&
    code.startsWith("SQLITE_CONSTRAINT")
  );
}
