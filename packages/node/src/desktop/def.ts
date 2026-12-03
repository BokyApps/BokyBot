/**
 * The `app_open` tool's spec (RA-20), apart from its implementation: the Hub shows it to the
 * model and validates calls against it without loading `child_process` (I-01).
 *
 * Three ways to ask for a window, never two at once: a desktop entry id (`app`), an argv
 * (`command`), or a URL or path (`url`). `command` is an array because it is spawned as an
 * argv and must never become a shell line.
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";

/** A desktop entry id: no slash, no option, no traversal. */
export const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

const AppId = z
  .string()
  .regex(APP_ID, "app: a desktop entry id like firefox or org.gnome.Nautilus")
  // The regex above allows dots, so `..` would otherwise reach a filesystem join.
  .refine((id) => !id.includes(".."), "app: an id can't contain ..");

const Command = z
  .array(z.string().max(4096))
  .min(1)
  .max(64)
  .refine(
    (argv) => argv.every((arg) => !arg.includes("\0")),
    "command: arguments can't contain a NUL byte",
  );

export const appOpenTool = defineTool({
  name: "app_open",
  description:
    "Open an app, a file, a URL, or a command in a visible terminal window on the device's desktop, where its signed-in user can see it. For programs you want to drive yourself, use terminal_open or shell instead.",
  params: z
    .object({
      app: AppId.optional().describe(
        'A desktop entry id, such as "firefox" or "org.gnome.Nautilus".',
      ),
      command: Command.optional().describe(
        "The program and its arguments, as an argv array (never a shell line).",
      ),
      url: z
        .string()
        .min(1)
        .max(8192)
        .optional()
        .describe(
          "An http(s) or file:// URL, or an absolute or home-relative path to a file.",
        ),
      terminal: z
        .boolean()
        .optional()
        .describe("Run the command inside the user's terminal emulator."),
      hold: z
        .boolean()
        .optional()
        .describe(
          "With terminal: keep the window open after the command ends. Default true.",
        ),
      cwd: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          "Working directory: absolute, or relative to home. Default home.",
        ),
    })
    .refine(
      (args) =>
        [args.app, args.command, args.url].filter((v) => v !== undefined)
          .length === 1,
      { message: "app_open: give exactly one of app, command or url" },
    )
    .refine(
      (args) => args.terminal === undefined || args.command !== undefined,
      { message: "app_open: terminal only goes with command" },
    )
    .refine((args) => args.hold === undefined || args.terminal === true, {
      message: "app_open: hold only goes with terminal",
    }),
  targetable: true,
  risk: "exec",
});
