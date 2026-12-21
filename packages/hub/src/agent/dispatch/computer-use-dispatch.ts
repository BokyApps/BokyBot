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
  newId,
  Risk,
  ToolCallId,
  UserId,
} from "@bokybot/protocol";
import { newId as genId } from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import {
  extractA11yCandidates,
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
  attachments?: Pick<AttachmentStore, "read"> | undefined;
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
): Promise<Uint8Array | undefined> {
  if (!ctx.attachments || !result.attachments?.length) return undefined;
  const img = result.attachments.find((a) => a.mediaType.startsWith("image/"));
  if (!img) return undefined;
  const read = await ctx.attachments.read(ctx.userId, img.id);
  if (!read) return undefined;
  return new Uint8Array(read.bytes);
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
): Promise<GroundResult> {
  const backend = ctx.resolver.resolve(ctx.userId, ctx.bot);
  if (!backend) {
    return {
      kind: "not_found",
      confidence: 0,
      reason: "no Computer Use or fallback model is available",
    };
  }

  // Step 1: fast a11y-tree ref selection (1 call, ~120-250ms).
  let treeText = "";
  let screenshotPng: Uint8Array | undefined;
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

  // Step 2: visual coordinate grounding on clean screenshot.
  try {
    if (tool === "desktop") {
      const shot = await subCall(ctx, "desktop", {
        action: "screenshot",
        ...(typeof boxId === "string" ? { boxId } : {}),
      });
      if (shot.status === "ok") {
        screenshotPng = await readFirstImagePng(ctx, shot);
      }
    } else {
      const shot = await subCall(ctx, "gui_screenshot", {});
      if (shot.status === "ok") {
        screenshotPng = await readFirstImagePng(ctx, shot);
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
  return locatePoint({
    backend,
    target,
    imagePng: screenshotPng,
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

  if (target) {
    const resolved = await groundSemanticTarget(ctx, tool, target, args.boxId);
    if (resolved.kind === "not_found") {
      return {
        ok: false,
        message: `Could not locate target "${target}": ${resolved.reason}`,
      };
    }
    if (resolved.kind === "ref") {
      args.ref = resolved.ref;
    } else if (tool === "gui_keyboard") {
      focusPoint = { x: resolved.x, y: resolved.y };
    } else {
      args.x = resolved.x;
      args.y = resolved.y;
    }
  }

  if (tool === "gui_mouse" && toTarget) {
    const resolvedTo = await groundSemanticTarget(
      ctx,
      tool,
      toTarget,
      args.boxId,
    );
    if (resolvedTo.kind === "not_found") {
      return {
        ok: false,
        message: `Could not locate drag destination "${toTarget}": ${resolvedTo.reason}`,
      };
    }
    if (resolvedTo.kind === "ref") {
      args.toRef = resolvedTo.ref;
    } else {
      args.toX = resolvedTo.x;
      args.toY = resolvedTo.y;
    }
  }

  return {
    ok: true,
    args,
    ...(focusPoint ? { focusPoint } : {}),
    ...(postLocate ? { postLocate } : {}),
    ...(postVerify ? { postVerify } : {}),
  };
}

/** Dispatches a read-only focus click before `gui_keyboard` when target resolved to pixel coordinates. */
export async function dispatchFocusClick(
  ctx: ComputerUseDispatchCtx,
  point: { x: number; y: number },
): Promise<void> {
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
  result: { attachments?: readonly Attachment[] | undefined },
  opts: { locate?: string | undefined; verify?: string | undefined },
): Promise<string> {
  if (!opts.locate && !opts.verify) return "";
  const backend = ctx.resolver.resolve(ctx.userId, ctx.bot);
  if (!backend) return "";
  const png = await readFirstImagePng(ctx, result);
  if (!png) return "";

  const notes: string[] = [];
  if (opts.locate) {
    const located = await locatePoint({
      backend,
      target: opts.locate,
      imagePng: png,
      signal: ctx.signal,
    });
    if (located.kind === "point") {
      notes.push(
        `[grounding locate="${opts.locate}"]: point (${located.x}, ${located.y}) confidence=${located.confidence.toFixed(2)} method=${located.method}`,
      );
    } else if (located.kind === "ref") {
      notes.push(
        `[grounding locate="${opts.locate}"]: ref [${located.ref}] confidence=${located.confidence.toFixed(2)} method=${located.method}`,
      );
    } else {
      notes.push(
        `[grounding locate="${opts.locate}"]: not_found (${located.reason})`,
      );
    }
  }
  if (opts.verify) {
    const verified: VerifyResult = await verifyQuestion({
      backend,
      question: opts.verify,
      imagePng: png,
      signal: ctx.signal,
    });
    notes.push(
      `[grounding verify="${opts.verify}"]: ${verified.yes ? "YES" : "NO"} confidence=${verified.confidence.toFixed(2)} method=${verified.method} — ${verified.summary}`,
    );
  }
  return notes.length > 0 ? `\n${notes.join("\n")}` : "";
}
