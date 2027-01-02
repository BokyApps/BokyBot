/**
 * Signed Hub→Node binary-safe chunked file transfer handlers (`file.readChunk` and `file.writeChunk`).
 *
 * Security invariants:
 * - Enforces `maxSandboxMode` ceiling fail-closed (never allows host reads/writes when capped to `sandboxed`).
 * - When `sandbox` is provided (`scoped` or `sandboxed`), enforces strict confinement via `confinementFor`
 *   and `confinedError` (blocking outside-root paths, prefix collisions, and writes to read-only roots).
 * - Always enforces `protectedError` (`.ssh`, `.gnupg`, `.aws`, node keys/config, `/proc`), rejects symlinks
 *   (`O_NOFOLLOW` + parent component `lstat`), non-regular files, and concurrent swaps (`verifyOpened`).
 * - Enforces `MAX_FILE_TRANSFER_BYTES` and strict sequential `offset === info.size` appends on writes.
 */
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  ErrorCode,
  type FileReadChunkParams,
  type FileReadChunkResult,
  type FileWriteChunkParams,
  type FileWriteChunkResult,
  MAX_FILE_TRANSFER_BYTES,
  RpcError,
  SANDBOX_FILE_CHUNK_BYTES,
  type SandboxMode,
  sandboxProtectedRefusal,
} from "@bokybot/protocol";
import {
  type Confinement,
  confinedError,
  confinementFor,
  inside,
  isAbsoluteToolPath,
  normalizeSandboxWorkPath,
  type PathContext,
  protectedError,
  realTarget,
  resolveToolPath,
  verifyOpened,
} from "./paths.ts";

export interface FileTransferHandlersOptions {
  home?: string;
  platform?: NodeJS.Platform;
  protectedPaths?: readonly string[];
  allowedSubpaths?: readonly string[];
  maxSandboxMode?: SandboxMode | undefined;
}

export interface FileTransferHandlers {
  readChunk(
    params: Pick<FileReadChunkParams, "path" | "offset" | "length" | "sandbox">,
  ): Promise<FileReadChunkResult>;
  writeChunk(
    params: Pick<FileWriteChunkParams, "path" | "offset" | "data" | "sandbox">,
  ): Promise<FileWriteChunkResult>;
}

const resolveAll = (list: readonly string[]): string[] =>
  list.map((entry) => {
    try {
      return realpathSync(entry);
    } catch {
      return entry;
    }
  });

/**
 * Ensures every missing parent directory under `targetDir` exists without traversing
 * or creating through any symlink, and verifies every created/visited directory passes `check`.
 */
export async function ensureSafeParentDir(
  targetDir: string,
  p: typeof path.posix,
  check: (realDir: string) => string | null,
): Promise<string> {
  const missing: string[] = [];
  let cursor = targetDir;
  for (;;) {
    const st = await lstat(cursor).catch(() => null);
    if (st !== null) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "destination parent cannot be a symlink or non-directory",
        );
      }
      break;
    }
    const parent = p.dirname(cursor);
    if (parent === cursor) {
      throw new RpcError(ErrorCode.Forbidden, "invalid destination parent");
    }
    missing.push(p.basename(cursor));
    cursor = parent;
  }

  let currentReal = await realpath(cursor).catch(() => null);
  if (!currentReal) {
    throw new RpcError(ErrorCode.Forbidden, "destination parent unreadable");
  }
  const baseErr = check(currentReal);
  if (baseErr !== null) {
    throw new RpcError(ErrorCode.Forbidden, baseErr);
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    const seg = missing[i];
    if (!seg || seg === "." || seg === "..") {
      throw new RpcError(ErrorCode.Forbidden, "invalid destination segment");
    }
    const next = p.join(currentReal, seg);
    const existing = await lstat(next).catch(() => null);
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "destination parent cannot be a symlink or non-directory",
        );
      }
    } else {
      await mkdir(next, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") {
          throw new RpcError(
            ErrorCode.Forbidden,
            "could not create destination directory",
          );
        }
      });
      const created = await lstat(next).catch(() => null);
      if (!created || created.isSymbolicLink() || !created.isDirectory()) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "destination parent cannot be a symlink or non-directory",
        );
      }
    }
    const nextReal = await realpath(next).catch(() => null);
    if (!nextReal) {
      throw new RpcError(ErrorCode.Forbidden, "destination parent unreadable");
    }
    const segErr = check(nextReal);
    if (segErr !== null) {
      throw new RpcError(ErrorCode.Forbidden, segErr);
    }
    currentReal = nextReal;
  }
  return currentReal;
}

export function createFileTransferHandlers(
  options: FileTransferHandlersOptions = {},
): FileTransferHandlers {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const protectedPaths = options.protectedPaths ?? [];
  const allowedSubpaths = options.allowedSubpaths ?? [];
  const maxSandboxMode = options.maxSandboxMode;
  const p = platform === "win32" ? path.win32 : path.posix;

  const baseCtx: PathContext = {
    home,
    platform,
    pid: process.pid,
    protectedPaths,
    allowedSubpaths,
  };

  const resolveScope = async (
    sandbox: FileReadChunkParams["sandbox"],
  ): Promise<{
    ctx: PathContext;
    confinement: Confinement | null;
    protectedReal: string[];
    allowedReal: string[];
  }> => {
    const protectedReal = resolveAll(protectedPaths);
    const allowedReal = resolveAll(allowedSubpaths);

    if (maxSandboxMode === "sandboxed" && sandbox === undefined) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "this device requires sandbox confinement for file transfers",
      );
    }
    if (maxSandboxMode === "scoped" && sandbox === undefined) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "this device requires folder confinement for file transfers",
      );
    }
    if (!sandbox) {
      return { ctx: baseCtx, confinement: null, protectedReal, allowedReal };
    }
    const effectiveSandbox =
      maxSandboxMode === "sandboxed" || sandbox.isolated === true
        ? { ...sandbox, roots: [] }
        : sandbox;
    const confined = await confinementFor(
      effectiveSandbox,
      baseCtx,
      protectedReal,
    );
    if ("code" in confined) {
      throw new RpcError(ErrorCode.Forbidden, confined.message);
    }
    const ctx: PathContext =
      confined.strictRoots === true
        ? baseCtx
        : {
            ...baseCtx,
            home: confined.roots[0]?.path ?? baseCtx.home,
          };
    return { ctx, confinement: confined, protectedReal, allowedReal };
  };

  const sensitiveRefusal = (targetReal: string): string | null =>
    sandboxProtectedRefusal(targetReal, { home });

  return {
    async readChunk(params) {
      const { ctx, confinement, protectedReal, allowedReal } =
        await resolveScope(params.sandbox);
      if (
        confinement?.strictRoots === true &&
        !isAbsoluteToolPath(params.path, platform)
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "path: outside the shared folders",
        );
      }
      const rawPath =
        confinement && confinement.strictRoots !== true
          ? normalizeSandboxWorkPath(params.path)
          : params.path;
      const resolved = resolveToolPath(rawPath, ctx);
      if (!resolved.ok) {
        throw new RpcError(ErrorCode.Forbidden, resolved.error.message);
      }
      const infoLink = await lstat(resolved.path).catch(() => null);
      if (!infoLink) {
        throw new RpcError(ErrorCode.NotFound, "file not found");
      }
      if (infoLink.isSymbolicLink()) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "symbolic links cannot be copied",
        );
      }
      const real = await realpath(resolved.path).catch(() => null);
      if (!real) {
        throw new RpcError(ErrorCode.NotFound, "file not found");
      }
      const prot = protectedError(real, ctx, protectedReal, allowedReal);
      if (prot !== null) {
        throw new RpcError(ErrorCode.Forbidden, prot.message);
      }
      const sensitive = sensitiveRefusal(real);
      if (sensitive !== null) {
        throw new RpcError(ErrorCode.Forbidden, sensitive);
      }
      if (confinement) {
        const confErr = confinedError(real, confinement, ctx, false);
        if (confErr !== null) {
          throw new RpcError(ErrorCode.Forbidden, confErr.message);
        }
      }
      const length = Math.min(params.length, SANDBOX_FILE_CHUNK_BYTES);
      const handle = await open(
        resolved.path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      ).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          throw new RpcError(ErrorCode.NotFound, "file not found");
        }
        if (err.code === "ELOOP") {
          throw new RpcError(
            ErrorCode.Forbidden,
            "symbolic links cannot be copied",
          );
        }
        throw new RpcError(ErrorCode.Forbidden, "file not readable");
      });
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new RpcError(ErrorCode.Forbidden, "not a regular file");
        }
        const verifyErr = await verifyOpened(
          handle,
          resolved.path,
          (opened) => {
            const pErr = protectedError(
              opened,
              ctx,
              protectedReal,
              allowedReal,
            );
            if (pErr !== null) return pErr;
            const sErr = sensitiveRefusal(opened);
            if (sErr !== null) {
              return { code: "path_protected", message: sErr };
            }
            if (confinement) {
              return confinedError(opened, confinement, ctx, false);
            }
            return null;
          },
        );
        if (verifyErr !== null) {
          throw new RpcError(ErrorCode.Forbidden, verifyErr.message);
        }
        const name = p.basename(real) || "file";
        if (params.offset >= info.size) {
          return { data: "", size: info.size, eof: true, name };
        }
        const toRead = Math.min(length, info.size - params.offset);
        const buf = new Uint8Array(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, params.offset);
        const slice = buf.subarray(0, bytesRead);
        return {
          data: Buffer.from(slice).toString("base64"),
          size: info.size,
          eof: params.offset + bytesRead >= info.size,
          name,
        };
      } finally {
        await handle.close();
      }
    },

    async writeChunk(params) {
      const { ctx, confinement, protectedReal, allowedReal } =
        await resolveScope(params.sandbox);
      if (
        confinement?.strictRoots === true &&
        !isAbsoluteToolPath(params.path, platform)
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "path: outside the shared folders",
        );
      }
      const rawPath =
        confinement && confinement.strictRoots !== true
          ? normalizeSandboxWorkPath(params.path)
          : params.path;
      const resolved = resolveToolPath(rawPath, ctx);
      if (!resolved.ok) {
        throw new RpcError(ErrorCode.Forbidden, resolved.error.message);
      }
      const bytes = Buffer.from(params.data, "base64");
      if (bytes.byteLength > SANDBOX_FILE_CHUNK_BYTES) {
        throw new RpcError(ErrorCode.InvalidParams, "chunk exceeds size limit");
      }
      if (params.offset + bytes.byteLength > MAX_FILE_TRANSFER_BYTES) {
        throw new RpcError(
          ErrorCode.Forbidden,
          `file exceeds the ${MAX_FILE_TRANSFER_BYTES}-byte transfer limit`,
        );
      }
      const targetRealEstimate = await realTarget(resolved.path, ctx);
      const protEst = protectedError(
        targetRealEstimate,
        ctx,
        protectedReal,
        allowedReal,
      );
      if (protEst !== null) {
        throw new RpcError(ErrorCode.Forbidden, protEst.message);
      }
      const sensitiveEst = sensitiveRefusal(targetRealEstimate);
      if (sensitiveEst !== null) {
        throw new RpcError(ErrorCode.Forbidden, sensitiveEst);
      }
      if (confinement) {
        const confEst = confinedError(
          targetRealEstimate,
          confinement,
          ctx,
          true,
        );
        if (confEst !== null) {
          throw new RpcError(ErrorCode.Forbidden, confEst.message);
        }
      }

      const parentDir = p.dirname(resolved.path);
      const fileName = p.basename(resolved.path);
      if (!fileName || fileName === "." || fileName === "..") {
        throw new RpcError(ErrorCode.InvalidParams, "invalid destination file");
      }

      const safeParent = await ensureSafeParentDir(parentDir, p, (dirReal) => {
        const pErr = protectedError(dirReal, ctx, protectedReal, allowedReal);
        if (pErr !== null) return pErr.message;
        const sErr = sensitiveRefusal(dirReal);
        if (sErr !== null) return sErr;
        if (confinement) {
          const cErr = confinedError(dirReal, confinement, ctx, true);
          if (cErr !== null) return cErr.message;
        }
        return null;
      });
      const finalPath = p.join(safeParent, fileName);
      const existing = await lstat(finalPath).catch(() => null);
      if (
        existing !== null &&
        (existing.isSymbolicLink() || !existing.isFile())
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "destination cannot be a symlink or directory",
        );
      }

      const flags =
        params.offset === 0
          ? constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_TRUNC |
            (constants.O_NOFOLLOW ?? 0)
          : constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);

      const handle = await open(finalPath, flags, 0o600).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ELOOP") {
            throw new RpcError(
              ErrorCode.Forbidden,
              "destination cannot be a symlink",
            );
          }
          if (err.code === "ENOENT") {
            throw new RpcError(
              ErrorCode.NotFound,
              "destination file does not exist for continuation chunk",
            );
          }
          throw new RpcError(
            ErrorCode.Forbidden,
            "destination file is not writable",
          );
        },
      );
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new RpcError(ErrorCode.Forbidden, "not a regular file");
        }
        const verifyErr = await verifyOpened(handle, finalPath, (opened) => {
          if (!inside(opened, safeParent, ctx)) {
            return {
              code: "path_outside_sandbox",
              message: "destination escaped parent directory",
            };
          }
          const pErr = protectedError(opened, ctx, protectedReal, allowedReal);
          if (pErr !== null) return pErr;
          const sErr = sensitiveRefusal(opened);
          if (sErr !== null) {
            return { code: "path_protected", message: sErr };
          }
          if (confinement) {
            return confinedError(opened, confinement, ctx, true);
          }
          return null;
        });
        if (verifyErr !== null) {
          throw new RpcError(ErrorCode.Forbidden, verifyErr.message);
        }
        if (params.offset > 0 && info.size !== params.offset) {
          throw new RpcError(
            ErrorCode.InvalidParams,
            "chunk offset does not match current file size",
          );
        }
        if (bytes.byteLength > 0) {
          await handle.write(bytes, 0, bytes.byteLength, params.offset);
        }
        return {
          path: finalPath,
          written: bytes.byteLength,
          size: params.offset + bytes.byteLength,
        };
      } finally {
        await handle.close();
      }
    },
  };
}
