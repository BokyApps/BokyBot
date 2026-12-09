/**
 * SB-05: the `privileged` risk. A command that asks for root on the host — `sudo`, `doas`,
 * `pkexec`, `su` — is a different risk from the `exec` it rides in: it runs as root,
 * whatever the node's own user may do (T4.25).
 *
 * The rule (decisions.md, 2026-10-16):
 *
 * - on a device the owner marked **bot-only**, such a command runs without asking: the
 *   owner works on that device through bots and said so;
 * - on every other device it asks a person, every time — also in YOLO — and it never gets
 *   an "always" and is never decided by the approval model;
 * - it applies to `host` runs. In a `sandboxed` or `scoped` run the command goes to the
 *   `sandbox` tool (SB-03), where `sudo` acts inside the container and the container's own
 *   policy applies.
 *
 * The classifier is a prompt, not a boundary: the node user's `sudoers` allow-list
 * (SB-10a) is what really stops a command. So it fails towards asking: a helper's name as
 * any word of the command line counts, also as an argument (`echo sudo`). A false alarm
 * costs one question; a parser that tries to tell a command from an argument misses
 * `if sudo …`, `{ sudo …; }`, `find -exec sudo`, `bash -lc "sudo …"` and the like.
 *
 * What a single call cannot see is the terminal's *line* (RA-19): `terminal_send({text:
 * "sud"})` and then `terminal_send({text: "o id\r"})` are two calls and one command. The
 * approvals service therefore tracks the text typed on each session's current line
 * (`terminal-lines.ts`) and classifies the whole line, and the card shows it. That is
 * still only a prompt: recalling history (`up` + `enter`), aliases and shell variables are
 * not seen, and `sudoers` (SB-10a) plus the sudo password are the boundary.
 */

/**
 * The helpers that ask for root on the host (SB-05, T4.25). `run0` is systemd's own
 * `sudo` (systemd 256), so it is the same risk under another name. Exported for the
 * terminal-line tracker, which recognises a tab completion of a helper's prefix.
 */
export const HELPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "pkexec",
  "su",
  "run0",
]);

/**
 * What ends a word for the classifier: blanks, the shell's operators, an assignment's `=`,
 * a brace expansion's `,` and a path's separators, so `/usr/bin/sudo`, `$(sudo id)`,
 * `X=1 sudo` and `C:\Windows\System32\sudo.exe` all leave a bare `sudo`.
 */
const WORD_BREAK = /[\s;&|()<>`{}=$!,/\\]+/;

/**
 * The helper a command line names, or null. Quotes join a word in the shell (`s"u"do`),
 * so they go first; a backslash is an escape in a POSIX shell (`\sudo`, `s\udo`) and a
 * path separator on Windows, so the line is read both ways. A name only a shell would
 * build (a variable, a glob, `$'\x73udo'`, an alias) is not seen: that is what `sudoers`
 * is for.
 */
export function privilegedHelper(command: string): string | null {
  const unquoted = command.replace(/["']/g, "");
  for (const line of [unquoted, unquoted.replace(/\\/g, "")]) {
    for (const word of line.split(WORD_BREAK)) {
      // A case-insensitive file system (macOS, Windows) runs `SUDO` as `sudo`.
      const name = word.toLowerCase().replace(/\.exe$/, "");
      if (HELPERS.has(name)) return name;
    }
  }
  return null;
}

/**
 * The command line a host-running call carries, or null. `shell` and `terminal_open` run
 * a command line, `terminal_send` types one into a live terminal (RA-19), and `app_open`
 * starts an argv on the desktop (RA-20), so `sudo` in any of them asks for root. The
 * `sandbox` tool runs in a container, where `sudo` is the container's own business.
 *
 * `line` is the full line a `terminal_send` types — what was already on the session's line
 * plus this call's text (`terminal-lines.ts`) — so a command split over two sends is read
 * whole. Other tools ignore it.
 */
export function hostCommandLine(
  call: {
    tool: string;
    args: Record<string, unknown>;
  },
  line?: string,
): string | null {
  switch (call.tool) {
    case "shell":
    case "terminal_open": {
      const command = call.args.command;
      return typeof command === "string" ? command : null;
    }
    case "terminal_send": {
      if (line !== undefined) return line;
      const text = call.args.text;
      return typeof text === "string" ? text : null;
    }
    case "app_open": {
      const argv = call.args.command;
      return Array.isArray(argv) && argv.every((a) => typeof a === "string")
        ? argv.join(" ")
        : null;
    }
    default:
      return null;
  }
}

/** Whether a `device_diagnostics` call asks for root-level diagnostics. */
export function isPrivilegedDiagnostics(call: {
  tool: string;
  args: Record<string, unknown>;
}): boolean {
  if (call.tool !== "device_diagnostics") return false;
  if (call.args.includeRoot === true) return true;
  if (Array.isArray(call.args.sections)) {
    return call.args.sections.some(
      (section) =>
        typeof section === "string" && section.trim().toLowerCase() === "root",
    );
  }
  return false;
}

/** Whether a call asks for root on the host (SB-05). */
export function isPrivilegedCall(
  call: {
    tool: string;
    args: Record<string, unknown>;
  },
  line?: string,
): boolean {
  if (isPrivilegedDiagnostics(call)) return true;
  const command = hostCommandLine(call, line);
  return command !== null && privilegedHelper(command) !== null;
}

/** `text`, cut to `max` characters with an ellipsis: the card's arguments show it whole. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * The headline of a privileged card (SB-05): the exact command, where it runs, what it
 * runs with and that it wants root. The card's argument list shows the command, the
 * working directory and the environment in full; this is the one line a person reads
 * first. Each part is cut so the whole stays inside `Approval.summary`'s cap.
 */
export function privilegedSummary(
  args: Record<string, unknown>,
  deviceName: string,
  tool = "shell",
  line?: string,
): string {
  if (tool === "device_diagnostics") {
    const parts: string[] = [];
    if (Array.isArray(args.sections)) {
      const sections = args.sections
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (sections.length > 0) {
        parts.push(`sections=${clip(sections.join(","), 400)}`);
      }
    }
    if (args.includeRoot === true) {
      parts.push("includeRoot=true");
    }
    const detail = parts.length > 0 ? clip(parts.join(", "), 500) : "root";
    return `This diagnostics call asks for root on ${clip(deviceName, 100)}: ${detail}`;
  }
  const command = hostCommandLine({ tool, args }, line) ?? "";
  // The shell tool runs in the node user's home when no `cwd` is given (N-02).
  const cwd =
    typeof args.cwd === "string" ? clip(args.cwd, 200) : "the home folder";
  const env =
    typeof args.env === "object" && args.env !== null
      ? Object.entries(args.env).map(
          ([name, value]) =>
            `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`,
        )
      : [];
  return `This command asks for root on ${clip(deviceName, 100)}, in ${cwd}: ${clip(
    command,
    500,
  )} — ${env.length > 0 ? `with env ${clip(env.join(", "), 200)}` : "with no extra environment"}`;
}
