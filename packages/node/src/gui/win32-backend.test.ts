import { describe, expect, test } from "bun:test";
import { FrameBufferManager } from "./frame-buffer.ts";
import { runBatch } from "./helper-batch.ts";
import { OverrideMonitor } from "./override.ts";
import type { UiaProvider } from "./uia.ts";
import { Win32Backend } from "./win32-backend.ts";
import {
  bgraToRgbaInPlace,
  buildWin32KeyInputBuffer,
  buildWin32MouseInputBuffer,
  extractWin32AppName,
  INPUT_KEYBOARD,
  INPUT_MOUSE,
  isWin32WindowFullscreen,
  KEYEVENTF_EXTENDEDKEY,
  KEYEVENTF_KEYUP,
  KEYEVENTF_UNICODE,
  MOUSEEVENTF_LEFTDOWN,
  MOUSEEVENTF_LEFTUP,
  MOUSEEVENTF_MOVE,
  sanitizeWin32DisplayId,
  toWin32AbsoluteCoords,
  WIN32_INPUT_SIZE,
  type Win32KeyEvent,
  type Win32MouseEvent,
  type Win32NativeApi,
  type Win32RawDisplay,
  type Win32RawWindow,
} from "./win32-native.ts";

function makeFakeWin32Api(initial?: {
  displays?: Win32RawDisplay[];
  windows?: Win32RawWindow[];
  virtualDesktop?: { x: number; y: number; width: number; height: number };
}) {
  let dpiCalls = 0;
  let cursor = { x: 100, y: 100 };
  let escapeDown = false;
  const mouseLog: Win32MouseEvent[][] = [];
  const keyLog: Win32KeyEvent[][] = [];
  const focusLog: bigint[] = [];
  const maxLog: bigint[] = [];

  const displays: Win32RawDisplay[] = initial?.displays ?? [
    {
      id: "DISPLAY1",
      name: "Primary HiDPI 150%",
      x: 0,
      y: 0,
      width: 2560,
      height: 1440,
      primary: true,
      scale: 1.5,
    },
  ];
  let windows: Win32RawWindow[] = initial?.windows ?? [
    {
      hwnd: 0x1001n,
      id: "0x1001",
      app: "krita",
      title: "Canvas - Krita",
      x: 100,
      y: 80,
      width: 1200,
      height: 800,
      focused: true,
      minimized: false,
      maximized: false,
      fullscreen: false,
    },
  ];
  const vdesk = initial?.virtualDesktop ?? {
    x: 0,
    y: 0,
    width: 2560,
    height: 1440,
  };

  const api: Win32NativeApi = {
    enableDpiAwareness() {
      dpiCalls += 1;
    },
    getVirtualDesktop() {
      return vdesk;
    },
    listDisplays() {
      return displays;
    },
    listWindows() {
      return windows;
    },
    captureRect(_x, _y, width, height) {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = 40;
        rgba[i + 1] = 120;
        rgba[i + 2] = 200;
        rgba[i + 3] = 255;
      }
      return rgba;
    },
    getCursorPos() {
      return { ...cursor };
    },
    sendMouseInput(events) {
      mouseLog.push([...events]);
      const last = events[events.length - 1];
      if (last !== undefined && (last.flags & MOUSEEVENTF_MOVE) !== 0) {
        cursor = {
          x: Math.round(
            vdesk.x + (last.dx * Math.max(1, vdesk.width - 1)) / 65_535,
          ),
          y: Math.round(
            vdesk.y + (last.dy * Math.max(1, vdesk.height - 1)) / 65_535,
          ),
        };
      }
    },
    sendKeyInput(events) {
      keyLog.push([...events]);
      // Simulate F11 toggling fullscreen on the focused window.
      if (
        events.some((e) => e.vk === 0x7a && (e.flags & KEYEVENTF_KEYUP) === 0)
      ) {
        windows = windows.map((w) =>
          w.focused
            ? {
                ...w,
                fullscreen: !w.fullscreen,
                maximized: false,
                x: !w.fullscreen ? 0 : 100,
                y: !w.fullscreen ? 0 : 80,
                width: !w.fullscreen ? 2560 : 1200,
                height: !w.fullscreen ? 1440 : 800,
              }
            : w,
        );
      }
    },
    isEscapePressed() {
      return escapeDown;
    },
    focusWindow(hwnd) {
      focusLog.push(hwnd);
      windows = windows.map((w) => ({
        ...w,
        focused: w.hwnd === hwnd,
        minimized: w.hwnd === hwnd ? false : w.minimized,
      }));
      return true;
    },
    maximizeWindow(hwnd) {
      maxLog.push(hwnd);
      windows = windows.map((w) =>
        w.hwnd === hwnd
          ? {
              ...w,
              x: 0,
              y: 0,
              width: 2560,
              height: 1380,
              maximized: true,
              fullscreen: false,
            }
          : w,
      );
      return true;
    },
    restoreWindow(hwnd) {
      windows = windows.map((w) =>
        w.hwnd === hwnd ? { ...w, minimized: false, maximized: false } : w,
      );
      return true;
    },
  };

  return {
    api,
    mouseLog,
    keyLog,
    focusLog,
    maxLog,
    getDpiCalls: () => dpiCalls,
    setCursor: (x: number, y: number) => {
      cursor = { x, y };
    },
    setEscapeDown: (v: boolean) => {
      escapeDown = v;
    },
    setWindows: (next: Win32RawWindow[]) => {
      windows = next;
    },
  };
}

describe("Win32 native binary helpers & HiDPI coordinate math", () => {
  test("64-bit INPUT buffers encode exact 40-byte MOUSEINPUT and KEYBDINPUT structs", () => {
    const mBuf = buildWin32MouseInputBuffer([
      { dx: 32768, dy: 16384, mouseData: 120, flags: MOUSEEVENTF_MOVE },
    ]);
    expect(mBuf.byteLength).toBe(WIN32_INPUT_SIZE);
    const mv = new DataView(mBuf.buffer);
    expect(mv.getUint32(0, true)).toBe(INPUT_MOUSE);
    expect(mv.getInt32(8, true)).toBe(32768);
    expect(mv.getInt32(12, true)).toBe(16384);
    expect(mv.getUint32(16, true)).toBe(120);
    expect(mv.getUint32(20, true)).toBe(MOUSEEVENTF_MOVE);

    const kBuf = buildWin32KeyInputBuffer([
      { vk: 0x25, scan: 0, flags: KEYEVENTF_EXTENDEDKEY },
      { vk: 0, scan: 0x0041, flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP },
    ]);
    expect(kBuf.byteLength).toBe(WIN32_INPUT_SIZE * 2);
    const kv = new DataView(kBuf.buffer);
    expect(kv.getUint32(0, true)).toBe(INPUT_KEYBOARD);
    expect(kv.getUint16(8, true)).toBe(0x25);
    expect(kv.getUint32(12, true)).toBe(KEYEVENTF_EXTENDEDKEY);
    expect(kv.getUint32(40, true)).toBe(INPUT_KEYBOARD);
    expect(kv.getUint16(50, true)).toBe(0x0041);
  });

  test("toWin32AbsoluteCoords maps multi-monitor HiDPI virtual desktop accurately including negative origins", () => {
    const vdesk = { x: -1920, y: 0, width: 4480, height: 1440 };
    expect(toWin32AbsoluteCoords(-1920, 0, vdesk)).toEqual({ dx: 0, dy: 0 });
    expect(toWin32AbsoluteCoords(2559, 1439, vdesk)).toEqual({
      dx: 65535,
      dy: 65535,
    });
    const mid = toWin32AbsoluteCoords(0, 720, vdesk);
    expect(mid.dx).toBeGreaterThan(28_000);
    expect(mid.dx).toBeLessThan(28_200);
    expect(mid.dy).toBeGreaterThan(32_700);
  });

  test("bgraToRgbaInPlace swaps channels and forces opaque alpha", () => {
    const px = new Uint8Array([10, 20, 30, 0, 200, 100, 50, 128]);
    bgraToRgbaInPlace(px);
    expect([...px]).toEqual([30, 20, 10, 255, 50, 100, 200, 255]);
  });

  test("display ID sanitization, app name extraction, and fullscreen detection", () => {
    expect(sanitizeWin32DisplayId("\\\\.\\DISPLAY1", 0)).toBe("DISPLAY1");
    expect(
      extractWin32AppName("C:\\Program Files\\Krita\\bin\\krita.exe"),
    ).toBe("krita");
    const mon: Win32RawDisplay = {
      id: "DISPLAY1",
      name: "Main",
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      primary: true,
      scale: 1.25,
    };
    expect(
      isWin32WindowFullscreen(
        { x: 0, y: 0, width: 1920, height: 1080 },
        0,
        false,
        [mon],
      ),
    ).toBe(true);
    expect(
      isWin32WindowFullscreen(
        { x: 0, y: 0, width: 1920, height: 1040 },
        0x00c4_0000,
        true,
        [mon],
      ),
    ).toBe(false);
  });
});

describe("Win32Backend Skydive-speed parity", () => {
  test("enables DPI awareness once, captures fast RGB PNG + luma digest", async () => {
    const fake = makeFakeWin32Api({
      displays: [
        {
          id: "DISPLAY1",
          name: "Primary",
          x: 0,
          y: 0,
          width: 320,
          height: 180,
          primary: true,
          scale: 1.5,
        },
      ],
    });
    const backend = new Win32Backend({
      api: fake.api,
      sleep: async () => {},
    });
    const shot = await backend.screenshot();
    expect(fake.getDpiCalls()).toBe(1);
    expect(shot.width).toBe(320);
    expect(shot.height).toBe(180);
    expect(shot.display).toBe("DISPLAY1");
    expect(shot.png[0]).toBe(0x89);
    expect(shot.lumaDigest?.byteLength).toBe(256);
    await backend.windows();
    expect(fake.getDpiCalls()).toBe(1);
  });

  test("arrangeWindow maximize and fullscreen are idempotent and transition cleanly", async () => {
    let clock = 1000;
    const fake = makeFakeWin32Api();
    const backend = new Win32Backend({
      api: fake.api,
      now: () => {
        clock += 50;
        return clock;
      },
      sleep: async () => {},
    });
    const maxWin = await backend.arrangeWindow("0x1001", "maximize");
    expect(maxWin.width).toBe(2560);
    expect(maxWin.height).toBe(1380);
    expect(maxWin.fullscreen).toBeUndefined();
    expect(fake.maxLog).toEqual([0x1001n]);

    // Second maximize is idempotent (does not call maximizeWindow again).
    await backend.arrangeWindow("0x1001", "maximize");
    expect(fake.maxLog).toEqual([0x1001n]);

    // Transition to fullscreen via F11.
    const fsWin = await backend.arrangeWindow("0x1001", "fullscreen");
    expect(fsWin.fullscreen).toBe(true);
    expect(fsWin.width).toBe(2560);
    expect(fsWin.height).toBe(1440);
    const f11Count = fake.keyLog.length;

    // Second fullscreen is idempotent (does not toggle F11 again).
    await backend.arrangeWindow("0x1001", "fullscreen");
    expect(fake.keyLog.length).toBe(f11Count);

    // Back to maximize exits fullscreen first, then maximizes.
    const backMax = await backend.arrangeWindow("0x1001", "maximize");
    expect(backMax.fullscreen).toBeUndefined();
    expect(backMax.height).toBe(1380);
  });

  test("atomic gui_batch runs window-relative clicks, smooth stroke, hotkeys, typing, and final screenshot", async () => {
    let clock = 1000;
    const fake = makeFakeWin32Api({
      displays: [
        {
          id: "DISPLAY1",
          name: "Primary",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          primary: true,
          scale: 1.5,
        },
      ],
      virtualDesktop: { x: 0, y: 0, width: 1280, height: 720 },
    });
    const override = new OverrideMonitor({ now: () => clock });
    const backend = new Win32Backend({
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
        id: "b1",
        pace: "fast",
        steps: [
          { do: "focus", window: "0x1001" },
          { do: "click", window: "0x1001", rx: 0.5, ry: 0.5 },
          {
            do: "stroke",
            window: "0x1001",
            units: "px",
            points: [
              [100, 100],
              [200, 150],
              [300, 200],
            ],
            stepMs: 4,
          },
          { do: "hotkey", keys: ["ctrl", "s"] },
          { do: "type", text: "Hi 😀\n" },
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
    expect(reply.completed).toBe(5);
    expect(reply.stopped).toBeUndefined();
    const counts = reply.counts as Record<string, number>;
    expect(counts.focuses).toBe(1);
    expect(counts.clicks).toBe(1);
    expect(counts.strokes).toBe(1);
    expect(counts.strokePoints).toBe(3);
    expect(counts.keys).toBe(1);
    expect(counts.typedChars).toBe(5);
    const fin = reply.final as {
      png?: string;
      width?: number;
      height?: number;
    };
    expect(fin.width).toBe(1280);
    expect(fin.height).toBe(720);
    expect(typeof fin.png).toBe("string");
    // Verify stroke released left mouse button.
    const flatMouse = fake.mouseLog.flat();
    expect(flatMouse.some((e) => (e.flags & MOUSEEVENTF_LEFTDOWN) !== 0)).toBe(
      true,
    );
    expect(flatMouse.some((e) => (e.flags & MOUSEEVENTF_LEFTUP) !== 0)).toBe(
      true,
    );
  });

  test("stroke always releases mouse button in finally when a SEC-40 hook aborts mid-stroke", async () => {
    const fake = makeFakeWin32Api();
    const backend = new Win32Backend({
      api: fake.api,
      sleep: async () => {},
    });
    await expect(
      backend.stroke(
        {
          button: "left",
          stepMs: 0,
          points: [
            { x: 200, y: 200 },
            { x: 300, y: 300 },
          ],
        },
        {
          async beforePoint(_x, _y, idx) {
            if (idx === 1) throw new Error("protected window appeared");
          },
        },
      ),
    ).rejects.toThrow("protected window appeared");
    const lastBatch = fake.mouseLog[fake.mouseLog.length - 1];
    expect(lastBatch?.[0]?.flags).toBe(MOUSEEVENTF_LEFTUP);
  });

  test("SEC-40 blocks CredentialUIBroker and physical user mouse drift triggers user_intervened", async () => {
    const clock = 1000;
    const fake = makeFakeWin32Api({
      windows: [
        {
          hwnd: 0x2002n,
          id: "0x2002",
          app: "CredentialUIBroker",
          title: "Windows Security",
          x: 400,
          y: 300,
          width: 400,
          height: 300,
          focused: true,
          minimized: false,
          maximized: false,
          fullscreen: false,
        },
      ],
    });
    const override = new OverrideMonitor({ now: () => clock });
    const backend = new Win32Backend({
      api: fake.api,
      override,
      sleep: async () => {},
    });

    await expect(backend.focusWindow("0x2002")).rejects.toMatchObject({
      code: "gui_protected_app",
    });

    // Simulate bot moving pointer then user moving mouse > 24px away.
    override.recordBotPointer(100, 100);
    fake.setCursor(250, 250);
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
  });

  test("a11yTree filters protected apps via allowWindow before UIA nodes are returned", async () => {
    const fake = makeFakeWin32Api();
    let capturedAllow: ((app: string, title: string) => boolean) | undefined;
    const fakeUia = {
      async getTree(opts?: {
        allowWindow?: (app: string, title: string) => boolean;
      }) {
        capturedAllow = opts?.allowWindow;
        return { available: true, nodes: [] };
      },
      async performAction() {
        return { ok: true };
      },
    } as unknown as UiaProvider;
    const backend = new Win32Backend({ api: fake.api, uia: fakeUia });
    await backend.a11yTree({ id: "a1", op: "a11y_tree" });
    expect(capturedAllow?.("1password", "Vault")).toBe(false);
    expect(capturedAllow?.("CredentialUIBroker", "Windows Security")).toBe(
      false,
    );
    expect(capturedAllow?.("", "")).toBe(false);
    expect(capturedAllow?.("notepad", "Notes.txt")).toBe(true);
  });

  test("preserves unminimized negative-origin secondary-monitor protected windows as zero-area sentinels", async () => {
    const fake = makeFakeWin32Api({
      windows: [
        {
          hwnd: 0x3003n,
          id: "0x3003",
          app: "1Password",
          title: "Vault",
          x: -1800,
          y: 100,
          width: 800,
          height: 600,
          focused: true,
          minimized: false,
          maximized: false,
          fullscreen: false,
        },
      ],
    });
    const backend = new Win32Backend({ api: fake.api, sleep: async () => {} });
    const listed = await backend.windows();
    expect(listed.windows).toHaveLength(1);
    expect(listed.windows[0]?.app).toBe("1Password");
    expect(listed.windows[0]?.focused).toBe(true);
  });
});
