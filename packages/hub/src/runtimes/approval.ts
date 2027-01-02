import { readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  type Risk,
  sandboxPathRefusal,
  sandboxProtectedFolders,
  sandboxProtectedRefusal,
} from "@bokybot/protocol";
import type { RuntimeApproval, RuntimeSandbox } from "./types.ts";

const reads = new Set([
  "read",
  "readfile",
  "read_file",
  "files_read",
  "glob",
  "grep",
  "listdir",
  "list_directory",
]);
const writes = new Set(["write", "writefile", "write_file", "files_write"]);
const edits = new Set([
  "edit",
  "editfile",
  "edit_file",
  "files_edit",
  "multiedit",
  "notebookedit",
]);
const pathArgs = new Set([
  "path",
  "file_path",
  "filePath",
  "notebook_path",
  "cwd",
  "directory",
]);

/** Realpath, or for a nonexistent path, where it would resolve including dangling symlinks (DF-34). */
export async function canonical(path: string, hops = 0): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(path) === path)
      throw error;
    const parent = await canonical(dirname(path), hops);
    const leaf = join(parent, basename(path));
    const target = await readlink(leaf).catch(() => null);
    if (target === null) return leaf;
    if (hops > 40) throw error;
    return canonical(resolve(parent, target), hops + 1);
  }
}

const inside = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};
const overlaps = (root: string, rules: string | undefined) =>
  rules !== undefined && (inside(root, rules) || inside(rules, root));

/** DF-34: builds sandbox roots and protected deny lists for runtime subprocesses. */
export async function runtimeSandbox(folders: {
  roots: string[];
  dataDir: string;
  home?: string;
  workspace?: string;
  rules?: string;
  /** This run's Hub-written screenshots: readable, never writable. Must exist. */
  runMedia?: string;
}): Promise<RuntimeSandbox> {
  const dataDir = await canonical(resolve(folders.dataDir));
  const roots = await Promise.all(
    folders.roots.map((r) => canonical(resolve(r))),
  );
  const workspace = folders.workspace
    ? await canonical(resolve(folders.workspace))
    : undefined;
  const rules = folders.rules
    ? await canonical(resolve(folders.rules))
    : undefined;
  const readOnly = [
    ...(rules ? [rules] : []),
    ...(folders.runMedia ? [await canonical(resolve(folders.runMedia))] : []),
  ];
  const deny = [
    ...new Set([
      resolve(folders.dataDir),
      dataDir,
      ...sandboxProtectedFolders({ home: folders.home ?? homedir() }),
    ]),
  ];
  return {
    writableRoots: roots.filter(
      (r) =>
        r === workspace ||
        (!inside(r, dataDir) && !inside(dataDir, r) && !overlaps(r, rules)),
    ),
    deny,
    ...(workspace || readOnly.length > 0
      ? {
          allowRead: [...(workspace ? [workspace] : []), ...readOnly],
          denyWrite: [
            ...(workspace ? deny.filter((d) => !inside(workspace, d)) : deny),
            ...readOnly,
          ],
        }
      : {}),
    ...(readOnly.length > 0 ? { readOnly } : {}),
  };
}

/** INV-11 / DF-34 / OB-105: validates runtime tool arguments against sandbox and protected paths. */
export async function runtimeApprovalPolicy(
  req: RuntimeApproval,
  folders: {
    cwd: string;
    roots: string[];
    dataDir: string;
    home?: string;
    workspace?: string;
    rules?: string;
    runMedia?: string;
    hostAccess?: boolean;
  },
): Promise<{
  denied: boolean;
  readInsideRoots: boolean;
  ownFiles: boolean;
  /** True only when every resolved path stays strictly inside `folders.workspace` (read/write). */
  inOwnWorkspace?: true;
  risk: Risk;
  /**
   * Set when a read touches this run's screenshots. They are untrusted `"screen"` data, so such
   * a read is never `ownFiles`. `"only"` means every path is a screenshot of this run.
   */
  runMedia?: "only" | "mixed";
}> {
  const tool = req.tool.toLowerCase();
  const read = req.risk === "read" && reads.has(tool);
  const risk = req.risk === "read" && !read ? "exec" : req.risk;
  const denyResult = {
    denied: true,
    readInsideRoots: false,
    ownFiles: false,
    risk,
  };
  const host = folders.hostAccess === true;
  const textArgs = new Set(
    writes.has(tool)
      ? ["content"]
      : edits.has(tool)
        ? ["old_string", "new_string", "oldText", "newText", "new_source"]
        : tool === "grep"
          ? ["pattern"]
          : [],
  );
  try {
    const dataDir = await canonical(resolve(folders.dataDir));
    const roots = await Promise.all(folders.roots.map((r) => canonical(r)));
    const home = folders.home ?? homedir();
    const ownLexical = folders.workspace
      ? resolve(folders.workspace)
      : undefined;
    const ownReal = ownLexical ? await canonical(ownLexical) : undefined;
    const rulesLexical = folders.rules ? resolve(folders.rules) : undefined;
    const rulesReal = rulesLexical ? await canonical(rulesLexical) : undefined;
    // Only plain read tools may reach the screenshots; for anything else they stay Hub data.
    const mediaLexical =
      read && folders.runMedia ? resolve(folders.runMedia) : undefined;
    const mediaReal = mediaLexical ? await canonical(mediaLexical) : undefined;
    const isMedia = (p: string) =>
      (mediaLexical !== undefined && inside(p, mediaLexical)) ||
      (mediaReal !== undefined && inside(p, mediaReal));
    const own = (p: string) =>
      isMedia(p) ||
      (ownLexical !== undefined && inside(p, ownLexical)) ||
      (ownReal !== undefined && inside(p, ownReal)) ||
      (rulesLexical !== undefined && inside(p, rulesLexical)) ||
      (rulesReal !== undefined && inside(p, rulesReal));
    const isRules = (p: string) =>
      (rulesLexical !== undefined && inside(p, rulesLexical)) ||
      (rulesReal !== undefined && inside(p, rulesReal));
    const isDataViolation = (p: string, data: string) =>
      inside(p, data) && !own(p);
    const recursive =
      tool === "grep" ||
      tool === "glob" ||
      /\b(?:find|tar|rsync|du|zip|scp|tree)\b|\s-[a-zA-Z]*[rR][a-zA-Z]*\b|--recursive/.test(
        JSON.stringify(req.args),
      );
    const refused = (p: string, data: string) =>
      p !== "/dev/null" &&
      (recursive ? sandboxPathRefusal : sandboxProtectedRefusal)(p, {
        home,
        hubDataDir: own(p) ? undefined : data,
      }) !== null;

    const paths: string[] = [];
    const words: string[] = [];
    const visit = (value: unknown, depth: number, isPathArg = false) => {
      if (depth > 16) throw new Error("invalid_args");
      if (typeof value === "string") {
        if (
          !host &&
          /(?:^|[/\\\s])\.ssh(?:[/\\\s]|$)|docker\.sock|podman\.sock/i.test(
            value,
          )
        )
          throw new Error("protected_path");
        let rest = value;
        for (const w of [
          ownLexical,
          ownReal,
          rulesLexical,
          rulesReal,
          mediaLexical,
          mediaReal,
        ])
          if (w) rest = rest.split(w).join("");
        if (rest.includes(folders.dataDir) || rest.includes(dataDir))
          throw new Error("protected_path");
        if (isPathArg || value.startsWith("/") || value.startsWith("."))
          paths.push(value);
        else {
          for (const m of value.matchAll(/\/(?:[^\s"'`;|&<>()[\]{}])+/g))
            paths.push(m[0]);
          for (const w of value.split(/[\s"'`;|&<>()[\]{}=]+/))
            if (w) words.push(w);
        }
      } else if (Array.isArray(value)) {
        for (const v of value) visit(v, depth + 1, isPathArg);
      } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value))
          if (!textArgs.has(k)) visit(v, depth + 1, pathArgs.has(k));
      }
    };
    visit(req.args, 0);

    const edit = writes.has(tool) || edits.has(tool);
    let touchesMedia = false;
    let onlyMedia = true;
    for (const word of words) {
      const lexical = resolve(folders.cwd, word);
      const real = host
        ? await canonical(lexical).catch(() => lexical)
        : await canonical(lexical);
      if (
        host
          ? isDataViolation(lexical, folders.dataDir) ||
            isDataViolation(real, dataDir) ||
            (edit && (isRules(lexical) || isRules(real)))
          : refused(lexical, folders.dataDir) || refused(real, dataDir)
      )
        return denyResult;
      if (isMedia(real)) touchesMedia = true;
      if (word.split(/[\\/]/).includes("..")) onlyMedia = false;
    }
    if (paths.length === 0)
      return {
        denied: !host && edit,
        readInsideRoots: false,
        ownFiles: false,
        risk,
        ...(touchesMedia ? { runMedia: "mixed" } : {}),
      };
    let scoped = true;
    let workspaceOnly = ownReal !== undefined;
    for (const path of paths) {
      if (host) {
        if (path.startsWith("~") || path.includes("$")) {
          scoped = false;
          workspaceOnly = false;
          onlyMedia = false;
          continue;
        }
        const lexical = resolve(folders.cwd, path);
        const real = await canonical(lexical).catch(() => lexical);
        if (
          isDataViolation(lexical, folders.dataDir) ||
          isDataViolation(real, dataDir) ||
          (edit && (isRules(lexical) || isRules(real)))
        )
          return denyResult;
        if (isMedia(real)) {
          touchesMedia = true;
          workspaceOnly = false;
        } else {
          onlyMedia = false;
          if (!roots.some((r) => inside(real, r))) scoped = false;
          if (
            ownReal === undefined ||
            !inside(real, ownReal) ||
            isRules(lexical) ||
            isRules(real)
          ) {
            workspaceOnly = false;
          }
        }
        continue;
      }
      if (
        path.startsWith("~") ||
        path.includes("$") ||
        path.split(/[\\/]/).includes("..")
      )
        return denyResult;
      const lexical = resolve(folders.cwd, path);
      const real = await canonical(lexical);
      if (refused(lexical, folders.dataDir) || refused(real, dataDir))
        return denyResult;
      if (isMedia(real)) {
        touchesMedia = true;
        workspaceOnly = false;
        continue;
      }
      onlyMedia = false;
      if (!roots.some((r) => inside(real, r))) {
        if (edit) return denyResult;
        scoped = false;
      }
      if (
        ownReal === undefined ||
        !inside(real, ownReal) ||
        isRules(lexical) ||
        isRules(real)
      ) {
        workspaceOnly = false;
      }
    }
    const ownFiles =
      !touchesMedia &&
      ((read && scoped) || (edit && req.risk === "write" && scoped));
    const inOwnWorkspace =
      !touchesMedia &&
      workspaceOnly &&
      ((read && scoped) || (edit && req.risk === "write" && scoped));
    return {
      denied: false,
      readInsideRoots: read && scoped,
      ownFiles,
      ...(inOwnWorkspace ? { inOwnWorkspace: true as const } : {}),
      risk,
      ...(touchesMedia ? { runMedia: onlyMedia ? "only" : "mixed" } : {}),
    };
  } catch {
    return denyResult;
  }
}
