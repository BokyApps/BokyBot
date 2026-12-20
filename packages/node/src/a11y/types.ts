import { z } from "zod";

/**
 * Shared accessibility & visual grounding schemas and types for Browser CDP,
 * Host GUI (AT-SPI2/UIA), and Desktop Box backends.
 */

export const REF_ID_RE = /^e[1-9][0-9]{0,3}$/;
export const RefIdSchema = z.string().regex(REF_ID_RE);
export type RefId = z.infer<typeof RefIdSchema>;

export const SNAPSHOT_ID_RE = /^s[1-9][0-9]{0,5}$/;
export const SnapshotIdSchema = z.string().regex(SNAPSHOT_ID_RE);
export type SnapshotId = z.infer<typeof SnapshotIdSchema>;

export const InvokeModeSchema = z.enum(["auto", "semantic", "pointer"]);
export type InvokeMode = z.infer<typeof InvokeModeSchema>;

export const A11ySourceSchema = z.enum(["ax", "atspi", "uia", "som", "vlm"]);
export type A11ySource = z.infer<typeof A11ySourceSchema>;

export const A11yBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
});

export interface A11yBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Returns the rounded integer center point of an `A11yBounds` rectangle. */
export function boundsCenter(b: A11yBounds): { x: number; y: number } {
  return {
    x: Math.round(b.x + b.width / 2),
    y: Math.round(b.y + b.height / 2),
  };
}

export interface A11yViewport {
  width: number;
  height: number;
}

export type A11yBackendHandle =
  | { kind: "cdp"; backendDOMNodeId: number; frameId?: string }
  | { kind: "atspi"; busName: string; objectPath: string }
  | { kind: "uia"; runtimeId: string }
  | { kind: "box-atspi"; appIndex: number; path: number[]; windowId?: string }
  | { kind: "synthetic"; key: string };

export const A11yActionKindSchema = z.enum([
  "click",
  "type",
  "select",
  "hover",
  "focus",
  "press",
  "scroll",
]);
export type A11yActionKind = z.infer<typeof A11yActionKindSchema>;

export interface A11yNode {
  /** Normalized lowercase role (e.g. "button", "textbox", "password_text"). */
  role: string;
  name: string;
  value?: string;
  description?: string;
  isPassword?: boolean;
  disabled?: boolean;
  focused?: boolean;
  checked?: boolean | "mixed";
  selected?: boolean;
  expanded?: boolean;
  hidden?: boolean;
  bounds?: A11yBounds;
  windowId?: string;
  windowApp?: string;
  windowTitle?: string;
  depth?: number;
  interactive?: boolean;
  backendHandle?: A11yBackendHandle;
  actionsSupported?: readonly A11yActionKind[];
  source: A11ySource;
}

export interface A11yWindowHeader {
  /** Short window identifier such as "w1". */
  id: string;
  handle?: string;
  app: string;
  title: string;
  focused?: boolean;
  protected?: boolean;
  bounds?: A11yBounds;
}

export interface RefEntry {
  snapshotId: SnapshotId;
  ref: RefId;
  scopeKey: string;
  /** Origin/app boundary (e.g. URL origin for browser; windowApp/handle for desktop/gui). */
  scopeOrigin?: string;
  windowId?: string;
  windowApp?: string;
  role: string;
  name: string;
  nthOfRoleName: number;
  /** Sanitized display value for non-password controls; always undefined when `isPassword` is true. */
  displayValue?: string;
  bounds?: A11yBounds;
  backendHandle?: A11yBackendHandle;
  actionsSupported?: readonly A11yActionKind[];
  isPassword?: boolean;
  disabled?: boolean;
  focused?: boolean;
  checked?: boolean | "mixed";
  selected?: boolean;
  expanded?: boolean;
  source: A11ySource;
  createdAt: number;
}

export interface SnapshotRecord {
  snapshotId: SnapshotId;
  scopeKey: string;
  scopeOrigin?: string;
  title?: string;
  url?: string;
  viewport?: A11yViewport;
  windows?: readonly A11yWindowHeader[];
  entries: readonly RefEntry[];
  createdAt: number;
  truncatedCount?: number;
  lumaDigest?: Uint8Array;
}

export interface SnapshotFormatOptions {
  maxRefs?: number;
  maxNameChars?: number;
  maxValueChars?: number;
  headerNote?: string;
}

export interface SnapshotDiff {
  urlChanged?: boolean;
  titleChanged?: boolean;
  focusChanged?: boolean;
  addedInteractiveCount: number;
  removedInteractiveCount: number;
  visualDiffPercent?: number;
  summary: string;
}
