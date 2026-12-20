/**
 * Focused CDP input, occlusion verification, HiDPI coordinate scaling, and
 * host-mode snapshot URL restoration helpers for `snapshot.ts` and `batch.ts`.
 */
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrorInfo } from "@bokybot/protocol";
import {
  type A11yBounds,
  type A11yViewport,
  annotatePng,
  boundsCenter,
  computeFrameLumaDigest,
  diffFrameLuma,
  diffSnapshots,
  isVisibleBounds,
  type OverlayBox,
  type RefId,
  type RefStore,
  type SnapshotId,
} from "../a11y/index.ts";
import type { ToolOutput } from "../registry.ts";
import {
  type BrowserCdpSession,
  captureBrowserSnapshot,
  resolveLiveRef,
  type SnapshotPage,
  STALE_REF_MSG,
  withCdp,
} from "./snapshot.ts";

export const OCCLUDED_TARGET_MSG =
  "that element is covered by another element; take a fresh snapshot";

const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

export const NAMED_KEYS: Readonly<
  Record<string, { key?: string; code: string; keyCode: number; text?: string }>
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

/** Validates that a raw URL string is strictly `http:` or `https:`. */
export function checkHttpUrl(raw: string): string | ErrorInfo {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { code: "bad_url", message: "url: not a URL" };
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:"
    ? parsed.href
    : { code: "bad_url", message: "url: http(s) only" };
}

/**
 * Host-mode (`desktop: false`) recovery: each call opens a fresh page at `about:blank`.
 * When the caller invokes a `ref` action without passing `url`, restore the stored
 * `snapshot.url` (re-validated as `http:`/`https:`) before resolving `ref`.
 */
export async function restoreSnapshotUrlIfBlank(opts: {
  page: SnapshotPage;
  refStore: RefStore;
  scopeKey: string;
  actionTimeoutMs: number;
  snapshotId?: SnapshotId;
}): Promise<void> {
  const cur = opts.page.url();
  if (cur !== "about:blank" && cur !== "") return;
  const latest = opts.refStore.getLatest(opts.scopeKey);
  if (!latest?.url) return;
  if (opts.snapshotId !== undefined && latest.snapshotId !== opts.snapshotId) {
    return;
  }
  const checked = checkHttpUrl(latest.url);
  if (typeof checked !== "string") return;
  await opts.page.goto(checked, { timeout: opts.actionTimeoutMs });
}

/** Dispatches a single key or modifier chord (e.g. `Control+a`, `Enter`, `Space`) over CDP. */
export async function dispatchCdpKey(
  cdp: BrowserCdpSession,
  rawKey: string,
): Promise<void> {
  const parts = rawKey.split("+").filter((p) => p.length > 0);
  const mainKey = parts[parts.length - 1];
  if (!mainKey) return;
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    modifiers |= MODIFIER_BITS[(parts[i] as string).toLowerCase()] ?? 0;
  }
  const named = NAMED_KEYS[mainKey];
  const noCtrlMetaAlt = (modifiers & ~8) === 0;
  const keyCode =
    named?.keyCode ??
    (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0);
  const code =
    named?.code ??
    (mainKey.length === 1 && /[a-zA-Z]/.test(mainKey)
      ? `Key${mainKey.toUpperCase()}`
      : mainKey.length === 1 && /[0-9]/.test(mainKey)
        ? `Digit${mainKey}`
        : mainKey);
  const text = noCtrlMetaAlt
    ? (named?.text ?? (mainKey.length === 1 ? mainKey : undefined))
    : undefined;
  const base = {
    key: named?.key ?? mainKey,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
  };
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(text !== undefined ? { text } : {}),
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

export async function cdpCallOnNode<T>(
  cdp: BrowserCdpSession,
  backendNodeId: number,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<T | undefined> {
  const resolved = (await cdp.send("DOM.resolveNode", { backendNodeId })) as {
    object?: { objectId?: string };
  };
  const objectId = resolved?.object?.objectId;
  if (!objectId) return undefined;
  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    })) as { result?: { value?: T } };
    return res?.result?.value;
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

/**
 * Selects/clears existing `<input>`, `<textarea>`, or `contenteditable` content on a
 * focused node before `Input.insertText` so `type` matches `page.fill()` semantics.
 */
export async function cdpClearEditableNode(
  cdp: BrowserCdpSession,
  backendNodeId: number,
): Promise<void> {
  await cdpCallOnNode<boolean>(
    cdp,
    backendNodeId,
    `function(){if(this instanceof HTMLInputElement||this instanceof HTMLTextAreaElement){try{this.select()}catch{}const n=(this.selectionEnd??0)-(this.selectionStart??0);if(this.value.length>0&&n!==this.value.length){const p=this instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const s=Object.getOwnPropertyDescriptor(p,"value")?.set;if(s)s.call(this,"");else this.value=""}return true}if(this instanceof HTMLElement&&this.isContentEditable){const r=document.createRange();r.selectNodeContents(this);const s=window.getSelection();if(s){s.removeAllRanges();s.addRange(r)}return true}return false}`,
  ).catch(() => {});
}

interface DescribedNode {
  backendNodeId?: number;
  children?: DescribedNode[];
  shadowRoots?: DescribedNode[];
}

function subtreeContainsBackendId(
  node: DescribedNode | undefined,
  targetId: number,
): boolean {
  if (!node) return false;
  if (node.backendNodeId === targetId) return true;
  for (const child of node.children ?? []) {
    if (subtreeContainsBackendId(child, targetId)) return true;
  }
  for (const sr of node.shadowRoots ?? []) {
    if (subtreeContainsBackendId(sr, targetId)) return true;
  }
  return false;
}

async function isHitDescendantOfTarget(
  cdp: BrowserCdpSession,
  targetBackendNodeId: number,
  hitBackendNodeId: number,
): Promise<boolean> {
  // 1. Prefer DOM.resolveNode + composed-tree ancestor walk via Runtime.callFunctionOn.
  let targetObjId: string | undefined;
  let hitObjId: string | undefined;
  try {
    const tRes = (await cdp.send("DOM.resolveNode", {
      backendNodeId: targetBackendNodeId,
    })) as { object?: { objectId?: string } };
    targetObjId = tRes?.object?.objectId;
    if (targetObjId !== undefined) {
      const hRes = (await cdp.send("DOM.resolveNode", {
        backendNodeId: hitBackendNodeId,
      })) as { object?: { objectId?: string } };
      hitObjId = hRes?.object?.objectId;
      if (hitObjId === undefined) return false;
      const check = (await cdp.send("Runtime.callFunctionOn", {
        objectId: targetObjId,
        functionDeclaration: `function(hit){let cur=hit;while(cur){if(cur===this)return true;cur=cur.parentNode||(cur.host??null)}return false}`,
        arguments: [{ objectId: hitObjId }],
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      if (typeof check?.result?.value === "boolean") {
        return check.result.value;
      }
    }
  } catch {
    if (targetObjId !== undefined) return false;
  } finally {
    if (targetObjId !== undefined) {
      await cdp
        .send("Runtime.releaseObject", { objectId: targetObjId })
        .catch(() => {});
    }
    if (hitObjId !== undefined) {
      await cdp
        .send("Runtime.releaseObject", { objectId: hitObjId })
        .catch(() => {});
    }
  }

  // 2. Fallback: inspect target's described subtree via DOM.describeNode.
  try {
    const desc = (await cdp.send("DOM.describeNode", {
      backendNodeId: targetBackendNodeId,
      depth: -1,
      pierce: true,
    })) as { node?: DescribedNode };
    return subtreeContainsBackendId(desc?.node, hitBackendNodeId);
  } catch {
    return false;
  }
}

export type ClickResult =
  | { ok: true }
  | { ok: false; code: "occluded_target"; message: string };

/**
 * Verifies `(cx, cy)` is not occluded by an unrelated overlay or cross-origin iframe
 * via `DOM.getNodeForLocation`, then dispatches mouse move/press/release over CDP.
 */
export async function cdpClickBounds(
  cdp: BrowserCdpSession,
  bounds: A11yBounds,
  targetBackendNodeId?: number,
): Promise<ClickResult> {
  const { x, y } = boundsCenter(bounds);

  if (targetBackendNodeId !== undefined) {
    let hitRes: { backendNodeId?: unknown } | undefined;
    try {
      hitRes = (await cdp.send("DOM.getNodeForLocation", {
        x,
        y,
        includeUserAgentShadowDOM: true,
      })) as { backendNodeId?: unknown } | undefined;
    } catch {
      // Gracefully skip occlusion check only when CDP session does not support it.
      hitRes = undefined;
    }
    if (typeof hitRes?.backendNodeId === "number") {
      if (hitRes.backendNodeId !== targetBackendNodeId) {
        const contained = await isHitDescendantOfTarget(
          cdp,
          targetBackendNodeId,
          hitRes.backendNodeId,
        );
        if (!contained) {
          return {
            ok: false,
            code: "occluded_target",
            message: OCCLUDED_TARGET_MSG,
          };
        }
      }
    }
  }

  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    buttons: 0,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  return { ok: true };
}

/** Reads PNG pixel dimensions from IHDR (returns `undefined` for non-PNG bytes). */
export function readPngSize(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * Scales CSS-pixel `bounds` into device-pixel coordinates when a HiDPI screenshot
 * (`deviceScaleFactor > 1`) is larger than the CSS viewport.
 */
export function scaleBoundsForPng(
  bounds: A11yBounds,
  viewport: A11yViewport | undefined,
  pngBytes: Uint8Array,
): A11yBounds {
  if (!viewport || viewport.width <= 0 || viewport.height <= 0) return bounds;
  const size = readPngSize(pngBytes);
  if (!size) return bounds;
  if (size.width <= viewport.width && size.height <= viewport.height) {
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

export function shotFileFor(callId: string, suffix?: string) {
  const dir = join(tmpdir(), "bokybot-browser");
  const safe = callId.replace(/[^A-Za-z0-9_-]/g, "_");
  const tag = suffix ? `-${suffix.replace(/[^A-Za-z0-9_-]/g, "_")}` : "";
  return { dir, file: join(dir, `${safe}${tag}.png`) };
}

async function writePrivatePng(file: string, bytes: Uint8Array): Promise<void> {
  await writeFile(file, bytes, { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
}

/** Takes a screenshot and overlays Set-of-Mark `[1]..[N]` badges (or 200px grid fallback). */
export async function runAnnotatedScreenshot(opts: {
  page: SnapshotPage;
  callId: string;
  refStore: RefStore;
  scopeKey: string;
  actionTimeoutMs: number;
  interactiveOnly?: boolean;
  maxRefs?: number;
  redact?: (s: string) => string;
  shotSuffix?: string;
}): Promise<ToolOutput> {
  const shot = shotFileFor(opts.callId, opts.shotSuffix);
  await mkdir(shot.dir, { recursive: true });
  await opts.page.screenshot({
    path: shot.file,
    timeout: opts.actionTimeoutMs,
  });
  const rawPng = new Uint8Array(await readFile(shot.file));
  const lumaDigest = computeFrameLumaDigest(rawPng);
  const prev = opts.refStore.getLatest(opts.scopeKey);
  const snap = await captureBrowserSnapshot({
    page: opts.page,
    refStore: opts.refStore,
    scopeKey: opts.scopeKey,
    interactiveOnly: opts.interactiveOnly ?? true,
    ...(opts.maxRefs !== undefined ? { maxRefs: opts.maxRefs } : {}),
    ...(opts.redact ? { redact: opts.redact } : {}),
    ...(lumaDigest ? { lumaDigest } : {}),
  });
  const boxes: OverlayBox[] = [];
  for (const e of snap.record.entries) {
    if (e.bounds !== undefined) {
      boxes.push({
        ref: e.ref,
        bounds: scaleBoundsForPng(e.bounds, snap.record.viewport, rawPng),
      });
    }
  }
  const annotated = annotatePng(rawPng, {
    mode: "som",
    boxes,
    gridStepPx: 200,
  });
  await writePrivatePng(shot.file, annotated.png);
  const bytes = (await stat(shot.file)).size;
  const diff = prev
    ? diffSnapshots(
        prev,
        snap.record,
        diffFrameLuma(prev.lumaDigest, lumaDigest),
      )
    : undefined;
  const desc =
    boxes.length > 0
      ? `${boxes.length} SoM badges (${snap.record.snapshotId})`
      : `200px coordinate grid fallback (${snap.record.snapshotId})`;
  return {
    status: "ok",
    output: `annotated screenshot saved to ${shot.file} (${bytes} bytes, ${desc})${diff ? ` — ${diff.summary}` : ""}`,
    images: [
      { path: shot.file, mediaType: "image/png", name: "screenshot.png" },
    ],
  };
}

/** Read-only target verification overlay (`guide`) — writes `0600` PNG with ZERO input injection. */
export async function runGuideOverlay(opts: {
  page: SnapshotPage;
  callId: string;
  refStore: RefStore;
  scopeKey: string;
  actionTimeoutMs: number;
  ref?: RefId;
  snapshotId?: SnapshotId;
  selector?: string;
  redact?: (s: string) => string;
  shotSuffix?: string;
}): Promise<ToolOutput> {
  let bounds: A11yBounds | undefined;
  let label = "target";
  let detail = "";
  if (opts.ref !== undefined) {
    const targetRef = opts.ref;
    const live = await withCdp(opts.page, undefined, (cdp) =>
      resolveLiveRef({
        page: opts.page,
        cdp,
        refStore: opts.refStore,
        scopeKey: opts.scopeKey,
        ref: targetRef,
        ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
        ...(opts.redact ? { redact: opts.redact } : {}),
      }),
    );
    if (!live.ok) {
      return {
        status: "error",
        output: "",
        error: { code: live.code, message: live.message },
      };
    }
    if (!live.bounds) {
      return {
        status: "error",
        output: "",
        error: { code: "stale_ref", message: STALE_REF_MSG },
      };
    }
    bounds = live.bounds;
    label = `[${targetRef}]`;
    detail = `[${targetRef}] ${live.role}${live.name ? ` "${live.name}"` : ""}`;
  } else if (opts.selector !== undefined) {
    bounds =
      (await opts.page.boundingBox?.(opts.selector, {
        timeout: opts.actionTimeoutMs,
      })) ?? undefined;
    if (!bounds || !isVisibleBounds(bounds)) {
      return {
        status: "error",
        output: "",
        error: { code: "stale_ref", message: STALE_REF_MSG },
      };
    }
    detail = opts.selector;
  } else {
    return {
      status: "error",
      output: "",
      error: {
        code: "missing_selector",
        message: "selector or ref: required to guide",
      },
    };
  }

  const shot = shotFileFor(opts.callId, opts.shotSuffix ?? "guide");
  await mkdir(shot.dir, { recursive: true });
  await opts.page.screenshot({
    path: shot.file,
    timeout: opts.actionTimeoutMs,
  });
  const rawPng = new Uint8Array(await readFile(shot.file));
  const viewport =
    opts.refStore.getLatest(opts.scopeKey)?.viewport ??
    opts.page.viewportSize?.() ??
    undefined;
  const scaledBounds = scaleBoundsForPng(bounds, viewport, rawPng);
  const annotated = annotatePng(rawPng, {
    mode: "guide",
    box: { ref: opts.ref ?? "target", bounds: scaledBounds, label },
    label,
  });
  await writePrivatePng(shot.file, annotated.png);
  const rect = `(${Math.round(bounds.x)},${Math.round(bounds.y)} ${Math.round(bounds.width)}x${Math.round(bounds.height)})`;
  return {
    status: "ok",
    output: `guide ${detail} at ${rect} — target verified (read-only, no input sent)`,
    images: [{ path: shot.file, mediaType: "image/png", name: "guide.png" }],
  };
}
