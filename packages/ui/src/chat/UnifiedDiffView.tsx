/**
 * Unified Diff Parser & Safe Renderer (`packages/ui/src/chat/UnifiedDiffView.tsx`).
 *
 * - Parses multi-file `git diff` / unified patch output (`diff --git`, `---`/`+++`, `@@ ... @@`).
 * - Synthesizes unified hunks from structured file-edit tool arguments (`old_string`/`new_string`,
 *   `oldText`/`newText`, `Target`/`Replacement`, `Edits`, `content`).
 * - Renders strictly via React text nodes (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import { visible } from "../shared/text.ts";

export type DiffLineKind = "add" | "del" | "context" | "meta";

export interface ParsedDiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
}

export interface ParsedDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly ParsedDiffLine[];
}

export interface ParsedDiffFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly status: "modified" | "added" | "deleted" | "renamed";
  readonly additions: number;
  readonly deletions: number;
  readonly hunks: readonly ParsedDiffHunk[];
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function stripDiffPathPrefix(raw: string): string {
  const trimmed = raw.trim().split("\t")[0]?.trim() ?? "";
  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed.replace(/^"|"$/g, "");
}

/**
 * Parses a unified diff string (`git diff` or `@@` patch) into structured files, hunks,
 * and line-numbered rows. Returns `[]` if no unified diff hunks are present.
 */
export function parseUnifiedDiff(
  patchText: string,
  fallbackPath = "patch",
): ParsedDiffFile[] {
  if (!patchText?.includes("@@ -")) return [];

  const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
  const files: {
    path: string;
    oldPath?: string | undefined;
    status: ParsedDiffFile["status"];
    additions: number;
    deletions: number;
    hunks: {
      header: string;
      oldStart: number;
      oldCount: number;
      newStart: number;
      newCount: number;
      lines: ParsedDiffLine[];
    }[];
  }[] = [];

  let currentFile: (typeof files)[number] | undefined;
  let currentHunk: (typeof files)[number]["hunks"][number] | undefined;
  let oldCursor = 1;
  let newCursor = 1;
  let pendingOldPath: string | undefined;

  const ensureFile = (pathHint?: string) => {
    if (!currentFile) {
      currentFile = {
        path: pathHint || fallbackPath,
        status: "modified",
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i] ?? "";

    if (line.startsWith("diff --git ")) {
      currentHunk = undefined;
      pendingOldPath = undefined;
      const parts = line.slice("diff --git ".length).trim().split(/\s+/);
      const aPath = parts[0] ? stripDiffPathPrefix(parts[0]) : undefined;
      const bPath = parts[1] ? stripDiffPathPrefix(parts[1]) : aPath;
      currentFile = {
        path: bPath && bPath !== "/dev/null" ? bPath : (aPath ?? fallbackPath),
        ...(aPath && bPath && aPath !== bPath ? { oldPath: aPath } : {}),
        status: aPath && bPath && aPath !== bPath ? "renamed" : "modified",
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
      continue;
    }

    if (line.startsWith("new file mode ")) {
      if (currentFile) currentFile.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      if (currentFile) currentFile.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      if (currentFile) {
        currentFile.oldPath = line.slice("rename from ".length).trim();
        currentFile.status = "renamed";
      }
      continue;
    }
    if (line.startsWith("rename to ")) {
      if (currentFile) {
        currentFile.path = line.slice("rename to ".length).trim();
        currentFile.status = "renamed";
      }
      continue;
    }

    if (line.startsWith("--- ") && !currentHunk) {
      pendingOldPath = stripDiffPathPrefix(line.slice(4));
      if (currentFile && pendingOldPath === "/dev/null") {
        currentFile.status = "added";
      }
      continue;
    }

    if (line.startsWith("+++ ") && !currentHunk) {
      const nextPath = stripDiffPathPrefix(line.slice(4));
      if (
        !currentFile ||
        (currentFile.hunks.length > 0 && nextPath !== currentFile.path)
      ) {
        currentFile = {
          path:
            nextPath !== "/dev/null"
              ? nextPath
              : (pendingOldPath ?? fallbackPath),
          ...(pendingOldPath &&
          pendingOldPath !== "/dev/null" &&
          nextPath !== "/dev/null" &&
          pendingOldPath !== nextPath
            ? { oldPath: pendingOldPath }
            : {}),
          status:
            pendingOldPath === "/dev/null"
              ? "added"
              : nextPath === "/dev/null"
                ? "deleted"
                : pendingOldPath && pendingOldPath !== nextPath
                  ? "renamed"
                  : "modified",
          additions: 0,
          deletions: 0,
          hunks: [],
        };
        files.push(currentFile);
      } else {
        if (nextPath !== "/dev/null") currentFile.path = nextPath;
        else if (pendingOldPath && pendingOldPath !== "/dev/null") {
          currentFile.path = pendingOldPath;
          currentFile.status = "deleted";
        }
        if (pendingOldPath === "/dev/null") currentFile.status = "added";
      }
      pendingOldPath = undefined;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const file = ensureFile();
      const oldStart = Number.parseInt(hunkMatch[1] ?? "1", 10);
      const oldCount =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? "1", 10);
      const newCount =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      oldCursor = oldStart;
      newCursor = newStart;
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      file.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk || !currentFile) continue;

    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      currentHunk.lines.push({
        kind: "add",
        text: line.slice(1),
        newLine: newCursor++,
      });
      currentFile.additions++;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      currentHunk.lines.push({
        kind: "del",
        text: line.slice(1),
        oldLine: oldCursor++,
      });
      currentFile.deletions++;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({
        kind: "context",
        text: line.slice(1),
        oldLine: oldCursor++,
        newLine: newCursor++,
      });
    } else if (line.startsWith("\\ ")) {
      currentHunk.lines.push({
        kind: "meta",
        text: line,
      });
    } else if (line === "" && i < rawLines.length - 1) {
      // Unprefixed blank context line inside a hunk
      currentHunk.lines.push({
        kind: "context",
        text: "",
        oldLine: oldCursor++,
        newLine: newCursor++,
      });
    } else if (line.startsWith("--- ")) {
      // Start of next file inside a multi-file patch without `diff --git`
      currentHunk = undefined;
      currentFile = undefined;
      pendingOldPath = stripDiffPathPrefix(line.slice(4));
    }
  }

  return files.filter((f) => f.hunks.length > 0);
}

/**
 * Computes a clean unified diff file between `oldText` and `newText` with bounded
 * complexity so even multi-thousand-line edits render instantaneously.
 */
export function buildUnifiedDiffFromEdit(
  path: string,
  oldText: string,
  newText: string,
  contextLines = 3,
): ParsedDiffFile {
  const splitLines = (s: string): string[] => {
    if (s === "") return [];
    const normalized = s.replace(/\r\n/g, "\n");
    const arr = normalized.split("\n");
    if (normalized.endsWith("\n")) arr.pop();
    return arr;
  };

  const a = splitLines(oldText);
  const b = splitLines(newText);

  // Trim shared prefix and suffix first for O(1) speed on localized edits.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  type RawOp = { kind: "context" | "del" | "add"; text: string };
  const ops: RawOp[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "context", text: a[i] ?? "" });
  }

  // Use exact LCS DP when product fits comfortably in memory; otherwise emit direct block replacement.
  if (midA.length * midB.length <= 90_000) {
    const n = midA.length;
    const m = midB.length;
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * stride + j] =
          midA[i] === midB[j]
            ? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
            : Math.max(
                dp[(i + 1) * stride + j] ?? 0,
                dp[i * stride + (j + 1)] ?? 0,
              );
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "context", text: midA[i] ?? "" });
        i++;
        j++;
      } else if (
        (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)
      ) {
        ops.push({ kind: "del", text: midA[i] ?? "" });
        i++;
      } else {
        ops.push({ kind: "add", text: midB[j] ?? "" });
        j++;
      }
    }
    while (i < n) ops.push({ kind: "del", text: midA[i++] ?? "" });
    while (j < m) ops.push({ kind: "add", text: midB[j++] ?? "" });
  } else {
    for (const line of midA) ops.push({ kind: "del", text: line });
    for (const line of midB) ops.push({ kind: "add", text: line });
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ kind: "context", text: a[i] ?? "" });
  }

  // Number all operations and slice around changed ranges with `contextLines`.
  let oldNum = 1;
  let newNum = 1;
  let additions = 0;
  let deletions = 0;
  const numbered: ParsedDiffLine[] = ops.map((op) => {
    if (op.kind === "add") {
      additions++;
      return { kind: "add", text: op.text, newLine: newNum++ };
    }
    if (op.kind === "del") {
      deletions++;
      return { kind: "del", text: op.text, oldLine: oldNum++ };
    }
    return {
      kind: "context",
      text: op.text,
      oldLine: oldNum++,
      newLine: newNum++,
    };
  });

  const changedIndices: number[] = [];
  numbered.forEach((line, idx) => {
    if (line.kind !== "context") changedIndices.push(idx);
  });

  if (changedIndices.length === 0) {
    return {
      path,
      status: oldText === "" && newText !== "" ? "added" : "modified",
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  // Group contiguous/nearby changes into hunks separated by > 2 * contextLines unchanged lines.
  const ranges: { start: number; end: number }[] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(numbered.length - 1, idx + contextLines);
    const last = ranges.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: ParsedDiffHunk[] = ranges.map(({ start, end }) => {
    const slice = numbered.slice(start, end + 1);
    const oldLines = slice.filter((l) => l.kind !== "add");
    const newLines = slice.filter((l) => l.kind !== "del");
    const oldStart = oldLines[0]?.oldLine ?? 1;
    const newStart = newLines[0]?.newLine ?? 1;
    const oldCount = oldLines.length;
    const newCount = newLines.length;
    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: slice,
    };
  });

  return {
    path,
    status:
      oldText === "" && newText !== ""
        ? "added"
        : newText === "" && oldText !== ""
          ? "deleted"
          : "modified",
    additions,
    deletions,
    hunks,
  };
}

function stringProp(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") return val;
  }
  return undefined;
}

/**
 * Extracts structured `ParsedDiffFile[]` from a tool call's arguments and/or result output.
 */
export function extractToolStepDiffs(
  tool: string | undefined,
  args?: Readonly<Record<string, unknown>>,
  output?: string,
  options: { includeWrites?: boolean } = {},
): ParsedDiffFile[] {
  if (output?.includes("@@ -")) {
    const parsed = parseUnifiedDiff(output);
    if (parsed.length > 0) return parsed;
  }

  if (!args) return [];

  const patchArg = stringProp(args, ["patch", "diff", "unifiedDiff"]);
  if (patchArg?.includes("@@ -")) {
    const parsed = parseUnifiedDiff(patchArg);
    if (parsed.length > 0) return parsed;
  }

  const path =
    stringProp(args, ["path", "file_path", "filePath", "Path", "file"]) ??
    tool ??
    "file";

  const oldStr = stringProp(args, [
    "old_string",
    "oldText",
    "old_text",
    "target",
    "Target",
  ]);
  const newStr = stringProp(args, [
    "new_string",
    "newText",
    "new_text",
    "replacement",
    "Replacement",
  ]);
  if (oldStr !== undefined && newStr !== undefined && oldStr !== newStr) {
    const built = buildUnifiedDiffFromEdit(path, oldStr, newStr);
    return built.hunks.length > 0 ? [built] : [];
  }

  const editsRaw = args.edits ?? args.Edits;
  if (Array.isArray(editsRaw) && editsRaw.length > 0) {
    const combinedHunks: ParsedDiffHunk[] = [];
    let additions = 0;
    let deletions = 0;
    for (const item of editsRaw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const o = stringProp(rec, ["old_string", "oldText", "target", "Target"]);
      const n = stringProp(rec, [
        "new_string",
        "newText",
        "replacement",
        "Replacement",
      ]);
      if (o !== undefined && n !== undefined && o !== n) {
        const piece = buildUnifiedDiffFromEdit(path, o, n);
        additions += piece.additions;
        deletions += piece.deletions;
        combinedHunks.push(...piece.hunks);
      }
    }
    if (combinedHunks.length > 0) {
      return [
        {
          path,
          status: "modified",
          additions,
          deletions,
          hunks: combinedHunks,
        },
      ];
    }
  }

  if (options.includeWrites) {
    const lowerTool = (tool ?? "").toLowerCase();
    const isWriteTool =
      lowerTool.includes("write") || lowerTool.includes("create_file");
    const content = stringProp(args, ["content", "Content", "text"]);
    if (isWriteTool && content !== undefined && content.length > 0) {
      const built = buildUnifiedDiffFromEdit(path, "", content);
      return built.hunks.length > 0 ? [built] : [];
    }
  }

  return [];
}

// ── Presentational UnifiedDiffView component ────────────────────────────────────

const LINE_STYLE: Readonly<Record<DiffLineKind, string>> = {
  add: "bg-ok/12 text-fg",
  del: "bg-danger/12 text-fg",
  context: "text-fg/90",
  meta: "bg-surface-2/60 italic text-muted",
};

const LINE_PREFIX: Readonly<Record<DiffLineKind, string>> = {
  add: "+",
  del: "-",
  context: " ",
  meta: "\\",
};

const PREFIX_STYLE: Readonly<Record<DiffLineKind, string>> = {
  add: "text-ok font-semibold",
  del: "text-danger font-semibold",
  context: "text-muted/60",
  meta: "text-muted",
};

function DiffFileBody({
  file,
  maxLines = 400,
}: {
  file: ParsedDiffFile;
  maxLines?: number | undefined;
}) {
  let renderedLines = 0;
  let truncatedLines = 0;

  return (
    <div className="overflow-x-auto font-mono text-xs leading-5">
      {file.hunks.map((hunk) => {
        if (renderedLines >= maxLines) {
          truncatedLines += hunk.lines.length;
          return null;
        }
        const remaining = maxLines - renderedLines;
        const shown = hunk.lines.slice(0, remaining);
        renderedLines += shown.length;
        truncatedLines += Math.max(0, hunk.lines.length - shown.length);
        const hunkKey = `${hunk.oldStart}:${hunk.oldCount}:${hunk.newStart}:${hunk.newCount}:${hunk.header}`;

        return (
          <div key={hunkKey}>
            <div className="border-y border-border/60 bg-accent/8 px-2.5 py-0.5 text-[11px] text-muted">
              {visible(hunk.header)}
            </div>
            {shown.map((line) => (
              <div
                key={`${line.kind}:${line.oldLine ?? "x"}:${line.newLine ?? "x"}:${line.text.slice(0, 24)}`}
                className={`flex min-w-max items-baseline px-1 ${LINE_STYLE[line.kind]}`}
              >
                <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] text-muted/70">
                  {line.oldLine ?? ""}
                </span>
                <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] text-muted/70">
                  {line.newLine ?? ""}
                </span>
                <span
                  aria-hidden="true"
                  className={`w-4 shrink-0 select-none text-center ${PREFIX_STYLE[line.kind]}`}
                >
                  {LINE_PREFIX[line.kind]}
                </span>
                <span className="whitespace-pre pr-3">
                  {line.kind === "meta" ? visible(line.text) : line.text}
                </span>
              </div>
            ))}
          </div>
        );
      })}
      {truncatedLines > 0 ? (
        <div className="border-t border-border bg-surface-2 px-3 py-1 text-[11px] text-muted">
          … {truncatedLines} more diff lines omitted for display performance
        </div>
      ) : null}
    </div>
  );
}

export interface UnifiedDiffViewProps {
  files: readonly ParsedDiffFile[];
  /** Wrap each file in `<details>` so multi-file diffs collapse cleanly. */
  collapsible?: boolean | undefined;
  /** Default open count when collapsible is enabled (defaults to first 3 files). */
  defaultOpenCount?: number | undefined;
  maxLinesPerFile?: number | undefined;
}

export function UnifiedDiffView({
  files,
  collapsible,
  defaultOpenCount = 3,
  maxLinesPerFile = 400,
}: UnifiedDiffViewProps) {
  if (files.length === 0) return null;

  const totalLines = files.reduce(
    (sum, f) => sum + f.hunks.reduce((hSum, h) => hSum + h.lines.length, 0),
    0,
  );
  const useCollapsible =
    collapsible !== undefined
      ? collapsible
      : files.length > 1 || totalLines > 18;

  const keyedFiles = (() => {
    const counts = new Map<string, number>();
    return files.map((file, order) => {
      const base = `${file.oldPath ?? ""}:${file.path}:${file.status}:${file.additions}:${file.deletions}`;
      const seen = (counts.get(base) ?? 0) + 1;
      counts.set(base, seen);
      return {
        file,
        key: `${base}#${seen}`,
        defaultOpen: order < defaultOpenCount,
      };
    });
  })();

  return (
    <div data-testid="unified-diff-view" className="flex flex-col gap-2">
      {keyedFiles.map(({ file, key, defaultOpen }) => {
        const headerLabel =
          file.oldPath && file.oldPath !== file.path
            ? `${visible(file.oldPath)} → ${visible(file.path)}`
            : visible(file.path);

        const stats = (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
            {file.status === "added" ? (
              <span className="rounded bg-ok/15 px-1 text-[10px] text-ok">
                new
              </span>
            ) : file.status === "deleted" ? (
              <span className="rounded bg-danger/15 px-1 text-[10px] text-danger">
                deleted
              </span>
            ) : null}
            <span className="text-ok">+{file.additions}</span>
            <span className="text-danger">-{file.deletions}</span>
          </span>
        );

        if (!useCollapsible) {
          return (
            <div
              key={key}
              className="overflow-hidden rounded-card border border-border bg-bg"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2/80 px-3 py-1.5 text-xs">
                <code className="min-w-0 truncate font-mono font-medium text-fg">
                  {headerLabel}
                </code>
                {stats}
              </div>
              <DiffFileBody file={file} maxLines={maxLinesPerFile} />
            </div>
          );
        }

        return (
          <details
            key={key}
            open={defaultOpen}
            className="overflow-hidden rounded-card border border-border bg-bg"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2 bg-surface-2/80 px-3 py-1.5 text-xs hover:bg-surface-2">
              <code className="min-w-0 truncate font-mono font-medium text-fg">
                {headerLabel}
              </code>
              {stats}
            </summary>
            <DiffFileBody file={file} maxLines={maxLinesPerFile} />
          </details>
        );
      })}
    </div>
  );
}
