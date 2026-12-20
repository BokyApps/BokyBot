export type StorageErrorCode =
  | "config"
  | "migration"
  | "invalid_data"
  | "invalid_input"
  | "invariant";

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

export class MigrationError extends StorageError {
  constructor(message: string, options?: ErrorOptions) {
    super("migration", message, options);
    this.name = "MigrationError";
  }
}

export function isConstraintError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return (
    err instanceof Error &&
    typeof code === "string" &&
    code.startsWith("SQLITE_CONSTRAINT")
  );
}
