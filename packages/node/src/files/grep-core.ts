/**
 * The search behind `files_grep` (N-03). It runs inside a worker (`grep-worker.ts`) so the
 * node's main thread — heartbeats, cancels, other calls — never waits on it, and so a
 * pattern that backtracks forever can be stopped by terminating the worker. JavaScript has
 * no other way to interrupt a running `RegExp`.
 */
import { open, stat } from "node:fs/promises";
import path from "node:path";
import type { ErrorInfo } from "@bokybot/protocol";
import {
  type Confinement,
  confinedError,
  inside,
  type PathContext,
  protectedError,
  realTarget,
  verifyOpened,
} from "./paths.ts";

export interface GrepJob {
  /** Absolute file or directory to search. */
  root: string;
  rootIsFile: boolean;
  /** Files under `root` to consider. Default `**\/*`. */
  glob: string | undefined;
  pattern: string;
  regex: boolean;
  ignoreCase: boolean;
  /** Stop after this many matching lines. */
  limit: number;
  ctx: PathContext;
  protectedReal: readonly string[];
  allowedReal?: readonly string[] | undefined;
  /** A confined call's folders (SB-03): a file outside them is passed over. */
  confinement?: Confinement | undefined;
}

export interface GrepSummary {
  filesSearched: number;
  /** Binary, too big, unreadable or protected files passed over. */
  filesSkipped: number;
  /** Stopped at `limit`. */
  truncated: boolean;
}

export type GrepMessage =
  | { type: "match"; line: string }
  | ({ type: "done" } & GrepSummary)
  | { type: "error"; code: string; message: string };

/** Files bigger than this are skipped: grep is for source and config, not disk images. */
export const MAX_GREP_FILE_BYTES = 4 * 1024 * 1024;
/** A matching line is shown up to this many characters. */
export const MAX_GREP_LINE = 300;
const BINARY_SNIFF = 8000;

export async function runGrep(
  job: GrepJob,
  emit: (message: GrepMessage) => void,
): Promise<void> {
  let test: (line: string) => boolean;
  if (job.regex) {
    let re: RegExp;
    try {
      re = new RegExp(job.pattern, job.ignoreCase ? "i" : "");
    } catch {
      emit({
        type: "error",
        code: "invalid_regex",
        message: "pattern: not a valid regular expression",
      });
      return;
    }
    test = (line) => re.test(line);
  } else if (job.ignoreCase) {
    const needle = job.pattern.toLowerCase();
    test = (line) => line.toLowerCase().includes(needle);
  } else {
    test = (line) => line.includes(job.pattern);
  }

  const summary: GrepSummary = {
    filesSearched: 0,
    filesSkipped: 0,
    truncated: false,
  };
  let matches = 0;

  const rootReal = await realTarget(job.root, job.ctx);

  const check = (real: string): ErrorInfo | null => {
    if (!inside(real, rootReal, job.ctx)) {
      return {
        code: "path_outside_sandbox",
        message: "path: outside search root",
      };
    }
    return (
      protectedError(real, job.ctx, job.protectedReal, job.allowedReal ?? []) ??
      (job.confinement
        ? confinedError(real, job.confinement, job.ctx, false)
        : null)
    );
  };

  const searchFile = async (file: string, shown: string): Promise<boolean> => {
    if (check(await realTarget(file, job.ctx))) {
      summary.filesSkipped++;
      return true;
    }
    const text = await readText(file, check);
    if (text === null) {
      summary.filesSkipped++;
      return true;
    }
    summary.filesSearched++;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!test(line)) continue;
      if (matches >= job.limit) {
        summary.truncated = true;
        return false;
      }
      matches++;
      emit({
        type: "match",
        line: `${shown}:${i + 1}: ${line.length > MAX_GREP_LINE ? `${line.slice(0, MAX_GREP_LINE)}…` : line}`,
      });
    }
    return true;
  };

  if (job.rootIsFile) {
    await searchFile(job.root, path.basename(job.root));
  } else {
    const glob = new Bun.Glob(job.glob ?? "**/*");
    for await (const rel of glob.scan({
      cwd: job.root,
      onlyFiles: true,
      dot: true,
      followSymlinks: false,
    })) {
      const shown = rel.replaceAll("\\", "/");
      if (!(await searchFile(path.join(job.root, rel), shown))) break;
    }
  }
  emit({ type: "done", ...summary });
}

/**
 * The file as text, or null if it is too big, binary, unreadable or, once open, no longer
 * the file `check` allowed (SB-03).
 */
async function readText(
  file: string,
  check: (real: string) => ErrorInfo | null,
): Promise<string | null> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) return null;
    const handle = await open(file, "r");
    try {
      if (await verifyOpened(handle, file, check)) return null;
      const bytes = new Uint8Array(info.size);
      const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
      const data = bytes.subarray(0, bytesRead);
      if (data.subarray(0, BINARY_SNIFF).includes(0)) return null;
      return new TextDecoder().decode(data);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
