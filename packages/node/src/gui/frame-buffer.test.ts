import { describe, expect, test } from "bun:test";
import { encodePngRgba } from "../a11y/index.ts";
import { FrameBufferManager, MAX_BUFFERED_FRAMES } from "./frame-buffer.ts";
import type { GuiWindow } from "./helper.ts";
import { type GuiBackend, GuiBackendError } from "./helper-backend.ts";
import { OverrideMonitor } from "./override.ts";

function solidPng(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = 255;
  }
  return encodePngRgba(width, height, rgba, { level: 1, rgb: true });
}

function makeSafeWindow(): GuiWindow {
  return {
    id: "w1",
    app: "Terminal",
    title: "bash",
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    focused: true,
  };
}

function makeProtectedWindow(): GuiWindow {
  return {
    id: "w2",
    app: "1Password",
    title: "My Secret Vault",
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    focused: true,
  };
}

describe("FrameBufferManager SEC-40 fail-closed gate & rolling buffer", () => {
  test("bounds rolling buffer to 4 frames and purges/zeroes pixels on override trip", async () => {
    const override = new OverrideMonitor();
    const backend: GuiBackend = {
      async screenshot() {
        return { png: solidPng(32, 32, 40, 80, 120), width: 32, height: 32 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [makeSafeWindow()] };
      },
    };
    const mgr = new FrameBufferManager({ backend, override });
    override.addTripListener(() => mgr.purge());

    for (let i = 0; i < 6; i += 1) {
      await mgr.captureGuarded();
    }
    expect(mgr.buffer.size).toBe(MAX_BUFFERED_FRAMES);
    const cached = mgr.buffer.latest();
    expect(cached).toBeDefined();
    const cachedPngRef = cached?.png;

    // Panic trip immediately purges and zeroes retained PNG bytes.
    override.panic();
    expect(mgr.buffer.size).toBe(0);
    expect(cachedPngRef?.every((b) => b === 0)).toBe(true);
    await expect(mgr.captureGuarded()).rejects.toMatchObject({
      code: "kill_switch",
    });
  });

  test("blocks pre-capture when a protected window is visible and never reads pixels", async () => {
    let screenshotCalls = 0;
    const override = new OverrideMonitor();
    const backend: GuiBackend = {
      async screenshot() {
        screenshotCalls += 1;
        return { png: solidPng(16, 16, 255, 0, 0), width: 16, height: 16 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [makeProtectedWindow()] };
      },
    };
    const mgr = new FrameBufferManager({ backend, override });
    await expect(mgr.captureGuarded()).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(screenshotCalls).toBe(0);
  });

  test("post-capture TOCTOU guard zeroes raw pixels and clears buffer if a protected app appears mid-frame", async () => {
    const override = new OverrideMonitor();
    let windowCalls = 0;
    let rawPng: Uint8Array | undefined;

    const backend: GuiBackend = {
      async screenshot() {
        rawPng = solidPng(16, 16, 200, 100, 50);
        return { png: rawPng, width: 16, height: 16 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        windowCalls += 1;
        // Pre-capture check (#1) sees safe Terminal; post-capture check (#2) sees 1Password!
        return {
          displays: [],
          windows:
            windowCalls === 1 ? [makeSafeWindow()] : [makeProtectedWindow()],
        };
      },
    };
    const mgr = new FrameBufferManager({ backend, override });
    await expect(mgr.captureGuarded()).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(windowCalls).toBe(2);
    expect(rawPng?.every((b) => b === 0)).toBe(true);
    expect(mgr.buffer.size).toBe(0);
  });

  test("fails closed when backend.windows() throws", async () => {
    const override = new OverrideMonitor();
    const backend: GuiBackend = {
      async screenshot() {
        throw new Error("must not capture when windows() fails");
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        throw new GuiBackendError("no_window_list", "missing");
      },
    };
    const mgr = new FrameBufferManager({ backend, override });
    await expect(mgr.captureGuarded()).rejects.toMatchObject({
      code: "no_window_list",
    });
    const preview = await mgr.previewFrame();
    expect(preview.status).toBe("paused_protected");
  });
});

describe("FrameBufferManager waitScreen & previewFrame", () => {
  test("waitScreen(mode='change') detects visual change on luma digest", async () => {
    let now = 1_000;
    let frameIndex = 0;
    const frames = [
      solidPng(32, 32, 10, 10, 10),
      solidPng(32, 32, 10, 10, 10),
      solidPng(32, 32, 240, 240, 240),
    ];
    const backend: GuiBackend = {
      async screenshot() {
        const png =
          frames[Math.min(frameIndex++, frames.length - 1)] ??
          solidPng(32, 32, 0, 0, 0);
        return { png: png.slice(), width: 32, height: 32 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [makeSafeWindow()] };
      },
    };
    const mgr = new FrameBufferManager({
      backend,
      override: new OverrideMonitor({ now: () => now }),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const res = await mgr.waitScreen({
      mode: "change",
      timeoutMs: 2_000,
      pollMs: 50,
    });
    expect(res.changed).toBe(true);
    expect(res.diffPct).toBeGreaterThan(50);
  });

  test("waitScreen(mode='settle') waits for screen to stabilize after transition", async () => {
    let now = 1_000;
    let frameIndex = 0;
    const frames = [
      solidPng(32, 32, 0, 0, 0), // baseline
      solidPng(32, 32, 120, 120, 120), // animating
      solidPng(32, 32, 240, 240, 240), // final state
      solidPng(32, 32, 240, 240, 240), // stable
      solidPng(32, 32, 240, 240, 240), // stable
      solidPng(32, 32, 240, 240, 240), // stable
    ];
    const backend: GuiBackend = {
      async screenshot() {
        const png =
          frames[Math.min(frameIndex++, frames.length - 1)] ??
          solidPng(32, 32, 0, 0, 0);
        return { png: png.slice(), width: 32, height: 32 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [makeSafeWindow()] };
      },
    };
    const mgr = new FrameBufferManager({
      backend,
      override: new OverrideMonitor({ now: () => now }),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const res = await mgr.waitScreen({
      mode: "settle",
      timeoutMs: 2_000,
      pollMs: 50,
      settleMs: 120,
    });
    expect(res.settled).toBe(true);
    expect(res.changed).toBe(true);
  });

  test("previewFrame suppresses static frames, pauses on protected app, and stops on override", async () => {
    const override = new OverrideMonitor();
    let protectedVisible = false;
    let color = 80;
    const backend: GuiBackend = {
      async screenshot() {
        return {
          png: solidPng(400, 300, color, color, color),
          width: 400,
          height: 300,
        };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return {
          displays: [],
          windows: protectedVisible
            ? [makeProtectedWindow()]
            : [makeSafeWindow()],
        };
      },
    };
    const mgr = new FrameBufferManager({ backend, override });

    const p1 = await mgr.previewFrame({ maxWidth: 320 });
    expect(p1.status).toBe("frame");
    if (p1.status === "frame") {
      expect(p1.width).toBe(320);
      expect(p1.height).toBe(240);
    }

    // Identical screen -> unchanged (0 WS frames sent)
    const p2 = await mgr.previewFrame({ sinceSeq: p1.seq, maxWidth: 320 });
    expect(p2.status).toBe("unchanged");

    // Screen changes -> emits frame
    color = 220;
    const p3 = await mgr.previewFrame({ sinceSeq: p2.seq, maxWidth: 320 });
    expect(p3.status).toBe("frame");

    // Protected app appears -> pixel-free paused_protected
    protectedVisible = true;
    const p4 = await mgr.previewFrame({ sinceSeq: p3.seq, maxWidth: 320 });
    expect(p4.status).toBe("paused_protected");
    expect("png" in p4).toBe(false);

    // Override panic -> pixel-free stopped_override
    protectedVisible = false;
    override.panic();
    const p5 = await mgr.previewFrame({ sinceSeq: p4.seq, maxWidth: 320 });
    expect(p5.status).toBe("stopped_override");
    expect("png" in p5).toBe(false);
  });

  test("rejects and zeroes frame when visible window list changes mid-capture (short-lived popup TOCTOU)", async () => {
    const override = new OverrideMonitor();
    let calls = 0;
    let capturedPng: Uint8Array | undefined;
    const secondWindow: GuiWindow = {
      id: "w3",
      app: "Browser",
      title: "Popup",
      x: 10,
      y: 10,
      width: 400,
      height: 300,
      focused: true,
    };
    const backend: GuiBackend = {
      async screenshot() {
        capturedPng = solidPng(16, 16, 80, 90, 100);
        return { png: capturedPng, width: 16, height: 16 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        calls += 1;
        return {
          displays: [],
          windows:
            calls % 2 === 1
              ? [makeSafeWindow()]
              : [makeSafeWindow(), secondWindow],
        };
      },
    };

    const mgr = new FrameBufferManager({ backend, override });
    await expect(mgr.captureGuarded()).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(capturedPng?.every((b) => b === 0)).toBe(true);
    expect(mgr.buffer.size).toBe(0);

    // previewFrame translates mid-capture window change to pixel-free paused_protected.
    const prev = await mgr.previewFrame();
    expect(prev.status).toBe("paused_protected");
    expect("png" in prev).toBe(false);
  });

  test("expires and zeroes buffered frames after TTL and aborts waitScreen on AbortSignal", async () => {
    let now = 10_000;
    let shots = 0;
    const override = new OverrideMonitor({ now: () => now });
    const backend: GuiBackend = {
      async screenshot() {
        shots += 1;
        return { png: solidPng(16, 16, 50, 50, 50), width: 16, height: 16 };
      },
      async mouse() {
        return { x: 0, y: 0 };
      },
      async keyboard() {},
      async windows() {
        return { displays: [], windows: [makeSafeWindow()] };
      },
    };

    const mgr = new FrameBufferManager({
      backend,
      override,
      now: () => now,
      frameTtlMs: 5_000,
    });
    await mgr.captureGuarded();
    const bufferedRef = mgr.buffer.latest()?.png;
    expect(mgr.buffer.size).toBe(1);

    // Advance clock past TTL -> frame is zeroed and evicted.
    now += 6_000;
    expect(mgr.buffer.latest()).toBeUndefined();
    expect(mgr.buffer.size).toBe(0);
    expect(bufferedRef?.every((b) => b === 0)).toBe(true);

    // waitScreen aborts immediately when signal fires without continuing to poll.
    const abort = new AbortController();
    const shotsBefore = shots;
    const waitPromise = mgr.waitScreen({
      mode: "change",
      timeoutMs: 10_000,
      pollMs: 200,
      signal: abort.signal,
    });
    await Bun.sleep(20);
    abort.abort();
    await expect(waitPromise).rejects.toMatchObject({ code: "unsupported" });
    const shotsAfterAbort = shots;
    await Bun.sleep(80);
    expect(shots).toBe(shotsAfterAbort);
    expect(shotsAfterAbort - shotsBefore).toBeLessThanOrEqual(2);
  });
});
