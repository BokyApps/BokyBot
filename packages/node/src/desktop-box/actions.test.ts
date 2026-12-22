import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopBoxId } from "@bokybot/protocol";
import { encodePngRgba, RefStore } from "../a11y/index.ts";
import {
  type DesktopActionDeps,
  executeDesktopAction,
  executeDesktopBatch,
  scopeKeyForBox,
} from "./actions.ts";
import {
  DesktopBatchStepSchema,
  desktopTool,
  MAX_DESKTOP_BATCH_STEPS,
  MAX_DESKTOP_STROKE_POINTS,
} from "./def.ts";
import type { DesktopManager } from "./manager.ts";

const BOX = "dsb_abcdefghijklmnopqrstuvwxyz" as DesktopBoxId;
const enc = new TextEncoder();

function makePng(width = 64, height = 64, shade = 200): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = shade;
    rgba[i * 4 + 1] = shade;
    rgba[i * 4 + 2] = shade;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba(width, height, rgba);
}

interface HarnessOptions {
  snapshotPayload?: () => Record<string, unknown>;
  actPayload?: () => Record<string, unknown>;
  png?: () => Uint8Array;
  onExec?: (argv: readonly string[]) => void;
  xdotoolCode?: (argv: readonly string[]) => number;
}

function makeDeps(opts: HarnessOptions = {}) {
  const execs: string[][] = [];
  const defaultSnap = () => ({
    ok: true,
    backend: "atspi",
    viewport: { width: 64, height: 64 },
    windows: [{ id: "w1", app: "App", title: "Main", focused: true }],
    nodes: [
      {
        role: "push button",
        name: "Submit",
        windowId: "w1",
        windowApp: "App",
        interactive: true,
        bounds: { x: 10, y: 10, width: 20, height: 12 },
        backendHandle: {
          kind: "box-atspi",
          appIndex: 0,
          path: [0, 1],
          windowId: "w1",
        },
        actionsSupported: ["click", "focus"],
        source: "atspi",
      },
      {
        role: "entry",
        name: "Search",
        windowId: "w1",
        windowApp: "App",
        interactive: true,
        bounds: { x: 10, y: 30, width: 40, height: 14 },
        backendHandle: {
          kind: "box-atspi",
          appIndex: 0,
          path: [0, 2],
          windowId: "w1",
        },
        actionsSupported: ["type", "focus"],
        source: "atspi",
      },
    ],
  });
  const manager = {
    exec: async (_id: DesktopBoxId, argv: readonly string[]) => {
      execs.push([...argv]);
      opts.onExec?.(argv);
      if (argv.includes("cat")) {
        return {
          code: 0,
          stdout: (opts.png ?? makePng)(),
          stderr: "",
        };
      }
      if (argv.includes("python3")) {
        const op = JSON.parse(argv.at(-1) ?? "{}") as { op?: string };
        const body =
          op.op === "act"
            ? (opts.actPayload ?? (() => ({ acted: true })))()
            : (opts.snapshotPayload ?? defaultSnap)();
        return {
          code: 0,
          stdout: enc.encode(JSON.stringify(body)),
          stderr: "",
        };
      }
      if (argv.includes("xdotool") && opts.xdotoolCode !== undefined) {
        return {
          code: opts.xdotoolCode(argv),
          stdout: new Uint8Array(0),
          stderr: "",
        };
      }
      return { code: 0, stdout: new Uint8Array(0), stderr: "" };
    },
  } as unknown as DesktopManager;

  const refStore = new RefStore();
  const dir = mkdtempSync(join(tmpdir(), "boky-desktop-actions-"));
  const controller = new AbortController();
  const deps: DesktopActionDeps = {
    manager,
    boxId: BOX,
    display: ":1",
    callId: "call_test01",
    signal: controller.signal,
    screenshotDir: dir,
    refStore,
  };
  return { deps, execs, refStore, controller };
}

describe("DesktopBatchStepSchema and desktopTool schema", () => {
  test("rejects start, open, ask_person, nested batch, and > 64 steps at parse time", () => {
    expect(MAX_DESKTOP_BATCH_STEPS).toBe(64);
    for (const forbidden of [
      "start",
      "open",
      "ask_person",
      "batch",
      "guide",
      "status",
    ]) {
      expect(
        DesktopBatchStepSchema.safeParse({ action: forbidden }).success,
      ).toBe(false);
    }
    expect(
      DesktopBatchStepSchema.safeParse({ action: "click", ref: "e1" }).success,
    ).toBe(true);
    expect(
      desktopTool.params.safeParse({
        action: "batch",
        steps: Array.from({ length: 64 }, () => ({
          action: "wait",
          waitMs: 50,
        })),
      }).success,
    ).toBe(true);
    expect(
      desktopTool.params.safeParse({
        action: "batch",
        steps: Array.from({ length: 65 }, () => ({
          action: "wait",
          waitMs: 50,
        })),
      }).success,
    ).toBe(false);
    expect(
      desktopTool.params.safeParse({
        action: "batch",
        steps: [{ action: "start" }],
      }).success,
    ).toBe(false);
  });

  test("validates drag and bounded polyline stroke step shapes", () => {
    expect(
      DesktopBatchStepSchema.safeParse({
        action: "drag",
        x: 10,
        y: 20,
        toX: 80,
        toY: 90,
        button: "left",
      }).success,
    ).toBe(true);
    expect(
      DesktopBatchStepSchema.safeParse({
        action: "stroke",
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 15 },
          { x: 25, y: 30 },
        ],
      }).success,
    ).toBe(true);
    // Fewer than 2 points or exceeding MAX_DESKTOP_STROKE_POINTS (256) is refused.
    expect(
      DesktopBatchStepSchema.safeParse({
        action: "stroke",
        points: [{ x: 0, y: 0 }],
      }).success,
    ).toBe(false);
    expect(
      DesktopBatchStepSchema.safeParse({
        action: "stroke",
        points: Array.from(
          { length: MAX_DESKTOP_STROKE_POINTS + 1 },
          (_, i) => ({
            x: i,
            y: i,
          }),
        ),
      }).success,
    ).toBe(false);
  });
});

describe("snapshot, ref re-verification, semantic/pointer invoke modes", () => {
  test("snapshot stores refs under desktop:<boxId>, defaults interactiveOnly to true, and formats compact outline", async () => {
    const { deps, execs, refStore } = makeDeps();
    const res = await executeDesktopAction(deps, { action: "snapshot" });
    expect(res.status).toBe("ok");
    expect(res.output).toContain("Snapshot s1");
    expect(res.output).toContain('[e1] button "Submit"');
    expect(res.output).toContain('[e2] textbox "Search"');
    expect(refStore.getLatest(scopeKeyForBox(BOX))?.entries).toHaveLength(2);
    const snapExec = execs.find((a) => a.includes("python3"));
    expect(JSON.parse(snapExec?.at(-1) ?? "{}")).toMatchObject({
      op: "snapshot",
      interactiveOnly: true,
    });
  });

  test("X11 fallback snapshot includes explanatory header note", async () => {
    const { deps } = makeDeps({
      snapshotPayload: () => ({
        ok: true,
        backend: "x11",
        windows: [{ id: "w1", app: "Term", title: "Shell", focused: true }],
        nodes: [],
      }),
    });
    const res = await executeDesktopAction(deps, { action: "snapshot" });
    expect(res.status).toBe("ok");
    expect(res.output).toContain("X11 window metadata");
  });

  test("click by ref re-verifies live and invokes semantically first", async () => {
    const { deps, execs } = makeDeps();
    await executeDesktopAction(deps, { action: "snapshot" });
    const res = await executeDesktopAction(deps, {
      action: "click",
      ref: "e1",
      snapshotId: "s1",
      invoke: "auto",
    });
    expect(res.status).toBe("ok");
    expect(res.output).toBe("click [e1] (semantic)");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(false);
  });

  test("stale_ref fails closed when element vanished or drifted > 160px without clicking cached coords", async () => {
    let drifted = false;
    const { deps, execs } = makeDeps({
      snapshotPayload: () => ({
        ok: true,
        backend: "atspi",
        windows: [{ id: "w1", app: "App", title: "Main", focused: true }],
        nodes: drifted
          ? [
              {
                role: "push button",
                name: "Submit",
                windowId: "w1",
                windowApp: "App",
                interactive: true,
                bounds: { x: 400, y: 400, width: 20, height: 12 },
                source: "atspi",
              },
            ]
          : [
              {
                role: "push button",
                name: "Submit",
                windowId: "w1",
                windowApp: "App",
                interactive: true,
                bounds: { x: 10, y: 10, width: 20, height: 12 },
                backendHandle: { kind: "box-atspi", appIndex: 0, path: [0, 1] },
                source: "atspi",
              },
            ],
      }),
    });
    await executeDesktopAction(deps, { action: "snapshot" });
    drifted = true;
    const res = await executeDesktopAction(deps, {
      action: "click",
      ref: "e1",
      invoke: "auto",
    });
    expect(res.status).toBe("error");
    expect(res.error?.code).toBe("stale_ref");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(false);
  });

  test("invoke auto falls back to pointer when semantic returns false; invoke semantic fails closed", async () => {
    const { deps, execs } = makeDeps({
      actPayload: () => ({ acted: false, reason: "unsupported_action" }),
    });
    await executeDesktopAction(deps, { action: "snapshot" });

    const sem = await executeDesktopAction(deps, {
      action: "hover",
      ref: "e1",
      invoke: "semantic",
    });
    expect(sem.status).toBe("error");
    expect(sem.error?.code).toBe("semantic_failed");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(false);

    const auto = await executeDesktopAction(deps, {
      action: "hover",
      ref: "e1",
      invoke: "auto",
    });
    expect(auto.status).toBe("ok");
    expect(auto.output).toBe("hovered at (20, 16)");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(true);
  });

  test("type by ref never echoes text in semantic or pointer fallback", async () => {
    const secret = "s3cr3t-password-value";
    const h1 = makeDeps();
    await executeDesktopAction(h1.deps, { action: "snapshot" });
    const sem = await executeDesktopAction(h1.deps, {
      action: "type",
      ref: "e2",
      text: secret,
    });
    expect(sem.status).toBe("ok");
    expect(sem.output).not.toContain(secret);
    expect(sem.output).toContain(`${secret.length} characters`);

    const h2 = makeDeps({
      actPayload: () => ({ acted: false, reason: "nope" }),
    });
    await executeDesktopAction(h2.deps, { action: "snapshot" });
    const ptr = await executeDesktopAction(h2.deps, {
      action: "type",
      ref: "e2",
      text: secret,
      invoke: "auto",
    });
    expect(ptr.status).toBe("ok");
    expect(ptr.output).not.toContain(secret);
    expect(ptr.output).toContain(`${secret.length} characters`);
  });
});

describe("annotate screenshot, read-only guide, wait, and guarded batch", () => {
  test("screenshot with annotate: true overlays SoM badges (or 200px grid fallback)", async () => {
    const h1 = makeDeps();
    const som = await executeDesktopAction(h1.deps, {
      action: "screenshot",
      annotate: true,
    });
    expect(som.status).toBe("ok");
    expect(som.output).toContain("annotated 2 refs");
    expect(som.images).toHaveLength(1);

    const h2 = makeDeps({
      snapshotPayload: () => ({
        ok: true,
        backend: "x11",
        windows: [],
        nodes: [],
      }),
    });
    const grid = await executeDesktopAction(h2.deps, {
      action: "screenshot",
      annotate: true,
    });
    expect(grid.status).toBe("ok");
    expect(grid.output).toContain("annotated 200px grid");
  });

  test("guide is strictly read-only and returns guide image attachment with zero input execs", async () => {
    const { deps, execs } = makeDeps();
    await executeDesktopAction(deps, { action: "snapshot" });
    execs.length = 0;

    const byRef = await executeDesktopAction(deps, {
      action: "guide",
      ref: "e1",
    });
    expect(byRef.status).toBe("ok");
    expect(byRef.output).toContain("guide verified [e1]");
    expect(byRef.output).toContain("read-only, no input sent");
    expect(byRef.images?.[0]?.name).toBe("desktop-guide.png");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(false);
    expect(
      execs.some(
        (a) => a.includes("python3") && a.at(-1)?.includes('"op":"act"'),
      ),
    ).toBe(false);

    const byPoint = await executeDesktopAction(deps, {
      action: "guide",
      x: 12,
      y: 24,
    });
    expect(byPoint.status).toBe("ok");
    expect(byPoint.output).toContain("guide target at (12, 24)");
    expect(execs.some((a) => a.includes("xdotool"))).toBe(false);
  });

  test("batch executes steps, attaches diff, never echoes typed text, and stops on first error or abort", async () => {
    let frameNum = 0;
    const h = makeDeps({
      png: () => makePng(64, 64, frameNum++ === 0 ? 50 : 220),
    });
    await executeDesktopAction(h.deps, { action: "snapshot" });
    const secret = "top-secret-batch-input";
    const okRes = await executeDesktopBatch(h.deps, [
      { action: "click", ref: "e1" },
      { action: "type", ref: "e2", text: secret },
      { action: "wait", waitMs: 50 },
    ]);
    expect(okRes.status).toBe("ok");
    expect(okRes.output).toContain("batch completed (3/3 steps)");
    expect(okRes.output).not.toContain(secret);
    expect(okRes.output).toContain("diff:");
    expect(okRes.output).toContain("visual diff");

    // Stops immediately on first error (stale/unknown ref)
    const errRes = await executeDesktopBatch(h.deps, [
      { action: "click", ref: "e99" },
      { action: "key", key: "Return" },
    ]);
    expect(errRes.status).toBe("error");
    expect(errRes.output).toContain("batch stopped at step 1/2");
    expect(h.execs.some((a) => a.includes("Return"))).toBe(false);

    // Honors signal.aborted before executing next step, returning status: "cancelled"
    const hAbort = makeDeps({
      onExec: () => {
        hAbort.controller.abort();
      },
    });
    const aborted = await executeDesktopBatch(hAbort.deps, [
      { action: "key", key: "Tab" },
      { action: "key", key: "Return" },
    ]);
    expect(aborted.status).toBe("cancelled");

    // Final snapshot step in batch reuses latest snapshot without clobbering refs
    const hReuse = makeDeps();
    const reuseRes = await executeDesktopBatch(hReuse.deps, [
      { action: "key", key: "Tab" },
      { action: "snapshot" },
    ]);
    expect(reuseRes.status).toBe("ok");
    const snapCalls = hReuse.execs.filter(
      (a) => a.includes("python3") && a.at(-1)?.includes('"op":"snapshot"'),
    );
    expect(snapCalls).toHaveLength(1);
    expect(hReuse.refStore.getLatest(scopeKeyForBox(BOX))?.snapshotId).toBe(
      "s1",
    );
  });

  test("coalesces up to 64 consecutive raw pointer/key/drag/stroke steps into one xdotool exec", async () => {
    const h = makeDeps();
    const secret = "coalesced-s3cr3t-text; $(whoami)";
    const res = await executeDesktopBatch(h.deps, [
      { action: "click", x: 10, y: 20 },
      { action: "key", key: "ctrl+a" },
      { action: "drag", x: 15, y: 25, toX: 55, toY: 65, button: "left" },
      {
        action: "stroke",
        button: "right",
        points: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
          { x: 5, y: 6 },
        ],
      },
      { action: "scroll", direction: "up", amount: 2 },
      { action: "hover", x: 30, y: 40 },
      { action: "type", text: secret },
    ]);
    expect(res.status).toBe("ok");
    expect(res.output).toContain("batch completed (7/7 steps)");
    expect(res.output).not.toContain(secret);
    expect(res.output).toContain(`typed ${secret.length} characters`);

    const xdotoolExecs = h.execs.filter((a) => a.includes("xdotool"));
    expect(xdotoolExecs).toHaveLength(1);
    const argv = xdotoolExecs[0] as string[];
    const xIdx = argv.indexOf("xdotool");
    expect(argv.slice(xIdx + 1)).toEqual([
      "mousemove",
      "10",
      "20",
      "click",
      "--repeat",
      "1",
      "1",
      "key",
      "--clearmodifiers",
      "ctrl+a",
      "mousemove",
      "15",
      "25",
      "mousedown",
      "1",
      "mousemove",
      "55",
      "65",
      "mouseup",
      "1",
      "mousemove",
      "1",
      "2",
      "mousedown",
      "3",
      "mousemove",
      "3",
      "4",
      "mousemove",
      "5",
      "6",
      "mouseup",
      "3",
      "click",
      "--repeat",
      "2",
      "4",
      "mousemove",
      "30",
      "40",
      "type",
      "--clearmodifiers",
      "--delay",
      "12",
      "--",
      secret,
    ]);
    // 64 raw steps also execute in a single coalesced container exec.
    const h64 = makeDeps();
    const steps64 = Array.from({ length: 64 }, (_, i) => ({
      action: "click" as const,
      x: i * 2,
      y: i * 3,
    }));
    const res64 = await executeDesktopBatch(h64.deps, steps64);
    expect(res64.status).toBe("ok");
    expect(res64.output).toContain("batch completed (64/64 steps)");
    expect(h64.execs.filter((a) => a.includes("xdotool"))).toHaveLength(1);

    // 65 steps is rejected by runtime guard too.
    const res65 = await executeDesktopBatch(h64.deps, [
      ...steps64,
      { action: "click", x: 1, y: 1 },
    ]);
    expect(res65.status).toBe("error");
    expect(res65.error?.code).toBe("invalid_args");
  });

  test("breaks coalescing cleanly on ref-targeted steps, wait, screenshot, and after type", async () => {
    const h = makeDeps();
    await executeDesktopAction(h.deps, { action: "snapshot" });
    h.execs.length = 0;

    const res = await executeDesktopBatch(h.deps, [
      { action: "click", x: 10, y: 10 },
      { action: "type", text: "abc" },
      { action: "key", key: "Return" },
      { action: "wait", waitMs: 50 },
      { action: "hover", x: 20, y: 20 },
      { action: "click", ref: "e1" },
      { action: "key", key: "Tab" },
      { action: "screenshot" },
      { action: "key", key: "Escape" },
    ]);
    expect(res.status).toBe("ok");
    expect(res.output).toContain("batch completed (9/9 steps)");
    expect(res.output).not.toContain("abc");
    expect(res.images).toHaveLength(1);

    const xdotoolExecs = h.execs
      .filter((a) => a.includes("xdotool"))
      .map((a) => a.slice(a.indexOf("xdotool") + 1));
    // Chunk 1: click + type (terminated after type so Return is never eaten by xdotool type)
    // Chunk 2: key Return (flushed before wait)
    // Chunk 3: hover (flushed before ref-targeted click [e1], which ran semantically with 0 xdotool)
    // Chunk 4: key Tab (flushed before screenshot)
    // Chunk 5: key Escape (final flush)
    expect(xdotoolExecs).toEqual([
      [
        "mousemove",
        "10",
        "10",
        "click",
        "--repeat",
        "1",
        "1",
        "type",
        "--clearmodifiers",
        "--delay",
        "12",
        "--",
        "abc",
      ],
      ["key", "--clearmodifiers", "Return"],
      ["mousemove", "20", "20"],
      ["key", "--clearmodifiers", "Tab"],
      ["key", "--clearmodifiers", "Escape"],
    ]);
  });

  test("always releases held mouse buttons if a drag or stroke xdotool exec fails", async () => {
    const h = makeDeps({
      xdotoolCode: (argv) => (argv.includes("mousedown") ? 1 : 0),
    });
    const res = await executeDesktopBatch(h.deps, [
      {
        action: "stroke",
        button: "middle",
        points: [
          { x: 5, y: 5 },
          { x: 20, y: 20 },
        ],
      },
      { action: "key", key: "Return" },
    ]);
    expect(res.status).toBe("error");
    expect(res.error?.code).toBe("stroke_failed");

    const xdotoolExecs = h.execs
      .filter((a) => a.includes("xdotool"))
      .map((a) => a.slice(a.indexOf("xdotool") + 1));
    expect(xdotoolExecs).toHaveLength(2);
    expect(xdotoolExecs[0]).toContain("mousedown");
    expect(xdotoolExecs[0]).toContain("mouseup");
    // Cleanup exec explicitly releases button 2 after failure.
    expect(xdotoolExecs[1]).toEqual(["mouseup", "2"]);
  });
});
