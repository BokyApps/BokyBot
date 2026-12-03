import type { Database } from "bun:sqlite";
import { StorageError } from "./errors.ts";

/** Source of "now" (epoch ms) for the few writes the data layer stamps itself. */
export type Clock = () => number;

/**
 * What a protocol zod schema looks like to this package. Structural on purpose: the hub
 * validates with the protocol's schemas without needing its own copy of zod.
 */
export interface Schema<Out> {
  parse(input: unknown): Out;
  safeParse(input: unknown):
    | { success: true; data: Out }
    | {
        success: false;
        error: {
          issues: readonly { path: readonly PropertyKey[]; code: string }[];
        };
      };
}

/** The type a schema accepts (before defaults are filled in). Ids come out as plain strings. */
export type Input<S extends { readonly _zod: { readonly input: unknown } }> =
  S["_zod"]["input"];

/** Like `Omit`, but applied to each member of a union. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * An update: a subset of the entity's mutable fields. `null` clears an optional field,
 * `undefined` leaves a field alone. Identity fields (`id`, `userId`, `createdAt`) can't be
 * named, so a patch can never move a row to another user.
 */
export type Patch<T, K extends keyof T> = {
  [P in K]?: undefined extends T[P] ? Exclude<T[P], undefined> | null : T[P];
};

function describe(
  issues: readonly { path: readonly PropertyKey[]; code: string }[],
): string {
  return issues
    .map((i) => `${i.path.map(String).join(".") || "(root)"} (${i.code})`)
    .join(", ");
}

/** Validates data coming FROM the database. Failure means the stored row is corrupt. */
export function parseStored<T>(
  schema: Schema<T>,
  entity: string,
  id: string,
  raw: unknown,
): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  throw new StorageError(
    "invalid_data",
    `stored ${entity} ${id} failed validation: ${describe(result.error.issues)}`,
  );
}

/** Validates data going INTO the database (fills in the protocol's defaults). */
export function parseInput<T>(
  schema: Schema<T>,
  entity: string,
  raw: unknown,
): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  throw new StorageError(
    "invalid_input",
    `invalid ${entity}: ${describe(result.error.issues)}`,
  );
}

/** Parses a JSON column. Reports the column, never its content. */
export function readJson(
  text: string | null,
  entity: string,
  id: string,
  column: string,
): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new StorageError(
      "invalid_data",
      `stored ${entity} ${id} has unparseable JSON in ${column}`,
      { cause: err },
    );
  }
}

/** A copy of `obj` without its null and undefined values (absent column = absent field). */
export function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== null && v !== undefined),
  );
}

export const bit = (b: boolean): 0 | 1 => (b ? 1 : 0);
export const json = (v: unknown): string => JSON.stringify(v);
export const jsonOrNull = (v: unknown): string | null =>
  v === undefined ? null : JSON.stringify(v);

/**
 * Applies a patch to an entity for re-validation. Only `allowed` keys may be named
 * (anything else is a caller bug or an attempt to change identity, and throws).
 */
export function applyPatch<T extends object>(
  entity: string,
  current: T,
  patch: object,
  allowed: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(current as object) };
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.includes(key)) {
      throw new StorageError(
        "invalid_input",
        `${entity}.${key} can't be updated`,
      );
    }
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

/** Clamps a caller-supplied page size to 1..max (default `def`). */
export function pageSize(limit: number | undefined, def = 100, max = 1000) {
  if (limit === undefined) return def;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new StorageError("invalid_input", "limit must be a positive integer");
  }
  return Math.min(limit, max);
}

/**
 * Runs `fn` in a write transaction. Inside an outer transaction it becomes a savepoint, so
 * repositories compose: callers can wrap several writes (a message and its event) in one
 * `db.transaction(...)` and everything commits or rolls back together.
 */
export function atomically<T>(db: Database, fn: () => T): T {
  const run = db.transaction(fn);
  return db.inTransaction ? run() : run.immediate();
}
