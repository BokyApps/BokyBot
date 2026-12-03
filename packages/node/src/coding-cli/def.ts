/**
 * The `coding_cli` tool's spec (N-21), apart from its implementation: the Hub shows it to the
 * model and validates calls against it, and must not load `child_process`, `proxy-token` or the
 * shell runtime to do so (I-01).
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";

export const CODING_CLIS = ["codex", "claude", "dsh"] as const;
export type CodingCli = (typeof CODING_CLIS)[number];

export const MAX_PROMPT_CHARS = 100_000;
export const DEFAULT_CODING_CLI_TIMEOUT_MS = 600_000;

export const codingCliTool = defineTool({
  name: "coding_cli",
  description:
    'Run a coding CLI (Codex CLI, Claude Code or DSH) headless in a repository and stream its progress. Defaults to no permissive flags; pass extra args through `args`. `auth:"proxy"` signs in through the Hub\'s LLM proxy and needs `--model <providerId>/<model>` in `args` (Codex and Claude Code only).',
  params: z.object({
    cli: z.enum(CODING_CLIS).describe("Which coding CLI to run."),
    cwd: z.string().min(1).max(4096).describe("Repository to run in."),
    prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
    args: z
      .array(z.string().max(4096))
      .max(64)
      .optional()
      .describe("Extra CLI args."),
    auth: z
      .enum(["auto", "proxy", "none"])
      .optional()
      .describe("How the CLI authenticates to its model provider."),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  }),
  targetable: true,
  risk: "exec",
  egress: true,
});
