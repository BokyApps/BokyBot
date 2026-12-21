import {
  cleanA11yText,
  MAX_NAME_CHARS,
  MAX_REFS_HARD,
  MAX_VALUE_CHARS,
} from "./sanitize.ts";
import type {
  A11yBounds,
  RefEntry,
  SnapshotDiff,
  SnapshotFormatOptions,
  SnapshotRecord,
} from "./types.ts";

function escapeQuoted(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatBounds(bounds: A11yBounds | undefined): string {
  if (bounds === undefined) return "";
  return `(${Math.round(bounds.x)},${Math.round(bounds.y)} ${Math.round(bounds.width)}x${Math.round(bounds.height)})`;
}

function formatEntryLine(
  entry: RefEntry,
  indent: string,
  maxNameChars: number,
  maxValueChars: number,
): string {
  const parts: string[] = [`${indent}[${entry.ref}] ${entry.role}`];

  const cleanName = cleanA11yText(entry.name, maxNameChars);
  if (cleanName !== "") {
    parts.push(`"${escapeQuoted(cleanName)}"`);
  }

  const flags: string[] = [];
  if (entry.isPassword === true) {
    flags.push("password, value redacted");
  } else if (entry.displayValue !== undefined && entry.displayValue !== "") {
    const cleanVal = cleanA11yText(entry.displayValue, maxValueChars);
    if (cleanVal !== "") {
      parts.push(`value="${escapeQuoted(cleanVal)}"`);
    }
  }

  if (entry.focused === true) flags.push("focused");
  if (entry.disabled === true) flags.push("disabled");
  if (entry.checked === true) flags.push("checked");
  else if (entry.checked === "mixed") flags.push("checked=mixed");
  if (entry.selected === true) flags.push("selected");
  if (entry.expanded === true) flags.push("expanded");
  else if (entry.expanded === false) flags.push("collapsed");

  if (flags.length > 0) {
    parts.push(`[${flags.join(", ")}]`);
  }

  const boundsStr = formatBounds(entry.bounds);
  if (boundsStr !== "") {
    parts.push(boundsStr);
  }

  return parts.join(" ");
}

function plural(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * Formats a `SnapshotRecord` into a compact, token-efficient textual outline
 * for either browser pages or windowed desktop/GUI sessions.
 */
export function formatSnapshot(
  record: SnapshotRecord,
  opts?: SnapshotFormatOptions,
): string {
  const maxNameChars = opts?.maxNameChars ?? MAX_NAME_CHARS;
  const maxValueChars = opts?.maxValueChars ?? MAX_VALUE_CHARS;
  const maxRefs =
    opts?.maxRefs !== undefined
      ? Math.min(MAX_REFS_HARD, Math.max(1, Math.floor(opts.maxRefs)))
      : record.entries.length;

  const visibleEntries = record.entries.slice(0, maxRefs);
  const omitted =
    (record.truncatedCount ?? 0) +
    (record.entries.length - visibleEntries.length);

  const lines: string[] = [];
  const hasWindows = record.windows !== undefined && record.windows.length > 0;

  if (hasWindows && record.windows !== undefined) {
    const vpText =
      record.viewport !== undefined
        ? ` ${Math.round(record.viewport.width)}×${Math.round(record.viewport.height)}`
        : "";
    lines.push(
      `Snapshot ${record.snapshotId} · Desktop${vpText} (${plural(record.windows.length, "window", "windows")}, ${plural(visibleEntries.length, "ref", "refs")})`,
    );
    if (opts?.headerNote !== undefined && opts.headerNote.trim() !== "") {
      lines.push(`Note: ${cleanA11yText(opts.headerNote, maxNameChars)}`);
    }

    const protectedWindowIds = new Set<string>();
    const entriesByWindow = new Map<string, RefEntry[]>();
    const unassigned: RefEntry[] = [];
    const knownWindowIds = new Set(record.windows.map((w) => w.id));

    for (const win of record.windows) {
      if (win.protected === true) protectedWindowIds.add(win.id);
    }

    for (const entry of visibleEntries) {
      if (
        entry.windowId !== undefined &&
        protectedWindowIds.has(entry.windowId)
      ) {
        continue;
      }
      if (entry.windowId !== undefined && knownWindowIds.has(entry.windowId)) {
        const list = entriesByWindow.get(entry.windowId) ?? [];
        list.push(entry);
        entriesByWindow.set(entry.windowId, list);
      } else {
        unassigned.push(entry);
      }
    }

    for (const win of record.windows) {
      const app = cleanA11yText(win.app, maxNameChars);
      const boundsSuffix =
        win.bounds !== undefined ? ` ${formatBounds(win.bounds)}` : "";
      if (win.protected === true) {
        lines.push(
          `Window [${win.id}] ${app} — (protected app: title & controls hidden)${boundsSuffix}`,
        );
        continue;
      }
      const title = cleanA11yText(win.title, maxNameChars);
      const focusSuffix = win.focused === true ? " [focused]" : "";
      lines.push(
        `Window [${win.id}] ${app} — "${escapeQuoted(title)}"${focusSuffix}${boundsSuffix}`,
      );
      const winEntries = entriesByWindow.get(win.id) ?? [];
      for (const entry of winEntries) {
        lines.push(formatEntryLine(entry, "  ", maxNameChars, maxValueChars));
      }
    }

    for (const entry of unassigned) {
      lines.push(formatEntryLine(entry, "", maxNameChars, maxValueChars));
    }
  } else {
    const cleanUrl =
      record.url !== undefined ? cleanA11yText(record.url, MAX_NAME_CHARS) : "";
    const cleanTitle =
      record.title !== undefined
        ? cleanA11yText(record.title, maxNameChars)
        : "";
    const location =
      cleanUrl !== "" && cleanTitle !== ""
        ? `${cleanUrl} — ${cleanTitle}`
        : cleanUrl !== ""
          ? cleanUrl
          : cleanTitle !== ""
            ? cleanTitle
            : "Page";

    const metaParts: string[] = [];
    if (record.viewport !== undefined) {
      metaParts.push(
        `${Math.round(record.viewport.width)}×${Math.round(record.viewport.height)}`,
      );
    }
    metaParts.push(plural(visibleEntries.length, "ref", "refs"));

    lines.push(
      `Snapshot ${record.snapshotId} · ${location} (${metaParts.join(", ")})`,
    );
    if (opts?.headerNote !== undefined && opts.headerNote.trim() !== "") {
      lines.push(`Note: ${cleanA11yText(opts.headerNote, maxNameChars)}`);
    }

    for (const entry of visibleEntries) {
      lines.push(formatEntryLine(entry, "", maxNameChars, maxValueChars));
    }
  }

  if (omitted > 0) {
    lines.push(
      `… and ${omitted} more ${omitted === 1 ? "element" : "elements"} omitted (pass maxRefs or narrow scope)`,
    );
  }

  return lines.join("\n");
}

function focusedSignature(record: SnapshotRecord): string {
  const focused = record.entries.find((entry) => entry.focused === true);
  if (focused === undefined) return "";
  return `${focused.role}\0${focused.name}`;
}

function roleNameMultiset(entries: readonly RefEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = `${entry.role}\0${entry.name}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Computes a concise post-action diff between two snapshots (URL, title, focused element,
 * interactive element multiset changes, and optional visual frame diff percentage).
 */
export function diffSnapshots(
  before: SnapshotRecord | undefined,
  after: SnapshotRecord,
  visualDiffPercent?: number,
): SnapshotDiff {
  if (before === undefined) {
    const addedInteractiveCount = after.entries.length;
    const parts: string[] = [
      `initial snapshot (${plural(addedInteractiveCount, "interactive element", "interactive elements")})`,
    ];
    if (visualDiffPercent !== undefined && visualDiffPercent > 0) {
      parts.push(`visual diff ${visualDiffPercent}%`);
    }
    const diff: SnapshotDiff = {
      addedInteractiveCount,
      removedInteractiveCount: 0,
      summary: parts.join("; "),
    };
    if (visualDiffPercent !== undefined) {
      diff.visualDiffPercent = visualDiffPercent;
    }
    return diff;
  }

  const urlChanged = (before.url ?? "") !== (after.url ?? "");
  const titleChanged = (before.title ?? "") !== (after.title ?? "");
  const focusChanged = focusedSignature(before) !== focusedSignature(after);

  const beforeCounts = roleNameMultiset(before.entries);
  const afterCounts = roleNameMultiset(after.entries);
  const keys = new Set<string>([...beforeCounts.keys(), ...afterCounts.keys()]);

  let addedInteractiveCount = 0;
  let removedInteractiveCount = 0;
  for (const key of keys) {
    const prev = beforeCounts.get(key) ?? 0;
    const next = afterCounts.get(key) ?? 0;
    if (next > prev) addedInteractiveCount += next - prev;
    else if (prev > next) removedInteractiveCount += prev - next;
  }

  const parts: string[] = [];
  if (urlChanged) parts.push("url changed");
  if (titleChanged) parts.push("title changed");
  if (focusChanged) parts.push("focus changed");
  if (addedInteractiveCount > 0) {
    parts.push(
      `+${plural(addedInteractiveCount, "interactive element", "interactive elements")}`,
    );
  }
  if (removedInteractiveCount > 0) {
    parts.push(
      `-${plural(removedInteractiveCount, "interactive element", "interactive elements")}`,
    );
  }
  if (visualDiffPercent !== undefined && visualDiffPercent > 0) {
    parts.push(`visual diff ${visualDiffPercent}%`);
  }

  const diff: SnapshotDiff = {
    urlChanged,
    titleChanged,
    focusChanged,
    addedInteractiveCount,
    removedInteractiveCount,
    summary: parts.length > 0 ? parts.join("; ") : "no visible change",
  };
  if (visualDiffPercent !== undefined) {
    diff.visualDiffPercent = visualDiffPercent;
  }
  return diff;
}
