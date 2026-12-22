import { describe, expect, test } from "bun:test";
import { encodePngRgba } from "../a11y/index.ts";
import type { GuiBatchStep } from "./def.ts";
import { FrameBufferManager } from "./frame-buffer.ts";
import type { GuiWindow } from "./helper.ts";
import type { GuiBackend, RawWindowGeometry } from "./helper-backend.ts";
import { type BatchRequest, runBatch } from "./helper-batch.ts";
import { OverrideMonitor } from "./override.ts";

const APP: GuiWindow = {
  id: "w-app",
  app: "org.gnome.TextEditor",
  title: "Notes",
  x: 0,
  y: 0,
  width: 1000,
  height: 800,
  focused: true,
};
const VAULT: GuiWindow = {
  id: "w-vault",
  app: "1password",
  title: "Vault",
  x: 1200,
  y: 0,
  width: 400,
  height: 400,
};

interface FakeOptions {
  windows?: GuiWindow[];
  raw?: RawWindowGeometry[];
  /** Called with the stroke point index before it is "injected". */
  onStrokePoint?: (index: number) => void;
  onKey?: () => void;
  failWindows?: boolean;
}

function desktop(opts: FakeOptions = {}) {
  const events: string[] = [];
  const botPointer: string[] = [];
  let clock = 10_000;
  const state = { windows: opts.windows ?? [APP] };
  const list = async () => {
    if (opts.failWindows === true) throw new Error("no list");
    return {
      displays: [
        { id: "d1", name: "Display", width: 1920, height: 1080, primary: true },
      ],
      windows: state.windows,
    };
  };
  const backend: GuiBackend = {
    async screenshot() {
      return {
        png: encodePngRgba(4, 4, new Uint8Array(64).fill(200)),
        width: 4,
        height: 4,
        display: "d1",
      };
    },
    async mouse(req) {
      events.push(`mouse:${req.action}:${req.x ?? "-"},${req.y ?? "-"}`);
      return { x: req.x ?? 0, y: req.y ?? 0 };
    },
    async keyboard(req) {
      events.push(`keyboard:${req.action}`);
      opts.onKey?.();
    },
    windows: list,
    async stroke(req, hooks) {
      events.push("button-down");
      let last = req.points[0] ?? { x: 0, y: 0 };
      try {
        for (const [i, p] of req.points.entries()) {
          clock += 100;
          opts.onStrokePoint?.(i);
          await hooks?.beforePoint?.(p.x, p.y, i, list);
          events.push(`pt:${p.x},${p.y}`);
          hooks?.afterPoint?.(p.x, p.y, i);
          last = p;
        }
      } finally {
        events.push("button-up");
      }
      return last;
    },
    ...(opts.raw !== undefined
      ? { rawWindows: async () => opts.raw ?? [] }
      : {}),
  };
  const override = new OverrideMonitor({ now: () => clock });
  const record = override.recordBotPointer.bind(override);
  override.recordBotPointer = (x, y) => {
    botPointer.push(`${x},${y}`);
    record(x, y);
  };
  const frameBuffer = new FrameBufferManager({
    backend,
    override,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const run = (steps: GuiBatchStep[], extra: Partial<BatchRequest> = {}) =>
    runBatch(
      { id: "req_batch1", steps, ...extra },
      {
        backend,
        override,
        denyApps: [],
        frameBuffer,
        signal: new AbortController().signal,
        focusWindow: async (id) => {
          events.push(`focus:${id}`);
          return APP;
        },
        arrangeWindow: async (id, s) => {
          events.push(`arrange:${id}:${s}`);
          return { ...APP, width: 1920, height: 1080 };
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
  return { run, events, botPointer, override, state };
}

describe("gui_batch helper: before any input", () => {
  test("a point on a protected window refuses the whole batch with zero input", async () => {
    const d = desktop({ windows: [APP, VAULT] });
    await expect(
      d.run([
        { do: "click", x: 10, y: 10 },
        {
          do: "stroke",
          points: [
            [100, 100],
            [1300, 100],
          ],
        },
      ]),
    ).rejects.toMatchObject({ code: "gui_protected_app" });
    expect(d.events).toEqual([]);
  });

  test("a grid-transformed point is hit-tested after the transform", async () => {
    const d = desktop({ windows: [APP, VAULT] });
    await expect(
      d.run([{ do: "click", x: 13, y: 1 }], {
        transform: { originX: 0, originY: 0, scaleX: 100 },
      }),
    ).rejects.toMatchObject({ code: "gui_protected_app" });
    expect(d.events).toEqual([]);
  });

  test("no window list refuses fail-closed", async () => {
    const d = desktop({ failWindows: true });
    await expect(d.run([{ do: "click", x: 1, y: 1 }])).rejects.toMatchObject({
      code: "no_window_list",
    });
    expect(d.events).toEqual([]);
  });

  test("keystrokes before any focus change follow the keyboard guard", async () => {
    const d = desktop({
      windows: [
        { ...VAULT, focused: true },
        { ...APP, focused: false },
      ],
    });
    await expect(d.run([{ do: "type", text: "secret" }])).rejects.toMatchObject(
      { code: "gui_protected_app" },
    );
    expect(d.events).toEqual([]);
  });

  test("a position-less scroll is refused while a protected app is visible", async () => {
    const d = desktop({ windows: [APP, VAULT] });
    await expect(d.run([{ do: "scroll", scrollY: 300 }])).rejects.toMatchObject(
      { code: "gui_protected_app" },
    );
  });

  test("the helper re-checks the Escape-gap rule itself", async () => {
    const d = desktop();
    await expect(
      d.run([
        { do: "key", key: "escape" },
        { do: "key", key: "escape" },
      ]),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(d.events).toEqual([]);
  });
});

describe("gui_batch helper: running", () => {
  test("runs every step, counts without echoing typed text, records bot pointer per stroke point", async () => {
    const d = desktop();
    const reply = await d.run([
      { do: "click", x: 10, y: 20 },
      { do: "type", text: "hunter2" },
      { do: "key", key: "enter" },
      {
        do: "stroke",
        points: [
          [100, 100],
          [110, 105],
          [120, 110],
        ],
      },
    ]);
    expect(reply).toMatchObject({
      ok: true,
      total: 4,
      completed: 4,
      counts: {
        clicks: 1,
        typedChars: 7,
        keys: 1,
        strokes: 1,
        strokePoints: 3,
      },
    });
    expect(reply.stopped).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain("hunter2");
    expect(d.events).toEqual([
      "mouse:click:10,20",
      "keyboard:type",
      "keyboard:press",
      "button-down",
      "pt:100,100",
      "pt:110,105",
      "pt:120,110",
      "button-up",
    ]);
    expect(d.botPointer).toEqual(["10,20", "100,100", "110,105", "120,110"]);
  });

  test("a protected window appearing mid-stroke stops the batch; the button is still released", async () => {
    const d = desktop({
      onStrokePoint: (i) => {
        if (i === 3) d.state.windows = [APP, { ...VAULT, x: 600, y: 0 }];
      },
    });
    const points = Array.from(
      { length: 8 },
      (_, i) => [100 + i * 10, 100] as [number, number],
    );
    const reply = await d.run([
      { do: "stroke", points },
      { do: "click", x: 5, y: 5 },
    ]);
    expect(reply).toMatchObject({
      completed: 0,
      stopped: { step: 1, code: "gui_protected_app" },
    });
    expect(d.events.at(-1)).toBe("button-up");
    expect(d.events).not.toContain("mouse:click:5,5");
  });

  test("the kill switch tripping mid-batch stops at the next step", async () => {
    const d = desktop({ onKey: () => d.override.panic() });
    const reply = await d.run([
      { do: "key", key: "tab" },
      { do: "click", x: 1, y: 1 },
    ]);
    expect(reply).toMatchObject({
      completed: 1,
      stopped: { step: 2, code: "kill_switch" },
    });
    expect(d.events).toEqual(["keyboard:press"]);
  });

  test("window-relative coordinates resolve against the raw, unclipped box", async () => {
    const clipped = { ...APP, x: 0, width: 600 };
    const d = desktop({
      windows: [clipped],
      raw: [{ id: "w-app", x: -400, y: 0, width: 1000, height: 800 }],
    });
    const reply = await d.run([
      { do: "click", window: "w-app", dx: 500, dy: 10 },
    ]);
    expect(reply).toMatchObject({ completed: 1 });
    expect(d.events).toEqual(["mouse:click:100,10"]);
  });

  test("an occluded window-relative click stops with target_occluded", async () => {
    const cover: GuiWindow = {
      id: "w-cover",
      app: "org.gnome.Calculator",
      title: "Calc",
      x: 0,
      y: 0,
      width: 300,
      height: 300,
    };
    const d = desktop({ windows: [cover, { ...APP, focused: false }] });
    const reply = await d.run([
      { do: "click", window: "w-app", dx: 50, dy: 50 },
    ]);
    expect(reply).toMatchObject({
      completed: 0,
      stopped: { step: 1, code: "target_occluded" },
    });
    expect(d.events).toEqual([]);
  });

  test("a minimized window-relative target stops with window_offscreen", async () => {
    const d = desktop({ windows: [{ ...APP, minimized: true }] });
    const reply = await d.run([
      { do: "click", window: "w-app", rx: 0.5, ry: 0.5 },
    ]);
    expect(reply).toMatchObject({
      stopped: { step: 1, code: "window_offscreen" },
    });
  });

  test("the hard deadline stops a batch before an over-long sleep", async () => {
    const d = desktop();
    const reply = await d.run(
      [
        { do: "click", x: 1, y: 1 },
        { do: "sleep", ms: 2_000 },
      ],
      { timeoutMs: 1_000 },
    );
    expect(reply).toMatchObject({
      completed: 1,
      stopped: { step: 2, code: "batch_deadline" },
    });
  });

  test("focus and arrange steps go through the guarded helpers and report bounds", async () => {
    const d = desktop();
    const reply = await d.run([
      { do: "focus", window: "w-app" },
      { do: "arrange", window: "w-app", state: "maximize" },
    ]);
    expect(d.events).toEqual(["focus:w-app", "arrange:w-app:maximize"]);
    expect(reply).toMatchObject({
      counts: { focuses: 1, arranges: 1 },
      arranged: [{ id: "w-app", state: "maximize", width: 1920, height: 1080 }],
    });
  });

  test("final.screenshot returns the settled PNG in the same reply", async () => {
    const d = desktop();
    const reply = await d.run([{ do: "click", x: 1, y: 1 }], {
      final: { wait: "settle", waitTimeoutMs: 500, screenshot: true },
    });
    const final = reply.final as Record<string, unknown>;
    expect(final.mode).toBe("settle");
    expect(typeof final.png).toBe("string");
    expect(
      Buffer.from(final.png as string, "base64")
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
  });

  test("a stopped batch takes no final screenshot", async () => {
    const d = desktop({ onKey: () => d.override.panic() });
    const reply = await d.run(
      [
        { do: "key", key: "tab" },
        { do: "key", key: "tab" },
      ],
      { final: { screenshot: true } },
    );
    expect(reply.stopped).toBeDefined();
    expect(reply.final).toBeUndefined();
  });
});
