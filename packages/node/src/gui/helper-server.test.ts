import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_LISTED } from "./def.ts";
import { callHelper, type GuiRequest, socketTransport } from "./helper.ts";
import {
  type BackendScreenshot,
  type GuiBackend,
  GuiBackendError,
} from "./helper-backend.ts";
import { startHelperServer } from "./helper-server.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);

/** A backend that answers whatever the test tells it to. */
function backend(over: Partial<GuiBackend> = {}): GuiBackend {
  return {
    async screenshot(): Promise<BackendScreenshot> {
      return { png: PNG, width: 1280, height: 800, display: "x11-0" };
    },
    async mouse() {
      return { x: 10, y: 20 };
    },
    async keyboard() {},
    async windows() {
      return { displays: [], windows: [] };
    },
    ...over,
  };
}

/** A helper listening on a socket only this user may open, as the real one is. */
function helper(over: Partial<GuiBackend> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "n20-helper-"));
  const path = join(dir, "gui.sock");
  const server = startHelperServer({ endpoint: path, backend: backend(over) });
  chmodSync(path, 0o600);
  cleanups.push(() => {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

function call(endpoint: string, req: Partial<GuiRequest> & { op: string }) {
  return callHelper({ id: "req_0001", ...req } as GuiRequest, {
    endpoint,
    timeoutMs: 5000,
    signal: new AbortController().signal,
    transport: socketTransport,
  });
}

describe("N-20 the helper's answers", () => {
  test("a screenshot comes back as a PNG the node can keep", async () => {
    const path = helper();
    const answer = await call(path, { op: "screenshot" });
    expect(answer).toMatchObject({
      ok: true,
      reply: {
        kind: "screenshot",
        shot: { width: 1280, height: 800, display: "x11-0" },
      },
    });
  });

  test("a mouse answer says where the pointer is", async () => {
    const path = helper();
    const answer = await call(path, {
      op: "mouse",
      action: "click",
      x: 1,
      y: 2,
      button: "left",
    });
    expect(answer).toEqual({
      ok: true,
      reply: { kind: "mouse", x: 10, y: 20 },
    });
  });

  test("a keyboard answer is an acknowledgement", async () => {
    const path = helper();
    const answer = await call(path, {
      op: "keyboard",
      action: "type",
      text: "hello",
    });
    expect(answer).toEqual({ ok: true, reply: { kind: "keyboard" } });
  });

  test("the window list is the desktop's own, cut to the node's cap", async () => {
    const windows = Array.from({ length: MAX_LISTED + 5 }, (_, i) => ({
      id: `w${i}`,
      title: "t",
      app: "a",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    }));
    const path = helper({
      async windows() {
        return { displays: [], windows };
      },
    });
    const answer = await call(path, { op: "windows" });
    expect(answer).toMatchObject({ ok: true, reply: { kind: "windows" } });
    if (answer.ok) {
      expect(
        answer.reply.kind === "windows" && answer.reply.windows.length,
      ).toBe(MAX_LISTED);
    }
  });

  test("a desktop that cannot do it answers with the node's own refusal", async () => {
    const path = helper({
      async screenshot() {
        throw new GuiBackendError("no_backend", "no import");
      },
    });
    const answer = await call(path, { op: "screenshot" });
    expect(answer).toMatchObject({
      ok: false,
      error: {
        code: "gui_refused",
        message: "gui: this desktop session has no screen the helper can reach",
      },
    });
  });

  test("a request the helper does not understand is refused, not answered", async () => {
    const path = helper();
    const answer = await call(path, {
      op: "screenshot",
      // A display name the schema does not allow: the helper answers a refusal.
      display: "a display with spaces",
    });
    expect(answer).toMatchObject({ ok: false });
  });
});
