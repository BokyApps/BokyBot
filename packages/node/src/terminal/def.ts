/**
 * The `terminal_*` tools' specs (RA-19), apart from their implementation: the Hub shows them
 * to the model and validates calls against them, and must not load `Bun.Terminal`, `Bun.spawn`
 * or `@xterm/headless` to do so (the same rule as `coding-cli/def.ts`, I-01).
 *
 * `terminal_open` runs a real PTY, which Bun only provides on POSIX. A Windows node simply
 * never registers these tools, so it never advertises them (see `terminal.ts`); the specs
 * stay platform-neutral so the Hub can validate a call on any OS before routing it.
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";

export const MAX_TERMINAL_COMMAND_CHARS = 100_000;
export const MAX_TERMINAL_TEXT_CHARS = 16_384;
export const MAX_TERMINAL_KEYS = 64;
export const MAX_SCROLLBACK_LINES = 2000;
export const DEFAULT_TERMINAL_COLS = 120;
export const DEFAULT_TERMINAL_ROWS = 40;
export const DEFAULT_TERMINAL_SEND_WAIT_MS = 1500;
export const DEFAULT_TERMINAL_READ_WAIT_MS = 0;

/** The POSIX shells a terminal session may name (the shell tool also offers PowerShell). */
export const TERMINAL_SHELL_NAMES = ["bash", "zsh", "sh"] as const;
export type TerminalShellName = (typeof TERMINAL_SHELL_NAMES)[number];

/** The keys `terminal_send` maps to xterm's byte sequences. */
export const TERMINAL_KEYS = [
  "enter",
  "tab",
  "escape",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "ctrl+a",
  "ctrl+c",
  "ctrl+d",
  "ctrl+e",
  "ctrl+l",
  "ctrl+r",
  "ctrl+u",
  "ctrl+w",
  "ctrl+z",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
] as const;
export type TerminalKey = (typeof TERMINAL_KEYS)[number];

/**
 * The INV-24 rules for a call's `env`, repeated here because this module is the one the Hub
 * imports and it must stay free of the node's runtime (`shell/env.ts`). They are the same
 * name pattern and the same refusal: nothing named `BOKY_*` ever reaches a child.
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const isReservedName = (name: string) => name.toUpperCase().startsWith("BOKY_");

const envSchema = z
  .record(z.string().regex(ENV_NAME), z.string().max(32_768))
  .refine((env) => Object.keys(env).length <= 64, "at most 64 variables")
  .refine(
    (env) => !Object.keys(env).some(isReservedName),
    "BOKY_* variables are reserved for the node",
  );

const sessionParam = z
  .string()
  .min(1)
  .max(64)
  .describe("The session id `terminal_open` returned.");

export const terminalOpenTool = defineTool({
  name: "terminal_open",
  description:
    'Open an interactive terminal session on the device: a real PTY for programs that need a terminal (ssh, sudo prompts, installers, top, Claude Code\'s interface). Returns the session id and the rendered screen. Use terminal_send with "\\r" or keys:"enter" to press Enter, terminal_read to look again, and terminal_close when done. Without `command`, starts the user\'s interactive shell.',
  params: z.object({
    command: z
      .string()
      .min(1)
      .max(MAX_TERMINAL_COMMAND_CHARS)
      .optional()
      .describe(
        "The command line to run in a shell; stdin is the terminal. Omit for an interactive shell.",
      ),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Working directory: absolute, or relative to home. Default home.",
      ),
    shell: z
      .enum(TERMINAL_SHELL_NAMES)
      .optional()
      .describe("Which shell to use."),
    env: envSchema
      .optional()
      .describe("Extra environment variables for this session."),
    cols: z
      .number()
      .int()
      .min(20)
      .max(400)
      .default(DEFAULT_TERMINAL_COLS)
      .describe("Terminal width in columns."),
    rows: z
      .number()
      .int()
      .min(5)
      .max(200)
      .default(DEFAULT_TERMINAL_ROWS)
      .describe("Terminal height in rows."),
  }),
  targetable: true,
  risk: "exec",
});

export const terminalSendTool = defineTool({
  name: "terminal_send",
  description:
    'Write to an interactive terminal session, then return the screen after it settles. `text` is sent raw: a command line ends with "\\r" (Enter) — or use `keys:["enter"]`. `keys` are sent in order after the text.',
  params: z
    .object({
      session: sessionParam,
      text: z
        .string()
        .max(MAX_TERMINAL_TEXT_CHARS)
        .optional()
        .describe('Raw text: "ls -la\\r" runs a command.'),
      keys: z
        .array(z.enum(TERMINAL_KEYS))
        .max(MAX_TERMINAL_KEYS)
        .optional()
        .describe("Named keys, sent in order after `text`."),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .default(DEFAULT_TERMINAL_SEND_WAIT_MS)
        .describe("How long to wait for output before returning the screen."),
    })
    .refine(
      (call) => call.text !== undefined || call.keys !== undefined,
      "pass text or keys",
    ),
  targetable: true,
  risk: "exec",
});

export const terminalReadTool = defineTool({
  name: "terminal_read",
  description:
    "Read an interactive terminal session's rendered screen. `scrollback` also returns that many lines above the visible screen (the session keeps 2000).",
  params: z.object({
    session: sessionParam,
    waitMs: z
      .number()
      .int()
      .min(0)
      .max(30_000)
      .default(DEFAULT_TERMINAL_READ_WAIT_MS)
      .describe("How long to wait for new output before returning the screen."),
    scrollback: z
      .number()
      .int()
      .min(0)
      .max(MAX_SCROLLBACK_LINES)
      .default(0)
      .describe("Lines above the visible screen to include."),
  }),
  targetable: true,
  risk: "read",
});

export const terminalCloseTool = defineTool({
  name: "terminal_close",
  description:
    "Kill an interactive terminal session and forget it. Returns its final screen.",
  params: z.object({ session: sessionParam }),
  targetable: true,
  risk: "exec",
});
