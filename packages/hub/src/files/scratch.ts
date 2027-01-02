/**
 * Hardened isolated scratch-folder helpers for Hub-side downloads and uploads.
 *
 * Every write and read is strictly confined to the bot's own Hub scratch workspace
 * (`botWorkspace(dataDir, bot.id)`), owned by the bot's owner (`bot.userId === userId`).
 * Path traversal, absolute paths, hidden dotfiles, symlinks in any path component,
 * and oversized payloads all fail closed.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Bot, UserId } from "@bokybot/protocol";

export const MAX_SCRATCH_PATH_LENGTH = 256;
export const MAX_SCRATCH_DEPTH = 8;
export const DEFAULT_MAX_SCRATCH_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_SCRATCH_UPLOAD_BYTES = 10 * 1024 * 1024;

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars is the point
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export type ScratchPathResult =
  | { ok: true; relPath: string; segments: string[] }
  | {
      ok: false;
      code: "invalid_path" | "path_outside_sandbox";
      message: string;
    };

export type ScratchWriteResult =
  | { ok: true; relPath: string; size: number }
  | {
      ok: false;
      code:
        | "invalid_path"
        | "path_outside_sandbox"
        | "response_too_large"
        | "scratch_write_failed";
      message: string;
    };

export type ScratchReadResult =
  | { ok: true; relPath: string; bytes: Uint8Array<ArrayBuffer> }
  | {
      ok: false;
      code:
        | "invalid_path"
        | "path_outside_sandbox"
        | "not_found"
        | "file_too_large"
        | "scratch_read_failed";
      message: string;
    };

/**
 * Returns the bot's isolated Hub scratch directory ONLY for the bot's own owner.
 * Never exposes an owner's bot workspace to another user on a shared bot.
 */
export function ownerScratchDir(
  workspace: ((botId: Bot["id"]) => string) | undefined,
  ctx: { userId: UserId; bot: Pick<Bot, "id" | "userId"> },
): string | null {
  if (!workspace || ctx.bot.userId !== ctx.userId) return null;
  return workspace(ctx.bot.id);
}

function insideRoot(target: string, root: string): boolean {
  const diff = relative(root, target);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
}

/**
 * Validates a relative path destined for a bot's isolated scratch workspace.
 * Fails closed on absolute paths, backslashes, `..`, dotfiles, NUL/control chars,
 * and overly deep or malformed segments.
 */
export function validateScratchPath(raw: string): ScratchPathResult {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_SCRATCH_PATH_LENGTH
  ) {
    return {
      ok: false,
      code: "invalid_path",
      message: "path must be a non-empty relative path (max 256 chars)",
    };
  }
  if (CONTROL_RE.test(raw) || raw.includes("\\")) {
    return {
      ok: false,
      code: "invalid_path",
      message: "path contains disallowed characters",
    };
  }
  if (raw.startsWith("/") || raw.startsWith("~") || /^[A-Za-z]:/.test(raw)) {
    return {
      ok: false,
      code: "path_outside_sandbox",
      message: "path must be relative to the bot's scratch folder",
    };
  }
  const segments = raw.split("/");
  if (segments.length > MAX_SCRATCH_DEPTH) {
    return {
      ok: false,
      code: "invalid_path",
      message: `path depth exceeds limit (${MAX_SCRATCH_DEPTH})`,
    };
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "path cannot contain empty, '.' or '..' segments",
      };
    }
    if (
      !SEGMENT_RE.test(segment) ||
      segment.endsWith(".") ||
      segment.endsWith(" ")
    ) {
      return {
        ok: false,
        code: "invalid_path",
        message:
          "each path segment must start with a letter or digit and use only safe filename characters",
      };
    }
  }
  return { ok: true, relPath: segments.join("/"), segments };
}

/**
 * Ensures every parent directory component under `rootReal` exists as a real
 * non-symlink directory confined within `rootReal`.
 */
async function ensureConfinedParent(
  rootReal: string,
  dirSegments: readonly string[],
  createMissing: boolean,
): Promise<
  | { ok: true; dirPath: string }
  | { ok: false; code: "path_outside_sandbox" | "not_found"; message: string }
> {
  let current = rootReal;
  for (const segment of dirSegments) {
    const next = join(current, segment);
    let statResult: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      statResult = await lstat(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return {
          ok: false,
          code: "path_outside_sandbox",
          message: "could not inspect scratch subdirectory",
        };
      }
    }
    if (statResult === null) {
      if (!createMissing) {
        return {
          ok: false,
          code: "not_found",
          message: "file not found in scratch folder",
        };
      }
      await mkdir(next, { mode: 0o700 });
    } else if (statResult.isSymbolicLink() || !statResult.isDirectory()) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch path cannot traverse a symlink or non-directory",
      };
    }
    const nextReal = await realpath(next);
    if (!insideRoot(nextReal, rootReal)) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch subdirectory escapes the bot's scratch folder",
      };
    }
    current = nextReal;
  }
  return { ok: true, dirPath: current };
}

/**
 * Atomically writes `bytes` into `relPath` strictly inside `rootDir`.
 * Refuses symlinks at every path component and on the target itself, enforces
 * `maxBytes`, writes via an exclusive temp file (`O_NOFOLLOW`), and renames atomically.
 */
export async function writeScratchFileAtomic(params: {
  rootDir: string;
  relPath: string;
  bytes: Uint8Array;
  maxBytes: number;
}): Promise<ScratchWriteResult> {
  const checked = validateScratchPath(params.relPath);
  if (!checked.ok) return checked;
  if (params.bytes.byteLength > params.maxBytes) {
    return {
      ok: false,
      code: "response_too_large",
      message: `file exceeds the ${params.maxBytes}-byte scratch limit`,
    };
  }

  let rootReal: string;
  try {
    await mkdir(params.rootDir, { recursive: true, mode: 0o700 });
    rootReal = await realpath(params.rootDir);
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "could not prepare the bot's scratch folder",
    };
  }

  const parentSegments = checked.segments.slice(0, -1);
  const fileName = checked.segments[checked.segments.length - 1] ?? "";
  let parentDir: string;
  try {
    const parent = await ensureConfinedParent(rootReal, parentSegments, true);
    if (!parent.ok) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: parent.message,
      };
    }
    parentDir = parent.dirPath;
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "could not create scratch subdirectory",
    };
  }

  const targetPath = join(parentDir, fileName);
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "cannot overwrite a symlink or directory in scratch",
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        code: "scratch_write_failed",
        message: "could not inspect target path in scratch",
      };
    }
  }

  const tmpPath = join(parentDir, `.tmp-${randomUUID()}`);
  let createdTmp = false;
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW;
    const handle = await open(tmpPath, flags, 0o600);
    createdTmp = true;
    try {
      let offset = 0;
      while (offset < params.bytes.byteLength) {
        const { bytesWritten } = await handle.write(
          params.bytes,
          offset,
          params.bytes.byteLength - offset,
        );
        if (bytesWritten <= 0) {
          throw new Error("short write");
        }
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    // Re-check parent confinement and target non-symlink right before atomic rename.
    const verifiedParent = await realpath(parentDir);
    if (!insideRoot(verifiedParent, rootReal)) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch parent escaped confinement before commit",
      };
    }
    const targetAfter = await lstat(targetPath).catch((err) =>
      (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined,
    );
    if (
      targetAfter === undefined ||
      (targetAfter !== null &&
        (targetAfter.isSymbolicLink() || targetAfter.isDirectory()))
    ) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "target path cannot be replaced safely",
      };
    }

    await rename(tmpPath, targetPath);
    createdTmp = false;
    return {
      ok: true,
      relPath: checked.relPath,
      size: params.bytes.byteLength,
    };
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "failed to write file to scratch folder",
    };
  } finally {
    if (createdTmp) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}

/**
 * Reads a bounded regular file strictly inside `rootDir` (used for multipart uploads).
 * Refuses symlinks (`O_NOFOLLOW`), non-regular files, and files exceeding `maxBytes`.
 */
export async function readScratchFileBounded(params: {
  rootDir: string;
  relPath: string;
  maxBytes: number;
}): Promise<ScratchReadResult> {
  const checked = validateScratchPath(params.relPath);
  if (!checked.ok) return checked;

  let rootReal: string;
  try {
    rootReal = await realpath(params.rootDir);
  } catch {
    return {
      ok: false,
      code: "not_found",
      message: "scratch folder does not exist yet",
    };
  }

  const parentSegments = checked.segments.slice(0, -1);
  const fileName = checked.segments[checked.segments.length - 1] ?? "";
  let parentDir: string;
  try {
    const parent = await ensureConfinedParent(rootReal, parentSegments, false);
    if (!parent.ok) return parent;
    parentDir = parent.dirPath;
  } catch {
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "could not access scratch subdirectory",
    };
  }

  const targetPath = join(parentDir, fileName);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        ok: false,
        code: "not_found",
        message: "file not found in scratch folder",
      };
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch file cannot be a symlink",
      };
    }
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "could not open scratch file",
    };
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return {
        ok: false,
        code: "invalid_path",
        message: "scratch path is not a regular file",
      };
    }
    const openedPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() =>
      realpath(targetPath),
    );
    if (!insideRoot(openedPath, rootReal)) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "opened scratch file escaped confinement",
      };
    }
    if (info.size > params.maxBytes) {
      return {
        ok: false,
        code: "file_too_large",
        message: `scratch file exceeds the ${params.maxBytes}-byte limit`,
      };
    }
    const buffer = new Uint8Array(new ArrayBuffer(info.size));
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        info.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const exact =
      offset === info.size
        ? buffer
        : new Uint8Array(buffer.buffer.slice(0, offset));
    return {
      ok: true,
      relPath: checked.segments.join(sep === "/" ? "/" : "/"),
      bytes: exact,
    };
  } catch {
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "failed to read scratch file",
    };
  } finally {
    await handle.close();
  }
}

export type ScratchReadStreamResult =
  | {
      ok: true;
      relPath: string;
      name: string;
      size: number;
      stream: ReadableStream<Uint8Array>;
    }
  | {
      ok: false;
      code:
        | "invalid_path"
        | "path_outside_sandbox"
        | "not_found"
        | "file_too_large"
        | "scratch_read_failed";
      message: string;
    };

export type ScratchWriteStreamResult =
  | { ok: true; relPath: string; absPath: string; size: number }
  | {
      ok: false;
      code:
        | "invalid_path"
        | "path_outside_sandbox"
        | "response_too_large"
        | "scratch_write_failed";
      message: string;
    };

const STREAM_CHUNK = 256 * 1024;

/**
 * Streams a binary payload safely into a regular file strictly inside `rootDir`
 * with bounded size enforcement, `O_NOFOLLOW`, confined parent directories, and atomic rename.
 */
export async function writeScratchStream(params: {
  rootDir: string;
  relPath: string;
  source: ReadableStream<Uint8Array>;
  maxBytes: number;
  signal?: AbortSignal | undefined;
}): Promise<ScratchWriteStreamResult> {
  const checked = validateScratchPath(params.relPath);
  if (!checked.ok) return checked;

  let rootReal: string;
  try {
    await mkdir(params.rootDir, { recursive: true, mode: 0o700 });
    rootReal = await realpath(params.rootDir);
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "could not prepare bot scratch folder",
    };
  }

  const parentSegments = checked.segments.slice(0, -1);
  const fileName = checked.segments[checked.segments.length - 1] ?? "";
  let parentDir: string;
  try {
    const parent = await ensureConfinedParent(rootReal, parentSegments, true);
    if (!parent.ok) {
      return {
        ok: false,
        code:
          parent.code === "not_found" ? "scratch_write_failed" : parent.code,
        message: parent.message,
      };
    }
    parentDir = parent.dirPath;
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "could not create scratch subdirectory",
    };
  }

  const targetPath = join(parentDir, fileName);
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "cannot overwrite a symlink or directory in scratch",
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        code: "scratch_write_failed",
        message: "could not inspect target path in scratch",
      };
    }
  }

  const tmpPath = join(parentDir, `.tmp-${randomUUID()}`);
  let createdTmp = false;
  let total = 0;
  const reader = params.source.getReader();
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW;
    const handle = await open(tmpPath, flags, 0o600);
    createdTmp = true;
    try {
      for (;;) {
        if (params.signal?.aborted) {
          return {
            ok: false,
            code: "scratch_write_failed",
            message: "transfer cancelled",
          };
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (total + value.byteLength > params.maxBytes) {
          return {
            ok: false,
            code: "response_too_large",
            message: `file exceeds the ${params.maxBytes}-byte limit`,
          };
        }
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(
            value,
            offset,
            value.byteLength - offset,
          );
          if (bytesWritten <= 0) {
            throw new Error("short write");
          }
          offset += bytesWritten;
        }
        total += value.byteLength;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    const verifiedParent = await realpath(parentDir);
    if (!insideRoot(verifiedParent, rootReal)) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch parent escaped confinement before commit",
      };
    }
    const targetAfter = await lstat(targetPath).catch((err) =>
      (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined,
    );
    if (
      targetAfter === undefined ||
      (targetAfter !== null &&
        (targetAfter.isSymbolicLink() || targetAfter.isDirectory()))
    ) {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "target path cannot be replaced safely",
      };
    }

    await rename(tmpPath, targetPath);
    createdTmp = false;
    return {
      ok: true,
      relPath: checked.relPath,
      absPath: targetPath,
      size: total,
    };
  } catch {
    return {
      ok: false,
      code: "scratch_write_failed",
      message: "failed to write file to scratch folder",
    };
  } finally {
    reader.releaseLock();
    if (createdTmp) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}

/**
 * Opens a bounded regular file strictly inside `rootDir` as a `ReadableStream`.
 * Refuses symlinks (`O_NOFOLLOW`), non-regular files, and files exceeding `maxBytes`.
 */
export async function openScratchReadStream(params: {
  rootDir: string;
  relPath: string;
  maxBytes: number;
}): Promise<ScratchReadStreamResult> {
  const checked = validateScratchPath(params.relPath);
  if (!checked.ok) return checked;

  let rootReal: string;
  try {
    rootReal = await realpath(params.rootDir);
  } catch {
    return {
      ok: false,
      code: "not_found",
      message: "scratch folder does not exist yet",
    };
  }

  const parentSegments = checked.segments.slice(0, -1);
  const fileName = checked.segments[checked.segments.length - 1] ?? "";
  let parentDir: string;
  try {
    const parent = await ensureConfinedParent(rootReal, parentSegments, false);
    if (!parent.ok) return parent;
    parentDir = parent.dirPath;
  } catch {
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "could not access scratch subdirectory",
    };
  }

  const targetPath = join(parentDir, fileName);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        ok: false,
        code: "not_found",
        message: "file not found in scratch folder",
      };
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "scratch file cannot be a symlink",
      };
    }
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "could not open scratch file",
    };
  }

  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => {});
  };

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      await closeOnce();
      return {
        ok: false,
        code: "invalid_path",
        message: "scratch path is not a regular file",
      };
    }
    const openedPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() =>
      realpath(targetPath),
    );
    if (!insideRoot(openedPath, rootReal)) {
      await closeOnce();
      return {
        ok: false,
        code: "path_outside_sandbox",
        message: "opened scratch file escaped confinement",
      };
    }
    if (info.size > params.maxBytes) {
      await closeOnce();
      return {
        ok: false,
        code: "file_too_large",
        message: `scratch file exceeds the ${params.maxBytes}-byte limit`,
      };
    }
    let position = 0;
    const limit = info.size;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (position >= limit) {
          await closeOnce();
          controller.close();
          return;
        }
        try {
          const toRead = Math.min(STREAM_CHUNK, limit - position);
          const buffer = new Uint8Array(toRead);
          const { bytesRead } = await handle.read(buffer, 0, toRead, position);
          if (bytesRead === 0) {
            await closeOnce();
            controller.close();
            return;
          }
          position += bytesRead;
          controller.enqueue(buffer.subarray(0, bytesRead));
          if (position >= limit) {
            await closeOnce();
            controller.close();
          }
        } catch (err) {
          await closeOnce();
          controller.error(err);
        }
      },
      async cancel() {
        await closeOnce();
      },
    });
    return {
      ok: true,
      relPath: checked.relPath,
      name: fileName,
      size: info.size,
      stream,
    };
  } catch {
    await closeOnce();
    return {
      ok: false,
      code: "scratch_read_failed",
      message: "failed to read scratch file",
    };
  }
}
