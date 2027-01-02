/**
 * Signed Hub→Node scratch file bridge (`sandbox.stat` and `sandbox.readChunk`).
 *
 * Strictly confined to the calling `(userId, botId)`'s own scratch folder (`confinement.roots[0]`),
 * ignoring `sandbox.roots` completely so host folders can never be exposed through this bridge.
 * Every file is opened with `O_RDONLY | O_NOFOLLOW` and verified with `realpath` + `fstat`
 * before reading so symlink swaps and escapes are refused fail-closed.
 */
import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  ErrorCode,
  MAX_FILE_TRANSFER_BYTES,
  MAX_SANDBOX_STAT_FILES,
  RpcError,
  SANDBOX_FILE_CHUNK_BYTES,
  type SandboxReadChunkParams,
  type SandboxReadChunkResult,
  type SandboxStatEntry,
  type SandboxStatParams,
  type SandboxStatResult,
  type SandboxWriteChunkParams,
  type SandboxWriteChunkResult,
} from "@bokybot/protocol";
import {
  confinementFor,
  inside,
  normalizeSandboxWorkPath,
  type PathContext,
  protectedError,
  resolveToolPath,
  verifyOpened,
} from "../files/paths.ts";
import { ensureSafeParentDir } from "../files/transfer.ts";

const MAX_WALK_DEPTH = 32;
const MAX_WALK_ENTRIES = 10_000;
const MAX_WALK_MS = 10_000;

export interface SandboxFileHandlersOptions {
  home?: string;
  platform?: NodeJS.Platform;
  protectedPaths?: readonly string[];
  allowedSubpaths?: readonly string[];
}

export interface SandboxFileHandlers {
  stat(
    params: Pick<SandboxStatParams, "sandbox" | "paths">,
  ): Promise<SandboxStatResult>;
  readChunk(
    params: Pick<
      SandboxReadChunkParams,
      "sandbox" | "relPath" | "offset" | "length"
    >,
  ): Promise<SandboxReadChunkResult>;
  writeChunk(
    params: Pick<
      SandboxWriteChunkParams,
      "sandbox" | "relPath" | "offset" | "data"
    >,
  ): Promise<SandboxWriteChunkResult>;
}

export function createSandboxFileHandlers(
  options: SandboxFileHandlersOptions = {},
): SandboxFileHandlers {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const protectedPaths = options.protectedPaths ?? [];
  const allowedSubpaths = options.allowedSubpaths ?? [];
  const p = platform === "win32" ? path.win32 : path.posix;

  const baseCtx: PathContext = {
    home,
    platform,
    pid: process.pid,
    protectedPaths,
    allowedSubpaths,
  };

  const resolveScratch = async (
    sandbox: SandboxStatParams["sandbox"],
  ): Promise<{
    scratch: string;
    protectedReal: string[];
    allowedReal: string[];
  }> => {
    const resolveAll = (list: readonly string[]) =>
      list.map((entry) => {
        try {
          return realpathSync(entry);
        } catch {
          return entry;
        }
      });
    const protectedReal = resolveAll(protectedPaths);
    const allowedReal = resolveAll(allowedSubpaths);
    // Strip any scoped roots: the scratch bridge ONLY ever reads the bot's own scratch folder.
    const confined = await confinementFor(
      { ...sandbox, roots: [] },
      baseCtx,
      protectedReal,
    );
    if ("code" in confined) {
      throw new RpcError(ErrorCode.Forbidden, confined.message);
    }
    return {
      scratch: confined.roots[0].path,
      protectedReal,
      allowedReal,
    };
  };

  const toRelPosix = (scratch: string, abs: string): string | null => {
    const rel = p.relative(scratch, abs);
    if (rel === "" || rel.startsWith("..") || p.isAbsolute(rel)) return null;
    return rel.split(p.sep).join("/");
  };

  return {
    async stat(params) {
      const { scratch } = await resolveScratch(params.sandbox);
      const scopedCtx: PathContext = { ...baseCtx, home: scratch };
      const files: SandboxStatEntry[] = [];
      const refusals: string[] = [];
      const seen = new Set<string>();
      let folderSeen = false;
      let visited = 0;
      const deadline = Date.now() + MAX_WALK_MS;

      const walk = async (
        absDir: string,
        displayPrefix: string,
        depth: number,
      ) => {
        if (
          depth > MAX_WALK_DEPTH ||
          visited >= MAX_WALK_ENTRIES ||
          Date.now() > deadline
        ) {
          return;
        }
        const entries = await readdir(absDir, { withFileTypes: true }).catch(
          () => null,
        );
        if (!entries) {
          refusals.push(`${displayPrefix || "."}: could not read directory`);
          return;
        }
        entries.sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const entry of entries) {
          if (
            files.length >= MAX_SANDBOX_STAT_FILES ||
            visited >= MAX_WALK_ENTRIES ||
            Date.now() > deadline
          ) {
            break;
          }
          visited++;
          const childAbs = p.join(absDir, entry.name);
          const info = await lstat(childAbs).catch(() => null);
          if (!info || info.isSymbolicLink()) continue;
          const realChild = await realpath(childAbs).catch(() => null);
          if (!realChild || !inside(realChild, scratch, scopedCtx)) continue;
          const relPath = toRelPosix(scratch, realChild);
          if (!relPath || seen.has(relPath)) continue;
          if (info.isDirectory()) {
            await walk(realChild, relPath, depth + 1);
          } else if (info.isFile()) {
            seen.add(relPath);
            files.push({
              relPath,
              name: entry.name,
              size: info.size,
              mtimeMs: Math.max(0, Math.floor(info.mtimeMs)),
            });
          }
        }
      };

      for (const raw of params.paths) {
        if (files.length >= MAX_SANDBOX_STAT_FILES) break;
        const normalized = normalizeSandboxWorkPath(raw);
        const resolved = resolveToolPath(normalized, scopedCtx);
        if (!resolved.ok) {
          refusals.push(`${raw}: outside this bot's sandbox`);
          continue;
        }
        const info = await lstat(resolved.path).catch(() => null);
        if (!info) {
          refusals.push(`${raw}: not found`);
          continue;
        }
        if (info.isSymbolicLink()) {
          refusals.push(`${raw}: symbolic links cannot be sent`);
          continue;
        }
        const real = await realpath(resolved.path).catch(() => null);
        if (!real || !inside(real, scratch, scopedCtx)) {
          refusals.push(`${raw}: outside this bot's sandbox`);
          continue;
        }
        if (info.isDirectory()) {
          folderSeen = true;
          await walk(real, raw, 0);
        } else if (info.isFile()) {
          const relPath = toRelPosix(scratch, real);
          if (!relPath || seen.has(relPath)) continue;
          seen.add(relPath);
          files.push({
            relPath,
            name: p.basename(real),
            size: info.size,
            mtimeMs: Math.max(0, Math.floor(info.mtimeMs)),
          });
        } else {
          refusals.push(`${raw}: not a regular file`);
        }
      }

      return { files, folderSeen, refusals };
    },

    async readChunk(params) {
      const { scratch, protectedReal, allowedReal } = await resolveScratch(
        params.sandbox,
      );
      const scopedCtx: PathContext = { ...baseCtx, home: scratch };
      const normalized = normalizeSandboxWorkPath(params.relPath);
      const resolved = resolveToolPath(normalized, scopedCtx);
      if (!resolved.ok) {
        throw new RpcError(ErrorCode.Forbidden, "path outside sandbox");
      }
      const real = await realpath(resolved.path).catch(() => null);
      if (
        !real ||
        !inside(real, scratch, scopedCtx) ||
        protectedError(real, scopedCtx, protectedReal, allowedReal) !== null
      ) {
        throw new RpcError(ErrorCode.Forbidden, "path outside sandbox");
      }
      const length = Math.min(params.length, SANDBOX_FILE_CHUNK_BYTES);
      const handle = await open(
        resolved.path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      ).catch(() => {
        throw new RpcError(ErrorCode.NotFound, "file not readable");
      });
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new RpcError(ErrorCode.Forbidden, "not a regular file");
        }
        // Verify the opened descriptor itself (`/proc/self/fd/<fd>` on Linux; realpath + inode
        // elsewhere) so a concurrent parent-directory symlink swap fails closed (Opus C1).
        const verifyErr = await verifyOpened(
          handle,
          resolved.path,
          (opened) => {
            if (!inside(opened, scratch, scopedCtx)) {
              return {
                code: "path_outside_sandbox",
                message: "path outside sandbox",
              };
            }
            return protectedError(
              opened,
              scopedCtx,
              protectedReal,
              allowedReal,
            );
          },
        );
        if (verifyErr !== null) {
          throw new RpcError(ErrorCode.Forbidden, verifyErr.message);
        }
        if (params.offset >= info.size) {
          return { data: "", size: info.size, eof: true };
        }
        const toRead = Math.min(length, info.size - params.offset);
        const buf = new Uint8Array(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, params.offset);
        const slice = buf.subarray(0, bytesRead);
        return {
          data: Buffer.from(slice).toString("base64"),
          size: info.size,
          eof: params.offset + bytesRead >= info.size,
        };
      } finally {
        await handle.close();
      }
    },

    async writeChunk(params) {
      const { scratch, protectedReal, allowedReal } = await resolveScratch(
        params.sandbox,
      );
      const scopedCtx: PathContext = { ...baseCtx, home: scratch };
      const normalized = normalizeSandboxWorkPath(params.relPath);
      const resolved = resolveToolPath(normalized, scopedCtx);
      if (!resolved.ok || !inside(resolved.path, scratch, scopedCtx)) {
        throw new RpcError(ErrorCode.Forbidden, "path outside sandbox");
      }
      if (resolved.path === scratch) {
        throw new RpcError(ErrorCode.InvalidParams, "path must name a file");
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
      const parentDir = p.dirname(resolved.path);
      const fileName = p.basename(resolved.path);
      if (!fileName || fileName === "." || fileName === "..") {
        throw new RpcError(ErrorCode.InvalidParams, "invalid file name");
      }
      const safeParent = await ensureSafeParentDir(parentDir, p, (dirReal) => {
        if (!inside(dirReal, scratch, scopedCtx)) {
          return "path outside sandbox";
        }
        const prot = protectedError(
          dirReal,
          scopedCtx,
          protectedReal,
          allowedReal,
        );
        return prot ? prot.message : null;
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
          if (!inside(opened, scratch, scopedCtx)) {
            return {
              code: "path_outside_sandbox",
              message: "path outside sandbox",
            };
          }
          return protectedError(opened, scopedCtx, protectedReal, allowedReal);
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
        const relPath = toRelPosix(scratch, finalPath);
        if (!relPath) {
          throw new RpcError(ErrorCode.Forbidden, "path outside sandbox");
        }
        return {
          relPath,
          written: bytes.byteLength,
          size: params.offset + bytes.byteLength,
        };
      } finally {
        await handle.close();
      }
    },
  };
}
