import type { Database } from "bun:sqlite";
import { StorageError } from "./errors.ts";

export type Clock = () => number;
export type Bind = string | number | null;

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

export type Input<S extends { readonly _zod: { readonly input: unknown } }> =
  S["_zod"]["input"];

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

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

export function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

export const bit = (b: boolean): 0 | 1 => (b ? 1 : 0);
export const optBit = (b: boolean | undefined): 0 | 1 | null =>
  b === undefined ? null : b ? 1 : 0;
export const flagBit = (b: boolean | undefined): 1 | null => (b ? 1 : null);
export const fromOptBit = (v: number | null): boolean | undefined =>
  v === null ? undefined : v === 1;
export const fromFlagBit = (v: number | null): true | undefined =>
  v === 1 ? true : undefined;
export const json = (v: unknown): string => JSON.stringify(v);
export const jsonOrNull = (v: unknown): string | null =>
  v === undefined ? null : JSON.stringify(v);

export function rowMapper<R, T>(
  schema: Schema<T>,
  entity: string,
  idOf: (r: R) => string,
  map: (
    r: R,
    j: (col: string, text: string | null) => unknown,
  ) => Record<string, unknown>,
): (r: R) => T {
  return (r) => {
    const id = idOf(r);
    return parseStored(
      schema,
      entity,
      id,
      compact(map(r, (col, text) => readJson(text, entity, id, col))),
    );
  };
}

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

export function patchEntity<T extends object>(
  entity: string,
  schema: Schema<T>,
  current: T | null,
  patch: object,
  allowed: readonly string[],
  prepare?: (merged: Record<string, unknown>, current: T) => void,
): T | null {
  if (!current) return null;
  const merged = applyPatch(entity, current, patch, allowed);
  prepare?.(merged, current);
  return parseInput(schema, entity, merged);
}

export function pageSize(limit: number | undefined, def = 100, max = 1000) {
  if (limit === undefined) return def;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new StorageError("invalid_input", "limit must be a positive integer");
  }
  return Math.min(limit, max);
}

export function atomically<T>(db: Database, fn: () => T): T {
  const run = db.transaction(fn);
  return db.inTransaction ? run() : run.immediate();
}
