/**
 * SB-05: `privileged` risk detection (`sudo`, `doas`, `pkexec`, `su`, `run0`) in command position.
 */
import {
  checkPrivilegedWords,
  HELPERS,
  type ShellWord,
  scanPrivilegedCommand,
} from "./shell-ast.ts";

export { HELPERS };

/** Root helper invoked in command position, or null. */
export const privilegedHelper = (command: string): string | null =>
  scanPrivilegedCommand(command, 0);

/** Command line carried by host/SSH-running tools (`shell`, `vault_ssh`, `terminal_*`, `app_open`). */
export function hostCommandLine(
  call: { tool: string; args: Record<string, unknown> },
  line?: string,
): string | null {
  switch (call.tool) {
    case "shell":
    case "vault_ssh":
    case "terminal_open":
      return typeof call.args.command === "string" ? call.args.command : null;
    case "terminal_send":
      return line !== undefined
        ? line
        : typeof call.args.text === "string"
          ? call.args.text
          : null;
    case "app_open": {
      const argv = call.args.command;
      return Array.isArray(argv) && argv.every((a) => typeof a === "string")
        ? (argv[0] ?? null)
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
  return (
    Array.isArray(call.args.sections) &&
    call.args.sections.some(
      (s) => typeof s === "string" && s.trim().toLowerCase() === "root",
    )
  );
}

/** Whether a call asks for root (SB-05). */
export function isPrivilegedCall(
  call: { tool: string; args: Record<string, unknown> },
  line?: string,
): boolean {
  if (isPrivilegedDiagnostics(call)) return true;
  if (call.tool === "app_open") {
    const argv = call.args.command;
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string"))
      return false;
    const words: ShellWord[] = argv.map((a) => ({
      posix: a,
      raw: a,
      hasVar: false,
      hasGlob: false,
      hasBrace: false,
      quoted: true,
      isAssign: false,
      substitutions: [],
    }));
    return checkPrivilegedWords(words, 0) !== null;
  }
  const command = hostCommandLine(call, line);
  return command !== null && scanPrivilegedCommand(command, 0) !== null;
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

export interface VaultSshTargetMeta {
  name?: string | undefined;
  sshUsername?: string | undefined;
}

/** Plain-English remote SSH target label for `vault_ssh` (never "the Hub"). */
export function formatVaultSshTarget(
  args: Record<string, unknown>,
  item?: VaultSshTargetMeta | null,
): string {
  const rawHost = typeof args.host === "string" ? args.host.trim() : "";
  const rawPort =
    typeof args.port === "number" &&
    Number.isInteger(args.port) &&
    args.port >= 1 &&
    args.port <= 65_535
      ? args.port
      : undefined;
  const hostHasPort = rawHost.startsWith("[")
    ? rawHost.includes("]:")
    : rawHost.includes(":");
  const hostWithPort =
    rawHost !== ""
      ? rawPort !== undefined && rawPort !== 22 && !hostHasPort
        ? `${rawHost}:${rawPort}`
        : rawHost
      : "";
  const rawUser =
    typeof args.user === "string" && args.user.trim() !== ""
      ? args.user.trim()
      : typeof item?.sshUsername === "string" && item.sshUsername.trim() !== ""
        ? item.sshUsername.trim()
        : "";
  const endpoint =
    hostWithPort !== ""
      ? rawUser !== ""
        ? `${rawUser}@${hostWithPort}`
        : hostWithPort
      : "";
  const label = typeof item?.name === "string" ? item.name.trim() : "";

  let target: string;
  if (label !== "" && endpoint !== "") {
    target =
      label.toLowerCase() === rawHost.toLowerCase() ||
      label.toLowerCase() === endpoint.toLowerCase()
        ? endpoint
        : `${label} (${endpoint})`;
  } else if (endpoint !== "") {
    target = endpoint;
  } else if (label !== "") {
    target = label;
  } else {
    target = "a remote SSH host";
  }
  return clip(target, 120);
}

/** Plain-English approval summary for a `vault_ssh` call (omits local cwd/env wording). */
export function vaultSshSummary(
  args: Record<string, unknown>,
  item?: VaultSshTargetMeta | null,
  privileged = false,
): string {
  const target = formatVaultSshTarget(args, item);
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (privileged) {
    return command !== ""
      ? `This command asks for root over SSH on ${target}: ${clip(command, 500)}`
      : `This command asks for root over SSH on ${target}`;
  }
  return command !== ""
    ? `Run over SSH on ${target}: ${clip(command, 500)}`
    : `Run a command over SSH on ${target}`;
}

/** Headline summary for a privileged approval card (SB-05). */
export function privilegedSummary(
  args: Record<string, unknown>,
  deviceName: string,
  tool = "shell",
  line?: string,
): string {
  if (tool === "vault_ssh") {
    return vaultSshSummary(args, undefined, true);
  }
  if (tool === "device_diagnostics") {
    const parts: string[] = [];
    if (Array.isArray(args.sections)) {
      const sections = args.sections
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter(Boolean);
      if (sections.length > 0)
        parts.push(`sections=${clip(sections.join(","), 400)}`);
    }
    if (args.includeRoot === true) parts.push("includeRoot=true");
    const detail = parts.length > 0 ? clip(parts.join(", "), 500) : "root";
    return `This diagnostics call asks for root on ${clip(deviceName, 100)}: ${detail}`;
  }
  const command =
    tool === "app_open" &&
    Array.isArray(args.command) &&
    args.command.every((a) => typeof a === "string")
      ? args.command.join(" ")
      : (hostCommandLine({ tool, args }, line) ?? "");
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
