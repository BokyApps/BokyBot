/**
 * In-container AT-SPI2 + X11 window-property snapshot & semantic actions for desktop boxes.
 *
 * All subprocess calls go through `boxA11yArgv` (`exec --user abc`, fixed Python script,
 * JSON op payload as a single argv element, zero shell interpolation). Stdout is strictly
 * capped at 512 KiB, validated with Zod, and passed through `sanitizeNode` + `Redactor`
 * (belt-and-suspenders alongside in-Python `ATSPI_ROLE_PASSWORD_TEXT` value stripping).
 */
import type { DesktopBoxId } from "@bokybot/protocol";
import { z } from "zod";
import {
  type A11yActionKind,
  A11yActionKindSchema,
  type A11yBackendHandle,
  type A11yBounds,
  A11yBoundsSchema,
  type A11yNode,
  A11ySourceSchema,
  type A11yViewport,
  type A11yWindowHeader,
  cleanA11yText,
  isPasswordInput,
  MAX_DEPTH_DEFAULT,
  MAX_DEPTH_HARD,
  MAX_NAME_CHARS,
  MAX_REFS_DEFAULT,
  MAX_REFS_HARD,
  sanitizeNode,
} from "../a11y/index.ts";
import { createRedactor } from "../redact.ts";
import { boxA11yArgv } from "./argv.ts";
import type { DesktopManager } from "./manager.ts";

/** Maximum stdout bytes accepted from the in-container AT-SPI2 / X11 helper (512 KiB). */
export const MAX_BOX_A11Y_STDOUT_BYTES = 512 * 1024;

const BoxAtspiHandleSchema = z.object({
  kind: z.literal("box-atspi"),
  appIndex: z.number().int().min(0).max(10_000),
  path: z.array(z.number().int().min(0).max(10_000)).max(64),
  windowId: z.string().max(64).optional(),
});

const BoxWindowHeaderSchema = z.object({
  id: z.string().min(1).max(64),
  handle: z.string().max(64).optional(),
  app: z.string().max(512),
  title: z.string().max(1024),
  focused: z.boolean().optional(),
  protected: z.boolean().optional(),
  bounds: A11yBoundsSchema.optional(),
});

const BoxViewportSchema = z.object({
  width: z.number().int().positive().max(100_000),
  height: z.number().int().positive().max(100_000),
});

const BoxRawNodeSchema = z.object({
  role: z.string().max(128),
  name: z.string().max(1024).default(""),
  value: z.string().max(4096).optional(),
  description: z.string().max(1024).optional(),
  isPassword: z.boolean().optional(),
  disabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  checked: z.union([z.boolean(), z.literal("mixed")]).optional(),
  selected: z.boolean().optional(),
  expanded: z.boolean().optional(),
  hidden: z.boolean().optional(),
  bounds: A11yBoundsSchema.optional(),
  windowId: z.string().max(64).optional(),
  windowApp: z.string().max(512).optional(),
  windowTitle: z.string().max(1024).optional(),
  depth: z.number().int().min(0).max(100).optional(),
  interactive: z.boolean().optional(),
  backendHandle: BoxAtspiHandleSchema.optional(),
  actionsSupported: z.array(A11yActionKindSchema).max(16).optional(),
  source: A11ySourceSchema.default("atspi"),
});

export const BoxA11ySnapshotPayloadSchema = z.object({
  ok: z.boolean(),
  backend: z.enum(["atspi", "x11", "none"]).default("none"),
  viewport: BoxViewportSchema.optional(),
  windows: z.array(BoxWindowHeaderSchema).max(200).default([]),
  nodes: z
    .array(BoxRawNodeSchema)
    .max(MAX_REFS_HARD * 2)
    .default([]),
});

export const BoxA11yActPayloadSchema = z.object({
  acted: z.boolean(),
  reason: z.string().max(256).optional(),
  bounds: A11yBoundsSchema.optional(),
});

export interface BoxA11ySnapshotOptions {
  interactiveOnly?: boolean;
  maxRefs?: number;
  maxDepth?: number;
  viewport?: A11yViewport;
  redact?: (text: string) => string;
  signal?: AbortSignal;
}

export type BoxA11ySnapshotResult =
  | {
      ok: true;
      backend: "atspi" | "x11" | "none";
      viewport?: A11yViewport;
      windows: A11yWindowHeader[];
      nodes: A11yNode[];
    }
  | {
      ok: false;
      code: "stdout_too_large" | "invalid_payload" | "exec_failed";
      message: string;
    };

export interface BoxA11yActRequest {
  handle: Extract<A11yBackendHandle, { kind: "box-atspi" }>;
  kind: Extract<
    A11yActionKind,
    "click" | "type" | "select" | "focus" | "hover"
  >;
  text?: string;
}

export type BoxA11yActResult =
  | { acted: true; bounds?: A11yBounds }
  | { acted: false; reason: string; bounds?: A11yBounds };

const defaultRedactor = createRedactor([]);

function cleanText(
  raw: string,
  maxChars: number,
  redact: (text: string) => string,
): string {
  return cleanA11yText(redact(raw), maxChars);
}

/**
 * Strictly parses and sanitizes stdout bytes from the in-container snapshot script.
 * Enforces the 512 KiB stdout cap, Zod schema validation, password stripping, and
 * `sanitizeNode` + `Redactor` belt-and-suspenders sanitization.
 */
export function parseBoxA11ySnapshot(
  stdout: Uint8Array,
  options: Omit<BoxA11ySnapshotOptions, "signal"> = {},
): BoxA11ySnapshotResult {
  if (stdout.byteLength > MAX_BOX_A11Y_STDOUT_BYTES) {
    return {
      ok: false,
      code: "stdout_too_large",
      message: "The desktop accessibility output exceeded the size limit.",
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(stdout));
  } catch {
    return {
      ok: false,
      code: "invalid_payload",
      message: "The desktop accessibility output was not valid JSON.",
    };
  }
  const parsed = BoxA11ySnapshotPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_payload",
      message: "The desktop accessibility output failed validation.",
    };
  }

  const redact = options.redact ?? ((s: string) => defaultRedactor.redact(s));
  const viewport = options.viewport ?? parsed.data.viewport;
  const maxDepth = Math.min(
    MAX_DEPTH_HARD,
    Math.max(0, Math.floor(options.maxDepth ?? MAX_DEPTH_DEFAULT)),
  );
  const maxRefs = Math.min(
    MAX_REFS_HARD,
    Math.max(1, Math.floor(options.maxRefs ?? MAX_REFS_DEFAULT)),
  );

  const windows: A11yWindowHeader[] = parsed.data.windows.map((w) => {
    const header: A11yWindowHeader = {
      id: w.id,
      app: cleanText(w.app, MAX_NAME_CHARS, redact),
      title: cleanText(w.title, MAX_NAME_CHARS, redact),
    };
    if (w.handle !== undefined) header.handle = w.handle;
    if (w.focused !== undefined) header.focused = w.focused;
    if (w.protected !== undefined) header.protected = w.protected;
    if (w.bounds !== undefined) header.bounds = { ...w.bounds };
    return header;
  });

  const nodes: A11yNode[] = [];
  for (const raw of parsed.data.nodes) {
    if (nodes.length >= maxRefs) break;
    const password = isPasswordInput({
      role: raw.role,
      ...(raw.isPassword !== undefined ? { isPassword: raw.isPassword } : {}),
    });
    const candidate: A11yNode = {
      role: raw.role,
      name: raw.name,
      source: raw.source,
    };
    if (password) {
      candidate.isPassword = true;
    } else if (raw.value !== undefined) {
      candidate.value = raw.value;
    }
    if (raw.description !== undefined) candidate.description = raw.description;
    if (raw.disabled !== undefined) candidate.disabled = raw.disabled;
    if (raw.focused !== undefined) candidate.focused = raw.focused;
    if (raw.checked !== undefined) candidate.checked = raw.checked;
    if (raw.selected !== undefined) candidate.selected = raw.selected;
    if (raw.expanded !== undefined) candidate.expanded = raw.expanded;
    if (raw.hidden !== undefined) candidate.hidden = raw.hidden;
    if (raw.bounds !== undefined) candidate.bounds = raw.bounds;
    if (raw.windowId !== undefined) candidate.windowId = raw.windowId;
    if (raw.windowApp !== undefined) candidate.windowApp = raw.windowApp;
    if (raw.windowTitle !== undefined) candidate.windowTitle = raw.windowTitle;
    if (raw.depth !== undefined) candidate.depth = raw.depth;
    if (raw.interactive !== undefined) candidate.interactive = raw.interactive;
    if (raw.backendHandle !== undefined) {
      candidate.backendHandle = {
        kind: "box-atspi",
        appIndex: raw.backendHandle.appIndex,
        path: [...raw.backendHandle.path],
        ...(raw.backendHandle.windowId !== undefined
          ? { windowId: raw.backendHandle.windowId }
          : {}),
      };
    }
    if (raw.actionsSupported !== undefined) {
      candidate.actionsSupported = [...raw.actionsSupported];
    }

    const sanitized = sanitizeNode(candidate, {
      ...(viewport !== undefined ? { viewport } : {}),
      redact,
      interactiveOnly: options.interactiveOnly === true,
      maxDepth,
    });
    if (sanitized !== null) {
      nodes.push(sanitized);
    }
  }

  return {
    ok: true,
    backend: parsed.data.backend,
    ...(viewport !== undefined ? { viewport } : {}),
    windows,
    nodes,
  };
}

/**
 * Strictly parses stdout bytes from the in-container semantic action script.
 */
export function parseBoxA11yActResult(stdout: Uint8Array): BoxA11yActResult {
  if (stdout.byteLength > MAX_BOX_A11Y_STDOUT_BYTES) {
    return { acted: false, reason: "stdout_too_large" };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(stdout));
  } catch {
    return { acted: false, reason: "invalid_payload" };
  }
  const parsed = BoxA11yActPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { acted: false, reason: "invalid_payload" };
  }
  if (parsed.data.acted) {
    return {
      acted: true,
      ...(parsed.data.bounds !== undefined
        ? { bounds: { ...parsed.data.bounds } }
        : {}),
    };
  }
  return {
    acted: false,
    reason: parsed.data.reason ?? "action_failed",
    ...(parsed.data.bounds !== undefined
      ? { bounds: { ...parsed.data.bounds } }
      : {}),
  };
}

/** Executes an in-container AT-SPI2 snapshot (with X11 window-property fallback). */
export async function captureBoxSnapshot(
  manager: DesktopManager,
  id: DesktopBoxId,
  display: string,
  options: BoxA11ySnapshotOptions = {},
): Promise<BoxA11ySnapshotResult> {
  const payload = JSON.stringify({
    op: "snapshot",
    interactiveOnly: options.interactiveOnly === true,
    maxRefs: Math.min(
      MAX_REFS_HARD,
      Math.max(1, Math.floor(options.maxRefs ?? MAX_REFS_DEFAULT)),
    ),
    maxDepth: Math.min(
      MAX_DEPTH_HARD,
      Math.max(0, Math.floor(options.maxDepth ?? MAX_DEPTH_DEFAULT)),
    ),
  });
  const res = await manager.exec(
    id,
    boxA11yArgv(id, display, payload),
    options.signal,
  );
  if (res.code !== 0) {
    return {
      ok: false,
      code: "exec_failed",
      message: "The desktop accessibility helper failed.",
    };
  }
  return parseBoxA11ySnapshot(res.stdout, options);
}

/** Executes a cursorless semantic action on a `box-atspi` handle inside the container. */
export async function actBoxSemantic(
  manager: DesktopManager,
  id: DesktopBoxId,
  display: string,
  req: BoxA11yActRequest,
  signal: AbortSignal,
): Promise<BoxA11yActResult> {
  const payload = JSON.stringify({
    op: "act",
    handle: {
      appIndex: req.handle.appIndex,
      path: req.handle.path,
    },
    kind: req.kind,
    ...(req.text !== undefined ? { text: req.text } : {}),
  });
  const res = await manager.exec(id, boxA11yArgv(id, display, payload), signal);
  if (res.code !== 0) {
    return { acted: false, reason: "exec_failed" };
  }
  return parseBoxA11yActResult(res.stdout);
}
