/**
 * The `files_*` tool handlers (N-03). Specs are in `defs.ts`, path rules in `paths.ts`.
 *
 * Every expected failure is a result with an error code, not a throw: the model gets
 * something it can act on ("not_found", "ambiguous_match"), and nothing from the file system's
 * own error text, which embeds the path, is passed through.
 */
import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type ErrorInfo, LIMITS } from "@bokybot/protocol";
import type { z } from "zod";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import {
  filesEdit,
  filesGlob,
  filesGrep,
  filesList,
  filesRead,
  filesStat,
  filesWrite,
} from "./defs.ts";
import type { GrepJob, GrepMessage } from "./grep-core.ts";
import {
  type Confinement,
  confinedError,
  confinementFor,
  globPatternRefusal,
  inside,
  isAbsoluteToolPath,
  normalizeSandboxWorkPath,
  type PathContext,
  protectedError,
  realAllowed,
  realProtected,
  realTarget,
  resolveToolPath,
  verifyOpened,
} from "./paths.ts";

export interface FilesToolsOptions {
  /** Default: the OS home directory. */
  home?: string;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default: `process.pid`. */
  pid?: number;
  /** The node's own config and key files; no file tool may touch them. */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
  /** Longest a `files_grep` may run before its worker is stopped. Default 30 s. */
  grepTimeoutMs?: number;
  /**
   * Runs after a path is checked and before it is opened or read: the window a swapped
   * symlink would use, so SB-03's tests can swap one there. Default: nothing.
   */
  beforeOpen?: (path: string) => void | Promise<void>;
}

/** Larger files are refused by `files_read` and `files_edit`; `shell` can still page them. */
export const MAX_READ_BYTES = 64 * 1024 * 1024;
export const DEFAULT_READ_LINES = 2000;
export const MAX_LIST_ENTRIES = 2000;
export const DEFAULT_GLOB_LIMIT = 500;
export const DEFAULT_GREP_LIMIT = 200;
const DEFAULT_GREP_TIMEOUT_MS = 30_000;
/** Room left under `LIMITS.toolOutput` for a footer, so the node never has to cut one off. */
const OUTPUT_BUDGET = LIMITS.toolOutput - 512;
const BINARY_SNIFF = 8000;

type Output = ToolOutput;

const fail = (error: ErrorInfo): Output => ({
  status: "error",
  output: "",
  error,
});

/** A file-system error as a code the model can act on. Never the OS message: it holds the path. */
export function fsError(e: unknown): Output {
  const code =
    typeof e === "object" && e !== null && "code" in e
      ? String((e as { code: unknown }).code)
      : "";
  switch (code) {
    case "ENOENT":
      return fail({
        code: "not_found",
        message: "path: no such file or directory",
      });
    case "EACCES":
    case "EPERM":
      return fail({
        code: "permission_denied",
        message: "path: permission denied",
      });
    case "EISDIR":
      return fail({ code: "is_directory", message: "path: is a directory" });
    case "ENOTDIR":
      return fail({
        code: "not_a_directory",
        message: "path: a parent is not a directory",
      });
    case "ENOSPC":
      return fail({ code: "disk_full", message: "the disk is full" });
    case "ABORT_ERR":
      return fail({ code: "cancelled", message: "the call was cancelled" });
    default:
      return fail({ code: "io_error", message: "the file operation failed" });
  }
}

/** Joins lines until the output budget runs out; returns how many fit. */
function fitLines(lines: readonly string[], budget: number): number {
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    used += (lines[i]?.length ?? 0) + 1;
    if (used > budget) return i;
  }
  return lines.length;
}

/** The rule a real path must pass, to read it or (`write`) to change it. */
type PathCheck = (real: string, write?: boolean) => ErrorInfo | null;

/** A path the call may use: as resolved, its real path, and the rules it was judged by. */
type Checked =
  | { ok: true; path: string; real: string; ctx: PathContext; check: PathCheck }
  | { ok: false; error: ErrorInfo };

const pathChanged: ErrorInfo = {
  code: "path_changed",
  message: "path: changed while it was being used",
};

/**
 * Opens a text file and reads it, or the failure: missing, a directory, too big, binary, or
 * not the file `check` allowed (SB-03: the handle is re-checked after the open, so a symlink
 * swapped in meanwhile is never read). `write` opens it for an edit; the caller closes it.
 */
async function openTextFile(
  file: string,
  check: PathCheck,
  write: boolean,
  beforeOpen: (path: string) => void | Promise<void>,
): Promise<
  { ok: true; handle: FileHandle; text: string } | { ok: false; out: Output }
> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch (e) {
    return { ok: false, out: fsError(e) };
  }
  if (info.isDirectory()) {
    return {
      ok: false,
      out: fail({
        code: "is_directory",
        message: "path: is a directory; use files_list",
      }),
    };
  }
  if (!info.isFile()) {
    return {
      ok: false,
      out: fail({ code: "not_a_file", message: "path: not a regular file" }),
    };
  }
  if (info.size > MAX_READ_BYTES) {
    return {
      ok: false,
      out: fail({
        code: "too_large",
        message: "path: the file is too large for this tool; use shell",
      }),
    };
  }
  await beforeOpen(file);
  let handle: FileHandle;
  try {
    // Non-blocking, so a FIFO swapped in after the stat can't hang the call.
    handle = await open(
      file,
      (write ? constants.O_RDWR : constants.O_RDONLY) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    return { ok: false, out: fsError(e) };
  }
  let keep = false;
  try {
    const denied = await verifyOpened(handle, file, (real) =>
      check(real, write),
    );
    if (denied) return { ok: false, out: fail(denied) };
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_READ_BYTES) {
      return { ok: false, out: fail(pathChanged) };
    }
    // Positional, so the handle stays at 0 for an edit's write.
    const bytes = new Uint8Array(opened.size);
    const { bytesRead } = await handle.read(bytes, 0, opened.size, 0);
    const data = bytes.subarray(0, bytesRead);
    if (data.subarray(0, BINARY_SNIFF).includes(0)) {
      return {
        ok: false,
        out: fail({
          code: "binary_file",
          message: "path: a binary file, not text",
        }),
      };
    }
    keep = true;
    return { ok: true, handle, text: new TextDecoder().decode(data) };
  } catch (e) {
    return { ok: false, out: fsError(e) };
  } finally {
    if (!keep) await handle.close();
  }
}

/**
 * Opens `real` (the checked real path) to write on Linux, creating it and its missing
 * parents only through directory descriptors (SB-03): the nearest existing parent must
 * still resolve where `real` was judged, and each name below it is made and opened as
 * `/proc/self/fd/<dir>/<name>` without following a link. A parent swapped for a symlink
 * mid-call is refused (null) before anything is created outside.
 */
async function openConfinedForWrite(real: string): Promise<FileHandle | null> {
  const missing: string[] = [];
  let dir = path.dirname(real);
  let handle: FileHandle | undefined;
  while (!handle) {
    try {
      handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    } catch (e) {
      const parent = path.dirname(dir);
      if ((e as { code?: unknown }).code !== "ENOENT" || parent === dir) {
        throw e;
      }
      missing.unshift(path.basename(dir));
      dir = parent;
    }
  }
  const at = (name: string) => `/proc/self/fd/${handle?.fd}/${name}`;
  const noFollow = constants.O_NOFOLLOW;
  try {
    if ((await realpath(`/proc/self/fd/${handle.fd}`)) !== dir) return null;
    for (const name of missing) {
      try {
        await mkdir(at(name));
      } catch (e) {
        if ((e as { code?: unknown }).code !== "EEXIST") throw e;
      }
      const child = await open(
        at(name),
        constants.O_RDONLY | constants.O_DIRECTORY | noFollow,
      );
      await handle.close();
      handle = child;
    }
    return await open(
      at(path.basename(real)),
      constants.O_WRONLY | constants.O_CREAT | noFollow,
    );
  } catch (e) {
    // A name swapped for a symlink after the check: refused, never followed.
    if ((e as { code?: unknown }).code === "ELOOP") return null;
    throw e;
  } finally {
    await handle.close();
  }
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (
    let i = text.indexOf(needle);
    i !== -1;
    i = text.indexOf(needle, i + needle.length)
  ) {
    count++;
  }
  return count;
}

export function registerFilesTools(
  node: Node,
  options: FilesToolsOptions = {},
): void {
  const ctx: PathContext = {
    home: options.home ?? homedir(),
    platform: options.platform ?? process.platform,
    pid: options.pid ?? process.pid,
    protectedPaths: options.protectedPaths ?? [],
    ...(options.allowedSubpaths
      ? { allowedSubpaths: options.allowedSubpaths }
      : {}),
  };
  const grepTimeoutMs = options.grepTimeoutMs ?? DEFAULT_GREP_TIMEOUT_MS;
  const beforeOpen = options.beforeOpen ?? (() => {});
  let protectedCache: Promise<string[]> | undefined;
  const prot = () => {
    protectedCache ??= realProtected(ctx);
    return protectedCache;
  };
  let allowedCache: Promise<string[]> | undefined;
  const allow = () => {
    allowedCache ??= realAllowed(ctx);
    return allowedCache;
  };
  /**
   * Resolves the model's path for this call and judges its real path. A confined call
   * (SB-03, INV-26) resolves against its bot's scratch folder and must stay under its
   * folders, writing only where they are `rw`; any call keeps off the node's own files.
   */
  const resolve = async (
    input: string,
    call: ToolContext,
    write = false,
  ): Promise<Checked & { confinement?: Confinement }> => {
    const [protectedReal, allowedReal] = await Promise.all([prot(), allow()]);
    let here = ctx;
    let check: PathCheck = (real) =>
      protectedError(real, ctx, protectedReal, allowedReal);
    let confinement: Confinement | undefined;
    let effectiveInput = input;
    if (call.sandbox) {
      const c = await confinementFor(call.sandbox, ctx, protectedReal);
      if ("code" in c) return { ok: false, error: c };
      confinement = c;
      if (c.strictRoots === true) {
        if (!isAbsoluteToolPath(input, ctx.platform)) {
          return {
            ok: false,
            error: {
              code: "path_outside_sandbox",
              message: "path: outside the shared folders",
            },
          };
        }
        here = ctx;
        effectiveInput = input;
        check = (real, w = false) =>
          protectedError(real, ctx, protectedReal, allowedReal) ??
          confinedError(real, c, ctx, w);
      } else {
        const scratchRoot = c.roots[0];
        if (!scratchRoot) {
          return {
            ok: false,
            error: {
              code: "path_outside_sandbox",
              message: "path: outside this bot's folders",
            },
          };
        }
        const scoped = { ...ctx, home: scratchRoot.path };
        here = scoped;
        effectiveInput = normalizeSandboxWorkPath(input);
        check = (real, w = false) =>
          protectedError(real, scoped, protectedReal, allowedReal) ??
          confinedError(real, c, scoped, w);
      }
    }
    const resolved = resolveToolPath(effectiveInput, here);
    if (!resolved.ok) return resolved;
    const real = await realTarget(resolved.path, here);
    const error = check(real, write);
    if (error) return { ok: false, error };
    return {
      ok: true,
      path: resolved.path,
      real,
      ctx: here,
      check,
      ...(confinement ? { confinement } : {}),
    };
  };
  /** Whether a directory still resolves where it was judged, after it was read. */
  const moved = async (r: { path: string; real: string; ctx: PathContext }) =>
    (await realTarget(r.path, r.ctx)) !== r.real;

  node.registerTool(filesRead, async (args, call) => {
    const r = await resolve(args.path, call);
    if (!r.ok) return fail(r.error);
    const file = await openTextFile(r.path, r.check, false, beforeOpen);
    if (!file.ok) return file.out;
    await file.handle.close();
    const lines = file.text.split(/\r?\n/);
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();
    const total = lines.length;
    const start = (args.offset ?? 1) - 1;
    if (total === 0) return { status: "ok", output: "" };
    if (start >= total) {
      return fail({
        code: "out_of_range",
        message: `offset: past the end of the file (${total} lines)`,
      });
    }
    const wanted = lines.slice(
      start,
      start + (args.limit ?? DEFAULT_READ_LINES),
    );
    const shown = wanted.slice(0, Math.max(1, fitLines(wanted, OUTPUT_BUDGET)));
    const end = start + shown.length;
    let output = shown.join("\n");
    if (end < total || start > 0) {
      output += `\n[lines ${start + 1}–${end} of ${total}${end < total ? `; read on with offset=${end + 1}` : ""}]`;
    }
    return {
      status: "ok",
      output,
      truncated: end < total && shown.length < wanted.length,
    };
  });

  node.registerTool(filesWrite, async (args, call) => {
    const r = await resolve(args.path, call, true);
    if (!r.ok) return fail(r.error);
    let existed = true;
    try {
      const info = await stat(r.path);
      if (info.isDirectory()) {
        return fail({ code: "is_directory", message: "path: is a directory" });
      }
    } catch {
      existed = false;
    }
    try {
      if (call.signal.aborted) return fsError({ code: "ABORT_ERR" });
      let handle: FileHandle;
      if (process.platform === "linux") {
        await beforeOpen(r.path);
        const opened = await openConfinedForWrite(r.real);
        if (!opened) return fail(pathChanged);
        handle = opened;
      } else {
        await mkdir(path.dirname(r.path), { recursive: true });
        await beforeOpen(r.path);
        handle = await open(r.path, constants.O_WRONLY | constants.O_CREAT);
      }
      // Opened without truncating and re-checked before a byte changes (SB-03): a symlink
      // swapped in after the check is refused, not written through.
      try {
        const denied = await verifyOpened(handle, r.path, (real) =>
          r.check(real, true),
        );
        if (denied) return fail(denied);
        if (call.signal.aborted) return fsError({ code: "ABORT_ERR" });
        // Past the last cancellation point: a cancel mid-write would leave the file
        // emptied or half-written, so the replacement is written whole.
        await handle.truncate(0);
        await handle.writeFile(args.content);
      } finally {
        await handle.close();
      }
    } catch (e) {
      return fsError(e);
    }
    const bytes = Buffer.byteLength(args.content);
    return {
      status: "ok",
      output: `wrote ${bytes} bytes${existed ? "" : " to a new file"}`,
    };
  });

  node.registerTool(filesEdit, async (args, call) => {
    const r = await resolve(args.path, call, true);
    if (!r.ok) return fail(r.error);
    const file = await openTextFile(r.path, r.check, true, beforeOpen);
    if (!file.ok) return file.out;
    try {
      return await applyEdits(args, file, call.signal);
    } finally {
      await file.handle.close();
    }
  });

  async function applyEdits(
    args: { edits: z.output<typeof filesEdit.params>["edits"] },
    file: { handle: FileHandle; text: string },
    signal: AbortSignal,
  ): Promise<Output> {
    // A CRLF file edited with LF text (what models write) should still match.
    const crlf = file.text.includes("\r\n");
    const eol = (s: string) =>
      crlf && !s.includes("\r") ? s.replaceAll("\n", "\r\n") : s;
    let text = file.text;
    let replacements = 0;
    for (const [i, edit] of args.edits.entries()) {
      const old = eol(edit.old);
      const next = eol(edit.new);
      const count = countOccurrences(text, old);
      if (count === 0) {
        return fail({
          code: "no_match",
          message: `edits[${i}].old: not found in the file (no edit was applied)`,
        });
      }
      if (count > 1 && !edit.replaceAll) {
        return fail({
          code: "ambiguous_match",
          message: `edits[${i}].old: matches ${count} times; add surrounding text or set replaceAll (no edit was applied)`,
        });
      }
      // Slicing, not String.replace: a `$&` in the new text must stay literal.
      if (edit.replaceAll) text = text.split(old).join(next);
      else {
        const at = text.indexOf(old);
        text = text.slice(0, at) + next + text.slice(at + old.length);
      }
      replacements += count;
    }
    try {
      // The handle that was read and checked, so the edit lands in that same file.
      if (signal.aborted) return fsError({ code: "ABORT_ERR" });
      // Not cancellable once truncated, so the file is never left half-edited.
      await file.handle.truncate(0);
      await file.handle.writeFile(text);
    } catch (e) {
      return fsError(e);
    }
    return {
      status: "ok",
      output: `applied ${args.edits.length} edit(s), ${replacements} replacement(s)`,
    };
  }

  node.registerTool(filesList, async (args, call) => {
    const r = await resolve(args.path, call);
    if (!r.ok) return fail(r.error);
    let entries: import("node:fs").Dirent[];
    try {
      await beforeOpen(r.path);
      entries = await readdir(r.path, { withFileTypes: true });
    } catch (e) {
      return fsError(e);
    }
    // No handle to re-check for a directory: re-resolve it instead, so a symlink swapped
    // in while it was read is refused (SB-03).
    if (await moved(r)) return fail(pathChanged);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const lines: string[] = [];
    for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
      if (call.signal.aborted) break;
      if (entry.isDirectory()) lines.push(`${entry.name}/`);
      else if (entry.isSymbolicLink()) lines.push(`${entry.name}@`);
      else {
        let size = "";
        try {
          size = `  ${(await lstat(path.join(r.path, entry.name))).size}`;
        } catch {
          // Gone or unreadable since readdir: list the name without a size.
        }
        lines.push(`${entry.name}${size}`);
      }
    }
    const fit = fitLines(lines, OUTPUT_BUDGET);
    let output = lines.slice(0, fit).join("\n");
    if (entries.length === 0) output = "(empty directory)";
    else if (fit < entries.length) {
      output += `\n[${fit} of ${entries.length} entries shown; narrow it with files_glob]`;
    }
    return { status: "ok", output, truncated: fit < entries.length };
  });

  node.registerTool(filesGlob, async (args, call) => {
    const r = await resolve(args.path ?? "~", call);
    if (!r.ok) return fail(r.error);
    const patternErr = globPatternRefusal(
      args.pattern,
      r.ctx.platform,
      r.confinement !== undefined,
    );
    if (patternErr) return fail(patternErr);
    let glob: InstanceType<typeof Bun.Glob>;
    try {
      glob = new Bun.Glob(args.pattern);
    } catch {
      return fail({
        code: "invalid_pattern",
        message: "pattern: not a valid glob",
      });
    }
    const limit = args.limit ?? DEFAULT_GLOB_LIMIT;
    const found: string[] = [];
    let more = false;
    try {
      const info = await stat(r.path);
      if (!info.isDirectory()) {
        return fail({
          code: "not_a_directory",
          message: "path: not a directory",
        });
      }
      for await (const rel of glob.scan({
        cwd: r.path,
        onlyFiles: true,
        followSymlinks: false,
      })) {
        if (call.signal.aborted) break;
        const real = await realTarget(path.join(r.path, rel), r.ctx);
        if (!inside(real, r.real, r.ctx) || r.check(real, false) !== null) {
          continue;
        }
        if (found.length >= limit) {
          more = true;
          break;
        }
        found.push(rel.replaceAll("\\", "/"));
      }
    } catch (e) {
      // One unreadable directory ends Bun's scan. What was found before it is still the
      // answer, marked incomplete, rather than nothing at all.
      if (found.length === 0) return fsError(e);
      more = true;
    }
    if (await moved(r)) return fail(pathChanged);
    found.sort();
    const fit = fitLines(found, OUTPUT_BUDGET);
    let output = found.slice(0, fit).join("\n");
    if (found.length === 0) output = "no files match";
    else if (more || fit < found.length) {
      output += `\n[stopped at ${fit} paths; narrow the pattern or raise limit]`;
    }
    return { status: "ok", output, truncated: more || fit < found.length };
  });

  node.registerTool(filesGrep, async (args, call) => {
    const r = await resolve(args.path ?? "~", call);
    if (!r.ok) return fail(r.error);
    if (args.glob !== undefined) {
      const globErr = globPatternRefusal(
        args.glob,
        r.ctx.platform,
        r.confinement !== undefined,
      );
      if (globErr) return fail(globErr);
    }
    let isFile: boolean;
    try {
      isFile = (await stat(r.path)).isFile();
    } catch (e) {
      return fsError(e);
    }
    const job: GrepJob = {
      root: r.path,
      rootIsFile: isFile,
      glob: args.glob,
      pattern: args.pattern,
      regex: args.regex ?? false,
      ignoreCase: args.ignoreCase ?? false,
      limit: args.limit ?? DEFAULT_GREP_LIMIT,
      ctx: r.ctx,
      protectedReal: await prot(),
      allowedReal: await allow(),
      ...(r.confinement ? { confinement: r.confinement } : {}),
    };
    return grepInWorker(job, call, grepTimeoutMs);
  });

  node.registerTool(filesStat, async (args, call) => {
    const resolved = await resolve(args.path, call);
    if (!resolved.ok) return fail(resolved.error);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(resolved.path);
    } catch (e) {
      const out = fsError(e);
      if (out.error?.code === "not_found") {
        return { status: "ok", output: JSON.stringify({ exists: false }) };
      }
      return out;
    }
    const type = info.isFile()
      ? "file"
      : info.isDirectory()
        ? "directory"
        : info.isSymbolicLink()
          ? "symlink"
          : "other";
    const report: Record<string, unknown> = {
      exists: true,
      path: resolved.path,
      type,
      size: info.size,
      modified: info.mtime.toISOString(),
    };
    if (resolved.ctx.platform !== "win32") {
      report.mode = (info.mode & 0o7777).toString(8).padStart(4, "0");
    }
    if (type === "symlink") {
      try {
        report.target = await readlink(resolved.path);
      } catch {
        // Unreadable link: report it without a target.
      }
    }
    return { status: "ok", output: JSON.stringify(report) };
  });
}

/** Runs one search in a fresh worker, stopping it on cancel or after `timeoutMs`. */
function grepInWorker(
  job: GrepJob,
  call: ToolContext,
  timeoutMs: number,
): Promise<Output> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    let settled = false;
    let worker: Worker;
    try {
      // Only a `.js` bundle (such as `/app/boky-node.js` in the container) loads sibling
      // `./grep-worker.js`; source `.ts` and `bun build --compile` binaries load `./grep-worker.ts`.
      worker = new Worker(
        new URL(
          import.meta.url.endsWith(".js")
            ? "./grep-worker.js"
            : "./grep-worker.ts",
          import.meta.url,
        ).href,
      );
    } catch {
      resolve(
        fail({
          code: "grep_unavailable",
          message: "the search worker could not start",
        }),
      );
      return;
    }
    const finish = (out: Output) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      call.signal.removeEventListener("abort", onAbort);
      worker.terminate();
      resolve(out);
    };
    const partial = () =>
      lines.slice(0, fitLines(lines, OUTPUT_BUDGET)).join("\n");
    const timer = setTimeout(
      () =>
        finish({
          status: "error",
          output: partial(),
          truncated: true,
          error: {
            code: "search_timeout",
            message: `the search ran past ${timeoutMs} ms and was stopped (a regex that backtracks, or too many files)`,
          },
        }),
      timeoutMs,
    );
    const onAbort = () => finish({ status: "cancelled", output: partial() });
    call.signal.addEventListener("abort", onAbort, { once: true });
    worker.onerror = () =>
      finish(
        fail({ code: "grep_unavailable", message: "the search worker failed" }),
      );
    worker.onmessage = (event: MessageEvent<GrepMessage>) => {
      const m = event.data;
      if (m.type === "match") lines.push(m.line);
      else if (m.type === "error")
        finish(fail({ code: m.code, message: m.message }));
      else {
        const fit = fitLines(lines, OUTPUT_BUDGET);
        let output = lines.slice(0, fit).join("\n");
        const skipped = m.filesSkipped > 0 ? `, ${m.filesSkipped} skipped` : "";
        if (lines.length === 0) {
          output = `no matches (${m.filesSearched} files searched${skipped})`;
        } else {
          output += `\n[${fit} matching lines in ${m.filesSearched} files searched${skipped}${m.truncated || fit < lines.length ? "; stopped at the limit" : ""}]`;
        }
        finish({
          status: "ok",
          output,
          truncated: m.truncated || fit < lines.length,
        });
      }
    };
    if (call.signal.aborted) onAbort();
    else worker.postMessage(job);
  });
}
