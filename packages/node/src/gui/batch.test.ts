import { describe, expect, test } from "bun:test";
import {
  checkGuiBatch,
  chunkText,
  keyboardBeforeFocusChange,
  resolveAbsolute,
  resolveTransform,
  resolveWindowPoint,
  targetOf,
} from "./batch.ts";
import {
  type GuiBatchStep,
  guiBatchTool,
  MAX_BATCH_STEPS,
  MAX_GUI_TYPE_CHARS,
} from "./def.ts";

const parse = (args: unknown) => guiBatchTool.params.safeParse(args);

describe("gui_batch schema caps", () => {
  test("1..128 steps", () => {
    expect(parse({ steps: [] }).success).toBe(false);
    const ok = Array.from({ length: MAX_BATCH_STEPS }, () => ({
      do: "sleep",
      ms: 0,
    }));
    expect(parse({ steps: ok }).success).toBe(true);
    expect(parse({ steps: [...ok, { do: "sleep", ms: 0 }] }).success).toBe(
      false,
    );
  });

  test("no separate mouse_down/mouse_up steps exist", () => {
    expect(parse({ steps: [{ do: "mouse_down", x: 1, y: 1 }] }).success).toBe(
      false,
    );
    expect(parse({ steps: [{ do: "mouse_up" }] }).success).toBe(false);
  });

  test("deadline is at most 20 s and pace defaults to normal", () => {
    expect(
      parse({ steps: [{ do: "sleep", ms: 1 }], timeoutMs: 20_001 }).success,
    ).toBe(false);
    const p = parse({ steps: [{ do: "sleep", ms: 1 }] });
    expect(p.success && p.data.pace).toBe("normal");
  });
});

describe("checkGuiBatch whole-batch caps", () => {
  const stroke = (n: number): GuiBatchStep => ({
    do: "stroke",
    points: Array.from({ length: n }, (_, i) => [i, i] as [number, number]),
  });

  test("stroke points across the batch are capped at 4096", () => {
    expect(checkGuiBatch([stroke(2048), stroke(2048)])).toBeNull();
    expect(checkGuiBatch([stroke(2048), stroke(2049)])?.code).toBe(
      "batch_too_large",
    );
  });

  test("typed characters across the batch are capped", () => {
    const half = "a".repeat(MAX_GUI_TYPE_CHARS / 2);
    expect(
      checkGuiBatch([
        { do: "type", text: half },
        { do: "type", text: half },
      ]),
    ).toBeNull();
    expect(
      checkGuiBatch([
        { do: "type", text: half },
        { do: "type", text: `${half}b` },
      ])?.code,
    ).toBe("batch_too_large");
  });

  test("sleep across the batch is capped at 10 s", () => {
    expect(
      checkGuiBatch([
        { do: "sleep", ms: 6_000 },
        { do: "sleep", ms: 4_000 },
      ]),
    ).toBeNull();
    expect(
      checkGuiBatch([
        { do: "sleep", ms: 6_000 },
        { do: "sleep", ms: 4_001 },
      ])?.code,
    ).toBe("batch_too_large");
  });

  test("two Escape presses within 700 ms are refused (kill-switch evasion)", () => {
    expect(
      checkGuiBatch([
        { do: "key", key: "escape" },
        { do: "key", key: "esc" },
      ])?.code,
    ).toBe("escape_burst");
    expect(
      checkGuiBatch([
        { do: "key", key: "escape" },
        { do: "sleep", ms: 699 },
        { do: "hotkey", keys: ["shift", "escape"] },
      ])?.code,
    ).toBe("escape_burst");
    expect(checkGuiBatch([{ do: "key", key: "escape", repeat: 2 }])?.code).toBe(
      "escape_burst",
    );
    // Every typed ESC control character is a press of its own.
    expect(checkGuiBatch([{ do: "type", text: "a\u001bb\u001b" }])?.code).toBe(
      "escape_burst",
    );
    expect(
      checkGuiBatch([
        { do: "key", key: "escape" },
        { do: "sleep", ms: 700 },
        { do: "key", key: "escape" },
      ]),
    ).toBeNull();
  });

  test("window-relative fields need a window; fraction strokes stay in 0..1", () => {
    expect(checkGuiBatch([{ do: "click", dx: 3, dy: 4 }])?.code).toBe(
      "missing_window",
    );
    expect(checkGuiBatch([{ do: "click" }])?.code).toBe("missing_coordinates");
    expect(
      checkGuiBatch([{ do: "click", window: "w1", x: 1, y: 1 }])?.code,
    ).toBe("conflicting_target");
    expect(
      checkGuiBatch([{ do: "stroke", points: [[0.5, 0.5]], units: "fraction" }])
        ?.code,
    ).toBe("missing_window");
    expect(
      checkGuiBatch([
        { do: "stroke", window: "w1", points: [[1.5, 0]], units: "fraction" },
      ])?.code,
    ).toBe("out_of_bounds");
    expect(checkGuiBatch([{ do: "scroll" }])?.code).toBe("missing_delta");
  });
});

describe("coordinate resolution", () => {
  test("grid transform maps and rounds, refusing off-wire points", () => {
    const t = resolveTransform({ originX: 100, originY: 50, scaleX: 20 });
    expect(resolveAbsolute(2.5, 3, t)).toEqual({ x: 150, y: 110 });
    expect(resolveAbsolute(-10, 0, t)).toBeNull();
  });

  test("window-relative points use the raw box (dx/dy, rx/ry)", () => {
    const box = { x: -400, y: 30, width: 800, height: 600 };
    expect(resolveWindowPoint(box, { kind: "px", dx: 500, dy: 10 })).toEqual({
      x: 100,
      y: 40,
    });
    expect(
      resolveWindowPoint(box, { kind: "fraction", rx: 1, ry: 0.5 }),
    ).toEqual({ x: 399, y: 330 });
  });

  test("window alone targets its centre", () => {
    expect(targetOf({ window: "w1" }, true)).toEqual({
      kind: "window_fraction",
      window: "w1",
      rx: 0.5,
      ry: 0.5,
    });
  });

  test("keyboard steps before any focus-changing step are flagged", () => {
    expect(
      keyboardBeforeFocusChange([
        { do: "sleep", ms: 1 },
        { do: "type", text: "x" },
      ]),
    ).toBe(true);
    expect(
      keyboardBeforeFocusChange([
        { do: "click", x: 1, y: 1 },
        { do: "type", text: "x" },
      ]),
    ).toBe(false);
  });

  test("chunkText never splits a surrogate pair", () => {
    const chunks = chunkText("a😀b😀c", 2);
    expect(chunks).toEqual(["a😀", "b😀", "c"]);
  });
});
