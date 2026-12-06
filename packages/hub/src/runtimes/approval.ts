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

/** Realpath, or for a path that doesn't exist yet, where it would land (DF-34). */
export async function canonical(path: string, hops = 0): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(path) === path)
      throw error;
    const parent = await canonical(dirname(path), hops);
    const leaf = join(parent, basename(path));
    // DF-34: a dangling symlink still names where a later write would land.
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

/**
 * DF-34: the confinement an adapter must hand its runtime's own sandbox (Codex
 * `workspace-write` + `writable_roots`; Claude `additionalDirectories` + deny rules), so a
 * missed string check above still can't reach the Hub's data. Roots are realpath'd, and one
 * overlapping the data dir is dropped rather than trusted.
 */
export async function runtimeSandbox(folders: {
  roots: string[];
  dataDir: string;
  home?: string;
  /** PR-355: the bot's own workspace, the one root allowed inside the data dir. */
  workspace?: string;
  /** OB-98: the session's rules folder in the data dir: readable, never writable. */
  rules?: string;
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
    ...(workspace || rules
      ? {
          allowRead: [
            ...(workspace ? [workspace] : []),
            ...(rules ? [rules] : []),
          ],
          // Writes are allow-listed already; a write deny on the data dir would also cover
          // the workspace inside it. OB-98: the rules folder is denied by name, so a
          // sandbox that lets a process write its cwd still can't write its own rules.
          denyWrite: [
            ...(workspace ? deny.filter((d) => !inside(workspace, d)) : deny),
            ...(rules ? [rules] : []),
          ],
        }
      : {}),
    ...(rules ? { readOnly: [rules] } : {}),
  };
}
const overlaps = (root: string, rules: string | undefined) =>
  rules !== undefined && (inside(root, rules) || inside(rules, root));

/**
 * The runtime's claimed risk alone cannot grant a read or turn a shell into one (INV-11).
 * `ownFiles` (OB-23): the call only reads or edits files inside the bot's own roots, so what
 * it hands back is the owner's own and doesn't taint the run.
 */
export async function runtimeApprovalPolicy(
  req: RuntimeApproval,
  folders: {
    cwd: string;
    roots: string[];
    dataDir: string;
    home?: string;
    /** PR-355: the bot's own workspace, exempt from the data-dir rule (and only it). */
    workspace?: string;
    /**
     * OB-98: the session's rules folder (and cwd). Naming it is not naming the data dir,
     * since the sandbox lets it be read and never written; it is not a root, so an edit
     * there is still refused.
     */
    rules?: string;
    /** OB-105: Full device access on the Hub owner's own unshared bot; only Hub dataDir stays off-limits. */
    hostAccess?: boolean;
  },
): Promise<{
  denied: boolean;
  readInsideRoots: boolean;
  ownFiles: boolean;
  risk: Risk;
}> {
  const tool = req.tool.toLowerCase();
  const read = req.risk === "read" && reads.has(tool);
  const risk = req.risk === "read" && !read ? "exec" : req.risk;
  const host = folders.hostAccess === true;
  // DF-34: file contents and search expressions are data, not target paths.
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
    const own = (path: string) =>
      (ownLexical !== undefined && inside(path, ownLexical)) ||
      (ownReal !== undefined && inside(path, ownReal)) ||
      (rulesLexical !== undefined && inside(path, rulesLexical)) ||
      (rulesReal !== undefined && inside(path, rulesReal));
    const isRulesPath = (path: string) =>
      (rulesLexical !== undefined && inside(path, rulesLexical)) ||
      (rulesReal !== undefined && inside(path, rulesReal));
    const isDevNull = (path: string) => path === "/dev/null";
    const isDataDirViolation = (path: string, data: string) =>
      inside(path, data) && !own(path);
    // DF-34: only a path that resolves into a protected folder is refused, unless the call
    // walks a tree (`grep -r`, `find`, `du`, …): then a folder above one counts too.
    const recursive =
      tool === "grep" ||
      tool === "glob" ||
      JSON.stringify(req.args).match(
        /\b(?:find|tar|rsync|du|zip|scp|tree)\b|\s-[a-zA-Z]*[rR][a-zA-Z]*\b|--recursive/,
      ) !== null;
    const refused = (path: string, data: string) =>
      !isDevNull(path) &&
      (recursive ? sandboxPathRefusal : sandboxProtectedRefusal)(path, {
        home,
        hubDataDir: own(path) ? undefined : data,
      }) !== null;
    const paths: string[] = [];
    const words: string[] = [];
    // Inspect path-bearing strings, including shell commands and nested patch paths. Unknown tools
    // may ask, but can never use a protected path just by choosing another parameter name.
    const pathArgs = new Set([
      "path",
      "file_path",
      "filePath",
      "notebook_path",
      "cwd",
      "directory",
    ]);
    const visit = (value: unknown, depth: number, pathArg = false) => {
      if (depth > 16) throw new Error("invalid_args");
      if (typeof value === "string") {
        if (
          !host &&
          /(?:^|[/\\\s])\.ssh(?:[/\\\s]|$)|docker\.sock|podman\.sock/i.test(
            value,
          )
        )
          throw new Error("protected_path");
        // PR-355: the bot's own workspace is the one place in the data dir it may name;
        // anything it leads to is still checked as a path below.
        let rest = value;
        for (const w of [ownLexical, ownReal, rulesLexical, rulesReal])
          if (w) rest = rest.split(w).join("");
        if (rest.includes(folders.dataDir) || rest.includes(dataDir))
          throw new Error("protected_path");
        if (pathArg || value.startsWith("/") || value.startsWith("."))
          paths.push(value);
        else {
          for (const match of value.matchAll(/\/(?:[^\s"'`;|&<>()[\]{}])+/g))
            paths.push(match[0]);
          // DF-34: a relative word can reach the data dir through a symlink (`cat innocent/vault`).
          for (const word of value.split(/[\s"'`;|&<>()[\]{}=]+/))
            if (word) words.push(word);
        }
      } else if (Array.isArray(value))
        for (const v of value) visit(v, depth + 1, pathArg);
      else if (value && typeof value === "object")
        for (const [key, v] of Object.entries(value))
          if (!textArgs.has(key)) visit(v, depth + 1, pathArgs.has(key));
    };
    visit(req.args, 0);
    const edit = writes.has(tool) || edits.has(tool);
    for (const word of words) {
      const lexical = resolve(folders.cwd, word);
      if (host) {
        const real = await canonical(lexical).catch(() => lexical);
        if (
          isDataDirViolation(lexical, folders.dataDir) ||
          isDataDirViolation(real, dataDir) ||
          (edit && (isRulesPath(lexical) || isRulesPath(real)))
        )
          return {
            denied: true,
            readInsideRoots: false,
            ownFiles: false,
            risk,
          };
      } else {
        const real = await canonical(lexical);
        if (
          (!isDevNull(lexical) &&
            !isDevNull(real) &&
            (refused(lexical, folders.dataDir) || refused(real, dataDir))) ||
          false
        )
          return {
            denied: true,
            readInsideRoots: false,
            ownFiles: false,
            risk,
          };
      }
    }
    // DF-35: the runtime's own sandbox confines shell commands only; its native file edits
    // run outside it, so a write or edit that names no path inside the bot's roots is refused
    // when sandboxed.
    if (paths.length === 0)
      return {
        denied: !host && edit,
        readInsideRoots: false,
        ownFiles: false,
        risk,
      };
    let scoped = true;
    for (const path of paths) {
      if (host) {
        if (path.startsWith("~") || path.includes("$")) {
          scoped = false;
          continue;
        }
        const lexical = resolve(folders.cwd, path);
        const real = await canonical(lexical).catch(() => lexical);
        if (
          isDataDirViolation(lexical, folders.dataDir) ||
          isDataDirViolation(real, dataDir) ||
          (edit && (isRulesPath(lexical) || isRulesPath(real)))
        )
          return {
            denied: true,
            readInsideRoots: false,
            ownFiles: false,
            risk,
          };
        if (!roots.some((r) => inside(real, r))) scoped = false;
        continue;
      }
      if (
        path.startsWith("~") ||
        path.includes("$") ||
        path.split(/[\\/]/).includes("..")
      )
        return { denied: true, readInsideRoots: false, ownFiles: false, risk };
      const lexical = resolve(folders.cwd, path);
      const real = await canonical(lexical);
      if (
        !isDevNull(lexical) &&
        !isDevNull(real) &&
        (refused(lexical, folders.dataDir) || refused(real, dataDir))
      )
        return { denied: true, readInsideRoots: false, ownFiles: false, risk };
      if (!roots.some((r) => inside(real, r))) {
        if (edit)
          return {
            denied: true,
            readInsideRoots: false,
            ownFiles: false,
            risk,
          };
        scoped = false;
      }
    }
    // An edit reaching here named only paths inside the roots (DF-35, above), unless hostAccess allowed outside.
    const ownFiles =
      (read && scoped) || (edit && req.risk === "write" && scoped);
    return {
      denied: false,
      readInsideRoots: read && scoped,
      ownFiles,
      risk,
    };
  } catch {
    return { denied: true, readInsideRoots: false, ownFiles: false, risk };
  }
}
