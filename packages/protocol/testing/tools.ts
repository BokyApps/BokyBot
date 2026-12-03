/** Sample tool definitions for tests and fakes. The real built-ins land with N-02/N-03. */
import { z } from "zod";
import { defineTool } from "../src/index.ts";

export const shell = defineTool({
  name: "shell",
  description: "Run a shell command and return its output.",
  params: z.object({
    command: z.string().min(1).describe("The command line to run."),
    cwd: z
      .string()
      .optional()
      .describe("Working directory. Defaults to the home directory."),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  }),
  targetable: true,
  risk: "exec",
});

export const filesList = defineTool({
  name: "files_list",
  description: "List the entries of a directory.",
  params: z.object({ path: z.string().min(1) }),
  targetable: true,
  risk: "read",
});

export const filesWrite = defineTool({
  name: "files_write",
  description: "Write a text file, creating or replacing it.",
  params: z.object({ path: z.string().min(1), content: z.string() }),
  targetable: true,
  risk: "write",
});

export const webFetch = defineTool({
  name: "web_fetch",
  description: "Fetch a web page and return it as markdown. Runs on the Hub.",
  params: z.object({ url: z.url({ protocol: /^https?$/ }) }),
  targetable: false,
  risk: "read",
  egress: true,
});

export const launchctl = defineTool({
  name: "launchctl",
  description: "Manage launchd services.",
  params: z.object({ args: z.array(z.string()) }),
  targetable: true,
  risk: "exec",
  platforms: ["darwin"],
});

export const all = [shell, filesList, filesWrite, webFetch, launchctl];
