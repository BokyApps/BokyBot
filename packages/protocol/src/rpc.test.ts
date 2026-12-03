import { describe, expect, test } from "bun:test";
import {
  ClientToHub,
  checkJsonShape,
  decodeFrame,
  ErrorCode,
  encodeError,
  encodeRequest,
  encodeResult,
  LIMITS,
  NodeToHub,
  parseInbound,
  parseResult,
  RpcError,
} from "./index.ts";

const frame = (v: unknown) => JSON.stringify(v);

function expectInvalid2(d: ReturnType<typeof decodeFrame>, code: number) {
  expect(d.kind === "invalid" && d.error.code).toBe(code);
}

function expectInvalid(raw: string | Uint8Array, code: number) {
  const d = decodeFrame(raw);
  expect(d.kind).toBe("invalid");
  if (d.kind === "invalid") expect(d.error.code).toBe(code);
  return d;
}

describe("decodeFrame", () => {
  test("classifies the four message kinds", () => {
    expect(
      decodeFrame(frame({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }))
        .kind,
    ).toBe("request");
    expect(decodeFrame(frame({ jsonrpc: "2.0", method: "ping" })).kind).toBe(
      "notification",
    );
    expect(
      decodeFrame(frame({ jsonrpc: "2.0", id: "a", result: null })).kind,
    ).toBe("result");
    expect(
      decodeFrame(
        frame({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "x" },
        }),
      ).kind,
    ).toBe("error");
  });

  test("accepts binary frames that are valid UTF-8", () => {
    const bytes = new TextEncoder().encode(
      frame({ jsonrpc: "2.0", id: 1, method: "ping" }),
    );
    expect(decodeFrame(bytes).kind).toBe("request");
  });

  test("rejects invalid UTF-8", () => {
    expectInvalid(new Uint8Array([0x7b, 0xff, 0x7d]), ErrorCode.ParseError);
  });
  test("rejects non-JSON", () => {
    expectInvalid("{nope", ErrorCode.ParseError);
  });
  test("rejects batches", () => {
    expectInvalid("[]", ErrorCode.InvalidRequest);
  });
  test("rejects scalars", () => {
    expectInvalid("42", ErrorCode.InvalidRequest);
  });
  test("rejects the wrong jsonrpc version", () => {
    expectInvalid(
      frame({ jsonrpc: "1.0", id: 1, method: "ping" }),
      ErrorCode.InvalidRequest,
    );
  });
  test("rejects null and fractional ids on requests", () => {
    expectInvalid(
      frame({ jsonrpc: "2.0", id: null, method: "ping" }),
      ErrorCode.InvalidRequest,
    );
    expectInvalid(
      frame({ jsonrpc: "2.0", id: 1.5, method: "ping" }),
      ErrorCode.InvalidRequest,
    );
  });
  test("rejects a response with both result and error", () => {
    expectInvalid(
      frame({
        jsonrpc: "2.0",
        id: 1,
        result: 1,
        error: { code: 1, message: "x" },
      }),
      ErrorCode.InvalidRequest,
    );
  });
  test("keeps the id of a rejected request so it can be answered", () => {
    const d = expectInvalid(
      frame({ jsonrpc: "2.0", id: 7, method: 5 }),
      ErrorCode.InvalidRequest,
    );
    expect(d.kind === "invalid" && d.id).toBe(7);
  });

  test("rejects frames over the size limit before parsing", () => {
    const big = frame({
      jsonrpc: "2.0",
      method: "x",
      params: { s: "a".repeat(LIMITS.frameBytes) },
    });
    expectInvalid(big, ErrorCode.PayloadTooLarge);
    expectInvalid(new TextEncoder().encode(big), ErrorCode.PayloadTooLarge);
  });

  test("applies the smaller pre-auth limit when asked", () => {
    const raw = frame({
      jsonrpc: "2.0",
      id: 1,
      method: "client.auth",
      params: { token: "a".repeat(20_000) },
    });
    expect(decodeFrame(raw).kind).toBe("request");
    expectInvalid2(
      decodeFrame(raw, LIMITS.preAuthFrameBytes),
      ErrorCode.PayloadTooLarge,
    );
  });

  test("counts UTF-8 bytes, not characters", () => {
    // ~0.8M chars, but 3 bytes each: over the limit.
    const s = "€".repeat(Math.ceil(LIMITS.frameBytes / 2.5));
    expect(s.length).toBeLessThan(LIMITS.frameBytes);
    expectInvalid(
      frame({ jsonrpc: "2.0", method: "x", params: { s } }),
      ErrorCode.PayloadTooLarge,
    );
  });

  test("rejects deep nesting without overflowing the stack", () => {
    const deep = `{"jsonrpc":"2.0","method":"x","params":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    expectInvalid(deep, ErrorCode.InvalidRequest);
  });

  test("rejects __proto__ keys anywhere", () => {
    const raw =
      '{"jsonrpc":"2.0","id":1,"method":"chat.send","params":{"a":[{"__proto__":{"admin":true}}]}}';
    expectInvalid(raw, ErrorCode.InvalidRequest);
  });

  test("checkJsonShape allows exactly the depth limit", () => {
    let v: unknown = 1;
    for (let i = 0; i < LIMITS.jsonDepth; i++) v = [v];
    expect(checkJsonShape(v)).toBeNull();
    expect(checkJsonShape([v])).not.toBeNull();
  });
});

describe("parseInbound", () => {
  const decode = (v: unknown) => {
    const d = decodeFrame(frame(v));
    if (d.kind !== "request" && d.kind !== "notification")
      throw new Error(`got ${d.kind}`);
    return d;
  };

  test("narrows params by method", () => {
    const r = parseInbound(
      ClientToHub,
      decode({
        jsonrpc: "2.0",
        id: 1,
        method: "run.cancel",
        params: { runId: "run_abcdefgh" },
      }),
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.msg.method === "run.cancel")
      expect(r.msg.params.runId).toBe("run_abcdefgh" as never);
  });

  test("applies defaults", () => {
    const r = parseInbound(
      ClientToHub,
      decode({
        jsonrpc: "2.0",
        id: 1,
        method: "approval.respond",
        params: {
          approvalId: "apr_abcdefgh",
          decision: "approve",
          argsHash: `sha256:${"0".repeat(64)}`,
        },
      }),
    );
    expect(
      r.ok && r.msg.method === "approval.respond" && r.msg.params.scope,
    ).toBe("once");
  });

  test("rejects unknown methods, including prototype names", () => {
    for (const method of [
      "nope",
      "toString",
      "constructor",
      "__proto__",
      "hasOwnProperty",
    ]) {
      const r = parseInbound(
        ClientToHub,
        decode({ jsonrpc: "2.0", id: 1, method }),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(ErrorCode.MethodNotFound);
    }
  });

  test("rejects a method from the other direction", () => {
    // A client can't send node methods, and a node can't push client events.
    const r1 = parseInbound(
      ClientToHub,
      decode({ jsonrpc: "2.0", id: 1, method: "tool.result", params: {} }),
    );
    expect(!r1.ok && r1.error.code).toBe(ErrorCode.MethodNotFound);
    const r2 = parseInbound(
      NodeToHub,
      decode({ jsonrpc: "2.0", method: "event", params: {} }),
    );
    expect(!r2.ok && r2.error.code).toBe(ErrorCode.MethodNotFound);
  });

  test("rejects a request sent as a notification and vice versa", () => {
    const r1 = parseInbound(
      ClientToHub,
      decode({ jsonrpc: "2.0", method: "chat.send", params: {} }),
    );
    expect(!r1.ok && r1.error.code).toBe(ErrorCode.InvalidRequest);
    const r2 = parseInbound(
      NodeToHub,
      decode({ jsonrpc: "2.0", id: 1, method: "tool.progress", params: {} }),
    );
    expect(!r2.ok && r2.error.code).toBe(ErrorCode.InvalidRequest);
  });

  test("invalid params report paths but never echo input values", () => {
    const secret = "sk-live-SECRET-should-not-echo";
    const r = parseInbound(
      ClientToHub,
      decode({
        jsonrpc: "2.0",
        id: 1,
        method: "client.auth",
        params: { method: "password", token: secret },
      }),
    );
    expect(!r.ok && r.error.code).toBe(ErrorCode.InvalidParams);
    expect(JSON.stringify(!r.ok && r.error.toBody())).not.toContain(secret);
  });
});

describe("encoding", () => {
  test("request → decode → parseInbound round-trips", () => {
    const raw = encodeRequest(ClientToHub, "client.subscribe", 3, {
      cursor: 41,
    });
    const d = decodeFrame(raw);
    if (d.kind !== "request") throw new Error(d.kind);
    const r = parseInbound(ClientToHub, d);
    expect(r.ok && r.msg).toEqual({
      kind: "request",
      id: 3,
      method: "client.subscribe",
      params: { cursor: 41 },
    });
  });

  test("result → decode → parseResult round-trips", () => {
    const raw = encodeResult(ClientToHub, "client.subscribe", 3, {
      headSeq: 99,
    });
    const d = decodeFrame(raw);
    if (d.kind !== "result") throw new Error(d.kind);
    expect(parseResult(ClientToHub, "client.subscribe", d.result)).toEqual({
      ok: true,
      result: { headSeq: 99 },
    });
    expect(
      parseResult(ClientToHub, "client.subscribe", { headSeq: -1 }).ok,
    ).toBe(false);
  });

  test("error responses round-trip", () => {
    const raw = encodeError(5, new RpcError(ErrorCode.Forbidden, "no"));
    expect(decodeFrame(raw)).toEqual({
      kind: "error",
      id: 5,
      error: { code: ErrorCode.Forbidden, message: "no" },
    });
  });

  test("senders can't emit invalid params", () => {
    expect(() =>
      encodeRequest(ClientToHub, "client.subscribe", 1, { cursor: -1 }),
    ).toThrow();
  });

  test("senders can't emit oversized frames", () => {
    const huge = { code: 1, message: "x", data: "x".repeat(LIMITS.frameBytes) };
    expect(() => encodeError(1, huge)).toThrow(RpcError);
  });

  test("unknown fields are stripped before sending", () => {
    const params = { cursor: 1, admin: true } as unknown as { cursor: number };
    expect(
      JSON.parse(encodeRequest(ClientToHub, "client.subscribe", 1, params))
        .params,
    ).toEqual({ cursor: 1 });
  });
});
