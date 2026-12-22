/**
 * Host GUI accessibility orchestration: `gui_windows(mode="tree")`, `RefStore` lifecycle,
 * SoM & Guide PNG annotation, read-only `gui_mouse(action="guide")`, and TOCTOU-guarded
 * semantic/pointer `ref` invocation for `gui_mouse` and `gui_keyboard`.
 *
 * Security invariants preserved on every path:
 * - Protected apps (`windowIsProtected`) are stripped twice (helper server + node) and
 *   NEVER included in snapshots or annotated overlays.
 * - Password field values are stripped via `../a11y/index.ts`; typed text is counted,
 *   never echoed.
 * - Every `ref` action re-verifies BOTH the target app/title AND live `windowAt` at live
 *   bounds inside the same `serialize()` slot, blocking TOCTOU vault pop-overs with
 *   `gui_protected_app`.
 * - `gui_mouse(action="guide")` is strictly read-only (zero pointer injection) and gated
 *   by `screenshotGuard`.
 */
import { randomUUID } from "node:crypto";
import { LIMITS } from "@bokybot/protocol";
import {
  type A11yBounds,
  type A11yNode,
  type A11yViewport,
  type A11yWindowHeader,
  annotatePng,
  cleanA11yText,
  formatSnapshot,
  type InvokeMode,
  MAX_NAME_CHARS,
  matchLiveNode,
  type OverlayBox,
  type RefEntry,
  type RefId,
  type RefStore,
  type SnapshotId,
} from "../a11y/index.ts";
import type { ToolOutput } from "../registry.ts";
import {
  type GuiButton,
  type GuiKeyboardAction,
  type GuiMouseInjectAction,
  MAX_PNG_BYTES,
} from "./def.ts";
import { filterGuiA11yNodes, windowIsProtected } from "./guard.ts";
import {
  callHelper,
  type GuiA11yHandle,
  type GuiDisplay,
  type GuiWindow,
  type HelperTransport,
} from "./helper.ts";

export { filterGuiA11yNodes } from "./guard.ts";

export const GUI_A11Y_SCOPE = "gui:host:default";

/** Per-bot `RefStore` scope key so distinct bots on the same node never share GUI refs. */
export function guiA11yScope(botId?: string): string {
  return `gui:host:${botId ?? "default"}`;
}

const ON_SCREEN_MSG =
  "gui: a password manager or banking app is on screen; minimize it first";
const PROTECTED_TARGET_MSG =
  "gui: that control belongs to a password manager or banking app";
const BAD_REPLY_MSG =
  "gui: the helper's reply didn't match what this node expects";

/** Non-fallback refusal codes: must halt immediately without falling back to pointer input. */
const HARD_STOP_CODES = new Set([
  "user_intervened",
  "kill_switch",
  "gui_protected_app",
]);

export interface HelperExchange {
  readonly endpoint: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly transport: HelperTransport;
}

function fail(code: string, message: string): ToolOutput {
  return { status: "error", output: "", error: { code, message } };
}

function windowAtLocal(
  visible: readonly GuiWindow[],
  x: number,
  y: number,
): GuiWindow | undefined {
  return visible.find(
    (w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
  );
}

function boundsCenter(bounds: A11yBounds): { x: number; y: number } {
  return {
    x: Math.max(0, Math.round(bounds.x + bounds.width / 2)),
    y: Math.max(0, Math.round(bounds.y + bounds.height / 2)),
  };
}

/**
 * Returns the single-monitor viewport for off-screen clipping, or `undefined` on
 * multi-monitor setups (`displays.length > 1`) so accessible controls on secondary
 * displays (`x >= 1920` or `x < 0`) are never dropped.
 */
function desktopViewport(
  displays: readonly GuiDisplay[],
): A11yViewport | undefined {
  if (displays.length !== 1) return undefined;
  const only = displays[0];
  if (only === undefined || only.width <= 0 || only.height <= 0) {
    return undefined;
  }
  return { width: only.width, height: only.height };
}

function semanticHandleOf(node: A11yNode): GuiA11yHandle | undefined {
  const handle = node.backendHandle;
  if (handle === undefined) return undefined;
  if (handle.kind === "atspi" || handle.kind === "uia") return handle;
  return undefined;
}

/** Converts live helper windows into `A11yWindowHeader[]` with protected titles redacted. */
export function buildWindowHeaders(
  windows: readonly GuiWindow[],
  denyApps: readonly string[],
): A11yWindowHeader[] {
  return windows.map((w) => {
    const isProtected = windowIsProtected(w, denyApps);
    return {
      id: w.id,
      handle: w.id,
      app: cleanA11yText(w.app, MAX_NAME_CHARS) || "app",
      title: isProtected ? "" : cleanA11yText(w.title, MAX_NAME_CHARS),
      ...(w.focused === true ? { focused: true } : {}),
      ...(isProtected ? { protected: true } : {}),
      bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
    };
  });
}

/** Implements `gui_windows(mode="tree")`: fetches windows + a11y tree, populates `RefStore`. */
export async function runWindowsTree(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  options: { window?: string; interactiveOnly: boolean; scopeKey?: string },
): Promise<ToolOutput> {
  const scopeKey = options.scopeKey ?? GUI_A11Y_SCOPE;
  const listed = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!listed.ok) return fail(listed.error.code, listed.error.message);
  if (listed.reply.kind !== "windows")
    return fail("gui_bad_response", BAD_REPLY_MSG);

  const tree = await callHelper(
    {
      id: randomUUID(),
      op: "a11y_tree",
      ...(options.window !== undefined ? { window: options.window } : {}),
      interactiveOnly: options.interactiveOnly,
    },
    exchange,
  );
  if (!tree.ok) return fail(tree.error.code, tree.error.message);
  if (tree.reply.kind !== "a11y_tree") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }

  const viewport = desktopViewport(listed.reply.displays);
  const headers = buildWindowHeaders(listed.reply.windows, denyApps);
  const nodes = filterGuiA11yNodes(
    tree.reply.nodes,
    listed.reply.windows,
    denyApps,
    {
      interactiveOnly: options.interactiveOnly,
      ...(viewport !== undefined ? { viewport } : {}),
      ...(options.window !== undefined
        ? { targetWindowId: options.window }
        : {}),
    },
  );

  const record = refStore.putSnapshot({
    scopeKey,
    ...(viewport !== undefined ? { viewport } : {}),
    windows: headers,
    nodes,
  });

  const headerNote =
    nodes.length === 0
      ? tree.reply.available
        ? "0 interactive controls exposed via accessibility; use gui_screenshot(annotate=true) or coordinate actions"
        : "accessibility bus unavailable; use gui_screenshot(annotate=true) or coordinate actions"
      : undefined;

  let text = formatSnapshot(
    record,
    headerNote !== undefined ? { headerNote } : undefined,
  );
  let truncated = false;
  if (text.length > LIMITS.toolOutput) {
    text = `${text.slice(0, LIMITS.toolOutput)}\n[… ${text.length - LIMITS.toolOutput} characters left out …]`;
    truncated = true;
  }
  return {
    status: "ok",
    output: text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * `gui_screenshot(annotate=true)` inside one serialized slot: enforces `screenshotGuard`,
 * captures a fresh `windows` + `a11y_tree` snapshot so SoM overlays never stamp stale refs,
 * then captures and annotates the screenshot PNG.
 */
export async function runAnnotatedScreenshot(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  options: {
    scopeKey: string;
    display?: string;
    guideRef?: RefId;
    savePng: (bytes: Uint8Array) => Promise<string>;
    cleanDisplay: (name: string) => string;
  },
): Promise<ToolOutput> {
  const refreshed = await refreshGuiSnapshot(
    exchange,
    refStore,
    denyApps,
    options.scopeKey,
  );
  if (refreshed !== null) return refreshed;

  const shotRes = await callHelper(
    {
      id: randomUUID(),
      op: "screenshot",
      ...(options.display !== undefined ? { display: options.display } : {}),
    },
    exchange,
  );
  if (!shotRes.ok) return fail(shotRes.error.code, shotRes.error.message);
  if (shotRes.reply.kind !== "screenshot") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  const { shot } = shotRes.reply;
  const annotated = annotateGuiScreenshot(shot.bytes, refStore, {
    scopeKey: options.scopeKey,
    annotate: true,
    ...(options.guideRef !== undefined ? { guideRef: options.guideRef } : {}),
  });
  if (!annotated.ok) return annotated.output;
  const file = await options.savePng(annotated.png);
  return {
    status: "ok",
    output: `screenshot of ${options.cleanDisplay(shot.display ?? "") || "the primary display"} (${shot.width}×${shot.height})${annotated.note}`,
    images: [{ path: file, mediaType: "image/png", name: "screenshot.png" }],
  };
}

/**
 * Refreshes the scope's accessibility snapshot (fresh refs for Set-of-Mark annotation),
 * refusing while a protected app is on screen. `null` on success, else the failure.
 */
export async function refreshGuiSnapshot(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  scopeKey: string,
): Promise<ToolOutput | null> {
  const listed = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!listed.ok) return fail(listed.error.code, listed.error.message);
  if (listed.reply.kind !== "windows") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  const visible = listed.reply.windows.filter((w) => !w.minimized);
  if (visible.some((w) => windowIsProtected(w, denyApps))) {
    return fail("gui_protected_app", ON_SCREEN_MSG);
  }

  const tree = await callHelper(
    { id: randomUUID(), op: "a11y_tree", interactiveOnly: true },
    exchange,
  );
  const viewport = desktopViewport(listed.reply.displays);
  const headers = buildWindowHeaders(listed.reply.windows, denyApps);
  const freshNodes =
    tree.ok && tree.reply.kind === "a11y_tree"
      ? filterGuiA11yNodes(tree.reply.nodes, listed.reply.windows, denyApps, {
          interactiveOnly: true,
          ...(viewport !== undefined ? { viewport } : {}),
        })
      : [];
  refStore.putSnapshot({
    scopeKey,
    ...(viewport !== undefined ? { viewport } : {}),
    windows: headers,
    nodes: freshNodes,
  });
  return null;
}

function pngPixelSize(
  png: Uint8Array,
): { width: number; height: number } | undefined {
  if (png.length < 24) return undefined;
  const width =
    (((png[16] as number) << 24) |
      ((png[17] as number) << 16) |
      ((png[18] as number) << 8) |
      (png[19] as number)) >>>
    0;
  const height =
    (((png[20] as number) << 24) |
      ((png[21] as number) << 16) |
      ((png[22] as number) << 8) |
      (png[23] as number)) >>>
    0;
  if (width === 0 || height === 0) return undefined;
  return { width, height };
}

function scaleBoundsForGuiPng(
  bounds: A11yBounds,
  viewport: A11yViewport | undefined,
  png: Uint8Array,
): A11yBounds {
  if (viewport === undefined || viewport.width <= 0 || viewport.height <= 0) {
    return bounds;
  }
  const size = pngPixelSize(png);
  if (size === undefined) return bounds;
  if (size.width === viewport.width && size.height === viewport.height) {
    return bounds;
  }
  const scaleX = size.width / viewport.width;
  const scaleY = size.height / viewport.height;
  return {
    x: bounds.x * scaleX,
    y: bounds.y * scaleY,
    width: bounds.width * scaleX,
    height: bounds.height * scaleY,
  };
}

/** Annotates screenshot PNG bytes with SoM boxes (or 200px grid fallback) or a Guide reticle. */
export function annotateGuiScreenshot(
  png: Uint8Array,
  refStore: RefStore,
  options: { annotate: boolean; guideRef?: RefId; scopeKey?: string },
):
  | { ok: true; png: Uint8Array; note: string }
  | { ok: false; output: ToolOutput } {
  const scopeKey = options.scopeKey ?? GUI_A11Y_SCOPE;
  const latest = refStore.getLatest(scopeKey);
  if (options.guideRef !== undefined) {
    const resolved = refStore.resolveRef(scopeKey, options.guideRef);
    if (!resolved.ok) {
      return { ok: false, output: fail(resolved.code, resolved.message) };
    }
    if (resolved.entry.bounds === undefined) {
      return {
        ok: false,
        output: fail(
          "stale_ref",
          "gui: that element has no visible bounds; take a fresh snapshot",
        ),
      };
    }
    const scaledBounds = scaleBoundsForGuiPng(
      resolved.entry.bounds,
      resolved.snapshot.viewport,
      png,
    );
    const annotated = annotatePng(png, {
      mode: "guide",
      box: { ref: resolved.entry.ref, bounds: scaledBounds },
      label: `[${resolved.entry.ref}]`,
    });
    const finalPng =
      annotated.annotated && annotated.png.byteLength <= MAX_PNG_BYTES
        ? annotated.png
        : png;
    return {
      ok: true,
      png: finalPng,
      note: annotated.annotated ? ` (guided [${resolved.entry.ref}])` : "",
    };
  }

  if (options.annotate) {
    const boxes: OverlayBox[] = [];
    if (latest !== undefined) {
      for (const entry of latest.entries) {
        if (entry.bounds !== undefined) {
          boxes.push({
            ref: entry.ref,
            bounds: scaleBoundsForGuiPng(entry.bounds, latest.viewport, png),
          });
        }
      }
    }
    const annotated = annotatePng(png, {
      mode: "som",
      boxes,
      gridStepPx: 200,
    });
    const finalPng =
      annotated.annotated && annotated.png.byteLength <= MAX_PNG_BYTES
        ? annotated.png
        : png;
    const label =
      boxes.length > 0
        ? ` (annotated ${boxes.length} refs)`
        : " (annotated 200px coordinate grid)";
    return {
      ok: true,
      png: finalPng,
      note: annotated.annotated ? label : "",
    };
  }

  return { ok: true, png, note: "" };
}

type VerifiedRefResult =
  | {
      ok: true;
      entry: RefEntry;
      liveNode: A11yNode;
      visible: GuiWindow[];
    }
  | { ok: false; output: ToolOutput };

/**
 * Re-fetches the live visible window list right before pointer injection so a protected
 * vault window that appeared during a failed semantic `DoAction` is always blocked.
 */
async function verifyFreshPointSafe(
  exchange: HelperExchange,
  denyApps: readonly string[],
  x: number,
  y: number,
): Promise<ToolOutput | null> {
  const fresh = await callHelper({ id: randomUUID(), op: "windows" }, exchange);
  if (!fresh.ok) return fail(fresh.error.code, fresh.error.message);
  if (fresh.reply.kind !== "windows") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  const freshVisible = fresh.reply.windows.filter((w) => !w.minimized);
  const covering = windowAtLocal(freshVisible, x, y);
  if (covering !== undefined && windowIsProtected(covering, denyApps)) {
    return fail("gui_protected_app", PROTECTED_TARGET_MSG);
  }
  return null;
}

/**
 * Re-verifies a snapshotted ref against live windows AND live accessibility nodes inside
 * the active `serialize()` slot. Rejects TOCTOU protected-window pop-overs with
 * `gui_protected_app` before any semantic or pointer action can run.
 */
async function resolveAndVerifyLiveRef(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  scopeKey: string,
  ref: RefId,
  snapshotId?: SnapshotId,
): Promise<VerifiedRefResult> {
  const resolved = refStore.resolveRef(
    scopeKey,
    ref,
    snapshotId !== undefined ? { snapshotId } : undefined,
  );
  if (!resolved.ok) {
    return { ok: false, output: fail(resolved.code, resolved.message) };
  }
  const { entry } = resolved;

  if (
    entry.windowApp !== undefined &&
    windowIsProtected({ app: entry.windowApp, title: "" }, denyApps)
  ) {
    return {
      ok: false,
      output: fail("gui_protected_app", PROTECTED_TARGET_MSG),
    };
  }

  const listed = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!listed.ok) {
    return { ok: false, output: fail(listed.error.code, listed.error.message) };
  }
  if (listed.reply.kind !== "windows") {
    return { ok: false, output: fail("gui_bad_response", BAD_REPLY_MSG) };
  }

  const visible = listed.reply.windows.filter((w) => !w.minimized);
  if (entry.bounds !== undefined) {
    const c = boundsCenter(entry.bounds);
    const covering = windowAtLocal(visible, c.x, c.y);
    if (covering !== undefined && windowIsProtected(covering, denyApps)) {
      return {
        ok: false,
        output: fail("gui_protected_app", PROTECTED_TARGET_MSG),
      };
    }
  }

  const tree = await callHelper(
    { id: randomUUID(), op: "a11y_tree", interactiveOnly: false },
    exchange,
  );
  if (!tree.ok) {
    return { ok: false, output: fail(tree.error.code, tree.error.message) };
  }
  if (tree.reply.kind !== "a11y_tree") {
    return { ok: false, output: fail("gui_bad_response", BAD_REPLY_MSG) };
  }

  // Also check if the raw live handle now sits inside a protected window before filtering.
  const rawMatch = matchLiveNode(entry, tree.reply.nodes);
  if (rawMatch.ok) {
    const rawNode = rawMatch.node;
    if (
      (rawNode.windowApp !== undefined &&
        windowIsProtected(
          { app: rawNode.windowApp, title: rawNode.windowTitle ?? "" },
          denyApps,
        )) ||
      (rawNode.bounds !== undefined &&
        (() => {
          const c = boundsCenter(rawNode.bounds);
          const top = windowAtLocal(visible, c.x, c.y);
          return top !== undefined && windowIsProtected(top, denyApps);
        })())
    ) {
      return {
        ok: false,
        output: fail("gui_protected_app", PROTECTED_TARGET_MSG),
      };
    }
  }

  const viewport = desktopViewport(listed.reply.displays);
  const liveNodes = filterGuiA11yNodes(
    tree.reply.nodes,
    listed.reply.windows,
    denyApps,
    {
      interactiveOnly: false,
      ...(viewport !== undefined ? { viewport } : {}),
    },
  );
  const matched = matchLiveNode(entry, liveNodes);
  if (!matched.ok) {
    return { ok: false, output: fail(matched.code, matched.message) };
  }

  const liveNode = matched.node;
  const liveBounds = liveNode.bounds ?? entry.bounds;
  if (liveBounds !== undefined) {
    const c = boundsCenter(liveBounds);
    const covering = windowAtLocal(visible, c.x, c.y);
    if (covering !== undefined && windowIsProtected(covering, denyApps)) {
      return {
        ok: false,
        output: fail("gui_protected_app", PROTECTED_TARGET_MSG),
      };
    }
  }

  return { ok: true, entry, liveNode, visible };
}

/** Read-only `gui_mouse(action="guide")`: verifies target & returns annotated PNG, zero pointer input. */
export async function runMouseGuide(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  options: {
    scopeKey?: string;
    ref?: RefId;
    snapshotId?: SnapshotId;
    x?: number;
    y?: number;
    savePng: (bytes: Uint8Array) => Promise<string>;
  },
): Promise<ToolOutput> {
  const scopeKey = options.scopeKey ?? GUI_A11Y_SCOPE;
  const listed = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!listed.ok) return fail(listed.error.code, listed.error.message);
  if (listed.reply.kind !== "windows") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  const visible = listed.reply.windows.filter((w) => !w.minimized);
  if (visible.some((w) => windowIsProtected(w, denyApps))) {
    return fail("gui_protected_app", ON_SCREEN_MSG);
  }

  let guideBox: OverlayBox | undefined;
  let guidePoint: { x: number; y: number } | undefined;
  let summary: string;

  if (options.ref !== undefined) {
    const verified = await resolveAndVerifyLiveRef(
      exchange,
      refStore,
      denyApps,
      scopeKey,
      options.ref,
      options.snapshotId,
    );
    if (!verified.ok) return verified.output;
    const bounds = verified.liveNode.bounds ?? verified.entry.bounds;
    if (bounds === undefined) {
      return fail(
        "stale_ref",
        "gui: that element has no visible bounds; take a fresh snapshot",
      );
    }
    const c = boundsCenter(bounds);
    guideBox = { ref: verified.entry.ref, bounds };
    summary = `guide verified [${verified.entry.ref}] ${verified.liveNode.role}${verified.liveNode.name ? ` "${cleanA11yText(verified.liveNode.name, 80)}"` : ""} at (${c.x}, ${c.y}); no pointer moved`;
  } else if (options.x !== undefined && options.y !== undefined) {
    guidePoint = { x: options.x, y: options.y };
    summary = `guide verified point (${options.x}, ${options.y}); no pointer moved`;
  } else {
    return fail(
      "missing_coordinates",
      "ref or x/y: guide needs a target ref or coordinates",
    );
  }

  const shot = await callHelper(
    { id: randomUUID(), op: "screenshot" },
    exchange,
  );
  if (!shot.ok) return fail(shot.error.code, shot.error.message);
  if (shot.reply.kind !== "screenshot") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }

  const annotateOpts =
    guideBox !== undefined
      ? ({ mode: "guide", box: guideBox, label: `[${guideBox.ref}]` } as const)
      : guidePoint !== undefined
        ? ({ mode: "guide", point: guidePoint, label: "GUIDE" } as const)
        : undefined;
  const annotated =
    annotateOpts !== undefined
      ? annotatePng(shot.reply.shot.bytes, annotateOpts)
      : { png: shot.reply.shot.bytes, annotated: false };
  const pngBytes =
    annotated.annotated && annotated.png.byteLength <= MAX_PNG_BYTES
      ? annotated.png
      : shot.reply.shot.bytes;
  const path = await options.savePng(pngBytes);

  return {
    status: "ok",
    output: summary,
    images: [{ path, mediaType: "image/png", name: "guide.png" }],
  };
}

/** Ref-targeted `gui_mouse` execution with TOCTOU checks and semantic/pointer dispatch. */
export async function runMouseByRef(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  options: {
    scopeKey?: string;
    action: GuiMouseInjectAction;
    button: GuiButton;
    durationMs?: number;
    ref: RefId;
    snapshotId?: SnapshotId;
    invoke: InvokeMode;
  },
): Promise<ToolOutput> {
  if (options.action === "scroll" || options.action === "drag") {
    return fail(
      "unsupported",
      `gui: ref targeting is not supported for ${options.action}`,
    );
  }

  const verified = await resolveAndVerifyLiveRef(
    exchange,
    refStore,
    denyApps,
    options.scopeKey ?? GUI_A11Y_SCOPE,
    options.ref,
    options.snapshotId,
  );
  if (!verified.ok) return verified.output;

  const { entry, liveNode } = verified;
  const handle = semanticHandleOf(liveNode);
  const bounds = liveNode.bounds ?? entry.bounds;

  if (options.action === "click" && options.invoke !== "pointer") {
    if (handle !== undefined) {
      const act = await callHelper(
        {
          id: randomUUID(),
          op: "a11y_act",
          handle,
          action: "click",
          ...(liveNode.windowApp !== undefined
            ? { windowApp: liveNode.windowApp }
            : {}),
          ...(liveNode.windowTitle !== undefined
            ? { windowTitle: liveNode.windowTitle }
            : {}),
          ...(bounds !== undefined ? { bounds } : {}),
        },
        exchange,
      );
      if (act.ok) {
        return {
          status: "ok",
          output: `invoked [${entry.ref}] semantically (cursorless)`,
        };
      }
      if (
        options.invoke === "semantic" ||
        HARD_STOP_CODES.has(act.error.code)
      ) {
        return fail(act.error.code, act.error.message);
      }
    } else if (options.invoke === "semantic") {
      return fail(
        "unsupported",
        "gui: semantic invocation is unavailable for that control",
      );
    }
  } else if (options.invoke === "semantic") {
    return fail(
      "unsupported",
      "gui: semantic invocation only supports click on a ref",
    );
  }

  if (bounds === undefined) {
    return fail(
      "stale_ref",
      "gui: that element has no visible bounds for pointer fallback",
    );
  }
  const c = boundsCenter(bounds);
  const blocked = await verifyFreshPointSafe(exchange, denyApps, c.x, c.y);
  if (blocked !== null) return blocked;

  const clicked = await callHelper(
    {
      id: randomUUID(),
      op: "mouse",
      action: options.action,
      button: options.button,
      x: c.x,
      y: c.y,
      ...(options.durationMs !== undefined
        ? { durationMs: options.durationMs }
        : {}),
    },
    exchange,
  );
  if (!clicked.ok) return fail(clicked.error.code, clicked.error.message);
  if (clicked.reply.kind !== "mouse") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  return {
    status: "ok",
    output: `${options.action} [${entry.ref}] at (${c.x}, ${c.y}); pointer now at (${clicked.reply.x}, ${clicked.reply.y})`,
  };
}

/** Ref-targeted `gui_keyboard` execution. Never echoes typed text. */
export async function runKeyboardByRef(
  exchange: HelperExchange,
  refStore: RefStore,
  denyApps: readonly string[],
  options: {
    scopeKey?: string;
    action: GuiKeyboardAction;
    text?: string;
    key?: string;
    keys?: string[];
    ref: RefId;
    snapshotId?: SnapshotId;
    invoke: InvokeMode;
    describe: string;
  },
): Promise<ToolOutput> {
  const verified = await resolveAndVerifyLiveRef(
    exchange,
    refStore,
    denyApps,
    options.scopeKey ?? GUI_A11Y_SCOPE,
    options.ref,
    options.snapshotId,
  );
  if (!verified.ok) return verified.output;

  const { entry, liveNode } = verified;
  const handle = semanticHandleOf(liveNode);
  const bounds = liveNode.bounds ?? entry.bounds;

  if (options.action === "type" && options.invoke !== "pointer") {
    if (handle !== undefined) {
      const set = await callHelper(
        {
          id: randomUUID(),
          op: "a11y_act",
          handle,
          action: "type",
          ...(options.text !== undefined ? { text: options.text } : {}),
          ...(liveNode.windowApp !== undefined
            ? { windowApp: liveNode.windowApp }
            : {}),
          ...(liveNode.windowTitle !== undefined
            ? { windowTitle: liveNode.windowTitle }
            : {}),
          ...(bounds !== undefined ? { bounds } : {}),
        },
        exchange,
      );
      if (set.ok) {
        return { status: "ok", output: options.describe };
      }
      if (
        options.invoke === "semantic" ||
        HARD_STOP_CODES.has(set.error.code)
      ) {
        return fail(set.error.code, set.error.message);
      }
    } else if (options.invoke === "semantic") {
      return fail(
        "unsupported",
        "gui: semantic text entry is unavailable for that control",
      );
    }
  }

  // Focus target before sending keystrokes: prefer cursorless GrabFocus unless pointer mode.
  let focused = false;
  if (handle !== undefined && options.invoke !== "pointer") {
    const focusRes = await callHelper(
      {
        id: randomUUID(),
        op: "a11y_act",
        handle,
        action: "focus",
        ...(liveNode.windowApp !== undefined
          ? { windowApp: liveNode.windowApp }
          : {}),
        ...(liveNode.windowTitle !== undefined
          ? { windowTitle: liveNode.windowTitle }
          : {}),
        ...(bounds !== undefined ? { bounds } : {}),
      },
      exchange,
    );
    if (focusRes.ok) {
      focused = true;
    } else if (
      options.invoke === "semantic" ||
      HARD_STOP_CODES.has(focusRes.error.code)
    ) {
      return fail(focusRes.error.code, focusRes.error.message);
    }
  } else if (options.invoke === "semantic") {
    return fail(
      "unsupported",
      "gui: semantic focus is unavailable for that control",
    );
  }

  if (!focused) {
    if (bounds === undefined) {
      return fail(
        "stale_ref",
        "gui: that element has no visible bounds to focus",
      );
    }
    const c = boundsCenter(bounds);
    const blocked = await verifyFreshPointSafe(exchange, denyApps, c.x, c.y);
    if (blocked !== null) return blocked;
    const clicked = await callHelper(
      {
        id: randomUUID(),
        op: "mouse",
        action: "click",
        button: "left",
        x: c.x,
        y: c.y,
      },
      exchange,
    );
    if (!clicked.ok) return fail(clicked.error.code, clicked.error.message);
  }

  // Re-verify focused window is not protected before injecting keystrokes.
  const afterFocus = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!afterFocus.ok) {
    return fail(afterFocus.error.code, afterFocus.error.message);
  }
  if (afterFocus.reply.kind !== "windows") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  const visibleAfter = afterFocus.reply.windows.filter((w) => !w.minimized);
  const focusedWin = visibleAfter.find((w) => w.focused);
  if (focusedWin !== undefined && windowIsProtected(focusedWin, denyApps)) {
    return fail(
      "gui_protected_app",
      "gui: the focused window is a password manager or banking app",
    );
  }
  if (
    focusedWin === undefined &&
    visibleAfter.some((w) => windowIsProtected(w, denyApps))
  ) {
    return fail("gui_protected_app", ON_SCREEN_MSG);
  }

  const typed = await callHelper(
    {
      id: randomUUID(),
      op: "keyboard",
      action: options.action,
      ...(options.text !== undefined ? { text: options.text } : {}),
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.keys !== undefined ? { keys: options.keys } : {}),
    },
    exchange,
  );
  if (!typed.ok) return fail(typed.error.code, typed.error.message);
  if (typed.reply.kind !== "keyboard") {
    return fail("gui_bad_response", BAD_REPLY_MSG);
  }
  return { status: "ok", output: options.describe };
}
