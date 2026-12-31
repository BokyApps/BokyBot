/**
 * RF-10: opaque `Tainted<T>` wrapper (WeakMap-backed) and nominal `FencedToolContent` (INV-10, SEC-21).
 * `declassify` may only be imported/called inside `packages/hub/src/agent/dispatch/`.
 */
import type { ErrorInfo, Trust, TrustSource } from "@bokybot/protocol";
import { toolResultForModel } from "../untrusted.ts";

declare const TAINTED_BRAND: unique symbol;

export class TaintLeakError extends Error {
  constructor() {
    super("a tainted tool result was used as text without being fenced");
    this.name = "TaintLeakError";
  }
}

interface TaintedSlot {
  readonly value: unknown;
  readonly source: TrustSource;
}

// Private backing store: neither instances nor prototypes expose the raw payload.
const TAINTED_SLOTS = new WeakMap<object, TaintedSlot>();

class TaintedValue<T> {
  declare readonly [TAINTED_BRAND]: T;

  constructor(value: T, source: TrustSource) {
    TAINTED_SLOTS.set(this, { value, source });
    Object.freeze(this);
  }

  get source(): TrustSource {
    const slot = TAINTED_SLOTS.get(this);
    if (!slot) throw new TaintLeakError();
    return slot.source;
  }

  toString(): never {
    throw new TaintLeakError();
  }
  toJSON(): never {
    throw new TaintLeakError();
  }
  valueOf(): never {
    throw new TaintLeakError();
  }
  [Symbol.toPrimitive](): never {
    throw new TaintLeakError();
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    const slot = TAINTED_SLOTS.get(this);
    return slot ? `[Tainted ${slot.source}]` : "[Tainted]";
  }
}

export type Tainted<T> = TaintedValue<T>;

export const taint = <T>(value: T, source: TrustSource): Tainted<T> =>
  new TaintedValue(value, source);

export const isTainted = (x: unknown): x is Tainted<unknown> =>
  typeof x === "object" && x !== null && TAINTED_SLOTS.has(x);

/** Dispatch-only unwrap: passes raw value and source to sanitizer. */
export function declassify<T, U>(
  t: Tainted<T>,
  sanitize: (raw: T, source: TrustSource) => U,
): U {
  const slot =
    typeof t === "object" && t !== null ? TAINTED_SLOTS.get(t) : undefined;
  if (!slot) throw new TaintLeakError();
  return sanitize(slot.value as T, slot.source);
}

declare const FENCED: unique symbol;
export type FencedToolContent = string & { readonly [FENCED]: true };

export interface ModelToolResult {
  source: TrustSource;
  status: string;
  exitCode?: number;
  error?: ErrorInfo;
  truncated: boolean;
  output: string;
  trust?: Trust;
  fenceKey?: string | undefined;
}

export function fenceForModel(r: ModelToolResult): FencedToolContent {
  if (isTainted(r) || isTainted(r.output) || isTainted(r.error)) {
    throw new TaintLeakError();
  }
  return toolResultForModel(r) as FencedToolContent;
}

export const refusal = (code: string, why: string): FencedToolContent =>
  JSON.stringify({
    status: "denied",
    error: { code, message: why },
  }) as FencedToolContent;

export function hubAuthored(text: string): FencedToolContent {
  if (typeof text !== "string" || isTainted(text)) throw new TaintLeakError();
  return text as FencedToolContent;
}
