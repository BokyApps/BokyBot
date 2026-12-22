import { describe, expect, test } from "bun:test";
import { DarwinBackend } from "./darwin-backend.ts";
import {
  cgImageBytesToRgba,
  DARWIN_FLAG_COMMAND,
  DARWIN_FLAG_CONTROL,
  DARWIN_KEYCODES,
  type DarwinMouseEventKind,
  type DarwinNativeApi,
  type DarwinRawDisplay,
  type DarwinRawWindow,
  shouldIncludeDarwinWindow,
} from "./darwin-native.ts";
import { FrameBufferManager } from "./frame-buffer.ts";
import { runBatch } from "./helper-batch.ts";
import { OverrideMonitor } from "./override.ts";

function makeFakeDarwinApi(initial?: {
  trusted?: boolean;
  screenCapture?: boolean;
  displays?: DarwinRawDisplay[];
  windows?: DarwinRawWindow[];
  captureScale?: number;
}) {
  let trusted = initial?.trusted ?? true;
  let screenCapture = initial?.screenCapture ?? true;
  const captureScale = initial?.captureScale ?? 2; // Default 2x Retina.
  let cursor = { x: 100, y: 100 };
  let escapeDown = false;
  let closed = false;

  const mouseLog: Array<{
    kind: DarwinMouseEventKind;
    x: number;
    y: number;
    clickState?: number;
  }> = [];
  const scrollLog: Array<{ dy: number; dx: number }> = [];
  const keyLog: Array<{ code: number; down: boolean; flags: bigint }> = [];
  const typedLog: string[] = [];
  const frameLog: Array<{
    pid: number;
    x: number;
    y: number;
    w: number;
    h: number;
  }> = [];
  const fullScreenLog: Array<{ pid: number; fs: boolean }> = [];

  const displays: DarwinRawDisplay[] = initial?.displays ?? [
    {
      displayId: 1,
      id: "display-1",
      name: "Display 1 (primary)",
      x: 0,
      y: 0,
      width: 640,
      height: 400,
      visibleX: 0,
      visibleY: 25,
      visibleWidth: 640,
      visibleHeight: 375,
      primary: true,
      scale: captureScale,
      index: 1,
    },
  ];
  let windows: DarwinRawWindow[] = initial?.windows ?? [
    {
      windowNumber: 42,
      id: "cg-42",
      pid: 500,
      app: "Krita",
      title: "Canvas",
      x: 40,
      y: 45,
      width: 500,
      height: 300,
      focused: true,
      minimized: false,
      fullscreen: false,
    },
  ];

  const api: DarwinNativeApi = {
    isAccessibilityTrusted: () => trusted,
    hasScreenCapturePermission: () => screenCapture,
    listDisplays: async () => displays,
    listWindows: () => windows,
    async captureDisplay(display) {
      const physW = Math.round(display.width * captureScale);
      const physH = Math.round(display.height * captureScale);
      const rgba = new Uint8Array(physW * physH * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 90;
        rgba[i + 1] = 140;
        rgba[i + 2] = 210;
        rgba[i + 3] = 255;
      }
      return { rgba, width: physW, height: physH };
    },
    getCursorPos: async () => ({ ...cursor }),
    postMouseEvent(kind, x, y, clickState) {
      mouseLog.push({
        kind,
        x,
        y,
        ...(clickState !== undefined ? { clickState } : {}),
      });
      cursor = { x: Math.round(x), y: Math.round(y) };
    },
    postScrollEvent(dy, dx) {
      scrollLog.push({ dy, dx });
    },
    postKeyEvent(code, down, flags) {
      keyLog.push({ code, down, flags });
    },
    postUnicodeText(text) {
      typedLog.push(text);
    },
    isEscapePressed: () => escapeDown,
    async focusWindow(pid) {
      windows = windows.map((w) => ({ ...w, focused: w.pid === pid }));
      return true;
    },
    getWindowFullScreen(pid) {
      return windows.find((w) => w.pid === pid)?.fullscreen;
    },
    setWindowFullScreen(pid, _title, fs) {
      fullScreenLog.push({ pid, fs });
      windows = windows.map((w) =>
        w.pid === pid
          ? {
              ...w,
              fullscreen: fs,
              x: fs ? 0 : 40,
              y: fs ? 0 : 45,
              width: fs ? 640 : 500,
              height: fs ? 400 : 300,
            }
          : w,
      );
      return true;
    },
    setWindowFrame(pid, _title, x, y, width, height) {
      frameLog.push({ pid, x, y, w: width, h: height });
      windows = windows.map((w) =>
        w.pid === pid ? { ...w, x, y, width, height, fullscreen: false } : w,
      );
      return true;
    },
    close() {
      closed = true;
    },
  };

  return {
    api,
    mouseLog,
    scrollLog,
    keyLog,
    typedLog,
    frameLog,
    fullScreenLog,
    isClosed: () => closed,
    setTrusted: (v: boolean) => {
      trusted = v;
    },
    setScreenCapture: (v: boolean) => {
      screenCapture = v;
    },
    setCursor: (x: number, y: number) => {
      cursor = { x, y };
    },
    setEscapeDown: (v: boolean) => {
      escapeDown = v;
    },
  };
}

describe("Darwin native helpers & Retina HiDPI 1:1 normalization", () => {
  test("cgImageBytesToRgba converts BGRA stride rows to packed opaque RGBA", () => {
    // 2x1 image with bytesPerRow=12 (4 bytes row padding).
    const src = new Uint8Array([
      10, 20, 30, 0, 40, 50, 60, 128, 99, 99, 99, 99,
    ]);
    const rgba = cgImageBytesToRgba(src, 2, 1, 12, true);
    expect([...rgba]).toEqual([30, 20, 10, 255, 60, 50, 40, 255]);
  });

  test("Retina 2x capture (1280x800 physical) downscales cleanly to 640x400 logical points", async () => {
    const fake = makeFakeDarwinApi({ captureScale: 2 });
    const backend = new DarwinBackend({
      api: fake.api,
      sleep: async () => {},
    });
    const shot = await backend.screenshot();
    expect(shot.width).toBe(640);
    expect(shot.height).toBe(400);
    expect(shot.display).toBe("display-1");
    expect(shot.png[0]).toBe(0x89);
    expect(shot.lumaDigest?.byteLength).toBe(256);
  });

  test("refuses with no_consent when macOS Screen Recording or Accessibility TCC permission is missing", async () => {
    const fake = makeFakeDarwinApi({ screenCapture: false, trusted: false });
    const backend = new DarwinBackend({ api: fake.api, sleep: async () => {} });

    await expect(backend.screenshot()).rejects.toMatchObject({
      code: "no_consent",
    });
    await expect(
      backend.mouse({
        id: "m1",
        op: "mouse",
        action: "click",
        x: 50,
        y: 50,
        button: "left",
      }),
    ).rejects.toMatchObject({ code: "no_consent" });
    await expect(
      backend.keyboard({
        id: "k1",
        op: "keyboard",
        action: "press",
        key: "enter",
      }),
    ).rejects.toMatchObject({ code: "no_consent" });
  });
});

describe("DarwinBackend Skydive-speed parity", () => {
  test("arrangeWindow maximize and fullscreen use AXFullScreen and AXPosition/AXSize idempotently", async () => {
    let clock = 1000;
    const fake = makeFakeDarwinApi();
    const backend = new DarwinBackend({
      api: fake.api,
      now: () => {
        clock += 50;
        return clock;
      },
      sleep: async () => {},
    });

    const maxWin = await backend.arrangeWindow("cg-42", "maximize");
    expect(maxWin.x).toBe(0);
    expect(maxWin.y).toBe(25);
    expect(maxWin.width).toBe(640);
    expect(maxWin.height).toBe(375);
    expect(fake.frameLog).toHaveLength(1);

    // Second maximize is idempotent.
    await backend.arrangeWindow("cg-42", "maximize");
    expect(fake.frameLog).toHaveLength(1);

    // Fullscreen via AXFullScreen = true.
    const fsWin = await backend.arrangeWindow("cg-42", "fullscreen");
    expect(fsWin.fullscreen).toBe(true);
    expect(fake.fullScreenLog).toEqual([{ pid: 500, fs: true }]);

    // Second fullscreen is idempotent.
    await backend.arrangeWindow("cg-42", "fullscreen");
    expect(fake.fullScreenLog).toEqual([{ pid: 500, fs: true }]);

    // Back to maximize exits AXFullScreen first, then frames to visible work area.
    const back = await backend.arrangeWindow("cg-42", "maximize");
    expect(back.fullscreen).toBeUndefined();
    expect(back.height).toBe(375);
    expect(fake.fullScreenLog).toEqual([
      { pid: 500, fs: true },
      { pid: 500, fs: false },
    ]);
  });

  test("atomic gui_batch runs Cmd hotkeys, smooth polyline stroke, Unicode type, and final Retina screenshot", async () => {
    let clock = 1000;
    const fake = makeFakeDarwinApi({ captureScale: 2 });
    const override = new OverrideMonitor({ now: () => clock });
    const backend = new DarwinBackend({
      api: fake.api,
      override,
      now: () => {
        clock += 5;
        return clock;
      },
      sleep: async () => {},
    });
    const frameBuffer = new FrameBufferManager({
      backend,
      override,
      denyApps: [],
    });

    const reply = (await runBatch(
      {
        id: "mac-b1",
        pace: "fast",
        steps: [
          { do: "click", window: "cg-42", rx: 0.5, ry: 0.5 },
          {
            do: "stroke",
            window: "cg-42",
            units: "px",
            points: [
              [50, 50],
              [120, 90],
              [200, 140],
            ],
            stepMs: 4,
          },
          { do: "hotkey", keys: ["cmd", "ctrl", "s"] },
          { do: "type", text: "Hello\nWorld" },
        ],
        final: { screenshot: true },
      },
      {
        backend,
        override,
        denyApps: [],
        frameBuffer,
        signal: new AbortController().signal,
        focusWindow: (id) => backend.focusWindow(id, []),
        arrangeWindow: (id, state) => backend.arrangeWindow(id, state, []),
        now: () => {
          clock += 5;
          return clock;
        },
        sleep: async () => {},
      },
    )) as Record<string, unknown>;

    expect(reply.ok).toBe(true);
    expect(reply.completed).toBe(4);
    expect(reply.stopped).toBeUndefined();
    // Cmd+Ctrl+S sends Command+Control modifier flags on S keydown/keyup.
    const sDown = fake.keyLog.find(
      (k) => k.code === DARWIN_KEYCODES.s && k.down,
    );
    expect(sDown?.flags).toBe(DARWIN_FLAG_COMMAND | DARWIN_FLAG_CONTROL);
    // Modifiers are released at the end.
    expect(fake.keyLog[fake.keyLog.length - 1]?.down).toBe(false);
    // Stroke sent left_down -> left_drag -> left_up.
    expect(fake.mouseLog.some((m) => m.kind === "left_down")).toBe(true);
    expect(fake.mouseLog.some((m) => m.kind === "left_drag")).toBe(true);
    expect(fake.mouseLog.some((m) => m.kind === "left_up")).toBe(true);
    // Typing split around newline into two Unicode segments + Return keycode.
    expect(fake.typedLog).toEqual(["Hello", "World"]);
    const fin = reply.final as {
      width?: number;
      height?: number;
      png?: string;
    };
    expect(fin.width).toBe(640);
    expect(fin.height).toBe(400);
    expect(typeof fin.png).toBe("string");
  });

  test("stroke always releases mouse button in finally when aborted mid-stroke", async () => {
    const fake = makeFakeDarwinApi();
    const backend = new DarwinBackend({ api: fake.api, sleep: async () => {} });
    await expect(
      backend.stroke(
        {
          button: "left",
          stepMs: 0,
          points: [
            { x: 100, y: 100 },
            { x: 200, y: 200 },
          ],
        },
        {
          async beforePoint(_x, _y, idx) {
            if (idx === 1) throw new Error("abort mid-stroke");
          },
        },
      ),
    ).rejects.toThrow("abort mid-stroke");
    expect(fake.mouseLog[fake.mouseLog.length - 1]?.kind).toBe("left_up");
  });

  test("SEC-40 blocks SecurityAgent / Keychain and cursor drift triggers user_intervened", async () => {
    const fake = makeFakeDarwinApi({
      windows: [
        {
          windowNumber: 99,
          id: "cg-99",
          pid: 999,
          app: "SecurityAgent",
          title: "Authentication",
          x: 200,
          y: 150,
          width: 300,
          height: 200,
          focused: true,
          minimized: false,
          fullscreen: false,
        },
      ],
    });
    const override = new OverrideMonitor();
    const backend = new DarwinBackend({
      api: fake.api,
      override,
      sleep: async () => {},
    });
    await expect(backend.focusWindow("cg-99")).rejects.toMatchObject({
      code: "gui_protected_app",
    });

    override.recordBotPointer(100, 100);
    fake.setCursor(260, 260);
    await expect(
      backend.mouse({
        id: "m1",
        op: "mouse",
        action: "click",
        x: 300,
        y: 300,
        button: "left",
      }),
    ).rejects.toMatchObject({ code: "user_intervened" });

    backend.stop();
    expect(fake.isClosed()).toBe(true);
  });

  test("shouldIncludeDarwinWindow retains elevated-layer SecurityAgent, CoreAuthUI, and floating password managers while skipping system chrome", () => {
    expect(shouldIncludeDarwinWindow(1000, "SecurityAgent", "")).toBe(true);
    expect(shouldIncludeDarwinWindow(25, "CoreAuthUI", "Touch ID")).toBe(true);
    expect(shouldIncludeDarwinWindow(8, "1Password", "Quick Access")).toBe(
      true,
    );
    expect(shouldIncludeDarwinWindow(25, "Window Server", "Menubar")).toBe(
      false,
    );
    expect(shouldIncludeDarwinWindow(20, "Dock", "")).toBe(false);
    expect(shouldIncludeDarwinWindow(0, "Krita", "Canvas")).toBe(true);
  });

  test("getCursorPos returning null fails closed on cursor-drift check", async () => {
    const fake = makeFakeDarwinApi();
    const failClosedApi: DarwinNativeApi = {
      ...fake.api,
      getCursorPos: async () => null,
    };
    const override = new OverrideMonitor();
    const backend = new DarwinBackend({
      api: failClosedApi,
      override,
      sleep: async () => {},
    });
    await expect(
      backend.mouse({
        id: "m1",
        op: "mouse",
        action: "click",
        x: 50,
        y: 50,
        button: "left",
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
