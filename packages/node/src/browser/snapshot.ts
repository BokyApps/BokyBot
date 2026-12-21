/**
 * Out-of-page CDP Accessibility Tree snapshots, numbered element refs (`e1..eN`),
 * live pre-action re-verification, Set-of-Mark (`annotate: true`), and read-only
 * `guide` overlays.
 *
 * Security invariants:
 * - Tree extraction uses CDP (`Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot`,
 *   falling back to `DOM.getBoxModel` / `DOM.describeNode`) — never page-world JS injection.
 * - Password, OTP, and card values are dropped BEFORE storing in `RefStore` or formatting
 *   (`isPasswordInput`), and non-password text passes through `redact` when supplied.
 * - Every `ref` action re-verifies live origin (`origin_mismatch`), attachment, visibility,
 *   enabled state, and `{ role, name }`, failing closed with `stale_ref` on mutation or
 *   >160px center drift during SPA re-render recovery.
 * - Annotated PNG outputs (`guide`, `screenshot` with `annotate: true`) are written `0600`.
 */
import {
  type A11yActionKind,
  type A11yBounds,
  type A11yNode,
  type A11yViewport,
  cleanA11yText,
  formatSnapshot,
  isInteractiveRole,
  isPasswordInput,
  isVisibleBounds,
  MAX_DEPTH_HARD,
  MAX_NAME_CHARS,
  matchLiveNode,
  normalizeRole,
  type RefEntry,
  type RefId,
  type RefStore,
  type ResolveRefErrorCode,
  type SnapshotId,
  type SnapshotRecord,
  sanitizeNode,
} from "../a11y/index.ts";

/** Minimal CDP session interface compatible with Playwright `CDPSession` and unit fakes. */
export interface BrowserCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
}

/** Optional semantic & CDP capabilities mixed into `BrowserPage`. */
export interface BrowserSnapshotCapabilities {
  cdpSession?(): Promise<BrowserCdpSession>;
  selectOption?(
    selector: string,
    value: string,
    options: { timeout: number },
  ): Promise<void>;
  hover?(selector: string, options: { timeout: number }): Promise<void>;
  focus?(selector: string, options: { timeout: number }): Promise<void>;
  keyboardPress?(key: string): Promise<void>;
  mouseWheel?(deltaX: number, deltaY: number): Promise<void>;
  boundingBox?(
    selector: string,
    options: { timeout: number },
  ): Promise<A11yBounds | null>;
  viewportSize?(): A11yViewport | null;
}

/** Narrow page slice used by `snapshot.ts` and `batch.ts` (avoids circular imports). */
export interface SnapshotPage extends BrowserSnapshotCapabilities {
  goto(url: string, options: { timeout: number }): Promise<void>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  fill(
    selector: string,
    text: string,
    options: { timeout: number },
  ): Promise<void>;
  press(
    selector: string,
    key: string,
    options: { timeout: number },
  ): Promise<void>;
  innerText(selector: string, options: { timeout: number }): Promise<string>;
  title(): Promise<string>;
  url(): string;
  screenshot(options: { path: string; timeout: number }): Promise<void>;
}

export interface CaptureSnapshotOptions {
  page: SnapshotPage;
  cdp?: BrowserCdpSession;
  refStore: RefStore;
  scopeKey: string;
  interactiveOnly?: boolean;
  maxRefs?: number;
  redact?: (text: string) => string;
  lumaDigest?: Uint8Array;
}

export interface CaptureSnapshotResult {
  record: SnapshotRecord;
  text: string;
}

export interface VerifiedLiveRef {
  ok: true;
  entry: RefEntry;
  backendDOMNodeId?: number;
  bounds?: A11yBounds;
  role: string;
  name: string;
  isPassword: boolean;
}

export type LiveRefResult =
  | VerifiedLiveRef
  | {
      ok: false;
      code: ResolveRefErrorCode | "stale_ref" | "unsupported";
      message: string;
    };

interface CdpAXValue {
  value?: unknown;
}
interface CdpAXNode {
  nodeId?: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  description?: CdpAXValue;
  value?: CdpAXValue;
  properties?: Array<{ name?: string; value?: CdpAXValue }>;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}
interface CdpDomSnapshotDoc {
  frameId?: number;
  nodes?: {
    backendNodeId?: number[];
    nodeName?: number[];
    attributes?: number[][];
  };
  layout?: {
    nodeIndex?: number[];
    bounds?: number[][];
    styles?: number[][];
  };
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}
interface DomNodeMeta {
  htmlType?: string;
  autocomplete?: string;
  ariaHidden?: string;
  domHidden?: boolean;
  domDisabled?: boolean;
  bounds?: A11yBounds;
  display?: string;
  visibility?: string;
  opacity?: string;
  isSubframe?: boolean;
  frameId?: string;
}

export const STALE_REF_MSG =
  "that element changed or is no longer visible; take a fresh snapshot";
const DEFAULT_VIEWPORT: A11yViewport = { width: 1280, height: 800 };

/** Adapts Playwright's `Page` to the optional CDP and semantic action methods. */
export function adaptPageSnapshot(
  page: import("playwright").Page,
): BrowserSnapshotCapabilities {
  return {
    cdpSession: async () => {
      const session = await page.context().newCDPSession(page);
      return {
        send: (method, params) =>
          (session.send as (m: string, p?: unknown) => Promise<unknown>)(
            method,
            params,
          ),
        detach: () => session.detach(),
      };
    },
    selectOption: async (selector, value, options) => {
      try {
        await page.selectOption(selector, { value }, options);
      } catch {
        await page.selectOption(selector, { label: value }, options);
      }
    },
    hover: (selector, options) => page.hover(selector, options),
    focus: (selector, options) => page.focus(selector, options),
    keyboardPress: (key) => page.keyboard.press(key),
    mouseWheel: (deltaX, deltaY) => page.mouse.wheel(deltaX, deltaY),
    boundingBox: (selector, options) =>
      page.locator(selector).first().boundingBox(options),
    viewportSize: () => page.viewportSize(),
  };
}

/** Returns `http(s)` origin of `rawUrl`, or `undefined` for blank/non-http URLs. */
export function originOf(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : undefined;
  } catch {
    return undefined;
  }
}

export async function withCdp<T>(
  page: SnapshotPage,
  existing: BrowserCdpSession | undefined,
  work: (cdp: BrowserCdpSession) => Promise<T>,
): Promise<T> {
  if (existing !== undefined) return work(existing);
  if (page.cdpSession === undefined) throw new Error("cdp_unsupported");
  const cdp = await page.cdpSession();
  try {
    return await work(cdp);
  } finally {
    await cdp.detach?.().catch(() => {});
  }
}

function quadToBounds(
  quad: readonly number[] | undefined,
): A11yBounds | undefined {
  if (!quad || quad.length < 8) return undefined;
  const xs = [
    quad[0] as number,
    quad[2] as number,
    quad[4] as number,
    quad[6] as number,
  ];
  const ys = [
    quad[1] as number,
    quad[3] as number,
    quad[5] as number,
    quad[7] as number,
  ];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    x: minX,
    y: minY,
    width: Math.max(...xs) - minX,
    height: Math.max(...ys) - minY,
  };
}

function applyAttr(meta: DomNodeMeta, rawName: string, val: string): void {
  const name = rawName.toLowerCase();
  if (name === "type") meta.htmlType = val;
  else if (name === "autocomplete") meta.autocomplete = val;
  else if (name === "aria-hidden") meta.ariaHidden = val.toLowerCase();
  else if (name === "hidden") meta.domHidden = true;
  else if (name === "disabled") meta.domDisabled = true;
}

function parseDescribeAttrs(attrs: readonly string[] | undefined): DomNodeMeta {
  const meta: DomNodeMeta = {};
  if (!Array.isArray(attrs)) return meta;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    applyAttr(meta, attrs[i] as string, attrs[i + 1] as string);
  }
  return meta;
}

function parseDomSnapshot(raw: unknown): {
  metaByNode: Map<number, DomNodeMeta>;
  mainFrameId?: string;
} {
  const map = new Map<number, DomNodeMeta>();
  if (!raw || typeof raw !== "object") return { metaByNode: map };
  const snap = raw as { documents?: CdpDomSnapshotDoc[]; strings?: string[] };
  const strings = Array.isArray(snap.strings) ? snap.strings : [];
  const docs = Array.isArray(snap.documents) ? snap.documents : [];
  let mainFrameId: string | undefined;
  for (let docIdx = 0; docIdx < docs.length; docIdx++) {
    const doc = docs[docIdx] as CdpDomSnapshotDoc;
    const docFrameId =
      typeof doc.frameId === "number" ? strings[doc.frameId] : undefined;
    if (docIdx === 0 && docFrameId !== undefined) mainFrameId = docFrameId;
    const isSubframe =
      docIdx > 0 ||
      (mainFrameId !== undefined &&
        docFrameId !== undefined &&
        docFrameId !== mainFrameId);
    const scrollX =
      typeof doc.scrollOffsetX === "number" ? doc.scrollOffsetX : 0;
    const scrollY =
      typeof doc.scrollOffsetY === "number" ? doc.scrollOffsetY : 0;
    const layoutByNode = new Map<number, DomNodeMeta>();
    const nodeIndices = doc.layout?.nodeIndex ?? [];
    for (let i = 0; i < nodeIndices.length; i++) {
      const idx = nodeIndices[i];
      if (typeof idx !== "number") continue;
      const entry: DomNodeMeta = {};
      const rect = doc.layout?.bounds?.[i];
      if (Array.isArray(rect) && rect.length >= 4) {
        entry.bounds = {
          x: (rect[0] as number) - scrollX,
          y: (rect[1] as number) - scrollY,
          width: rect[2] as number,
          height: rect[3] as number,
        };
      }
      const st = doc.layout?.styles?.[i];
      if (Array.isArray(st)) {
        const d = typeof st[0] === "number" ? strings[st[0]] : undefined;
        const v = typeof st[1] === "number" ? strings[st[1]] : undefined;
        const o = typeof st[2] === "number" ? strings[st[2]] : undefined;
        if (d !== undefined) entry.display = d;
        if (v !== undefined) entry.visibility = v;
        if (o !== undefined) entry.opacity = o;
      }
      layoutByNode.set(idx, entry);
    }

    const backendIds = doc.nodes?.backendNodeId ?? [];
    for (let n = 0; n < backendIds.length; n++) {
      const id = backendIds[n];
      if (typeof id !== "number") continue;
      const meta: DomNodeMeta = {
        ...layoutByNode.get(n),
        ...(isSubframe ? { isSubframe: true } : {}),
        ...(docFrameId !== undefined ? { frameId: docFrameId } : {}),
      };
      const pairs = doc.nodes?.attributes?.[n];
      if (Array.isArray(pairs)) {
        for (let a = 0; a + 1 < pairs.length; a += 2) {
          const ki = pairs[a];
          const vi = pairs[a + 1];
          const k = typeof ki === "number" ? strings[ki] : undefined;
          const v = typeof vi === "number" ? strings[vi] : undefined;
          if (k !== undefined && v !== undefined) applyAttr(meta, k, v);
        }
      }
      map.set(id, meta);
    }
  }
  return {
    metaByNode: map,
    ...(mainFrameId !== undefined ? { mainFrameId } : {}),
  };
}

function isCssHidden(meta: DomNodeMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.ariaHidden === "true" || meta.domHidden === true) return true;
  if (meta.display?.trim().toLowerCase() === "none") return true;
  const vis = meta.visibility?.trim().toLowerCase();
  if (vis === "hidden" || vis === "collapse") return true;
  if (meta.opacity !== undefined && meta.opacity.trim() !== "") {
    const num = Number(meta.opacity);
    if (Number.isFinite(num) && num <= 0) return true;
  }
  return false;
}

function axProp(node: CdpAXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

export async function readViewport(
  page: SnapshotPage,
  cdp: BrowserCdpSession,
): Promise<A11yViewport> {
  try {
    const res = (await cdp.send("Page.getLayoutMetrics")) as {
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      layoutViewport?: { clientWidth?: number; clientHeight?: number };
    };
    const vp = res?.cssLayoutViewport ?? res?.layoutViewport;
    if (vp?.clientWidth && vp?.clientHeight) {
      return { width: vp.clientWidth, height: vp.clientHeight };
    }
  } catch {
    // Fallback below.
  }
  const size = page.viewportSize?.();
  return size && size.width > 0 && size.height > 0 ? size : DEFAULT_VIEWPORT;
}

async function queryBoxModel(
  cdp: BrowserCdpSession,
  backendNodeId: number,
): Promise<A11yBounds | undefined> {
  try {
    const res = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as {
      model?: { border?: number[]; content?: number[] };
    };
    return quadToBounds(res?.model?.border ?? res?.model?.content);
  } catch {
    return undefined;
  }
}

function computeSemanticDepths(
  nodes: readonly CdpAXNode[],
): Map<string, number> {
  const byId = new Map<string, CdpAXNode>();
  const hasParent = new Set<string>();
  for (const n of nodes) {
    if (n.nodeId) byId.set(n.nodeId, n);
    for (const cid of n.childIds ?? []) hasParent.add(cid);
  }
  const depths = new Map<string, number>();
  const queue: Array<{ id: string; depth: number }> = [];
  for (const n of nodes) {
    if (n.nodeId && !hasParent.has(n.nodeId)) {
      queue.push({ id: n.nodeId, depth: 0 });
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || depths.has(cur.id)) continue;
    depths.set(cur.id, cur.depth);
    const node = byId.get(cur.id);
    if (!node?.childIds) continue;
    const r =
      typeof node.role?.value === "string"
        ? normalizeRole(node.role.value)
        : "";
    const step =
      node.ignored ||
      r === "" ||
      r === "generic" ||
      r === "none" ||
      r === "presentation" ||
      r === "rootwebarea"
        ? 0
        : 1;
    for (const cid of node.childIds) {
      if (!depths.has(cid)) queue.push({ id: cid, depth: cur.depth + step });
    }
  }
  return depths;
}

function actionsForRole(role: string): readonly A11yActionKind[] {
  if (role === "textbox" || role === "searchbox" || role === "password_text") {
    return ["click", "type", "focus", "press"];
  }
  if (role === "combobox" || role === "listbox") {
    return ["click", "select", "focus", "press"];
  }
  return ["click", "hover", "focus", "press"];
}

async function collectLiveAxNodes(
  page: SnapshotPage,
  cdp: BrowserCdpSession,
  opts: { interactiveOnly: boolean; redact?: (s: string) => string },
): Promise<{ nodes: A11yNode[]; viewport: A11yViewport }> {
  const viewport = await readViewport(page, cdp);
  const axRes = (await cdp.send("Accessibility.getFullAXTree")) as {
    nodes?: CdpAXNode[];
  };
  const axNodes = Array.isArray(axRes?.nodes) ? axRes.nodes : [];

  let domMeta = new Map<number, DomNodeMeta>();
  let mainFrameId: string | undefined;
  let hasDomSnapshot = false;
  try {
    const domRes = await cdp.send("DOMSnapshot.captureSnapshot", {
      computedStyles: ["display", "visibility", "opacity"],
      includeDOMRects: true,
    });
    const parsed = parseDomSnapshot(domRes);
    domMeta = parsed.metaByNode;
    mainFrameId = parsed.mainFrameId;
    hasDomSnapshot = domMeta.size > 0;
  } catch {
    // Fallback to per-node DOM.describeNode / DOM.getBoxModel below.
  }
  if (mainFrameId === undefined) {
    mainFrameId = axNodes.find(
      (n) =>
        typeof n.role?.value === "string" &&
        normalizeRole(n.role.value) === "rootwebarea" &&
        n.frameId !== undefined,
    )?.frameId;
  }

  const depths = computeSemanticDepths(axNodes);
  const collected: A11yNode[] = [];

  for (const ax of axNodes) {
    if (ax.ignored) continue;
    const role =
      typeof ax.role?.value === "string" ? normalizeRole(ax.role.value) : "";
    if (
      role === "" ||
      role === "rootwebarea" ||
      role === "none" ||
      role === "presentation" ||
      role === "inlinetextbox"
    ) {
      continue;
    }
    if (opts.interactiveOnly && !isInteractiveRole(role)) continue;
    if (axProp(ax, "hidden") === true) continue;

    let meta =
      ax.backendDOMNodeId !== undefined
        ? domMeta.get(ax.backendDOMNodeId)
        : undefined;
    if (isCssHidden(meta)) continue;

    let bounds = meta?.bounds;
    const isSubframe =
      meta?.isSubframe === true ||
      (mainFrameId !== undefined &&
        ax.frameId !== undefined &&
        ax.frameId !== mainFrameId);
    if (hasDomSnapshot && meta !== undefined && bounds === undefined) continue;
    if (isSubframe && ax.backendDOMNodeId !== undefined) {
      const boxBounds = await queryBoxModel(cdp, ax.backendDOMNodeId);
      if (boxBounds !== undefined) bounds = boxBounds;
    } else if (!hasDomSnapshot && ax.backendDOMNodeId !== undefined) {
      if (!meta) {
        try {
          const desc = (await cdp.send("DOM.describeNode", {
            backendNodeId: ax.backendDOMNodeId,
          })) as { node?: { attributes?: string[] } };
          meta = parseDescribeAttrs(desc?.node?.attributes);
          if (isCssHidden(meta)) continue;
        } catch {
          // Optional on minimal fake CDP.
        }
      }
      bounds = await queryBoxModel(cdp, ax.backendDOMNodeId);
    }

    const axAc = axProp(ax, "autocomplete");
    const autocomplete =
      meta?.autocomplete ?? (typeof axAc === "string" ? axAc : undefined);
    const password = isPasswordInput({
      role,
      ...(meta?.htmlType !== undefined ? { htmlType: meta.htmlType } : {}),
      ...(autocomplete !== undefined ? { autocomplete } : {}),
    });

    const rawVal = ax.value?.value;
    const checkedRaw = axProp(ax, "checked");
    const checked: boolean | "mixed" | undefined =
      checkedRaw === "mixed"
        ? "mixed"
        : checkedRaw === true || checkedRaw === "true"
          ? true
          : checkedRaw === false || checkedRaw === "false"
            ? false
            : undefined;
    const expanded = axProp(ax, "expanded");
    const depth = ax.nodeId ? depths.get(ax.nodeId) : undefined;

    const candidate: A11yNode = {
      role,
      name: typeof ax.name?.value === "string" ? ax.name.value : "",
      source: "ax",
      interactive: isInteractiveRole(role),
      actionsSupported: actionsForRole(role),
      ...(password
        ? { isPassword: true }
        : typeof rawVal === "string" ||
            typeof rawVal === "number" ||
            typeof rawVal === "boolean"
          ? { value: String(rawVal) }
          : {}),
      ...(typeof ax.description?.value === "string"
        ? { description: ax.description.value }
        : {}),
      ...(axProp(ax, "disabled") === true || meta?.domDisabled
        ? { disabled: true }
        : {}),
      ...(axProp(ax, "focused") === true ? { focused: true } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(axProp(ax, "selected") === true ? { selected: true } : {}),
      ...(typeof expanded === "boolean" ? { expanded } : {}),
      ...(bounds !== undefined ? { bounds } : {}),
      ...(depth !== undefined ? { depth } : {}),
      ...(ax.backendDOMNodeId !== undefined
        ? {
            backendHandle: {
              kind: "cdp" as const,
              backendDOMNodeId: ax.backendDOMNodeId,
              ...(ax.frameId !== undefined ? { frameId: ax.frameId } : {}),
            },
          }
        : {}),
    };

    const sanitized = sanitizeNode(candidate, {
      viewport,
      interactiveOnly: opts.interactiveOnly,
      maxDepth: MAX_DEPTH_HARD,
      ...(opts.redact ? { redact: opts.redact } : {}),
    });
    if (sanitized !== null) collected.push(sanitized);
  }
  return { nodes: collected, viewport };
}

/** Captures an out-of-page CDP AXTree snapshot and stores numbered refs in `refStore`. */
export async function captureBrowserSnapshot(
  opts: CaptureSnapshotOptions,
): Promise<CaptureSnapshotResult> {
  const interactiveOnly = opts.interactiveOnly ?? true;
  return withCdp(opts.page, opts.cdp, async (cdp) => {
    const { nodes, viewport } = await collectLiveAxNodes(opts.page, cdp, {
      interactiveOnly,
      ...(opts.redact ? { redact: opts.redact } : {}),
    });
    const url = opts.page.url();
    const rawTitle = await opts.page.title().catch(() => "");
    const title = opts.redact ? opts.redact(rawTitle) : rawTitle;
    const scopeOrigin = originOf(url);

    const record = opts.refStore.putSnapshot({
      scopeKey: opts.scopeKey,
      ...(scopeOrigin !== undefined ? { scopeOrigin } : {}),
      title,
      url,
      viewport,
      nodes,
      ...(opts.maxRefs !== undefined ? { maxRefs: opts.maxRefs } : {}),
      ...(opts.lumaDigest !== undefined ? { lumaDigest: opts.lumaDigest } : {}),
    });
    return {
      record,
      text: formatSnapshot(
        record,
        opts.maxRefs !== undefined ? { maxRefs: opts.maxRefs } : undefined,
      ),
    };
  });
}

/**
 * Live pre-action re-verification for a `ref`:
 * 1. Origin & snapshot-epoch check via `RefStore`.
 * 2. Live DOM/AX re-query by `backendDOMNodeId` (`DOM.describeNode` + `DOM.getBoxModel` +
 *    `Accessibility.getPartialAXTree`).
 * 3. Same-origin SPA re-render recovery via `matchLiveNode` (<= 160px center drift).
 * 4. `DOM.scrollIntoViewIfNeeded` + fresh live post-scroll `DOM.getBoxModel`.
 */
export async function resolveLiveRef(opts: {
  page: SnapshotPage;
  cdp: BrowserCdpSession;
  refStore: RefStore;
  scopeKey: string;
  ref: RefId;
  snapshotId?: SnapshotId;
  redact?: (s: string) => string;
}): Promise<LiveRefResult> {
  const currentOrigin = originOf(opts.page.url()) ?? "null";
  const resolved = opts.refStore.resolveRef(opts.scopeKey, opts.ref, {
    ...(opts.snapshotId !== undefined ? { snapshotId: opts.snapshotId } : {}),
    currentOrigin,
  });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, message: resolved.message };
  }
  const { entry } = resolved;

  let backendDOMNodeId: number | undefined;
  let liveBounds: A11yBounds | undefined;
  let liveRole = entry.role;
  let liveName = entry.name;
  let isPassword = entry.isPassword === true;
  let detached = entry.backendHandle?.kind !== "cdp";

  if (entry.backendHandle?.kind === "cdp") {
    const id = entry.backendHandle.backendDOMNodeId;
    let descAttrs: DomNodeMeta | undefined;
    try {
      const desc = (await opts.cdp.send("DOM.describeNode", {
        backendNodeId: id,
      })) as { node?: { attributes?: string[] } };
      if (!desc?.node) detached = true;
      else descAttrs = parseDescribeAttrs(desc.node.attributes);
    } catch {
      detached = true;
    }

    if (!detached) {
      let partialNode: CdpAXNode | undefined;
      try {
        const partial = (await opts.cdp.send("Accessibility.getPartialAXTree", {
          backendNodeId: id,
          fetchRelatives: false,
        })) as { nodes?: CdpAXNode[] };
        const pNodes = Array.isArray(partial?.nodes) ? partial.nodes : [];
        partialNode =
          pNodes.find((n) => n.backendDOMNodeId === id) ?? pNodes[0];
      } catch {
        detached = true;
      }

      if (!detached) {
        const box = await queryBoxModel(opts.cdp, id);
        if (!box) {
          if (
            partialNode &&
            (partialNode.ignored ||
              axProp(partialNode, "hidden") === true ||
              axProp(partialNode, "disabled") === true ||
              isCssHidden(descAttrs))
          ) {
            return { ok: false, code: "stale_ref", message: STALE_REF_MSG };
          }
          detached = true;
        } else {
          if (
            !isVisibleBounds(box) ||
            isCssHidden(descAttrs) ||
            descAttrs?.domDisabled
          ) {
            return { ok: false, code: "stale_ref", message: STALE_REF_MSG };
          }
          if (partialNode) {
            if (
              partialNode.ignored ||
              axProp(partialNode, "hidden") === true ||
              axProp(partialNode, "disabled") === true
            ) {
              return { ok: false, code: "stale_ref", message: STALE_REF_MSG };
            }
            const pRole =
              typeof partialNode.role?.value === "string"
                ? normalizeRole(partialNode.role.value)
                : "";
            const pName =
              typeof partialNode.name?.value === "string"
                ? cleanA11yText(
                    partialNode.name.value,
                    MAX_NAME_CHARS,
                    opts.redact,
                  )
                : "";
            if (
              (pRole !== "" && pRole !== entry.role) ||
              pName !== entry.name
            ) {
              return { ok: false, code: "stale_ref", message: STALE_REF_MSG };
            }
            liveRole = pRole || entry.role;
            liveName = pName;
          }
          isPassword =
            isPassword ||
            isPasswordInput({
              role: liveRole,
              ...(descAttrs?.htmlType ? { htmlType: descAttrs.htmlType } : {}),
              ...(descAttrs?.autocomplete
                ? { autocomplete: descAttrs.autocomplete }
                : {}),
            });
          backendDOMNodeId = id;
          liveBounds = box;
        }
      }
    }
  }

  if (detached) {
    const recoveryOrigin = originOf(opts.page.url()) ?? "null";
    if (
      entry.scopeOrigin !== undefined &&
      recoveryOrigin !== entry.scopeOrigin
    ) {
      return {
        ok: false,
        code: "origin_mismatch",
        message: `ref ${opts.ref} belongs to origin ${entry.scopeOrigin}, not ${recoveryOrigin}`,
      };
    }
    const { nodes } = await collectLiveAxNodes(opts.page, opts.cdp, {
      interactiveOnly: false,
      ...(opts.redact ? { redact: opts.redact } : {}),
    });
    const matched = matchLiveNode(
      entry,
      nodes,
      opts.redact ? { redact: opts.redact } : undefined,
    );
    if (!matched.ok) {
      return { ok: false, code: "stale_ref", message: matched.message };
    }
    if (matched.node.backendHandle?.kind === "cdp") {
      backendDOMNodeId = matched.node.backendHandle.backendDOMNodeId;
    }
    liveBounds = matched.node.bounds;
    liveRole = matched.node.role;
    liveName = matched.node.name;
    isPassword = isPassword || matched.node.isPassword === true;
  }

  if (backendDOMNodeId !== undefined) {
    await opts.cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: backendDOMNodeId })
      .catch(() => {});
    const postScrollBox = await queryBoxModel(opts.cdp, backendDOMNodeId);
    if (postScrollBox !== undefined) liveBounds = postScrollBox;
  }

  if (liveBounds !== undefined && !isVisibleBounds(liveBounds)) {
    return { ok: false, code: "stale_ref", message: STALE_REF_MSG };
  }

  return {
    ok: true,
    entry,
    ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}),
    ...(liveBounds !== undefined ? { bounds: liveBounds } : {}),
    role: liveRole,
    name: liveName,
    isPassword,
  };
}
