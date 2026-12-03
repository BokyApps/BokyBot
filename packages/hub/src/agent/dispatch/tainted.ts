/**
 * RF-10: what a tool hands back, as a value the type system and the runtime both treat as
 * untrusted (INV-10, SEC-21).
 *
 * - **`Tainted<T>`** wraps a raw tool result: a node's `ToolResult`, a Hub tool's result
 *   (an MCP tool's, a browser's, a vault or AgentMail tool's included) and the error result
 *   a failing tool is turned into. Its payload lives solely in a module-private `WeakMap`
 *   with no unwrap method on the instance, prototype, or constructor (so
 *   `Object.getPrototypeOf(t).constructor` exposes nothing), and an unexported symbol brand
 *   keeps it nominal in TypeScript. Turning it into text by accident (`${t}`, `String(t)`,
 *   `JSON.stringify(t)`) throws instead of leaking the raw value.
 * - **`declassify`** is the one way back to the raw value. It exists for the pipeline's own
 *   sanitizer (clean, quarantine, scrub, clip) and is callable only inside
 *   `packages/hub/src/agent/dispatch/`: `tests/security/dispatch-boundary.test.ts` fails on
 *   importing, referencing, forwarding, or calling it anywhere else under
 *   `packages/hub/src/agent/`.
 * - **`FencedToolContent`** is the only type a `role: "tool"` message accepts
 *   (`./messages.ts`). It is made by `fenceForModel` (SEC-21's fence, through
 *   `../untrusted.ts`), by `refusal` (the Hub's own fixed wording for a call that never ran)
 *   and by `hubAuthored` (fixed Hub text that carries no tool or participant output). A
 *   plain string, and a `Tainted<string>` above all, is a type error there.
 */
import type { ErrorInfo, Trust, TrustSource } from "@bokybot/protocol";
import { toolResultForModel } from "../untrusted.ts";

/** Type-only brand: unexported, so no other module can name it to fake a `Tainted` value. */
declare const TAINTED_BRAND: unique symbol;

/** Thrown when a `Tainted` value is about to become text without being declassified. */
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

/**
 * Module-private backing store. Neither the instance nor its prototype/constructor holds
 * the raw payload or an unwrap helper, so prototype/constructor reflection cannot bypass
 * `declassify`.
 */
const TAINTED_SLOTS = new WeakMap<object, TaintedSlot>();

class TaintedValue<T> {
  // Type-only phantom brand: keeps `Tainted<T>` nominal with zero own runtime properties.
  declare readonly [TAINTED_BRAND]: T;

  constructor(value: T, source: TrustSource) {
    TAINTED_SLOTS.set(this, { value, source });
    Object.freeze(this);
  }

  /** Where the value came from, in the protocol's trust vocabulary. Not the value. */
  get source(): TrustSource {
    const slot = TAINTED_SLOTS.get(this);
    if (!slot) throw new TaintLeakError();
    return slot.source;
  }

  // Fail closed: a template string, a concatenation or a JSON body never carries it.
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
  /** A log line names the source only. */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    const slot = TAINTED_SLOTS.get(this);
    return slot ? `[Tainted ${slot.source}]` : "[Tainted]";
  }
}

/** A raw tool result. Opaque: read it only through `declassify`, inside the dispatch boundary. */
export type Tainted<T> = TaintedValue<T>;

/** Marks a raw tool result untrusted, with where it came from. Wrapping never loosens anything. */
export function taint<T>(value: T, source: TrustSource): Tainted<T> {
  return new TaintedValue(value, source);
}

/** Whether `x` is a `Tainted` value. A look-alike object or prototype clone is not. */
export function isTainted(x: unknown): x is Tainted<unknown> {
  return typeof x === "object" && x !== null && TAINTED_SLOTS.has(x);
}

/**
 * The audited way back to a raw tool result: `sanitize` receives the raw value and its
 * source, and only what it returns leaves. Dispatch-only (see the module comment): the
 * pipeline's sanitizer cleans, quarantines, scrubs and clips here before anything reaches a
 * trace step, and fences through `fenceForModel` before anything reaches the model.
 */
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
/** Text that may go to the model as a tool result: fenced, refused, or the Hub's own. */
export type FencedToolContent = string & { readonly [FENCED]: true };

/** One tool result as `fenceForModel` takes it: already cleaned, scrubbed and clipped. */
export interface ModelToolResult {
  source: TrustSource;
  status: string;
  exitCode?: number;
  error?: ErrorInfo;
  truncated: boolean;
  output: string;
  trust?: Trust;
}

/**
 * SEC-21's fence, the only way a tool's output becomes model content: status and a code
 * outside the fence, everything the tool wrote inside markers made for it alone.
 */
export function fenceForModel(r: ModelToolResult): FencedToolContent {
  if (isTainted(r) || isTainted(r.output) || isTainted(r.error)) {
    throw new TaintLeakError();
  }
  return toolResultForModel(r) as FencedToolContent;
}

/** What the model is told when a call never ran. Fixed text: no input is echoed. */
export function refusal(code: string, why: string): FencedToolContent {
  return JSON.stringify({
    status: "denied",
    error: { code, message: why },
  }) as FencedToolContent;
}

/**
 * Hub-authored text that holds no tool output (a handoff's "the conversation is being
 * handed to …"). Refuses a `Tainted` value, so it can't be used to launder one.
 */
export function hubAuthored(text: string): FencedToolContent {
  if (typeof text !== "string" || isTainted(text)) throw new TaintLeakError();
  return text as FencedToolContent;
}
