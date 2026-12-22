/**
 * The helper's `batch` op (`gui_batch`): up to 128 input steps run atomically in one
 * exchange, with SEC-40 kept live per step instead of per call.
 *
 * - **Before any input:** the whole batch is validated again (the helper does not trust the
 *   node), the window list is read, and every resolvable point is hit-tested — absolute
 *   ones through the grid `transform`, window-relative ones against the window's raw box.
 *   A protected window under any point, a protected target window, or no window list
 *   refuses the batch before a single event is sent.
 * - **During the batch:** the override monitor is checked before every step; the window
 *   list is re-read before every committing step (click, stroke, key, hotkey, type, focus,
 *   arrange) and at least every {@link BATCH_WINDOW_RECHECK_MS} during long strokes and long
 *   typing. A protected window that appears, takes focus or sits under the next point, a
 *   user takeover or the kill switch stops the batch at that step; the stroke's button is
 *   released by the backend's `finally`.
 * - **Counts, never content:** the reply carries step and character counts; typed text is
 *   never echoed back or logged.
 */

import {
  COMMITTING_STEPS,
  checkGuiBatch,
  chunkText,
  isProblem,
  KEYBOARD_STEPS,
  keyboardBeforeFocusChange,
  type ResolvedTransform,
  resolveAbsolute,
  resolveTransform,
  resolveWindowPoint,
  type TargetSpec,
  targetOf,
} from "./batch.ts";
import {
  BATCH_WINDOW_RECHECK_MS,
  DEFAULT_BATCH_DEADLINE_MS,
  DEFAULT_STROKE_STEP_MS,
  type GuiArrangeState,
  type GuiBatchStep,
  type GuiBatchTransform,
  type GuiPace,
  MAX_COORD,
} from "./def.ts";
import type { FrameBufferManager } from "./frame-buffer.ts";
import { windowIsProtected } from "./guard.ts";
import type { GuiBatchCounts, GuiWindow } from "./helper.ts";
import {
  type GuiBackend,
  GuiBackendError,
  type RawWindowGeometry,
  type WindowListing,
} from "./helper-backend.ts";
import type { OverrideMonitor } from "./override.ts";

/** Code points typed per keyboard exchange, so SEC-40 is re-checked during long text. */
const TYPE_CHUNK_CHARS = 64;

export interface BatchRequest {
  id: string;
  steps: GuiBatchStep[];
  pace?: GuiPace | undefined;
  transform?: GuiBatchTransform | undefined;
  timeoutMs?: number | undefined;
  final?:
    | {
        wait?: "none" | "change" | "settle" | undefined;
        waitTimeoutMs?: number | undefined;
        screenshot?: boolean | undefined;
      }
    | undefined;
}

export interface BatchDeps {
  backend: GuiBackend;
  override: OverrideMonitor;
  denyApps: readonly string[];
  frameBuffer: FrameBufferManager;
  signal: AbortSignal;
  /** The helper's own SEC-40-guarded focus (same as the `focus_window` op). */
  focusWindow(windowId: string): Promise<GuiWindow>;
  /** The helper's own SEC-40-guarded arrange (same as the `arrange_window` op). */
  arrangeWindow(windowId: string, state: GuiArrangeState): Promise<GuiWindow>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Stops the batch at the current step with a rule-only code. */
class BatchStop extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BatchStop";
  }
}

type Reply = Record<string, unknown>;
type Point = { x: number; y: number };

function emptyCounts(): GuiBatchCounts {
  return {
    moves: 0,
    clicks: 0,
    strokes: 0,
    strokePoints: 0,
    scrolls: 0,
    keys: 0,
    typedChars: 0,
    sleeps: 0,
    waits: 0,
    focuses: 0,
    arranges: 0,
  };
}

function topWindowAt(
  visible: readonly GuiWindow[],
  x: number,
  y: number,
): GuiWindow | undefined {
  return visible.find(
    (w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
  );
}

function inside(w: GuiWindow, p: Point): boolean {
  return (
    p.x >= w.x && p.x < w.x + w.width && p.y >= w.y && p.y < w.y + w.height
  );
}

function stopCode(error: unknown): string {
  if (error instanceof BatchStop) return error.code;
  if (error instanceof GuiBackendError) return error.code;
  return "unsupported";
}

/** A pointer step's target spec (move, click, scroll). */
function pointerTarget(step: GuiBatchStep): TargetSpec | null {
  if (step.do !== "move" && step.do !== "click" && step.do !== "scroll") {
    return null;
  }
  const spec = targetOf(step, step.do !== "scroll");
  // The batch was validated first: a problem here is a bug, refused all the same.
  if (isProblem(spec)) throw new GuiBackendError("unsupported", spec.code);
  return spec;
}

function usesRawGeometry(step: GuiBatchStep): boolean {
  if (step.do === "stroke") return step.window !== undefined;
  const spec = pointerTarget(step);
  return (
    spec !== null && (spec.kind === "window" || spec.kind === "window_fraction")
  );
}

/**
 * Runs one validated batch. Refusals before any input throw (`GuiBackendError`); a stop
 * after input started is reported in the reply as `stopped: { step, code }`.
 */
export async function runBatch(
  request: BatchRequest,
  deps: BatchDeps,
): Promise<Reply> {
  const { backend, override, denyApps, frameBuffer, signal } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pace = request.pace ?? "normal";
  const steps = request.steps;
  const start = now();
  const deadline = start + (request.timeoutMs ?? DEFAULT_BATCH_DEADLINE_MS);
  const isProt = (w: { app: string; title: string }) =>
    windowIsProtected(w, denyApps);

  // ── Validation (the helper re-checks what the node checked) ──────────────────
  const problem = checkGuiBatch(steps);
  if (problem !== null) {
    throw new GuiBackendError("unsupported", `batch refused: ${problem.code}`);
  }
  const transform: ResolvedTransform = resolveTransform(request.transform);
  const assertOverride = () => {
    const status = override.check();
    if (!status.ok) throw new GuiBackendError(status.code, "override active");
  };
  assertOverride();

  // ── Window list state ────────────────────────────────────────────────────────
  const readList = async (
    list: () => Promise<WindowListing> = () => backend.windows(),
  ): Promise<WindowListing> => {
    try {
      return await list();
    } catch (error) {
      if (
        error instanceof GuiBackendError &&
        (error.code === "kill_switch" || error.code === "user_intervened")
      ) {
        throw error;
      }
      // Fail closed: a batch never runs blind.
      throw new GuiBackendError("no_window_list", "window list unavailable");
    }
  };
  const needsRaw = steps.some(usesRawGeometry);
  const readRaw = async (): Promise<RawWindowGeometry[] | undefined> => {
    if (!needsRaw || backend.rawWindows === undefined) return undefined;
    try {
      return await backend.rawWindows();
    } catch (error) {
      if (error instanceof GuiBackendError && error.code === "unsupported") {
        // No raw source on this desktop: the listed (clipped) box is the geometry.
        return undefined;
      }
      throw new GuiBackendError(
        "no_window_list",
        "raw window list unavailable",
      );
    }
  };

  let listing = await readList();
  let raw = await readRaw();
  let listedAt = now();
  const visible = () => listing.windows.filter((w) => !w.minimized);
  const baselineProtected = new Set(
    visible()
      .filter(isProt)
      .map((w) => w.id),
  );

  /** Re-reads the list; a protected window that newly became visible stops the batch. */
  const refresh = async (
    list?: () => Promise<WindowListing>,
    withRaw = false,
  ): Promise<void> => {
    listing = await readList(list);
    if (withRaw) raw = await readRaw();
    listedAt = now();
    for (const w of visible()) {
      if (isProt(w) && !baselineProtected.has(w.id)) {
        throw new BatchStop("gui_protected_app");
      }
    }
  };

  const checkPoint = (p: Point): void => {
    const top = topWindowAt(visible(), p.x, p.y);
    if (top !== undefined && isProt(top)) {
      throw new BatchStop("gui_protected_app");
    }
  };

  const keyboardGuard = (): void => {
    const vis = visible();
    const focused = vis.find((w) => w.focused);
    if (focused !== undefined) {
      if (isProt(focused)) throw new BatchStop("gui_protected_app");
      return;
    }
    if (vis.some(isProt)) throw new BatchStop("gui_protected_app");
  };

  const namedWindow = (id: string): GuiWindow => {
    const matches = listing.windows.filter((w) => w.id === id);
    const rawMatch = raw?.find((r) => r.id === id);
    if (matches.length > 1)
      throw new GuiBackendError("unsupported", "duplicate id");
    const w = matches[0];
    if (w === undefined) {
      throw new BatchStop(
        rawMatch !== undefined ? "window_offscreen" : "window_not_found",
      );
    }
    if (isProt(w)) throw new BatchStop("gui_protected_app");
    return w;
  };

  /** A window-relative point, resolved now against the raw box (SEC-40 + visibility). */
  const resolveRelative = (
    windowId: string,
    offset:
      | { kind: "px"; dx: number; dy: number }
      | { kind: "fraction"; rx: number; ry: number },
    occlusion: boolean,
  ): Point => {
    const w = namedWindow(windowId);
    const rawBox = raw?.find((r) => r.id === windowId);
    if (w.minimized === true || rawBox?.minimized === true) {
      throw new BatchStop("window_offscreen");
    }
    const p = resolveWindowPoint(rawBox ?? w, offset);
    if (
      p.x < 0 ||
      p.y < 0 ||
      p.x > MAX_COORD ||
      p.y > MAX_COORD ||
      !inside(w, p)
    ) {
      throw new BatchStop("window_offscreen");
    }
    const top = topWindowAt(visible(), p.x, p.y);
    if (top !== undefined && isProt(top))
      throw new BatchStop("gui_protected_app");
    if (occlusion && top?.id !== w.id) throw new BatchStop("target_occluded");
    return p;
  };

  const resolveTarget = (
    spec: TargetSpec,
    occlusion: boolean,
  ): Point | null => {
    switch (spec.kind) {
      case "none":
        return null;
      case "absolute": {
        const p = resolveAbsolute(spec.x, spec.y, transform);
        if (p === null) throw new BatchStop("out_of_bounds");
        return p;
      }
      case "window":
        return resolveRelative(
          spec.window,
          { kind: "px", dx: spec.dx, dy: spec.dy },
          occlusion,
        );
      case "window_fraction":
        return resolveRelative(
          spec.window,
          { kind: "fraction", rx: spec.rx, ry: spec.ry },
          occlusion,
        );
    }
  };

  const resolveStroke = (
    step: Extract<GuiBatchStep, { do: "stroke" }>,
    occlusion: boolean,
  ): Point[] => {
    if (step.window === undefined) {
      return step.points.map(([x = 0, y = 0]) => {
        const p = resolveAbsolute(x, y, transform);
        if (p === null) throw new BatchStop("out_of_bounds");
        return p;
      });
    }
    const fraction = (step.units ?? "px") === "fraction";
    const windowId = step.window;
    return step.points.map(([a = 0, b = 0], i) =>
      resolveRelative(
        windowId,
        fraction
          ? { kind: "fraction", rx: a, ry: b }
          : { kind: "px", dx: Math.round(a), dy: Math.round(b) },
        // Only the press point must land on the target; a drag may cross other windows.
        occlusion && i === 0,
      ),
    );
  };

  // ── Pre-batch: hit-test everything resolvable, before any input ─────────────
  try {
    for (const step of steps) {
      if (step.do === "focus" || step.do === "arrange") {
        namedWindow(step.window);
        continue;
      }
      if (step.do === "stroke") {
        if (step.window !== undefined) {
          const w = namedWindow(step.window);
          // A minimized target may be restored by an earlier step: checked again then.
          if (w.minimized === true) continue;
          // Occlusion and visibility are step-time rules; protection is checked now.
          for (const p of resolveStrokeLenient(step)) checkPoint(p);
          continue;
        }
        for (const p of resolveStroke(step, false)) checkPoint(p);
        continue;
      }
      const spec = pointerTarget(step);
      if (spec === null) continue;
      if (spec.kind === "absolute") {
        const p = resolveTarget(spec, false);
        if (p !== null) checkPoint(p);
      } else if (spec.kind === "window" || spec.kind === "window_fraction") {
        const w = namedWindow(spec.window);
        if (w.minimized === true) continue;
        const p = lenientRelative(spec);
        if (p !== null) checkPoint(p);
      } else if (step.do === "scroll" && visible().some(isProt)) {
        // A scroll with no position lands wherever the pointer is.
        throw new BatchStop("gui_protected_app");
      }
    }
    if (keyboardBeforeFocusChange(steps)) keyboardGuard();
  } catch (error) {
    if (error instanceof BatchStop) {
      throw new GuiBackendError(
        error.code as GuiBackendError["code"],
        "batch refused before input",
      );
    }
    throw error;
  }

  /** Pre-batch resolution of a window-relative point without visibility rules. */
  function lenientRelative(
    spec: Extract<TargetSpec, { kind: "window" | "window_fraction" }>,
  ): Point | null {
    const w = listing.windows.find((x) => x.id === spec.window);
    const box = raw?.find((r) => r.id === spec.window) ?? w;
    if (box === undefined) return null;
    const p = resolveWindowPoint(
      box,
      spec.kind === "window"
        ? { kind: "px", dx: spec.dx, dy: spec.dy }
        : { kind: "fraction", rx: spec.rx, ry: spec.ry },
    );
    return p.x < 0 || p.y < 0 ? null : p;
  }

  function resolveStrokeLenient(
    step: Extract<GuiBatchStep, { do: "stroke" }>,
  ): Point[] {
    const windowId = step.window ?? "";
    const fraction = (step.units ?? "px") === "fraction";
    const out: Point[] = [];
    for (const [a = 0, b = 0] of step.points) {
      const p = lenientRelative(
        fraction
          ? { kind: "window_fraction", window: windowId, rx: a, ry: b }
          : {
              kind: "window",
              window: windowId,
              dx: Math.round(a),
              dy: Math.round(b),
            },
      );
      if (p !== null) out.push(p);
    }
    return out;
  }

  // ── Run ──────────────────────────────────────────────────────────────────────
  const counts = emptyCounts();
  const arranged: Record<string, unknown>[] = [];
  let completed = 0;
  let stopped: { step: number; code: string } | undefined;

  const checkAlive = (): void => {
    if (signal.aborted) throw new BatchStop("aborted");
    if (now() > deadline) throw new BatchStop("batch_deadline");
    assertOverride();
  };

  const abortableSleep = async (ms: number): Promise<void> => {
    if (ms <= 0) return;
    if (signal.aborted) throw new BatchStop("aborted");
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new BatchStop("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([sleep(ms), aborted]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  };

  frameBuffer.markActionBaseline();
  try {
    for (const step of steps) {
      checkAlive();
      if (
        COMMITTING_STEPS.has(step.do) ||
        usesRawGeometry(step) ||
        now() - listedAt >= BATCH_WINDOW_RECHECK_MS
      ) {
        await refresh(undefined, usesRawGeometry(step));
      }
      if (KEYBOARD_STEPS.has(step.do)) keyboardGuard();
      switch (step.do) {
        case "move":
        case "click": {
          const spec = pointerTarget(step);
          const p =
            spec === null ? null : resolveTarget(spec, step.do === "click");
          if (p === null) throw new BatchStop("unsupported");
          checkPoint(p);
          const button = step.do === "click" ? (step.button ?? "left") : "left";
          const clicks = step.do === "click" ? (step.count ?? 1) : 0;
          if (step.do === "move") {
            const at = await backend.mouse(
              {
                id: request.id,
                op: "mouse",
                action: "move",
                x: p.x,
                y: p.y,
                button,
              },
              { pace },
            );
            override.recordBotPointer(at.x, at.y);
            counts.moves += 1;
            break;
          }
          // count 2 is the desktop's own double-click; 3 adds one more click in time.
          const first = clicks >= 2 ? "double_click" : "click";
          let at = await backend.mouse(
            {
              id: request.id,
              op: "mouse",
              action: first,
              x: p.x,
              y: p.y,
              button,
            },
            { pace },
          );
          override.recordBotPointer(at.x, at.y);
          if (clicks === 3) {
            checkAlive();
            // The third click commits too: re-read the windows and re-hit-test it.
            await refresh();
            checkPoint(p);
            at = await backend.mouse(
              {
                id: request.id,
                op: "mouse",
                action: "click",
                x: p.x,
                y: p.y,
                button,
              },
              { pace },
            );
            override.recordBotPointer(at.x, at.y);
          }
          counts.clicks += 1;
          break;
        }
        case "scroll": {
          const spec = pointerTarget(step);
          const p = spec === null ? null : resolveTarget(spec, false);
          if (p !== null) checkPoint(p);
          else if (visible().some(isProt))
            throw new BatchStop("gui_protected_app");
          const at = await backend.mouse(
            {
              id: request.id,
              op: "mouse",
              action: "scroll",
              ...(p !== null ? { x: p.x, y: p.y } : {}),
              ...(step.scrollX !== undefined ? { dx: step.scrollX } : {}),
              ...(step.scrollY !== undefined ? { dy: step.scrollY } : {}),
              button: "left",
            },
            { pace },
          );
          override.recordBotPointer(at.x, at.y);
          counts.scrolls += 1;
          break;
        }
        case "stroke": {
          if (backend.stroke === undefined) throw new BatchStop("unsupported");
          const points = resolveStroke(step, true);
          for (const p of points) checkPoint(p);
          await backend.stroke(
            {
              points,
              button: step.button ?? "left",
              stepMs: step.stepMs ?? DEFAULT_STROKE_STEP_MS,
            },
            {
              beforePoint: async (x, y, _index, listWindows) => {
                checkAlive();
                if (now() - listedAt >= BATCH_WINDOW_RECHECK_MS) {
                  if (backend.pointerPosition !== undefined) {
                    const live = await backend.pointerPosition();
                    const drift = override.checkPointerDrift(live.x, live.y);
                    if (!drift.ok) throw new BatchStop("user_intervened");
                  }
                  await refresh(listWindows);
                }
                checkPoint({ x, y });
              },
              afterPoint: (x, y) => {
                // X11 drift: every injected point is the bot's, never the user's.
                override.recordBotPointer(x, y);
              },
            },
            { pace },
          );
          counts.strokes += 1;
          counts.strokePoints += points.length;
          break;
        }
        case "key": {
          const repeat = step.repeat ?? 1;
          for (let r = 0; r < repeat; r += 1) {
            if (r > 0) {
              checkAlive();
              if (now() - listedAt >= BATCH_WINDOW_RECHECK_MS) {
                await refresh();
                keyboardGuard();
              }
            }
            await backend.keyboard(
              {
                id: request.id,
                op: "keyboard",
                action: "press",
                key: step.key,
              },
              { pace },
            );
            counts.keys += 1;
          }
          break;
        }
        case "hotkey": {
          await backend.keyboard(
            {
              id: request.id,
              op: "keyboard",
              action: "hotkey",
              keys: step.keys,
            },
            { pace },
          );
          counts.keys += 1;
          break;
        }
        case "type": {
          for (const [c, chunk] of chunkText(
            step.text,
            TYPE_CHUNK_CHARS,
          ).entries()) {
            if (c > 0) {
              checkAlive();
              if (now() - listedAt >= BATCH_WINDOW_RECHECK_MS) {
                await refresh();
                keyboardGuard();
              }
            }
            await backend.keyboard(
              { id: request.id, op: "keyboard", action: "type", text: chunk },
              { pace },
            );
            counts.typedChars += [...chunk].length;
          }
          break;
        }
        case "sleep": {
          if (now() + step.ms > deadline) throw new BatchStop("batch_deadline");
          await abortableSleep(step.ms);
          counts.sleeps += 1;
          break;
        }
        case "wait": {
          const remaining = deadline - now();
          if (remaining < 100) throw new BatchStop("batch_deadline");
          const res = await frameBuffer.waitScreen({
            mode: step.mode,
            timeoutMs: Math.min(step.timeoutMs ?? 3_000, remaining),
            signal,
          });
          res.frame.png.fill(0);
          res.frame.lumaDigest?.fill(0);
          frameBuffer.markActionBaseline();
          counts.waits += 1;
          break;
        }
        case "focus": {
          namedWindow(step.window);
          await deps.focusWindow(step.window);
          counts.focuses += 1;
          break;
        }
        case "arrange": {
          namedWindow(step.window);
          const w = await deps.arrangeWindow(step.window, step.state);
          arranged.push({
            id: w.id,
            state: step.state,
            x: w.x,
            y: w.y,
            width: w.width,
            height: w.height,
          });
          counts.arranges += 1;
          break;
        }
      }
      completed += 1;
    }
  } catch (error) {
    stopped = { step: completed + 1, code: stopCode(error) };
  }

  // ── Final settle / screenshot, only for a batch that ran to the end ──────────
  let final: Record<string, unknown> | undefined;
  const fin = request.final;
  const finalWait =
    fin?.wait === "change" || fin?.wait === "settle" ? fin.wait : undefined;
  if (
    stopped === undefined &&
    (finalWait !== undefined || fin?.screenshot === true)
  ) {
    try {
      if (finalWait !== undefined) {
        const res = await frameBuffer.waitScreen({
          mode: finalWait,
          ...(fin?.waitTimeoutMs !== undefined
            ? { timeoutMs: fin.waitTimeoutMs }
            : {}),
          signal,
        });
        final = {
          mode: finalWait,
          settled: res.settled,
          changed: res.changed,
          diffPct: res.diffPct,
          elapsedMs: res.elapsedMs,
          width: res.frame.width,
          height: res.frame.height,
          ...(res.frame.display !== undefined
            ? { display: res.frame.display }
            : {}),
          ...(fin?.screenshot === true
            ? { png: Buffer.from(res.frame.png).toString("base64") }
            : {}),
        };
        res.frame.png.fill(0);
        res.frame.lumaDigest?.fill(0);
      } else {
        const frame = await frameBuffer.captureGuarded();
        final = {
          width: frame.width,
          height: frame.height,
          ...(frame.display !== undefined ? { display: frame.display } : {}),
          png: Buffer.from(frame.png).toString("base64"),
        };
        frame.png.fill(0);
        frame.lumaDigest?.fill(0);
      }
    } catch (error) {
      final = { error: stopCode(error) };
    }
  }

  return {
    id: request.id,
    ok: true,
    total: steps.length,
    completed,
    ...(stopped !== undefined ? { stopped } : {}),
    counts,
    elapsedMs: Math.max(0, Math.round(now() - start)),
    ...(arranged.length > 0 ? { arranged } : {}),
    ...(final !== undefined ? { final } : {}),
  };
}
