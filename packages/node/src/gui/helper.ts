/**
 * The node's side of the node ↔ GUI helper channel (N-20, S-05).
 *
 * GUI control cannot live in the node: a service has no access to the user's session on any
 * of the three operating systems (S-05 §1). So a small per-user helper runs *in* the session
 * — on a desktop with the Tauri app (U-20) the app is the helper — and the node asks it for
 * one screenshot, pointer event, keystroke or window list at a time over a **local socket**.
 *
 * - **One request, one connection.** No shared session state to keep consistent, and a call
 *   that dies leaves nothing behind but a closed socket.
 * - **Newline-delimited JSON, one line each way.** A reply that isn't one line, or whose id
 *   isn't the request's, is refused: the helper is a separate binary a compromised one must
 *   not be able to steer the node with.
 * - **The helper's words are not the node's.** A reply is validated field by field and an
 *   error is reported as one of a fixed set of rule-only messages; the helper's own text is
 *   dropped (it can quote a window title, which is screen content).
 * - **Bounded.** Line length, image size, list length and the exchange timeout are all
 *   capped, so a runaway helper can't exhaust the node.
 *
 * The helper binary itself is not in this package (S-05: a separately signed per-user binary,
 * or the U-20 desktop app): this module is the contract it has to answer, and everything a
 * test needs to drive it without one.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import type { ErrorInfo } from "@bokybot/protocol";
import { z } from "zod";
import {
  A11yActionKindSchema,
  type A11yBounds,
  A11yBoundsSchema,
  type A11yNode,
  A11ySourceSchema,
  isPasswordInput,
  MAX_REFS_HARD,
  normalizeRole,
} from "../a11y/index.ts";
import {
  type GuiArrangeState,
  type GuiBatchStep,
  type GuiBatchTransform,
  type GuiButton,
  type GuiKeyboardAction,
  type GuiMouseInjectAction,
  type GuiPace,
  MAX_BATCH_STEPS,
  MAX_HELPER_LINE_BYTES,
  MAX_LISTED,
  MAX_PNG_BYTES,
} from "./def.ts";
import {
  verifyWin32PipeOwner,
  type Win32PipeSecurityOps,
} from "./win32-endpoint.ts";

/** Handle for a semantic accessibility action on the helper wire. */
export type GuiA11yHandle =
  | { kind: "atspi"; busName: string; objectPath: string }
  | { kind: "uia"; runtimeId: string };

export type GuiA11yAction = "click" | "focus" | "type" | "select";

/**
 * One request to the helper. `id` must come back untouched. The optional fields are
 * written `| undefined` so a request read by the helper's own schema (which is the
 * node's schema) is the same type: `exactOptionalPropertyTypes` is on.
 */
export type GuiRequest =
  | { id: string; op: "screenshot"; display?: string | undefined }
  | {
      id: string;
      op: "mouse";
      action: GuiMouseInjectAction;
      x?: number | undefined;
      y?: number | undefined;
      toX?: number | undefined;
      toY?: number | undefined;
      dx?: number | undefined;
      dy?: number | undefined;
      button: GuiButton;
      durationMs?: number | undefined;
    }
  | {
      id: string;
      op: "keyboard";
      action: GuiKeyboardAction;
      text?: string | undefined;
      key?: string | undefined;
      keys?: string[] | undefined;
    }
  | { id: string; op: "windows" }
  | { id: string; op: "focus_window"; window: string }
  | {
      id: string;
      op: "a11y_tree";
      window?: string | undefined;
      interactiveOnly?: boolean | undefined;
      maxNodes?: number | undefined;
    }
  | {
      id: string;
      op: "a11y_act";
      handle: GuiA11yHandle;
      action: GuiA11yAction;
      text?: string | undefined;
      childIndex?: number | undefined;
      windowApp?: string | undefined;
      windowTitle?: string | undefined;
      bounds?: A11yBounds | undefined;
    }
  | { id: string; op: "panic" }
  | { id: string; op: "resume" }
  | {
      id: string;
      op: "wait_screen";
      mode: "change" | "settle";
      display?: string | undefined;
      timeoutMs?: number | undefined;
      pollMs?: number | undefined;
      thresholdPct?: number | undefined;
      settleMs?: number | undefined;
      baselineSeq?: number | undefined;
    }
  | {
      id: string;
      op: "preview_frame";
      sinceSeq?: number | undefined;
      display?: string | undefined;
      maxWidth?: number | undefined;
      maxBytes?: number | undefined;
    }
  | { id: string; op: "preview_stop" }
  | {
      id: string;
      op: "arrange_window";
      window: string;
      state: GuiArrangeState;
    }
  | {
      id: string;
      op: "batch";
      steps: GuiBatchStep[];
      pace?: GuiPace | undefined;
      transform?: GuiBatchTransform | undefined;
      /** Hard execution deadline for the steps, ms. */
      timeoutMs?: number | undefined;
      final?:
        | {
            wait?: "none" | "change" | "settle" | undefined;
            waitTimeoutMs?: number | undefined;
            screenshot?: boolean | undefined;
          }
        | undefined;
    };

export interface HelperTransport {
  /** One exchange: sends `req`, resolves the helper's reply. Rejects with a `GuiExchangeError`. */
  request(
    req: GuiRequest,
    options: { endpoint: string; timeoutMs: number; signal: AbortSignal },
  ): Promise<unknown>;
}

/** Why an exchange failed, in the codes the node reports. */
export type GuiFailureCode =
  | "gui_unavailable"
  | "gui_timeout"
  | "gui_bad_response"
  | "gui_refused";

export class GuiExchangeError extends Error {
  constructor(
    readonly failure: GuiFailureCode,
    /** The helper's own code, for the refusals it is allowed to name. */
    readonly helperCode?: string,
  ) {
    super(failure);
    this.name = "GuiExchangeError";
  }
}

const REQUEST_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const coord = z.number().int().min(0).max(100_000);

const displaySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
  name: z.string().max(200),
  width: coord,
  height: coord,
  primary: z.boolean(),
});

/**
 * One window. The list is in stacking order, topmost first, so the node can tell which window
 * a point lands on; `focused` marks the one that gets keystrokes and `minimized` the ones not
 * on screen (SEC-40's deny-list reads all three). `app` must be filled in: a window with no
 * app name counts as protected, so the deny-list fails closed on it.
 */
const windowSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
  title: z.string().max(400),
  app: z.string().max(200),
  x: coord,
  y: coord,
  width: coord,
  height: coord,
  focused: z.boolean().optional(),
  minimized: z.boolean().optional(),
  fullscreen: z.boolean().optional(),
  floating: z.boolean().optional(),
});

/** A PNG: base64 only, and no bigger than the Hub will keep (U-23). */
const pngSchema = z
  .string()
  .max(Math.ceil(MAX_PNG_BYTES / 3) * 4 + 16)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);

const screenshotReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  display: z.string().max(64).optional(),
  width: coord,
  height: coord,
  png: pngSchema,
});

const mouseReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  x: coord,
  y: coord,
});

const keyboardReply = z.object({ id: REQUEST_ID, ok: z.literal(true) });

const windowsReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  displays: z.array(displaySchema).max(MAX_LISTED),
  windows: z.array(windowSchema).max(MAX_LISTED),
});

const focusWindowReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  window: windowSchema,
});

/** Shared regex for Windows UIA runtime IDs (including negative signed 32-bit MSAA IDs like `42.198342.4.-4`). */
export const UIA_RUNTIME_ID_RE = /^-?[0-9]+(?:\.-?[0-9]+)*$/;

export const a11yHandleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("atspi"),
    busName: z.string().min(1).max(255),
    objectPath: z
      .string()
      .regex(/^\/[A-Za-z0-9_/]*$/)
      .max(512),
  }),
  z.object({
    kind: z.literal("uia"),
    runtimeId: z.string().regex(UIA_RUNTIME_ID_RE).max(128),
  }),
]);

const a11yNodeReplySchema = z.object({
  role: z.string().min(1).max(64),
  name: z.string().max(400),
  value: z.string().max(400).optional(),
  description: z.string().max(400).optional(),
  isPassword: z.boolean().optional(),
  disabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  checked: z.union([z.boolean(), z.literal("mixed")]).optional(),
  selected: z.boolean().optional(),
  expanded: z.boolean().optional(),
  hidden: z.boolean().optional(),
  bounds: A11yBoundsSchema.optional(),
  windowId: z.string().max(64).optional(),
  windowApp: z.string().max(200).optional(),
  windowTitle: z.string().max(400).optional(),
  depth: z.number().int().min(0).max(64).optional(),
  interactive: z.boolean().optional(),
  backendHandle: a11yHandleSchema.optional(),
  actionsSupported: z.array(A11yActionKindSchema).max(8).optional(),
  source: A11ySourceSchema,
});

const a11yTreeReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  available: z.boolean(),
  nodes: z.array(a11yNodeReplySchema).max(MAX_REFS_HARD),
});

const simpleOkReply = z.object({ id: REQUEST_ID, ok: z.literal(true) });

const waitScreenReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  settled: z.boolean(),
  changed: z.boolean(),
  diffPct: z.number().min(0).max(100),
  elapsedMs: z.number().int().min(0),
  seq: z.number().int().min(0),
  width: coord,
  height: coord,
  display: z.string().max(64).optional(),
  png: pngSchema.optional(),
});

const previewFrameReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  status: z.enum([
    "frame",
    "unchanged",
    "paused_protected",
    "stopped_override",
  ]),
  seq: z.number().int().min(0),
  width: coord.optional(),
  height: coord.optional(),
  png: pngSchema.optional(),
});

const arrangeWindowReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  window: windowSchema,
});

const STOP_CODE = z.string().regex(/^[a-z0-9_]{1,32}$/);
const count = z.number().int().min(0).max(1_000_000);

const batchReply = z.object({
  id: REQUEST_ID,
  ok: z.literal(true),
  total: z.number().int().min(1).max(MAX_BATCH_STEPS),
  completed: z.number().int().min(0).max(MAX_BATCH_STEPS),
  stopped: z
    .object({
      step: z.number().int().min(1).max(MAX_BATCH_STEPS),
      code: STOP_CODE,
    })
    .optional(),
  counts: z.object({
    moves: count,
    clicks: count,
    strokes: count,
    strokePoints: count,
    scrolls: count,
    keys: count,
    typedChars: count,
    sleeps: count,
    waits: count,
    focuses: count,
    arranges: count,
  }),
  elapsedMs: z.number().int().min(0),
  arranged: z
    .array(
      z.object({
        id: windowSchema.shape.id,
        state: z.enum(["maximize", "fullscreen"]),
        x: coord,
        y: coord,
        width: coord,
        height: coord,
      }),
    )
    .max(MAX_BATCH_STEPS)
    .optional(),
  final: z
    .object({
      settled: z.boolean().optional(),
      changed: z.boolean().optional(),
      diffPct: z.number().min(0).max(100).optional(),
      elapsedMs: z.number().int().min(0).optional(),
      mode: z.enum(["change", "settle"]).optional(),
      width: coord.optional(),
      height: coord.optional(),
      display: z.string().max(64).optional(),
      png: pngSchema.optional(),
      error: STOP_CODE.optional(),
    })
    .optional(),
});

/** The helper's refusal: a bounded code, whose message the node does not repeat. */
const refusal = z.object({
  id: REQUEST_ID,
  ok: z.literal(false),
  error: z.object({ code: z.string().regex(/^[a-z0-9_]{1,32}$/) }),
});

export interface GuiDisplay {
  id: string;
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

export interface GuiWindow {
  id: string;
  title: string;
  app: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The window that gets keystrokes. */
  focused?: boolean | undefined;
  /** Not on screen right now: minimized, hidden, or on another workspace or activity. */
  minimized?: boolean | undefined;
  /** Fullscreen, where the compositor says so. */
  fullscreen?: boolean | undefined;
  /** Floating (not tiled), where the compositor says so. */
  floating?: boolean | undefined;
}

/** Per-kind step counts a batch reports: counts only, never typed text (H-05 L4). */
export interface GuiBatchCounts {
  moves: number;
  clicks: number;
  strokes: number;
  strokePoints: number;
  scrolls: number;
  keys: number;
  typedChars: number;
  sleeps: number;
  waits: number;
  focuses: number;
  arranges: number;
}

export interface GuiBatchReply {
  kind: "batch";
  total: number;
  completed: number;
  stopped?: { step: number; code: string };
  counts: GuiBatchCounts;
  elapsedMs: number;
  arranged: {
    id: string;
    state: GuiArrangeState;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  final?: {
    settled?: boolean;
    changed?: boolean;
    diffPct?: number;
    elapsedMs?: number;
    mode?: "change" | "settle";
    width?: number;
    height?: number;
    display?: string;
    bytes?: Uint8Array;
    error?: string;
  };
}

export interface GuiScreenshot {
  display?: string;
  width: number;
  height: number;
  /** Decoded PNG bytes, already size-checked. */
  bytes: Uint8Array;
}

export type GuiReply =
  | { kind: "screenshot"; shot: GuiScreenshot }
  | { kind: "mouse"; x: number; y: number }
  | { kind: "keyboard" }
  | { kind: "windows"; displays: GuiDisplay[]; windows: GuiWindow[] }
  | { kind: "focus_window"; window: GuiWindow }
  | { kind: "a11y_tree"; available: boolean; nodes: A11yNode[] }
  | { kind: "a11y_act" }
  | { kind: "panic" }
  | { kind: "resume" }
  | {
      kind: "wait_screen";
      settled: boolean;
      changed: boolean;
      diffPct: number;
      elapsedMs: number;
      seq: number;
      width: number;
      height: number;
      display?: string;
      bytes?: Uint8Array;
    }
  | {
      kind: "preview_frame";
      status: "frame" | "unchanged" | "paused_protected" | "stopped_override";
      seq: number;
      width?: number;
      height?: number;
      bytes?: Uint8Array;
    }
  | { kind: "preview_stop" }
  | { kind: "arrange_window"; window: GuiWindow }
  | GuiBatchReply;

/** The refusals the helper may name, as the one message each becomes. */
const REFUSALS: Record<string, string> = {
  no_backend: "gui: this desktop session has no screen the helper can reach",
  no_consent:
    "gui: the desktop hasn't granted screen recording or input permission; approve the helper's prompt and try again",
  no_window_list:
    "gui: this desktop doesn't tell BokyBot which windows are open, so screen control stays off (on GNOME, run `bokybot-node gui-setup` and sign out and in again)",
  display_not_found: "gui: no such display",
  window_not_found: "gui: no such window",
  out_of_bounds: "gui: those coordinates are outside every display",
  unsupported: "gui: the helper can't do that on this desktop",
  user_intervened:
    "gui: the user moved the pointer or took control; pause and wait for instructions",
  kill_switch:
    "gui: the emergency kill switch is active; wait for the user to resume GUI control",
  stale_ref:
    "gui: that element changed or is no longer visible; take a fresh snapshot",
  gui_protected_app:
    "gui: that control belongs to a password manager or banking app",
  window_offscreen:
    "gui: that window is minimized or off-screen; focus or arrange it first",
  target_occluded:
    "gui: another window covers that point of the target window; focus it first",
};

/** The rule-only message for a helper refusal code, for batch stop reports. */
export function refusalMessage(code: string): string {
  return REFUSALS[code] ?? "gui: the helper refused the request";
}

/** Safety refusal codes surfaced verbatim as `error.code` (still with fixed rule-only messages). */
const PASSTHROUGH_REFUSAL_CODES = new Set([
  "user_intervened",
  "kill_switch",
  "stale_ref",
  "gui_protected_app",
  "window_offscreen",
  "target_occluded",
]);

/**
 * One exchange with the helper, from a validated reply or a rule-only error. Never throws:
 * every path here ends as an `ErrorInfo` the tool can report.
 */
export async function callHelper(
  req: GuiRequest,
  options: {
    endpoint: string;
    timeoutMs: number;
    signal: AbortSignal;
    transport: HelperTransport;
  },
): Promise<{ ok: true; reply: GuiReply } | { ok: false; error: ErrorInfo }> {
  let raw: unknown;
  try {
    raw = await options.transport.request(req, {
      endpoint: options.endpoint,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (e) {
    if (e instanceof GuiExchangeError) {
      return { ok: false, error: failure(e) };
    }
    return {
      ok: false,
      error: {
        code: "gui_unavailable",
        message: "gui: no helper answered on this device",
      },
    };
  }
  return parseReply(req, raw);
}

function failure(e: GuiExchangeError): ErrorInfo {
  switch (e.failure) {
    case "gui_timeout":
      return {
        code: "gui_timeout",
        message: "gui: the helper didn't answer in time",
      };
    case "gui_bad_response":
      return {
        code: "gui_bad_response",
        message: "gui: the helper's reply didn't match what this node expects",
      };
    case "gui_refused": {
      const code =
        e.helperCode !== undefined &&
        PASSTHROUGH_REFUSAL_CODES.has(e.helperCode)
          ? e.helperCode
          : "gui_refused";
      return {
        code,
        message:
          REFUSALS[e.helperCode ?? ""] ?? "gui: the helper refused the request",
      };
    }
    case "gui_unavailable":
      return {
        code: "gui_unavailable",
        message: "gui: no helper is running in this session",
      };
  }
}

function parseReply(
  req: GuiRequest,
  raw: unknown,
): { ok: true; reply: GuiReply } | { ok: false; error: ErrorInfo } {
  const bad = (): { ok: false; error: ErrorInfo } => ({
    ok: false,
    error: failure(new GuiExchangeError("gui_bad_response")),
  });
  if (raw === null || typeof raw !== "object") return bad();
  const refused = refusal.safeParse(raw);
  if (refused.success) {
    // A refusal for another request is not this request's answer.
    if (refused.data.id !== req.id) return bad();
    return {
      ok: false,
      error: failure(
        new GuiExchangeError("gui_refused", refused.data.error.code),
      ),
    };
  }
  switch (req.op) {
    case "screenshot": {
      const r = screenshotReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      const bytes = decodePng(r.data.png);
      if (bytes === null) return bad();
      return {
        ok: true,
        reply: {
          kind: "screenshot",
          shot: {
            ...(r.data.display !== undefined
              ? { display: r.data.display }
              : {}),
            width: r.data.width,
            height: r.data.height,
            bytes,
          },
        },
      };
    }
    case "mouse": {
      const r = mouseReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "mouse", x: r.data.x, y: r.data.y } };
    }
    case "keyboard": {
      const r = keyboardReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "keyboard" } };
    }
    case "windows": {
      const r = windowsReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return {
        ok: true,
        reply: {
          kind: "windows",
          displays: r.data.displays,
          windows: r.data.windows,
        },
      };
    }
    case "focus_window": {
      const r = focusWindowReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return {
        ok: true,
        reply: {
          kind: "focus_window",
          window: r.data.window,
        },
      };
    }
    case "a11y_tree": {
      const r = a11yTreeReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      const nodes: A11yNode[] = r.data.nodes.map((node) => {
        const role = normalizeRole(node.role);
        const password = isPasswordInput({
          role,
          ...(node.isPassword !== undefined
            ? { isPassword: node.isPassword }
            : {}),
        });
        const out: A11yNode = {
          role: password ? "password_text" : role,
          name: node.name,
          source: node.source,
          ...(password ? { isPassword: true } : {}),
          ...(!password && node.value !== undefined
            ? { value: node.value }
            : {}),
          ...(node.description !== undefined
            ? { description: node.description }
            : {}),
          ...(node.disabled !== undefined ? { disabled: node.disabled } : {}),
          ...(node.focused !== undefined ? { focused: node.focused } : {}),
          ...(node.checked !== undefined ? { checked: node.checked } : {}),
          ...(node.selected !== undefined ? { selected: node.selected } : {}),
          ...(node.expanded !== undefined ? { expanded: node.expanded } : {}),
          ...(node.hidden !== undefined ? { hidden: node.hidden } : {}),
          ...(node.bounds !== undefined ? { bounds: node.bounds } : {}),
          ...(node.windowId !== undefined ? { windowId: node.windowId } : {}),
          ...(node.windowApp !== undefined
            ? { windowApp: node.windowApp }
            : {}),
          ...(node.windowTitle !== undefined
            ? { windowTitle: node.windowTitle }
            : {}),
          ...(node.depth !== undefined ? { depth: node.depth } : {}),
          ...(node.interactive !== undefined
            ? { interactive: node.interactive }
            : {}),
          ...(node.backendHandle !== undefined
            ? { backendHandle: node.backendHandle }
            : {}),
          ...(node.actionsSupported !== undefined
            ? { actionsSupported: node.actionsSupported }
            : {}),
        };
        return out;
      });
      return {
        ok: true,
        reply: { kind: "a11y_tree", available: r.data.available, nodes },
      };
    }
    case "a11y_act": {
      const r = simpleOkReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "a11y_act" } };
    }
    case "panic": {
      const r = simpleOkReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "panic" } };
    }
    case "resume": {
      const r = simpleOkReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "resume" } };
    }
    case "preview_stop": {
      const r = simpleOkReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return { ok: true, reply: { kind: "preview_stop" } };
    }
    case "wait_screen": {
      const r = waitScreenReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      let bytes: Uint8Array | undefined;
      if (r.data.png !== undefined) {
        const decoded = decodePng(r.data.png);
        if (decoded === null) return bad();
        bytes = decoded;
      }
      return {
        ok: true,
        reply: {
          kind: "wait_screen",
          settled: r.data.settled,
          changed: r.data.changed,
          diffPct: r.data.diffPct,
          elapsedMs: r.data.elapsedMs,
          seq: r.data.seq,
          width: r.data.width,
          height: r.data.height,
          ...(r.data.display !== undefined ? { display: r.data.display } : {}),
          ...(bytes !== undefined ? { bytes } : {}),
        },
      };
    }
    case "arrange_window": {
      const r = arrangeWindowReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      return {
        ok: true,
        reply: { kind: "arrange_window", window: r.data.window },
      };
    }
    case "batch": {
      const r = batchReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      if (r.data.total !== req.steps.length) return bad();
      if (r.data.completed > r.data.total) return bad();
      const f = r.data.final;
      let finalOut: GuiBatchReply["final"];
      if (f !== undefined) {
        let bytes: Uint8Array | undefined;
        if (f.png !== undefined) {
          const decoded = decodePng(f.png);
          if (decoded === null) return bad();
          bytes = decoded;
        }
        finalOut = {
          ...(f.settled !== undefined ? { settled: f.settled } : {}),
          ...(f.changed !== undefined ? { changed: f.changed } : {}),
          ...(f.diffPct !== undefined ? { diffPct: f.diffPct } : {}),
          ...(f.elapsedMs !== undefined ? { elapsedMs: f.elapsedMs } : {}),
          ...(f.mode !== undefined ? { mode: f.mode } : {}),
          ...(f.width !== undefined ? { width: f.width } : {}),
          ...(f.height !== undefined ? { height: f.height } : {}),
          ...(f.display !== undefined ? { display: f.display } : {}),
          ...(bytes !== undefined ? { bytes } : {}),
          ...(f.error !== undefined ? { error: f.error } : {}),
        };
      }
      return {
        ok: true,
        reply: {
          kind: "batch",
          total: r.data.total,
          completed: r.data.completed,
          ...(r.data.stopped !== undefined ? { stopped: r.data.stopped } : {}),
          counts: r.data.counts,
          elapsedMs: r.data.elapsedMs,
          arranged: r.data.arranged ?? [],
          ...(finalOut !== undefined ? { final: finalOut } : {}),
        },
      };
    }
    case "preview_frame": {
      const r = previewFrameReply.safeParse(raw);
      if (!r.success || r.data.id !== req.id) return bad();
      if (r.data.status === "frame") {
        if (
          r.data.png === undefined ||
          r.data.width === undefined ||
          r.data.height === undefined
        ) {
          return bad();
        }
        const bytes = decodePng(r.data.png);
        if (bytes === null) return bad();
        return {
          ok: true,
          reply: {
            kind: "preview_frame",
            status: "frame",
            seq: r.data.seq,
            width: r.data.width,
            height: r.data.height,
            bytes,
          },
        };
      }
      // Invariant: non-frame statuses MUST NOT carry pixels.
      if (r.data.png !== undefined) return bad();
      return {
        ok: true,
        reply: {
          kind: "preview_frame",
          status: r.data.status,
          seq: r.data.seq,
        },
      };
    }
  }
}

/** PNG magic bytes: a helper that answers with something else is refused here, not uploaded. */
const PNG_MAGIC = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function decodePng(base64: string): Uint8Array | null {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(base64, "base64"));
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > MAX_PNG_BYTES) return null;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }
  return bytes;
}

// ── Where the helper listens ───────────────────────────────────────────────────

export interface EndpointEnv {
  /** `process.platform`, which is wider than the protocol's `Platform`. */
  readonly platform: NodeJS.Platform;
  /** The node's own uid. Absent on Windows. */
  readonly uid: number | undefined;
  /** The user's home, for the fallback path. Default: `os.homedir()`. */
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const set = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/**
 * The per-user helper address (S-05 §2): a socket in the session's runtime directory where
 * there is one (Linux, 0700 by spec), a per-user temp directory otherwise, and the user's
 * own `~/.bokybot` as the last resort. On Windows, a named pipe scoped to the user.
 */
export function defaultGuiEndpoint(deps: EndpointEnv): string {
  if (deps.platform === "win32") {
    const user = (deps.env.USERNAME ?? deps.env.USER ?? "user").replace(
      /[^A-Za-z0-9._-]/g,
      "",
    );
    return `\\\\.\\pipe\\bokybot-gui-${user || "user"}`;
  }
  const runtime = set(deps.env.XDG_RUNTIME_DIR);
  if (runtime) return join(runtime, "bokybot", "gui.sock");
  const tmp = set(deps.env.TMPDIR);
  if (tmp) return join(tmp, `bokybot-gui-${deps.uid ?? "user"}`, "gui.sock");
  return join(deps.home, ".bokybot", "gui.sock");
}

/**
 * Whether this node may talk to whatever is listening at `endpoint` (S-05 §2: "checks the
 * peer's uid"). A local socket anyone may open is root-equivalent input for this machine, so
 * on POSIX the file must be a socket, owned by this very uid, with no group or other access,
 * in a directory nobody else can write. On Windows (`win32`) a pipe name is machine-wide,
 * so SEC-40 verifies BOTH the pipe object owner SID (`GetSecurityInfo`) and the pipe server
 * process token user SID (`GetNamedPipeServerProcessId` + `EqualSid`) match the current user,
 * failing closed on any foreign pipe, UNC path, or missing server.
 */
export function checkGuiEndpoint(
  endpoint: string,
  platform: NodeJS.Platform,
  uid: number | undefined,
  win32PipeOps?: Win32PipeSecurityOps | null,
): boolean {
  if (platform === "win32") {
    return verifyWin32PipeOwner(endpoint, win32PipeOps);
  }
  if (uid === undefined) return false;
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(endpoint);
  } catch {
    return false;
  }
  if (!info.isSocket()) return false;
  if (info.uid !== uid) return false;
  // Mode 0600 is what the helper creates; anything group- or other-accessible is refused.
  if ((info.mode & 0o077) !== 0) return false;
  try {
    const dir = statSync(join(endpoint, ".."));
    // A writable directory lets anyone replace the socket with their own.
    return (dir.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

// ── The default transport ──────────────────────────────────────────────────────

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * One request over one connection: `Bun.connect` on a unix socket, or a named pipe on
 * Windows (which `Bun.connect` takes through the same `unix` option). Every failure path
 * destroys the socket, so a dead helper can't hold a call open.
 */
export const socketTransport: HelperTransport = {
  request(req, { endpoint, timeoutMs, signal }) {
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let received = 0;
      let buffer = "";
      let socket: import("bun").Socket<undefined> | undefined;
      // A typed text near its cap is ~200 KB of JSON, more than one write may take: the rest
      // goes out on `drain`, or the helper would wait for a line that never ends.
      let pending: Uint8Array = new Uint8Array(0);
      const flush = (s: import("bun").Socket<undefined>) => {
        if (pending.byteLength === 0) return;
        const wrote = s.write(pending);
        if (wrote < 0) {
          settle(new GuiExchangeError("gui_unavailable"));
          return;
        }
        pending = pending.subarray(wrote);
      };
      const timer = setTimeout(() => {
        settle(new GuiExchangeError("gui_timeout"));
      }, timeoutMs);
      const onAbort = () => settle(new GuiExchangeError("gui_timeout"));

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const settle = (error: GuiExchangeError) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket?.end();
        reject(error);
      };
      const done = (line: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket?.end();
        try {
          resolve(JSON.parse(line) as unknown);
        } catch {
          reject(new GuiExchangeError("gui_bad_response"));
        }
      };

      if (signal.aborted) {
        cleanup();
        reject(new GuiExchangeError("gui_timeout"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      Bun.connect({
        unix: endpoint,
        socket: {
          open(s) {
            // The call already timed out or was cancelled while connecting.
            if (settled) {
              s.end();
              return;
            }
            socket = s;
            pending = encoder.encode(`${JSON.stringify(req)}\n`);
            flush(s);
          },
          drain(s) {
            flush(s);
          },
          data(_s, chunk) {
            received += chunk.byteLength;
            if (received > MAX_HELPER_LINE_BYTES) {
              settle(new GuiExchangeError("gui_bad_response"));
              return;
            }
            buffer += decoder.decode(chunk, { stream: true });
            const line = buffer.indexOf("\n");
            if (line < 0) return;
            const reply = buffer.slice(0, line);
            // A second line means the helper didn't stop at one reply: refuse it all.
            if (buffer.slice(line + 1).trim() !== "") {
              settle(new GuiExchangeError("gui_bad_response"));
              return;
            }
            done(reply);
          },
          error() {
            settle(
              new GuiExchangeError(
                received > 0 ? "gui_bad_response" : "gui_unavailable",
              ),
            );
          },
          close() {
            settle(
              new GuiExchangeError(
                received > 0 ? "gui_bad_response" : "gui_unavailable",
              ),
            );
          },
        },
      }).catch(() => settle(new GuiExchangeError("gui_unavailable")));
    });
  },
};
