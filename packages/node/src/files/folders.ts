import { constants } from "node:fs";
import { access, mkdir, open, opendir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import {
  ErrorCode,
  FolderName,
  FolderPath,
  RpcError,
  sandboxPathRefusal,
} from "@bokybot/protocol";
import type { PathContext } from "./paths.ts";
import {
  inside,
  isCarvedOut,
  protectedError,
  realAllowed,
  realProtected,
  realTarget,
  resolveToolPath,
  verifyOpened,
} from "./paths.ts";

const denied = () => new RpcError(ErrorCode.Forbidden, "not allowed");

export function folderError(error: unknown): RpcError {
  if (error instanceof RpcError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM")
    return new RpcError(ErrorCode.PermissionDenied, "folder permission denied");
  if (code === "ENOENT" || code === "ENOTDIR")
    return new RpcError(ErrorCode.NotFound, "not found");
  return denied();
}

/** DF-31: home is a browse boundary, never a mount grant. Its credential children stay hidden. */
export async function validateFolderRoot(
  input: string,
  ctx: PathContext,
  allowUnreadable = false,
): Promise<{ path: string; unreadable: boolean }> {
  if (
    !FolderPath.safeParse(input).success ||
    !isAbsolute(input) ||
    input.split(/[\\/]/).some((p) => p === "." || p === "..")
  )
    throw denied();
  const [protectedPaths, allowedPaths] = await Promise.all([
    realProtected(ctx),
    realAllowed(ctx),
  ]);
  const home = await realpath(ctx.home);
  const check = (path: string) => {
    const isHome = path === home || /^\/(home|Users)\/[^/]+$/.test(path);
    const refusal = sandboxPathRefusal(path, { home });
    if (
      [
        "/etc",
        "/root",
        "/proc",
        "/sys",
        "/dev",
        "/run",
        "/var/run",
        "/private/var/root",
      ].some((p) => inside(path, p, ctx) || inside(p, path, ctx)) ||
      (refusal &&
        !(isHome && refusal === "not a home folder or a folder above one")) ||
      protectedPaths.some(
        (p) =>
          (inside(path, p, ctx) && !isCarvedOut(path, p, ctx, allowedPaths)) ||
          (path !== home && inside(p, path, ctx)),
      )
    )
      throw denied();
  };
  check(normalize(input));
  try {
    const path = await realpath(input);
    check(path);
    if (!(await stat(path)).isDirectory()) throw denied();
    await access(path, constants.R_OK | constants.X_OK);
    return { path, unreadable: false };
  } catch (error) {
    if (
      !allowUnreadable ||
      folderError(error).code !== ErrorCode.PermissionDenied
    )
      throw folderError(error);
    // An inaccessible suffix cannot be canonicalised yet. It remains pending and cannot
    // be browsed until every component passes realpath on a later request.
    const path = await realTarget(input, ctx);
    check(path);
    return { path, unreadable: true };
  }
}

/** DF-22: a human's folder picker, using the existing folder and credential rules. */
export function createFolderBrowser(ctx: PathContext) {
  const allowed = (
    path: string,
    home: string,
    protectedPaths: string[],
    allowedPaths: string[],
  ) =>
    !protectedError(path, ctx, protectedPaths, allowedPaths) &&
    (path === home || !sandboxPathRefusal(path, { home }));

  async function directory(input: string, selectedRoot?: string) {
    const [home, protectedPaths, allowedPaths] = await Promise.all([
      realpath(ctx.home),
      realProtected(ctx),
      realAllowed(ctx),
    ]);
    if (input.split(/[\\/]/).includes("..")) throw denied();
    const root = selectedRoot
      ? (await validateFolderRoot(selectedRoot, ctx)).path
      : undefined;
    const resolved = resolveToolPath(input === "~" && root ? root : input, ctx);
    if (!resolved.ok) throw denied();
    let path: string;
    try {
      path = await realpath(resolved.path);
    } catch (error) {
      throw folderError(error);
    }
    // DF-41: a symlinked home or root has two names, the one written and the real
    // one listings return. The written path may sit under either; the real path
    // (and the opened descriptor) only under the real one.
    const names =
      root && selectedRoot ? [normalize(selectedRoot), root] : [ctx.home, home];
    const named = names.some((name) => inside(resolved.path, name, ctx));
    // An owner may select an external folder allowed by the existing scoped-path
    // rules. Browsing symlinks still stays within home or that selected folder.
    const boundary = root ?? (named ? home : path);
    const permitted = (real: string) =>
      inside(real, boundary, ctx) &&
      !protectedError(real, ctx, protectedPaths, allowedPaths) &&
      (real === root || allowed(real, home, protectedPaths, allowedPaths));
    if (!(named || inside(resolved.path, boundary, ctx)) || !permitted(path))
      throw denied();
    const handle = await open(path, "r");
    try {
      const error = await verifyOpened(handle, path, (real) =>
        permitted(real) ? null : { code: "forbidden", message: "not allowed" },
      );
      if (error || !(await handle.stat()).isDirectory()) throw denied();
      return {
        path,
        home,
        root: boundary,
        protectedPaths,
        allowedPaths,
        handle,
        access: ctx.platform === "linux" ? `/proc/self/fd/${handle.fd}` : path,
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  return {
    async listDirs(input: string, showHidden = false, root?: string) {
      const dir = await directory(input, root);
      try {
        const entries: { name: string; path: string }[] = [];
        let truncated = false;
        let bytes = 0;
        // Keep only the first 500 sorted entries, without loading an unbounded directory.
        const stream = await opendir(dir.access);
        for await (const entry of stream) {
          if (
            (!showHidden && entry.name.startsWith(".")) ||
            !FolderName.safeParse(entry.name).success
          )
            continue;
          const candidate = join(dir.access, entry.name);
          try {
            const path = await realpath(candidate);
            if (
              !inside(path, dir.root, ctx) ||
              !allowed(path, dir.home, dir.protectedPaths, dir.allowedPaths) ||
              !(await stat(candidate)).isDirectory()
            )
              continue;
            const item = { name: entry.name, path };
            bytes += Buffer.byteLength(JSON.stringify(item));
            entries.push(item);
            entries.sort((a, b) =>
              a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
            );
            while (entries.length > 500 || bytes > 512 * 1024) {
              bytes -= Buffer.byteLength(JSON.stringify(entries.pop()));
              truncated = true;
            }
          } catch {
            /* A vanished or unreadable entry is not offered. */
          }
        }
        return {
          path: dir.path,
          parent:
            dir.path === (root ? dir.root : dir.home) ||
            (!(root && dirname(dir.path) === dir.root) &&
              !allowed(
                dirname(dir.path),
                dir.home,
                dir.protectedPaths,
                dir.allowedPaths,
              ))
              ? null
              : dirname(dir.path),
          entries,
          truncated,
        };
      } finally {
        await dir.handle.close();
      }
    },
    async mkdir(parent: string, name: string, root?: string) {
      if (!FolderName.safeParse(name).success) throw denied();
      const dir = await directory(parent, root);
      try {
        const path = join(dir.path, name);
        if (!allowed(path, dir.home, dir.protectedPaths, dir.allowedPaths))
          throw denied();
        await mkdir(join(dir.access, name), { mode: 0o700 });
        return { path };
      } finally {
        await dir.handle.close();
      }
    },
  };
}
