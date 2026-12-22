/**
 * Authorized post-`authorize` semantic Computer Use resolution inside `packages/hub/src/agent/dispatch/`.
 *
 * Security invariants:
 * 1. Runs strictly AFTER `ctx.authorize(...)` succeeds (human `screen_session` approval gates
 *    every screenshot and a11y tree read).
 * 2. Marks `state.markTainted(["screen"])` unconditionally whenever semantic fields are present.
 * 3. Strips ALL Hub-only fields (`target`, `toTarget`, `locate`, `verify`) before calling
 *    `ctx.router.call(...)` so nodes never receive unknown arguments.
 * 4. Strictly inside `packages/hub/src/agent/dispatch/` (passes `dispatch-boundary.test.ts`).
 */
import type {
  Attachment,
  Bot,
  DeviceId,
  Risk,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import { newId as genId } from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import {
  DecisionsApiError,
  extractA11yCandidates,
  GroundingError,
  type GroundResult,
  locatePoint,
  selectRef,
  stripComputerUseFields,
  type VerifyResult,
  verifyQuestion,
} from "../../computer-use/index.ts";
import type { ComputerUseResolver } from "../../computer-use/resolver.ts";
import type { ToolResult } from "../../nodes/router.ts";
import type { TurnState } from "./turn-state.ts";

export interface ComputerUseDispatchCtx {
  userId: UserId;
  bot: Bot;
  deviceId?: DeviceId | undefined;
  defaultDeviceId?: DeviceId | undefined;
  allowedDevices: Bot["allowedDevices"];
  signal: AbortSignal;
  state: TurnState;
  router: {
    call(req: {
      userId: UserId;
      deviceId?: DeviceId;
      defaultDeviceId?: DeviceId;
      allowedDevices: Bot["allowedDevices"];
      tool: string;
      args: Record<string, unknown>;
      risk: Risk;
      botId: Bot["id"];
      signal: AbortSignal;
      callId: ToolCallId;
    }): Promise<ToolResult>;
  };
  resolver: ComputerUseResolver;
  attachments?:
    | (Pick<AttachmentStore, "read"> & Partial<Pick<AttachmentStore, "remove">>)
    | undefined;
  /** Whether an active `screen_session` grant covers this device and conversation. */
  hasActiveScreenSession?: (() => boolean) | boolean | undefined;
}

function isScreenSessionActive(ctx: ComputerUseDispatchCtx): boolean {
  return typeof ctx.hasActiveScreenSession === "function"
    ? ctx.hasActiveScreenSession()
    : ctx.hasActiveScreenSession === true;
}

function sanitizeNoteLabel(text: string, maxLen = 160): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : text[i];
  }
  return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** Formats a Computer Use grounding failure concisely without leaking raw secrets or bodies. */
export function formatGroundingError(err: unknown): string {
  if (err instanceof DecisionsApiError) {
    let detail = "";
    try {
      const parsed = JSON.parse(err.body) as {
        error?: { message?: unknown; status?: unknown };
      };
      if (typeof parsed.error?.message === "string") {
        detail = `: ${sanitizeNoteLabel(parsed.error.message, 120)}`;
      }
    } catch {
      // Keep status-only summary for non-JSON error bodies.
    }
    return `Decisions API HTTP ${err.status}${detail}`;
  }
  if (err instanceof GroundingError) {
    return `${sanitizeNoteLabel(err.code, 40)}: ${sanitizeNoteLabel(err.message, 140)}`;
  }
  if (err instanceof Error) {
    return sanitizeNoteLabel(err.message || err.name, 140);
  }
  return "unexpected grounding error";
}

/** Reads width/height directly from a PNG IHDR header without decompressing pixels. */
function readPngDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > 20_000 || height > 20_000) {
    return undefined;
  }
  return { width, height };
}

function parseScreenshotOutputMeta(output: string): {
  display?: string;
  width?: number;
  height?: number;
} {
  const displayMatch = /screenshot of ([^(]+?)\s*\(/i.exec(output);
  const rawDisplay = displayMatch?.[1]?.trim();
  const display =
    rawDisplay && rawDisplay.toLowerCase() !== "the primary display"
      ? rawDisplay
      : undefined;
  const logicalMatch = /logical\s+(\d{2,5})[×x](\d{2,5})/i.exec(output);
  if (logicalMatch) {
    return {
      ...(display ? { display } : {}),
      width: Number(logicalMatch[1]),
      height: Number(logicalMatch[2]),
    };
  }
  const dimMatch = /\((\d{2,5})[×x](\d{2,5})\)/.exec(output);
  if (dimMatch) {
    return {
      ...(display ? { display } : {}),
      width: Number(dimMatch[1]),
      height: Number(dimMatch[2]),
    };
  }
  return display ? { display } : {};
}

function parseDisplayLogicalSize(
  listOutput: string,
  preferredDisplay: string | undefined,
): { width: number; height: number } | undefined {
  const displays: Array<{
    id: string;
    name: string;
    primary: boolean;
    width: number;
    height: number;
  }> = [];
  for (const line of listOutput.split(/\r?\n/)) {
    if (line.trim() === "Windows:") break;
    const m =
      /^-\s*([^:]+):\s*(.+?)\s*(\(primary\)\s*)?(\d{2,5})[×x](\d{2,5})\s*$/.exec(
        line.trim(),
      );
    if (!m) continue;
    const id = m[1]?.trim() ?? "";
    const name = m[2]?.trim() ?? "";
    const primary = Boolean(m[3]);
    const width = Number(m[4]);
    const height = Number(m[5]);
    if (width > 0 && height > 0) {
      displays.push({ id, name, primary, width, height });
    }
  }
  if (displays.length === 0) return undefined;
  if (preferredDisplay) {
    const matched = displays.find(
      (d) => d.id === preferredDisplay || d.name === preferredDisplay,
    );
    if (matched) return { width: matched.width, height: matched.height };
  }
  const primary = displays.find((d) => d.primary) ?? displays[0];
  return primary ? { width: primary.width, height: primary.height } : undefined;
}

async function resolveLogicalDimensions(
  ctx: ComputerUseDispatchCtx,
  tool: string,
  png: Uint8Array,
  shotOutput: string | undefined,
  requestedDisplay?: string,
): Promise<{ logicalWidth?: number; logicalHeight?: number }> {
  const pngDims = readPngDimensions(png);
  if (!pngDims) return {};
  const meta = shotOutput ? parseScreenshotOutputMeta(shotOutput) : {};
  if (
    meta.width !== undefined &&
    meta.height !== undefined &&
    (meta.width > pngDims.width || meta.height > pngDims.height)
  ) {
    return { logicalWidth: meta.width, logicalHeight: meta.height };
  }
  // Native capture backends downscale oversized PNGs to 1280px wide before upload.
  // Query gui_windows(mode="list") to recover the true logical display dimensions.
  if (tool !== "desktop" && pngDims.width === 1280) {
    try {
      const listed = await subCall(ctx, "gui_windows", { mode: "list" });
      if (listed.status === "ok") {
        const displayDims = parseDisplayLogicalSize(
          listed.output,
          requestedDisplay ?? meta.display,
        );
        if (
          displayDims &&
          (displayDims.width > pngDims.width ||
            displayDims.height > pngDims.height)
        ) {
          const pngAspect = pngDims.width / pngDims.height;
          const logicalAspect = displayDims.width / displayDims.height;
          if (Math.abs(pngAspect - logicalAspect) <= 0.05) {
            return {
              logicalWidth: displayDims.width,
              logicalHeight: displayDims.height,
            };
          }
        }
      }
    } catch {
      // Fall back to PNG dimensions when display list is unavailable.
    }
  }
  return {};
}

export function hasComputerUseFields(
  tool: string,
  args: Record<string, unknown>,
): boolean {
  if (
    tool !== "gui_mouse" &&
    tool !== "gui_keyboard" &&
    tool !== "gui_screenshot" &&
    tool !== "desktop"
  ) {
    return false;
  }
  return (
    typeof args.target === "string" ||
    typeof args.toTarget === "string" ||
    typeof args.locate === "string" ||
    typeof args.verify === "string"
  );
}

async function readFirstImagePng(
  ctx: ComputerUseDispatchCtx,
  result: { attachments?: readonly Attachment[] | undefined },
  opts: { removeAfterRead?: boolean } = {},
): Promise<Uint8Array | undefined> {
  const atts = result.attachments;
  if (!ctx.attachments || !atts?.length) return undefined;
  const img = atts.find((a) => a.mediaType.startsWith("image/"));
  try {
    if (!img) return undefined;
    const read = await ctx.attachments.read(ctx.userId, img.id);
    if (!read) return undefined;
    return new Uint8Array(read.bytes);
  } finally {
    if (opts.removeAfterRead && ctx.attachments.remove) {
      for (const att of atts) {
        await ctx.attachments.remove(ctx.userId, att.id).catch(() => {});
      }
    }
  }
}

async function subCall(
  ctx: ComputerUseDispatchCtx,
  tool: string,
  args: Record<string, unknown>,
  risk: Risk = "read",
): Promise<ToolResult> {
  return ctx.router.call({
    userId: ctx.userId,
    ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}),
    ...(ctx.defaultDeviceId ? { defaultDeviceId: ctx.defaultDeviceId } : {}),
    allowedDevices: ctx.allowedDevices,
    tool,
    args,
    risk,
    botId: ctx.bot.id,
    signal: ctx.signal,
    callId: genId("toolCall"),
  });
}

async function groundSemanticTarget(
  ctx: ComputerUseDispatchCtx,
  tool: string,
  target: string,
  boxId?: unknown,
  opts: { forcePoint?: boolean; display?: unknown } = {},
): Promise<GroundResult> {
  const backend = ctx.resolver.resolve(ctx.userId, ctx.bot);
  if (!backend) {
    return {
      kind: "not_found",
      confidence: 0,
      reason: "no Computer Use or fallback model is available",
    };
  }

  // Step 1: fast a11y-tree ref selection (1 call, ~120-250ms), bypassed when pixel
  // coordinates are strictly required (e.g. gui_mouse drag/scroll and toTarget).
  let screenshotPng: Uint8Array | undefined;
  let shotOutput: string | undefined;
  if (!opts.forcePoint) {
    let treeText = "";
    try {
      if (tool === "desktop") {
        const snap = await subCall(ctx, "desktop", {
          action: "snapshot",
          ...(typeof boxId === "string" ? { boxId } : {}),
        });
        if (snap.status === "ok") treeText = snap.output;
      } else {
        const win = await subCall(ctx, "gui_windows", { mode: "tree" });
        if (win.status === "ok") treeText = win.output;
      }
    } catch {
      treeText = "";
    }

    const candidates = extractA11yCandidates(treeText);
    if (candidates.length > 0) {
      const refRes = await selectRef({
        backend,
        target,
        candidates,
        signal: ctx.signal,
      });
      if (refRes.kind === "ref") return refRes;
    }
  }

  // Step 2: visual coordinate grounding on clean screenshot (temporary attachment removed in finally).
  const display = typeof opts.display === "string" ? opts.display : undefined;
  try {
    if (tool === "desktop") {
      const shot = await subCall(ctx, "desktop", {
        action: "screenshot",
        ...(typeof boxId === "string" ? { boxId } : {}),
      });
      if (shot.status === "ok") {
        shotOutput = shot.output;
        screenshotPng = await readFirstImagePng(ctx, shot, {
          removeAfterRead: true,
        });
      }
    } else {
      const shot = await subCall(ctx, "gui_screenshot", {
        ...(display ? { display } : {}),
      });
      if (shot.status === "ok") {
        shotOutput = shot.output;
        screenshotPng = await readFirstImagePng(ctx, shot, {
          removeAfterRead: true,
        });
      }
    }
  } catch {
    screenshotPng = undefined;
  }

  if (!screenshotPng) {
    return {
      kind: "not_found",
      confidence: 0,
      reason: "could not capture screenshot for visual grounding",
    };
  }
  const logical = await resolveLogicalDimensions(
    ctx,
    tool,
    screenshotPng,
    shotOutput,
    display,
  );
  return locatePoint({
    backend,
    target,
    imagePng: screenshotPng,
    ...logical,
    signal: ctx.signal,
  });
}

export interface PrepareArgsOutcome {
  ok: true;
  args: Record<string, unknown>;
  /** Optional focus click coordinates to send before `gui_keyboard` when target resolved to a point. */
  focusPoint?: { x: number; y: number };
  /** Retained post-capture `locate` / `verify` queries to run on the resulting screenshot. */
  postLocate?: string;
  postVerify?: string;
}

export interface PrepareArgsFailure {
  ok: false;
  message: string;
}

/**
 * Resolves any semantic `target`/`toTarget` BEFORE the final canonical `ctx.router.call`,
 * ALWAYS marks `state.markTainted(["screen"])`, and strips all Hub-only fields from `args`.
 */
export async function prepareComputerUseArgs(
  ctx: ComputerUseDispatchCtx,
  tool: string,
  rawArgs: Record<string, unknown>,
): Promise<PrepareArgsOutcome | PrepareArgsFailure> {
  // Sticky screen taint applies unconditionally whenever semantic grounding is invoked.
  ctx.state.markTainted(["screen"]);

  const target =
    typeof rawArgs.target === "string" && rawArgs.target.trim().length > 0
      ? rawArgs.target.trim()
      : undefined;
  const toTarget =
    typeof rawArgs.toTarget === "string" && rawArgs.toTarget.trim().length > 0
      ? rawArgs.toTarget.trim()
      : undefined;
  const postLocate =
    typeof rawArgs.locate === "string" && rawArgs.locate.trim().length > 0
      ? rawArgs.locate.trim()
      : undefined;
  const postVerify =
    typeof rawArgs.verify === "string" && rawArgs.verify.trim().length > 0
      ? rawArgs.verify.trim()
      : undefined;

  const args = stripComputerUseFields(rawArgs);
  let focusPoint: { x: number; y: number } | undefined;
  const forcePoint =
    tool === "gui_mouse" &&
    (args.action === "drag" || args.action === "scroll");

  if (target) {
    const resolved = await groundSemanticTarget(ctx, tool, target, args.boxId, {
      forcePoint,
      display: args.display,
    });
    if (resolved.kind === "not_found") {
      const why = resolved.reason
        ? sanitizeNoteLabel(resolved.reason, 140)
        : "";
      return {
        ok: false,
        message: why
          ? `Could not locate requested UI target on screen (${why})`
          : "Could not locate requested UI target on screen",
      };
    }
    if (resolved.kind === "ref" && !forcePoint) {
      args.ref = resolved.ref;
    } else if (resolved.kind === "point") {
      if (tool === "gui_keyboard") {
        if (!isScreenSessionActive(ctx)) {
          return {
            ok: false,
            message:
              "Focusing a visual coordinate for keyboard input requires an active screen-control session",
          };
        }
        focusPoint = { x: resolved.x, y: resolved.y };
      } else {
        args.x = resolved.x;
        args.y = resolved.y;
      }
    } else {
      return {
        ok: false,
        message: "Could not locate pixel coordinates for requested UI target",
      };
    }
  }

  if (tool === "gui_mouse" && toTarget) {
    const resolvedTo = await groundSemanticTarget(
      ctx,
      tool,
      toTarget,
      args.boxId,
      { forcePoint: true, display: args.display },
    );
    if (resolvedTo.kind !== "point") {
      return {
        ok: false,
        message: "Could not locate drag destination on screen",
      };
    }
    args.toX = resolvedTo.x;
    args.toY = resolvedTo.y;
  }

  return {
    ok: true,
    args,
    ...(focusPoint ? { focusPoint } : {}),
    ...(postLocate ? { postLocate } : {}),
    ...(postVerify ? { postVerify } : {}),
  };
}

/** Dispatches a focus click before `gui_keyboard` when target resolved to pixel coordinates and a screen_session grant is active. */
export async function dispatchFocusClick(
  ctx: ComputerUseDispatchCtx,
  point: { x: number; y: number },
): Promise<void> {
  if (!isScreenSessionActive(ctx)) {
    throw new Error("active screen_session required for visual focus click");
  }
  await subCall(
    ctx,
    "gui_mouse",
    { action: "click", x: point.x, y: point.y },
    "write",
  );
}

/** Runs optional post-capture `locate` and/or `verify` on the returned screenshot attachment. */
export async function runPostCaptureGrounding(
  ctx: ComputerUseDispatchCtx,
  result: {
    output?: string | undefined;
    attachments?: readonly Attachment[] | undefined;
  },
  opts: {
    tool?: string | undefined;
    display?: string | undefined;
    locate?: string | undefined;
    verify?: string | undefined;
  },
): Promise<string> {
  if (!opts.locate && !opts.verify) return "";
  const backend = ctx.resolver.resolve(ctx.userId, ctx.bot);
  if (!backend) return "";
  const png = await readFirstImagePng(ctx, result, { removeAfterRead: false });
  if (!png) return "";

  const tasks: Promise<string>[] = [];
  if (opts.locate) {
    const safeLocate = sanitizeNoteLabel(opts.locate, 200);
    tasks.push(
      (async () => {
        try {
          const logical = await resolveLogicalDimensions(
            ctx,
            opts.tool ?? "gui_screenshot",
            png,
            result.output,
            opts.display,
          );
          const located = await locatePoint({
            backend,
            target: safeLocate,
            imagePng: png,
            ...logical,
            signal: ctx.signal,
          });
          if (located.kind === "point") {
            return `[grounding locate="${safeLocate}"]: point (${located.x}, ${located.y}) confidence=${located.confidence.toFixed(2)} method=${located.method}`;
          }
          if (located.kind === "ref") {
            return `[grounding locate="${safeLocate}"]: ref [${located.ref}] confidence=${located.confidence.toFixed(2)} method=${located.method}`;
          }
          const why = located.reason
            ? ` (${sanitizeNoteLabel(located.reason, 120)})`
            : "";
          return `[grounding locate="${safeLocate}"]: not_found${why}`;
        } catch (err) {
          return `[grounding locate="${safeLocate}"]: error (${formatGroundingError(err)})`;
        }
      })(),
    );
  }
  if (opts.verify) {
    const safeVerify = sanitizeNoteLabel(opts.verify, 200);
    tasks.push(
      (async () => {
        try {
          const verified: VerifyResult = await verifyQuestion({
            backend,
            question: safeVerify,
            imagePng: png,
            signal: ctx.signal,
          });
          return `[grounding verify="${safeVerify}"]: ${verified.yes ? "YES" : "NO"} confidence=${verified.confidence.toFixed(2)} method=${verified.method}`;
        } catch (err) {
          return `[grounding verify="${safeVerify}"]: error (${formatGroundingError(err)})`;
        }
      })(),
    );
  }
  const notes = await Promise.all(tasks);
  return notes.length > 0 ? notes.join("\n") : "";
}
