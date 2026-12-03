/**
 * Property-based fuzzing of the P-01 inbound parsers (SEC-05). The hand-written abuse cases
 * are in protocol-frames.test.ts; these check invariants over generated input, for both
 * method tables (NodeToHub and ClientToHub).
 *
 * Budget: CI runs `numRuns: 200`. The nightly job sets BOKY_FUZZ_RUNS much higher for a
 * long search. The seed is fixed unless BOKY_FUZZ_SEED is set, so a CI failure reproduces
 * with the same inputs; fast-check prints the minimal counterexample on failure.
 */
import { describe, expect, test } from "bun:test";
import {
  ClientToHub,
  type DecodedFrame,
  decodeFrame,
  ErrorCode,
  encodeRequest,
  LIMITS,
  type MethodTable,
  NodeToHub,
  parseInbound,
  RpcError,
} from "@bokybot/protocol";
import fc from "fast-check";

// The nightly job raises these; a bad value fails loudly rather than silently using a default.
function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return n;
}

const RUNS = readPositiveInt("BOKY_FUZZ_RUNS", 200);
const SEED = readPositiveInt("BOKY_FUZZ_SEED", 0x5ec05);
const settings = { numRuns: RUNS, seed: SEED };
// Scales with the budget so a nightly run does not hit bun's default 5s timeout.
const TIMEOUT_MS = Math.max(10_000, RUNS * 50);

function fuzz(name: string, body: () => void): void {
  test(name, body, TIMEOUT_MS);
}

const TABLES = { node: NodeToHub, client: ClientToHub } as const;
const ALL_METHODS = [
  ...new Set([...Object.keys(NodeToHub), ...Object.keys(ClientToHub)]),
];
const ERROR_CODES = new Set<number>(Object.values(ErrorCode));

type Call = Extract<DecodedFrame, { kind: "request" | "notification" }>;
type Shape = "array" | "object";

/** A refusal must be an RpcError carrying one of the codes the protocol defines. */
function expectRefusal(error: RpcError): void {
  expect(error).toBeInstanceOf(RpcError);
  expect(ERROR_CODES.has(error.code)).toBe(true);
}

function expectDecodedOrRefused(frame: DecodedFrame): void {
  if (frame.kind === "invalid") {
    expectRefusal(frame.error);
  } else {
    expect(["request", "notification", "result", "error"]).toContain(
      frame.kind,
    );
  }
}

function expectParsedOrRefused(table: MethodTable, frame: Call): void {
  const r = parseInbound(table, frame);
  if (r.ok) {
    // Widened to string: the generic Inbound<MethodTable> narrows kind more than it should.
    expect<string>(r.msg.kind).toBe(frame.kind);
    expect<string>(r.msg.method).toBe(frame.method);
  } else {
    expectRefusal(r.error);
  }
}

/** Nests containers `shapes.length` deep, innermost `null`. */
function nest(shapes: readonly Shape[]): unknown {
  return shapes.reduce<unknown>(
    (inner, shape) => (shape === "array" ? [inner] : { k: inner }),
    null,
  );
}

const shapeArb = fc.constantFrom<Shape>("array", "object");
const methodNameArb = fc.oneof(
  fc.string({ unit: "binary", maxLength: 80 }),
  fc.constantFrom(...ALL_METHODS),
);
const optional = <T>(arb: fc.Arbitrary<T>) =>
  fc.option(arb, { nil: undefined });
// Envelope-shaped JSON: real keys, arbitrary (often wrong) values.
const envelopeArb = fc.record({
  jsonrpc: optional(fc.constantFrom<unknown>("2.0", "1.0", 2)),
  id: optional(fc.jsonValue()),
  method: optional(methodNameArb),
  params: optional(fc.jsonValue()),
  result: optional(fc.jsonValue()),
  error: optional(fc.jsonValue()),
});

describe("arbitrary input never makes a P-01 parser throw", () => {
  fuzz(
    "arbitrary text and bytes always decode or refuse with a coded error",
    () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.string({ unit: "binary", maxLength: 512 }),
            fc.uint8Array({ maxLength: 512 }),
          ),
          (raw) => {
            expectDecodedOrRefused(decodeFrame(raw));
          },
        ),
        settings,
      );
    },
  );

  fuzz(
    "arbitrary JSON values are refused or parsed by both method tables without throwing",
    () => {
      fc.assert(
        fc.property(fc.oneof(fc.jsonValue(), envelopeArb), (value) => {
          const frame = decodeFrame(JSON.stringify(value));
          expectDecodedOrRefused(frame);
          if (frame.kind === "request" || frame.kind === "notification") {
            expectParsedOrRefused(NodeToHub, frame);
            expectParsedOrRefused(ClientToHub, frame);
          }
        }),
        settings,
      );
    },
  );
});

describe("nesting depth is bounded by LIMITS.jsonDepth", () => {
  // The envelope itself is level 1 (see checkJsonShape), so 32 containers under it is the
  // first refused depth.
  fuzz("JSON nested deeper than LIMITS.jsonDepth is always refused", () => {
    fc.assert(
      fc.property(
        fc.array(shapeArb, {
          minLength: LIMITS.jsonDepth,
          maxLength: LIMITS.jsonDepth + 64,
        }),
        (shapes) => {
          const text = JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "ping",
            params: nest(shapes),
          });
          const frame = decodeFrame(text);
          expect(frame.kind).toBe("invalid");
          if (frame.kind === "invalid") {
            expect(frame.error.code).toBe(ErrorCode.InvalidRequest);
          }
        },
      ),
      settings,
    );
  });

  fuzz("JSON nested within LIMITS.jsonDepth is never refused for depth", () => {
    fc.assert(
      fc.property(
        fc.array(shapeArb, { maxLength: LIMITS.jsonDepth - 1 }),
        (shapes) => {
          const text = JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "ping",
            params: nest(shapes),
          });
          // Params are checked later by parseInbound; decodeFrame must accept the envelope.
          expect(decodeFrame(text).kind).toBe("request");
        },
      ),
      settings,
    );
  });
});

describe("frame size is bounded by the byte limit in force", () => {
  fuzz(
    "a frame whose UTF-8 size exceeds its limit is refused as too large, as text or bytes",
    () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 4096 }),
          fc.string({ unit: "binary", maxLength: 2048 }),
          (limit, filler) => {
            // Pad so the UTF-8 length is always limit + 1 or more.
            const used = new TextEncoder().encode(filler).length;
            const text = filler + "x".repeat(Math.max(0, limit - used) + 1);
            const asText = decodeFrame(text, limit);
            const asBytes = decodeFrame(new TextEncoder().encode(text), limit);
            for (const frame of [asText, asBytes]) {
              expect(frame.kind).toBe("invalid");
              if (frame.kind === "invalid") {
                expect(frame.error.code).toBe(ErrorCode.PayloadTooLarge);
              }
            }
          },
        ),
        settings,
      );
    },
  );

  fuzz(
    "a pre-auth frame over LIMITS.preAuthFrameBytes is refused although the post-auth limit accepts it",
    () => {
      const base = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"t":1}}';
      fc.assert(
        fc.property(
          fc.integer({
            min: LIMITS.preAuthFrameBytes + 1,
            max: LIMITS.preAuthFrameBytes + 2048,
          }),
          (size) => {
            // Leading spaces are valid JSON, so only the size decides the outcome.
            const text = " ".repeat(size - base.length) + base;
            const preAuth = decodeFrame(text, LIMITS.preAuthFrameBytes);
            expect(preAuth.kind).toBe("invalid");
            if (preAuth.kind === "invalid") {
              expect(preAuth.error.code).toBe(ErrorCode.PayloadTooLarge);
            }
            expect(decodeFrame(text).kind).toBe("request");
          },
        ),
        settings,
      );
    },
  );

  test("a frame one byte over LIMITS.frameBytes is refused before it is decoded", () => {
    const frame = decodeFrame(new Uint8Array(LIMITS.frameBytes + 1));
    expect(frame.kind).toBe("invalid");
    if (frame.kind === "invalid") {
      expect(frame.error.code).toBe(ErrorCode.PayloadTooLarge);
    }
  });
});

describe("method names are checked against the table they arrive at", () => {
  fuzz("an unknown method is refused by both NodeToHub and ClientToHub", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"node" | "client">("node", "client"),
        fc.oneof(
          fc.string({ unit: "binary", minLength: 1, maxLength: 80 }),
          // Near misses of real names, and the other table's names.
          fc
            .constantFrom(...ALL_METHODS)
            .chain((m) =>
              fc.oneof(
                fc.constant(`${m}x`),
                fc.constant(m.toUpperCase()),
                fc.constant(` ${m}`),
                fc.constant(m.slice(0, -1)),
              ),
            ),
        ),
        fc.constantFrom<"request" | "notification">("request", "notification"),
        (peer, method, kind) => {
          const table = TABLES[peer];
          fc.pre(!Object.hasOwn(table, method));
          const envelope: Record<string, unknown> = {
            jsonrpc: "2.0",
            method,
            params: {},
          };
          if (kind === "request") envelope.id = 1;
          const frame = decodeFrame(JSON.stringify(envelope));
          if (frame.kind === "invalid") {
            // Refused for its shape (an empty or over-long name), still a refusal.
            expectRefusal(frame.error);
            return;
          }
          expect(frame.kind).toBe(kind);
          const parsed = parseInbound(table, frame as Call);
          expect(parsed.ok).toBe(false);
          if (!parsed.ok) {
            expect(parsed.error.code).toBe(ErrorCode.MethodNotFound);
          }
        },
      ),
      settings,
    );
  });
});

describe("valid frames survive encode and decode", () => {
  fuzz(
    "a ping request survives encode then decode unchanged under any valid id",
    () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.string({ unit: "binary", minLength: 1, maxLength: 64 }),
            fc.nat({ max: Number.MAX_SAFE_INTEGER }),
          ),
          fc.option(fc.nat({ max: Number.MAX_SAFE_INTEGER }), {
            nil: undefined,
          }),
          fc.constantFrom<"node" | "client">("node", "client"),
          (id, t, peer) => {
            const table = TABLES[peer];
            const params = t === undefined ? {} : { t };
            const frame = decodeFrame(encodeRequest(table, "ping", id, params));
            expect(frame.kind).toBe("request");
            if (frame.kind !== "request") return;
            expect(parseInbound(table, frame)).toEqual({
              ok: true,
              msg: { kind: "request", id, method: "ping", params },
            });
          },
        ),
        settings,
      );
    },
  );

  test("a well-formed ping is decoded, so the refusals above are not vacuous", () => {
    const frame = decodeFrame('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    expect(frame.kind).toBe("request");
  });
});
