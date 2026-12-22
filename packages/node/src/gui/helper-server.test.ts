import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePngRgba } from "../a11y/index.ts";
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

  test("multi-megabyte screenshot replies flush cleanly over the UNIX socket without truncation", async () => {
    // 1.5 MiB raw PNG -> ~2 MiB base64 JSON reply, far larger than Linux's ~212 KiB
    // UNIX socket kernel buffer; verifies backpressure-safe drain writing end-to-end.
    const bigPng = new Uint8Array(1_500_000);
    bigPng.set(PNG, 0);
    for (let i = PNG.length; i < bigPng.length; i++) {
      bigPng[i] = (i * 31) & 0xff;
    }
    const path = helper({
      async screenshot() {
        return { png: bigPng, width: 1734, height: 1084, display: "eDP-1" };
      },
    });
    const answer = await call(path, { op: "screenshot" });
    expect(answer.ok).toBe(true);
    if (answer.ok && answer.reply.kind === "screenshot") {
      expect(answer.reply.shot.width).toBe(1734);
      expect(answer.reply.shot.height).toBe(1084);
      expect(answer.reply.shot.bytes.byteLength).toBe(bigPng.byteLength);
      expect(answer.reply.shot.bytes[bigPng.length - 1]).toBe(
        bigPng[bigPng.length - 1],
      );
    }
  });

  test("enforces SEC-40 windowIsProtected directly inside helper-server on screenshot, wait_screen, and preview_frame", async () => {
    let protectedVisible = true;
    const solid = (v: number) =>
      encodePngRgba(16, 16, new Uint8Array(16 * 16 * 4).fill(v), {
        level: 1,
        rgb: true,
      });
    let frameVal = 40;
    const path = helper({
      async screenshot() {
        return {
          png: solid(frameVal),
          width: 16,
          height: 16,
          display: "x11-0",
        };
      },
      async windows() {
        return {
          displays: [],
          windows: protectedVisible
            ? [
                {
                  id: "w1",
                  app: "Bitwarden",
                  title: "Vault",
                  x: 0,
                  y: 0,
                  width: 500,
                  height: 400,
                  focused: true,
                },
              ]
            : [],
        };
      },
    });

    // Protected window blocks direct screenshot inside helper
    const denied = await call(path, { op: "screenshot" });
    expect(denied).toMatchObject({
      ok: false,
      error: { code: "gui_protected_app" },
    });

    // preview_frame returns pixel-free paused_protected
    const paused = await call(path, { op: "preview_frame" });
    expect(paused).toMatchObject({
      ok: true,
      reply: { kind: "preview_frame", status: "paused_protected" },
    });

    // Unprotect -> preview_frame emits frame, wait_screen detects change
    protectedVisible = false;
    const live = await call(path, { op: "preview_frame", maxWidth: 320 });
    expect(live).toMatchObject({
      ok: true,
      reply: { kind: "preview_frame", status: "frame", width: 16, height: 16 },
    });

    frameVal = 230;
    const waited = await call(path, {
      op: "wait_screen",
      mode: "change",
      timeoutMs: 500,
      pollMs: 40,
    });
    expect(waited).toMatchObject({
      ok: true,
      reply: { kind: "wait_screen", changed: true },
    });

    // Panic trips override -> preview_frame returns stopped_override
    await call(path, { op: "panic" });
    const stopped = await call(path, { op: "preview_frame" });
    expect(stopped).toMatchObject({
      ok: true,
      reply: { kind: "preview_frame", status: "stopped_override" },
    });
  });

  test("focus_window enforces SEC-40 in helper-server, blocks protected target/revealed window, and purges cached frames", async () => {
    const focusCalls: string[] = [];
    let revealVaultAfterFocus = false;
    let focusedSafe = false;
    const solid = (v: number) =>
      encodePngRgba(16, 16, new Uint8Array(16 * 16 * 4).fill(v), {
        level: 1,
        rgb: true,
      });

    const path = helper({
      async screenshot() {
        return { png: solid(120), width: 16, height: 16, display: "x11-0" };
      },
      async windows() {
        const wins = [
          {
            id: "w_safe",
            app: "Firefox",
            title: "Docs",
            x: 0,
            y: 0,
            width: 800,
            height: 600,
            focused: focusedSafe,
            minimized: !focusedSafe,
          },
          {
            id: "w_vault",
            app: "1Password",
            title: "Secret Vault",
            x: 100,
            y: 100,
            width: 400,
            height: 300,
            minimized: !revealVaultAfterFocus,
          },
        ];
        return { displays: [], windows: wins };
      },
      async focusWindow(windowId) {
        focusCalls.push(windowId);
        focusedSafe = true;
        return {
          id: windowId,
          app: "Firefox",
          title: "Docs",
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          focused: true,
          minimized: false,
        };
      },
    });

    // Protected target refused BEFORE backend.focusWindow is ever called!
    const deniedTarget = await call(path, {
      op: "focus_window",
      window: "w_vault",
    });
    expect(deniedTarget).toMatchObject({
      ok: false,
      error: { code: "gui_protected_app" },
    });
    expect(focusCalls).toEqual([]);

    // Safe target succeeds.
    const okFocus = await call(path, {
      op: "focus_window",
      window: "w_safe",
    });
    expect(okFocus).toMatchObject({
      ok: true,
      reply: {
        kind: "focus_window",
        window: { id: "w_safe", app: "Firefox", focused: true },
      },
    });
    expect(focusCalls).toEqual(["w_safe"]);

    // If focusing reveals a protected window, helper-server fails closed!
    revealVaultAfterFocus = true;
    const revealed = await call(path, {
      op: "focus_window",
      window: "w_safe",
    });
    expect(revealed).toMatchObject({
      ok: false,
      error: { code: "gui_protected_app" },
    });

    // Panic active blocks focus_window before calling backend!
    revealVaultAfterFocus = false;
    await call(path, { op: "panic" });
    focusCalls.length = 0;
    const panicked = await call(path, {
      op: "focus_window",
      window: "w_safe",
    });
    expect(panicked).toMatchObject({
      ok: false,
      error: { code: "kill_switch" },
    });
    expect(focusCalls).toEqual([]);
  });
});

describe("gui_batch over the socket", () => {
  test("a batch round-trips: the helper's reply parses on the node, counts only", async () => {
    const strokes: number[] = [];
    const path = helper({
      async windows() {
        return {
          displays: [
            { id: "d1", name: "D", width: 1920, height: 1080, primary: true },
          ],
          windows: [
            {
              id: "w1",
              title: "Notes",
              app: "gedit",
              x: 0,
              y: 0,
              width: 1920,
              height: 1080,
              focused: true,
            },
          ],
        };
      },
      async stroke(req, hooks) {
        try {
          for (const [i, p] of req.points.entries()) {
            await hooks?.beforePoint?.(p.x, p.y, i, async () => ({
              displays: [],
              windows: [],
            }));
            hooks?.afterPoint?.(p.x, p.y, i);
          }
        } finally {
          strokes.push(req.points.length);
        }
        return req.points.at(-1) ?? { x: 0, y: 0 };
      },
    });
    const answer = await call(path, {
      op: "batch",
      steps: [
        { do: "click", x: 5, y: 5 },
        { do: "type", text: "pa55word" },
        {
          do: "stroke",
          points: [
            [1, 1],
            [2, 2],
            [3, 3],
          ],
        },
      ],
      pace: "fast",
    } as Partial<GuiRequest> & { op: string });
    expect(answer).toMatchObject({
      ok: true,
      reply: {
        kind: "batch",
        total: 3,
        completed: 3,
        counts: { clicks: 1, typedChars: 8, strokes: 1, strokePoints: 3 },
      },
    });
    expect(JSON.stringify(answer)).not.toContain("pa55word");
    expect(strokes).toEqual([3]);
  });

  test("a batch with mouse_down steps or over-cap sleep is refused by the helper itself", async () => {
    const path = helper();
    for (const steps of [
      [{ do: "mouse_down", x: 1, y: 1 }],
      [{ do: "sleep", ms: 10_001 }],
    ]) {
      const answer = await call(path, {
        op: "batch",
        steps,
      } as unknown as Partial<GuiRequest> & { op: string });
      expect(answer).toMatchObject({ ok: false });
    }
  });

  test("arrange_window refuses a protected target before the backend is asked", async () => {
    const asked: string[] = [];
    const path = helper({
      async windows() {
        return {
          displays: [],
          windows: [
            {
              id: "w9",
              title: "Vault",
              app: "keepassxc",
              x: 0,
              y: 0,
              width: 10,
              height: 10,
            },
          ],
        };
      },
      async arrangeWindow(id) {
        asked.push(id);
        throw new Error("must not be reached");
      },
    });
    const answer = await call(path, {
      op: "arrange_window",
      window: "w9",
      state: "maximize",
    } as Partial<GuiRequest> & { op: string });
    expect(answer).toMatchObject({
      ok: false,
      error: { code: "gui_protected_app" },
    });
    expect(asked).toEqual([]);
  });
});
