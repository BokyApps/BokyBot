/**
 * General-purpose App Muscle Memory schema, Markdown parser/formatter, and geometry helpers
 * for storing and reusing learned desktop app UI profiles in BokyBot's curated wiki
 * (`Systems` folder).
 *
 * Pure, zero-migration, app-agnostic: never hardcodes any specific desktop application.
 */
import { z } from "zod";

/** Default BokyBot wiki folder where learned desktop app UI profiles live. */
export const APP_MEMORY_WIKI_FOLDER = "Systems";

/** Fenced code block tag used to embed canonical JSON inside wiki Markdown pages. */
export const APP_MEMORY_CODE_FENCE = "app-muscle-memory";

const MAX_DIMENSION_PX = 100_000;
const DEFAULT_WINDOW_TOLERANCE_PX = 16;
const DEFAULT_DISPLAY_TOLERANCE_PX = 0;
const DEFAULT_SCALE_TOLERANCE = 0.01;

export const CanonicalWindowStateSchema = z.enum([
  "maximize",
  "fullscreen",
  "windowed",
]);
export type CanonicalWindowState = z.infer<typeof CanonicalWindowStateSchema>;

export const AppMemoryOsSchema = z.enum(["linux", "windows", "darwin"]);
export type AppMemoryOs = z.infer<typeof AppMemoryOsSchema>;

export const DisplaySizeSchema = z.object({
  width: z.number().int().positive().max(MAX_DIMENSION_PX),
  height: z.number().int().positive().max(MAX_DIMENSION_PX),
  scale: z.number().finite().positive().max(16).optional(),
});
export type DisplaySize = z.infer<typeof DisplaySizeSchema>;

export const WindowSizeSchema = z.object({
  width: z.number().int().positive().max(MAX_DIMENSION_PX),
  height: z.number().int().positive().max(MAX_DIMENSION_PX),
});
export type WindowSize = z.infer<typeof WindowSizeSchema>;

export const WindowBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive().max(MAX_DIMENSION_PX),
  height: z.number().finite().positive().max(MAX_DIMENSION_PX),
});
export type WindowBounds = z.infer<typeof WindowBoundsSchema>;

export const AppAnchorSchema = z
  .object({
    rx: z.number().finite().min(0).max(1).optional(),
    ry: z.number().finite().min(0).max(1).optional(),
    dx: z
      .number()
      .finite()
      .min(-MAX_DIMENSION_PX)
      .max(MAX_DIMENSION_PX)
      .optional(),
    dy: z
      .number()
      .finite()
      .min(-MAX_DIMENSION_PX)
      .max(MAX_DIMENSION_PX)
      .optional(),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (anchor) =>
      (anchor.rx !== undefined || anchor.dx !== undefined) &&
      (anchor.ry !== undefined || anchor.dy !== undefined),
    {
      message:
        "Anchor must provide at least one horizontal (rx/dx) and one vertical (ry/dy) coordinate.",
    },
  );
export type AppAnchor = z.infer<typeof AppAnchorSchema>;

export const AppHotkeyChordSchema = z
  .array(z.string().trim().min(1).max(40))
  .min(1)
  .max(8);

export const AppMuscleMemorySchema = z.object({
  appId: z.string().trim().min(1).max(120),
  displayName: z.string().trim().min(1).max(160),
  os: AppMemoryOsSchema.optional(),
  launchCommand: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
  canonicalState: CanonicalWindowStateSchema,
  displaySize: DisplaySizeSchema.optional(),
  windowSize: WindowSizeSchema.optional(),
  hotkeys: z
    .record(z.string().trim().min(1).max(80), AppHotkeyChordSchema)
    .default({}),
  anchors: z
    .record(z.string().trim().min(1).max(80), AppAnchorSchema)
    .default({}),
  verifyHint: z.string().trim().min(1).max(400).optional(),
  updatedAt: z.string().trim().min(1).max(64),
});

export type AppMuscleMemory = z.infer<typeof AppMuscleMemorySchema>;
export type AppMuscleMemoryInput = z.input<typeof AppMuscleMemorySchema>;

export interface ResolvedAnchor {
  x: number;
  y: number;
  clamped: boolean;
}

export interface GeometryMatchOptions {
  /** Allowed pixel delta for window width/height. Default 16. */
  windowTolerancePx?: number;
  /** Allowed pixel delta for display width/height. Default 0 (exact match). */
  displayTolerancePx?: number;
  /** Allowed DPI scale delta when both scales are known. Default 0.01. */
  scaleTolerance?: number;
  /** Current host OS (`"linux" | "windows" | "darwin"`), checked when profile sets `os`. */
  os?: AppMemoryOs;
}

export interface GeometryMatchResult {
  match: boolean;
  reason?: string;
}

/**
 * Derives a clean, lowercase wiki page slug for an app UI profile, optionally scoped by OS
 * (`app-ui-<os>-<slug>`) so Linux, Windows, and macOS layouts/hotkeys never collide.
 */
export function appMemoryWikiSlug(appId: string, os?: AppMemoryOs): string {
  const slug = appId
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  const cleanApp = slug || "app";
  return os !== undefined ? `app-ui-${os}-${cleanApp}` : `app-ui-${cleanApp}`;
}

function sanitizeLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatAnchorSummary(anchor: AppAnchor): string {
  const parts: string[] = [];
  if (anchor.rx !== undefined) parts.push(`rx=${anchor.rx}`);
  if (anchor.ry !== undefined) parts.push(`ry=${anchor.ry}`);
  if (anchor.dx !== undefined) parts.push(`dx=${anchor.dx}px`);
  if (anchor.dy !== undefined) parts.push(`dy=${anchor.dy}px`);
  const coords = parts.join(", ");
  return anchor.label ? `${coords} — ${sanitizeLine(anchor.label)}` : coords;
}

/**
 * Formats an `AppMuscleMemory` profile as a clean, deterministic Markdown wiki page
 * (suitable for BokyBot's `Systems` folder) with both human-scannable sections and a
 * lossless `app-muscle-memory` JSON block for exact round-trip parsing.
 */
export function formatAppMuscleMemoryMarkdown(
  input: AppMuscleMemoryInput,
): string {
  const profile = AppMuscleMemorySchema.parse(input);
  const lines: string[] = [
    `# ${sanitizeLine(profile.displayName)} — App UI Profile`,
    "",
    "## Overview",
    `- App ID: \`${sanitizeLine(profile.appId)}\``,
    ...(profile.os !== undefined ? [`- OS: \`${profile.os}\``] : []),
    `- Canonical window state: \`${profile.canonicalState}\``,
  ];

  if (profile.displaySize !== undefined) {
    const scaleSuffix =
      profile.displaySize.scale !== undefined
        ? ` @ ${profile.displaySize.scale}x`
        : "";
    lines.push(
      `- Display size: ${profile.displaySize.width}x${profile.displaySize.height}${scaleSuffix}`,
    );
  }
  if (profile.windowSize !== undefined) {
    lines.push(
      `- Window size: ${profile.windowSize.width}x${profile.windowSize.height}`,
    );
  }
  if (profile.launchCommand !== undefined) {
    lines.push(
      `- Launch command: \`${sanitizeLine(profile.launchCommand.join(" "))}\``,
    );
  }
  lines.push(`- Updated: ${sanitizeLine(profile.updatedAt)}`);

  const hotkeyEntries = Object.entries(profile.hotkeys).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (hotkeyEntries.length > 0) {
    lines.push("", "## Hotkeys");
    for (const [action, keys] of hotkeyEntries) {
      lines.push(
        `- \`${sanitizeLine(action)}\`: \`${sanitizeLine(keys.join("+"))}\``,
      );
    }
  }

  const anchorEntries = Object.entries(profile.anchors).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (anchorEntries.length > 0) {
    lines.push("", "## Anchors");
    for (const [name, anchor] of anchorEntries) {
      lines.push(`- \`${sanitizeLine(name)}\`: ${formatAnchorSummary(anchor)}`);
    }
  }

  lines.push("", "## Verification");
  if (profile.verifyHint !== undefined) {
    lines.push(`- Hint: ${sanitizeLine(profile.verifyHint)}`);
  }
  lines.push(
    "- Always verify visually after replaying learned steps; if resolution, DPI, or window layout drifted, fall back to visual grounding and refresh this profile.",
  );

  // Escape backticks as \u0060 so user/app strings can never prematurely close the fence.
  const canonicalJson = JSON.stringify(profile, null, 2).replaceAll(
    "`",
    "\\u0060",
  );
  lines.push(
    "",
    "## Profile",
    `\`\`\`${APP_MEMORY_CODE_FENCE}`,
    canonicalJson,
    "```",
  );

  return `${lines.join("\n")}\n`;
}

function tryParseProfileJson(raw: string): AppMuscleMemory | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = AppMuscleMemorySchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * Extracts and validates an `AppMuscleMemory` profile from wiki Markdown (looking first
 * for a fenced `app-muscle-memory` block, then fenced `json` blocks, and finally raw JSON).
 * Returns `null` when no valid profile is present.
 */
export function parseAppMuscleMemory(markdown: string): AppMuscleMemory | null {
  if (typeof markdown !== "string") return null;
  const normalized = markdown.replace(/\r\n/g, "\n");

  const preferredRe = new RegExp(
    `^\`\`\`[ \\t]*${APP_MEMORY_CODE_FENCE}[ \\t]*\\n([\\s\\S]*?)\\n\`\`\`[ \\t]*$`,
    "gm",
  );
  for (const match of normalized.matchAll(preferredRe)) {
    const body = match[1]?.trim();
    if (!body) continue;
    const profile = tryParseProfileJson(body);
    if (profile !== null) return profile;
  }

  const jsonFenceRe = /^```[ \t]*json[ \t]*\n([\s\S]*?)\n```[ \t]*$/gm;
  for (const match of normalized.matchAll(jsonFenceRe)) {
    const body = match[1]?.trim();
    if (!body) continue;
    const profile = tryParseProfileJson(body);
    if (profile !== null) return profile;
  }

  const trimmed = normalized.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return tryParseProfileJson(trimmed);
  }

  return null;
}

/**
 * Resolves a window-relative anchor (`rx`/`ry` fractions in `0..1` and/or `dx`/`dy`
 * pixel offsets from the window top-left) to integer screen coordinates, clamping cleanly
 * inside `windowBounds`. Returns `null` if the anchor or window bounds are invalid.
 */
export function resolveAnchorToScreen(
  anchor: AppAnchor,
  windowBounds: WindowBounds,
): ResolvedAnchor | null {
  const validBounds = WindowBoundsSchema.safeParse(windowBounds);
  if (!validBounds.success) return null;
  const validAnchor = AppAnchorSchema.safeParse(anchor);
  if (!validAnchor.success) return null;

  const b = validBounds.data;
  const a = validAnchor.data;

  const rawX = b.x + (a.rx ?? 0) * b.width + (a.dx ?? 0);
  const rawY = b.y + (a.ry ?? 0) * b.height + (a.dy ?? 0);
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null;

  const roundedX = Math.round(rawX);
  const roundedY = Math.round(rawY);

  const minX = Math.round(b.x);
  const maxX = Math.max(minX, Math.round(b.x + b.width) - 1);
  const minY = Math.round(b.y);
  const maxY = Math.max(minY, Math.round(b.y + b.height) - 1);

  const x = Math.min(maxX, Math.max(minX, roundedX));
  const y = Math.min(maxY, Math.max(minY, roundedY));

  return {
    x,
    y,
    clamped: x !== roundedX || y !== roundedY,
  };
}

/**
 * Checks whether the current window geometry (and optional display geometry) still matches
 * a saved `AppMuscleMemory` profile, so callers know immediately when layout/DPI drifted
 * and must fall back to visual grounding.
 */
export function isProfileGeometryMatch(
  profile: AppMuscleMemory,
  windowBounds: WindowBounds,
  displaySize?: DisplaySize,
  options: GeometryMatchOptions = {},
): GeometryMatchResult {
  const validBounds = WindowBoundsSchema.safeParse(windowBounds);
  if (!validBounds.success) {
    return { match: false, reason: "invalid window bounds" };
  }
  const b = validBounds.data;

  if (
    profile.os !== undefined &&
    options.os !== undefined &&
    profile.os !== options.os
  ) {
    return {
      match: false,
      reason: `OS changed (expected ${profile.os}, got ${options.os})`,
    };
  }

  const windowTol = options.windowTolerancePx ?? DEFAULT_WINDOW_TOLERANCE_PX;
  const displayTol = options.displayTolerancePx ?? DEFAULT_DISPLAY_TOLERANCE_PX;
  const scaleTol = options.scaleTolerance ?? DEFAULT_SCALE_TOLERANCE;

  let validDisplay: DisplaySize | undefined;
  if (displaySize !== undefined) {
    const parsed = DisplaySizeSchema.safeParse(displaySize);
    if (!parsed.success) {
      return { match: false, reason: "invalid display size" };
    }
    validDisplay = parsed.data;
  }

  if (profile.displaySize !== undefined && validDisplay !== undefined) {
    const dw = Math.abs(validDisplay.width - profile.displaySize.width);
    const dh = Math.abs(validDisplay.height - profile.displaySize.height);
    if (dw > displayTol || dh > displayTol) {
      return {
        match: false,
        reason: `display size changed (expected ${profile.displaySize.width}x${profile.displaySize.height}, got ${validDisplay.width}x${validDisplay.height})`,
      };
    }
    if (
      profile.displaySize.scale !== undefined &&
      validDisplay.scale !== undefined &&
      Math.abs(validDisplay.scale - profile.displaySize.scale) > scaleTol
    ) {
      return {
        match: false,
        reason: `display scale changed (expected ${profile.displaySize.scale}x, got ${validDisplay.scale}x)`,
      };
    }
  }

  if (profile.windowSize !== undefined) {
    const dw = Math.abs(Math.round(b.width) - profile.windowSize.width);
    const dh = Math.abs(Math.round(b.height) - profile.windowSize.height);
    if (dw > windowTol || dh > windowTol) {
      return {
        match: false,
        reason: `window size changed (expected ${profile.windowSize.width}x${profile.windowSize.height}, got ${Math.round(b.width)}x${Math.round(b.height)})`,
      };
    }
  }

  if (validDisplay !== undefined) {
    if (profile.canonicalState === "fullscreen") {
      const dw = Math.abs(Math.round(b.width) - validDisplay.width);
      const dh = Math.abs(Math.round(b.height) - validDisplay.height);
      if (dw > windowTol || dh > windowTol) {
        return {
          match: false,
          reason: `window is not fullscreen (window ${Math.round(b.width)}x${Math.round(b.height)} vs display ${validDisplay.width}x${validDisplay.height})`,
        };
      }
    } else if (profile.canonicalState === "maximize") {
      if (
        b.width < validDisplay.width * 0.85 ||
        b.height < validDisplay.height * 0.8
      ) {
        return {
          match: false,
          reason: `window does not appear maximized (window ${Math.round(b.width)}x${Math.round(b.height)} on display ${validDisplay.width}x${validDisplay.height})`,
        };
      }
    }
  }

  return { match: true };
}
