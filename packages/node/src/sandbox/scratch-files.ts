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
  MAX_SANDBOX_STAT_FILES,
  RpcError,
  SANDBOX_FILE_CHUNK_BYTES,
  type SandboxReadChunkParams,
  type SandboxReadChunkResult,
  type SandboxStatEntry,
  type SandboxStatParams,
  type SandboxStatResult,
} from "@bokybot/protocol";
import {
  confinementFor,
  inside,
  normalizeSandboxWorkPath,
  type PathContext,
  resolveToolPath,
} from "../files/paths.ts";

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
  ): Promise<string> => {
    const protectedReal = protectedPaths.map((entry) => {
      try {
        return realpathSync(entry);
      } catch {
        return entry;
      }
    });
    // Strip any scoped roots: the scratch bridge ONLY ever reads the bot's own scratch folder.
    const confined = await confinementFor(
      { ...sandbox, roots: [] },
      baseCtx,
      protectedReal,
    );
    if ("code" in confined) {
      throw new RpcError(ErrorCode.Forbidden, confined.message);
    }
    return confined.roots[0].path;
  };

  const toRelPosix = (scratch: string, abs: string): string | null => {
    const rel = p.relative(scratch, abs);
    if (rel === "" || rel.startsWith("..") || p.isAbsolute(rel)) return null;
    return rel.split(p.sep).join("/");
  };

  return {
    async stat(params) {
      const scratch = await resolveScratch(params.sandbox);
      const scopedCtx: PathContext = { ...baseCtx, home: scratch };
      const files: SandboxStatEntry[] = [];
      const refusals: string[] = [];
      const seen = new Set<string>();
      let folderSeen = false;

      const walk = async (absDir: string, displayPrefix: string) => {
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
          if (files.length >= MAX_SANDBOX_STAT_FILES) break;
          const childAbs = p.join(absDir, entry.name);
          const info = await lstat(childAbs).catch(() => null);
          if (!info || info.isSymbolicLink()) continue;
          const realChild = await realpath(childAbs).catch(() => null);
          if (!realChild || !inside(realChild, scratch, scopedCtx)) continue;
          const relPath = toRelPosix(scratch, realChild);
          if (!relPath || seen.has(relPath)) continue;
          if (info.isDirectory()) {
            await walk(realChild, relPath);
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
          await walk(real, raw);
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
      const scratch = await resolveScratch(params.sandbox);
      const scopedCtx: PathContext = { ...baseCtx, home: scratch };
      const normalized = normalizeSandboxWorkPath(params.relPath);
      const resolved = resolveToolPath(normalized, scopedCtx);
      if (!resolved.ok) {
        throw new RpcError(ErrorCode.Forbidden, "path outside sandbox");
      }
      const real = await realpath(resolved.path).catch(() => null);
      if (!real || !inside(real, scratch, scopedCtx)) {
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
        // Re-verify realpath after open so a swapped symlink fails closed.
        const postReal = await realpath(resolved.path).catch(() => null);
        if (
          !postReal ||
          postReal !== real ||
          !inside(postReal, scratch, scopedCtx)
        ) {
          throw new RpcError(ErrorCode.Forbidden, "path changed during read");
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
  };
}
