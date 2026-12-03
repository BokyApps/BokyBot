import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GUI_TYPE_CHARS } from "./def.ts";
import type { GuiRequest } from "./helper.ts";
import { callHelper, socketTransport } from "./helper.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/**
 * A throwaway helper that speaks the wire protocol the node expects, so the real
 * `socketTransport` (Bun.connect over a unix socket) is exercised, not a fake.
 */
function helper(
  onRequest: (req: GuiRequest, reply: (line: string) => void) => void,
): string {
  const dir = mkdtempSync(join(tmpdir(), "n20-helper-"));
  const path = join(dir, "gui.sock");
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket, data) {
        const line = new TextDecoder().decode(data);
        const req = JSON.parse(line.trim()) as GuiRequest;
        onRequest(req, (reply) => socket.write(`${reply}\n`));
      },
    },
  });
  cleanups.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

function call(
  endpoint: string,
  overrides: Partial<GuiRequest> = {},
  timeoutMs = 2000,
) {
  const req = {
    id: "req_0001",
    op: "mouse",
    action: "click",
    x: 1,
    y: 1,
    button: "left",
    ...overrides,
  } as GuiRequest;
  return callHelper(req, {
    endpoint,
    timeoutMs,
    signal: new AbortController().signal,
    transport: socketTransport,
  });
}

describe("N-20 helper transport", () => {
  test("a well-formed reply comes back parsed", async () => {
    const path = helper((req, reply) =>
      reply(JSON.stringify({ id: req.id, ok: true, x: 4, y: 5 })),
    );
    expect(await call(path)).toEqual({
      ok: true,
      reply: { kind: "mouse", x: 4, y: 5 },
    });
  });

  test("a reply that isn't JSON is a bad response, not a crash", async () => {
    const path = helper((_req, reply) => reply("HTTP/1.1 200 OK"));
    expect(await call(path)).toMatchObject({
      ok: false,
      error: { code: "gui_bad_response" },
    });
  });

  test("a second line means the helper didn't stop at one reply: refused", async () => {
    const path = helper((req, reply) => {
      reply(JSON.stringify({ id: req.id, ok: true, x: 1, y: 1 }));
      reply(JSON.stringify({ id: req.id, ok: true, x: 2, y: 2 }));
    });
    expect(await call(path)).toMatchObject({
      ok: false,
      error: { code: "gui_bad_response" },
    });
  });

  test("a silent helper times out instead of holding the call open", async () => {
    const path = helper(() => {});
    expect(await call(path, {}, 50)).toMatchObject({
      ok: false,
      error: { code: "gui_timeout" },
    });
  });

  test("a missing endpoint is reported as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "n20-helper-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    expect(await call(join(dir, "nope.sock"))).toMatchObject({
      ok: false,
      error: { code: "gui_unavailable" },
    });
  });

  test("a helper refusal for this request becomes its rule-only message", async () => {
    const path = helper((req, reply) =>
      reply(
        JSON.stringify({
          id: req.id,
          ok: false,
          error: { code: "out_of_bounds" },
        }),
      ),
    );
    expect(await call(path)).toMatchObject({
      ok: false,
      error: {
        code: "gui_refused",
        message: "gui: those coordinates are outside every display",
      },
    });
  });
});

describe("N-20 helper transport, large requests", () => {
  test("a typed text at its cap reaches the helper as one whole line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "n20-big-"));
    const path = join(dir, "gui.sock");
    let got = "";
    const server = Bun.listen({
      unix: path,
      socket: {
        data(socket, data) {
          got += new TextDecoder().decode(data);
          const end = got.indexOf("\n");
          if (end < 0) return;
          const req = JSON.parse(got.slice(0, end)) as GuiRequest;
          socket.write(`${JSON.stringify({ id: req.id, ok: true })}\n`);
        },
      },
    });
    cleanups.push(() => {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });
    // Control characters escape to six bytes each in JSON: ~200 KB on the wire.
    const text = "\u0001".repeat(MAX_GUI_TYPE_CHARS);
    const out = await call(
      path,
      { op: "keyboard", action: "type", text } as Partial<GuiRequest>,
      5000,
    );
    expect(out).toEqual({ ok: true, reply: { kind: "keyboard" } });
    const sent = JSON.parse(got.slice(0, got.indexOf("\n"))) as {
      text: string;
    };
    expect(sent.text).toBe(text);
  });
});
