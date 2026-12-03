/**
 * The `files_*` tool specs (N-03). Every node advertises them; the Hub shows them to the model.
 *
 * Read-only tools are `risk: "read"` and editing tools `risk: "write"`, so a new device runs
 * the first kind automatically and asks before the second (INV-09). Paths follow
 * `resolveToolPath`: relative to the home directory, `~` expands, `/` works on Windows too.
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import { MAX_PATH_LENGTH } from "./paths.ts";

const PATH_HELP =
  "Absolute, or relative to the home directory; ~ expands. Forward slashes work on every OS.";

const filePath = z.string().min(1).max(MAX_PATH_LENGTH).describe(PATH_HELP);

/** The most text one write or edit may carry. Bigger files are a job for `shell`. */
export const MAX_WRITE_CHARS = 4 * 1024 * 1024;

export const filesRead = defineTool({
  name: "files_read",
  description:
    "Read a text file. Returns up to `limit` lines from line `offset` (1-based); a footer says how to read on.",
  params: z.object({
    path: filePath,
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(10_000).optional(),
  }),
  targetable: true,
  risk: "read",
});

export const filesWrite = defineTool({
  name: "files_write",
  description:
    "Write a text file, creating or replacing it. Missing parent directories are created.",
  params: z.object({
    path: filePath,
    content: z.string().max(MAX_WRITE_CHARS),
  }),
  targetable: true,
  risk: "write",
});

export const filesEdit = defineTool({
  name: "files_edit",
  description:
    "Edit a text file by search and replace. Each `old` must match exactly once (or set `replaceAll`); edits apply in order, all or none.",
  params: z.object({
    path: filePath,
    edits: z
      .array(
        z.object({
          old: z.string().min(1).max(MAX_WRITE_CHARS),
          new: z.string().max(MAX_WRITE_CHARS),
          replaceAll: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(100),
  }),
  targetable: true,
  risk: "write",
});

export const filesList = defineTool({
  name: "files_list",
  description:
    "List a directory: `name/` for directories, `name@` for symlinks, `name  <bytes>` for files.",
  params: z.object({ path: filePath }),
  targetable: true,
  risk: "read",
});

export const filesGlob = defineTool({
  name: "files_glob",
  description:
    "Find files by glob pattern (`**/*.ts`) under a directory (default: home). Paths come back relative, with `/`.",
  params: z.object({
    pattern: z.string().min(1).max(1024),
    path: filePath.optional(),
    limit: z.number().int().min(1).max(5000).optional(),
  }),
  targetable: true,
  risk: "read",
});

export const filesGrep = defineTool({
  name: "files_grep",
  description:
    "Search file contents under a file or directory (default: home). Literal text unless `regex` is true. Lines come back as `path:line: text`.",
  params: z.object({
    pattern: z.string().min(1).max(1000),
    path: filePath.optional(),
    /** Only files matching this glob, relative to `path`. */
    glob: z.string().min(1).max(1024).optional(),
    regex: z.boolean().optional(),
    ignoreCase: z.boolean().optional(),
    limit: z.number().int().min(1).max(2000).optional(),
  }),
  targetable: true,
  risk: "read",
});

export const filesStat = defineTool({
  name: "files_stat",
  description:
    "Describe a path: type, size, modified time and permissions. `exists: false` if there is nothing there.",
  params: z.object({ path: filePath }),
  targetable: true,
  risk: "read",
});

export const FILES_TOOLS = [
  filesRead,
  filesWrite,
  filesEdit,
  filesList,
  filesGlob,
  filesGrep,
  filesStat,
] as const;
