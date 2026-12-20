/**
 * Semantic desktop box actions: AT-SPI2/X11 `snapshot`, `ref`-targeted
 * `click`/`type`/`focus`/`select`/`hover` with live re-verification, `annotate: true`
 * SoM screenshots, read-only `guide`, bounded `wait`, and max-8-step guarded `batch`.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopBoxId } from "@bokybot/protocol";
import {
  type A11yNode,
  annotatePng,
  boundsCenter,
  computeFrameLumaDigest,
  DEFAULT_MAX_CENTER_DRIFT_PX,
  diffFrameLuma,
  diffSnapshots,
  formatSnapshot,
  type InvokeMode,
  matchLiveNode,
  type OverlayBox,
  type RefId,
  type RefStore,
  type SnapshotId,
  type SnapshotRecord,
} from "../a11y/index.ts";
import type { ToolOutput } from "../registry.ts";
import { catArgv, rmArgv, screenshotArgv, xdotoolArgv } from "./argv.ts";
import { actBoxSemantic, captureBoxSnapshot } from "./box-a11y.ts";
import { type DesktopBatchStep, MAX_PNG_BYTES } from "./def.ts";
import type { DesktopManager } from "./manager.ts";

export interface DesktopActionDeps {
  manager: DesktopManager;
  boxId: DesktopBoxId;
  display: string;
  callId: string;
  signal: AbortSignal;
  screenshotDir?: string | undefined;
  refStore: RefStore;
  redact?: ((text: string) => string) | undefined;
}

export interface DesktopStepInput {
  action:
    | "snapshot"
    | "screenshot"
    | "click"
    | "type"
    | "key"
    | "scroll"
    | "focus"
    | "select"
    | "hover"
    | "guide"
    | "wait";
  ref?: RefId | undefined;
  snapshotId?: SnapshotId | undefined;
  invoke?: InvokeMode | undefined;
  annotate?: boolean | undefined;
  interactiveOnly?: boolean | undefined;
  maxRefs?: number | undefined;
  waitMs?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  button?: "left" | "right" | "middle" | undefined;
  double?: boolean | undefined;
  text?: string | undefined;
  key?: string | undefined;
  direction?: "up" | "down" | undefined;
  amount?: number | undefined;
}

const fail = (code: string, message: string): ToolOutput => ({
  status: "error",
  output: "",
  error: { code, message },
});

const ok = (output: string): ToolOutput => ({ status: "ok", output });

export const scopeKeyForBox = (boxId: DesktopBoxId): string =>
  `desktop:${boxId}`;

/** PNG magic and its IHDR size; null for anything else (a text error page, an empty file). */
export function pngSize(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function buttonNumber(button: "left" | "right" | "middle"): number {
  return button === "left" ? 1 : button === "middle" ? 2 : 3;
}

let shotDir: Promise<string> | undefined;
async function hostScreenshotPath(
  directory: string | undefined,
  callId: string,
  suffix = "",
): Promise<string> {
  const file = `${callId.replace(/[^A-Za-z0-9_-]/g, "_")}${suffix}.png`;
  if (directory !== undefined) return join(directory, file);
  shotDir ??= mkdtemp(join(tmpdir(), "bokybot-desktop-"));
  const dir = await shotDir.catch((error) => {
    shotDir = undefined;
    throw error;
  });
  return join(dir, file);
}

function waitOrAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function captureRawPng(
  deps: DesktopActionDeps,
  suffix = "",
): Promise<
  | {
      ok: true;
      bytes: Uint8Array;
      size: { width: number; height: number };
      lumaDigest?: Uint8Array;
    }
  | { ok: false; result: ToolOutput }
> {
  const safeId = `${deps.callId.replace(/[^A-Za-z0-9_-]/g, "_")}${suffix}`;
  const inBox = `/tmp/bokybot-desktop-${safeId}.png`;
  const shot = await deps.manager.exec(
    deps.boxId,
    screenshotArgv(deps.boxId, inBox, deps.display),
    deps.signal,
  );
  if (shot.code !== 0) {
    return {
      ok: false,
      result: fail(
        "screenshot_failed",
        "The desktop did not take a screenshot.",
      ),
    };
  }
  const read = await deps.manager.exec(
    deps.boxId,
    catArgv(deps.boxId, inBox),
    deps.signal,
  );
  await deps.manager
    .exec(deps.boxId, rmArgv(deps.boxId, inBox), deps.signal)
    .catch(() => undefined);
  const size = pngSize(read.stdout);
  if (read.code !== 0 || size === null) {
    return {
      ok: false,
      result: fail(
        "screenshot_failed",
        "The desktop did not take a screenshot.",
      ),
    };
  }
  if (read.stdout.byteLength > MAX_PNG_BYTES) {
    return {
      ok: false,
      result: fail("too_large", "The screenshot is larger than BokyBot keeps."),
    };
  }
  const lumaDigest = computeFrameLumaDigest(read.stdout);
  return {
    ok: true,
    bytes: read.stdout,
    size,
    ...(lumaDigest !== undefined ? { lumaDigest } : {}),
  };
}

async function takeAndStoreSnapshot(
  deps: DesktopActionDeps,
  opts: {
    interactiveOnly?: boolean | undefined;
    maxRefs?: number | undefined;
    lumaDigest?: Uint8Array | undefined;
  } = {},
): Promise<
  | { ok: true; record: SnapshotRecord; backend: string }
  | { ok: false; result: ToolOutput }
> {
  const snap = await captureBoxSnapshot(
    deps.manager,
    deps.boxId,
    deps.display,
    {
      interactiveOnly: opts.interactiveOnly ?? true,
      ...(opts.maxRefs !== undefined ? { maxRefs: opts.maxRefs } : {}),
      ...(deps.redact !== undefined ? { redact: deps.redact } : {}),
      signal: deps.signal,
    },
  );
  if (!snap.ok) {
    return { ok: false, result: fail(snap.code, snap.message) };
  }
  const record = deps.refStore.putSnapshot({
    scopeKey: scopeKeyForBox(deps.boxId),
    ...(snap.viewport !== undefined ? { viewport: snap.viewport } : {}),
    windows: snap.windows,
    nodes: snap.nodes,
    ...(opts.maxRefs !== undefined ? { maxRefs: opts.maxRefs } : {}),
    ...(opts.lumaDigest !== undefined ? { lumaDigest: opts.lumaDigest } : {}),
  });
  return { ok: true, record, backend: snap.backend };
}

/**
 * Resolves `ref` against `RefStore` and re-fetches a live snapshot to re-verify via
 * `matchLiveNode`. Fails closed with `stale_ref` if the element vanished or drifted
 * beyond `DEFAULT_MAX_CENTER_DRIFT_PX` (160px).
 */
async function resolveAndVerifyRef(
  deps: DesktopActionDeps,
  ref: RefId,
  snapshotId?: SnapshotId,
): Promise<
  | {
      ok: true;
      liveNode: A11yNode;
      role: string;
      name: string;
    }
  | { ok: false; result: ToolOutput }
> {
  const scopeKey = scopeKeyForBox(deps.boxId);
  const resolved = deps.refStore.resolveRef(scopeKey, ref, {
    ...(snapshotId !== undefined ? { snapshotId } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, result: fail(resolved.code, resolved.message) };
  }
  const live = await captureBoxSnapshot(
    deps.manager,
    deps.boxId,
    deps.display,
    {
      interactiveOnly: false,
      maxRefs: 500,
      ...(deps.redact !== undefined ? { redact: deps.redact } : {}),
      signal: deps.signal,
    },
  );
  if (!live.ok) {
    return {
      ok: false,
      result: fail(
        "stale_ref",
        "Could not re-verify that element; take a fresh snapshot.",
      ),
    };
  }
  const matched = matchLiveNode(resolved.entry, live.nodes, {
    maxCenterDriftPx: DEFAULT_MAX_CENTER_DRIFT_PX,
    ...(deps.redact !== undefined ? { redact: deps.redact } : {}),
  });
  if (!matched.ok) {
    return { ok: false, result: fail(matched.code, matched.message) };
  }
  return {
    ok: true,
    liveNode: matched.node,
    role: resolved.entry.role,
    name: resolved.entry.name,
  };
}

function overlayBoxesFromRecord(record: SnapshotRecord): OverlayBox[] {
  const boxes: OverlayBox[] = [];
  for (const entry of record.entries) {
    if (entry.bounds === undefined) continue;
    if (entry.bounds.width <= 0 || entry.bounds.height <= 0) continue;
    boxes.push({ ref: entry.ref, bounds: entry.bounds });
  }
  return boxes;
}

async function runScreenshot(
  deps: DesktopActionDeps,
  input: DesktopStepInput,
  suffix = "",
): Promise<ToolOutput> {
  const captured = await captureRawPng(deps, suffix);
  if (!captured.ok) return captured.result;

  let finalBytes = captured.bytes;
  let note = "";

  if (input.annotate === true) {
    const snap = await takeAndStoreSnapshot(deps, {
      interactiveOnly: input.interactiveOnly ?? true,
      maxRefs: input.maxRefs,
      lumaDigest: captured.lumaDigest,
    });
    const boxes = snap.ok ? overlayBoxesFromRecord(snap.record) : [];
    const annotated = annotatePng(captured.bytes, {
      mode: "som",
      boxes,
      gridStepPx: 200,
    });
    if (annotated.annotated && annotated.png.byteLength <= MAX_PNG_BYTES) {
      finalBytes = annotated.png;
      note =
        boxes.length > 0 && snap.ok
          ? `, annotated ${boxes.length} refs (${snap.record.snapshotId})`
          : ", annotated 200px grid";
    }
  }

  const path = await hostScreenshotPath(
    deps.screenshotDir,
    deps.callId,
    suffix,
  );
  await writeFile(path, finalBytes, { mode: 0o600 });
  return {
    status: "ok",
    output: `screenshot of the desktop (${captured.size.width}×${captured.size.height}${note}), saved to ${path}`,
    images: [{ path, mediaType: "image/png", name: "desktop.png" }],
  };
}

async function runGuide(
  deps: DesktopActionDeps,
  input: DesktopStepInput,
): Promise<ToolOutput> {
  let box: OverlayBox | undefined;
  let point: { x: number; y: number } | undefined;
  let label = "";
  let description = "";

  if (input.ref !== undefined) {
    const verified = await resolveAndVerifyRef(
      deps,
      input.ref,
      input.snapshotId,
    );
    if (!verified.ok) return verified.result;
    if (verified.liveNode.bounds !== undefined) {
      const b = verified.liveNode.bounds;
      box = { ref: input.ref, bounds: b, label: `[${input.ref}]` };
      point = boundsCenter(b);
      description = `guide verified [${input.ref}] ${verified.role} "${verified.name}" at (${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}) center (${point.x}, ${point.y})`;
    } else {
      description = `guide verified [${input.ref}] ${verified.role} "${verified.name}" (no screen bounds reported)`;
    }
    label = `[${input.ref}]`;
  } else if (input.x !== undefined && input.y !== undefined) {
    point = { x: input.x, y: input.y };
    label = `(${input.x},${input.y})`;
    description = `guide target at (${input.x}, ${input.y})`;
  } else {
    return fail("invalid_args", "guide needs ref or x and y.");
  }

  const captured = await captureRawPng(deps, "-guide");
  if (!captured.ok) return captured.result;

  let finalBytes = captured.bytes;
  if (box !== undefined || point !== undefined) {
    const annotated = annotatePng(
      captured.bytes,
      box !== undefined
        ? { mode: "guide", box, label }
        : { mode: "guide", point: point as { x: number; y: number }, label },
    );
    if (annotated.annotated && annotated.png.byteLength <= MAX_PNG_BYTES) {
      finalBytes = annotated.png;
    }
  }

  const path = await hostScreenshotPath(
    deps.screenshotDir,
    deps.callId,
    "-guide",
  );
  await writeFile(path, finalBytes, { mode: 0o600 });
  return {
    status: "ok",
    output: `${description}; saved guide image to ${path} (read-only, no input sent)`,
    images: [{ path, mediaType: "image/png", name: "desktop-guide.png" }],
  };
}

async function execPointerClick(
  deps: DesktopActionDeps,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  doubleClick: boolean,
): Promise<ToolOutput> {
  const repeat = doubleClick ? "2" : "1";
  const argv = xdotoolArgv(deps.boxId, deps.display, [
    "mousemove",
    String(x),
    String(y),
    "click",
    "--repeat",
    repeat,
    String(buttonNumber(button)),
  ]);
  const res = await deps.manager.exec(deps.boxId, argv, deps.signal);
  if (res.code !== 0) {
    return fail("click_failed", "The click did not reach the desktop.");
  }
  return ok(`clicked ${doubleClick ? "twice " : ""}at (${x}, ${y})`);
}

async function execPointerHover(
  deps: DesktopActionDeps,
  x: number,
  y: number,
): Promise<ToolOutput> {
  const argv = xdotoolArgv(deps.boxId, deps.display, [
    "mousemove",
    String(x),
    String(y),
  ]);
  const res = await deps.manager.exec(deps.boxId, argv, deps.signal);
  if (res.code !== 0) {
    return fail("hover_failed", "The pointer did not reach the desktop.");
  }
  return ok(`hovered at (${x}, ${y})`);
}

async function execPointerType(
  deps: DesktopActionDeps,
  text: string,
): Promise<ToolOutput> {
  const count = [...text].length;
  const argv = xdotoolArgv(deps.boxId, deps.display, [
    "type",
    "--clearmodifiers",
    "--delay",
    "12",
    "--",
    text,
  ]);
  const res = await deps.manager.exec(deps.boxId, argv, deps.signal);
  if (res.code !== 0) {
    return fail("type_failed", "The text did not reach the desktop.");
  }
  return ok(`typed ${count} character${count === 1 ? "" : "s"}`);
}

async function runTargetedAction(
  deps: DesktopActionDeps,
  kind: "click" | "type" | "focus" | "select" | "hover",
  input: DesktopStepInput,
): Promise<ToolOutput> {
  const invoke: InvokeMode = input.invoke ?? "auto";
  if (kind === "type" && input.text === undefined) {
    return fail("invalid_args", "Typing needs text.");
  }

  if (input.ref !== undefined) {
    const verified = await resolveAndVerifyRef(
      deps,
      input.ref,
      input.snapshotId,
    );
    if (!verified.ok) return verified.result;
    const handle = verified.liveNode.backendHandle;
    let semanticBounds = verified.liveNode.bounds;

    if (invoke !== "pointer" && handle?.kind === "box-atspi") {
      const sem = await actBoxSemantic(
        deps.manager,
        deps.boxId,
        deps.display,
        {
          handle,
          kind,
          ...(kind === "type" && input.text !== undefined
            ? { text: input.text }
            : {}),
        },
        deps.signal,
      );
      if (sem.acted) {
        if (kind === "type" && input.text !== undefined) {
          const count = [...input.text].length;
          return ok(
            `typed ${count} character${count === 1 ? "" : "s"} into [${input.ref}] (semantic)`,
          );
        }
        return ok(`${kind} [${input.ref}] (semantic)`);
      }
      if (invoke === "semantic") {
        return fail(
          "semantic_failed",
          `Could not perform ${kind} semantically on [${input.ref}] (${sem.reason}).`,
        );
      }
      if (sem.bounds !== undefined) semanticBounds = sem.bounds;
    } else if (invoke === "semantic") {
      return fail(
        "semantic_failed",
        `Ref [${input.ref}] has no semantic AT-SPI2 handle.`,
      );
    }

    if (semanticBounds === undefined) {
      return fail(
        "no_bounds",
        `Element [${input.ref}] has no visible bounds for pointer fallback.`,
      );
    }
    const { x, y } = boundsCenter(semanticBounds);
    if (kind === "hover") return await execPointerHover(deps, x, y);
    if (kind === "type" && input.text !== undefined) {
      const focused = await execPointerClick(deps, x, y, "left", false);
      if (focused.status !== "ok") return focused;
      return await execPointerType(deps, input.text);
    }
    return await execPointerClick(
      deps,
      x,
      y,
      kind === "click" ? (input.button ?? "left") : "left",
      kind === "click" && input.double === true,
    );
  }

  // Coordinate-based fallback / direct mode
  if (kind === "type" && input.text !== undefined) {
    return await execPointerType(deps, input.text);
  }
  if (input.x === undefined || input.y === undefined) {
    return fail("invalid_args", `${kind} needs ref or x and y.`);
  }
  if (kind === "hover") return await execPointerHover(deps, input.x, input.y);
  return await execPointerClick(
    deps,
    input.x,
    input.y,
    kind === "click" ? (input.button ?? "left") : "left",
    kind === "click" && input.double === true,
  );
}

/** Executes a single non-lifecycle desktop action (`snapshot`, `screenshot`, `click`, etc.). */
export async function executeDesktopAction(
  deps: DesktopActionDeps,
  input: DesktopStepInput,
  suffix = "",
): Promise<ToolOutput> {
  if (deps.signal.aborted) {
    return { status: "cancelled", output: "" };
  }
  switch (input.action) {
    case "snapshot": {
      const snap = await takeAndStoreSnapshot(deps, {
        interactiveOnly: input.interactiveOnly ?? true,
        maxRefs: input.maxRefs,
      });
      if (!snap.ok) return snap.result;
      const headerNote =
        snap.backend === "x11"
          ? "AT-SPI2 returned no controls; showing X11 window metadata"
          : undefined;
      return ok(
        formatSnapshot(snap.record, {
          ...(input.maxRefs !== undefined ? { maxRefs: input.maxRefs } : {}),
          ...(headerNote !== undefined ? { headerNote } : {}),
        }),
      );
    }
    case "screenshot":
      return await runScreenshot(deps, input, suffix);
    case "guide":
      return await runGuide(deps, input);
    case "wait": {
      const ms = input.waitMs ?? 500;
      const completed = await waitOrAbort(ms, deps.signal);
      if (!completed) {
        return { status: "cancelled", output: "" };
      }
      return ok(`waited ${ms} ms`);
    }
    case "click":
    case "type":
    case "focus":
    case "select":
    case "hover":
      return await runTargetedAction(deps, input.action, input);
    case "key": {
      if (input.key === undefined) {
        return fail("invalid_args", "A key press needs a key.");
      }
      const argv = xdotoolArgv(deps.boxId, deps.display, [
        "key",
        "--clearmodifiers",
        input.key,
      ]);
      const result = await deps.manager.exec(deps.boxId, argv, deps.signal);
      if (result.code !== 0) {
        return fail("key_failed", "The key did not reach the desktop.");
      }
      return ok(`pressed ${input.key}`);
    }
    case "scroll": {
      const notches = input.amount ?? 3;
      const button = (input.direction ?? "down") === "up" ? "4" : "5";
      const argv = xdotoolArgv(deps.boxId, deps.display, [
        "click",
        "--repeat",
        String(notches),
        button,
      ]);
      const result = await deps.manager.exec(deps.boxId, argv, deps.signal);
      if (result.code !== 0) {
        return fail("scroll_failed", "The scroll did not reach the desktop.");
      }
      return ok(
        `scrolled ${input.direction ?? "down"} ${notches} notch${notches === 1 ? "" : "es"}`,
      );
    }
  }
}

/**
 * Executes up to 8 guarded desktop steps sequentially, checking `signal.aborted` before
 * every step, stopping on first error or `stale_ref`, never echoing typed text, and
 * attaching a post-batch `diffSnapshots` / `diffFrameLuma` summary.
 */
export async function executeDesktopBatch(
  deps: DesktopActionDeps,
  steps: readonly DesktopBatchStep[],
): Promise<ToolOutput> {
  if (steps.length === 0 || steps.length > 8) {
    return fail("invalid_args", "batch needs between 1 and 8 steps.");
  }
  if (deps.signal.aborted) {
    return { status: "cancelled", output: "" };
  }
  const scopeKey = scopeKeyForBox(deps.boxId);
  const beforeSnap = deps.refStore.getLatest(scopeKey);
  const beforeFrame = await captureRawPng(deps, "-before");
  const beforeLuma = beforeFrame.ok ? beforeFrame.lumaDigest : undefined;

  const lines: string[] = [];
  const images: NonNullable<ToolOutput["images"]> = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] as DesktopBatchStep;
    if (deps.signal.aborted) {
      const msg = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      return {
        status: "cancelled",
        output: `${msg}step ${i + 1} (${step.action}): cancelled`,
        ...(images.length > 0 ? { images } : {}),
      };
    }

    const res = await executeDesktopAction(deps, step, `-b${i + 1}`);
    if (res.images !== undefined && res.images.length > 0) {
      images.push(...res.images);
    }
    if (res.status === "cancelled") {
      lines.push(`step ${i + 1} (${step.action}): cancelled`);
      return {
        status: "cancelled",
        output: lines.join("\n"),
        ...(images.length > 0 ? { images } : {}),
      };
    }
    if (res.status !== "ok") {
      const code = res.error?.code ?? "step_failed";
      lines.push(
        `step ${i + 1} (${step.action}): error [${code}] ${res.error?.message ?? "failed"}`,
      );
      return {
        status: "error",
        output: `batch stopped at step ${i + 1}/${steps.length}\n${lines.join("\n")}`,
        error: res.error ?? { code, message: `Step ${i + 1} failed.` },
        ...(images.length > 0 ? { images } : {}),
      };
    }
    // Keep typed text strictly un-echoed: `executeDesktopAction` only emits char counts.
    lines.push(`step ${i + 1} (${step.action}): ${res.output}`);
  }

  let diffText = "";
  const afterFrame = await captureRawPng(deps, "-after");
  const afterLuma = afterFrame.ok ? afterFrame.lumaDigest : undefined;
  const visualDiff = diffFrameLuma(beforeLuma, afterLuma);

  const lastStep = steps[steps.length - 1];
  const reusedFinalSnapshot =
    lastStep?.action === "snapshot" ||
    (lastStep?.action === "screenshot" && lastStep.annotate === true);

  let afterSnap: SnapshotRecord | undefined = reusedFinalSnapshot
    ? deps.refStore.getLatest(scopeKey)
    : undefined;
  if (afterSnap === undefined) {
    const afterSnapRes = await takeAndStoreSnapshot(deps, {
      interactiveOnly: true,
      ...(afterLuma !== undefined ? { lumaDigest: afterLuma } : {}),
    });
    if (afterSnapRes.ok) afterSnap = afterSnapRes.record;
  }

  if (afterSnap !== undefined) {
    diffText = diffSnapshots(beforeSnap, afterSnap, visualDiff).summary;
  } else if (visualDiff !== undefined) {
    diffText = `visual diff ${visualDiff}%`;
  }

  const header = `batch completed (${steps.length}/${steps.length} steps)`;
  const footer = diffText !== "" ? `\ndiff: ${diffText}` : "";
  return {
    status: "ok",
    output: `${header}\n${lines.join("\n")}${footer}`,
    ...(images.length > 0 ? { images } : {}),
  };
}
